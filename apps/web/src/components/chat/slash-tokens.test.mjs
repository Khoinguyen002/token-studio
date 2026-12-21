import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSlashCommandLookup,
  findChipForBackspace,
  getActiveSlashTriggerRange,
  joinSerializedParts,
  removeSlashTokenRange,
  tokenizeDraftWithSlashCommands,
} from "./slash-tokens.ts";

const SAMPLE_COMMANDS = [
  {
    id: "skill:gl-review",
    command: "/gl-review",
    label: "gl-review",
    kind: "skill",
    description: "GitLab MR review",
    source: "project",
    loadMode: "on-demand",
    aliases: ["gitlab-review"],
  },
  {
    id: "mcp:notion",
    command: "/mcp:notion",
    label: "mcp:notion",
    kind: "mcp",
    description: "Notion MCP",
    loadMode: "on-demand",
    serverName: "notion",
  },
  {
    id: "mcp_tool:notion:search",
    command: "/mcp:notion:search",
    label: "notion:search",
    kind: "mcp_tool",
    description: "Search Notion",
    loadMode: "on-demand",
    serverName: "notion",
    toolName: "search",
  },
];

test("tokenizeDraftWithSlashCommands converts valid slash commands and aliases into chips while ignoring unknown tokens and active edit range", () => {
  const lookup = buildSlashCommandLookup(SAMPLE_COMMANDS);

  assert.deepEqual(
    tokenizeDraftWithSlashCommands("/gl-review ", lookup, null).map((s) => ({
      type: s.type,
      text: s.text,
      start: s.start,
      end: s.end,
    })),
    [
      { type: "chip", text: "/gl-review", start: 0, end: 10 },
      { type: "text", text: " ", start: 10, end: 11 },
    ],
  );

  const multi = tokenizeDraftWithSlashCommands(
    "dùng /gitlab-review rồi /mcp:notion:search và /unknown nhé",
    lookup,
    null,
  );
  assert.deepEqual(
    multi.map((s) => ({ type: s.type, text: s.text, id: s.type === "chip" ? s.item.id : undefined })),
    [
      { type: "text", text: "dùng ", id: undefined },
      { type: "chip", text: "/gitlab-review", id: "skill:gl-review" },
      { type: "text", text: " rồi ", id: undefined },
      { type: "chip", text: "/mcp:notion:search", id: "mcp_tool:notion:search" },
      { type: "text", text: " và /unknown nhé", id: undefined },
    ],
  );

  // While user is still typing `/gl-review`, activeEditRange keeps it as plain text.
  const activeRange = getActiveSlashTriggerRange("/gl-review", 10);
  assert.deepEqual(activeRange, { start: 0, end: 10 });
  const whileTyping = tokenizeDraftWithSlashCommands("/gl-review", lookup, activeRange);
  assert.deepEqual(whileTyping, [{ type: "text", text: "/gl-review", start: 0, end: 10 }]);

  // Punctuation immediately after slash token still pillifies cleanly.
  const punct = tokenizeDraftWithSlashCommands("/gl-review, check this", lookup, null);
  assert.equal(punct[0]?.type, "chip");
  assert.equal(punct[0]?.text, "/gl-review");
  assert.equal(punct[1]?.type, "text");
  assert.equal(punct[1]?.text, ", check this");
});

test("removeSlashTokenRange cleans up boundary whitespace and computes exact caret", () => {
  assert.deepEqual(removeSlashTokenRange("/gl-review hello", 0, 10), {
    nextDraft: "hello",
    nextCaret: 0,
  });
  assert.deepEqual(removeSlashTokenRange("a /gl-review b", 2, 12), {
    nextDraft: "a b",
    nextCaret: 2,
  });
  assert.deepEqual(removeSlashTokenRange("hello /gl-review", 6, 16), {
    nextDraft: "hello",
    nextCaret: 5,
  });
  assert.deepEqual(removeSlashTokenRange("/gl-review", 0, 10), {
    nextDraft: "",
    nextCaret: 0,
  });
});

test("joinSerializedParts maintains valid whitespace around inline chips without breaking punctuation", () => {
  assert.equal(
    joinSerializedParts([
      { kind: "text", value: "hi" },
      { kind: "chip", value: "/gl-review" },
      { kind: "text", value: "now" },
    ]),
    "hi /gl-review now",
  );
  assert.equal(
    joinSerializedParts([
      { kind: "chip", value: "/gl-review" },
      { kind: "chip", value: "/mcp:notion" },
    ]),
    "/gl-review /mcp:notion",
  );
  assert.equal(
    joinSerializedParts([
      { kind: "chip", value: "/gl-review" },
      { kind: "text", value: ", check MR" },
    ]),
    "/gl-review, check MR",
  );
});

test("Backspace deletes a chip only at its edge, never across a separator", () => {
  const command = "/subagent";
  const lookup = buildSlashCommandLookup([{ ...SAMPLE_COMMANDS[0], command }]);
  for (const suffix of [" ", "  ", " hello", " đ"]) {
    const draft = command + suffix;
    const segments = tokenizeDraftWithSlashCommands(draft, lookup, null);
    assert.equal(findChipForBackspace(command.length, draft, segments)?.text, command);
    for (let pos = command.length + 1; pos <= draft.length; pos++) {
      assert.equal(findChipForBackspace(pos, draft, segments), undefined);
    }
  }
});
