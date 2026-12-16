import { createHmac, randomBytes } from "node:crypto";

// Per-process key: correlate identical inputs across ACP and HTTP without storing source or paths.
const key = randomBytes(32);
const fields = ["path", "expectedHash", "edits", "oldString", "newString", "startLine", "endLine",
  "replaceAll", "oldText", "newText", "target", "replacement"];
const aliases = [["oldText", "newText"], ["target", "replacement"]] as const;
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const kind = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;

function shape(v: unknown) {
  if (!object(v)) return { type: kind(v) };
  const keys = fields.filter(k => Object.hasOwn(v, k));
  return {
    type: "object",
    fields: Object.fromEntries(keys.map(k => [k, kind(v[k])])),
    unknownCount: Object.keys(v).length - keys.length,
  };
}

export function editShape(input: unknown) {
  const edits = object(input) ? input.edits : undefined;
  const canonical = JSON.stringify(input, (_, v: unknown) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return {
    fingerprint: createHmac("sha256", key).update(canonical ?? "undefined").digest("hex").slice(0, 32),
    root: shape(input),
    ...(Array.isArray(edits) ? { count: edits.length, operations: edits.slice(0, 50).map(shape) } : {}),
  };
}

export function normalizeEdit(input: unknown) {
  const normalized: string[] = [];
  const issues: string[] = [];
  function op(v: unknown, prefix: string) {
    if (!object(v)) return v;
    const found = aliases.filter(pair => pair.some(k => Object.hasOwn(v, k)));
    if (!found.length) return v;
    const [oldKey, newKey] = found[0]!;
    if (found.length !== 1 || "oldString" in v || "newString" in v ||
        typeof v[oldKey] !== "string" || typeof v[newKey] !== "string") {
      issues.push(prefix + ": use one complete oldString/newString pair without mixed aliases");
      return v;
    }
    normalized.push(prefix + ":" + oldKey + "/" + newKey);
    const { [oldKey]: oldString, [newKey]: newString, ...rest } = v;
    return { ...rest, oldString, newString };
  }
  let value = input;
  if (object(input) && "edits" in input) {
    if (fields.slice(3).some(k => Object.hasOwn(input, k))) {
      issues.push("edits: move all operation fields inside edits[]");
    }
    if (Array.isArray(input.edits) && input.edits.length <= 50) {
      value = { ...input, edits: input.edits.map((v, i) => op(v, "edits[" + i + "]")) };
    }
  } else value = op(input, "root");
  return { value, normalized, issues };
}

export type EditTrace = (event: string, data: Record<string, unknown>) => void;

export function traceEdit(trace: EditTrace | undefined, event: string, data: Record<string, unknown>, input?: unknown) {
  if (!trace) return;
  try {
    trace(event, input === undefined ? data : { ...data, ...editShape(input) });
  } catch {
    // Diagnostics must never interrupt a call or cause an already-applied edit to be retried.
  }
}

export function editOutcome(error?: string) {
  if (error === undefined) return "success";
  if (error.startsWith("Invalid args")) return "invalid_args";
  if (error.startsWith("Conflict:")) return "hash_conflict";
  if (error.includes("oldString not found")) return "missing_match";
  if (error.includes("oldString matched")) return "ambiguous_match";
  if (error.includes("identical")) return "identical";
  if (error.startsWith("plan mode")) return "plan_mode";
  return "error";
}
