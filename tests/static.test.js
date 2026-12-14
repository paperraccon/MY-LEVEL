"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("server and service worker JavaScript parse", () => {
  for (const file of ["server.js", "sw.js"]) {
    assert.doesNotThrow(() => execFileSync(process.execPath, ["--check", path.join(root, file)]));
  }
});

test("the complete inline browser application parses", () => {
  const html = read("index.html");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter((source) => source.trim().length > 0);

  assert.ok(scripts.length > 0, "index.html must contain the application script");
  scripts.forEach((source, index) => {
    assert.doesNotThrow(() => new vm.Script(source, { filename: "index.html script " + index }));
  });
});

test("main app and authentication entry points remain available", () => {
  const html = read("index.html");
  assert.match(html, /id=["']authForm["']/);
  assert.match(html, /id=["']app["']/);
  assert.match(html, /id=["']authSubmit["']/);
  assert.match(html, /serviceWorker\.register\(['"]\/sw\.js/);
  assert.doesNotMatch(html, /id=["']recovery["']/);
});

test("saved sessions are restored after reload using the same-origin cookie", () => {
  const html = read("index.html");
  assert.match(html, /credentials:\s*['"]same-origin['"]/);
  assert.match(html, /api\(['"]\/api\/me['"]\)/);
  assert.match(html, /await enter\(r\.user,false\)/);
});

test("the service worker never intercepts API requests", () => {
  const worker = read("sw.js");
  assert.match(worker, /url\.pathname\.startsWith\(['"]\/api\/['"]\)/);
  assert.match(worker, /request\.mode===['"]navigate['"]/);
  assert.match(worker, /new Response\(FALLBACK/);
});

test("key API routes and access controls remain present", () => {
  const server = read("server.js");
  for (const route of [
    "/health",
    "/api/setup-status",
    "/api/setup",
    "/api/register",
    "/api/login",
    "/api/logout",
    "/api/me",
    "/api/workspace",
    "/api/goals",
    "/api/activity",
    "/api/analytics",
    "/api/invites",
    "/api/members"
  ]) {
    assert.ok(server.includes('"' + route + '"'), "Missing route: " + route);
  }

  assert.match(server, /bcrypt\.hash/);
  assert.match(server, /bcrypt\.compare/);
  assert.match(server, /HttpOnly; Secure; SameSite=Lax/);
  assert.match(server, /token_hash/);
  assert.match(server, /u\.role!==["']owner["']/);
  assert.match(server, /WHERE user_id=\$1/);
});

test("offline page stays separate from the normal app", () => {
  const html = read("index.html");
  const worker = read("sw.js");
  assert.doesNotMatch(html, /recovery-screen|recovery-mode|id=["']recovery["']/);
  assert.match(worker, /const FALLBACK=/);
  assert.match(worker, /request\.mode===['"]navigate['"]/);
  assert.match(worker, /new Response\(FALLBACK/);
});

test("automatic test database uses an explicit isolated SSL switch", () => {
  const server = read("server.js");
  assert.match(server, /DATABASE_SSL === "false" \? false/);
  assert.match(server, /process\.env\.DATABASE_URL/);
});

test("database initialization never drops existing user data", () => {
  const server = read("server.js");
  assert.doesNotMatch(server, /DROP TABLE\s+IF EXISTS/i);
});

test("storybook illustration is present, referenced, and served as SVG", () => {
  const svg = read("public/storybook-room.svg");
  const html = read("index.html");
  const server = read("server.js");

  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), "SVG must declare its XML namespace");
  assert.ok(svg.trimEnd().endsWith("</svg>"), "SVG must have a closing root element");
  assert.ok(html.includes('src="/storybook-room.svg"'), "Dashboard must reference the room illustration");
  assert.ok(server.includes('route==="/storybook-room.svg"'), "Server must expose the illustration route");
  assert.ok(server.includes('route==="/prime-visual-foundation.css"'), "Server must expose the shared stylesheet route");
  assert.ok(server.includes("runStartupSmokeChecks"), "Server must run smoke checks after startup");
  assert.ok(server.includes("STARTUP_SMOKE "), "Startup smoke result must be logged");
});

test("prototype-aligned navigation keeps every real app section reachable", () => {
  const html = read("index.html");
  const expected = ["home", "profile", "goals", "progress", "achievements", "history", "manager"];

  for (const view of expected) {
    assert.match(html, new RegExp('data-view="' + view + '"'), "Missing navigation item: " + view);
    assert.match(html, new RegExp('id="view-' + view + '"'), "Missing app section: " + view);
  }

  assert.ok(!html.includes('help:"/help"'));
  assert.match(html, /sidebar-brand/);
  assert.match(html, /data-go="profile"/);
  assert.match(html, /data-go="achievements"/);
  assert.ok(html.includes("prime-visual-foundation.css?v=2"));
  assert.match(html, /lessonQuestions/);
  assert.match(html, /lessonModal/);
  assert.doesNotMatch(html, /view-help/);
  assert.doesNotMatch(html, /musicToggle/);
  assert.doesNotMatch(html, /data-member-vip/);
});
