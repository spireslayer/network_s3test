import { hfFetch, brotliDecompressStream } from "../lib/hf-transport.js?v=stp4";

// Upgraded R5 cache (DirectGPU + Zero-MEMFS + QuickResume + AOT Prefetch). Evict stale R3 caches.
const cacheName = "stp-sota-r5-hf";
caches.keys?.().then(keys => {
  for (const k of keys) {
    if (k.startsWith("stp-sota-") && k !== cacheName) caches.delete(k).catch(() => {});
  }
}).catch(() => {});
const params = new URLSearchParams(location.search);
const base = window.playConfig.hfBase;
const local = new URL("./engine/r4/", location.href);
const remote = new URL("r4/", base);
const log = window.stpStartup = { files: {}, retries: [] };
const now = () => Math.round(performance.now());
const bounded = p => Promise.race([p.catch(() => null), new Promise(r => setTimeout(r, 160, null))]);
const cacheP = bounded(Promise.resolve().then(() => caches.open(cacheName)));

function snapshotClass() {
  const ua = navigator.userAgent;
  if (!/Mobile|Android|iPad|iPhone/.test(ua) && !(ua.includes("Mac") && navigator.maxTouchPoints > 1)) return "desktop";
  if (!("ontouchstart" in window || navigator.maxTouchPoints > 0)) return null;
  return screen.width < 768 || screen.height < 768 ? "phone" : "tablet";
}

async function cachedSnapshot() {
  const cls = snapshotClass();
  // Require explicit ?snapshot opt-in so legacy R3 snapshots never shadow upgraded R5 runtime.br!
  if (!cls || !params.has("snapshot") || params.has("nosnap") || params.has("boot")) return null;
  return cls;
}

async function readFile(name, priority = "high") {
  const wasm = name.endsWith(".wasm.br");
  const entry = log.files[name] = { start: now() };
  const key = new URL(name + "?decoded=5.0", remote).href;
  const cache = await cacheP;
  const decode = async r => {
    if (wasm) return WebAssembly.compileStreaming ? WebAssembly.compileStreaming(r) : WebAssembly.compile(await r.arrayBuffer());
    const bytes = new Uint8Array(await r.arrayBuffer());
    const expected = { "renpy.data.br": 5989916, "runtime.br": 4478735, "game.br": 6322074, "east.br": 3177240 };
    if (bytes.length !== expected[name]) throw Error("Unexpected size for " + name);
    return bytes;
  };
  if (cache) {
    const hit = await bounded(cache.match(key));
    if (hit) {
      try {
        entry.source = "cache";
        const value = await decode(hit);
        entry.end = now();
        return value;
      } catch { await bounded(cache.delete(key)); }
    }
  }
  const sources = params.get("boot") === "edge" ? [local,remote] : [remote,local];
  for (const [attempt, root] of sources.entries()) {
    entry.source = root === remote ? "hf" : "edge";
    const watchdog = { stallMs: attempt ? 7500 : 3500, graceMs: 4500, minBps: attempt ? 0 : 65536 };
    try {
      const response = await hfFetch(new URL(name,root).href, { priority, watchdog });
      if (!response.ok) throw Error("HTTP " + response.status);
      entry.headers = now();
      const raw = response.body.pipeThrough(brotliDecompressStream());
      const [input, copy] = cache ? raw.tee() : [raw];
      const headers = { "Content-Type": wasm ? "application/wasm" : "application/octet-stream" };
      // A stream that fails during transfer/decoding cannot commit a partial cache entry.
      if (copy) cache.put(key, new Response(copy,{headers})).catch(() => {});
      const value = await decode(new Response(input,{headers}));
      entry.end = now();
      return value;
    } catch (e) {
      log.retries.push({ name, source:entry.source, at:now(), reason:watchdog.reason || e.name });
      if (attempt) throw Error("Failed to load " + name + " from both servers.");
    }
  }
}

// Ownership moves to the engine frame once. Don't pin the unpacked files on the parent.
function prepare(force) {
  return (force ? Promise.resolve(null) : cachedSnapshot()).then(snapshot => {
    if (snapshot) return {snapshot};
    const files = {};
    for (const name of ["renpy.wasm.br","renpy.data.br","runtime.br","game.br"]) {
      const p = readFile(name, name === "game.br" ? "low" : "high");
      p.catch(() => {});
      files[name] = p;
    }
    return files;
  });
}
let pending = params.has("nopreload") ? null : prepare(false);
window.stpTakeBoot = force => {
  const p = pending || prepare(force);
  pending = null;
  return p;
};
window.stpEastFont = () => readFile("east.br");
