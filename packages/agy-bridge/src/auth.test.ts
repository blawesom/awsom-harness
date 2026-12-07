import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDefaultConfig } from "@awsom/core";
import { AntigravityAuth, AntigravityAuthError } from "./auth.js";

function tokenFile(dir: string): string {
  const file = path.join(dir, "antigravity-oauth-token");
  fs.writeFileSync(
    file,
    JSON.stringify({
      token: {
        access_token: "expired-access",
        token_type: "Bearer",
        refresh_token: "refresh-original",
        expiry: "2020-01-01T00:00:00.000Z",
      },
      auth_method: "consumer",
      id_token_email: "person@example.com",
    }),
    "utf8"
  );
  return file;
}

function fixtureConfig(dir: string) {
  const config = getDefaultConfig();
  config.architect.tokenFile = tokenFile(dir);
  config.architect.oauthClientId = "fixture-client-id";
  config.architect.oauthClientSecret = "fixture-client-secret";
  return config;
}

test("AntigravityAuth singleflights refresh and atomically persists the agy token", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-auth-"));
  try {
    const config = fixtureConfig(tmp);
    let refreshes = 0;
    const auth = new AntigravityAuth({
      config,
      fetchImpl: async (_url, init) => {
        refreshes += 1;
        const body = new URLSearchParams(String(init?.body));
        assert.equal(body.get("refresh_token"), "refresh-original");
        assert.equal(body.get("grant_type"), "refresh_token");
        return new Response(
          JSON.stringify({ access_token: "fresh-access", expires_in: 3600, token_type: "Bearer" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    });

    const [first, second] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    assert.equal(first, "fresh-access");
    assert.equal(second, "fresh-access");
    assert.equal(refreshes, 1);

    const stored = JSON.parse(fs.readFileSync(config.architect.tokenFile, "utf8")) as {
      token: { access_token: string; refresh_token: string };
      id_token_email: string;
    };
    assert.equal(stored.token.access_token, "fresh-access");
    assert.equal(stored.token.refresh_token, "refresh-original");
    assert.equal(stored.id_token_email, "person@example.com");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AntigravityAuth does not overwrite a newer token refreshed by agy concurrently", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-auth-race-"));
  try {
    const config = fixtureConfig(tmp);
    const file = config.architect.tokenFile;
    const auth = new AntigravityAuth({
      config,
      fetchImpl: async () => {
        const current = JSON.parse(fs.readFileSync(file, "utf8"));
        current.token.access_token = "newer-agy-access";
        current.token.expiry = new Date(Date.now() + 10 * 3600_000).toISOString();
        current.id_token_email = "updated@example.com";
        fs.writeFileSync(file, JSON.stringify(current), "utf8");
        return new Response(JSON.stringify({ access_token: "older-awsom-access", expires_in: 60 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    assert.equal(await auth.getAccessToken(), "older-awsom-access");
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as {
      token: { access_token: string };
      id_token_email: string;
    };
    assert.equal(stored.token.access_token, "newer-agy-access");
    assert.equal(stored.id_token_email, "updated@example.com");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AntigravityAuth turns invalid_grant into an actionable login error", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-auth-revoked-"));
  try {
    const config = fixtureConfig(tmp);
    const auth = new AntigravityAuth({
      config,
      fetchImpl: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    });
    await assert.rejects(
      () => auth.getAccessToken(),
      (err: unknown) => err instanceof AntigravityAuthError && err.code === "invalid_grant" && /agy login/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AntigravityAuth reports missing OAuth client configuration before refreshing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-auth-config-"));
  try {
    const config = getDefaultConfig();
    config.architect.tokenFile = tokenFile(tmp);
    const auth = new AntigravityAuth({
      config,
      fetchImpl: async () => {
        throw new Error("refresh endpoint must not be called");
      },
    });
    await assert.rejects(
      () => auth.getAccessToken(),
      (err: unknown) =>
        err instanceof AntigravityAuthError &&
        err.code === "refresh_failed" &&
        /AWSOM_AGY_OAUTH_CLIENT_ID/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
