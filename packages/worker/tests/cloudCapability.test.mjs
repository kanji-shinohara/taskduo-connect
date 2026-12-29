import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRunnerCloudCapability,
  deriveAuthStatusFromQuota,
  parseClaudeAuthStatusJson,
} from "../dist/cloudCapability.js";

test("parseClaudeAuthStatusJson strips email, orgId, and tokens", () => {
  const raw = JSON.stringify({
    loggedIn: true,
    authMethod: "claude.ai",
    email: "alice@example.com",
    orgId: "secret-org-id",
    orgName: "Acme-SC",
    subscriptionType: "team",
  });
  const parsed = parseClaudeAuthStatusJson(raw);
  assert.deepEqual(parsed, {
    loggedIn: true,
    orgType: "team",
    orgName: "Acme-SC",
  });
  assert.equal("email" in (parsed ?? {}), false);
  assert.equal("orgId" in (parsed ?? {}), false);
});

test("parseClaudeAuthStatusJson drops orgName if it looks like an email", () => {
  const parsed = parseClaudeAuthStatusJson(
    JSON.stringify({ loggedIn: true, orgName: "user@example.com", subscriptionType: "pro" }),
  );
  assert.deepEqual(parsed, { loggedIn: true, orgType: "personal" });
});

test("deriveAuthStatusFromQuota detects ok, needs_login, and keychain_locked", () => {
  assert.equal(deriveAuthStatusFromQuota("antigravity", { antigravity: { status: "ok" } }), "ok");
  assert.equal(
    deriveAuthStatusFromQuota("antigravity", {
      antigravity: { status: "error", error: "Please sign in to view account usage." },
    }),
    "needs_login",
  );
  assert.equal(
    deriveAuthStatusFromQuota("antigravity", {
      antigravity: { status: "error", error: "Failed to load stored token from keyring: exit status 36" },
    }),
    "keychain_locked",
  );
});

test("buildRunnerCloudCapability reports supported PTY and org metadata", () => {
  const agy = buildRunnerCloudCapability({
    runnerId: "antigravity",
    runnerStatus: "ok",
    quota: { antigravity: { status: "ok" } },
    env: {},
    platform: "darwin",
  });
  assert.equal(agy.supported, true);
  assert.equal(agy.mode, "pty");
  assert.equal(agy.authStatus, "ok");

  const claude = buildRunnerCloudCapability({
    runnerId: "claude",
    runnerStatus: "ok",
    claudeAuth: { loggedIn: true, orgType: "team", orgName: "Acme-SC" },
    env: {},
    platform: "darwin",
  });
  assert.equal(claude.supported, true);
  assert.equal(claude.authStatus, "ok");
  assert.equal(claude.orgType, "team");
  assert.equal(claude.orgName, "Acme-SC");

  const unavailable = buildRunnerCloudCapability({
    runnerId: "antigravity",
    runnerStatus: "unavailable",
    env: {},
    platform: "darwin",
  });
  assert.equal(unavailable.supported, false);
  assert.equal(unavailable.authStatus, "unavailable");
});
