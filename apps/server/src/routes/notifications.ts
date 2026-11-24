import type { Hono } from "hono";
import { z } from "zod";
import { extractClientIp, requestEmail } from "../notifications/service.js";
import type { ServerDeps } from "./deps.js";

const SubscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
  label: z.string().max(120).optional(),
});
const FcmSchema = z.object({
  token: z.string().min(20).max(4096),
  label: z.string().max(120).optional(),
});
const PresenceSchema = z.object({ clientId: z.string().min(1).max(80), focused: z.boolean() });
const PrefsSchema = z.object({
  endpoint: z.string().min(1),
  turn: z.boolean().optional(),
  node: z.boolean().optional(),
});
const EndpointSchema = z.object({ endpoint: z.string().min(1) });

export function registerNotificationRoutes(app: Hono, deps: ServerDeps): void {
  const { notifications } = deps;

  app.get("/api/notifications/config", (c) => {
    const devices = notifications.listDevices().map((d) => ({
      id: d.id,
      kind: d.kind,
      endpoint: d.endpoint,
      label: d.label,
      email: d.email,
      prefs: d.prefs,
      createdAt: d.createdAt,
    }));
    return c.json({ ...notifications.publicConfig, devices });
  });

  app.post("/api/notifications/subscribe", async (c) => {
    const parsed = SubscribeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid subscription" }, 400);
    const device = notifications.upsertDevice({
      kind: "webpush",
      endpoint: parsed.data.endpoint,
      keys: parsed.data.keys,
      email: requestEmail.get(c.req.raw) ?? null,
      label: parsed.data.label,
    });
    return c.json({ ok: true, device });
  });

  app.post("/api/notifications/register-fcm", async (c) => {
    const parsed = FcmSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid token" }, 400);
    const device = notifications.upsertDevice({
      kind: "fcm",
      endpoint: parsed.data.token,
      email: requestEmail.get(c.req.raw) ?? null,
      label: parsed.data.label ?? "Android app",
    });
    return c.json({ ok: true, device });
  });

  app.post("/api/notifications/unsubscribe", async (c) => {
    const parsed = EndpointSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
    notifications.removeDeviceByEndpoint(parsed.data.endpoint);
    return c.json({ ok: true });
  });

  app.post("/api/notifications/prefs", async (c) => {
    const parsed = PrefsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
    const { endpoint, ...prefs } = parsed.data;
    const ok = notifications.updatePrefs(endpoint, prefs);
    return ok ? c.json({ ok: true }) : c.json({ error: "Device not found" }, 404);
  });

  app.post("/api/notifications/presence", async (c) => {
    const parsed = PresenceSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
    notifications.setPresence(parsed.data.clientId, parsed.data.focused);
    return c.json({ ok: true });
  });

  app.post("/api/notifications/test", async (c) => {
    const res = await notifications.notify({
      kind: "test",
      title: "K Studio",
      body: "Thông báo thử nghiệm hoạt động tốt.",
      url: "/",
      tag: "test",
      force: true,
    });
    return c.json({ ok: true, ...res });
  });

  app.get("/api/notifications/access-ips", (c) =>
    c.json({
      items: notifications.listAccessIps(),
      currentIp: extractClientIp((n) => c.req.header(n)),
      currentEmail: requestEmail.get(c.req.raw) ?? null,
    }),
  );

  app.post("/api/notifications/access-ips/verify", async (c) => {
    const parsed = z
      .object({ email: z.string().min(1), ip: z.string().min(1), verified: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
    const ok = notifications.verifyIp(
      parsed.data.email,
      parsed.data.ip,
      parsed.data.verified ?? true,
    );
    return ok ? c.json({ ok: true }) : c.json({ error: "IP not found" }, 404);
  });
}
