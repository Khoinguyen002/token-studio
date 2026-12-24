import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { upsertTurnWidgetBlock } from "@studio/protocol";
import { WidgetMcpServer } from "../../dist/widgets/mcp-server.js";

function setup(turnGate) {
  const widgets = [];
  const server = new WidgetMcpServer({ portProvider: () => 4310 });
  const config = server.registerTurnToken({
    sessionId: "s", turnId: "t", turnGate,
    emitWidget: widget => widgets.push(widget),
  });
  const app = new Hono();
  app.all("/internal/widget-mcp", c => server.handleRequest(c));
  const request = (method, params, headers) => app.request(config.url, {
    method: "POST",
    headers: { host: "localhost:4310", authorization: "Bearer " + config.bearerToken, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const rpc = async (...args) => (await (await request(...args)).json()).result;
  const call = (options, prompt) => rpc("tools/call", {
    name: "suggest_next_steps", arguments: { options, prompt },
  });
  return { server, config, widgets, request, rpc, call };
}

const pair = [{ label: "Run tests" }, { label: "Deploy" }];

test("loopback auth, handshake and immediate revocation", async () => {
  const { server, config, request, rpc, widgets } = setup();
  assert.match(config.bearerToken, /^ts-widget-[a-f0-9]{24}$/);
  assert.deepEqual(server.getActiveEphemeralSecrets(), [config.bearerToken]);
  assert.equal((await request("ping", {}, { host: "external" })).status, 403);
  assert.equal((await request("ping", {}, { authorization: "Bearer bad" })).status, 401);
  assert.equal((await rpc("initialize")).serverInfo.name, "studio_widgets");
  assert.equal((await request("notifications/initialized")).status, 202);
  assert.deepEqual(await rpc("ping"), {});
  assert.deepEqual((await rpc("tools/list")).tools.map(t => t.name), ["suggest_next_steps"]);
  const params = { name: "suggest_next_steps", arguments: { options: pair } };
  const pending = request("tools/call", params);
  server.revokeTurnToken(config.bearerToken);
  assert.equal((await (await pending).json()).result.isError, true);
  assert.equal((await request("tools/call", params)).status, 401);
  assert.deepEqual(server.getActiveEphemeralSecrets(), []);
  assert.deepEqual(widgets, []);
});

test("validation, cleanup, deduplication and stable widget position", async () => {
  const { call, widgets } = setup();
  for (const input of [[pair[0]], [...pair, ...pair, pair[0]], [...pair, { label: " \u200B" }],
    [pair[0], { label: " run TESTS " }], [...pair, { label: "x".repeat(61) }]]) {
    assert.equal((await call(input)).isError, true);
  }
  assert.equal(widgets.length, 0);
  const result = await call([
    { label: " R\u0000un\t tests ", prompt: " Test\n  it\uFEFF " },
    { label: "run tests" }, { label: "Deploy", prompt: "  " },
  ], " Ne\u200Bxt\u007F  step ");
  assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, widgetId: "hub-options:t", optionCount: 2 });
  assert.deepEqual(widgets[0], {
    id: "hub-options:t", kind: "options", prompt: "Next step",
    options: [{ label: "Run tests", prompt: "Test it" }, { label: "Deploy", prompt: "Deploy" }],
  });
  await call(pair);
  assert.equal(widgets[1].id, widgets[0].id);
  const first = upsertTurnWidgetBlock([{ type: "thinking" }], widgets[0], 10);
  assert.equal(first[0].finishedAt, 10);
  const tail = { type: "text", text: "Done" };
  const next = upsertTurnWidgetBlock([...first, tail], widgets[1], 20);
  assert.deepEqual(next, [first[0], { ...first[1], widget: widgets[1] }, tail]);
  assert.equal(first[1].widget, widgets[0]);
});

test("turn gate releases successful and invalid calls, rejects during drain", async () => {
  let releases = 0;
  const { call, widgets } = setup({
    beginMcpTool(name) {
      assert.equal(name, "studio_widgets:suggest_next_steps");
      return { allowed: releases < 2, release: () => releases++ };
    },
  });
  assert.equal((await call(pair)).isError, false);
  assert.equal((await call([])).isError, true);
  assert.equal((await call(pair)).isError, true);
  assert.equal(releases, 2);
  assert.equal(widgets.length, 1);
});
