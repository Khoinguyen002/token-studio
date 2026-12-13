import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  InfisicalSecretManager,
  readInfisicalBootstrapFromEnv,
} from "../../dist/vault/infisical.js";

test("InfisicalSecretManager: Universal Auth login, import precedence, hot-reload deletion, bootstrap protection, and redaction", async () => {
  let activeSecrets = [
    { secretKey: "TOKEN_PLAN_API_KEY", secretValue: "sk-sp-from-infisical-1" },
    { secretKey: "STUDIO_EGRESS_PROXY_URL", secretValue: "socks5h://127.0.0.1:10808" },
    { secretKey: "STUDIO_EGRESS_PROXY_REQUIRED", secretValue: "true" },
    { secretKey: "INFISICAL_CLIENT_SECRET", secretValue: "should-not-overwrite-bootstrap" },
  ];
  let failAuth = false;

  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/v1/auth/universal-auth/login") {
        if (failAuth) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Invalid credentials" }));
          return;
        }
        const parsed = JSON.parse(body);
        assert.equal(parsed.clientId, "cid-123");
        assert.equal(parsed.clientSecret, "csec-super-secret");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accessToken: "inf-tok-abc" }));
        return;
      }

      if (req.method === "GET" && req.url?.startsWith("/api/v3/secrets/raw?")) {
        assert.equal(req.headers.authorization, "Bearer inf-tok-abc");
        const u = new URL(`http://127.0.0.1${req.url}`);
        assert.equal(u.searchParams.get("workspaceId"), "proj-xyz");
        assert.equal(u.searchParams.get("environment"), "prod");
        assert.equal(u.searchParams.get("secretPath"), "/token-studio");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            imports: [
              {
                secrets: [
                  { secretKey: "TOKEN_PLAN_API_KEY", secretValue: "sk-sp-imported-older" },
                  { secretKey: "SF_HUB_TOKEN", secretValue: "sf-imported-token" },
                ],
              },
            ],
            secrets: activeSecrets,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const port = await new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });

  try {
    const fakeEnv = {
      INFISICAL_SITE_URL: `http://127.0.0.1:${port}`,
      INFISICAL_CLIENT_ID: "cid-123",
      INFISICAL_CLIENT_SECRET: "csec-super-secret",
      INFISICAL_PROJECT_ID: "proj-xyz",
      INFISICAL_ENVIRONMENT: "prod",
      INFISICAL_SECRET_PATH: "token-studio",
    };

    const bootstrap = readInfisicalBootstrapFromEnv(fakeEnv);
    assert.ok(bootstrap);
    assert.equal(bootstrap.secretPath, "/token-studio");

    const mgr = new InfisicalSecretManager({ bootstrap, targetEnv: fakeEnv });
    assert.equal(mgr.isConfigured(), true);

    // 1. Initial sync: direct secret overrides imported secret; bootstrap key is never overwritten
    const first = await mgr.sync();
    assert.equal(first.status.loadedCount, 4);
    assert.equal(fakeEnv.TOKEN_PLAN_API_KEY, "sk-sp-from-infisical-1");
    assert.equal(fakeEnv.SF_HUB_TOKEN, "sf-imported-token");
    assert.equal(fakeEnv.STUDIO_EGRESS_PROXY_URL, "socks5h://127.0.0.1:10808");
    assert.equal(fakeEnv.STUDIO_EGRESS_PROXY_REQUIRED, "true");
    assert.equal(fakeEnv.INFISICAL_CLIENT_SECRET, "csec-super-secret");

    const redactList = mgr.getSecretValuesForRedaction();
    assert.ok(redactList.includes("csec-super-secret"));
    assert.ok(redactList.includes("sk-sp-from-infisical-1"));

    // 2. Hot-reload removes keys deleted in Infisical and updates changed values
    activeSecrets = [
      { secretKey: "TOKEN_PLAN_API_KEY", secretValue: "sk-sp-rotated-2" },
    ];
    const second = await mgr.sync();
    assert.equal(second.status.loadedCount, 2); // TOKEN_PLAN_API_KEY + imported SF_HUB_TOKEN
    assert.equal(fakeEnv.TOKEN_PLAN_API_KEY, "sk-sp-rotated-2");
    assert.equal(fakeEnv.STUDIO_EGRESS_PROXY_URL, undefined);
    assert.equal(fakeEnv.STUDIO_EGRESS_PROXY_REQUIRED, undefined);

    // 3. Auth failure surfaces error in status without wiping previously loaded env
    failAuth = true;
    await assert.rejects(() => mgr.sync(), /HTTP 401/);
    const errStatus = mgr.getStatus();
    assert.match(errStatus.error ?? "", /HTTP 401/);
    assert.equal(fakeEnv.TOKEN_PLAN_API_KEY, "sk-sp-rotated-2");
  } finally {
    srv.close();
  }
});
