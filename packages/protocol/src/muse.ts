import { z } from "zod";

const noCrLf = (val: string) => !/[\r\n\0]/.test(val);
const NO_CRLF_MSG = "Value must not contain CR, LF, or NUL characters.";

export const MuseQuotaSnapshotSchema = z.object({
  tierId: z.string().nullable(),
  tierName: z.string().nullable(),
  isPaid: z.boolean(),
  percentUsed: z.number(),
  quotaStatus: z.string().nullable(),
  resetsAt: z.number().nullable(),
  usageLabel: z.string().nullable(),
  usageValueLabel: z.string().nullable(),
  topupLabel: z.string().nullable(),
  topupValueLabel: z.string().nullable(),
  topupBalance: z.number().nullable(),
  topupTotal: z.number().nullable(),
  topupPercentUsed: z.number().nullable(),
  renewsAt: z.number().nullable(),
  fetchedAt: z.number(),
});
export type MuseQuotaSnapshot = z.infer<typeof MuseQuotaSnapshotSchema>;

export const MuseWatchStatusSchema = z.enum([
  "off",
  "initializing",
  "watching",
  "coverage_lost",
  "quarantined",
]);
export type MuseWatchStatus = z.infer<typeof MuseWatchStatusSchema>;

export const MuseAuditSeveritySchema = z.enum([
  "critical",
  "suspect",
  "coverage_lost",
]);
export type MuseAuditSeverity = z.infer<typeof MuseAuditSeveritySchema>;

export const MuseAuditAlertKindSchema = z.enum([
  "foreign_thread",
  "foreign_main_chat",
  "foreign_message",
  "thread_deleted",
  "thread_archived",
  "turn_deleted",
  "coverage_lost",
  "queue_overflow",
]);
export type MuseAuditAlertKind = z.infer<typeof MuseAuditAlertKindSchema>;

export const MuseAuditAlertSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  vmId: z.string(),
  severity: MuseAuditSeveritySchema,
  kind: MuseAuditAlertKindSchema,
  sessionId: z.string().nullable(),
  messageId: z.string().nullable(),
  details: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
  acknowledgedAt: z.number().nullable(),
});
export type MuseAuditAlert = z.infer<typeof MuseAuditAlertSchema>;

export const MuseAuditSummarySchema = z.object({
  enabled: z.boolean(),
  vmId: z.string().nullable(),
  status: MuseWatchStatusSchema,
  quarantined: z.boolean(),
  quarantinedAt: z.number().nullable(),
  quarantineReason: z.string().nullable(),
  unackedAlertCount: z.number().int().nonnegative(),
  unackedCriticalCount: z.number().int().nonnegative(),
  coverageLostSince: z.number().nullable(),
  coverageLostReason: z.string().nullable(),
  lastLiveEventAt: z.number().nullable(),
  lastPollAt: z.number().nullable(),
  lastError: z.string().nullable(),
});
export type MuseAuditSummary = z.infer<typeof MuseAuditSummarySchema>;

export const MuseAuditResponseSchema = z.object({
  accountId: z.string(),
  watch: MuseAuditSummarySchema,
  alerts: z.array(MuseAuditAlertSchema),
});
export type MuseAuditResponse = z.infer<typeof MuseAuditResponseSchema>;

export const MuseAuditCheckBodySchema = z
  .object({
    accountId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type MuseAuditCheckBody = z.infer<typeof MuseAuditCheckBodySchema>;

export const MuseAuditAckBodySchema = z.union([
  z
    .object({
      accountId: z.string().trim().min(1).max(64),
      all: z.literal(true),
    })
    .strict(),
  z
    .object({
      accountId: z.string().trim().min(1).max(64),
      alertIds: z.array(z.string().trim().min(1).max(128)).min(1).max(200),
    })
    .strict(),
]);
export type MuseAuditAckBody = z.infer<typeof MuseAuditAckBodySchema>;

export const MuseAuditUnlockBodySchema = z
  .object({
    accountId: z.string().trim().min(1).max(64),
    rotateMcpToken: z.boolean().optional(),
    rebaseline: z.boolean().optional(),
  })
  .strict();
export type MuseAuditUnlockBody = z.infer<typeof MuseAuditUnlockBodySchema>;

export const MuseTransportTypeSchema = z.enum(["python-worker", "chrome-cdp"]);
export type MuseTransportType = z.infer<typeof MuseTransportTypeSchema>;

export const MuseAccountSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  transport: MuseTransportTypeSchema,
  cdpUrl: z.string().nullable(),
  cleanMessageMode: z.boolean(),
  mcpTokenConfigured: z.boolean(),
  mcpTokenFingerprint: z.string().nullable(),
  authConfigured: z.boolean(),
  proxyConfigured: z.boolean(),
  proxyHost: z.string().nullable(),
  workerConnected: z.boolean(),
  busy: z.boolean(),
  tierName: z.string().nullable(),
  vmIdPrefix: z.string().nullable(),
  quota: MuseQuotaSnapshotSchema.nullable(),
  quotaError: z.string().nullable(),
  intrusionWatchEnabled: z.boolean(),
  watch: MuseAuditSummarySchema,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MuseAccountSummary = z.infer<typeof MuseAccountSummarySchema>;

export const MuseLeaseSummarySchema = z.object({
  active: z.literal(true),
  accountId: z.string(),
  accountLabel: z.string(),
  sessionId: z.string(),
  turnId: z.string(),
  projectPath: z.string(),
  projectName: z.string(),
  writable: z.boolean(),
  sandboxExec: z.boolean().optional(),
  expiresAt: z.number(),
  inFlightMcpCalls: z.number(),
});
export type MuseLeaseSummary = z.infer<typeof MuseLeaseSummarySchema>;

export const MuseLegacyLeaseSchema = z.union([
  MuseLeaseSummarySchema,
  z.object({ active: z.literal(false) }),
]);
export type MuseLegacyLease = z.infer<typeof MuseLegacyLeaseSchema>;

export const MuseStatusSchema = z.object({
  endpointUrl: z.string(),
  tokenFingerprint: z.string(),
  toolNames: z.array(z.string()),
  accountId: z.string().nullable(),
  defaultAccountId: z.string().nullable(),
  authConfigured: z.boolean(),
  proxyConfigured: z.boolean(),
  proxyHost: z.string().nullable(),
  workerConnected: z.boolean(),
  quota: MuseQuotaSnapshotSchema.nullable(),
  lease: MuseLegacyLeaseSchema,
  accounts: z.array(MuseAccountSummarySchema),
  leases: z.array(MuseLeaseSummarySchema),
});
export type MuseStatus = z.infer<typeof MuseStatusSchema>;

export const MuseQuotaResultSchema = z.object({
  ok: z.boolean(),
  accountId: z.string().nullable().optional(),
  quota: MuseQuotaSnapshotSchema.nullable(),
  cached: z.boolean(),
  error: z.string().nullable(),
});
export type MuseQuotaResult = z.infer<typeof MuseQuotaResultSchema>;

export const CreateMuseAccountBodySchema = z
  .object({
    label: z.string().trim().min(1).max(80).refine(noCrLf, NO_CRLF_MSG).optional(),
    transport: MuseTransportTypeSchema.optional(),
    cookie: z.string().trim().max(32_768).refine(noCrLf, NO_CRLF_MSG).optional(),
    cdpUrl: z.string().trim().max(256).refine(noCrLf, NO_CRLF_MSG).optional(),
    cleanMessageMode: z.boolean().optional(),
    proxyUrl: z.string().trim().max(2_048).refine(noCrLf, NO_CRLF_MSG).optional(),
    makeDefault: z.boolean().optional(),
    intrusionWatchEnabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const transport = val.transport ?? "python-worker";
    if (transport === "chrome-cdp") {
      if (!val.cdpUrl || !val.cdpUrl.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cdpUrl"],
          message: "CDP URL is required for chrome-cdp transport.",
        });
      }
    } else if (!val.cookie || !val.cookie.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cookie"],
        message: "Cookie is required for python-worker transport.",
      });
    }
  });
export type CreateMuseAccountBody = z.infer<typeof CreateMuseAccountBodySchema>;

export const UpdateMuseAccountBodySchema = z
  .object({
    label: z.string().trim().max(80).refine(noCrLf, NO_CRLF_MSG).nullable().optional(),
    transport: MuseTransportTypeSchema.optional(),
    cookie: z.string().trim().min(1).max(32_768).refine(noCrLf, NO_CRLF_MSG).optional(),
    cdpUrl: z.string().trim().max(256).refine(noCrLf, NO_CRLF_MSG).nullable().optional(),
    cleanMessageMode: z.boolean().optional(),
    proxyUrl: z.string().trim().max(2_048).refine(noCrLf, NO_CRLF_MSG).optional(),
    intrusionWatchEnabled: z.boolean().optional(),
  })
  .strict();
export type UpdateMuseAccountBody = z.infer<typeof UpdateMuseAccountBodySchema>;

export const SetDefaultMuseAccountBodySchema = z
  .object({
    accountId: z.string().trim().min(1).max(64),
  })
  .strict();
export type SetDefaultMuseAccountBody = z.infer<typeof SetDefaultMuseAccountBodySchema>;

export const RevokeMuseLeaseBodySchema = z.union([
  z
    .object({
      turnId: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      all: z.literal(true),
    })
    .strict(),
  z
    .object({
      accountId: z.string().trim().min(1).max(64).optional(),
      sessionId: z.string().trim().min(1).max(128).optional(),
    })
    .strict()
    .refine((v) => Boolean(v.accountId || v.sessionId), {
      message: "Specify turnId, accountId, sessionId, or { all: true }.",
    }),
]);
export type RevokeMuseLeaseBody = z.infer<typeof RevokeMuseLeaseBodySchema>;
