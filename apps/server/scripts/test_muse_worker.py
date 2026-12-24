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
