import { z } from "zod";

export const ExtensionLoadModeSchema = z.enum(["always", "on-demand"]);
export type ExtensionLoadMode = z.infer<typeof ExtensionLoadModeSchema>;

export const ExtensionScopeSchema = z.enum(["global", "project"]);
export type ExtensionScope = z.infer<typeof ExtensionScopeSchema>;

export const ExtensionNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(64, "Name must be at most 64 characters")
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/,
    "Name must start with a letter or digit and use only letters, digits, hyphens, underscores, or dots",
  )
  .refine((v) => !v.includes(".."), "Name must not contain '..'");

export const SkillPreferenceSchema = z.object({
  enabled: z.boolean().default(true),
  loadMode: ExtensionLoadModeSchema.optional().default("on-demand"),
  /** Whether the skill appears in `/` slash-command autocomplete suggestions (default true). When false, the skill stays enabled on-demand in the background and can still be invoked manually via `/<name>`. */
  showInSlash: z.boolean().optional().default(true),
});
export type SkillPreference = z.infer<typeof SkillPreferenceSchema>;

export interface DiscoveredSkill {
  name: string;
  description: string;
  source: "builtin" | "global" | "project";
  filePath: string;
  dirPath: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  showInSlash: boolean;
  aliases?: string[];
  nodeId?: string;
  builtin?: boolean;
  editable?: boolean;
}

export const RulePreferenceSchema = z.object({
  enabled: z.boolean().default(true),
  /** Optional explicit override; when omitted, rule uses its frontmatter trigger default. */
  loadMode: ExtensionLoadModeSchema.optional(),
});
export type RulePreference = z.infer<typeof RulePreferenceSchema>;

export interface DiscoveredRule {
  name: string;
  description: string;
  source: "builtin" | "global" | "project";
  filePath: string;
  dirPath: string;
  trigger?: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  nodeId?: string;
  builtin?: boolean;
  editable?: boolean;
}

export const McpToolSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});
export type McpToolSummary = z.infer<typeof McpToolSummarySchema>;

export const McpScopeSchema = z.enum(["global", "node", "project"]);
export type McpScope = z.infer<typeof McpScopeSchema>;

export const McpSourceKindSchema = z.enum([
  "builtin",
  "global",
  "node",
  "project-hub",
  "project-repo-agents",
  "project-repo-root",
]);
export type McpSourceKind = z.infer<typeof McpSourceKindSchema>;

export const McpRunOnSchema = z.enum(["hub", "node"]);
export type McpRunOn = z.infer<typeof McpRunOnSchema>;

export const McpPrefOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  loadMode: ExtensionLoadModeSchema.optional(),
  alias: z
    .string()
    .trim()
    .max(64)
    .regex(/^[a-zA-Z0-9_-]*$/, "MCP alias must contain only letters, numbers, hyphens, and underscores")
    .optional(),
  approvedCommandHash: z.string().optional(),
});
export type McpPrefOverride = z.infer<typeof McpPrefOverrideSchema>;

export const McpTestCacheEntrySchema = z.object({
  cachedTools: z.array(McpToolSummarySchema).optional(),
  lastTestedAt: z.number().int().nonnegative().optional(),
  lastTestError: z.string().optional(),
});
export type McpTestCacheEntry = z.infer<typeof McpTestCacheEntrySchema>;

export const McpSecretKeySchema = z
  .string()
  .trim()
  .min(1, "Secret key is required")
  .max(128, "Secret key must be at most 128 characters")
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Secret key must match [A-Za-z_][A-Za-z0-9_]*");

export interface PublicMcpSecretEntry {
  key: string;
  value: string;
  masked: boolean;
  scope: McpScope;
}

export function isValidMcpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const normalized = trimmed
    .replace(/:\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, ":8080")
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "placeholder");
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const McpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, "MCP name must contain only letters, numbers, hyphens, and underscores");

export const McpAliasSchema = z
  .string()
  .trim()
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, "MCP alias must contain only letters, numbers, hyphens, and underscores");

export const McpServerConfigSchema = z.object({
  name: McpServerNameSchema,
  transport: z.enum(["stdio", "http"]),
  enabled: z.boolean().default(true),
  loadMode: ExtensionLoadModeSchema.default("on-demand"),
  runOn: McpRunOnSchema.optional(),
  alias: McpAliasSchema.optional(),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().max(32_000).optional(),
  // stdio fields
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().trim().max(1024).optional(),
  // http fields
  url: z.string().trim().refine(isValidMcpUrl, "Invalid MCP URL").optional(),
  headers: z.record(z.string(), z.string()).optional(),
  bearerTokenEnvVar: z
    .string()
    .trim()
    .regex(/^[A-Z0-9_]+$/, "Env var must be UPPER_SNAKE_CASE")
    .optional(),
  // discovered tools cache
  cachedTools: z.array(McpToolSummarySchema).optional(),
  lastTestedAt: z.number().int().nonnegative().optional(),
  lastTestError: z.string().optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export interface PublicMcpServerConfig {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  runOn: McpRunOn;
  explicitRunOn?: McpRunOn;
  scope: McpScope;
  source: McpSourceKind;
  sourceFile?: string;
  inherited?: boolean;
  hasPrefOverride?: boolean;
  overridesScope?: McpScope;
  needsApproval?: boolean;
  commandHash?: string;
  referencedVars: string[];
  missingVars: string[];
  editable: boolean;
  builtin?: boolean;
  description?: string;
  alias?: string;
  instructions?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  /** Env entries with secret values masked; UI sends "__KEEP__" to preserve unchanged secrets */
  envEntries: Array<{ key: string; value: string; masked: boolean }>;
  url?: string;
  /** HTTP headers with secret values masked; UI sends "__KEEP__" to preserve unchanged secrets */
  headerEntries: Array<{ key: string; value: string; masked: boolean }>;
  bearerTokenEnvVar?: string;
  cachedTools: McpToolSummary[];
  lastTestedAt?: number;
  lastTestError?: string;
}

export interface McpServerRuntimeConfig {
  name: string;
  transport: "stdio" | "http";
  enabledForTurn: boolean;
  runOn: McpRunOn;
  scope: McpScope;
  source: McpSourceKind;
  alias?: string;
  description?: string;
  instructions?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  expandEnvKeys?: string[];
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  cachedTools?: McpToolSummary[];
  nodeId?: string;
  projectPath?: string;
}

export interface SlashCommandItem {
  id: string;
  command: string;
  label: string;
  kind: "skill" | "mcp" | "mcp_tool";
  description: string;
  source?: "builtin" | "global" | "node" | "project";
  loadMode: ExtensionLoadMode;
  aliases?: string[];
  serverName?: string;
  toolName?: string;
}

export const UpdateSkillPrefBodySchema = z.object({
  enabled: z.boolean().optional(),
  showInSlash: z.boolean().optional(),
  loadMode: ExtensionLoadModeSchema.optional(),
  scope: ExtensionScopeSchema.optional(),
  projectId: z.string().trim().min(1).optional(),
});

export const UpdateRulePrefBodySchema = z.object({
  enabled: z.boolean().optional(),
  loadMode: ExtensionLoadModeSchema.optional(),
  scope: ExtensionScopeSchema.optional(),
  projectId: z.string().trim().min(1).optional(),
});

export const UpsertGlobalSkillBodySchema = z.object({
  name: ExtensionNameSchema,
  originalName: ExtensionNameSchema.optional(),
  description: z.string().trim().max(500).default(""),
  content: z.string().max(256_000).default(""),
});

export const UpsertGlobalRuleBodySchema = z.object({
  name: ExtensionNameSchema,
  originalName: ExtensionNameSchema.optional(),
  description: z.string().trim().max(500).default(""),
  content: z.string().max(256_000).default(""),
  loadMode: ExtensionLoadModeSchema.default("on-demand"),
});

function refineMcpScopeTarget(
  val: { scope: McpScope; nodeId?: string; projectId?: string },
  ctx: z.RefinementCtx,
): void {
  if (val.scope === "node" && !val.nodeId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["nodeId"],
      message: "nodeId is required when scope is 'node'",
    });
  }
  if (val.scope === "project" && !val.projectId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["projectId"],
      message: "projectId is required when scope is 'project'",
    });
  }
}

export const UpsertMcpServerBodySchema = z
  .object({
    scope: McpScopeSchema.default("global"),
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    originalName: McpServerNameSchema.optional(),
    name: McpServerNameSchema,
    transport: z.enum(["stdio", "http"]),
    enabled: z.boolean().default(true),
    loadMode: ExtensionLoadModeSchema.default("on-demand"),
    runOn: McpRunOnSchema.optional(),
    alias: McpAliasSchema.optional(),
    description: z.string().trim().max(500).optional(),
    instructions: z.string().max(32_000).optional(),
    command: z.string().trim().optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().trim().max(1024).optional(),
    envEntries: z
      .array(
        z.object({
          key: z.string().trim().min(1),
          value: z.string(),
        }),
      )
      .optional(),
    url: z.string().trim().optional(),
    headerEntries: z
      .array(
        z.object({
          key: z.string().trim().min(1),
          value: z.string(),
        }),
      )
      .optional(),
    bearerTokenEnvVar: z.string().trim().optional(),
  })
  .superRefine((val, ctx) => {
    refineMcpScopeTarget(val, ctx);
    if (val.transport === "stdio" && !val.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: "Command is required for stdio MCP servers",
      });
    }
    if (val.transport === "http") {
      if (!val.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: "URL is required for HTTP MCP servers",
        });
      } else if (!isValidMcpUrl(val.url)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: "Invalid MCP URL (must start with http:// or https://)",
        });
      }
      if (val.bearerTokenEnvVar && !/^[A-Z0-9_]+$/.test(val.bearerTokenEnvVar)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bearerTokenEnvVar"],
          message: "Bearer token env var must be UPPER_SNAKE_CASE (e.g. NOTION_TOKEN)",
        });
      }
    }
  });

export const SaveRawMcpConfigBodySchema = z
  .object({
    scope: McpScopeSchema.default("global"),
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    rawJson: z.string().max(512_000),
  })
  .superRefine(refineMcpScopeTarget);

export const UpdateMcpPrefBodySchema = z
  .object({
    scope: McpScopeSchema,
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    enabled: z.boolean().optional(),
    loadMode: ExtensionLoadModeSchema.optional(),
    alias: z
      .string()
      .trim()
      .max(64)
      .regex(/^[a-zA-Z0-9_-]*$/, "MCP alias must contain only letters, numbers, hyphens, and underscores")
      .nullable()
      .optional(),
    approveCommandHash: z.string().trim().min(1).max(128).optional(),
    reset: z.boolean().optional(),
  })
  .superRefine(refineMcpScopeTarget);

export const TestMcpServerBodySchema = z
  .object({
    scope: McpScopeSchema.default("global"),
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
  })
  .superRefine(refineMcpScopeTarget);

export const ReplaceMcpSecretsBodySchema = z
  .object({
    scope: McpScopeSchema.default("global"),
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    entries: z.array(
      z.object({
        key: McpSecretKeySchema,
        value: z.string().max(16_384),
      }),
    ),
  })
  .superRefine(refineMcpScopeTarget);

export const UpsertMcpSecretBodySchema = z
  .object({
    scope: McpScopeSchema.default("global"),
    nodeId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    key: McpSecretKeySchema,
    value: z.string().max(16_384),
  })
  .superRefine(refineMcpScopeTarget);
