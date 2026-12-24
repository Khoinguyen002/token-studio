#!/usr/bin/env python3
"""Persistent single-WebSocket Noise-XX worker for K Studio Muse integration.

Communicates over NDJSON stdin/stdout. Uses muse-cli==0.3.35 primitives with a
central stream-ID multiplexer so chat.subscribe, chat.stream, session ops, and
chat.cancel share one persistent WebSocket connection.
"""
import json
import os
import queue as queue_mod
import secrets
import struct
import sys
import threading
import time
import urllib.parse
import uuid

from curl_cffi import requests as rq
from curl_cffi.requests.exceptions import CurlError
from curl_cffi.requests.websockets import CurlWsFlag, WebSocketTimeout
from muse_cli import gateway as gw

try:
    from noise.connection import Keypair, NoiseConnection
except ImportError as exc:  # pragma: no cover
    raise SystemExit(f"Missing noiseprotocol dependency: {exc}")

AUTH_FILE = os.environ.get("MUSE_AUTH_FILE", "/var/lib/token-studio/muse-auth.json")
CHROME_SEC_CH_UA = '"Chromium";v="153", "Not=A?Brand";v="24"'

_stdout_lock = threading.Lock()
_secret_values = set()


def _register_secret(val):
    if isinstance(val, str) and len(val) >= 6:
        _secret_values.add(val)


def _redact(msg):
    s = str(msg)
    for sec in sorted(_secret_values, key=len, reverse=True):
        s = s.replace(sec, "[REDACTED]")
    return s


def _format_exc(exc):
    msg = str(exc).strip()
    if not msg or isinstance(exc, (AttributeError, KeyError, TypeError, IndexError)):
        msg = f"{type(exc).__name__}: {msg}" if msg else type(exc).__name__
    return _redact(msg)


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False)
    with _stdout_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _patched_hatch_headers(cookies, access_token=None):
    h = {
        "User-Agent": gw.UA,
        "Sec-Ch-Ua": CHROME_SEC_CH_UA,
        "Sec-Ch-Ua-Mobile": "?0",
        "Sec-Ch-Ua-Platform": '"macOS"',
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://muse.ai/",
        "Origin": "https://muse.ai",
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Cookie": cookies,
    }
    if access_token:
        h["Authorization"] = f"Bearer {access_token}"
    return h


gw._hatch_headers = _patched_hatch_headers


def _normalize_cookie(raw):
    raw = (raw or "").strip()
    if not raw:
        return ""
    if raw.startswith("{"):
        try:
            d = json.loads(raw)
            if isinstance(d, dict) and isinstance(d.get("cookies"), dict):
                return "; ".join(f"{k}={v}" for k, v in d["cookies"].items())
            if isinstance(d, dict):
                return "; ".join(f"{k}={v}" for k, v in d.items())
        except json.JSONDecodeError:
            pass
    if "=" not in raw:
        return f"hatch_sess={raw}"
    return " ".join(line.strip() for line in raw.splitlines() if line.strip() and not line.lstrip().startswith("#"))


def load_auth_config():
    if not os.path.exists(AUTH_FILE):
        raise RuntimeError("Muse auth file not found. Configure cookie in Muse Setup.")
    with open(AUTH_FILE, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    cookie = _normalize_cookie(data.get("cookie", ""))
    if not cookie:
        raise RuntimeError("Muse cookie is empty. Configure hatch_sess in Muse Setup.")
    proxy_url = (data.get("proxyUrl") or "").strip()
    node_id = (data.get("nodeId") or "").strip() or secrets.token_hex(8)
    _secret_values.clear()
    _register_secret(cookie)
    if "=" in cookie:
        for part in cookie.split(";"):
            part = part.strip()
            if "=" in part:
                _register_secret(part.split("=", 1)[1].strip())
    if proxy_url:
        _register_secret(proxy_url)
        try:
            parsed = urllib.parse.urlsplit(proxy_url)
            if parsed.password:
                _register_secret(parsed.password)
                _register_secret(urllib.parse.unquote(parsed.password))
        except ValueError:
            pass
        os.environ["HTTP_PROXY"] = proxy_url
        os.environ["HTTPS_PROXY"] = proxy_url
    else:
        os.environ.pop("HTTP_PROXY", None)
        os.environ.pop("HTTPS_PROXY", None)
    return {"cookie": cookie, "proxyUrl": proxy_url, "nodeId": node_id}


def _bootstrap_auth(cookies, vm_id=None):
    """Fetch vm_id, access_token, and hatch_token over one pooled HTTP/2 session with fast connect retries."""
    session = rq.Session(impersonate="chrome")

    def _do_req(method, url, **kwargs):
        nonlocal session
        last_exc = None
        for attempt in range(3):
            try:
                return session.request(method, url, timeout=(8, 15), verify=True, **kwargs)
            except (CurlError, rq.exceptions.Timeout) as exc:
                last_exc = exc
                try:
                    session.close()
                except Exception:
                    pass
                if attempt < 2:
                    session = rq.Session(impersonate="chrome")
                    time.sleep(0.5)
        raise last_exc

    try:
        if vm_id is None:
            r = _do_req("GET", "https://muse.ai/api/session", headers=_patched_hatch_headers(cookies))
            if r.status_code != 200:
                raise gw.AuthError(f"api/session -> {r.status_code} (cookies expired? re-export)")
            try:
                info = r.json()
            except ValueError:
                raise gw.AuthError(f"api/session returned non-JSON ({r.text[:80]!r})")
            if "vm_id" not in info:
                raise gw.GatewayError(-1, f"VM unavailable ({info!r}); retry shortly")
            vm_id = info["vm_id"]

        r = _do_req("POST", "https://muse.ai/api/auth/check", headers=_patched_hatch_headers(cookies), data=b"")
        if r.status_code != 200:
            raise gw.AuthError(f"auth/check -> {r.status_code} {r.text[:120]} (cookies expired? re-export)")
        try:
            access_token = r.json()["access_token"]
        except (ValueError, KeyError, TypeError):
            access_token = None
        if not isinstance(access_token, str) or not access_token:
            raise gw.AuthError("auth/check returned no access_token")

        r = _do_req(
            "POST",
            "https://muse.ai/api/hatch/token",
            headers=_patched_hatch_headers(cookies, access_token),
            json={"vmAddress": f"wss://{vm_id}.metaaivm.com/", "vmName": vm_id},
        )
        if r.status_code != 200:
            raise gw.AuthError(f"hatch/token -> {r.status_code} {r.text[:160]}")
        try:
            hatch_token = r.json()["token"]
        except (ValueError, KeyError, TypeError):
            hatch_token = None
        if not isinstance(hatch_token, str) or not hatch_token:
            raise gw.AuthError("hatch/token returned no token")

        return vm_id, access_token, hatch_token
    finally:
        try:
            session.close()
        except Exception:
            pass


class MultiplexedGateway:
    """Single persistent Noise-XX WebSocket with central stream-ID multiplexing."""

    def __init__(self, cookies, vm_id=None):
        self.vm_id, access_token, hatch_token = _bootstrap_auth(cookies, vm_id=vm_id)
        _register_secret(access_token)
        _register_secret(hatch_token)

        url = (
            f"wss://{gw.GATEWAY_HOST}/v1/noise?vm_id={self.vm_id}"
            f"&auth_token={urllib.parse.quote(hatch_token, safe='')}"
            f"&app_id={gw.HATCH_APP_ID}"
        )
        self.ws = gw._open_websocket(url, on_retry=lambda _st: gw.wake_vm(cookies, access_token, self.vm_id))
        try:
            noise = NoiseConnection.from_name(b"Noise_XX_25519_AESGCM_SHA256")
            noise.set_as_initiator()
            noise.set_keypair_from_private_bytes(Keypair.STATIC, os.urandom(32))
            noise.start_handshake()
            self.ws.send_bytes(bytes(noise.write_message(b"")), timeout=20)
            m2, _ = self.ws.recv(timeout=20)
            noise.read_message(bytes(m2))
            self.ws.send_bytes(bytes(noise.write_message(b"")), timeout=20)
            if not noise.handshake_finished:
                raise RuntimeError("Noise-XX handshake did not finish")
        except BaseException:
            try:
                self.ws.close()
            except Exception:
                pass
            raise

        self.noise = noise
        self._outbox = queue_mod.Queue()
        self._streams_lock = threading.Lock()
        self._stream_id = 1
        self._streams = {}
        self._chunks = {}
        self.closed = False
        self.close_error = None
        now = time.monotonic()
        self.last_io_at = now
        self.last_rx_at = now
        self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
        self._io_thread.start()

    def _next_stream_id(self):
        with self._streams_lock:
            sid = self._stream_id
            self._stream_id += 1
            q = queue_mod.Queue()
            self._streams[sid] = q
            return sid, q

    def _build_plain_frame(self, service_id, frame_bytes):
        outer = gw.ServiceRequest(service=service_id, payload=frame_bytes)
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        fr = gw.NoiseTransportFrame(
            chunk_id=chunk_id,
            chunk_index=0,
            total_chunks=1,
            payload=outer.SerializeToString(),
        )
        return fr.SerializeToString()

    def close_stream(self, sid, send_reset=False):
        with self._streams_lock:
            self._streams.pop(sid, None)
        if send_reset and not self.closed:
            rst = gw.ServiceFrame(stream_id=sid)
            rst.reset.code = 0
            rst.reset.reason = "closed"
            plain = self._build_plain_frame(gw.SERVICE_IDS.get("daemon", 0), rst.SerializeToString())
            self._outbox.put(("send_fire", plain))

    def _send_envelope(self, service_id, frame_bytes):
        if self.closed:
            raise RuntimeError("Gateway connection is closed")
        plain = self._build_plain_frame(service_id, frame_bytes)
        done_ev = threading.Event()
        err_box = [None]
        self._outbox.put(("send", plain, done_ev, err_box))
        deadline = time.monotonic() + 20.0
        while not done_ev.wait(timeout=min(0.5, max(0.05, deadline - time.monotonic()))):
            if self.closed and not done_ev.is_set():
                raise self.close_error or RuntimeError("Gateway connection is closed")
            if time.monotonic() >= deadline:
                raise TimeoutError("Gateway send timed out")
        if err_box[0] is not None:
            raise err_box[0]

    def _drain_outbox(self):
        while True:
            try:
                item = self._outbox.get_nowait()
            except queue_mod.Empty:
                return True
            op = item[0]
            if op == "close":
                return False
            if op == "send":
                _, plain, done_ev, err_box = item
                try:
                    self.ws.send_bytes(bytes(self.noise.encrypt(plain)), timeout=15)
                    self.last_io_at = time.monotonic()
                    done_ev.set()
                except Exception as exc:
                    err_box[0] = exc
                    done_ev.set()
                    raise
            elif op == "send_fire":
                _, plain = item
                self.ws.send_bytes(bytes(self.noise.encrypt(plain)), timeout=5)
                self.last_io_at = time.monotonic()

    def _io_loop(self):
        try:
            while not self.closed:
                if not self._drain_outbox():
                    break
                if time.monotonic() - self.last_io_at >= 20.0:
                    self.ws.send(b"k", CurlWsFlag.PING, timeout=5)
                    self.last_io_at = time.monotonic()
                with self._streams_lock:
                    has_streams = bool(self._streams)
                recv_timeout = 0.05 if has_streams else 0.25
                try:
                    data, flags = self.ws.recv(timeout=recv_timeout)
                except WebSocketTimeout:
                    continue
                if self.closed:
                    break
                if flags & CurlWsFlag.CLOSE:
                    raise RuntimeError("WebSocket closed by server")
                now = time.monotonic()
                self.last_io_at = now
                self.last_rx_at = now
                pt = bytes(self.noise.decrypt(bytes(data)))
                ntf = gw.NoiseTransportFrame()
                ntf.ParseFromString(pt)
                payload = bytes(ntf.payload)
                total = ntf.total_chunks or 1
                if total > 1:
                    parts = self._chunks.setdefault(ntf.chunk_id, {})
                    parts[ntf.chunk_index] = payload
                    if not all(i in parts for i in range(total)):
                        continue
                    del self._chunks[ntf.chunk_id]
                    payload = b"".join(parts[i] for i in range(total))
                sr = gw.ServiceResponse()
                sr.ParseFromString(payload)
                sf = gw.ServiceFrame()
                sf.ParseFromString(sr.payload)
                with self._streams_lock:
                    q = self._streams.get(sf.stream_id)
                if q is not None:
                    q.put(sf)
        except Exception as exc:
            self.close_error = exc
        finally:
            self.closed = True
            err = self.close_error or RuntimeError("Gateway connection closed")
            while True:
                try:
                    item = self._outbox.get_nowait()
                except queue_mod.Empty:
                    break
                if item[0] == "send":
                    _, _, done_ev, err_box = item
                    if err_box[0] is None:
                        err_box[0] = err
                    done_ev.set()
            with self._streams_lock:
                for q in list(self._streams.values()):
                    q.put(err)
                self._streams.clear()
            try:
                self.ws.close()
            except Exception:
                pass

    def open_request(self, method, path_params=None, body=None, query=None):
        route = gw.ROUTES[method]
        path = route["path"]
        for k, v in (path_params or {}).items():
            if "{*" + k + "}" in path:
                path = path.replace("{*" + k + "}", urllib.parse.quote(str(v).lstrip("/"), safe="/"))
            else:
                safe = "/" if k.startswith("*") else ""
                path = path.replace("{" + k + "}", urllib.parse.quote(str(v), safe=safe))
        if query:
            qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None}, doseq=True)
            if qs:
                path = path + ("&" if "?" in path else "?") + qs
        if route.get("requestBody") == "empty":
            body = None
        if route["http"] == "GET" and body is not None:
            if isinstance(body, dict):
                merged = dict(body)
                if query:
                    merged.update(query)
                qs = urllib.parse.urlencode({k: v for k, v in merged.items() if v is not None}, doseq=True)
                if qs:
                    path = path + ("&" if "?" in path else "?") + qs
            body = None
        raw = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode("utf-8"))
        req = gw.ApplicationRequest(verb=route["http"], path=path, body=raw, end_body=True)
        h = req.headers.add()
        h.key = "x-request-id"
        h.value = str(uuid.uuid4())
        if raw:
            h2 = req.headers.add()
            h2.key = "content-type"
            h2.value = "application/json"
        sid, q = self._next_stream_id()
        frame = gw.ServiceFrame(stream_id=sid)
        frame.request.CopyFrom(req)
        try:
            self._send_envelope(gw.SERVICE_IDS.get(route.get("service", "daemon"), 0), frame.SerializeToString())
        except BaseException:
            self.close_stream(sid)
            raise
        return sid, q

    def call_json(self, method, path_params=None, body=None, query=None, timeout=30):
        sid, q = self.open_request(method, path_params=path_params, body=body, query=query)
        status = None
        chunks = []
        deadline = time.monotonic() + timeout
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"{method} timed out after {timeout}s")
                try:
                    sf = q.get(timeout=min(1.0, remaining))
                except queue_mod.Empty:
                    continue
                if isinstance(sf, Exception):
                    raise sf
                kind = sf.WhichOneof("kind")
                if kind == "response":
                    status = sf.response.status
                    if sf.response.body:
                        chunks.append(bytes(sf.response.body))
                    if sf.response.end_body:
                        break
                elif kind == "body_chunk":
                    if sf.body_chunk.data:
                        chunks.append(bytes(sf.body_chunk.data))
                    if sf.body_chunk.end_body:
                        break
                elif kind == "reset":
                    raise gw.GatewayError(-1, f"stream reset {sf.reset.code}: {sf.reset.reason}")
        finally:
            self.close_stream(sid)

        raw = b"".join(chunks)
        if status is not None and status >= 400:
            raise gw.GatewayError(status, raw.decode("utf-8", "replace")[:240])
        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8", "replace"))
            return parsed.get("result", parsed) if isinstance(parsed, dict) and "result" in parsed and "error" not in parsed else parsed
        except json.JSONDecodeError:
            # Handle NDJSON returning first line cleanly
            first_line = raw.decode("utf-8", "replace").splitlines()[0]
            return json.loads(first_line)

    def open_chat_stream(self, body, timeout=20):
        """Send chat.stream and return the first JSON response object without blocking for idle."""
        sid, q = self.open_request("chat.stream", body=body)
        status = None
        buf = b""
        deadline = time.monotonic() + timeout
        ack_deadline = None

        def _try_parse_json(raw):
            try:
                return json.loads(raw.decode("utf-8", "replace"))
            except json.JSONDecodeError:
                return {}

        try:
            while True:
                effective_deadline = ack_deadline if ack_deadline is not None else deadline
                remaining = effective_deadline - time.monotonic()
                if remaining <= 0:
                    if ack_deadline is not None:
                        return _try_parse_json(buf) if buf.strip() else {}
                    raise TimeoutError("chat.stream ack timed out")
                try:
                    sf = q.get(timeout=min(0.5, remaining))
                except queue_mod.Empty:
                    continue
                if isinstance(sf, Exception):
                    raise sf
                kind = sf.WhichOneof("kind")
                end_body = False
                if kind == "response":
                    status = sf.response.status
                    if sf.response.body:
                        buf += bytes(sf.response.body)
                    if status is not None and status >= 400:
                        raise gw.GatewayError(status, buf.decode("utf-8", "replace")[:240])
                    end_body = bool(sf.response.end_body)
                elif kind == "body_chunk":
                    if sf.body_chunk.data:
                        buf += bytes(sf.body_chunk.data)
                    end_body = bool(sf.body_chunk.end_body)
                elif kind == "reset":
                    raise gw.GatewayError(-1, f"stream reset {sf.reset.code}: {sf.reset.reason}")

                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        return json.loads(line.decode("utf-8", "replace"))
                    except json.JSONDecodeError:
                        continue
                if end_body:
                    return _try_parse_json(buf) if buf.strip() else {}
                if kind == "response" and status is not None and 200 <= status < 300 and ack_deadline is None:
                    ack_deadline = min(deadline, time.monotonic() + 2.0)
        finally:
            self.close_stream(sid)

    def close(self):
        self.closed = True
        try:
            self._outbox.put(("close",))
        except Exception:
            pass
        self._io_thread.join(timeout=1.5)
        if self._io_thread.is_alive():
            try:
                self.ws.close()
            except Exception:
                pass


class WorkerController:
    def __init__(self):
        self._conn_lock = threading.Lock()
        self._gw = None
        self._cfg = None
        self._active_lock = threading.Lock()
        self._active = None  # {"reqId": str, "threadId": str|None, "cancel": threading.Event, "done": threading.Event}
        self._pending_reload = False

    def close_gateway(self):
        with self._conn_lock:
            if self._gw is not None:
                try:
                    self._gw.close()
                except Exception:
                    pass
                self._gw = None

    def ensure_gateway(self, force_reconnect=False):
        with self._conn_lock:
            if force_reconnect and self._gw is not None:
                try:
                    self._gw.close()
                except Exception:
                    pass
                self._gw = None
            if self._gw is not None and not self._gw.closed:
                return self._gw, self._cfg
            cfg = load_auth_config()
            conn = MultiplexedGateway(cfg["cookie"])
            self._gw = conn
            self._cfg = cfg
            return conn, cfg

    def handle_ping(self):
        with self._conn_lock:
            connected = bool(self._gw is not None and not self._gw.closed)
            vm_prefix = self._gw.vm_id[:8] if connected and self._gw.vm_id else None
        emit({"type": "pong", "connected": connected, "vmIdPrefix": vm_prefix})

    def handle_reload(self):
        with self._active_lock:
            if self._active is not None:
                self._pending_reload = True
                emit({"type": "reloaded", "deferred": True})
                return
            self._pending_reload = False
        self.close_gateway()
        self._cfg = None
        emit({"type": "reloaded", "deferred": False})

    def handle_test(self):
        t0 = time.monotonic()
        test_gw = None
        adopted = False
        try:
            cfg = load_auth_config()
            test_gw = MultiplexedGateway(cfg["cookie"])
            vm_prefix = test_gw.vm_id[:8] if test_gw.vm_id else None
            latency_ms = int((time.monotonic() - t0) * 1000)
            with self._active_lock:
                busy = self._active is not None
            if not busy:
                with self._conn_lock:
                    if self._gw is None or self._gw.closed:
                        self._gw = test_gw
                        self._cfg = cfg
                        adopted = True
            emit({
                "type": "test_result",
                "ok": True,
                "vmIdPrefix": vm_prefix,
                "latencyMs": latency_ms,
                "error": None,
            })
        except Exception as exc:
            latency_ms = int((time.monotonic() - t0) * 1000)
            emit({
                "type": "test_result",
                "ok": False,
                "vmIdPrefix": None,
                "latencyMs": latency_ms,
                "error": _format_exc(exc),
            })
        finally:
            if test_gw is not None and not adopted:
                try:
                    test_gw.close()
                except Exception:
                    pass

    def handle_cancel(self, req_id):
        with self._active_lock:
            act = self._active
            if not act or (req_id and act["reqId"] != req_id):
                emit({"type": "cancelled", "reqId": req_id, "cleaned": True})
                return
            act["cancel"].set()
            target_req_id = act["reqId"]
            thread_id = act.get("threadId")
            done_ev = act["done"]

        def finish_cancel():
            if thread_id:
                def remote_cancel():
                    try:
                        with self._conn_lock:
                            conn = self._gw
                        if conn is not None and not conn.closed:
                            conn.call_json("chat.cancel", body={"session_id": thread_id}, timeout=4)
                    except Exception:
                        pass
                threading.Thread(target=remote_cancel, daemon=True).start()
            cleaned = done_ev.wait(timeout=2.5)
            if not cleaned:
                self.close_gateway()
                cleaned = done_ev.wait(timeout=2.0)
            emit({"type": "cancelled", "reqId": target_req_id, "cleaned": bool(cleaned)})

        threading.Thread(target=finish_cancel, daemon=True).start()

    def handle_turn(self, msg):
        req_id = msg.get("reqId") or str(uuid.uuid4())
        thread_id = msg.get("threadId") or None
        title = msg.get("title") or None
        prompt = msg.get("prompt") or ""
        cancel_ev = threading.Event()
        done_ev = threading.Event()

        with self._active_lock:
            if self._active is not None:
                emit({"type": "error", "reqId": req_id, "error": "Another Muse turn is already running"})
                return
            self._active = {"reqId": req_id, "threadId": thread_id, "cancel": cancel_ev, "done": done_ev}

        def runner():
            should_reload = False
            try:
                self._execute_turn(req_id, thread_id, title, prompt, cancel_ev)
            except Exception as exc:
                emit({"type": "error", "reqId": req_id, "error": _format_exc(exc)})
            finally:
                with self._active_lock:
                    if self._active and self._active["reqId"] == req_id:
                        self._active = None
                    if self._pending_reload and self._active is None:
                        self._pending_reload = False
                        should_reload = True
                if should_reload:
                    self.close_gateway()
                    self._cfg = None
                done_ev.set()

        threading.Thread(target=runner, daemon=True).start()

    def _start_thread(self, conn, title):
        res = conn.call_json(
            "session.start",
            body={
                "method": "/api/session/start",
                "params": {"origin": "fresh", "lifecycle": "persistent"},
            },
            timeout=20,
        )
        sid = res.get("session_id") or res.get("id")
        if not sid:
            raise RuntimeError(f"session.start returned no session_id: {res!r}")
        if title:
            try:
                conn.call_json("session.rename", body={"session_id": sid, "title": title[:80]}, timeout=10)
            except Exception:
                pass
        return sid

    def _execute_turn(self, req_id, thread_id, title, prompt, cancel_ev):
        last_err = None
        for attempt in range(2):
            sent_prompt = False
            try:
                conn, cfg = self.ensure_gateway(force_reconnect=(attempt > 0))
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return
                node_id = cfg["nodeId"]
                active_tid = thread_id
                if not active_tid:
                    active_tid = self._start_thread(conn, title)
                    emit({"type": "thread", "reqId": req_id, "threadId": active_tid})
                with self._active_lock:
                    if self._active and self._active["reqId"] == req_id:
                        self._active["threadId"] = active_tid
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return

                sub_sid, sub_q = conn.open_request(
                    "chat.subscribe",
                    body={"capabilities": ["chat_cancel", "delta_stream"], "session_id": active_tid},
                )
                try:
                    sub_buf = b""
                    subscribed = False
                    sub_ok_at = None
                    sub_deadline = time.monotonic() + 8
                    while not subscribed and time.monotonic() < sub_deadline:
                        if cancel_ev.is_set():
                            emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                            return
                        if sub_ok_at is not None and time.monotonic() - sub_ok_at >= 2.0:
                            subscribed = True
                            break
                        try:
                            sf = sub_q.get(timeout=0.5)
                        except queue_mod.Empty:
                            if sub_ok_at is not None and time.monotonic() - sub_ok_at >= 2.0:
                                subscribed = True
                                break
                            continue
                        if isinstance(sf, Exception):
                            raise sf
                        kind = sf.WhichOneof("kind")
                        if kind == "response":
                            resp_status = sf.response.status
                            if resp_status == 404 and thread_id and attempt == 0:
                                thread_id = None
                                raise RuntimeError("thread_not_found")
                            if resp_status and resp_status >= 400:
                                raise gw.GatewayError(resp_status, bytes(sf.response.body).decode("utf-8", "replace")[:200])
                            if resp_status and 200 <= resp_status < 300 and sub_ok_at is None:
                                sub_ok_at = time.monotonic()
                            if sf.response.body:
                                sub_buf += bytes(sf.response.body)
                        elif kind == "body_chunk":
                            if sf.body_chunk.data:
                                sub_buf += bytes(sf.body_chunk.data)
                        elif kind == "reset":
                            raise gw.GatewayError(-1, f"subscribe reset {sf.reset.code}")
                        while b"\n" in sub_buf:
                            line, sub_buf = sub_buf.split(b"\n", 1)
                            if not line.strip():
                                continue
                            try:
                                ev = json.loads(line.decode("utf-8", "replace"))
                            except json.JSONDecodeError:
                                continue
                            if (
                                ev.get("event") in ("res", "agent.status", "snapshot")
                                or ev.get("type") == "res"
                                or (ev.get("payload") or {}).get("subscribed")
                            ):
                                subscribed = True
                                break
                    if not subscribed and sub_ok_at is not None and time.monotonic() - sub_ok_at >= 2.0:
                        subscribed = True
                    if not subscribed:
                        raise TimeoutError("chat.subscribe did not confirm subscription")

                    if cancel_ev.is_set():
                        emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                        return

                    sent_prompt = True
                    send_ack = conn.open_chat_stream(
                        body={
                            "items": [{"type": "text", "text": prompt}],
                            "node_id": node_id,
                            "session_id": active_tid,
                            "capabilities": {},
                        },
                        timeout=25,
                    )
                    user_msg_id = None
                    if isinstance(send_ack, dict):
                        user_msg_id = send_ack.get("message_id") or (send_ack.get("payload") or {}).get("message_id")

                    full_text = ""
                    bubble_text = ""
                    active_msg_id = None
                    bubbles_done = 0
                    saw_task_running = False
                    task_terminal_at = None
                    task_terminal_status = None
                    last_msg_done_at = None
                    agent_online = False
                    turn_deadline = time.monotonic() + 600

                    def process_event(ev):
                        nonlocal full_text, bubble_text, active_msg_id, bubbles_done
                        nonlocal saw_task_running, task_terminal_at, task_terminal_status, last_msg_done_at, agent_online, user_msg_id
                        if not isinstance(ev, dict):
                            return False
                        et = ev.get("event") or ev.get("event_name") or ev.get("type") or ""
                        p = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
                        ev_tid = p.get("session_id") or ev.get("session_id")
                        if ev_tid and ev_tid != active_tid:
                            return False

                        if et == "message.user":
                            if not user_msg_id and p.get("message_id"):
                                user_msg_id = p.get("message_id")
                            return False

                        if et == "agent.status":
                            act_text = p.get("activity_text") or ""
                            if act_text == "online":
                                agent_online = True
                            elif act_text:
                                agent_online = False
                                emit({"type": "status", "reqId": req_id, "text": act_text})
                            return False

                        if et == "task.status":
                            st = p.get("status")
                            if st == "running":
                                saw_task_running = True
                                task_terminal_at = None
                                task_terminal_status = None
                            elif saw_task_running and st in ("completed", "failed", "cancelled"):
                                task_terminal_status = st
                                task_terminal_at = time.monotonic()
                                if st in ("failed", "cancelled"):
                                    raise RuntimeError(f"Muse task {st}")
                            return False

                        if et == "delta.message_start":
                            reply_to = p.get("reply_to_message_id")
                            if user_msg_id and reply_to and reply_to != user_msg_id:
                                return False
                            active_msg_id = p.get("message_id") or "active"
                            task_terminal_at = None
                            bubble_text = ""
                            if bubbles_done > 0 and full_text and not full_text.endswith("\n\n"):
                                sep = "\n" if full_text.endswith("\n") else "\n\n"
                                full_text += sep
                                emit({"type": "delta", "reqId": req_id, "delta": sep})
                            return False

                        if et == "delta.text_append":
                            if active_msg_id and p.get("message_id") and p.get("message_id") != active_msg_id:
                                return False
                            chunk = p.get("text")
                            if not isinstance(chunk, str):
                                chunk = p.get("delta") if isinstance(p.get("delta"), str) else ""
                            if chunk:
                                bubble_text += chunk
                                full_text += chunk
                                emit({"type": "delta", "reqId": req_id, "delta": chunk})
                            return False

                        if et == "delta.message_done":
                            if active_msg_id and p.get("message_id") and p.get("message_id") != active_msg_id:
                                return False
                            if not bubble_text:
                                fallback = p.get("display_text") or p.get("text") or p.get("content") or ""
                                if isinstance(fallback, str) and fallback:
                                    bubble_text = fallback
                                    full_text += fallback
                                    emit({"type": "delta", "reqId": req_id, "delta": fallback})
                            active_msg_id = None
                            bubbles_done += 1
                            last_msg_done_at = time.monotonic()
                            return False

                        return False

                    while time.monotonic() < turn_deadline:
                        if cancel_ev.is_set():
                            emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                            return
                        now = time.monotonic()
                        if task_terminal_at is not None and task_terminal_status == "completed":
                            if active_msg_id is None and bubbles_done > 0:
                                emit({"type": "done", "reqId": req_id, "threadId": active_tid, "text": full_text})
                                return
                            if now - task_terminal_at >= 0.8:
                                emit({"type": "done", "reqId": req_id, "threadId": active_tid, "text": full_text})
                                return
                        if not saw_task_running and bubbles_done > 0 and active_msg_id is None and agent_online and last_msg_done_at and now - last_msg_done_at >= 2.0:
                            emit({"type": "done", "reqId": req_id, "threadId": active_tid, "text": full_text})
                            return

                        try:
                            sf = sub_q.get(timeout=0.4)
                        except queue_mod.Empty:
                            continue
                        if isinstance(sf, Exception):
                            raise sf
                        kind = sf.WhichOneof("kind")
                        if kind == "response" and sf.response.body:
                            sub_buf += bytes(sf.response.body)
                        elif kind == "body_chunk" and sf.body_chunk.data:
                            sub_buf += bytes(sf.body_chunk.data)
                        elif kind == "reset":
                            can_complete_on_reset = (
                                bubbles_done > 0
                                and active_msg_id is None
                                and (not saw_task_running or task_terminal_status == "completed")
                            )
                            if can_complete_on_reset:
                                emit({"type": "done", "reqId": req_id, "threadId": active_tid, "text": full_text})
                                return
                            raise gw.GatewayError(-1, f"subscribe reset {sf.reset.code} (incomplete)")
                        while b"\n" in sub_buf:
                            line, sub_buf = sub_buf.split(b"\n", 1)
                            if not line.strip():
                                continue
                            try:
                                ev = json.loads(line.decode("utf-8", "replace"))
                            except json.JSONDecodeError:
                                continue
                            process_event(ev)

                    raise TimeoutError("Muse turn timed out waiting for completion")
                finally:
                    conn.close_stream(sub_sid, send_reset=True)
            except Exception as exc:
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return
                last_err = exc
                msg = str(exc)
                if "thread_not_found" in msg and attempt == 0 and not sent_prompt and not cancel_ev.is_set():
                    thread_id = None
                    continue
                if attempt == 0 and not sent_prompt and not cancel_ev.is_set() and not isinstance(exc, gw.AuthError):
                    self.close_gateway()
                    continue
                if isinstance(exc, TimeoutError) or any(
                    tok in msg.lower()
                    for tok in ("closed", "reset", "eof", "broken pipe", "connection", "502", "503", "504")
                ):
                    self.close_gateway()
                raise
        if last_err:
            raise last_err


def main():
    ctrl = WorkerController()
    emit({"type": "ready"})
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            emit({"type": "error", "reqId": None, "error": "Invalid JSON command"})
            continue
        cmd = msg.get("cmd")
        if cmd == "ping":
            ctrl.handle_ping()
        elif cmd == "reload":
            ctrl.handle_reload()
        elif cmd == "test":
            threading.Thread(target=ctrl.handle_test, daemon=True).start()
        elif cmd == "turn":
            ctrl.handle_turn(msg)
        elif cmd == "cancel":
            ctrl.handle_cancel(msg.get("reqId"))
        elif cmd == "close":
            ctrl.close_gateway()
            return
        else:
            emit({"type": "error", "reqId": msg.get("reqId"), "error": f"Unknown cmd: {cmd}"})


if __name__ == "__main__":
    main()
