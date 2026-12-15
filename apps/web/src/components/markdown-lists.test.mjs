import assert from "node:assert/strict";
import test from "node:test";
import { buildNestedLists, matchListLine, measureLeadingIndent } from "./markdown-lists.ts";

function parseListSnippet(src) {
  const entries = src
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const m = matchListLine(l);
      assert.ok(m, `expected list line: ${JSON.stringify(l)}`);
      return m;
    });
  return buildNestedLists(entries);
}

test("measureLeadingIndent expands tabs to 4-column tab stops", () => {
  assert.equal(measureLeadingIndent(""), 0);
  assert.equal(measureLeadingIndent("  "), 2);
  assert.equal(measureLeadingIndent("\t"), 4);
  assert.equal(measureLeadingIndent("  \t"), 4);
  assert.equal(measureLeadingIndent("    \t"), 8);
});

test("buildNestedLists preserves numbered ol continuity across nested bullets", () => {
  const lists = parseListSnippet(
    [
      "1. Backend:",
      "   - API read/write",
      "   - Recycle idle slots",
      "2. UI:",
      "   - Model Picker:",
      "     - Inline Planner/Executor",
      "     - Default reset",
      "   - Runtime Settings",
    ].join("\n"),
  );
  assert.equal(lists.length, 1);
  assert.equal(lists[0].ordered, true);
  assert.equal(lists[0].items.length, 2);
  assert.equal(lists[0].items[0].text, "Backend:");
  assert.equal(lists[0].items[0].children[0].items.length, 2);
  assert.equal(lists[0].items[1].text, "UI:");
  const uiSub = lists[0].items[1].children[0];
  assert.equal(uiSub.ordered, false);
  assert.equal(uiSub.items.length, 2);
  assert.equal(uiSub.items[0].children[0].items.length, 2);
});

test("buildNestedLists tolerates off-by-1 sibling indents and slight dedents", () => {
  const lists = parseListSnippet(
    [
      "1. Parent",
      "   - Sub A (3 spaces)",
      "  - Sub B (2 spaces)",
      "   - Sub C (3 spaces)",
      "2. Next Parent",
    ].join("\n"),
  );
  assert.equal(lists.length, 1);
  assert.equal(lists[0].items.length, 2);
  assert.equal(lists[0].items[0].children.length, 1);
  assert.deepEqual(
    lists[0].items[0].children[0].items.map((x) => x.text),
    ["Sub A (3 spaces)", "Sub B (2 spaces)", "Sub C (3 spaces)"],
  );
});

test("buildNestedLists handles root dedent without splitting root list", () => {
  const lists = parseListSnippet(["  1. First", "2. Second"].join("\n"));
  assert.equal(lists.length, 1);
  assert.equal(lists[0].ordered, true);
  assert.equal(lists[0].items.length, 2);
});

test("buildNestedLists handles 2-space L1 + 1-tab L2 correctly", () => {
  const lists = parseListSnippet(["  - Outer", "\t- Inner"].join("\n"));
  assert.equal(lists.length, 1);
  assert.equal(lists[0].items.length, 1);
  assert.equal(lists[0].items[0].children[0].items[0].text, "Inner");
});
