"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const base = (process.env.SMOKE_BASE_URL || "https://myprime.up.railway.app").replace(/\/$/, "");

async function get(path) {
  const response = await fetch(base + path, {
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  return response;
}

test("production health endpoint responds successfully", async () => {
  const response = await get("/health");
  assert.equal(response.status, 200, "Production health check must return HTTP 200");
});

test("production serves the application shell with auth and app entry points", async () => {
  const response = await get("/");
  assert.equal(response.status, 200, "Application shell must return HTTP 200");
  const html = await response.text();
  assert.match(html, /id=["']authForm["']/, "Authentication form must be present");
  assert.match(html, /id=["']app["']/, "Application root must be present");
  assert.match(html, /prime-visual-foundation\.css/, "Shared visual foundation must be linked");
});

test("production serves the shared visual foundation as CSS", async () => {
  const response = await get("/prime-visual-foundation.css");
  assert.equal(response.status, 200, "Visual foundation asset must return HTTP 200");
  assert.match(response.headers.get("content-type") || "", /text\/css/i);
  const css = await response.text();
  assert.match(css, /--prime-blue/);
  assert.match(css, /@media\s*\(max-width:/);
});

test("production serves the room illustration as SVG", async () => {
  const response = await get("/storybook-room.svg");
  assert.equal(response.status, 200, "Room illustration must return HTTP 200");
  assert.match(response.headers.get("content-type") || "", /image\/svg\+xml/i);
  const svg = await response.text();
  assert.match(svg, /^<svg\b/);
  assert.match(svg, /<\/svg>\s*$/);
});
