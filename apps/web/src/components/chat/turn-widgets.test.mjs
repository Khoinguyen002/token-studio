import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { extractTurnWidgets, sanitizeWidgetUrl, findPickedOptionIndex } from "./turn-widgets.ts";

const card = { id: "a", kind: "card", title: "Demo" };
const options = { id: "b", kind: "options", options: [{ label: " A " }, { label: "B", prompt: " Next " }] };

test("widgets preserve order and deduplicate by id", () => {
  const blocks = [card, options, card].map(widget => ({ type: "widget", widget }));
  assert.deepEqual(extractTurnWidgets({ blocks: [{ type: "text" }, ...blocks] }), [card, options]);
});

test("links and historical selection", () => {
  for (const url of ["javascript:x", "file:///tmp/a", "sandbox://x", "data:,x", "invalid"]) {
    assert.equal(sanitizeWidgetUrl(url), null);
  }
  for (const url of ["https://example.com", "http://example.com"]) assert.equal(sanitizeWidgetUrl(url), url);
  assert.equal(findPickedOptionIndex(options.options, " A"), 0);
  assert.equal(findPickedOptionIndex(options.options, "Next "), 1);
  assert.equal(findPickedOptionIndex(options.options, "B"), -1);
  assert.equal(findPickedOptionIndex(options.options), -1);
});

test("applyEventToTurn rejects older sequence numbers and repeated widget ids", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../../", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { applyEventToTurn } = await server.ssrLoadModule("/src/hooks/useStudioSessions.ts");
    const event = { type: "turn_widget", widget: card, eventSeq: 2 };
    const turn = applyEventToTurn({}, event);
    assert.equal(applyEventToTurn(turn, { ...event, widget: options, eventSeq: 1 }), turn);
    const replay = applyEventToTurn(turn, { ...event, eventSeq: 3 });
    assert.equal(replay.liveEventSeq, 3);
    assert.equal(replay.blocks.length, 1);
    assert.deepEqual(replay.blocks[0].widget, card);
  } finally {
    await server.close();
  }
});
