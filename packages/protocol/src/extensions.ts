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
});
export type SkillPreference = z.infer<typeof SkillPreferenceSchema>;

export interface DiscoveredSkill {
  name: string;
  description: string;
  source: "global" | "project";
  filePath: string;
  dirPath: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  aliases?: string[];
  nodeId?: string;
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
  source: "global" | "project";
  filePath: string;
  dirPath: string;
  trigger?: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  nodeId?: string;
}

export const McpToolSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});
export type McpToolSummary = z.infer<typeof McpToolSummarySchema>;

export const McpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, "MCP name must contain only letters, numbers, hyphens, and underscores");

export const McpServerConfigSchema = z.object({
  name: McpServerNameSchema,
  transport: z.enum(["stdio", "http"]),
  enabled: z.boolean().default(true),
  loadMode: ExtensionLoadModeSchema.default("on-demand"),
  // stdio fields
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  // http fields
  url: z.string().trim().url().optional(),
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
  command?: string;
  args?: string[];
  /** Env entries with secret values masked; UI sends "__KEEP__" to preserve unchanged secrets */
  envEntries: Array<{ key: string; value: string; masked: boolean }>;
  url?: string;
  bearerTokenEnvVar?: string;
  cachedTools: McpToolSummary[];
  lastTestedAt?: number;
  lastTestError?: string;
}

export interface McpServerRuntimeConfig {
  name: string;
  transport: "stdio" | "http";
  enabledForTurn: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
}

export interface SlashCommandItem {
  id: string;
  command: string;
  label: string;
  kind: "skill" | "mcp" | "mcp_tool";
  description: string;
  source?: "global" | "project";
  loadMode: ExtensionLoadMode;
  aliases?: string[];
  serverName?: string;
  toolName?: string;
}

export const UpdateSkillPrefBodySchema = z.object({
  enabled: z.boolean().optional(),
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

export const UpsertMcpServerBodySchema = z
  .object({
    name: McpServerNameSchema,
    transport: z.enum(["stdio", "http"]),
    enabled: z.boolean().default(true),
    loadMode: ExtensionLoadModeSchema.default("on-demand"),
    command: z.string().trim().optional(),
    args: z.array(z.string()).optional(),
    envEntries: z
      .array(
        z.object({
          key: z.string().trim().min(1),
          value: z.string(),
        }),
      )
      .optional(),
    url: z.string().trim().optional(),
    bearerTokenEnvVar: z.string().trim().optional(),
  })
  .superRefine((val, ctx) => {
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
      } else {
        try {
          const parsed = new URL(val.url);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["url"],
              message: "URL must start with http:// or https://",
            });
          }
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: "Invalid MCP URL",
          });
        }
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
