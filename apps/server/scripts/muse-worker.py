#!/usr/bin/env python3
"""Persistent single-WebSocket Noise-XX worker for K Studio Muse integration.

Communicates over NDJSON stdin/stdout. Uses muse-cli==0.3.35 primitives with a
central stream-ID multiplexer so chat.subscribe, chat.stream, session ops, and
chat.cancel share one persistent WebSocket connection.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import mimetypes
import os
import hashlib
import queue as queue_mod
import re
import secrets
import shutil
import struct
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid

from curl_cffi import requests as rq
from curl_cffi.requests.exceptions import CurlError
from curl_cffi.requests.websockets import CurlWsFlag, WebSocketTimeout
from muse_cli import gateway as gw
try:
    from muse_cli import cli as muse_cli_mod
except Exception:  # pragma: no cover
    muse_cli_mod = None

try:
    from noise.connection import Keypair, NoiseConnection
except ImportError as exc:  # pragma: no cover
    raise SystemExit(f"Missing noiseprotocol dependency: {exc}")

AUTH_FILE = os.environ.get("MUSE_AUTH_FILE", "/var/lib/token-studio/muse-auth.json")
CHROME_SEC_CH_UA = '"Chromium";v="153", "Not=A?Brand";v="24"'
QUOTA_ORIGIN = "https://muse.ai"
MAX_MEDIA_PER_TURN = 6
MAX_MEDIA_BYTES = 25 * 1024 * 1024
NOISE_CHUNK_MAX = 65489
NOISE_MAX_CHUNKS = 256
FS_UPLOAD_CHUNK_BYTES = 524288
INLINE_B64_BUDGET_BYTES = 4 * 1024 * 1024
MAX_INBOUND_ATTACHMENTS = 8
MAX_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024
INLINE_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
_CHUNK_PATH_RE = re.compile(r"static/(?:immutable/)?chunks/[\w~.-]+\.js")
_ACTION_ID_RE = re.compile(r'"([0-9a-f]{40,})",[^"]{0,200}"fetchSubscriptionAction"')
_LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)\)")
_WIDGET_PLACEHOLDER_RE = re.compile(r"[ \t]*\[\[?hatch_widget:[^\]\s]+\]\]?")
_SANDBOX_RE = re.compile(r"sandbox://[^\s)\]'\"<>]+")
_STAGE_PREFIX = "muse-media-"
_PROXY_ENV_KEYS = ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")
_NO_PROXY_VALUE = "localhost,127.0.0.1"


class ThreadNotFoundError(RuntimeError):
    """Raised before sending a prompt when the remote Muse thread returns 404."""


def _action_cache_path():
    auth_file = os.environ.get("MUSE_AUTH_FILE", AUTH_FILE)
    return os.path.join(os.path.dirname(os.path.abspath(auth_file)), "muse-action-id.json")


def _cleanup_stale_media_dirs(max_age_sec=900):
    cutoff = time.time() - max_age_sec
    explicit_stage = os.environ.get("MUSE_STAGE_DIR", "").strip()
    if explicit_stage:
        try:
            if not os.path.isdir(explicit_stage) or os.path.islink(explicit_stage):
                return
            for name in os.listdir(explicit_stage):
                p = os.path.join(explicit_stage, name)
                try:
                    if os.path.islink(p):
                        os.unlink(p)
                    elif os.path.isfile(p) and os.path.getmtime(p) < cutoff:
                        os.unlink(p)
                except OSError:
                    pass
        except OSError:
            pass
        return
    root = tempfile.gettempdir()
    try:
        for name in os.listdir(root):
            if not name.startswith(_STAGE_PREFIX):
                continue
            p = os.path.join(root, name)
            try:
                if os.path.isdir(p) and os.path.getmtime(p) < cutoff:
                    shutil.rmtree(p, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass


def _plain(s):
    if not isinstance(s, str):
        return ""
    return s.replace("\u2068", "").replace("\u2069", "").strip()


def _extract_card(p):
    """Map a delta.presentation payload to a compact card dict, or None."""
    if not isinstance(p, dict):
        return None
    kind = p.get("kind")
    d = p.get("data") if isinstance(p.get("data"), dict) else {}
    shown = _plain(p.get("display_text"))
    link = _LINK_RE.search(shown) or _LINK_RE.search(_plain(p.get("fallback_text")))
    title, subtitle, url, status = (link.group(1) if link else shown), None, None, None
    if kind == "external_link":
        raw_url = d.get("url")
        url = raw_url if isinstance(raw_url, str) and raw_url else (link.group(2) if link else None)
    elif kind == "internal_link_action_card":
        title = _plain(d.get("title")) or title
        subtitle = _plain(d.get("subtitle")) or None
        inner = d.get("data") if isinstance(d.get("data"), dict) else {}
        raw_url = inner.get("url")
        url = raw_url if isinstance(raw_url, str) and raw_url else (link.group(2) if link else None)
    elif kind == "space_build_completed":
        title = shown or title
        subtitle = _plain(d.get("summary"))
        if title and subtitle.startswith(title):
            subtitle = subtitle[len(title):].lstrip(" \u2014-–:,.")
        subtitle = subtitle or None
        url = link.group(2) if link else None
    elif kind == "browser_task":
        site = d.get("current_site") if isinstance(d.get("current_site"), dict) else {}
        if d.get("activity_title_source") == "state":
            shown = _plain(site.get("page_title"))
        title = shown or "Browser task"
        subtitle = _plain(site.get("domain")) or None
        raw_status = d.get("display_state") or (d.get("status") or "").lower()
        status = _plain(raw_status) or None
    else:
        head, _, rest = shown.partition("\n")
        title, subtitle = (head.strip(), rest.strip() or None) if head.strip() else (title, None)
        if not url and link:
            url = link.group(2)
    if not title and not url:
        return None
    if url and not url.startswith(("https://", "http://")):
        url = None
    return {
        "id": p.get("id"),
        "kind": kind,
        "title": title,
        "subtitle": subtitle,
        "url": url or None,
        "status": status,
    }


def _clean_md_label(val):
    if not isinstance(val, str):
        return ""
    return re.sub(r"\s+", " ", val.replace("[", "").replace("]", "")).strip()


MAX_WIDGETS_PER_TURN = 12


class _WidgetPlaceholderStripper:
    """Retain only ambiguous suffixes, including horizontal padding before a marker."""

    _partial = re.compile(
        r"[ \t]*\[\[?(?:" + "|".join("hatch_widget:"[:i] for i in range(len("hatch_widget:")))
        + r"|hatch_widget:[^\]\s]*)\Z"
    )

    def __init__(self):
        self.tail = ""
        self.newlines = 0
        self.optional_close = False

    def push(self, chunk):
        if not chunk:
            return ""
        text = self.tail + chunk
        self.tail = ""
        if self.optional_close and text.startswith("]"):
            text = text[1:]
        self.optional_close = False
        # A trailing space may be the padding of a marker in the next delta.
        body = text.rstrip(" \t")
        partial = self._partial.search(text)
        if partial:
            body = text[:partial.start()]
        self.tail = text[len(body):]
        # Hold a double opener through its first close, even across deltas.
        if not self.tail and body.endswith("]"):
            last = re.search(r"[ \t]*\[\[?hatch_widget:[^\]\s]+\]\Z", body)
            if last:
                if last.group().lstrip().startswith("[["):
                    self.tail = last.group()
                    body = body[:last.start()]
                else:
                    self.optional_close = True
        return self._flush(body)

    def _flush(self, text):
        clean = _WIDGET_PLACEHOLDER_RE.sub("", text)
        clean = re.sub(r"\n{3,}", "\n\n", "\n" * self.newlines + clean)
        result = clean[self.newlines:]
        self.newlines = len(clean) - len(clean.rstrip("\n"))
        return result

    def finish(self):
        tail, self.tail = self.tail, ""
        return self._flush(tail)


def _widget_hash(values):
    return hashlib.sha1(json.dumps(values, ensure_ascii=False).encode()).hexdigest()[:16]


def _card_dedup_key(card):
    key = str(card.get("id") or "").strip()
    fields = ("kind", "title", "subtitle", "url", "status")
    return key or "card-" + _widget_hash([" ".join((card.get(k) or "").split()) for k in fields])


def _add_options(groups, opts):
    clean = tuple(o.strip() for o in opts if isinstance(o, str) and o.strip())
    if clean:
        groups.setdefault(clean, None)


def _turn_widgets(cards, groups, full_text):
    for key, card in cards.items():
        url = (card.get("url") or "").strip()
        if not url.lower().startswith(("http://", "https://")):
            url = None
        title = (card.get("title") or "").strip() or url
        subtitle = (card.get("subtitle") or "").strip()
        status = (card.get("status") or "").strip()
        kind = card.get("kind")
        if not title or (kind == "external_link" and url and url in full_text and not subtitle and not status):
            continue
        fields = dict(id=key, kind="card", cardKind=kind, title=title,
                      subtitle=subtitle, status=status, url=url)
        yield {k: v for k, v in fields.items() if v}
    for opts in groups:
        yield {"id": "options-" + _widget_hash(opts), "kind": "options",
               "options": [{"label": o, "prompt": o} for o in opts[:12]]}


def _extract_options(p):
    """Extract quick-reply option lists attached to a message payload."""
    if not isinstance(p, dict):
        return []
    out = []
    for w in p.get("widgets") or []:
        if not isinstance(w, dict) or w.get("kind") != "option":
            continue
        opts = [o.strip() for o in ((w.get("data") or {}).get("options") or []) if isinstance(o, str) and o.strip()]
        if opts:
            out.append(opts)
    return out


def _extract_resources(ev):
    """Extract downloadable sandbox:// or /media/raw/ resources from a Muse event."""
    if not isinstance(ev, dict):
        return []
    found = {}

    def add(item, kind="resource"):
        if isinstance(item, str):
            item = {"path": item}
        if not isinstance(item, dict):
            return
        ref = item.get("path") or (item.get("variants") or {}).get("original")
        if not isinstance(ref, str) or not ref:
            return
        if not (ref.startswith("sandbox://") or "/media/raw/" in ref):
            return
        if item.get("missing"):
            return
        rec = found.setdefault(ref, {"path": ref})
        rec.setdefault("kind", kind)
        for k in ("mime", "byte_len", "label", "variants"):
            if item.get(k) is not None and k not in rec:
                rec[k] = item[k]

    if muse_cli_mod is not None and hasattr(muse_cli_mod, "event_resources"):
        try:
            for r in muse_cli_mod.event_resources(ev) or []:
                add(r, r.get("kind") or "resource")
        except Exception:
            pass

    p = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
    data = p.get("data") if isinstance(p.get("data"), dict) else {}
    for key in ("images", "videos", "audio", "files", "attachments"):
        val = data.get(key)
        if isinstance(val, list):
            for item in val:
                add(item, key.rstrip("s") or "file")
    for src in (ev.get("resources"), p.get("resources")):
        for item in src or []:
            add(item, "resource")
    for text in (p.get("fallback_text"), data.get("fallback_text"), p.get("display_text"), p.get("content")):
        if isinstance(text, str):
            for m in _SANDBOX_RE.findall(text):
                add(m, "link")
    return list(found.values())


def _is_signed_out_response(resp):
    if resp.status_code in (401, 403):
        return True
    loc = resp.headers.get("location", "") or ""
    if loc.startswith("https://auth.muse.ai/"):
        return True
    normalized = (resp.text or "").replace('\\"', '"')
    return '"prelude":{"user":{"kind":"loggedOut"' in normalized


def _parse_subscription_response(body_text):
    sub = None
    for line in (body_text or "").splitlines():
        m = re.match(r"^[0-9a-f]+:(\{.*\})\s*$", line)
        if not m:
            continue
        try:
            row = json.loads(m.group(1))
        except ValueError:
            continue
        if isinstance(row, dict) and row.get("success") is True:
            sub = row.get("subscription")
    if not isinstance(sub, dict):
        raise ValueError("Unexpected muse.ai subscription response")
    usage = sub.get("usage") if isinstance(sub.get("usage"), dict) else {}
    pct_raw = usage.get("percentUsed")
    if not isinstance(pct_raw, (int, float)) or isinstance(pct_raw, bool):
        raise ValueError("Unexpected muse.ai usage payload")
    tier = sub.get("tier") if isinstance(sub.get("tier"), dict) else {}
    agreement = sub.get("agreement") if isinstance(sub.get("agreement"), dict) else {}
    topup_bal = sub.get("topupBalance")
    topup_tot = sub.get("topupTotal")
    topup_pct = None
    if isinstance(topup_bal, (int, float)) and isinstance(topup_tot, (int, float)) and topup_tot > 0:
        topup_pct = round(max(0.0, min(100.0, (topup_tot - topup_bal) * 100.0 / topup_tot)), 1)
    resets_at = usage.get("resetsAt")
    renews_at = agreement.get("currentPeriodEndTime")
    return {
        "tierId": tier.get("tierId") if isinstance(tier.get("tierId"), str) else None,
        "tierName": tier.get("name") if isinstance(tier.get("name"), str) else None,
        "isPaid": bool(tier.get("isPaid")),
        "percentUsed": max(0.0, min(100.0, float(pct_raw))),
        "quotaStatus": usage.get("quotaStatus") if isinstance(usage.get("quotaStatus"), str) else None,
        "resetsAt": int(resets_at) if isinstance(resets_at, (int, float)) and not isinstance(resets_at, bool) else None,
        "usageLabel": sub.get("usageRowLabel") if isinstance(sub.get("usageRowLabel"), str) else None,
        "usageValueLabel": sub.get("usageRowValueLabel") if isinstance(sub.get("usageRowValueLabel"), str) else None,
        "topupLabel": sub.get("topupRowLabel") if isinstance(sub.get("topupRowLabel"), str) else None,
        "topupValueLabel": sub.get("topupRowValueLabel") if isinstance(sub.get("topupRowValueLabel"), str) else None,
        "topupBalance": int(topup_bal) if isinstance(topup_bal, (int, float)) and not isinstance(topup_bal, bool) else None,
        "topupTotal": int(topup_tot) if isinstance(topup_tot, (int, float)) and not isinstance(topup_tot, bool) else None,
        "topupPercentUsed": topup_pct,
        "renewsAt": int(renews_at) if isinstance(renews_at, (int, float)) and not isinstance(renews_at, bool) else None,
        "fetchedAt": int(time.time() * 1000),
    }


def _load_cached_action_id():
    p = _action_cache_path()
    try:
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            aid = data.get("actionId")
            if isinstance(aid, str) and re.fullmatch(r"[0-9a-f]{40,}", aid):
                return aid
    except Exception:
        pass
    return None


def _save_cached_action_id(action_id):
    p = _action_cache_path()
    try:
        os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
        tmp = f"{p}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"actionId": action_id, "updatedAt": int(time.time() * 1000)}, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, p)
    except Exception:
        pass


def _clear_cached_action_id():
    try:
        p = _action_cache_path()
        if os.path.exists(p):
            os.remove(p)
    except OSError:
        pass


def _discover_action_id(cookie):
    sess = rq.Session(impersonate="chrome")
    created_sessions = [sess]
    tls = threading.local()
    sess_lock = threading.Lock()

    def get_chunk_sess():
        s = getattr(tls, "sess", None)
        if s is None:
            s = rq.Session(impersonate="chrome")
            tls.sess = s
            with sess_lock:
                created_sessions.append(s)
        return s

    def fetch_one_chunk(path):
        try:
            r = get_chunk_sess().get(f"{QUOTA_ORIGIN}{path}", headers={"Accept": "*/*"}, timeout=(8, 12))
            return r.text if r.status_code == 200 else ""
        except Exception:
            return ""

    try:
        page = sess.get(f"{QUOTA_ORIGIN}/", headers={"Cookie": cookie, "Accept": "text/html"}, timeout=(8, 15))
        if _is_signed_out_response(page):
            raise gw.AuthError("Cookie Muse đã hết hạn hoặc bị đăng xuất.")
        if page.status_code != 200:
            raise RuntimeError(f"muse.ai returned HTTP {page.status_code}")

        paths = list(dict.fromkeys("/_next/" + m for m in _CHUNK_PATH_RE.findall(page.text)))[:192]
        loader_match = None
        scanned_chars = 0
        all_chunks = []

        with ThreadPoolExecutor(max_workers=8) as pool:
            for i in range(0, len(paths), 8):
                batch = list(pool.map(fetch_one_chunk, paths[i:i + 8]))
                for body in batch:
                    if not body:
                        continue
                    m = _ACTION_ID_RE.search(body)
                    if m:
                        return m.group(1)
                    if loader_match is None and scanned_chars < 12 * 1024 * 1024:
                        all_chunks.append(body)
                        scanned_chars += len(body)
                if loader_match is None and all_chunks:
                    joined = "\n".join(all_chunks)
                    mod_m = re.search(r"\.A\((\d+)\)\.then\(\(\{[^}]*Settings", joined)
                    if mod_m:
                        mod = mod_m.group(1)
                        loader_match = re.search(
                            rf"[,{{\[]{mod},\w+=>\{{\w+\.v\(\w+=>Promise\.all\(\[([^\]]*)",
                            joined,
                        )

            if loader_match:
                settings_paths = list(
                    dict.fromkeys("/_next/" + m for m in _CHUNK_PATH_RE.findall(loader_match.group(1)))
                )[:32]
                for i in range(0, len(settings_paths), 8):
                    batch = list(pool.map(fetch_one_chunk, settings_paths[i:i + 8]))
                    for body in batch:
                        if not body:
                            continue
                        m = _ACTION_ID_RE.search(body)
                        if m:
                            return m.group(1)

        raise RuntimeError("Could not find fetchSubscriptionAction in muse.ai chunks")
    finally:
        for s in created_sessions:
            try:
                s.close()
            except Exception:
                pass


def _post_subscription_action(cookie, action_id):
    sess = rq.Session(impersonate="chrome")
    try:
        return sess.post(
            f"{QUOTA_ORIGIN}/",
            data=json.dumps([{"includeAgreement": True}]),
            headers={
                "Cookie": cookie,
                "Accept": "text/x-component",
                "Next-Action": action_id,
                "Origin": QUOTA_ORIGIN,
                "Sec-Fetch-Site": "same-origin",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Dest": "empty",
                "Content-Type": "text/plain;charset=UTF-8",
            },
            timeout=(8, 15),
        )
    finally:
        try:
            sess.close()
        except Exception:
            pass

_stdout_lock = threading.Lock()
_secrets_lock = threading.Lock()
_auth_secrets = set()
_gateway_secrets = set()
_active_proxy_url = ""
_orig_connect_websocket = gw.connect_websocket


def _set_auth_secrets(values):
    cleaned = {v for v in values if isinstance(v, str) and len(v) >= 6}
    with _secrets_lock:
        _auth_secrets.clear()
        _auth_secrets.update(cleaned)


def _register_gateway_secret(val):
    if isinstance(val, str) and len(val) >= 6:
        with _secrets_lock:
            _gateway_secrets.add(val)


def _clear_gateway_secrets():
    with _secrets_lock:
        _gateway_secrets.clear()


def _register_secret(val):
    _register_gateway_secret(val)


def _redact(msg):
    s = str(msg)
    with _secrets_lock:
        snapshot = sorted(_auth_secrets | _gateway_secrets, key=len, reverse=True)
    for sec in snapshot:
        s = s.replace(sec, "[REDACTED]")
    return s


def _apply_proxy_env(proxy_url):
    global _active_proxy_url
    clean = (proxy_url or "").strip()
    _active_proxy_url = clean
    if clean:
        for k in _PROXY_ENV_KEYS:
            os.environ[k] = clean
    else:
        for k in _PROXY_ENV_KEYS:
            os.environ.pop(k, None)
    os.environ["NO_PROXY"] = _NO_PROXY_VALUE
    os.environ["no_proxy"] = _NO_PROXY_VALUE


def _patched_connect_websocket(url, timeout, curl_options=None):
    proxy_url = _active_proxy_url
    if not proxy_url:
        return _orig_connect_websocket(url, timeout, curl_options=curl_options)
    ws = gw.WebSocket()
    kwargs = {
        "impersonate": "chrome",
        "timeout": timeout,
        "verify": True,
        "proxy": proxy_url,
    }
    if curl_options:
        kwargs["curl_options"] = curl_options
    ws.connect(url, **kwargs)
    return ws


gw.connect_websocket = _patched_connect_websocket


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
    auth_file = os.environ.get("MUSE_AUTH_FILE", AUTH_FILE)
    if not os.path.exists(auth_file):
        raise RuntimeError("Muse auth file not found. Configure cookie in Muse Setup.")
    with open(auth_file, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    cookie = _normalize_cookie(data.get("cookie", ""))
    if not cookie:
        raise RuntimeError("Muse cookie is empty. Configure hatch_sess in Muse Setup.")
    proxy_url = (data.get("proxyUrl") or "").strip()
    node_id = (data.get("nodeId") or "").strip() or secrets.token_hex(8)
    auth_secs = {cookie}
    if "=" in cookie:
        for part in cookie.split(";"):
            part = part.strip()
            if "=" in part:
                auth_secs.add(part.split("=", 1)[1].strip())
    if proxy_url:
        auth_secs.add(proxy_url)
        try:
            parsed = urllib.parse.urlsplit(proxy_url)
            if parsed.password:
                auth_secs.add(parsed.password)
                auth_secs.add(urllib.parse.unquote(parsed.password))
        except ValueError:
            pass
    _set_auth_secrets(auth_secs)
    _apply_proxy_env(proxy_url)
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
                raise gw.AuthError("api/session returned non-JSON response")
            if "vm_id" not in info:
                raise gw.GatewayError(-1, "VM unavailable; retry shortly")
            vm_id = info["vm_id"]

        r = _do_req("POST", "https://muse.ai/api/auth/check", headers=_patched_hatch_headers(cookies), data=b"")
        if r.status_code != 200:
            raise gw.AuthError(f"auth/check -> {r.status_code} (cookies expired? re-export)")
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
            raise gw.AuthError(f"hatch/token -> {r.status_code}")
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
        self._stream_meta = {}
        self._chunks = {}
        self.closed = False
        self.close_error = None
        now = time.monotonic()
        self.last_io_at = now
        self.last_rx_at = now
        self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
        self._io_thread.start()

    def _next_stream_id(self, max_queue=0, stream_kind="turn", on_overflow=None):
        with self._streams_lock:
            sid = self._stream_id
            self._stream_id += 1
            q = queue_mod.Queue(maxsize=max_queue)
            self._streams[sid] = q
            self._stream_meta[sid] = {"kind": stream_kind, "on_overflow": on_overflow}
            return sid, q

    def _build_plain_frames(self, service_id, frame_bytes):
        outer_bytes = gw.ServiceRequest(service=service_id, payload=frame_bytes).SerializeToString()
        total = max(1, (len(outer_bytes) + NOISE_CHUNK_MAX - 1) // NOISE_CHUNK_MAX)
        if total > NOISE_MAX_CHUNKS:
            raise ValueError(
                f"Payload too large for Noise framing ({len(outer_bytes)} bytes, {total} chunks > {NOISE_MAX_CHUNKS})"
            )
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        if not outer_bytes:
            return [
                gw.NoiseTransportFrame(
                    chunk_id=chunk_id,
                    chunk_index=0,
                    total_chunks=1,
                    payload=b"",
                ).SerializeToString()
            ]
        plains = []
        for idx in range(total):
            part = outer_bytes[idx * NOISE_CHUNK_MAX : (idx + 1) * NOISE_CHUNK_MAX]
            plains.append(
                gw.NoiseTransportFrame(
                    chunk_id=chunk_id,
                    chunk_index=idx,
                    total_chunks=total,
                    payload=part,
                ).SerializeToString()
            )
        return plains

    def close_stream(self, sid, send_reset=False):
        with self._streams_lock:
            self._streams.pop(sid, None)
            self._stream_meta.pop(sid, None)
        if send_reset and not self.closed:
            rst = gw.ServiceFrame(stream_id=sid)
            rst.reset.code = 0
            rst.reset.reason = "closed"
            plain = self._build_plain_frames(gw.SERVICE_IDS.get("daemon", 0), rst.SerializeToString())[0]
            self._outbox.put(("send_fire", plain))

    def _send_envelope(self, service_id, frame_bytes):
        if self.closed:
            raise RuntimeError("Gateway connection is closed")
        plains = self._build_plain_frames(service_id, frame_bytes)
        done_ev = threading.Event()
        err_box = [None]
        self._outbox.put(("send_batch", plains, done_ev, err_box))
        deadline = time.monotonic() + max(20.0, len(plains) * 1.5)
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
            if op == "send_batch":
                _, plains, done_ev, err_box = item
                try:
                    for plain in plains:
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
                    has_turn_streams = any(
                        meta.get("kind") != "watch" for meta in self._stream_meta.values()
                    )
                recv_timeout = 0.05 if has_turn_streams else 0.20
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
                on_overflow = None
                with self._streams_lock:
                    q = self._streams.get(sf.stream_id)
                    meta = self._stream_meta.get(sf.stream_id)
                    if meta:
                        on_overflow = meta.get("on_overflow")
                if q is not None:
                    try:
                        q.put_nowait(sf)
                    except queue_mod.Full:
                        if callable(on_overflow):
                            try:
                                on_overflow()
                            except Exception:
                                pass
                        kind = sf.WhichOneof("kind")
                        is_terminal = kind == "reset" or (
                            kind == "response" and sf.response.status >= 400
                        )
                        if is_terminal:
                            try:
                                q.get_nowait()
                            except queue_mod.Empty:
                                pass
                            try:
                                q.put_nowait(sf)
                            except queue_mod.Full:
                                pass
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
                if item[0] == "send_batch":
                    _, _, done_ev, err_box = item
                    if err_box[0] is None:
                        err_box[0] = err
                    done_ev.set()
            with self._streams_lock:
                for q in list(self._streams.values()):
                    try:
                        q.put_nowait(err)
                    except queue_mod.Full:
                        try:
                            q.get_nowait()
                        except queue_mod.Empty:
                            pass
                        try:
                            q.put_nowait(err)
                        except queue_mod.Full:
                            pass
                self._streams.clear()
                self._stream_meta.clear()
            try:
                self.ws.close()
            except Exception:
                pass

    def open_request(
        self,
        method,
        path_params=None,
        body=None,
        query=None,
        route=None,
        max_queue=0,
        stream_kind="turn",
        on_overflow=None,
    ):
        route = route or gw.ROUTES[method]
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
        sid, q = self._next_stream_id(
            max_queue=max_queue,
            stream_kind=stream_kind,
            on_overflow=on_overflow,
        )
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

    def download_file(self, ref, timeout=35, max_bytes=MAX_MEDIA_BYTES):
        path = gw.media_path(ref)
        sid, q = self.open_request("media.raw", route={"method": "media.raw", "http": "GET", "path": path})
        status = None
        content_type = None
        chunks = []
        total_bytes = 0
        finished = False
        deadline = time.monotonic() + timeout
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"media.raw timed out after {timeout}s")
                try:
                    sf = q.get(timeout=min(1.0, remaining))
                except queue_mod.Empty:
                    continue
                if isinstance(sf, Exception):
                    raise sf
                kind = sf.WhichOneof("kind")
                if kind == "response":
                    status = sf.response.status
                    for h in getattr(sf.response, "headers", ()) or ():
                        k = (getattr(h, "key", "") or "").lower()
                        if k == "content-type":
                            content_type = (getattr(h, "value", "") or "").split(";", 1)[0].strip() or None
                            break
                    if sf.response.body:
                        b = bytes(sf.response.body)
                        total_bytes += len(b)
                        if total_bytes > max_bytes:
                            raise ValueError(f"Media file exceeds {max_bytes} bytes limit")
                        chunks.append(b)
                    if sf.response.end_body:
                        finished = True
                        break
                elif kind == "body_chunk":
                    if sf.body_chunk.data:
                        b = bytes(sf.body_chunk.data)
                        total_bytes += len(b)
                        if total_bytes > max_bytes:
                            raise ValueError(f"Media file exceeds {max_bytes} bytes limit")
                        chunks.append(b)
                    if sf.body_chunk.end_body:
                        finished = True
                        break
                elif kind == "reset":
                    raise gw.GatewayError(-1, f"media reset {sf.reset.code}: {sf.reset.reason}")
        finally:
            self.close_stream(sid, send_reset=not finished)

        raw = b"".join(chunks)
        if status is not None and status >= 400:
            raise gw.GatewayError(status, raw.decode("utf-8", "replace")[:200])
        return raw, content_type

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

    def upload_file(self, remote_path, local_path, cancel_ev=None, timeout=60):
        """Upload a local file to Muse sandbox using fs.write (chunked + atomic rename when >512 KiB)."""
        clean_remote = remote_path.lstrip("/")
        size = os.path.getsize(local_path)
        if size <= 0 or size > MAX_INBOUND_ATTACHMENT_BYTES:
            raise ValueError(f"Invalid upload file size: {size} bytes")
        if size <= FS_UPLOAD_CHUNK_BYTES:
            if cancel_ev and cancel_ev.is_set():
                raise RuntimeError("Muse turn cancelled")
            with open(local_path, "rb") as fh:
                data = fh.read()
            self.call_json(
                "fs.write",
                body={
                    "path": clean_remote,
                    "data_base64": base64.b64encode(data).decode("ascii"),
                    "overwrite": True,
                    "append": False,
                    "create_parent": True,
                },
                timeout=timeout,
            )
            return clean_remote

        parent = clean_remote.rsplit("/", 1)[0] + "/" if "/" in clean_remote else ""
        part_path = f"{parent}.upload-{uuid.uuid4().hex}.part"
        renamed = False
        try:
            with open(local_path, "rb") as fh:
                chunk_idx = 0
                while True:
                    if cancel_ev and cancel_ev.is_set():
                        raise RuntimeError("Muse turn cancelled")
                    chunk = fh.read(FS_UPLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    self.call_json(
                        "fs.write",
                        body={
                            "path": part_path,
                            "data_base64": base64.b64encode(chunk).decode("ascii"),
                            "overwrite": chunk_idx == 0,
                            "append": chunk_idx != 0,
                            "create_parent": chunk_idx == 0,
                        },
                        timeout=timeout,
                    )
                    chunk_idx += 1
            st = self.call_json("fs.stat", body={"path": part_path}, timeout=15)
            if not isinstance(st, dict) or st.get("kind") != "file" or st.get("size") != size:
                raise RuntimeError("Uploaded file failed size validation on Muse sandbox")
            self.call_json(
                "fs.rename",
                body={
                    "source": part_path,
                    "destination": clean_remote,
                    "create_parent": True,
                    "overwrite": True,
                },
                timeout=20,
            )
            renamed = True
            return clean_remote
        except BaseException:
            if not renamed:
                try:
                    self.call_json("fs.delete", body={"path": part_path, "recursive": False}, timeout=10)
                except Exception:
                    pass
            raise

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


def _make_remote_upload_path(filename, idx):
    base = os.path.basename((filename or "attachment").replace("\\", "/")).strip().lstrip(".")
    if not base:
        base = f"attachment_{idx}"
    stem, ext = os.path.splitext(base)
    safe_stem = re.sub(r"[^a-zA-Z0-9._-]", "_", stem)[:60].strip("._") or f"file_{idx}"
    safe_ext = re.sub(r"[^a-zA-Z0-9.]", "", ext)[:16]
    if safe_ext and not safe_ext.startswith("."):
        safe_ext = "." + safe_ext
    return f"workspace/user/files/{safe_stem}_{idx}_{secrets.token_hex(3)}{safe_ext}"


def _normalize_prompt_for_hash(raw):
    if not isinstance(raw, str):
        return ""
    return re.sub(r"^[\s\ufeff]+|[\s\ufeff]+$", "", raw)


def _extract_text_val(val):
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        parts = []
        for item in val:
            if isinstance(item, str):
                if item:
                    parts.append(item)
            elif isinstance(item, dict):
                itype = item.get("type")
                if itype in (None, "text", "input_text"):
                    txt = item.get("text")
                    if not isinstance(txt, str):
                        txt = item.get("content")
                    if isinstance(txt, str) and txt:
                        parts.append(txt)
        return "\n".join(parts)
    if isinstance(val, dict):
        txt = val.get("text")
        if not isinstance(txt, str):
            txt = val.get("content")
        return txt if isinstance(txt, str) else ""
    return ""


def _extract_history_text(ev, payload):
    for candidate in (
        payload.get("content"),
        payload.get("items"),
        payload.get("display_text"),
        ev.get("display_text"),
    ):
        extracted = _extract_text_val(candidate)
        if extracted:
            return extracted
    return ""


def _prepare_chat_items(conn, prompt, attachments, cancel_ev):
    """Build native chat.stream items list, uploading oversized attachments via fs.write."""
    if not attachments:
        return [{"type": "text", "text": prompt}], []
    if not isinstance(attachments, list) or len(attachments) > MAX_INBOUND_ATTACHMENTS:
        raise ValueError(f"Too many attachments (max {MAX_INBOUND_ATTACHMENTS})")

    items = []
    uploaded_remote_paths = []
    remaining_inline_budget = INLINE_B64_BUDGET_BYTES

    try:
        for idx, att in enumerate(attachments):
            if cancel_ev and cancel_ev.is_set():
                raise RuntimeError("Muse turn cancelled")
            if not isinstance(att, dict):
                raise ValueError(f"Invalid attachment entry at index {idx}")
            local_path = att.get("path")
            if not isinstance(local_path, str) or not local_path:
                raise ValueError(f"Missing attachment path at index {idx}")
            if os.path.islink(local_path):
                raise ValueError(f"Refusing symlink attachment at index {idx}")
            if not os.path.isfile(local_path):
                raise ValueError(f"Attachment file not found at index {idx}")
            size = os.path.getsize(local_path)
            if size <= 0 or size > MAX_INBOUND_ATTACHMENT_BYTES:
                raise ValueError(
                    f"Attachment size out of range at index {idx}: {size} bytes (max {MAX_INBOUND_ATTACHMENT_BYTES})"
                )
            filename = os.path.basename((att.get("filename") or os.path.basename(local_path)).replace("\\", "/")).strip() or f"attachment_{idx}"
            raw_mime = att.get("mimeType") or "application/octet-stream"
            mime_type = str(raw_mime).split(";", 1)[0].strip().lower() or "application/octet-stream"

            est_b64 = ((size + 2) // 3) * 4
            if est_b64 <= remaining_inline_budget:
                with open(local_path, "rb") as fh:
                    raw_bytes = fh.read()
                b64 = base64.b64encode(raw_bytes).decode("ascii")
                remaining_inline_budget -= len(b64)
                item_type = "image" if mime_type in INLINE_IMAGE_MIMES else "file"
                items.append({
                    "type": item_type,
                    "mime_type": mime_type,
                    "data_base64": b64,
                    "filename": filename,
                })
            else:
                remote_path = _make_remote_upload_path(filename, idx)
                conn.upload_file(remote_path, local_path, cancel_ev=cancel_ev, timeout=60)
                uploaded_remote_paths.append(remote_path)
                items.append({
                    "type": "file_ref",
                    "mime_type": mime_type,
                    "path": remote_path,
                    "filename": filename,
                })
    except BaseException:
        for p in uploaded_remote_paths:
            try:
                conn.call_json("fs.delete", body={"path": p, "recursive": False}, timeout=10)
            except Exception:
                pass
        raise

    items.append({"type": "text", "text": prompt})
    return items, uploaded_remote_paths


class WorkerController:
    def __init__(self):
        self._conn_lock = threading.Lock()
        self._gw = None
        self._cfg = None
        self._conn_gen = 0
        self._watch_start_lock = threading.Lock()
        self._latest_watch_gen = 0
        self._stopped_watch_gen = 0
        self._watch_lock = threading.Lock()
        self._watch = None
        self._active_lock = threading.Lock()
        self._active = None  # {"reqId": str, "threadId": str|None, "cancel": threading.Event, "done": threading.Event}
        self._pending_reload = False

    def _stop_watcher(self, notify_disconnect=False, reason="gateway_closed"):
        with self._watch_lock:
            w = self._watch
            self._watch = None
        if w is None:
            return
        w["stop"].set()
        conn = w.get("conn")
        sid = w.get("sid")
        if conn is not None and sid is not None and not conn.closed:
            try:
                conn.close_stream(sid, send_reset=True)
            except Exception:
                pass
        th = w.get("thread")
        if th is not None and th is not threading.current_thread():
            th.join(timeout=1.5)
        if notify_disconnect:
            ev = {
                "type": "watcher_disconnected",
                "connGen": w.get("conn_gen"),
                "reason": reason,
                "isAuthError": False,
            }
            if w.get("watch_gen") is not None:
                ev["watchGen"] = w.get("watch_gen")
            emit(ev)

    def close_gateway(self):
        self._stop_watcher(notify_disconnect=True, reason="gateway_closed")
        with self._conn_lock:
            if self._gw is not None:
                try:
                    self._gw.close()
                except Exception:
                    pass
                self._gw = None
            _clear_gateway_secrets()

    def ensure_gateway(self, force_reconnect=False, defer_if_turn_busy=False, stop_watcher=True):
        if force_reconnect and stop_watcher and not defer_if_turn_busy:
            self._stop_watcher(notify_disconnect=True, reason="gateway_closed")
        with self._conn_lock:
            effective_force = bool(force_reconnect)
            if effective_force and defer_if_turn_busy:
                with self._active_lock:
                    if self._active is not None:
                        effective_force = False
            if effective_force and self._gw is not None:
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
            self._conn_gen += 1
            return conn, cfg

    def _current_conn_gen(self):
        with self._conn_lock:
            return self._conn_gen

    def handle_watch_start(self, req_id, force_reconnect=False, watch_gen=None):
        with self._watch_start_lock:
            if isinstance(watch_gen, int):
                if watch_gen < self._latest_watch_gen or watch_gen <= self._stopped_watch_gen:
                    emit({
                        "type": "watcher_ready",
                        "reqId": req_id,
                        "ok": False,
                        "error": "superseded",
                        "watchGen": watch_gen,
                    })
                    return
                self._latest_watch_gen = watch_gen
            try:
                with self._active_lock:
                    turn_busy = self._active is not None
                do_force = bool(force_reconnect) and not turn_busy
                if do_force:
                    self._stop_watcher(notify_disconnect=False)
                conn, _cfg = self.ensure_gateway(
                    force_reconnect=do_force,
                    defer_if_turn_busy=True,
                    stop_watcher=False,
                )
                conn_gen = self._current_conn_gen()
                with self._watch_lock:
                    cur = self._watch
                    if (
                        not do_force
                        and cur is not None
                        and not cur["stop"].is_set()
                        and not cur.get("overflowed")
                        and cur["conn_gen"] == conn_gen
                        and cur.get("ready")
                    ):
                        if isinstance(watch_gen, int):
                            cur["watch_gen"] = watch_gen
                        ev = {
                            "type": "watcher_ready",
                            "reqId": req_id,
                            "ok": True,
                            "vmId": conn.vm_id,
                            "primarySessionId": cur.get("primary_sid"),
                            "connGen": conn_gen,
                        }
                        if cur.get("watch_gen") is not None:
                            ev["watchGen"] = cur.get("watch_gen")
                        emit(ev)
                        return
                self._stop_watcher(notify_disconnect=False)

                stop_ev = threading.Event()
                overflow_state = {"count": 0, "last_emit": 0.0, "tripped": False}
                w_ref = {"state": None}

                def _on_overflow():
                    overflow_state["count"] += 1
                    overflow_state["tripped"] = True
                    st = w_ref["state"]
                    emit_wgen = watch_gen
                    sid_to_close = None
                    if st is not None:
                        with self._watch_lock:
                            st["overflowed"] = True
                            st["ready"] = False
                            emit_wgen = st.get("watch_gen")
                            sid_to_close = st.get("sid")
                    stop_ev.set()
                    now_m = time.monotonic()
                    if overflow_state["count"] == 1 or now_m - overflow_state["last_emit"] >= 2.0:
                        overflow_state["last_emit"] = now_m
                        ov_ev = {
                            "type": "watcher_overflow",
                            "connGen": conn_gen,
                            "dropped": overflow_state["count"],
                        }
                        if emit_wgen is not None:
                            ov_ev["watchGen"] = emit_wgen
                        emit(ov_ev)
                    if sid_to_close is not None and not conn.closed:
                        try:
                            conn.close_stream(sid_to_close, send_reset=True)
                        except Exception:
                            pass

                sid, q = conn.open_request(
                    "chat.subscribe",
                    body={"capabilities": ["chat_cancel", "delta_stream"]},
                    max_queue=512,
                    stream_kind="watch",
                    on_overflow=_on_overflow,
                )
                w_state = {
                    "stop": stop_ev,
                    "conn": conn,
                    "sid": sid,
                    "conn_gen": conn_gen,
                    "watch_gen": watch_gen,
                    "overflowed": False,
                    "ready": False,
                    "primary_sid": None,
                    "thread": None,
                }
                w_ref["state"] = w_state
                if overflow_state["tripped"]:
                    w_state["overflowed"] = True
                    stop_ev.set()
                    try:
                        conn.close_stream(sid, send_reset=True)
                    except Exception:
                        pass
                    ev = {
                        "type": "watcher_ready",
                        "reqId": req_id,
                        "ok": False,
                        "error": "watcher overflowed during start",
                        "isAuthError": False,
                        "connGen": conn_gen,
                    }
                    if watch_gen is not None:
                        ev["watchGen"] = watch_gen
                    emit(ev)
                    return

                def _wgen():
                    with self._watch_lock:
                        return w_state.get("watch_gen")

                def _emit_w(payload):
                    wg = _wgen()
                    if wg is not None:
                        payload["watchGen"] = wg
                    emit(payload)

                def _consumer():
                    buf = b""
                    emitted_ready = False
                    try:
                        while not stop_ev.is_set():
                            try:
                                sf = q.get(timeout=0.5)
                            except queue_mod.Empty:
                                continue
                            if isinstance(sf, Exception):
                                if not stop_ev.is_set():
                                    msg = _format_exc(sf)
                                    is_auth = isinstance(sf, gw.AuthError)
                                    if not emitted_ready:
                                        emitted_ready = True
                                        _emit_w({"type": "watcher_ready", "reqId": req_id, "ok": False, "error": msg, "isAuthError": is_auth, "connGen": conn_gen})
                                    else:
                                        _emit_w({"type": "watcher_disconnected", "connGen": conn_gen, "reason": msg, "isAuthError": is_auth})
                                break
                            kind = sf.WhichOneof("kind")
                            if kind == "response":
                                status = sf.response.status
                                if sf.response.body:
                                    buf += bytes(sf.response.body)
                                if status and status >= 400:
                                    msg = f"chat.subscribe HTTP {status}"
                                    is_auth = status in (401, 403)
                                    if not emitted_ready:
                                        emitted_ready = True
                                        _emit_w({"type": "watcher_ready", "reqId": req_id, "ok": False, "error": msg, "isAuthError": is_auth, "connGen": conn_gen})
                                    else:
                                        _emit_w({"type": "watcher_disconnected", "connGen": conn_gen, "reason": msg, "isAuthError": is_auth})
                                    break
                            elif kind == "body_chunk" and sf.body_chunk.data:
                                buf += bytes(sf.body_chunk.data)
                            elif kind == "reset":
                                if not stop_ev.is_set():
                                    msg = f"chat.subscribe reset {sf.reset.code}: {sf.reset.reason}"
                                    if not emitted_ready:
                                        emitted_ready = True
                                        _emit_w({"type": "watcher_ready", "reqId": req_id, "ok": False, "error": msg, "isAuthError": False, "connGen": conn_gen})
                                    else:
                                        _emit_w({"type": "watcher_disconnected", "connGen": conn_gen, "reason": msg, "isAuthError": False})
                                break
                            while b"\n" in buf:
                                line, buf = buf.split(b"\n", 1)
                                if not line.strip():
                                    continue
                                try:
                                    ev = json.loads(line.decode("utf-8", "replace"))
                                except json.JSONDecodeError:
                                    continue
                                if not isinstance(ev, dict):
                                    continue
                                ev_type = ev.get("event") or ev.get("type")
                                payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
                                if not emitted_ready and (
                                    ev_type == "res"
                                    or ev.get("type") == "res"
                                    or payload.get("subscribed")
                                ):
                                    with self._watch_lock:
                                        if w_state.get("overflowed") or stop_ev.is_set():
                                            break
                                        w_state["ready"] = True
                                        w_state["primary_sid"] = payload.get("session_id")
                                    emitted_ready = True
                                    _emit_w({
                                        "type": "watcher_ready",
                                        "reqId": req_id,
                                        "ok": True,
                                        "vmId": conn.vm_id,
                                        "primarySessionId": w_state["primary_sid"],
                                        "connGen": conn_gen,
                                    })
                                    continue
                                if ev_type in ("model_lock.updated", "agent.status", "task.status", "approvals.snapshot"):
                                    continue
                                if ev_type == "sessions.updated":
                                    sess = payload.get("session") if isinstance(payload.get("session"), dict) else None
                                    _emit_w({
                                        "type": "watcher_event",
                                        "connGen": conn_gen,
                                        "event": "sessions.updated",
                                        "sessionId": payload.get("session_id") or (sess or {}).get("session_id"),
                                        "change": payload.get("change"),
                                        "hasSession": sess is not None,
                                        "archived": sess.get("archived") if sess is not None else None,
                                        "isPrimary": sess.get("is_primary") if sess is not None else None,
                                        "isThread": sess.get("is_thread") if sess is not None else None,
                                        "updatedAtMs": payload.get("updated_at_ms") or (sess or {}).get("updated_at_ms"),
                                        "unreadCount": sess.get("unread_count") if sess is not None else None,
                                        "seq": ev.get("seq"),
                                        "tsMs": ev.get("ts_ms"),
                                    })
                                elif ev_type in ("message.user", "delta.text"):
                                    _emit_w({
                                        "type": "watcher_event",
                                        "connGen": conn_gen,
                                        "event": "main_chat_activity",
                                        "sessionId": payload.get("session_id") or w_state["primary_sid"],
                                        "messageId": payload.get("message_id") or ev.get("message_id"),
                                        "seq": ev.get("seq"),
                                        "tsMs": ev.get("ts_ms"),
                                    })
                    finally:
                        if not emitted_ready and w_state.get("overflowed"):
                            emitted_ready = True
                            _emit_w({
                                "type": "watcher_ready",
                                "reqId": req_id,
                                "ok": False,
                                "error": "watcher queue overflow",
                                "isAuthError": False,
                                "connGen": conn_gen,
                            })
                        try:
                            conn.close_stream(sid, send_reset=True)
                        except Exception:
                            pass
                        with self._watch_lock:
                            if self._watch is w_state:
                                self._watch = None

                th = threading.Thread(target=_consumer, daemon=True)
                w_state["thread"] = th
                with self._watch_lock:
                    self._watch = w_state
                th.start()
            except Exception as exc:
                msg = _format_exc(exc)
                is_auth = isinstance(exc, gw.AuthError)
                ev = {"type": "watcher_ready", "reqId": req_id, "ok": False, "error": msg, "isAuthError": is_auth}
                if watch_gen is not None:
                    ev["watchGen"] = watch_gen
                emit(ev)

    def handle_watch_stop(self, req_id, watch_gen=None):
        with self._watch_start_lock:
            if isinstance(watch_gen, int):
                if watch_gen < self._latest_watch_gen:
                    emit({
                        "type": "watcher_stopped",
                        "reqId": req_id,
                        "ok": True,
                        "stale": True,
                        "watchGen": watch_gen,
                    })
                    return
                self._latest_watch_gen = watch_gen
                self._stopped_watch_gen = max(self._stopped_watch_gen, watch_gen)
            self._stop_watcher(notify_disconnect=False)
            ev = {"type": "watcher_stopped", "reqId": req_id, "ok": True}
            if watch_gen is not None:
                ev["watchGen"] = watch_gen
            emit(ev)

    def handle_audit_sessions(self, req_id):
        try:
            conn, _cfg = self.ensure_gateway()
            res = conn.call_json("sessions.list", timeout=15)
            raw_sessions = res.get("sessions", []) if isinstance(res, dict) else []
            out = []
            for s in raw_sessions:
                if not isinstance(s, dict):
                    continue
                sid = s.get("session_id")
                if not sid:
                    continue
                out.append({
                    "sessionId": str(sid),
                    "isPrimary": bool(s.get("is_primary")),
                    "isThread": bool(s.get("is_thread")),
                    "archived": bool(s.get("archived")),
                    "createdAtMs": s.get("created_at_ms"),
                    "updatedAtMs": s.get("updated_at_ms"),
                    "unreadCount": s.get("unread_count"),
                    "status": s.get("status"),
                })
            emit({
                "type": "audit_sessions_result",
                "reqId": req_id,
                "ok": True,
                "vmId": conn.vm_id,
                "sessions": out,
            })
        except Exception as exc:
            http_status = exc.status if isinstance(exc, gw.GatewayError) and isinstance(getattr(exc, "status", None), int) else None
            emit({
                "type": "audit_sessions_result",
                "reqId": req_id,
                "ok": False,
                "error": _format_exc(exc),
                "httpStatus": http_status,
            })

    def handle_audit_history(self, req_id, thread_id=None, limit=20):
        try:
            conn, _cfg = self.ensure_gateway()
            safe_limit = max(1, min(50, int(limit or 20)))
            body = {"limit": safe_limit}
            if thread_id:
                body["session_id"] = str(thread_id)
            res = conn.call_json("chat.history", body=body, timeout=15)
            events_in = res.get("chat_events", []) if isinstance(res, dict) else []
            events_out = []
            for ev in events_in:
                if not isinstance(ev, dict):
                    continue
                p = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
                cc = ev.get("chat_context") if isinstance(ev.get("chat_context"), dict) else (
                    p.get("chat_context") if isinstance(p.get("chat_context"), dict) else {}
                )
                meta = p.get("metadata") if isinstance(p.get("metadata"), dict) else {}
                raw_text = _extract_history_text(ev, p)
                trimmed = _normalize_prompt_for_hash(raw_text)
                content_sha = hashlib.sha256(trimmed.encode("utf-8")).hexdigest() if trimmed else None
                events_out.append({
                    "seq": ev.get("seq"),
                    "eventName": ev.get("event_name") or ev.get("event") or "",
                    "role": ev.get("role") or p.get("role"),
                    "messageId": p.get("message_id") or ev.get("message_id"),
                    "occurredAtMs": ev.get("occurred_at_ms"),
                    "deviceId": cc.get("device_id") or None,
                    "clientDeviceId": meta.get("client_device_id") or None,
                    "contentSha256": content_sha,
                    "hasKstudioHeader": trimmed.startswith("[K Studio"),
                    "status": p.get("status"),
                })
            emit({
                "type": "audit_history_result",
                "reqId": req_id,
                "ok": True,
                "vmId": conn.vm_id,
                "sessionId": str(thread_id) if thread_id else None,
                "transcriptRevision": res.get("transcript_revision") if isinstance(res, dict) else None,
                "hasMore": bool(res.get("has_more")) if isinstance(res, dict) else False,
                "events": events_out,
            })
        except Exception as exc:
            http_status = exc.status if isinstance(exc, gw.GatewayError) and isinstance(getattr(exc, "status", None), int) else None
            emit({
                "type": "audit_history_result",
                "reqId": req_id,
                "ok": False,
                "sessionId": str(thread_id) if thread_id else None,
                "error": _format_exc(exc),
                "httpStatus": http_status,
            })

    def handle_ping(self):
        with self._conn_lock:
            connected = bool(self._gw is not None and not self._gw.closed)
            vm_prefix = self._gw.vm_id[:8] if connected and self._gw.vm_id else None
        emit({"type": "pong", "connected": connected, "vmIdPrefix": vm_prefix})

    def handle_quota(self, req_id):
        try:
            cfg = load_auth_config()
            cookie = cfg["cookie"]
            action_id = _load_cached_action_id()
            resp = _post_subscription_action(cookie, action_id) if action_id else None
            if resp is None or (not _is_signed_out_response(resp) and resp.status_code in (400, 404, 409)):
                _clear_cached_action_id()
                action_id = _discover_action_id(cookie)
                resp = _post_subscription_action(cookie, action_id)
                if not _is_signed_out_response(resp) and resp.status_code in (400, 404, 409):
                    raise RuntimeError(f"muse.ai subscription action rejected (HTTP {resp.status_code})")
            if _is_signed_out_response(resp):
                raise gw.AuthError("Cookie Muse đã hết hạn hoặc bị đăng xuất.")
            if resp.status_code != 200:
                raise RuntimeError(f"muse.ai returned HTTP {resp.status_code}")
            quota = _parse_subscription_response(resp.text)
            _save_cached_action_id(action_id)
            emit({"type": "quota_result", "reqId": req_id, "ok": True, "quota": quota, "error": None})
        except Exception as exc:
            emit({"type": "quota_result", "reqId": req_id, "ok": False, "quota": None, "error": _format_exc(exc)})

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

    def handle_test(self, req_id=None):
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
                "reqId": req_id,
                "ok": True,
                "vmIdPrefix": vm_prefix,
                "latencyMs": latency_ms,
                "error": None,
            })
        except Exception as exc:
            latency_ms = int((time.monotonic() - t0) * 1000)
            emit({
                "type": "test_result",
                "reqId": req_id,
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
        attachments = msg.get("attachments") or []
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
                self._execute_turn(req_id, thread_id, title, prompt, attachments, cancel_ev)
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

    def _execute_turn(self, req_id, thread_id, title, prompt, attachments, cancel_ev):
        last_err = None
        for attempt in range(2):
            sent_prompt = False
            uploaded_remote_paths = []
            conn = None

            def _cleanup_unsent_uploads():
                if conn is None or not uploaded_remote_paths:
                    return
                for p in list(uploaded_remote_paths):
                    try:
                        conn.call_json("fs.delete", body={"path": p, "recursive": False}, timeout=10)
                    except Exception:
                        pass
                uploaded_remote_paths.clear()

            try:
                conn, cfg = self.ensure_gateway(force_reconnect=(attempt > 0))
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return
                node_id = cfg["nodeId"]
                active_tid = thread_id
                if not active_tid:
                    active_tid = self._start_thread(conn, title)
                    emit({"type": "thread", "reqId": req_id, "threadId": active_tid, "vmId": conn.vm_id})
                with self._active_lock:
                    if self._active and self._active["reqId"] == req_id:
                        self._active["threadId"] = active_tid
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return

                # Upload oversized file_ref attachments BEFORE opening chat.subscribe so slow uploads cannot expire it.
                chat_items, uploaded_remote_paths = _prepare_chat_items(conn, prompt, attachments, cancel_ev)
                if cancel_ev.is_set():
                    _cleanup_unsent_uploads()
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
                            _cleanup_unsent_uploads()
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
                            if resp_status == 404 and thread_id:
                                raise ThreadNotFoundError("Muse thread not found")
                            if resp_status and resp_status >= 400:
                                raise gw.GatewayError(resp_status, f"gateway HTTP {resp_status}")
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
                        _cleanup_unsent_uploads()
                        emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                        return

                    sent_prompt = True
                    emit({
                        "type": "send_started",
                        "reqId": req_id,
                        "threadId": active_tid,
                        "vmId": conn.vm_id,
                    })
                    send_ack = conn.open_chat_stream(
                        body={
                            "items": chat_items,
                            "node_id": node_id,
                            "session_id": active_tid,
                            "capabilities": {},
                        },
                        timeout=45 if attachments else 25,
                    )
                    user_msg_id = None
                    user_seq = None
                    if isinstance(send_ack, dict):
                        user_msg_id = send_ack.get("message_id") or (send_ack.get("payload") or {}).get("message_id")
                    if user_msg_id:
                        emit({
                            "type": "user_message_ack",
                            "reqId": req_id,
                            "threadId": active_tid,
                            "messageId": str(user_msg_id),
                            "vmId": conn.vm_id,
                        })

                    full_text = ""
                    bubble_text = ""
                    active_msg_id = None
                    bubbles_done = 0
                    saw_task_running = False
                    task_terminal_at = None
                    task_terminal_status = None
                    last_msg_done_at = None
                    agent_online = False
                    presentations = {}
                    option_groups = {}
                    stripper = _WidgetPlaceholderStripper()

                    def append_text(chunk):
                        nonlocal full_text, bubble_text
                        if chunk:
                            bubble_text += chunk
                            full_text += chunk
                            emit({"type": "delta", "reqId": req_id, "delta": chunk})
                    resources_by_path = {}
                    turn_deadline = time.monotonic() + 600

                    def process_event(ev):
                        nonlocal stripper
                        nonlocal full_text, bubble_text, active_msg_id, bubbles_done
                        nonlocal saw_task_running, task_terminal_at, task_terminal_status, last_msg_done_at, agent_online, user_msg_id, user_seq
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
                            seq_val = ev.get("seq") or p.get("seq") or p.get("chat_event_seq")
                            if isinstance(seq_val, int) and not isinstance(seq_val, bool):
                                user_seq = max(user_seq or 0, seq_val)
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

                        if et == "delta.presentation":
                            if p.get("role") != "user":
                                ev_res = _extract_resources(ev)
                                for r in ev_res:
                                    resources_by_path.setdefault(r["path"], r)
                                if not ev_res:
                                    c = _extract_card(p)
                                    if c:
                                        presentations[_card_dedup_key(c)] = c
                            return False

                        if et == "message.assistant":
                            for r in _extract_resources(ev):
                                resources_by_path.setdefault(r["path"], r)
                            for opts in _extract_options(p):
                                    _add_options(option_groups, opts)
                            return False

                        if et == "delta.message_start":
                            reply_to = p.get("reply_to_message_id")
                            if user_msg_id and reply_to and reply_to != user_msg_id:
                                return False
                            active_msg_id = p.get("message_id") or "active"
                            stripper = _WidgetPlaceholderStripper()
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
                            append_text(stripper.push(chunk))
                            return False

                        if et == "delta.message_done":
                            if active_msg_id and p.get("message_id") and p.get("message_id") != active_msg_id:
                                return False
                            append_text(stripper.finish())
                            if not bubble_text:
                                fallback = p.get("display_text") or p.get("text") or p.get("content") or ""
                                if isinstance(fallback, str) and fallback:
                                    fallback = _WIDGET_PLACEHOLDER_RE.sub("", fallback).strip()
                                    fallback = re.sub(r"\n{3,}", "\n\n", fallback)
                                if isinstance(fallback, str) and fallback:
                                    bubble_text = fallback
                                    full_text += fallback
                                    emit({"type": "delta", "reqId": req_id, "delta": fallback})
                            active_msg_id = None
                            bubbles_done += 1
                            last_msg_done_at = time.monotonic()
                            return False

                        return False

                    completed_normally = False
                    while time.monotonic() < turn_deadline:
                        if cancel_ev.is_set():
                            emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                            return
                        now = time.monotonic()
                        if task_terminal_at is not None and task_terminal_status == "completed":
                            if active_msg_id is None and bubbles_done > 0 and now - task_terminal_at >= 0.35:
                                completed_normally = True
                                break
                            if now - task_terminal_at >= 0.8:
                                completed_normally = True
                                break
                        if not saw_task_running and bubbles_done > 0 and active_msg_id is None and agent_online and last_msg_done_at and now - last_msg_done_at >= 2.0:
                            completed_normally = True
                            break

                        try:
                            sf = sub_q.get(timeout=0.3)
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
                                completed_normally = True
                                break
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

                    if not completed_normally:
                        raise TimeoutError("Muse turn timed out waiting for completion")
                finally:
                    conn.close_stream(sub_sid, send_reset=True)

                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return

                if active_msg_id:
                    append_text(stripper.finish())

                # Post-turn catch-up: capture trailing delta.presentation cards, quick-reply options, and media
                try:
                    hist = conn.call_json("chat.history", body={"session_id": active_tid, "limit": 20}, timeout=8)
                    events = sorted((hist.get("chat_events") or []) if isinstance(hist, dict) else [], key=lambda e: e.get("seq") or 0)
                    anchor_idx = -1
                    for idx_ev, ev in enumerate(events):
                        ename = ev.get("event_name") or ev.get("event") or ""
                        ep = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
                        if ename == "message.user":
                            if user_msg_id and (ep.get("message_id") == user_msg_id or ev.get("message_id") == user_msg_id):
                                anchor_idx = idx_ev
                            elif user_seq is not None and (ev.get("seq") == user_seq or ep.get("chat_event_seq") == user_seq):
                                anchor_idx = idx_ev
                    if anchor_idx == -1:
                        for idx_ev, ev in enumerate(events):
                            if (ev.get("event_name") or ev.get("event") or "") == "message.user":
                                anchor_idx = idx_ev
                    tail_events = events[anchor_idx + 1:] if anchor_idx >= 0 else events
                    for ev in tail_events:
                        ename = ev.get("event_name") or ev.get("event") or ""
                        ep = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
                        if ename == "delta.presentation" and ep.get("role") != "user":
                            ev_res = _extract_resources(ev)
                            for r in ev_res:
                                resources_by_path.setdefault(r["path"], r)
                            if not ev_res:
                                c = _extract_card(ep)
                                if c:
                                    presentations[_card_dedup_key(c)] = c
                        elif ename == "message.assistant":
                            for r in _extract_resources(ev):
                                resources_by_path.setdefault(r["path"], r)
                            for opts in _extract_options(ep):
                                    _add_options(option_groups, opts)
                except Exception:
                    pass

                if resources_by_path and not cancel_ev.is_set():
                    explicit_stage = os.environ.get("MUSE_STAGE_DIR", "").strip()
                    if explicit_stage:
                        stage_dir = explicit_stage
                        os.makedirs(stage_dir, mode=0o700, exist_ok=True)
                    else:
                        stage_dir = os.path.join(tempfile.gettempdir(), f"{_STAGE_PREFIX}{req_id}")
                        os.makedirs(stage_dir, mode=0o700, exist_ok=True)
                    for idx_r, res in enumerate(list(resources_by_path.values())[:MAX_MEDIA_PER_TURN]):
                        if cancel_ev.is_set():
                            break
                        ref_path = res.get("path") or ""
                        raw_name = (
                            res.get("label")
                            or os.path.basename(urllib.parse.unquote(ref_path.split("?", 1)[0]).rstrip("/"))
                            or f"muse-file-{idx_r + 1}"
                        )
                        try:
                            data, ct = conn.download_file(res, timeout=30, max_bytes=MAX_MEDIA_BYTES)
                            mime_val = res.get("mime") or ct
                            safe_name = re.sub(r"[^a-zA-Z0-9._-]", "_", os.path.basename(raw_name)).lstrip(".")[:70] or f"muse-file-{idx_r + 1}"
                            if "." not in safe_name and isinstance(mime_val, str) and mime_val:
                                guessed_ext = mimetypes.guess_extension(mime_val.split(";", 1)[0].strip()) or ""
                                if guessed_ext:
                                    safe_name += guessed_ext
                            name_prefix = f"{req_id}_" if explicit_stage else ""
                            temp_path = os.path.join(stage_dir, f"{name_prefix}{idx_r}_{uuid.uuid4().hex[:8]}_{safe_name}")
                            with open(temp_path, "wb") as f:
                                f.write(data)
                            os.chmod(temp_path, 0o600)
                            emit({
                                "type": "media",
                                "reqId": req_id,
                                "tempPath": temp_path,
                                "filename": safe_name,
                                "mime": mime_val,
                                "kind": res.get("kind") or "file",
                                "label": res.get("label") or safe_name,
                                "bytes": len(data),
                            })
                        except Exception as dl_exc:
                            note = f"> ⚠️ Không thể tải tệp đính kèm ({_clean_md_label(raw_name)}): {_format_exc(dl_exc)}"
                            chunk = f"\n\n{note}" if full_text else note
                            full_text += chunk
                            emit({"type": "delta", "reqId": req_id, "delta": chunk})

                for idx, widget in enumerate(_turn_widgets(presentations, option_groups, full_text)):
                    if idx >= MAX_WIDGETS_PER_TURN or cancel_ev.is_set():
                        break
                    emit({"type": "widget", "reqId": req_id, "widget": widget})

                emit({"type": "done", "reqId": req_id, "threadId": active_tid, "vmId": conn.vm_id, "text": full_text})
                return
            except Exception as exc:
                if not sent_prompt:
                    _cleanup_unsent_uploads()
                if cancel_ev.is_set():
                    emit({"type": "error", "reqId": req_id, "error": "Muse turn cancelled"})
                    return
                if isinstance(exc, ThreadNotFoundError) and not sent_prompt:
                    emit({"type": "error", "reqId": req_id, "code": "THREAD_NOT_FOUND", "error": "Muse thread not found"})
                    return
                if not sent_prompt and isinstance(exc, (ValueError, OSError)):
                    raise
                last_err = exc
                msg = str(exc)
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
    _cleanup_stale_media_dirs()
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
            threading.Thread(target=ctrl.handle_test, args=(msg.get("reqId"),), daemon=True).start()
        elif cmd == "quota":
            threading.Thread(target=ctrl.handle_quota, args=(msg.get("reqId"),), daemon=True).start()
        elif cmd == "watch_start":
            threading.Thread(
                target=ctrl.handle_watch_start,
                args=(msg.get("reqId"), bool(msg.get("forceReconnect", False)), msg.get("watchGen")),
                daemon=True,
            ).start()
        elif cmd == "watch_stop":
            threading.Thread(
                target=ctrl.handle_watch_stop,
                args=(msg.get("reqId"), msg.get("watchGen")),
                daemon=True,
            ).start()
        elif cmd == "audit_sessions":
            threading.Thread(target=ctrl.handle_audit_sessions, args=(msg.get("reqId"),), daemon=True).start()
        elif cmd == "audit_history":
            threading.Thread(
                target=ctrl.handle_audit_history,
                args=(msg.get("reqId"), msg.get("threadId"), msg.get("limit", 20)),
                daemon=True,
            ).start()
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
