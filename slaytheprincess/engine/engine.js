import {
  getHfBase,
  hfFetchRange,
  hfStreamGz,
  hfFetchGzResponse,
  hfFetchGzJson,
  hfCompileWasmGz,
} from "../../lib/hf-transport.js?v=stp4";

const CACHE_NAME = "stp-sota-r7-hf";
const params = new URLSearchParams(location.search);
const flavor = params.get("audio") === "flac" ? "flac" : "opus";
const origin = parent.location.origin;
const hfBase = parent.playConfig?.hfBase || getHfBase("slaytheprincess/");
const hfEngineBase = new URL("engine/", hfBase).href;
const assetBase = parent.playConfig?.mediaBase || "../asset/";
const safePath = path => path.split("/").map(encodeURIComponent).join("/");
const hfEngUrl = name => new URL(name, hfEngineBase).href;

const mobileArt = /Mobile|Android|iPad|iPhone/.test(navigator.userAgent)
  || (navigator.userAgent.includes("Mac") && navigator.maxTouchPoints > 1)
  || params.has("mobile-art");
window.playMobileArt = mobileArt;
window.playAssetProfiling = new URLSearchParams(parent.location.search).has("asset-profile");
window.playRenderDPR = value => {
  if (mobileArt) return Math.min(1.5, value);
  const w = Math.max(1, window.innerWidth || 1280);
  const h = Math.max(1, window.innerHeight || 720);
  const nativeCap = Math.max(1920 / w, 1080 / h);
  return Math.max(1, Math.min(2, value, nativeCap));
};

function snapClass() {
  const ua = navigator.userAgent;
  const mobile = /Mobile|Android|iPad|iPhone/.test(ua) || (ua.includes("Mac") && navigator.maxTouchPoints > 1);
  const touch = ("ontouchstart" in window) || navigator.maxTouchPoints > 0 || navigator.msMaxTouchPoints > 0;
  if (!mobile) return "desktop";
  if (!touch) return null;
  return (screen.width < 768 || screen.height < 768) ? "phone" : "tablet";
}
window.snapClass = snapClass;

const bootStart = performance.now();
const sotaMarks = [];
function mark(name) {
  sotaMarks.push([name, Math.round(performance.now() - bootStart), (globalThis.HEAPU8?.byteLength || 0)]);
}
window.sotaEngineDiag = { mode: "normal", marks: sotaMarks };

window.playMediaURL = path => {
  if (path.startsWith("_web_locale/")) return new URL("locales/" + safePath(path.slice(12)), hfBase).href;
  if (path.startsWith("_web_posters/")) return new URL("posters/" + safePath(path.slice(13)), hfBase).href;
  if (path.startsWith("_web_stdlib/")) return hfEngUrl("stdlib-extra.zip");
  const url = new URL(flavor + "/" + safePath(path), new URL(assetBase, location.href));
  if (mobileArt && path.startsWith("images/") && path.toLowerCase().endsWith(".png")) {
    url.searchParams.set("art", "mobile-v1");
  }
  return url.href;
};
window.playEvent = (kind, details) => parent.postMessage({ play: true, kind, details }, origin);

let command;
window.playTakeCommand = () => {
  const data = command;
  command = null;
  return data ? JSON.stringify(data) : "";
};
let choiceWheel = false, wheelDelta = 0;
window.playSetChoiceWheel = enabled => { choiceWheel = enabled; wheelDelta = 0; };
window.playTakeChoiceWheel = () => {
  const pixels = Math.trunc(wheelDelta);
  wheelDelta -= pixels;
  return pixels ? String(pixels) : "";
};
addEventListener("wheel", event => {
  if (!choiceWheel || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
  const rect = document.getElementById("canvas").getBoundingClientRect();
  const x = (event.clientX - rect.left) * 1920 / rect.width;
  const y = (event.clientY - rect.top) * 1080 / rect.height;
  if (x < 1480 || x > 1910 || y < 25 || y > 675) return;
  const units = event.deltaMode === 1 ? 44 : event.deltaMode === 2 ? 650 : 1080 / rect.height;
  wheelDelta = Math.max(-650, Math.min(650, wheelDelta + event.deltaY * units));
  event.preventDefault();
  event.stopImmediatePropagation();
}, { capture: true, passive: false });

addEventListener("message", event => {
  if (event.source !== parent || event.origin !== origin || !event.data?.playCommand) return;
  command = event.data;
});

// === SOTA Coalescing & Direct HF Fallback Asset Delivery ===
const pending = new Map();
const failed = new Set();
const downloads = [];
const loadedImages = [];
const prefetched = new Map();
const prefetchLimit = mobileArt ? 8 * 1024 * 1024 : 16 * 1024 * 1024;
const BACKGROUND = 0, NEAR = 1, REQUIRED = 2;
const limit = mobileArt ? 6 : 10;
const backgroundLimit = mobileArt ? 2 : 4;
let prefetchedBytes = 0;
let fetching = 0;
let lastHeap = 0;
let extraIndexPromise = null;
let deskIdxPromise = null;
let mobIdxPromise = null;

function getExtraIndex() {
  return extraIndexPromise ??= hfFetchGzJson(hfEngUrl("sota-extra-index.json.gz"), { cacheName: CACHE_NAME, priority: "high" }).catch(() => ({}));
}
function getDeskIdx() {
  return deskIdxPromise ??= hfFetchGzJson(hfEngUrl("media-index-desktop.json.gz"), { cacheName: CACHE_NAME, priority: "high" }).catch(() => ({}));
}
function getMobIdx() {
  return mobIdxPromise ??= hfFetchGzJson(hfEngUrl("media-index-mobile.json.gz"), { cacheName: CACHE_NAME, priority: "high" }).catch(() => ({}));
}

async function fetchAssetDirectFromHf(path) {
  const k = path.normalize("NFC").toLowerCase();
  const extra = await getExtraIndex();
  if (extra[k]) {
    const [off, len] = extra[k];
    const r = await hfFetchRange(hfEngUrl("sota-extra.bin"), off, off + len - 1, { signal: AbortSignal.timeout(15000) });
    return new Uint8Array(await r.arrayBuffer());
  }
  if (mobileArt) {
    const mob = await getMobIdx();
    if (mob[k]) {
      const [blob, off, len] = mob[k];
      const r = await hfFetchRange(new URL("packs/" + blob, hfBase).href, off, off + len - 1, { signal: AbortSignal.timeout(15000) });
      return new Uint8Array(await r.arrayBuffer());
    }
  }
  const desk = await getDeskIdx();
  if (desk[k]) {
    const [blob, off, len] = desk[k];
    const r = await hfFetchRange(new URL("packs/" + blob, hfBase).href, off, off + len - 1, { signal: AbortSignal.timeout(15000) });
    return new Uint8Array(await r.arrayBuffer());
  }
  const mob = await getMobIdx();
  if (mob[k]) {
    const [blob, off, len] = mob[k];
    const r = await hfFetchRange(new URL("packs/" + blob, hfBase).href, off, off + len - 1, { signal: AbortSignal.timeout(15000) });
    return new Uint8Array(await r.arrayBuffer());
  }
  throw new Error("HTTP 404");
}

window.playTakeLoadedImages = () => loadedImages.length ? JSON.stringify(loadedImages.splice(0)) : "";
window.playAssetStatus = path =>
  window.__bsHasBlob?.(path) ? "ready"
    : (typeof FS !== "undefined" && FS.analyzePath("/game/" + path).exists) ? "ready"
    : pending.has(path) ? "loading" : failed.has(path) ? "error" : "missing";

// STP has its own native playPrefetch; let bs-wasm-bridge pre-decode prefetched blobs without extra remote fetches
window.__bsAllowRemotePrefetch = false;

window.playEnsure = (path, kind = "image", urgent = true) => {
  if (kind === "image" && window.__bsHasBlob?.(path)) return;
  if (typeof FS !== "undefined" && FS.analyzePath("/game/" + path).exists) return;
  const cached = removePrefetch(path);
  if (cached) { installAsset(path, kind, cached); return; }
  const queued = pending.get(path);
  if (queued) {
    queued.kind = kind;
    queued.install = true;
    if (urgent) queued.priority = REQUIRED;
    schedulePump();
    return;
  }
  if (!urgent && (failed.has(path) || downloads.length >= 32)) return;
  failed.delete(path);
  const job = { path, kind, priority: urgent ? REQUIRED : BACKGROUND, install: true, queued: performance.now() };
  pending.set(path, job);
  downloads.push(job);
  schedulePump();
};

let pumpScheduled = false;
function schedulePump() {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => { pumpScheduled = false; pump(); });
}

function pump() {
  while (fetching < limit && downloads.length) {
    let next = downloads.findIndex(job => job.priority === REQUIRED);
    if (next < 0 && fetching < limit - 1) next = downloads.findIndex(job => job.priority === NEAR);
    if (next < 0 && fetching < backgroundLimit) next = downloads.findIndex(job => job.priority === BACKGROUND);
    if (next < 0) return;

    const firstJob = downloads[next];
    if (firstJob.kind === "script" && firstJob.path.endsWith(".rpyc") && !firstJob.path.startsWith("tl/")) {
      const rpybPath = firstJob.path.slice(0, -5) + ".rpyb";
      const tlPath = "tl/russian/" + firstJob.path;
      const groupJobs = [firstJob];
      const removeIdxs = [next];
      const pairIdx = downloads.findIndex(j => j.path === rpybPath);
      if (pairIdx >= 0) { groupJobs.push(downloads[pairIdx]); removeIdxs.push(pairIdx); }
      const tlIdx = downloads.findIndex(j => j.path === tlPath);
      if (tlIdx >= 0) { groupJobs.push(downloads[tlIdx]); removeIdxs.push(tlIdx); }
      if (groupJobs.length > 1) {
        removeIdxs.sort((a, b) => b - a);
        for (const ri of removeIdxs) downloads.splice(ri, 1);
        fetching++;
        void downloadExtraGroup(groupJobs).finally(() => {
          fetching--;
          for (const gj of groupJobs) pending.delete(gj.path);
          schedulePump();
        });
        continue;
      }
    }

    const [job] = downloads.splice(next, 1);
    fetching++;
    void download(job).finally(() => {
      fetching--;
      pending.delete(job.path);
      schedulePump();
    });
  }
}

function removePrefetch(path) {
  const bytes = prefetched.get(path);
  if (bytes) { prefetched.delete(path); prefetchedBytes -= bytes.length; }
  return bytes;
}

function savePrefetch(path, bytes) {
  if (bytes.length > prefetchLimit) return;
  while (prefetchedBytes + bytes.length > prefetchLimit) removePrefetch(prefetched.keys().next().value);
  prefetched.set(path, bytes);
  prefetchedBytes += bytes.length;
}

function installAsset(path, kind, bytes) {
  if (kind === "image" && !path.toLowerCase().endsWith(".svg") && typeof window.__bsPutBlob === "function") {
    window.__bsPutBlob(path, bytes);
    loadedImages.push(path);
    return;
  }
  const target = "/game/" + path;
  FS.mkdirTree(target.slice(0, target.lastIndexOf("/")));
  FS.writeFile(target, bytes, { canOwn: true });
  if (kind === "image") loadedImages.push(path);
}

function receiveAsset(job, bytes, started) {
  const { path, kind } = job;
  if (!job.install) {
    if (/\.(png|webp|jpg|jpeg)$/i.test(path) && typeof window.__bsPutBlob === "function") {
      window.__bsPutBlob(path, bytes);
    } else {
      savePrefetch(path, bytes);
    }
    if (window.playAssetProfiling) {
      window.playEvent("prefetch-asset", { path, bytes: bytes.length, queuedMs: Math.round(started - job.queued), ms: Math.round(performance.now() - started) });
    }
    return;
  }
  installAsset(path, kind, bytes);
  const type = kind === "voice" ? "voice-fetch" : kind === "locale" ? "locale-fetch" : kind === "script" ? "script-fetch" : job.priority === REQUIRED ? "scene-fetch" : "asset";
  window.playEvent(type, { ms: Math.round(performance.now() - started), queuedMs: Math.round(started - job.queued), bytes: bytes.length, path });
}

const fetchPriority = job => job.priority === REQUIRED ? "high" : job.priority === NEAR ? "auto" : "low";

async function downloadExtraGroup(jobs) {
  const started = performance.now();
  try {
    const idx = await getExtraIndex();
    const entries = jobs.map(j => idx[j.path.toLowerCase()]);
    let contiguous = entries.every(Boolean);
    for (let i = 1; contiguous && i < entries.length; i++) {
      if (entries[i - 1][0] + entries[i - 1][1] !== entries[i][0]) contiguous = false;
    }
    if (contiguous) {
      const lo = entries[0][0];
      const last = entries[entries.length - 1];
      const hi = last[0] + last[1] - 1;
      const totalLen = hi - lo + 1;
      const resp = await hfFetchRange(hfEngUrl("sota-extra.bin"), lo, hi, { priority: "high", signal: AbortSignal.timeout(15000) });
      if (resp.status === 206) {
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (buf.length === totalLen) {
          for (let i = 0; i < jobs.length; i++) {
            const relOff = entries[i][0] - lo;
            receiveAsset(jobs[i], buf.slice(relOff, relOff + entries[i][1]), started);
          }
          return;
        }
      }
    }
  } catch {}
  await Promise.all(jobs.map(j => download(j)));
}

async function download(job) {
  const { path } = job;
  const started = performance.now();
  const isDirectSpecial = path.startsWith("_web_locale/") || path.startsWith("_web_posters/") || path.startsWith("_web_stdlib/");
  const swActive = Boolean(navigator.serviceWorker?.controller);
  let error;
  for (let i = 0; i < 3; i++) {
    try {
      let bytes;
      if (path === "gui/fonts/EastSeaDokdo-Regular.ttf") {
        bytes = await parent.stpEastFont();
      } else if (!isDirectSpecial && !swActive) {
        bytes = await fetchAssetDirectFromHf(path);
      } else {
        const response = await fetch(window.playMediaURL(path), { priority: fetchPriority(job), signal: AbortSignal.timeout(20000) });
        if (!response.ok) {
          if (response.status === 404) { error = new Error("HTTP 404"); break; }
          throw Error("HTTP " + response.status);
        }
        bytes = new Uint8Array(await response.arrayBuffer());
      }
      receiveAsset(job, bytes, started);
      return;
    } catch (e) {
      error = e;
      if (!job.install) return;
      if (i < 2) {
        window.playEvent("asset-retry", { path, attempt: i + 1, message: String(error) });
        await new Promise(r => setTimeout(r, 200 * (i + 1)));
      }
    }
  }
  if (job.install) {
    failed.add(path);
    window.playEvent("asset-error", { path, error: String(error) });
  }
}

window.playSceneAssets = paths => { for (const path of paths) window.playEnsure(path); };
window.playPrefetch = (files, reason, prioritize = false) => {
  const jobs = [];
  for (const path of files) {
    if (prefetched.has(path) || window.__bsHasBlob?.(path) || (typeof FS !== "undefined" && FS.analyzePath("/game/" + path).exists)) continue;
    const pendingJob = pending.get(path);
    if (pendingJob) {
      if (prioritize && pendingJob.priority !== REQUIRED) {
        pendingJob.priority = NEAR;
        const index = downloads.indexOf(pendingJob);
        if (index >= 0) jobs.push(...downloads.splice(index, 1));
      }
      continue;
    }
    if (downloads.length + jobs.length >= 32 && !prioritize) break;
    const job = { path, priority: prioritize ? NEAR : BACKGROUND, install: false, queued: performance.now() };
    pending.set(path, job);
    jobs.push(job);
  }
  if (prioritize) downloads.unshift(...jobs);
  else downloads.push(...jobs);
  if (jobs.length) window.playEvent("prefetch", { count: jobs.length, reason, near: prioritize });
  schedulePump();
};
window.playWarmPause = () => {
  window.playPrefetch(["gui/overlay/game_menu.png", "gui/frame.png"], "sota-pause");
};
window.playMemory = () => {
  const heap = (globalThis.Module?.HEAPU8 ?? globalThis.HEAPU8)?.byteLength ?? 0;
  if (heap && heap !== lastHeap) { lastHeap = heap; return heap; }
  return heap;
};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load " + src));
    document.head.append(s);
  });
}

window.stpMark = mark;
(async function bootEngine() {
  try {
    mark("engine_boot");
    const files = parent.stpTakeBoot
      ? await parent.stpTakeBoot(params.has("nosnap"))
      : {snapshot: snapClass()}; // A previously cached R3 outer page.
    const snap = files.snapshot && { cls: files.snapshot, base: "snap-" + files.snapshot };
    const wasmPromise = snap
      ? hfCompileWasmGz(hfEngUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" })
      : files["renpy.wasm.br"];
    wasmPromise.catch(() => {});
    window.Module = window.Module || {};
    window.Module.locateFile = filename => new URL(filename, location.href).href;
    window.Module.instantiateWasm = (imports, receive) => {
      wasmPromise.then(async code => {
        mark("wasm_compiled");
        const inst = await WebAssembly.instantiate(code, imports);
        mark("wasm_instantiated");
        receive(inst, code);
        window.playEvent("wasm", null);
      }).catch(error => window.playEvent("fatal", { message: String(error) }));
      return {};
    };

    if (snap) {
      window.sotaEngineDiag.mode = "snapshot:" + snap.cls;
      window.snapNow = 0;
      const sMeta = hfFetchGzJson(hfEngUrl(snap.base + ".json.gz"), { cacheName: CACHE_NAME, priority: "high" });
      const sFs = hfFetchGzResponse(hfEngUrl(snap.base + ".fs.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" })
        .then(r => r.arrayBuffer());
      const sMemStream = hfStreamGz(hfEngUrl(snap.base + ".mem.gz"), { cacheName: CACHE_NAME, priority: "high" });
      sMeta.catch(() => {}); sFs.catch(() => {}); sMemStream.catch(() => {});

      window.snapFallback = why => {
        console.warn("STP snapshot fallback:", why);
        const u = new URL(location.href);
        u.searchParams.set("nosnap", "1");
        location.replace(u);
      };

      window.snapResume = async () => {
        let meta, fsBytes;
        try {
          mark("snap_resume_start");
          const [m, ab, stream] = await Promise.all([sMeta, sFs, sMemStream]);
          meta = m;
          fsBytes = new Uint8Array(ab);
          if (meta.v !== 1 || meta.table !== wasmTable.length) throw new Error("snapshot mismatch");
          const needMem = Math.max(meta.memSize, meta.rawHeapBeforeTrim || 0);
          if (HEAPU8.length < needMem) growMemory(needMem);
          let off = 0;
          for (const rd = stream.getReader(); ;) {
            const { done, value } = await rd.read();
            if (done) break;
            HEAPU8.set(value, off);
            off += value.length;
          }
          if (off !== meta.memSize) throw new Error(`snapshot memory truncated: ${off} vs ${meta.memSize}`);
          mark("snap_mem_restored");
          for (const f of meta.files) {
            if (f.d) FS.mkdirTree(f.p);
            else {
              FS.writeFile(f.p, fsBytes.subarray(f.o, f.o + f.n), { canOwn: true });
              FS.utime(f.p, f.m, f.m);
            }
          }
          for (const s of meta.fds) {
            const st = FS.open(s.p, s.f & ~512);
            st.position = s.pos;
            if (st.fd !== s.i) {
              FS.streams[s.i] = st;
              FS.streams[st.fd] = null;
              st.fd = s.i;
            }
          }
          mark("snap_fs_restored");
        } catch (e) {
          return window.snapFallback(String(e));
        }

        window.snapNow = meta.now - performance.now();
        if (typeof Module !== "undefined" && !Module.SDL3) {
          Module.SDL3 = { JSVarToCPtr: v => v, CPtrToHeap32Index: ptr => ptr >>> 2 };
        }
        for (const s of meta.scripts) (0, eval)(s);
        window.snapResumed = true;
        stackRestore(meta.sp);
        let mainFn;
        for (const [o, w] of Asyncify.funcWrappers) if (w === _main) mainFn = o;
        Asyncify.callStackIdToFunc.set(meta.id, mainFn);
        Asyncify.callstackFuncToId.set(mainFn, meta.id);
        Asyncify.callStackId = meta.id + 1;
        Asyncify.currData = meta.cd;
        Asyncify.handleSleepReturnValue = 0;
        Asyncify.state = Asyncify.State.Rewinding;
        _asyncify_start_rewind(meta.cd);
        Asyncify.doRewind(meta.cd);
      };

      await loadScript("./renpy-pre.snap.js");
      await loadScript("./renpy.snap.js");
    } else {
      window.sotaEngineDiag.mode = "packed";
      const fail = err => window.playEvent("boot-error", { message: String(err) });
      for (const p of Object.values(files)) p.catch(fail);
      window.stpRuntime = files["runtime.br"];
      window.stpGame = files["game.br"];
      const preload = document.createElement("link");
      preload.rel = "preload";
      preload.as = "script";
      preload.href = "./renpy.js?v=stp4";
      document.head.append(preload);
      const pre = loadScript("./renpy-pre.js?v=stp4");
      const [data] = await Promise.all([files["renpy.data.br"], pre]);
      mark("data_ready");
      window.Module.getPreloadedPackage = (_, size) => {
        delete window.Module.getPreloadedPackage;
        if (data.length !== size) throw Error("Engine data size mismatch");
        return data.buffer;
      };
      await loadScript("./renpy.js?v=stp4");
    }
  } catch (err) {
    window.playEvent("fatal", { message: String(err) });
  }
})();

addEventListener("webglcontextlost", () => window.playEvent("context-lost", null), true);
addEventListener("error", e => window.playEvent("runtime-error", { message: e.message ?? "resource error" }));
addEventListener("unhandledrejection", e => window.playEvent("runtime-error", { message: String(e.reason) }));
addEventListener("keydown", event => {
  if (!["F12", "Backslash", "BracketRight"].includes(event.code)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  parent.postMessage({ playKey: event.code }, origin);
}, true);
