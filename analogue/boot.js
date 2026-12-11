import {
  getHfBase,
  hfFetch,
  hfFetchRange,
  hfFetchGzResponse,
  hfFetchGzJson,
  hfCompileWasmGz,
} from "../lib/hf-transport.js?v=wd1";

// Analogue: A Hate Story — Ren'Py 6.13 -> 8.6.2 web port (Branchstate).
const BUILD = "analogue-sota-r3";
const V = "r3";
const CACHE_NAME = "analogue-" + BUILD;
const STAGE_AW = 16, STAGE_AH = 10;           // 1024x640
const GAME_W = 1024, GAME_H = 640;

const params = new URLSearchParams(location.search);
const USE_HF_BOOT = params.get("boot") === "hf";
const HF_BASE = params.get("hf")
  ? new URL(params.get("hf").replace(/\/?$/, "/") + "analogue/", location.href).href
  : getHfBase("analogue/");
const scope = new URL("./", location.href);
const rootScope = new URL("../", location.href);

caches.keys?.().then(keys => {
  for (const k of keys) if (k.startsWith("analogue-") && k !== CACHE_NAME) caches.delete(k).catch(() => {});
}).catch(() => {});

const $ = s => document.querySelector(s);
const stageEl = $("#stage");
const rotateOverlay = $("#rotate-overlay");
const rotateStatus = $("#rotate-status");
const bootOverlay = $("#boot-overlay");
const bootMessage = $("#boot-message");
const bootRetry = $("#boot-retry");
const fsBtn = $("#fs-btn");
const iosHint = $("#ios-hint");
const diagBtn = $("#diag-btn");
const diagPanel = $("#diag-panel");
const diagStats = $("#diag-stats");
const diagCopy = $("#diag-copy");
const diagClose = $("#diag-close");
const diagJson = $("#diag-json");

const isMobileUA = /Mobile|Android|iPad|iPhone/i.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Mac") && navigator.maxTouchPoints > 1);
const isTouchDevice = matchMedia("(pointer: coarse)").matches || ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
const isPhoneLike = isMobileUA && isTouchDevice;
const isIPhone = /iPhone|iPod/i.test(navigator.userAgent);
const isStandalone = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches ||
  window.navigator.standalone === true;
if (isIPhone && !isStandalone && iosHint) iosHint.hidden = false;

// First-run language for Russian-speaking players (the game itself only remembers an explicit choice).
window.bsPreferredLanguage = (navigator.languages || [navigator.language || ""]).some(l => /^(ru|uk|be|kk)\b/i.test(l)) ? "russian" : "";

function setStatusText(msg) {
  if (bootMessage) bootMessage.textContent = msg;
  if (rotateStatus) rotateStatus.textContent = msg;
}

// ---------------- Strict 16:10 stage + forced mobile landscape ----------------
let lastW = 1024, lastH = 640, sentW = 0, sentH = 0, resizeTimer = 0, landscapeWaiters = [];
function isPortraitLocked() {
  if (!isPhoneLike) return false;
  const vw = window.visualViewport?.width || innerWidth || 0;
  const vh = window.visualViewport?.height || innerHeight || 0;
  return vh > vw;
}
function measureStage() {
  if (isPortraitLocked()) return [lastW, lastH];
  const r = stageEl?.getBoundingClientRect();
  let w = r ? Math.round(r.width) : 0, h = r ? Math.round(r.height) : 0;
  if (w < 16 || h < 10) {
    const vw = window.visualViewport?.width || innerWidth || 1024;
    const vh = window.visualViewport?.height || innerHeight || 640;
    w = Math.round(Math.min(vw, vh * STAGE_AW / STAGE_AH));
    h = Math.round(w * STAGE_AH / STAGE_AW);
  }
  const exactH = Math.max(10, Math.round(w * STAGE_AH / STAGE_AW));
  if (Math.abs(h - exactH) <= 2) h = exactH;
  lastW = w; lastH = h;
  return [w, h];
}
window.__bsStageW = () => measureStage()[0];
window.__bsStageH = () => measureStage()[1];
window.__bsBlockResize = () => isPortraitLocked();
function dispatchStageResize(force = false) {
  if (isPortraitLocked()) return;
  const [w, h] = measureStage();
  if (!force && sentW && Math.abs(w - sentW) < 4 && Math.abs(h - sentH) < 4) return;
  sentW = w; sentH = h;
  window.dispatchEvent(new Event("resize"));
}
function scheduleStageResize(force = false, ms = 160) {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => dispatchStageResize(force), ms);
}
function syncOrientation() {
  const blocked = isPortraitLocked();
  if (rotateOverlay) rotateOverlay.hidden = !blocked;
  if (!blocked) {
    measureStage();
    landscapeWaiters.splice(0).forEach(fn => fn());
    scheduleStageResize(false, 160);
  }
}
function waitForLandscape() {
  syncOrientation();
  return isPortraitLocked() ? new Promise(r => landscapeWaiters.push(r)) : Promise.resolve();
}

// ---------------- Fullscreen ----------------
const canFullscreen = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const inFullscreen = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);
function tryLockLandscape() {
  try { screen.orientation?.lock?.("landscape")?.catch?.(() => {}); } catch {}
}
function requestFS() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  try { req?.call(el, { navigationUI: "hide" })?.catch?.(() => {}); } catch {}
  tryLockLandscape();
}
function syncFSButton() { if (fsBtn) fsBtn.hidden = !canFullscreen() || inFullscreen(); }
fsBtn?.addEventListener("click", () => { requestFS(); syncFSButton(); });
for (const ev of ["fullscreenchange", "webkitfullscreenchange"]) {
  document.addEventListener(ev, () => { syncFSButton(); scheduleStageResize(true, 120); });
}
syncFSButton();
if (isPhoneLike) addEventListener("pointerdown", tryLockLandscape, { passive: true, once: true });
window.visualViewport?.addEventListener("resize", syncOrientation);
addEventListener("orientationchange", () => setTimeout(syncOrientation, 150));
addEventListener("resize", () => {
  const blocked = isPortraitLocked();
  if (rotateOverlay) rotateOverlay.hidden = !blocked;
  if (!blocked) { measureStage(); landscapeWaiters.splice(0).forEach(fn => fn()); }
});
syncOrientation();

function unlockAudio() {
  try {
    for (const c of [window.renpyAudio?.context, window.SDL?.audioContext, window.Module?.SDL2?.audioContext]) {
      if (c && (c.state === "suspended" || c.state === "interrupted")) c.resume().catch(() => {});
    }
  } catch {}
}
addEventListener("pointerdown", unlockAudio, { passive: true });
addEventListener("keydown", unlockAudio, { passive: true });

// ---------------- Native keyboard bridge (touch): <input> edits -> game TEXTINPUT/BACKSPACE/RETURN ----------------
{
  const form = $("#bs-kbd"), input = $("#bs-kbd-input");
  let last = "", queue = [], active = false;
  const canvas = $("#canvas");
  const focusInput = () => { if (active) { try { input.focus({ preventScroll: true }); } catch {} } };
  input?.addEventListener("input", () => {
    const v = input.value;
    let p = 0;
    while (p < last.length && p < v.length && last[p] === v[p]) p++;
    for (let i = p; i < last.length; i++) queue.push("\b");
    if (v.length > p) queue.push(v.slice(p));
    last = v;
  });
  form?.addEventListener("submit", e => {
    e.preventDefault();
    queue.push("\n");
    input.value = ""; last = "";
  });
  // A tap on the game while a text field is active opens the OS keyboard (must happen inside the gesture).
  // iOS opens the keyboard only for a focus() made synchronously inside the gesture, and SDL focuses
  // the canvas on its synthesized mouse events: keep the canvas from stealing focus while typing.
  if (canvas) {
    const nativeFocus = canvas.focus.bind(canvas);
    canvas.focus = opts => { if (!active) nativeFocus(opts); };
    canvas.addEventListener("touchend", focusInput, { passive: true });
    canvas.addEventListener("click", focusInput);
  }
  window.bsTextInput = on => {
    active = Boolean(on);
    if (!form) return;
    form.hidden = !active;
    if (active) { input.value = ""; last = ""; queue = []; }
    else input.blur();
  };
  window.bsTakeText = () => queue.length ? JSON.stringify(queue.splice(0)) : "";
}

// ---------------- Saves: IDBFS persistence ----------------
let syncBusy = false, syncQueued = false, lastSaveSync = "none", syncCount = 0;
function syncSavesToIDB() {
  if (typeof FS === "undefined" || typeof FS.syncfs !== "function") return;
  if (syncBusy) { syncQueued = true; return; }
  syncBusy = true;
  try {
    FS.syncfs(false, err => {
      syncBusy = false;
      if (err) { lastSaveSync = "err:" + err; diagnostics.errors.push("IDBFS_SYNC: " + err); }
      else { syncCount++; lastSaveSync = `ok #${syncCount} (${Math.round((performance.now() - diagnostics.boot) / 1000)}s)`; }
      if (syncQueued) { syncQueued = false; setTimeout(syncSavesToIDB, 400); }
    });
  } catch (e) { syncBusy = false; lastSaveSync = "err:" + e; }
}
window.bsSyncSaves = syncSavesToIDB;
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") syncSavesToIDB(); });
addEventListener("pagehide", syncSavesToIDB);

// ---------------- Diagnostics HUD (measured, not estimated) ----------------
const diagnostics = {
  session: "analogue-" + Date.now().toString(36),
  build: BUILD,
  get bootOrigin() { return primaryOrigin; },
  origins: {},
  boot: performance.now(),
  currentLabel: "boot",
  artPack: "pending",
  labels: [], downloads: [], errors: [], marks: [],
  wasmPeak: 0, gpuPeak: 0, audioPcmPeak: 0, memfsPeak: 0, jsPeak: 0,
  netReqs: 0, netBytes: 0, notice: "",
  samples: [],
};
window.bsDiagnostics = diagnostics;
const mark = name => diagnostics.marks.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);

function measureMemfs(dir = "/game") {
  if (typeof FS === "undefined") return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let names;
    try { names = FS.readdir(cur); } catch { continue; }
    for (const n of names) {
      if (n === "." || n === "..") continue;
      const p = cur + "/" + n;
      try { const st = FS.stat(p); if (FS.isDir(st.mode)) stack.push(p); else total += st.size || 0; } catch {}
    }
  }
  return total;
}
let memfsCached = 0, memfsAt = 0;
function sampleMem(withMemfs = false) {
  const wasm = window.HEAPU8?.byteLength || 0;
  const gpu = window.playTextureMemory?.() || 0;
  const audio = window.milkoutAudioMem?.() || { pcmBytes: 0, streamCount: 0 };
  const js = performance.memory?.usedJSHeapSize || 0;
  const now = performance.now();
  if (withMemfs || now - memfsAt > 4000) { memfsCached = measureMemfs("/game"); memfsAt = now; }
  diagnostics.wasmPeak = Math.max(diagnostics.wasmPeak, wasm);
  diagnostics.gpuPeak = Math.max(diagnostics.gpuPeak, gpu);
  diagnostics.audioPcmPeak = Math.max(diagnostics.audioPcmPeak, audio.pcmBytes);
  diagnostics.memfsPeak = Math.max(diagnostics.memfsPeak, memfsCached);
  diagnostics.jsPeak = Math.max(diagnostics.jsPeak, js);
  return { wasm, gpu, audioPcm: audio.pcmBytes, audioStreams: audio.streamCount, memfs: memfsCached, js };
}
const MB = b => +(b / 1048576).toFixed(1);
function snapshot() {
  const m = sampleMem(true);
  const marks = {};
  for (const [k, ms] of diagnostics.marks) marks[k] ??= ms;
  return {
    session: diagnostics.session, build: BUILD, bootOrigin: diagnostics.bootOrigin, origins: diagnostics.origins,
    browser: navigator.userAgent.slice(0, 180), viewport: [innerWidth, innerHeight, devicePixelRatio],
    scene: diagnostics.currentLabel, artPack: diagnostics.artPack, saves: lastSaveSync, marks,
    memory: {
      wasmMB: MB(m.wasm), wasmPeakMB: MB(diagnostics.wasmPeak), gpuTrackedMB: MB(m.gpu), gpuPeakMB: MB(diagnostics.gpuPeak),
      audioPcmMB: +(m.audioPcm / 1048576).toFixed(2), audioPcmPeakMB: +(diagnostics.audioPcmPeak / 1048576).toFixed(2),
      audioStreams: m.audioStreams, memfsMB: MB(m.memfs), memfsPeakMB: MB(diagnostics.memfsPeak), jsUsedMB: MB(m.js),
    },
    network: { requests: diagnostics.netReqs, bytesMB: +(diagnostics.netBytes / 1048576).toFixed(2) },
    labels: diagnostics.labels.slice(-40), recentDownloads: diagnostics.downloads.slice(-40), errors: diagnostics.errors.slice(-24),
    samples: diagnostics.samples.slice(-120),
  };
}
window.bsReadLog = snapshot;
function renderDiag() {
  const s = snapshot();
  diagStats.textContent = [
    `Build:  ${s.build} (${s.bootOrigin})`,
    `Scene:  ${s.scene} · art: ${s.artPack}`,
    `Marks:  wasm ${s.marks.wasm_instantiated ?? "–"}ms · ready ${s.marks.ready ?? "–"}ms`,
    `WASM:   ${s.memory.wasmMB} MiB (peak ${s.memory.wasmPeakMB}) · MEMFS ${s.memory.memfsMB} MiB`,
    `GPU:    ${s.memory.gpuTrackedMB} MiB (peak ${s.memory.gpuPeakMB})`,
    `Audio:  PCM ${s.memory.audioPcmMB} MiB (peak ${s.memory.audioPcmPeakMB}) · streams ${s.memory.audioStreams}`,
    `Saves:  ${s.saves} · JS ${s.memory.jsUsedMB} MiB`,
    `Net:    ${s.network.requests} req · ${s.network.bytesMB} MiB · errors ${s.errors.length}`,
    diagnostics.notice,
  ].filter(Boolean).join("\n");
}
function toggleDiag() { diagPanel.hidden = !diagPanel.hidden; if (!diagPanel.hidden) renderDiag(); }
diagBtn?.addEventListener("click", toggleDiag);
diagClose?.addEventListener("click", toggleDiag);
diagCopy?.addEventListener("click", async () => {
  const text = JSON.stringify(snapshot(), null, 2);
  diagJson.value = text; diagJson.hidden = false;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { diagJson.select(); try { ok = document.execCommand("copy"); } catch {} }
  diagnostics.notice = ok ? "Copied JSON" : "Select JSON below";
  renderDiag();
});
addEventListener("keydown", e => { if (e.code === "Backslash" || e.code === "F12") { e.preventDefault(); toggleDiag(); } }, true);
setInterval(() => {
  const m = sampleMem(false);
  diagnostics.samples.push([Math.round((performance.now() - diagnostics.boot) / 1000), MB(m.wasm), MB(m.gpu), MB(m.memfs), MB(m.js)]);
  if (diagnostics.samples.length > 600) diagnostics.samples.splice(0, 100);
  if (!diagPanel.hidden) renderDiag();
}, 1000);

function failBoot(error) {
  diagnostics.errors.push(String(error));
  setStatusText(String(error));
  if (bootRetry) bootRetry.hidden = false;
  if (bootOverlay) bootOverlay.hidden = false;
}
window.tinyStartError = failBoot;
bootRetry?.addEventListener("click", () => location.reload());

// ---------------- Delivery: two independent origins ----------------
// "hf"   = Hugging Face bucket (AWS CloudFront) — primary, holds every file.
// "edge" = this site (GitHub Pages / Fastly) — optional mirror of the boot files only.
// Fastly and Cloudflare are throttled in some networks (RU), so nothing on the critical path depends on
// the edge: each boot download runs on the primary origin under a watchdog (stall / too slow) and
// switches to the other origin; the switch is remembered for later visits.
const hfUrl = name => new URL(name, HF_BASE).href;
const EDGE_NAMES = {
  "renpy.wasm.gz": () => new URL("engine/renpy.wasm.gz?v=r3", rootScope).href,
  "renpy.data.gz": () => new URL("engine/renpy.data.gz?v=r3", rootScope).href,
  "start.zip.gz": () => new URL("boot/start.zip.gz?v=" + V, scope).href,
  "index.json.gz": () => new URL("boot/index.json.gz?v=" + V, scope).href,
  "media/art.bin": () => new URL("boot/art.bin?v=" + V, scope).href,
  "renpy.js.gz": () => new URL("boot/renpy.js.gz?v=" + V, scope).href,
  "renpy-pre.js.gz": () => new URL("boot/renpy-pre.js.gz?v=" + V, scope).href,
};
const ORIGIN_KEY = "bs-boot-origin";
const ORIGIN_TTL = 3 * 864e5;
function initialOrigin() {
  if (USE_HF_BOOT) return "hf";
  if (params.get("boot") === "edge") return "edge";
  try {
    const o = JSON.parse(localStorage.getItem(ORIGIN_KEY) || "null");
    if (o && (o.o === "hf" || o.o === "edge") && Date.now() - o.t < ORIGIN_TTL) return o.o;
  } catch {}
  return "hf";
}
let primaryOrigin = initialOrigin();
const urlFor = (origin, name) => origin === "edge" && EDGE_NAMES[name] ? EDGE_NAMES[name]() : hfUrl(name);
const watchdog = () => ({ stallMs: 8000, graceMs: 5000, minBps: 64 * 1024 });
// fn(url, watchdog|null) must fully settle (buffer) its download, so a failure is seen here.
async function viaOrigins(name, fn) {
  const first = primaryOrigin;
  const wd = watchdog();
  try {
    const r = await fn(urlFor(first, name), wd);
    diagnostics.origins[name] = first;
    return r;
  } catch (err) {
    if (!EDGE_NAMES[name]) throw err;
    const second = first === "hf" ? "edge" : "hf";
    diagnostics.origins[name] = second + " (" + first + ": " + (wd.tripped ? wd.reason : String(err.message || err).slice(0, 60)) + ")";
    if (primaryOrigin === first) {
      primaryOrigin = second;
      try { localStorage.setItem(ORIGIN_KEY, JSON.stringify({ o: second, t: Date.now() })); } catch {}
    }
    return fn(urlFor(second, name), null);
  }
}
const gzBytes = (name, priority = "high") => viaOrigins(name, async (url, wd) =>
  new Uint8Array(await (await hfFetchGzResponse(url, "application/octet-stream", { cacheName: CACHE_NAME, priority, watchdog: wd || undefined })).arrayBuffer()));

let catalogP = null;
function getCatalog() {
  catalogP ??= gzBytes("index.json.gz").then(b => JSON.parse(new TextDecoder().decode(b)));
  return catalogP;
}
function loadScript(url) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url; s.onload = resolve; s.onerror = () => reject(new Error("Could not load " + url));
    document.head.append(s);
  });
}
// MEMFS writes need the wasm heap (MEMFS.write compares against HEAP8.buffer), not just the FS object.
const fsReady = () => typeof FS !== "undefined" && Boolean(window.HEAP8);
const waitFS = async () => { while (!fsReady()) await new Promise(r => setTimeout(r, 30)); };

// Whole-shard materialization into MEMFS (one request, Cache Storage for repeat visits).
const packState = {};
const NO_BULK = params.has("nobulk");  // diagnostics: per-file Range only (reveals the exact working set)
async function unpackShard(shard, url, label) {
  if (NO_BULK) return;
  if (packState[shard]) return packState[shard];
  packState[shard] = (async () => {
    const t0 = performance.now();
    const idx = await getCatalog();
    const key = new URL("__bs_pack_" + V + "__/" + shard, scope).href;
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch {}
    let buf = null, fromCache = false;
    const hit = cache && await cache.match(key).catch(() => null);
    if (hit) { buf = new Uint8Array(await hit.arrayBuffer()); fromCache = true; }
    if (!buf) {
      buf = await viaOrigins(shard, async (u, wd) => {
        const resp = await hfFetch(u, { priority: "low", watchdog: wd || undefined, signal: wd ? undefined : AbortSignal.timeout(120000) });
        if (!resp.ok) throw new Error(shard + " HTTP " + resp.status);
        return new Uint8Array(await resp.arrayBuffer());
      });
      diagnostics.netReqs++; diagnostics.netBytes += buf.byteLength;
      cache?.put(key, new Response(buf, { headers: { "Content-Type": "application/octet-stream" } })).catch(() => {});
    }
    await waitFS();
    const dirs = new Set();
    let n = 0;
    for (const [rel, e] of Object.entries(idx.files)) {
      if (e[0] !== shard) continue;
      const full = "/game/" + rel;
      if (FS.analyzePath(full).exists) { n++; continue; }
      const dir = full.slice(0, full.lastIndexOf("/"));
      if (!dirs.has(dir)) { FS.mkdirTree(dir); dirs.add(dir); }
      FS.writeFile(full, buf.subarray(e[1], e[1] + e[2]));
      n++;
    }
    const ms = Math.round(performance.now() - t0);
    diagnostics.downloads.push([shard, 200, ms, buf.byteLength, fromCache ? "cache" : "bulk"]);
    if (label) diagnostics[label] = `ready (${n} files, ${ms}ms${fromCache ? ", cache" : ""})`;
    mark(shard.replace(/\W+/g, "_") + "_ready");
  })().catch(err => {
    if (label) diagnostics[label] = "range-fallback";
    diagnostics.errors.push(shard + ": " + err);
  });
  return packState[shard];
}

function installDelivery() {
  window.tinyMobile = isPhoneLike;
  // Render at device resolution up to 2x the 1024x640 game (sharp text), never above.
  window.tinyDPR = ratio => {
    const [w, h] = measureStage();
    const cap = Math.max(2 * GAME_W / Math.max(1, w), 2 * GAME_H / Math.max(1, h));
    return Math.max(1, Math.min(isPhoneLike ? 3 : 2, ratio, cap));
  };

  const jobs = new Map(), loaded = [];
  let active = 0;
  const fsPath = name => "/game/" + name;

  window.tinyVideoURL = path => hfUrl(path);
  window.tinyAssetStatus = path => {
    if (fsReady() && FS.analyzePath(fsPath(path)).exists) return "ready";
    const j = jobs.get(path);
    if (j?.error && (j.attempts || 0) < 3) {
      // Transient failure (network, or a speculative fetch that raced engine startup): retry, don't abort.
      j.attempts = (j.attempts || 0) + 1; j.error = null; j.started = false; j.urgent = true;
      pump();
      return "loading";
    }
    return j ? (j.error ? "error" : "loading") : "missing";
  };
  window.tinyTakeLoaded = () => loaded.length ? JSON.stringify(loaded.splice(0)) : "";

  async function fetchEntry(path) {
    const idx = await getCatalog();
    const e = idx.files[path];
    if (!e) throw new Error("not in catalog: " + path);
    const [shard, off, len] = e;
    // An urgent file never waits for the background bulk pack: a Range read is ~1 RTT.
    const key = new URL("__bs_asset_" + V + "__/" + encodeURIComponent(path), scope).href;
    const t0 = performance.now();
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch {}
    const hit = cache && await cache.match(key).catch(() => null);
    if (hit) {
      const data = new Uint8Array(await hit.arrayBuffer());
      diagnostics.downloads.push([path, 200, Math.round(performance.now() - t0), data.byteLength, "cache"]);
      return data;
    }
    const resp = await viaOrigins(shard, (u, wd) => hfFetchRange(u, off, off + len - 1, { signal: AbortSignal.timeout(wd ? 12000 : 30000) }));
    const data = new Uint8Array(await resp.arrayBuffer());
    diagnostics.netReqs++; diagnostics.netBytes += data.byteLength;
    diagnostics.downloads.push([path, resp.status, Math.round(performance.now() - t0), data.byteLength]);
    // Music is streamed and evicted; caching it would double-store it. Locale + art are tiny and reused.
    if (cache && !path.endsWith(".m4a")) cache.put(key, new Response(data)).catch(() => {});
    return data;
  }

  async function run(job) {
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await fetchEntry(job.path);
        await waitFS();  // speculative fetches can finish before the engine has created its FS
        if (data) {
          const file = fsPath(job.path);
          FS.mkdirTree(file.slice(0, file.lastIndexOf("/")));
          FS.writeFile(file, data, { canOwn: true });
        }
        if (job.kind !== "image") loaded.push(job.path);
        return;
      } catch (err) {
        if (attempt >= 1) throw err;
        await new Promise(r => setTimeout(r, 200));
      }
    }
  }
  // Bounded speculation: urgent requests get all 4 slots first; speculative (prefetch) jobs run one
  // at a time and only while nothing urgent is waiting.
  let activeSpec = 0;
  function pump() {
    while (active < 4) {
      const queued = [...jobs.values()].filter(j => !j.started && !j.error);
      let job = queued.find(j => j.urgent);
      if (!job) {
        if (activeSpec >= 1) return;
        job = queued[0];
      }
      if (!job) return;
      const spec = !job.urgent;
      active++; if (spec) activeSpec++;
      job.started = true;
      run(job).then(() => jobs.delete(job.path), err => { job.error = err; diagnostics.errors.push(job.path + " " + err); })
        .finally(() => { active--; if (spec) activeSpec--; pump(); });
    }
  }
  window.tinyEnsure = (path, kind, urgent) => {
    if (fsReady() && FS.analyzePath(fsPath(path)).exists) return;
    let j = jobs.get(path);
    if (j?.error) { jobs.delete(path); j = null; }  // a failed fetch is retried on the next request
    if (!j) { j = { path, kind, urgent }; jobs.set(path, j); }
    if (urgent) j.urgent = true;
    pump();
  };
  window.tinyLabel = name => {
    diagnostics.currentLabel = String(name);
    diagnostics.labels.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
    if (bootOverlay && !bootOverlay.hidden) { bootOverlay.hidden = true; mark("ready"); }
    unpackShard("media/art.bin", null, "artPack");
  };
}

async function launch() {
  mark("boot_start");
  installDelivery();
  setStatusText("Загрузка…");

  const wasmP = viaOrigins("renpy.wasm.gz", (u, wd) => hfCompileWasmGz(u, { cacheName: CACHE_NAME, priority: "high", watchdog: wd || undefined }));
  // Buffered, so a stalled origin fails here (and switches) instead of inside the engine.
  const dataP = gzBytes("renpy.data.gz").then(b => new Response(b, { headers: { "Content-Type": "application/octet-stream" } }));
  const starterP = gzBytes("start.zip.gz").then(b => new Response(b, { headers: { "Content-Type": "application/zip" } }));
  const scriptUrl = name => gzBytes(name).then(b => URL.createObjectURL(new Blob([b], { type: "text/javascript" })));
  const preJsP = scriptUrl("renpy-pre.js.gz"), mainJsP = scriptUrl("renpy.js.gz");
  const cat = getCatalog();
  for (const p of [wasmP, dataP, starterP, cat, preJsP, mainJsP]) p.catch(() => {});
  window.tinyStarter = starterP;

  // Bounded speculation: the first-run Russian pack (font subset + .rpt, ~0.7 MiB) races the engine download.
  if (window.bsPreferredLanguage === "russian") {
    cat.then(idx => {
      for (const [rel, e] of Object.entries(idx.files)) {
        if (e[0] === "media/locale.bin" && /calibri|forterm|russian\.rpt/.test(rel)) window.tinyEnsure(rel, "font", false);
      }
    }).catch(() => {});
  }

  const dataUrl = new URL("./renpy.data", scope).href;
  const nativeFetch = window.fetch;
  window.fetch = function (request, ...rest) {
    const u = typeof request === "string" ? new URL(request, location.href).href : request?.url;
    if (u === dataUrl) return dataP;
    return nativeFetch.call(window, request, ...rest);
  };

  await waitForLandscape();
  measureStage();

  window.Module = {
    locateFile: f => new URL(f, scope).href,
    instantiateWasm(imports, receive) {
      wasmP.then(async code => {
        mark("wasm_compiled");
        const inst = await WebAssembly.instantiate(code, imports);
        mark("wasm_instantiated");
        receive(inst, code);
      }).catch(failBoot);
      return {};
    },
    onExit(status) { syncSavesToIDB(); if (status === 0) location.href = "../"; },
    onAbort: failBoot,
  };

  await loadScript(await preJsP);
  const origEnd = window.presplashEnd;
  window.presplashEnd = () => {
    origEnd?.();
    if (bootOverlay) bootOverlay.hidden = true;
    mark("ready");
    unpackShard("media/art.bin", null, "artPack");
    requestAnimationFrame(() => dispatchStageResize(true));
  };
  await loadScript(await mainJsP);
}

addEventListener("error", e => diagnostics.errors.push("ERR: " + (e.message || "unknown")));
addEventListener("unhandledrejection", e => diagnostics.errors.push("REJ: " + String(e.reason)));
launch().catch(failBoot);
