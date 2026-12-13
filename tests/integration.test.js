"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const root = path.resolve(__dirname, "..");
const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required. Integration tests must use an isolated test database.");
}

const parsedDatabaseUrl = new URL(databaseUrl);
const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, ""));
if (!["localhost", "127.0.0.1", "::1"].includes(parsedDatabaseUrl.hostname) || !/_test\b/i.test(databaseName)) {
  throw new Error("Refusing to run integration tests against a non-local or non-test database.");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function extractSessionCookie(response) {
  const header = response.headers.get("set-cookie") || "";
  const cookie = header.split(";")[0];
  assert.match(cookie, /^my_level_session=/, "Expected the server to issue a session cookie");
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  return cookie;
}

test("MY-PRIME core account, goal and permissions flows", { timeout: 90000 }, async (t) => {
  const port = await freePort();
  const baseUrl = "http://127.0.0.1:" + port;
  const bootstrapCode = process.env.TEST_BOOTSTRAP_CODE || "my-prime-ci-bootstrap-code";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      DATABASE_SSL: "false",
      BOOTSTRAP_CODE: bootstrapCode,
      PORT: String(port),
      NODE_ENV: "test"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverOutput = "";
  child.stdout.on("data", (chunk) => { serverOutput += chunk.toString(); });
  child.stderr.on("data", (chunk) => { serverOutput += chunk.toString(); });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), delay(5000)]);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error("Test server exited during startup.\n" + serverOutput);
    }
    try {
      const response = await fetch(baseUrl + "/health");
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(250);
  }
  assert.ok(ready, "Test server did not become ready.\n" + serverOutput);

  async function request(route, options = {}) {
    const headers = {};
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.cookie) headers.cookie = options.cookie;
    if (options.origin) headers.origin = options.origin;

    const response = await fetch(baseUrl + route, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, headers: response.headers, data, text };
  }

  let ownerCookie = "";
  let ownerGoalId = "";
  let ownerStepId = "";
  let memberCookie = "";
  let memberId = "";
  let memberEmail = "";

  await t.test("public page, offline shell and health endpoint", async () => {
    const health = await request("/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.data, { ok: true });

    const page = await request("/");
    assert.equal(page.status, 200);
    assert.match(page.text, /id=["']authForm["']/);
    assert.match(page.text, /id=["']app["']/);

    const worker = await request("/sw.js");
    assert.equal(worker.status, 200);
    assert.match(worker.text, /const FALLBACK=/);

    const setupStatus = await request("/api/setup-status");
    assert.equal(setupStatus.status, 200);
    assert.equal(setupStatus.data.needsSetup, true);
  });

  await t.test("unauthenticated requests are rejected and cross-origin API calls are blocked", async () => {
    for (const route of ["/api/me", "/api/workspace", "/api/analytics", "/api/leaderboard", "/api/members"]) {
      const response = await request(route);
      assert.equal(response.status, 401, route + " should require a session");
    }

    const crossOrigin = await request("/api/setup-status", { origin: "https://not-my-prime.example" });
    assert.equal(crossOrigin.status, 403);
  });

  await t.test("owner setup is protected and creates a secure session", async () => {
    const invalid = await request("/api/setup", {
      method: "POST",
      body: {
        code: "wrong-bootstrap-code",
        email: "owner@example.test",
        displayName: "Owner",
        password: "PrimeTestPassword123!"
      }
    });
    assert.equal(invalid.status, 403);

    const created = await request("/api/setup", {
      method: "POST",
      body: {
        code: bootstrapCode,
        email: "owner@example.test",
        displayName: "Prime Owner",
        password: "PrimeTestPassword123!"
      }
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.user.role, "owner");
    ownerCookie = extractSessionCookie(created);

    const duplicateSetup = await request("/api/setup", {
      method: "POST",
      body: {
        code: bootstrapCode,
        email: "another-owner@example.test",
        displayName: "Another Owner",
        password: "PrimeTestPassword123!"
      }
    });
    assert.equal(duplicateSetup.status, 409);

    const me = await request("/api/me", { cookie: ownerCookie });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, "owner@example.test");
    assert.equal(Object.hasOwn(me.data.user, "password_hash"), false);
  });

  await t.test("login works and incorrect passwords are rejected", async () => {
    const wrong = await request("/api/login", {
      method: "POST",
      body: { email: "owner@example.test", password: "incorrect-password" }
    });
    assert.equal(wrong.status, 401);

    const login = await request("/api/login", {
      method: "POST",
      body: { email: "OWNER@example.test", password: "PrimeTestPassword123!" }
    });
    assert.equal(login.status, 200);
    ownerCookie = extractSessionCookie(login);

    const me = await request("/api/me", { cookie: ownerCookie });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.role, "owner");
  });

  await t.test("goal steps update progress and XP can be reversed", async () => {
    const invalidGoal = await request("/api/goals", {
      method: "POST",
      cookie: ownerCookie,
      body: { title: "Invalid direction", direction: "unknown" }
    });
    assert.equal(invalidGoal.status, 400);

    const createdGoal = await request("/api/goals", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        title: "Test goal",
        description: "Created by the isolated automated test",
        direction: "body"
      }
    });
    assert.equal(createdGoal.status, 201);
    ownerGoalId = String(createdGoal.data.goal.id);

    const createdStep = await request("/api/goals/" + ownerGoalId + "/steps", {
      method: "POST",
      cookie: ownerCookie,
      body: { title: "Complete a test step" }
    });
    assert.equal(createdStep.status, 201);
    ownerStepId = String(createdStep.data.step.id);

    const completed = await request("/api/steps/" + ownerStepId + "/toggle", {
      method: "POST",
      cookie: ownerCookie,
      body: { completed: true }
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.data.completed, true);

    const completedAnalytics = await request("/api/analytics?tz=Europe%2FAmsterdam", { cookie: ownerCookie });
    assert.equal(completedAnalytics.status, 200);
    assert.equal(completedAnalytics.data.xp, 8);
    assert.equal(completedAnalytics.data.completedSteps, 1);

    const reversed = await request("/api/steps/" + ownerStepId + "/toggle", {
      method: "POST",
      cookie: ownerCookie,
      body: { completed: false }
    });
    assert.equal(reversed.status, 200);
    assert.equal(reversed.data.completed, false);

    const reversedAnalytics = await request("/api/analytics?tz=Europe%2FAmsterdam", { cookie: ownerCookie });
    assert.equal(reversedAnalytics.data.xp, 0);
    assert.equal(reversedAnalytics.data.completedSteps, 0);
  });

  await t.test("activity submission is idempotent and reflected in analytics", async () => {
    const payload = {
      title: "Automated test action",
      direction: "mind",
      note: "Integration test",
      durationMinutes: 15,
      happenedAt: new Date().toISOString(),
      idempotencyKey: "my-prime-ci-action-1"
    };

    const first = await request("/api/activity", {
      method: "POST",
      cookie: ownerCookie,
      body: payload
    });
    assert.equal(first.status, 201);

    const repeated = await request("/api/activity", {
      method: "POST",
      cookie: ownerCookie,
      body: payload
    });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.duplicate, true);
    assert.equal(repeated.data.event.id, first.data.event.id);

    const analytics = await request("/api/analytics?tz=Europe%2FAmsterdam", { cookie: ownerCookie });
    assert.equal(analytics.status, 200);
    assert.equal(analytics.data.xp, 8);
    assert.equal(analytics.data.actions7d, 1);
  });

  await t.test("owner invitations create one isolated member account", async () => {
    const invite = await request("/api/invites", {
      method: "POST",
      cookie: ownerCookie
    });
    assert.equal(invite.status, 201);
    assert.ok(invite.data.code);

    memberEmail = "member@example.test";
    const registered = await request("/api/register", {
      method: "POST",
      body: {
        inviteCode: invite.data.code,
        email: memberEmail,
        displayName: "Prime Member",
        password: "PrimeMemberPassword123!"
      }
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.data.user.role, "member");
    memberCookie = extractSessionCookie(registered);

    const reusedInvite = await request("/api/register", {
      method: "POST",
      body: {
        inviteCode: invite.data.code,
        email: "second-member@example.test",
        displayName: "Second Member",
        password: "SecondMemberPassword123!"
      }
    });
    assert.equal(reusedInvite.status, 403);

    const memberMe = await request("/api/me", { cookie: memberCookie });
    assert.equal(memberMe.status, 200);
    assert.equal(memberMe.data.user.email, memberEmail);
  });

  await t.test("member permissions and personal data are isolated", async () => {
    const deniedMembers = await request("/api/members", { cookie: memberCookie });
    assert.equal(deniedMembers.status, 403);

    const deniedInvites = await request("/api/invites", {
      method: "POST",
      cookie: memberCookie
    });
    assert.equal(deniedInvites.status, 403);

    const hiddenOwnerWorkspace = await request("/api/workspace", { cookie: memberCookie });
    assert.equal(hiddenOwnerWorkspace.status, 200);
    assert.deepEqual(hiddenOwnerWorkspace.data.goals, []);

    const cannotCompleteOwnerStep = await request("/api/steps/" + ownerStepId + "/toggle", {
      method: "POST",
      cookie: memberCookie,
      body: { completed: true }
    });
    assert.equal(cannotCompleteOwnerStep.status, 404);

    const cannotAddOwnerStep = await request("/api/goals/" + ownerGoalId + "/steps", {
      method: "POST",
      cookie: memberCookie,
      body: { title: "Should not be added" }
    });
    assert.equal(cannotAddOwnerStep.status, 404);

    const ownGoal = await request("/api/goals", {
      method: "POST",
      cookie: memberCookie,
      body: { title: "Member own goal", direction: "mind" }
    });
    assert.equal(ownGoal.status, 201);

    const ownerWorkspace = await request("/api/workspace", { cookie: ownerCookie });
    assert.equal(ownerWorkspace.status, 200);
    assert.equal(ownerWorkspace.data.goals.length, 1);
    assert.equal(ownerWorkspace.data.goals[0].title, "Test goal");
  });

  await t.test("owner can disable a member and invalidate their session", async () => {
    const members = await request("/api/members", { cookie: ownerCookie });
    assert.equal(members.status, 200);
    const member = members.data.items.find((item) => item.email === memberEmail);
    assert.ok(member, "member account should be visible to the owner");
    memberId = String(member.id);

    const disabled = await request("/api/members/" + memberId, {
      method: "DELETE",
      cookie: ownerCookie,
      body: { confirmEmail: memberEmail }
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.data.ok, true);

    const revokedSession = await request("/api/me", { cookie: memberCookie });
    assert.equal(revokedSession.status, 401);
  });

  await t.test("logout invalidates the owner session", async () => {
    const logout = await request("/api/logout", {
      method: "POST",
      cookie: ownerCookie
    });
    assert.equal(logout.status, 200);

    const me = await request("/api/me", { cookie: ownerCookie });
    assert.equal(me.status, 401);
  });
});
