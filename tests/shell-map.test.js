"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("shell migration map covers every current application view", () => {
  const html = read("index.html");
  const map = read("docs/SHELL-MIGRATION-MAP.md");
  const views = [...html.matchAll(/id=["'](view-[^"']+)["']/g)].map((match) => match[1]);
  for (const view of views) {
    assert.ok(map.includes("`" + view.slice(5) + "`"), "Migration map must account for " + view);
  }
});

test("shell migration keeps auth, data, and offline boundaries explicit", () => {
  const map = read("docs/SHELL-MIGRATION-MAP.md");
  for (const required of [
    "Не менять API",
    "cookies",
    "схему БД",
    "локальными заглушками",
    "service worker",
    "Участники / рейтинг",
    "Управляющий и приглашения"
  ]) {
    assert.ok(map.includes(required), "Migration map must preserve boundary: " + required);
  }
});
