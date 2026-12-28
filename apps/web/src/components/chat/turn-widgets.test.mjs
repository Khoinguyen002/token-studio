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

test("applyEventToTurn ignores stale events and replaces widgets in place", async () => {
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
    const changed = { ...card, title: "Updated" };
    const replay = applyEventToTurn(turn, { ...event, widget: changed, eventSeq: 3 });
    assert.equal(replay.liveEventSeq, 3);
    assert.deepEqual(replay.blocks, [{ ...turn.blocks[0], widget: changed }]);
    assert.equal(turn.blocks[0].widget, card);
  } finally {
    await server.close();
  }
});

test("applyEventToTurn handles post-turn HQ card progression without eventSeq", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../../", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { applyEventToTurn } = await server.ssrLoadModule("/src/hooks/useStudioSessions.ts");
    const taskCard = {
      id: "hq-task:t1",
      kind: "card",
      cardKind: "hq_task",
      title: "Fix header",
      status: "Đang chạy",
      statusTone: "info",
      hqTaskId: "t1",
    };
    const approvalCard = {
      ...taskCard,
      cardKind: "hq_approval",
      status: "Chờ duyệt",
      statusTone: "warning",
      hqApprovalId: "a1",
      deployMeta: { scope: "web_only", requiresRestart: false, files: ["apps/web/src/App.tsx"] },
    };
    const deployCard = {
      ...taskCard,
      cardKind: "hq_deploy",
      status: "Hoàn thành",
      statusTone: "success",
      subtitle: "SHA deadbee",
    };

    const s1 = applyEventToTurn({ liveEventSeq: 10 }, { type: "turn_widget", widget: taskCard });
    const s2 = applyEventToTurn(s1, { type: "turn_widget", widget: approvalCard });
    const s3 = applyEventToTurn(s2, { type: "turn_widget", widget: deployCard });

    assert.equal(s3.blocks.length, 1);
    assert.deepEqual(s3.blocks[0].widget, deployCard);
    assert.equal(s3.liveEventSeq, 10);
  } finally {
    await server.close();
  }
});

test("hide direct and proxy widget calls in legacy and block timelines", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../../", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { isHiddenTurnTool, buildTurnTimelineSegments, getToolCategory } =
      await server.ssrLoadModule("/src/components/chat/formatters.ts");
    assert.equal(getToolCategory("skill_read"), "read");
    assert.equal(getToolCategory("skill_read_file"), "read");
    assert.equal(getToolCategory("studio_skills:skill_read"), "read");
    assert.equal(getToolCategory("skill_list"), "search");
    for (const name of ["suggest_next_steps", "mcp__studio_widgets__suggest_next_steps", "mcp_studio_widgets_suggest_next_steps", "studio_widgets:suggest_next_steps"]) {
      assert.equal(isHiddenTurnTool(name), true);
    }
    const proxy = { id: "p", name: "mcp_call_tool", input: { server: "studio_widgets" } };
    assert.equal(isHiddenTurnTool(proxy.name, proxy.input), true);
    assert.equal(isHiddenTurnTool("call_mcp_tool", { ServerName: "studio_widgets" }), true);
    assert.equal(isHiddenTurnTool("call_mcp_tool", { serverName: "studio_widgets" }), true);
    assert.equal(isHiddenTurnTool(proxy.name, { server: "other" }), false);
    assert.equal(isHiddenTurnTool("call_mcp_tool", { ServerName: "studio_node" }), false);
    assert.equal(isHiddenTurnTool("todo_write"), false);
    const normal = { id: "t", name: "todo_write" };
    const hidden = [{ id: "w", name: "suggest_next_steps" }, proxy];
    for (const blocks of [undefined, [{ type: "tool", toolCallId: "w" }], [{ type: "tool", toolCallId: "p" }]]) {
      assert.deepEqual(buildTurnTimelineSegments({ tools: hidden, blocks }), []);
      const segments = buildTurnTimelineSegments({ tools: [...hidden, normal], blocks });
      assert.equal(segments.length, 1);
      assert.deepEqual(segments[0].tools, [normal]);
    }
  } finally {
    await server.close();
  }
});
