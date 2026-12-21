import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import type { SfClient } from "./nodes/sf-client.js";

import { probeEgressProxy, parseEgressProxyUrl } from "@studio/adapters";
import type { TurnVpnProbe } from "@studio/protocol";

interface RouteScope {
  url: string;
  onFirst?: (byte?: number) => void;
}
const route = new AsyncLocalStorage<RouteScope>();
const hostId = process.env.STUDIO_VPS_NODE_ID?.trim() || "vps-khoinguyen-75172e";

export function nativeProxy(defaultUrl: string) {
  return { url: route.getStore()?.url ?? defaultUrl, required: true };
}

// Probe the same gate once per turn, without putting a network round-trip on
// the critical path. The probe IP is not a provider-reported address.
export function observeNativeVpn(
  url: string, nodeId: string | undefined, name: string | undefined,
  report: (result: TurnVpnProbe) => void,
  probe = probeEgressProxy,
) {
  const scope = route.getStore();
  const remote = scope !== undefined;
  const base = {
    node: remote ? name || nodeId || "SF" : "TVBox",
    nodeId: remote ? nodeId : "k-home-f1-tvbox-agent",
  };
  async function measure(byte?: number) {
    const observed = byte === 5 || byte === 67;
    const protocolSource = observed ? "observed" : "probe";
    if (!url) return report({ ...base, protocolSource, status: "Blocked" });
    let parsed;
    try {
      parsed = parseEgressProxyUrl(url);
    } catch {
      return report({ ...base, protocolSource, status: "Blocked" });
    }
    if (parsed.host !== "127.0.0.1") {
      return report({ ...base, protocolSource, status: "Blocked" });
    }
    const http = observed ? byte === 67 : parsed.protocol.startsWith("http");
    const protocol = http ? "HTTP CONNECT" : "SOCKS5";
    if (remote && byte === undefined) {
      return report({ ...base, protocolSource, status: "Failed" });
    }
    const target = remote && http ? url.replace(/^socks5h:/, "http:") : url;
    const result = await probe(target, { timeoutMs: 4000 }).catch(() => undefined);
    const ip = result?.ok && result.egressIp && net.isIP(result.egressIp) ? result.egressIp : undefined;
    report({ ...base, protocolSource, protocol, status: ip ? "Connected" : "Failed",
      egressIp: ip, latencyMs: result?.latencyMs });
  }
  const start = (byte?: number) => { void measure(byte).catch(() => {}); };
  if (scope && url) scope.onFirst = AsyncLocalStorage.bind(start);
  else start();
}

// Run the existing Gate over binary SF stdin/stdout. No inbound port on the node.
// --input-type=module keeps the same ESM semantics as vpn-gate-proxy.mjs.
function gateSource() {
  return fs.readFileSync(new URL("../../../scripts/vpn-gate-proxy.mjs", import.meta.url), "utf8") + `
import { Duplex } from "node:stream";
const peer = Duplex.from({readable: process.stdin, writable: process.stdout});
peer.setTimeout = () => peer;
peer.once("error", () => process.exit(1));
peer.once("close", () => process.exit(0));
// Match the standalone TVBox gate. Native clients also use HTTP CONNECT.
peer.once("data", data => {
  if (data[0] === 0x05) void handleSocks5(peer, data);
  else void handleHttpConnect(peer, data);
});
process.stdin.once("end", () => process.exit(0));
`;
}

function connect(client: net.Socket, sf: Pick<SfClient, "openExecStream">, id: string, binary: () => Promise<string>) {
  client.on("error", () => client.destroy());
  client.setTimeout(180_000, () => client.destroy());
  // TCP readiness probes never send bytes and must not launch a remote CLI.
  client.once("data", async first => {
    client.pause();
    try {
      const command = await binary();
      if (client.destroyed) return;
      const stream = await sf.openExecStream(id, {
        command, direct: true,
        args: ["--input-type=module", "-e", gateSource()],
        env: { VPN_GATE_ALLOW_PRIVATE: "0", VPN_GATE_USER: "", VPN_GATE_PASS: "" },
        onStdout: data => {
          if (client.writableLength > 8 * 1024 * 1024) client.destroy();
          else if (client.writable) client.write(data);
        },
        onExit: () => client.end(),
        onError: () => client.destroy(),
      });
      if (client.destroyed) return stream.cancel();
      client.once("close", () => stream.cancel());
      stream.writeStdin(first);
      client.on("data", data => stream.writeStdin(data));
      client.resume();
    } catch {
      client.destroy();
    }
  });
}

export async function withNativeRoute<T>(
  id: string | null | undefined, sf: Pick<SfClient, "openExecStream" | "getNode"> | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!id || id === hostId || id === "k-home-f1-tvbox-agent") return route.exit(run);
  const scope: RouteScope = { url: "" };
  if (!sf) return route.run(scope, run);
  let runtime: Promise<string> | undefined;
  const binary = () => runtime ??= sf.getNode(id)
    .then(node => node?.platform?.startsWith("darwin") ? "/opt/homebrew/bin/node" : "node");
  const sockets = new Set<net.Socket>();
  const server = net.createServer(client => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    client.once("data", first => {
      const notify = scope.onFirst;
      scope.onFirst = undefined; // The probe itself also connects to this listener.
      notify?.(first[0]);
    });
    connect(client, sf, id, binary);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address() as net.AddressInfo;
    scope.url = "socks5h://127.0.0.1:" + address.port;
    return await route.run(scope, run);
  } finally {
    // Delayed work may retain the async context after the port is recycled.
    scope.onFirst?.();
    scope.url = "";
    server.close();
    for (const socket of sockets) socket.destroy();
  }
}
