import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("muse-worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WidgetTests(unittest.TestCase):
    def strip(self, chunks):
        stream = worker._WidgetPlaceholderStripper()
        return "".join(stream.push(part) for part in chunks) + stream.finish()

    def test_boundaries(self):
        for marker in ("[[hatch_widget:abc_123]]", "[hatch_widget:x]"):
            text = "A \t" + marker + " B"
            self.assertEqual(self.strip([text]), "A B")
            self.assertEqual(self.strip(text), "A B")
            for i in range(len(text) + 1):
                self.assertEqual(self.strip([text[:i], text[i:]]), "A B")

    def test_spacing_and_eof(self):
        self.assertEqual(self.strip("A\n\n [[hatch_widget:a]]\n[hatch_widget:b]\nB"), "A\n\nB")
        self.assertEqual(self.strip("A [hatch"), "A [hatch")
        self.assertEqual(self.strip("A [[hatch_widget:x]"), "A")

    def test_links(self):
        stream = worker._WidgetPlaceholderStripper()
        for link in ("[text](https://example.com)", "[1]"):
            self.assertEqual(stream.push("["), "")
            self.assertEqual(stream.push(link[1:]), link)

    def test_history(self):
        cards, groups = {}, {}
        for title in ("Demo  title", " Demo title "):
            card = dict(id=None, title=title, url="javascript:alert(1)")
            cards[worker._card_dedup_key(card)] = card
            worker._add_options(groups, [title.strip().split()[0], " yes " if len(groups) else "yes"])
        card, choices = worker._turn_widgets(cards, groups, "")
        self.assertNotIn("url", card)
        self.assertEqual(choices["options"][-1], {"label": "yes", "prompt": "yes"})
        for url in ("http://example.org", "https://example.org"):
            source = {"x": dict(kind="external_link", title="Demo", url=url)}
            self.assertEqual(next(worker._turn_widgets(source, {}, ""))["url"], url)
            self.assertEqual(list(worker._turn_widgets(source, {}, url)), [])


class MultiAccountWorkerTests(unittest.TestCase):
    def test_apply_proxy_env_sets_and_clears_all_keys(self):
        import os
        saved = {k: os.environ.get(k) for k in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy")}
        try:
            worker._apply_proxy_env("http://u:p@127.0.0.1:8080")
            for k in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
                self.assertEqual(os.environ.get(k), "http://u:p@127.0.0.1:8080")
            self.assertEqual(os.environ.get("NO_PROXY"), "localhost,127.0.0.1")
            self.assertEqual(os.environ.get("no_proxy"), "localhost,127.0.0.1")

            worker._apply_proxy_env("")
            for k in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
                self.assertNotIn(k, os.environ)
            self.assertEqual(os.environ.get("NO_PROXY"), "localhost,127.0.0.1")
        finally:
            worker._apply_proxy_env("")
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_patched_connect_websocket_passes_only_proxy_not_proxies(self):
        captured = {}

        class FakeWS:
            def connect(self, url, **kwargs):
                captured["url"] = url
                captured["kwargs"] = kwargs

        orig_ws = worker.gw.WebSocket
        try:
            worker.gw.WebSocket = FakeWS
            worker._apply_proxy_env("http://user:pass@proxy.local:3128")
            worker._patched_connect_websocket("wss://muse.example/ws", 15)
            self.assertEqual(captured["url"], "wss://muse.example/ws")
            self.assertEqual(captured["kwargs"].get("proxy"), "http://user:pass@proxy.local:3128")
            self.assertNotIn("proxies", captured["kwargs"])
        finally:
            worker._apply_proxy_env("")
            worker.gw.WebSocket = orig_ws

    def test_secret_isolation_clears_only_gateway_secrets(self):
        worker._set_auth_secrets(["auth_cookie_secret_12345"])
        worker._register_gateway_secret("gw_ephemeral_token_67890")
        self.assertNotIn("auth_cookie_secret_12345", worker._redact("x auth_cookie_secret_12345 y"))
        self.assertNotIn("gw_ephemeral_token_67890", worker._redact("x gw_ephemeral_token_67890 y"))
        worker._clear_gateway_secrets()
        self.assertNotIn("auth_cookie_secret_12345", worker._redact("x auth_cookie_secret_12345 y"))
        self.assertIn("gw_ephemeral_token_67890", worker._redact("x gw_ephemeral_token_67890 y"))
        worker._set_auth_secrets([])

    def test_action_cache_path_is_scoped_per_account_auth_file(self):
        import os
        saved = os.environ.get("MUSE_AUTH_FILE")
        try:
            os.environ["MUSE_AUTH_FILE"] = "/tmp/muse-profiles/acc_a/muse-auth.json"
            path_a = worker._action_cache_path()
            os.environ["MUSE_AUTH_FILE"] = "/tmp/muse-profiles/acc_b/muse-auth.json"
            path_b = worker._action_cache_path()
            self.assertEqual(path_a, "/tmp/muse-profiles/acc_a/muse-action-id.json")
            self.assertEqual(path_b, "/tmp/muse-profiles/acc_b/muse-action-id.json")
            self.assertNotEqual(path_a, path_b)
        finally:
            if saved is None:
                os.environ.pop("MUSE_AUTH_FILE", None)
            else:
                os.environ["MUSE_AUTH_FILE"] = saved

    def test_thread_not_found_emits_typed_error_without_internal_retry(self):
        import threading
        self.assertTrue(issubclass(worker.ThreadNotFoundError, Exception))
        emitted = []
        calls = {"count": 0}
        ctrl = worker.WorkerController()
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            def open_request(self, method, body=None):
                calls["count"] += 1
                raise worker.ThreadNotFoundError("thread vanished")

        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False: (FakeConn(), {"nodeId": "n1"})
            ctrl._execute_turn("r-tnf", "missing-thread", "T", "hi", [], threading.Event())
            self.assertEqual(calls["count"], 1)
            err_events = [e for e in emitted if e.get("type") == "error"]
            self.assertEqual(len(err_events), 1)
            self.assertEqual(err_events[0].get("code"), "THREAD_NOT_FOUND")
            self.assertEqual(err_events[0].get("reqId"), "r-tnf")
        finally:
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw


class IntrusionWatcherWorkerTests(unittest.TestCase):
    def test_io_loop_cleans_up_send_batch_on_ws_close(self):
        import queue as queue_mod
        import threading

        g = object.__new__(worker.MultiplexedGateway)
        g.closed = False
        g.close_error = None
        g._outbox = queue_mod.Queue()
        g._streams_lock = threading.Lock()
        g._streams = {}
        g._stream_meta = {}
        g._chunks = {}
        g.last_io_at = 0.0
        g.last_rx_at = 0.0

        class ClosedWS:
            def close(self):
                pass

        g.ws = ClosedWS()
        done_ev = threading.Event()
        err_box = [None]
        g._outbox.put(("send_batch", [], done_ev, err_box))
        g._drain_outbox = lambda: False

        g._io_loop()
        self.assertTrue(g.closed)
        self.assertTrue(done_ev.is_set())
        self.assertIsNotNone(err_box[0])

    def test_io_loop_watch_queue_overflow_fires_callback_without_blocking(self):
        import queue as queue_mod
        import threading
        import time

        overflow_calls = []

        class FakeNoise:
            def decrypt(self, data):
                return data

        class TwoFrameWS:
            def __init__(self, frame_bytes):
                self._frames = [frame_bytes, frame_bytes]

            def recv(self, timeout=0.2):
                if self._frames:
                    return self._frames.pop(0), 0
                return b"", worker.CurlWsFlag.CLOSE

            def close(self):
                pass

        sf = worker.gw.ServiceFrame(stream_id=7)
        sr = worker.gw.ServiceResponse(payload=sf.SerializeToString())
        ntf = worker.gw.NoiseTransportFrame(payload=sr.SerializeToString(), total_chunks=1)
        raw = ntf.SerializeToString()

        g = object.__new__(worker.MultiplexedGateway)
        g.closed = False
        g.close_error = None
        g.noise = FakeNoise()
        g.ws = TwoFrameWS(raw)
        g._outbox = queue_mod.Queue()
        g._streams_lock = threading.Lock()
        q = queue_mod.Queue(maxsize=1)
        g._streams = {7: q}
        g._stream_meta = {
            7: {"kind": "watch", "on_overflow": lambda: overflow_calls.append(1)}
        }
        g._chunks = {}
        g.last_io_at = time.monotonic()
        g.last_rx_at = time.monotonic()
        g._drain_outbox = lambda: True

        g._io_loop()
        self.assertEqual(len(overflow_calls), 1)
        self.assertEqual(q.qsize(), 1)

    def test_handle_audit_history_hashes_text_and_redacts_raw_prompt_and_lease(self):
        import hashlib
        import json

        emitted = []
        ctrl = worker.WorkerController()
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway
        raw_prompt = "[K Studio · leaseToken: deadbeefcafebabe0011223344556677]\nSecret prompt body"

        class FakeConn:
            vm_id = "vm-audit-1"

            def call_json(self, method, body=None, timeout=15):
                self.last = (method, body)
                return {
                    "transcript_revision": 42,
                    "has_more": False,
                    "chat_events": [
                        {
                            "seq": 10,
                            "event_name": "message.user",
                            "role": "user",
                            "occurred_at_ms": 1700000000000,
                            "payload": {
                                "message_id": "msg-1",
                                "content": f"  {raw_prompt}  ",
                                "chat_context": {"device_id": "node-abc"},
                                "metadata": {"client_device_id": "meta-xyz"},
                            },
                        }
                    ],
                }

        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False: (FakeConn(), {"nodeId": "node-abc"})
            ctrl.handle_audit_history("req-h1", thread_id="t-1", limit=15)
            self.assertEqual(len(emitted), 1)
            out = emitted[0]
            self.assertEqual(out["type"], "audit_history_result")
            self.assertTrue(out["ok"])
            self.assertEqual(out["transcriptRevision"], 42)
            self.assertFalse(out["hasMore"])
            ev = out["events"][0]
            expected_sha = hashlib.sha256(raw_prompt.strip().encode("utf-8")).hexdigest()
            self.assertEqual(ev["contentSha256"], expected_sha)
            self.assertTrue(ev["hasKstudioHeader"])
            self.assertEqual(ev["deviceId"], "node-abc")
            serialized = json.dumps(out)
            self.assertNotIn("deadbeefcafebabe0011223344556677", serialized)
            self.assertNotIn("Secret prompt body", serialized)
        finally:
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw

    def test_watch_start_forwards_sessions_updated_and_close_gateway_notifies_disconnect(self):
        import json
        import queue as queue_mod
        import threading
        import time

        emitted = []
        closed_sids = []
        ctrl = worker.WorkerController()
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            vm_id = "vm-watch-1"
            closed = False

            def __init__(self):
                self.q = queue_mod.Queue()

            def open_request(self, method, body=None, max_queue=0, stream_kind="turn", on_overflow=None):
                self.sub_args = (method, body, max_queue, stream_kind, callable(on_overflow))
                return 99, self.q

            def close_stream(self, sid, send_reset=True):
                closed_sids.append(sid)

            def close(self):
                self.closed = True

        fake_conn = FakeConn()
        events_payloads = [
            {"event": "res", "payload": {"subscribed": True, "session_id": "primary-1"}},
            {
                "event": "sessions.updated",
                "payload": {"change": "session.start", "session": {"session_id": "t-new", "archived": False}},
            },
            {
                "event": "sessions.updated",
                "payload": {"change": "session.archive", "session": {"session_id": "t-new", "archived": True}},
            },
            {
                "event": "sessions.updated",
                "payload": {"change": "session.delete", "session_id": "t-new"},
            },
        ]
        stream_data = "".join(f"{json.dumps(p)}\n" for p in events_payloads).encode("utf-8")
        sf = worker.gw.ServiceFrame(stream_id=99)
        sf.response.status = 200
        sf.response.body = stream_data
        fake_conn.q.put(sf)

        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False, **_kw: (fake_conn, {"nodeId": "node-1"})
            ctrl._gw = fake_conn
            ctrl._conn_gen = 3
            ctrl.handle_watch_start("req-w1")

            deadline = time.time() + 2.0
            while time.time() < deadline:
                if len([e for e in emitted if e.get("type") == "watcher_event"]) >= 3:
                    break
                time.sleep(0.02)

            self.assertEqual(fake_conn.sub_args[0], "chat.subscribe")
            self.assertEqual(fake_conn.sub_args[2], 512)
            self.assertEqual(fake_conn.sub_args[3], "watch")
            self.assertTrue(fake_conn.sub_args[4])

            ready = [e for e in emitted if e.get("type") == "watcher_ready"]
            self.assertEqual(len(ready), 1)
            self.assertTrue(ready[0]["ok"])
            self.assertEqual(ready[0]["primarySessionId"], "primary-1")

            w_events = [e for e in emitted if e.get("type") == "watcher_event"]
            self.assertEqual(len(w_events), 3)
            self.assertEqual(
                [e["change"] for e in w_events],
                ["session.start", "session.archive", "session.delete"],
            )

            ctrl.close_gateway()
            self.assertIn(99, closed_sids)
            disc = [e for e in emitted if e.get("type") == "watcher_disconnected"]
            self.assertEqual(len(disc), 1)
            self.assertEqual(disc[0]["connGen"], 3)
            self.assertEqual(disc[0]["reason"], "gateway_closed")
        finally:
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw

    def test_watch_start_force_reconnect_respects_active_turn(self):
        import json
        import queue
        import threading
        import time

        ctrl = worker.WorkerController()
        force_calls = []
        emitted = []
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            vm_id = "vm-force-1"
            closed = False

            def open_request(self, *args, **kwargs):
                q = queue.Queue()
                sf = worker.gw.ServiceFrame(stream_id=7)
                sf.response.status = 200
                sf.response.body = (json.dumps({"event": "res", "payload": {"session_id": "p-1", "subscribed": True}}) + "\n").encode()
                q.put(sf)
                return 7, q

            def close_stream(self, sid, send_reset=False):
                pass

        fake_conn = FakeConn()

        def fake_ensure_gateway(force_reconnect=False, **_kwargs):
            force_calls.append(bool(force_reconnect))
            return fake_conn, {"nodeId": "node-1"}

        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = fake_ensure_gateway
            ctrl._gw = fake_conn
            ctrl._conn_gen = 1

            # Case 1: idle -> force_reconnect=True proceeds and does NOT emit spurious watcher_disconnected
            ctrl.handle_watch_start("req-f1", force_reconnect=True)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-f1" for e in emitted):
                time.sleep(0.01)
            self.assertEqual(force_calls[-1], True)
            self.assertEqual([e for e in emitted if e.get("type") == "watcher_disconnected"], [])
            ctrl._stop_watcher(notify_disconnect=False)

            # Case 2: active turn running -> downgrade force_reconnect to False so active turn isn't killed
            ctrl._active = {"reqId": "turn-1", "threadId": "t-1", "cancel": threading.Event(), "done": threading.Event()}
            ctrl.handle_watch_start("req-f2", force_reconnect=True)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-f2" for e in emitted):
                time.sleep(0.01)
            self.assertEqual(force_calls[-1], False)
            ctrl._stop_watcher(notify_disconnect=False)
        finally:
            ctrl._active = None
            ctrl._stop_watcher(notify_disconnect=False)
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw

    def test_h4_force_reconnect_defers_when_turn_starts_before_conn_lock(self):
        import threading

        ctrl = worker.WorkerController()
        closed_flags = []

        class FakeGw:
            closed = False
            vm_id = "vm-h4"

            def close(self):
                closed_flags.append(True)
                self.closed = True

        gw = FakeGw()
        orig_load = worker.load_auth_config
        try:
            ctrl._gw = gw
            ctrl._cfg = {"nodeId": "node-1", "cookie": "c"}
            ctrl._conn_gen = 1
            # Simulate turn acquiring _active right before ensure_gateway checks under _conn_lock
            ctrl._active = {
                "reqId": "turn-h4",
                "threadId": "t-h4",
                "cancel": threading.Event(),
                "done": threading.Event(),
            }
            got_gw, _ = ctrl.ensure_gateway(
                force_reconnect=True,
                defer_if_turn_busy=True,
                stop_watcher=False,
            )
            self.assertIs(got_gw, gw)
            self.assertEqual(closed_flags, [])
        finally:
            ctrl._active = None
            worker.load_auth_config = orig_load

    def test_m4_m5_watch_gen_and_overflow_invalidates_stream(self):
        import json
        import queue
        import time

        ctrl = worker.WorkerController()
        emitted = []
        open_calls = []
        callbacks = []
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            vm_id = "vm-m4"
            closed = False

            def open_request(self, *args, **kwargs):
                open_calls.append(kwargs.get("stream_kind"))
                callbacks.append(kwargs.get("on_overflow"))
                q = queue.Queue()
                sf = worker.gw.ServiceFrame(stream_id=len(open_calls))
                sf.response.status = 200
                sf.response.body = (
                    json.dumps({"event": "res", "payload": {"session_id": "p-m4", "subscribed": True}}) + "\n"
                ).encode()
                q.put(sf)
                return len(open_calls), q

            def close_stream(self, sid, send_reset=False):
                pass

        fake_conn = FakeConn()
        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False, **_kw: (fake_conn, {"nodeId": "node-1"})
            ctrl._gw = fake_conn
            ctrl._conn_gen = 1

            ctrl.handle_watch_start("req-g5", force_reconnect=False, watch_gen=5)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-g5" for e in emitted):
                time.sleep(0.01)
            self.assertEqual(len(open_calls), 1)
            self.assertEqual([e for e in emitted if e.get("reqId") == "req-g5"][0]["watchGen"], 5)

            # Stale watchGen < 5 must be rejected as superseded
            ctrl.handle_watch_start("req-g4", force_reconnect=False, watch_gen=4)
            stale = [e for e in emitted if e.get("reqId") == "req-g4"]
            self.assertEqual(len(stale), 1)
            self.assertEqual(stale[0]["ok"], False)
            self.assertEqual(stale[0]["error"], "superseded")

            # Overflow invalidates current watcher so next watch_start opens a fresh subscription
            callbacks[0]()
            ovfs = [e for e in emitted if e.get("type") == "watcher_overflow"]
            self.assertEqual(len(ovfs), 1)
            self.assertEqual(ovfs[0]["watchGen"], 5)

            ctrl.handle_watch_start("req-g6", force_reconnect=False, watch_gen=6)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-g6" for e in emitted):
                time.sleep(0.01)
            self.assertEqual(len(open_calls), 2)
            self.assertEqual([e for e in emitted if e.get("reqId") == "req-g6"][0]["watchGen"], 6)
        finally:
            ctrl._stop_watcher(notify_disconnect=False)
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw

    def test_m3_history_structured_content_and_bom_normalization(self):
        import hashlib

        ctrl = worker.WorkerController()
        emitted = []
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            vm_id = "vm-m3"
            closed = False

            def call_json(self, method, body=None, timeout=15):
                return {
                    "chat_events": [
                        {
                            "seq": 1,
                            "event_name": "message.user",
                            "payload": {
                                "message_id": "m-1",
                                "content": [
                                    {"type": "text", "text": "  hello"},
                                    {"type": "image", "url": "ignored"},
                                    {"type": "text", "text": "world\ufeff "},
                                ],
                            },
                        }
                    ]
                }

        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False, **_kw: (FakeConn(), {"nodeId": "node-1"})
            ctrl.handle_audit_history("req-h1", "thread-1", 10)
            res = [e for e in emitted if e.get("reqId") == "req-h1"][0]
            expected = hashlib.sha256("hello\nworld".encode("utf-8")).hexdigest()
            self.assertEqual(res["events"][0]["contentSha256"], expected)
        finally:
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw

    def test_m1_stale_watch_stop_ignored_and_stopped_gen_blocks_old_start(self):
        import json
        import queue
        import time

        ctrl = worker.WorkerController()
        emitted = []
        orig_emit = worker.emit
        orig_gw = ctrl.ensure_gateway

        class FakeConn:
            vm_id = "vm-m1"
            closed = False

            def open_request(self, *args, **kwargs):
                q = queue.Queue()
                sf = worker.gw.ServiceFrame(stream_id=11)
                sf.response.status = 200
                sf.response.body = (
                    json.dumps({"event": "res", "payload": {"session_id": "p-m1", "subscribed": True}}) + "\n"
                ).encode()
                q.put(sf)
                return 11, q

            def close_stream(self, sid, send_reset=False):
                pass

        fake_conn = FakeConn()
        try:
            worker.emit = lambda obj: emitted.append(obj)
            ctrl.ensure_gateway = lambda force_reconnect=False, **_kw: (fake_conn, {"nodeId": "node-1"})
            ctrl._gw = fake_conn
            ctrl._conn_gen = 1

            # Start watcher at gen 5
            ctrl.handle_watch_start("req-m1-5", force_reconnect=False, watch_gen=5)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-m1-5" for e in emitted):
                time.sleep(0.01)
            self.assertIsNotNone(ctrl._watch)

            # Stale watch_stop(gen=4) must NOT stop active watcher
            ctrl.handle_watch_stop("req-stop-4", watch_gen=4)
            stop4 = [e for e in emitted if e.get("reqId") == "req-stop-4"][0]
            self.assertEqual(stop4.get("stale"), True)
            self.assertIsNotNone(ctrl._watch)

            # Current watch_stop(gen=5) stops active watcher and records _stopped_watch_gen=5
            ctrl.handle_watch_stop("req-stop-5", watch_gen=5)
            stop5 = [e for e in emitted if e.get("reqId") == "req-stop-5"][0]
            self.assertNotIn("stale", stop5)
            self.assertIsNone(ctrl._watch)

            # Replayed watch_start(gen=5) after stop(gen=5) is rejected as superseded
            ctrl.handle_watch_start("req-m1-5b", force_reconnect=False, watch_gen=5)
            replay = [e for e in emitted if e.get("reqId") == "req-m1-5b"][0]
            self.assertEqual(replay.get("ok"), False)
            self.assertEqual(replay.get("error"), "superseded")

            # Next watch_start(gen=6) succeeds
            ctrl.handle_watch_start("req-m1-6", force_reconnect=False, watch_gen=6)
            deadline = time.time() + 1.0
            while time.time() < deadline and not any(e.get("reqId") == "req-m1-6" for e in emitted):
                time.sleep(0.01)
            start6 = [e for e in emitted if e.get("reqId") == "req-m1-6"][0]
            self.assertEqual(start6.get("ok"), True)
            self.assertIsNotNone(ctrl._watch)
        finally:
            ctrl._stop_watcher(notify_disconnect=False)
            worker.emit = orig_emit
            ctrl.ensure_gateway = orig_gw



