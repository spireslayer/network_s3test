#!/usr/bin/env node
/**
 * Real-network E2E verification of network_s3test (pure static server simulating GitHub Pages)
 * fetching 100% of game data LIVE from https://huggingface.co/buckets/nanohit1/branchstate/resolve/
 * Tests:
 *   1. Hub landing page (desktop + iPhone viewport, 3 covers loaded cleanly)
 *   2. Tiny Bunny: auto-launch (no Play gate!), live HF snapshot boot, diagnostics HUD, 0 errors
 *   3. Slay the Princess: instant menu paint, live HF snapshot boot, Start -> live HF assets, diagnostics HUD
 *   4. VA-11 Hall-A: live HF .gz + Range + M4A streaming audio (Chrome JSPI + WebKit Asyncify!), RU->EN switch, bar
 */
import { chromium, webkit } from "/private/tmp/va11-playwright-webkit/index.mjs";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

const OUT = "/tmp/network_s3test_verify";
await mkdir(OUT, { recursive: true });

const PORT = 18861;
// Pure dumb static HTTP server (identical to GitHub Pages: NO custom routes, NO .br/.gz negotiation!)
const srv = spawn("/opt/homebrew/bin/python3.12", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1", "--directory", "/Volumes/Untitled/network_s3test"]);
await new Promise(r => setTimeout(r, 700));

const BASE = `http://127.0.0.1:${PORT}/`;

function audioMonitor() {
  window.__aud = { maxAmp: 0, scriptNodes: 0 };
  const origConnect = AudioNode.prototype.connect;
  const seen = new WeakSet();
  AudioNode.prototype.connect = function (target, ...rest) {
    const res = origConnect.call(this, target, ...rest);
    if (target === this.context.destination && !seen.has(this)) {
      seen.add(this);
      try {
        const an = this.context.createAnalyser();
        origConnect.call(this, an);
        const buf = new Float32Array(an.fftSize);
        setInterval(() => {
          an.getFloatTimeDomainData(buf);
          for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i]);
            if (v > window.__aud.maxAmp) window.__aud.maxAmp = v;
          }
        }, 120);
      } catch {}
    }
    return res;
  };
}

const results = {};

try {
  const browser = await chromium.launch({
    executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: ["--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required"],
  });

  // 1. Launcher Hub (Desktop + iPhone Portrait)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", e => errs.push(String(e)));
    page.on("console", m => { if (m.type() === "error") errs.push(m.text()); });
    await page.goto(BASE, { waitUntil: "networkidle" });
    const imgs = await page.evaluate(() => [...document.querySelectorAll("img")].map(i => ({ alt: i.alt, ok: i.complete && i.naturalWidth > 0, w: i.naturalWidth, h: i.naturalHeight })));
    await page.screenshot({ path: `${OUT}/01-hub-desktop.png` });
    await ctx.close();

    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 3 });
    const mpage = await mctx.newPage();
    await mpage.goto(BASE, { waitUntil: "networkidle" });
    await mpage.screenshot({ path: `${OUT}/01-hub-iphone.png` });
    await mctx.close();
    results.hub = { imgs, errs };
  }

  // 2. Tiny Bunny (Live HF, NO Play gate, auto-launch + diagnostics!)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const errs = [];
    let hfReqs = 0, cdnReqs = 0;
    page.on("pageerror", e => errs.push("PAGE: " + String(e)));
    page.on("console", m => { if (m.type() === "error") errs.push("CONSOLE: " + m.text()); });
    page.on("response", r => {
      if (r.url().includes("huggingface.co/buckets/nanohit1/branchstate/")) hfReqs++;
      if (r.url().includes(".cdn.hf.co/")) cdnReqs++;
    });
    const t0 = Date.now();
    await page.goto(`${BASE}tinybunny/`, { timeout: 45000 });
    await page.waitForFunction(() => {
      const log = window.tinyReadLog?.();
      return log && (log.marks.ready || log.marks.snap_fs_restored || log.errors.length > 0);
    }, null, { timeout: 90000 });
    await page.waitForTimeout(3000);
    const hasPlayGate = await page.evaluate(() => Boolean(document.querySelector("#play")));
    await page.screenshot({ path: `${OUT}/02-tinybunny-live.png` });
    await page.locator("#diag-btn").click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/02-tinybunny-diag.png` });
    const log = await page.evaluate(() => window.tinyReadLog());
    results.tinybunny = { wallMs: Date.now() - t0, hasPlayGate, hfReqs, cdnReqs, mode: log.mode, marks: log.marks, memory: log.memory, logErrors: log.errors, errs };
    await ctx.close();
  }

  // 3. Slay the Princess (Live HF, instant menu + snapshot + Start -> scene!)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const errs = [];
    let hfReqs = 0, cdnReqs = 0;
    page.on("pageerror", e => errs.push("PAGE: " + String(e)));
    page.on("console", m => { if (m.type() === "error") errs.push("CONSOLE: " + m.text()); });
    page.on("response", r => {
      if (r.url().includes("huggingface.co/buckets/nanohit1/branchstate/")) hfReqs++;
      if (r.url().includes(".cdn.hf.co/")) cdnReqs++;
    });
    const t0 = Date.now();
    await page.goto(`${BASE}slaytheprincess/`, { timeout: 45000 });
    await page.waitForFunction(() => {
      const s = window.stpReadLog?.();
      return s && (s.phases.ready || s.counts.fatal > 0);
    }, null, { timeout: 90000 });
    const readyMs = Date.now() - t0;
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `${OUT}/03-stp-menu-live.png` });
    // Click New Game
    await page.locator('button[data-action="start"]').click();
    await page.waitForFunction(() => {
      const s = window.stpReadLog?.();
      return s && (s.phases.present || s.counts.fatal > 0);
    }, null, { timeout: 45000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/03-stp-game-live.png` });
    const snap = await page.evaluate(() => window.stpReadLog());
    const ed = await page.evaluate(() => window.stpEngineDiag());
    results.slaytheprincess = { readyMs, hfReqs, cdnReqs, mode: ed?.mode, phases: snap.phases, memory: { wasmMB: +(snap.memory.wasmPeak/1048576).toFixed(1), gpuMB: +(snap.memory.gpuTrackedPeak/1048576).toFixed(1) }, fatal: snap.counts.fatal || 0, assetErrs: snap.counts["asset-error"] || 0, errs };
    await ctx.close();
  }

  // 4. VA-11 Hall-A (Live HF Chrome JSPI + RU->EN switch + bar + audio!)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.addInitScript(audioMonitor);
    const errs = [];
    let hfReqs = 0, cdnReqs = 0;
    page.on("pageerror", e => errs.push("PAGE: " + String(e)));
    page.on("console", m => { if (m.type() === "error") errs.push("CONSOLE: " + m.text()); });
    page.on("response", r => {
      if (r.url().includes("huggingface.co/buckets/nanohit1/branchstate/")) hfReqs++;
      if (r.url().includes(".cdn.hf.co/")) cdnReqs++;
    });
    const t0 = Date.now();
    await page.goto(`${BASE}va11halla/?lang=ru&perf&debug`, { timeout: 45000 });
    await page.waitForFunction(() => window.probe?.marks?.frame || window.probe?.failure, null, { timeout: 45000 });
    const frameMs = Date.now() - t0;
    for (let i = 0; i < 45; i++) {
      if (await page.evaluate(() => window.probe?.marks?.title_screen || window.probe?.failure)) break;
      const b = await page.locator("canvas").boundingBox();
      await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.53);
      await page.mouse.down(); await page.waitForTimeout(55); await page.mouse.up();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(220);
    }
    await page.waitForFunction(() => window.probe?.marks?.title_screen, null, { timeout: 30000 });
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/04-va11-title-ru-live.png` });
    await page.locator("#hud-lang").click();
    await page.waitForFunction(() => window.probe?.langSwitches?.length >= 1, null, { timeout: 20000 });
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/04-va11-title-en-live.png` });
    // Jump into bar to verify live HF bar atlases & streaming M4A music!
    await page.evaluate(() => { window.labRuntime.requestedProbeRoom = 10; });
    await page.waitForFunction(() => window.probe?.marks?.bar, null, { timeout: 20000 });
    await page.waitForTimeout(1800);
    await page.screenshot({ path: `${OUT}/04-va11-bar-live.png` });
    const telem = await page.evaluate(() => window.getSotaTelemetry());
    const aud = await page.evaluate(() => window.__aud);
    results.va11halla_chrome = { frameMs, hfReqs, cdnReqs, telem, audioMaxAmp: +aud.maxAmp.toFixed(4), errs };
    await ctx.close();
  }

  await browser.close();

  // 5. VA-11 Hall-A on WebKit Safari Asyncify live against HF!
  {
    const wb = await webkit.launch({ headless: true });
    const wctx = await wb.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const wpage = await wctx.newPage();
    const errs = [];
    wpage.on("pageerror", e => errs.push("PAGE: " + String(e)));
    wpage.on("console", m => { if (m.type() === "error") errs.push("CONSOLE: " + m.text()); });
    const t0 = Date.now();
    await wpage.goto(`${BASE}va11halla/?lang=ru&perf&debug`, { timeout: 45000 });
    await wpage.waitForFunction(() => window.probe?.marks?.frame || window.probe?.failure, null, { timeout: 45000 });
    const frameMs = Date.now() - t0;
    await wpage.evaluate(() => { window.labRuntime.requestedProbeRoom = 10; });
    await wpage.waitForFunction(() => window.probe?.marks?.bar, null, { timeout: 25000 });
    await wpage.waitForTimeout(1200);
    await wpage.screenshot({ path: `${OUT}/05-va11-webkit-bar-live.png` });
    const telem = await wpage.evaluate(() => window.getSotaTelemetry());
    results.va11halla_webkit = { frameMs, runtime: await wpage.evaluate(() => window.probe.runtime), telem, errs };
    await wb.close();
  }

  console.log(JSON.stringify(results, null, 2));
} finally {
  srv.kill();
}
