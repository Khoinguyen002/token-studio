import assert from "node:assert/strict";
import test from "node:test";
import {
  collapseAgyModelsForPicker,
  formatOrchestratorButtonLabel,
  formatOrchestratorCompactSummary,
  resolveOrchestratorAcpModel,
} from "./agy-orchestrator.ts";

const sampleModels = [
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    defaultThinkingLevel: "high",
    thinkingLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    defaultThinkingLevel: "high",
    thinkingLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    defaultThinkingLevel: "high",
    thinkingLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", thinkingLevels: [] },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", thinkingLevels: [] },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", thinkingLevels: [] },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    defaultThinkingLevel: "high",
    thinkingLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    defaultThinkingLevel: "high",
    thinkingLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

test("collapseAgyModelsForPicker collapses multiple orchestrator models into one Orchestrator row", () => {
  const collapsed = collapseAgyModelsForPicker(sampleModels, { planner: "", executor: "" });
  assert.equal(collapsed.length, 6);
  assert.deepEqual(
    collapsed.map((e) => e.kind),
    ["model", "model", "model", "orchestrator", "model", "model"],
  );
  assert.equal(collapsed[3].label, "Orchestrator");
  assert.equal(collapsed[3].model.id, "gemini-pro-orchestrator-neon");
  assert.equal(collapsed[4].model.id, "claude-opus-5-5");

  const nonOrchOnly = sampleModels.filter((m) => !m.id.includes("orchestrator"));
  const untouched = collapseAgyModelsForPicker(nonOrchOnly, null);
  assert.equal(untouched.length, nonOrchOnly.length);
  assert.ok(untouched.every((e) => e.kind === "model"));
});

test("resolveOrchestratorAcpModel picks matching ACP preset and falls back on Enterprise", () => {
  assert.equal(
    resolveOrchestratorAcpModel(sampleModels, { planner: "", executor: "" })?.id,
    "gemini-pro-orchestrator-neon",
  );
  assert.equal(
    resolveOrchestratorAcpModel(sampleModels, { planner: "gemini-4-carbon-high", executor: "" })?.id,
    "gemini-pro-orchestrator",
  );
  assert.equal(
    resolveOrchestratorAcpModel(sampleModels, { planner: "gemini-4-argon-high", executor: "" })?.id,
    "gemini-pro-orchestrator-argon",
  );
  assert.equal(
    resolveOrchestratorAcpModel(sampleModels, { planner: "claude-opus-5-5-high", executor: "" })?.id,
    "gemini-pro-orchestrator-neon",
  );

  // Enterprise list without gemini-pro-orchestrator-neon falls back to gemini-pro-orchestrator
  const enterpriseModels = sampleModels.filter((m) => m.id !== "gemini-pro-orchestrator-neon");
  assert.equal(
    resolveOrchestratorAcpModel(enterpriseModels, { planner: "", executor: "" })?.id,
    "gemini-pro-orchestrator",
  );
});

test("formatOrchestratorButtonLabel and formatOrchestratorCompactSummary handle default, planner-only, and full pairs", () => {
  assert.equal(
    formatOrchestratorButtonLabel({ planner: "", executor: "" }, sampleModels, "Orchestrator (Neon)"),
    "Orchestrator (Neon)",
  );
  assert.equal(
    formatOrchestratorButtonLabel({ planner: "", executor: "" }, sampleModels),
    "Orchestrator",
  );
  assert.equal(
    formatOrchestratorButtonLabel(
      { planner: "claude-opus-5-5-high", executor: "" },
      sampleModels,
      "Orchestrator (Neon)",
    ),
    "Orchestrator (Opus 5.5)",
  );

  assert.equal(formatOrchestratorCompactSummary({ planner: "", executor: "" }, sampleModels), null);
  assert.equal(
    formatOrchestratorCompactSummary(
      { planner: "gemini-4-carbon-high", executor: "" },
      sampleModels,
    ),
    "Carbon High → Mặc định",
  );
  assert.equal(
    formatOrchestratorCompactSummary(
      { planner: "gemini-4-neon-xhigh", executor: "gemini-4-hydrogen-high" },
      sampleModels,
    ),
    "Neon Extra → Hydrogen High",
  );
});
