"use strict";

async function runBrowserSmokeChecks() {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ headless: true });
  const failures = [];
  const responses = new Map();
  let screenshot;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    page.on("pageerror", error => failures.push("JavaScript: " + error.message));
    page.on("console", message => {
      const text = message.text();
      // Unauthenticated session probes may legitimately return 401 before login.
      if (message.type() === "error" && !/\\b401\\b|Unauthorized/i.test(text)) {
        failures.push("Console: " + text);
      }
    });
    page.on("response", response => {
      const url = new URL(response.url());
      if (url.origin === "http://127.0.0.1:" + (process.env.PORT || 8080)) {
        responses.set(url.pathname, response.status());
      }
    });
    page.on("requestfailed", request => {
      const url = new URL(request.url());
      if (url.origin === "http://127.0.0.1:" + (process.env.PORT || 8080) &&
          ["/prime-visual-foundation.css", "/storybook-room.svg"].includes(url.pathname)) {
        failures.push("Resource failed: " + url.pathname + " (" + (request.failure()?.errorText || "unknown") + ")");
      }
    });

    const response = await page.goto("http://127.0.0.1:" + (process.env.PORT || 8080) + "/", {
      waitUntil: "domcontentloaded",
      timeout: 20000
    });
    if (!response || response.status() !== 200) throw new Error("Browser navigation did not return HTTP 200");

    await page.locator("#authForm").waitFor({ state: "visible", timeout: 10000 });
    await page.evaluate(() => document.fonts.ready);

    const state = await page.evaluate(() => {
      const image = document.querySelector(".storybook-room-art");
      const form = document.querySelector("#authForm");
      const app = document.querySelector("#app");
      const stylesheet = [...document.styleSheets].some(sheet => sheet.href && sheet.href.includes("/prime-visual-foundation.css"));
      return {
        title: document.title,
        authVisible: !!form && form.getClientRects().length > 0,
        appPresent: !!app,
        stylesheet,
        imagePresent: !!image,
        imageLoaded: !!image && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
        imageDisplay: image ? getComputedStyle(image).display : null,
        viewport: { width: innerWidth, height: innerHeight },
        document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }
      };
    });

    if (!state.authVisible) throw new Error("Authentication form is not visible in the browser");
    if (!state.appPresent) throw new Error("Main application root is missing");
    if (!state.stylesheet) throw new Error("Visual foundation stylesheet is not active");
    if (!state.imagePresent || !state.imageLoaded || state.imageDisplay === "none") throw new Error("Room illustration is not rendered or failed to load");
    if (state.document.width < 320 || state.document.height < 300) throw new Error("Rendered page dimensions are invalid");

    screenshot = await page.screenshot({ type: "png", fullPage: false });
    if (!screenshot || screenshot.length < 1000) throw new Error("Browser screenshot is empty");
    if (failures.length) throw new Error(failures.join(" | "));

    for (const [path, label] of [
      ["/", "page renders"],
      ["/prime-visual-foundation.css", "stylesheet loads"],
      ["/storybook-room.svg", "room illustration loads"],
      ["screenshot", "browser screenshot captured"]
    ]) {
      if (path !== "screenshot" && responses.get(path) !== 200) throw new Error(label + " returned HTTP " + responses.get(path));
      console.log("BROWSER_SMOKE PASS " + label);
    }
    console.log("BROWSER_SMOKE DETAILS " + JSON.stringify(state));
    console.log("BROWSER_SMOKE ALL_CHECKS_PASSED");
  } catch (error) {
    console.error("BROWSER_SMOKE FAIL " + error.message);
    throw error;
  } finally {
    await browser.close();
  }
}

module.exports = { runBrowserSmokeChecks };
