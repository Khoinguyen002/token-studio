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

export const MuseAccountSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  authConfigured: z.boolean(),
  proxyConfigured: z.boolean(),
  proxyHost: z.string().nullable(),
  workerConnected: z.boolean(),
  busy: z.boolean(),
  tierName: z.string().nullable(),
  vmIdPrefix: z.string().nullable(),
  quota: MuseQuotaSnapshotSchema.nullable(),
  quotaError: z.string().nullable(),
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
    cookie: z.string().trim().min(1).max(32_768).refine(noCrLf, NO_CRLF_MSG),
    proxyUrl: z.string().trim().max(2_048).refine(noCrLf, NO_CRLF_MSG).optional(),
    makeDefault: z.boolean().optional(),
  })
  .strict();
export type CreateMuseAccountBody = z.infer<typeof CreateMuseAccountBodySchema>;

export const UpdateMuseAccountBodySchema = z
  .object({
    label: z.string().trim().max(80).refine(noCrLf, NO_CRLF_MSG).nullable().optional(),
    cookie: z.string().trim().min(1).max(32_768).refine(noCrLf, NO_CRLF_MSG).optional(),
    proxyUrl: z.string().trim().max(2_048).refine(noCrLf, NO_CRLF_MSG).optional(),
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
