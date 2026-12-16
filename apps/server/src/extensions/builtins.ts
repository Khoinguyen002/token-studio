import type { PublicMcpServerConfig } from "@studio/protocol";

export interface BuiltinSkillDefinition {
  name: string;
  aliases: string[];
  description: string;
  content: string;
  rawContent: string;
}

function buildBuiltinSkill(def: {
  name: string;
  aliases: string[];
  description: string;
  content: string;
}): BuiltinSkillDefinition {
  const cleanContent = def.content.trim();
  const rawContent = [
    "---",
    `name: ${def.name}`,
    `description: ${JSON.stringify(def.description)}`,
    ...(def.aliases.length > 0 ? [`aliases: [${def.aliases.join(", ")}]`] : []),
    "---",
    "",
    cleanContent,
    "",
  ].join("\n");
  return {
    name: def.name,
    aliases: def.aliases,
    description: def.description,
    content: cleanContent,
    rawContent,
  };
}

export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  buildBuiltinSkill({
    name: "subagent",
    aliases: ["sub"],
    description:
      "Spawn and coordinate a K Studio subagent session (live in the Subagents split panel) with optional explicit provider/model.",
    content: `# K Studio Subagent Orchestration (/subagent)

Use this workflow to delegate a focused task to a K Studio subagent session via the \`studio_subagent\` MCP server. Subagents run as normal K Studio sessions (\`sessionType: "sub"\`, hidden from the main sidebar, viewable live in the **Subagents** split panel tab).

## 1. Check Valid Models Before Choosing an Explicit Model
- Never guess provider names, model IDs, or thinking levels from memory — MCP startup caches can lag or accounts can change.
- If the user asked for a specific model or provider (e.g. \`claude-sonnet-4.6\`, \`gpt-5.4\`, \`glm-5\`, \`agy-acp\`, \`codex-openai\`, \`codex\`), OR if you want to compare options, call \`studio_subagent:list_subagent_models\` first (pass \`refresh: true\` if you suspect a recently added/switched account).
- If the user did NOT ask for a specific model/provider, omit \`adapterId\` and \`model\` in \`spawn_subagent\` so the subagent inherits your current session's provider, model, account, and thinking level cleanly.

## 2. Spawn With Self-Contained Context
- Subagents start a fresh conversation turn and do NOT inherit your parent chat transcript.
- Pass a short 2–5 word \`role\` (e.g. \`"Frontend Reviewer"\`, \`"Test Writer"\`) and a self-contained \`prompt\` including:
  - Exact objective and deliverables
  - Relevant file paths, symbol names, or conversation IDs
  - Constraints (e.g. read-only review vs. making edits/tests, design tokens, no git commit)
- Tell the user briefly that the subagent is running and can be inspected live in the **Subagents** split panel tab.

## 3. Coordinate Without Deadlocking
- **Default async pattern**: After spawning one or more subagents, finish your turn (or work on independent tasks). When a subagent finishes or sends a mid-turn update via \`message_parent\`, the Hub automatically wakes you up with a \`[SUBAGENT NOTIFICATION]\`.
- Only use \`wait_subagent\` when you genuinely need the result inside the same turn AND it would not block on a single-slot provider pool (\`would_deadlock\`). If \`wait_subagent\` returns \`would_deadlock\`, end your turn cleanly and wait for automatic wakeup.
- Use \`send_to_subagent\` to steer or answer a subagent: \`mode="queue"\` (safe default), \`mode="graceful"\` (wait for current tool call cleanly, then inject), or \`mode="force"\` (immediate interrupt).
- Use \`read_subagent\` to inspect untruncated output/tool traces, \`stop_subagent\` to abort a run, and \`close_subagent\` when done.`,
  }),
  buildBuiltinSkill({
    name: "subagent-review",
    aliases: ["sub-review"],
    description:
      "Delegate an independent code, diff, plan, or conversation audit to a dedicated K Studio reviewer subagent.",
    content: `# Independent Subagent Review (/subagent-review)

Use this workflow when the user wants a second pair of eyes (potentially from a different model/provider) to review changes, architecture, tests, or another conversation.

## 1. Pick Model & Scope
- If the user requested a reviewer model/provider (e.g. Codex Official, Antigravity Claude/Gemini, Token Plan), call \`studio_subagent:list_subagent_models\` first to verify exact \`adapterId\`, \`model\`, \`accountId\`, and \`thinkingLevel\`.
- Decide what the reviewer should inspect:
  - Uncommitted workspace changes / specific files via \`studio_node\` (\`node_exec\` with \`git diff\`, \`node_read\`, \`node_grep\`)
  - Another K Studio conversation or turn via \`studio_conversations\` (\`search_conversations\`, \`get_conversation\`, \`read_conversation_turn\`)

## 2. Spawn Reviewer Subagent
- Call \`studio_subagent:spawn_subagent\` with \`role: "Independent Reviewer"\` and an explicit **read-only review** instruction in \`prompt\` unless the user asked the reviewer to fix code.
- Ask the reviewer to return concrete findings ordered by severity (\`[CRITICAL]\`, \`[HIGH]\`, \`[MEDIUM]\`, \`[LOW]\`), citing exact file paths/line ranges or turn sequence numbers, verification gaps, and concrete fix suggestions.

## 3. Synthesize Results
- Either let the reviewer wake you automatically via \`[SUBAGENT NOTIFICATION]\` (preferred) or inspect its output via \`studio_subagent:read_subagent\`.
- Summarize the verified findings concisely and close the reviewer subagent with \`close_subagent\` once no follow-up is needed.`,
  }),
  buildBuiltinSkill({
    name: "check-conv",
    aliases: ["conv", "review-conv"],
    description:
      "Search and inspect K Studio Hub conversations and turns by ID/prefix or keywords using studio_conversations MCP.",
    content: `# Hub Conversation Inspection & Review (/check-conv)

Always use the built-in \`studio_conversations\` MCP server when inspecting, searching, debugging, or reviewing K Studio conversations. Never write ad-hoc SQLite, Python, or Node scripts against \`studio.db\`.

## Available Tools
1. \`studio_conversations:search_conversations\`
   - Search across prompts, responses, errors, tool calls, and titles via FTS5 (\`query\`), OR filter by \`sessionId\` (full UUID or >=6-char prefix), \`projectId\`, \`projectName\`, \`nodeId\`, \`adapterId\`, \`includeSubagents\`, and \`includeArchived\`.
2. \`studio_conversations:get_conversation\`
   - Inspect full metadata, child subagent summaries, and a paginated index of turns (\`turnLimit\`, \`turnOffset\`, \`order: "asc" | "desc"\`) for a session ID or prefix.
3. \`studio_conversations:read_conversation_turn\`
   - Read untruncated turn prompt, response text (\`maxChars\` + \`offset\`), tool calls/outputs (\`includeTools\`, \`toolOffset\`, \`toolLimit\`, \`toolOutputMaxChars\`), \`includeThinking\`, and \`includeLlmTrace\` (LLM request steps, models, token usage, warnings/errors).

## Recommended Flow
1. Start with \`get_conversation\` if you already have a session ID/prefix, or \`search_conversations\` to locate it.
2. Read relevant turn numbers with \`read_conversation_turn\` (set \`includeLlmTrace: true\` when diagnosing latency, wrong model routing, tool errors, or stream issues).
3. Summarize findings with exact \`sessionId\` and turn \`#seq\` references.`,
  }),
];

const BUILTIN_SKILL_BY_LOWER = new Map<string, BuiltinSkillDefinition>();
const BUILTIN_SKILL_BY_TOKEN_LOWER = new Map<string, BuiltinSkillDefinition>();
for (const skill of BUILTIN_SKILLS) {
  BUILTIN_SKILL_BY_LOWER.set(skill.name.toLowerCase(), skill);
  BUILTIN_SKILL_BY_TOKEN_LOWER.set(skill.name.toLowerCase(), skill);
  for (const alias of skill.aliases) {
    BUILTIN_SKILL_BY_TOKEN_LOWER.set(alias.toLowerCase(), skill);
  }
}

export function findBuiltinSkillByName(name: string): BuiltinSkillDefinition | undefined {
  const key = name.trim().toLowerCase();
  if (!key) return undefined;
  return BUILTIN_SKILL_BY_TOKEN_LOWER.get(key) ?? BUILTIN_SKILL_BY_LOWER.get(key);
}

export function isBuiltinSkillName(name: string): boolean {
  const key = name.trim().toLowerCase();
  return key.length > 0 && BUILTIN_SKILL_BY_TOKEN_LOWER.has(key);
}

export const BUILTIN_MCP_SERVER_NAMES = new Set([
  "studio_node",
  "studio_tasks",
  "studio_conversations",
  "studio_subagent",
]);

export function isBuiltinMcpName(name: string): boolean {
  return BUILTIN_MCP_SERVER_NAMES.has(name.trim().toLowerCase());
}

export function getBuiltinMcpServers(): PublicMcpServerConfig[] {
  return [
    {
      name: "studio_node",
      transport: "http",
      enabled: true,
      loadMode: "always",
      url: "http://127.0.0.1/internal/node-mcp",
      scope: "global",
      source: "builtin",
      runOn: "hub",
      inherited: false,
      hasPrefOverride: false,
      needsApproval: false,
      referencedVars: [],
      missingVars: [],
      editable: false,
      builtin: true,
      envEntries: [],
      headerEntries: [],
      description:
        "Built-in Hub MCP bridging file operations, search, attachments, and shell execution onto the connected remote node workspace.",
      cachedTools: [
        { name: "node_list", description: "List files and directories under a node path." },
        { name: "node_tree", description: "Render a bounded directory tree on the remote node." },
        { name: "node_glob", description: "Find files matching a glob pattern on the node." },
        { name: "node_grep", description: "Search file contents by regex/substring on the node." },
        { name: "node_read", description: "Read text file slices with line numbers and sha256 hash." },
        { name: "node_read_image", description: "Read an image and generate a chat markdown link." },
        { name: "node_pull_attachment", description: "Copy a node file into downloadable session attachments." },
        { name: "node_push_attachment", description: "List or push uploaded chat attachments onto the node." },
        { name: "node_edit", description: "Apply a single exact text replacement on a node file." },
        { name: "node_edit_batch", description: "Apply multiple atomic edits to one node file." },
        { name: "node_write", description: "Create or overwrite a UTF-8 file on the node." },
        { name: "node_mkdir", description: "Create a directory on the node." },
        { name: "node_delete", description: "Delete a file or directory on the node." },
        { name: "node_exec", description: "Run a quick bash/PowerShell command (<5s) on the node." },
      ],
    },
    {
      name: "studio_tasks",
      transport: "http",
      enabled: true,
      loadMode: "always",
      url: "http://127.0.0.1/internal/mcp",
      scope: "global",
      source: "builtin",
      runOn: "hub",
      inherited: false,
      hasPrefOverride: false,
      needsApproval: false,
      referencedVars: [],
      missingVars: [],
      editable: false,
      builtin: true,
      envEntries: [],
      headerEntries: [],
      description:
        "Built-in Hub MCP for background commands/daemons, timers/cron schedules, task management, and current-session history lookup.",
      cachedTools: [
        { name: "run_background_command", description: "Run a long-running command or daemon with log capture and automatic wakeup." },
        { name: "manage_task", description: "List, inspect incremental logs, send stdin, or kill background tasks and schedules." },
        { name: "schedule", description: "Schedule a one-shot timer or recurring cron job with optional wake cancellation." },
        { name: "conversation_search", description: "Search compacted or archived turns inside the current session." },
        { name: "conversation_read_turn", description: "Read full turn content and tool outputs from the current session." },
      ],
    },
    {
      name: "studio_conversations",
      transport: "http",
      enabled: true,
      loadMode: "always",
      url: "http://127.0.0.1/internal/conversations-mcp",
      scope: "global",
      source: "builtin",
      runOn: "hub",
      inherited: false,
      hasPrefOverride: false,
      needsApproval: false,
      referencedVars: [],
      missingVars: [],
      editable: false,
      builtin: true,
      envEntries: [],
      headerEntries: [],
      description:
        "Built-in Hub MCP for FTS5 full-text search, metadata filtering, and turn/trace inspection across all K Studio conversations.",
      cachedTools: [
        { name: "search_conversations", description: "Search conversations across the Hub by FTS5 query, session ID/prefix, project, node, or engine." },
        { name: "get_conversation", description: "Inspect conversation metadata, child subagents, and paginated turn index." },
        { name: "read_conversation_turn", description: "Read untruncated turn prompt, response, tool outputs, thinking, and LLM wire traces." },
      ],
    },
    {
      name: "studio_subagent",
      transport: "http",
      enabled: true,
      loadMode: "always",
      url: "http://127.0.0.1/internal/subagent-mcp",
      scope: "global",
      source: "builtin",
      runOn: "hub",
      inherited: false,
      hasPrefOverride: false,
      needsApproval: false,
      referencedVars: [],
      missingVars: [],
      editable: false,
      builtin: true,
      envEntries: [],
      headerEntries: [],
      description:
        "Built-in Hub MCP for spawning K Studio subagent sessions ('sub'), querying live valid models/providers, and messaging back and forth.",
      cachedTools: [
        { name: "list_subagent_models", description: "Fetch live/cached valid providers (agy-acp, codex-openai, codex), accounts, models, and thinkingLevels." },
        { name: "spawn_subagent", description: "Spawn a K Studio subagent session with a dedicated role, prompt, and optional model/provider." },
        { name: "send_to_subagent", description: "Send a follow-up message to a subagent (queue, graceful drain, or force interrupt)." },
        { name: "list_subagents", description: "List child subagents of the current parent session and their live statuses." },
        { name: "read_subagent", description: "Read a subagent's live or completed turn output, tools, and errors." },
        { name: "wait_subagent", description: "Wait for one or more subagents with timeout and single-slot deadlock protection." },
        { name: "stop_subagent", description: "Abort an active or queued subagent cleanly." },
        { name: "close_subagent", description: "Mark a subagent as closed/archived once its work is complete." },
        { name: "message_parent", description: "Send a progress report or urgent question from a subagent back to its parent session." },
      ],
    },
  ];
}
