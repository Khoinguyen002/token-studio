import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import { promisify } from "node:util";
import { nativeProxy, observeNativeVpn, withNativeRoute } from "../dist/native-vpn.js";
import { enableNativeVpnIsolation, nativeCommand } from "@studio/adapters";

const tvbox = "socks5h://127.0.0.1:10808";
const current = () => nativeProxy(tvbox).url;
const getNode = async () => ({ platform: "linux/amd64" });

test("native routes stay separate and close with their turn", async () => {
  const seen = [];
  const sf = {
    getNode,
    async openExecStream(id, options) {
      seen.push(id);
      assert.equal(options.direct, true);
      const proc = spawn(options.command, options.args, { env: { ...process.env, ...options.env } });
      proc.stdout.on("data", options.onStdout);
      proc.on("exit", options.onExit);
      proc.on("error", options.onError);
      return { writeStdin: data => proc.stdin.write(data), cancel: () => proc.kill() };
    },
  };
  const ports = await Promise.all(["mac", "win"].map(id => withNativeRoute(id, sf, async () => {
    const port = Number(new URL(current()).port);
    const probes = [];
    const targets = [];
    observeNativeVpn(current(), id, id, value => probes.push(value), async target => {
      targets.push([target, current()]);
      return { ok: true, egressIp: "203.0.113.42", latencyMs: 23 };
    });
    await withNativeRoute("vps-khoinguyen-75172e", sf, async () => assert.equal(current(), tvbox));
    assert.equal(Number(new URL(current()).port), port);
    const sock = net.connect(port, "127.0.0.1");
    sock.setTimeout(5000, () => sock.destroy(new Error("Gate handshake timed out")));
    sock.once("end", () => {
      if (!sock.bytesRead) sock.destroy(new Error("Gate closed before replying"));
    });
    if (id === "win") {
      // Native Codex can send HTTP CONNECT even with a socks5h proxy URL.
      // A private destination exercises the real handler without Internet access.
      sock.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n");
      const [data] = await once(sock, "data");
      assert.match(data.toString(), /^HTTP\/1\.1 403 Forbidden/);
    } else {
      sock.write(Buffer.from([5, 1, 0]));
      const [data] = await once(sock, "data");
      assert.deepEqual([...data], [5, 0]);
    }
    sock.destroy();
    assert.deepEqual(targets, [[id === "win" ? current().replace("socks5h:", "http:") : current(), current()]]);
    assert.deepEqual(probes, [{
      node: id, nodeId: id, protocolSource: "observed",
      protocol: id === "win" ? "HTTP CONNECT" : "SOCKS5",
      status: "Connected", egressIp: "203.0.113.42", latencyMs: 23,
    }]);
    return port;
  })));
  assert.notEqual(ports[0], ports[1]);
  assert.deepEqual(seen.sort(), ["mac", "win"]);
  assert.equal(current(), tvbox);
  for (const port of ports) {
    await assert.rejects(once(net.connect(port, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });
  }
});

test("VPN probe fails safely and never logs credentials or invalid addresses", async () => {
  const check = (url, probe) => new Promise(resolve => observeNativeVpn(url, undefined, undefined, resolve, probe));
  assert.equal((await check("")).status, "Blocked");
  const bad = await check("socks5h://name:secret@127.0.0.1:1234",
    async () => ({ ok: true, egressIp: "invalid", latencyMs: 4, maskedUrl: "secret" }));
  assert.equal(bad.status, "Failed");
  assert.equal(bad.egressIp, undefined);
  assert.equal(JSON.stringify(bad).includes("secret"), false);
  const ok = await check(tvbox, async () => ({ ok: true, egressIp: "2001:db8::1", latencyMs: 12 }));
  assert.equal(ok.node, "TVBox");
  assert.equal(ok.protocolSource, "probe");
  assert.equal(ok.egressIp, "2001:db8::1");
});

test("a broken SF stream closes the connection without TVBox fallback", async () => {
  await withNativeRoute("offline", { getNode, async openExecStream() { throw Error("offline"); } }, async () => {
    const sock = net.connect(Number(new URL(current()).port), "127.0.0.1");
    sock.write(Buffer.from([5, 1, 0]));
    await once(sock, "close");
    assert.notEqual(current(), tvbox);
  });
  assert.equal(nativeProxy("").required, true);
});

test("Linux launcher only exposes Hub and chosen gate", {
  skip: process.env.TEST_NATIVE_NETNS !== "1",
}, async t => {
  const ports = [];
  for (let i = 0; i < 3; i++) {
    const server = net.createServer(sock => sock.end("ok"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    ports.push(server.address().port);
  }
  enableNativeVpnIsolation(ports[0]);
  assert.throws(() => nativeCommand("node", [], {}));
  const env = { ALL_PROXY: "socks5h://127.0.0.1:" + ports[1] };
  const code = `import socket,sys
for i, port in enumerate(sys.argv[1:]):
    with socket.socket() as s:
        s.settimeout(2)
        assert (s.connect_ex(("127.0.0.1", int(port))) == 0) == (i < 2)
        if i < 2: assert s.recv(2) == b"ok"
with socket.socket() as s:
    assert s.connect_ex(("192.0.2.1", 443)) == 101`;
  await promisify(execFile)(...nativeCommand("/usr/bin/python3", ["-c", code, ...ports.map(String)], env),
    { timeout: 5000 });
});
