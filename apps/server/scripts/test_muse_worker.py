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

