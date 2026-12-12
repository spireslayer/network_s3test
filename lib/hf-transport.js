// Shared SOTA Hugging Face Bucket transport (pure static client, zero backend/R2 needed):
// 1. Direct HF Bucket HTTPS resolve URL with automatic *.cdn.hf.co signed-redirect ticket caching (1 RTT per Range!)
// 2. Native C++ DecompressionStream('gzip') streaming decompression for .gz boot blobs (WASM, snapshots, WAD, scripts)
// 3. cache: "no-store" on Range requests to defeat Chrome's single-URL Range cache lock

export const DEFAULT_HF_BASE = "https://huggingface.co/buckets/nanohit1/branchstate/resolve/";

export function getHfBase(subpath = "") {
  let base = DEFAULT_HF_BASE;
  try {
    const q = new URLSearchParams(location.search).get("hf")
      || (window.parent !== window ? new URLSearchParams(window.parent.location.search).get("hf") : null);
    if (q) base = q.endsWith("/") ? q : q + "/";
  } catch {}
  return subpath ? new URL(subpath.replace(/^\/+/, ""), base).href : base;
}

const tickets = new Map(); // canonicalUrl -> { url: string, expires: number }
const inflightResolve = new Map();

function rememberRedirect(canonicalUrl, resp) {
  if (!resp.ok || !resp.redirected) return;
  try {
    const u = new URL(resp.url);
    const expSec = Number(u.searchParams.get("Expires"));
    if (u.protocol === "https:" && u.hostname.endsWith(".cdn.hf.co") && expSec * 1000 > Date.now() + 60000) {
      tickets.set(canonicalUrl, { url: u.href, expires: expSec * 1000 - 60000 });
    }
  } catch {}
}

// Opt-in watchdog for a whole download: { stallMs, graceMs, minBps }. Aborts when no byte arrives for
// stallMs (headers included), or when after graceMs the average rate is below minBps. Sets
// watchdog.tripped/reason so callers can switch origin instead of retrying the same slow one.
function watchBody(res, ctrl, wd, armStall, t0) {
  let bytes = 0;
  const rate = wd.minBps ? setInterval(() => {
    const dt = (performance.now() - t0) / 1000;
    if (dt * 1000 > (wd.graceMs ?? 4000) && bytes / dt < wd.minBps) trip(ctrl, wd, "slow " + Math.round(bytes / dt / 1024) + " KiB/s");
  }, 500) : 0;
  const stop = () => { clearInterval(rate); armStall(true); };
  ctrl.signal.addEventListener("abort", stop, { once: true });
  const body = res.body.pipeThrough(new TransformStream({
    transform(chunk, c) { bytes += chunk.byteLength; armStall(); c.enqueue(chunk); },
    flush() { stop(); },
  }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
function trip(ctrl, wd, reason) {
  if (ctrl.signal.aborted) return;
  wd.tripped = true; wd.reason = reason;
  ctrl.abort(new Error("watchdog: " + reason));
}

export async function hfFetch(url, opts = {}) {
  const wd = opts.watchdog;
  if (!wd) return hfFetchRaw(url, opts);
  const ctrl = new AbortController();
  opts.signal?.addEventListener("abort", () => ctrl.abort(opts.signal.reason), { once: true });
  const t0 = performance.now();
  let timer = 0;
  const armStall = (off) => { clearTimeout(timer); if (!off) timer = setTimeout(() => trip(ctrl, wd, "stall"), wd.stallMs ?? 8000); };
  armStall();
  let res;
  try {
    res = await hfFetchRaw(url, { ...opts, watchdog: undefined, signal: ctrl.signal });
  } catch (e) {
    armStall(true);
    throw wd.tripped ? new Error("watchdog: " + wd.reason) : e;
  }
  if (!res.ok || !res.body) { armStall(true); return res; }
  return watchBody(res, ctrl, wd, armStall, t0);
}

async function hfFetchRaw(url, opts = {}) {
  const canonical = String(url);
  const isRange = Boolean(opts.headers && (opts.headers.Range || opts.headers.range));
  const baseOpts = {
    // "same-origin" (= no cookies cross-origin, so HF sees what "omit" sent) matches a page's
    // <link rel=preload as=fetch crossorigin>, which is then reused instead of fetched twice.
    credentials: "same-origin",
    ...opts,
    ...(isRange ? { cache: "no-store" } : {}),
  };

  if (inflightResolve.has(canonical)) {
    await inflightResolve.get(canonical).catch(() => {});
  }

  const ticket = tickets.get(canonical);
  if (ticket && ticket.expires > Date.now()) {
    const res = await fetch(ticket.url, baseOpts);
    if (res.ok) return res;
    await res.body?.cancel?.().catch?.(() => {});
    if (tickets.get(canonical) === ticket) tickets.delete(canonical);
  }

  const work = fetch(canonical, baseOpts).then(res => {
    rememberRedirect(canonical, res);
    return res;
  });
  inflightResolve.set(canonical, work);
  try {
    return await work;
  } finally {
    if (inflightResolve.get(canonical) === work) inflightResolve.delete(canonical);
  }
}

export async function hfFetchRange(url, start, end, opts = {}) {
  const headers = { ...(opts.headers || {}), Range: `bytes=${start}-${end}` };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await hfFetch(url, { ...opts, headers, cache: "no-store" });
      if (res.status === 206 || res.status === 200) return res;
      await res.body?.cancel?.().catch?.(() => {});
      if (res.status === 404 || res.status === 416) throw new Error(`HTTP ${res.status}`);
      throw new Error(`Range HTTP ${res.status}`);
    } catch (err) {
      if (attempt === 2 || /HTTP (404|416)/.test(String(err))) throw err;
      await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

// ---------------- Brotli (.br) ----------------
// Browsers expose only gzip/deflate in DecompressionStream, and neither origin (HF, GitHub Pages) serves
// Content-Encoding: br. A streaming decoder in WASM (reference C decoder, lib/bsbrotli.wasm.gz, 79 KB)
// turns the same fetch into a TransformStream, so a .br wasm still compiles while it downloads.
// The decoder comes from HF first (_engine/lib/): some networks throttle the site's CDN (GitHub Pages /
// Fastly) to a crawl after the first ~16 KB (measured ~80 KB/s), and this file is on every .br boot path.
export const BROTLI_WASM_HF = "_engine/lib/bsbrotli.wasm.gz";
let brModuleP = null;
async function fetchBrWasm() {
  const urls = [getHfBase(BROTLI_WASM_HF), new URL("./bsbrotli.wasm.gz?v=1", import.meta.url).href];
  let err = null;
  for (const [i, u] of urls.entries()) {
    try {
      const r = await fetch(u, { credentials: "same-origin", ...(i === 0 && AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}) });
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
      err = new Error("bsbrotli: HTTP " + r.status);
    } catch (e) { err = e; }
  }
  throw err;
}
const brModule = () => (brModuleP ??= fetchBrWasm()
  .then(b => new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip")), { headers: { "Content-Type": "application/wasm" } }))
  .then(r => WebAssembly.compileStreaming(r)));
export function brotliDecompressStream() {
  let ex, d, inPtr = 0, inCap = 0, outPtr, done = false;
  const OUT = 1 << 20;
  return new TransformStream({
    async start() {
      const inst = await WebAssembly.instantiate(await brModule(), { env: { emscripten_notify_memory_growth() {} } });
      ex = inst.exports;
      ex._initialize?.();
      d = ex.dec_new();
      outPtr = ex.buf_new(OUT);
    },
    transform(chunk, ctl) {
      if (done) return;
      if (chunk.length > inCap) { inCap = Math.max(chunk.length, 1 << 18); inPtr = ex.buf_new(inCap); }
      new Uint8Array(ex.memory.buffer).set(chunk, inPtr);
      let p = inPtr, left = chunk.length;
      for (;;) {
        const r = ex.dec_run(d, p, left, outPtr, OUT);
        const used = ex.dec_in_used(d), made = ex.dec_out_made(d);
        if (made) ctl.enqueue(new Uint8Array(ex.memory.buffer, outPtr, made).slice());
        p += used; left -= used;
        if (r === 1) { done = true; return; }
        if (r === 0) throw new Error("brotli: corrupt stream");
        if (r === 2 && left === 0) return;          // needs more input
      }
    },
    flush() {
      if (!done) throw new Error("brotli: truncated stream");
      ex.dec_free(d);
      ex = null;
    },
  });
}
const decoderFor = url => /\.br(\?|#|$)/.test(url) ? brotliDecompressStream() : new DecompressionStream("gzip");

// Fetch a .gz file from HF (optionally caching the compact .gz payload in Cache Storage!)
// Returns a live ReadableStream<Uint8Array> of the DECOMPRESSED bytes (zero extra RAM spike!).
export async function hfStreamGz(gzUrl, { cacheName = null, priority = "high", signal = undefined, watchdog = undefined, gate = null } = {}) {
  let rawResp = null;
  const cache = cacheName && typeof caches !== "undefined" ? await caches.open(cacheName).catch(() => null) : null;
  if (cache) {
    rawResp = await cache.match(gzUrl).catch(() => null);
  }
  if (!rawResp) {
    // gate: hold only the network request (the Cache API lookup above runs now, before the boot files'
    // cache.put writes queue up behind it; measured up to +0.5 s when looked up after them).
    if (gate) await gate;
    const fetched = await hfFetch(gzUrl, { priority, signal, watchdog });
    if (!fetched.ok) throw new Error(`${gzUrl}: HTTP ${fetched.status}`);
    if (cache) {
      const [s1, s2] = fetched.body.tee();
      cache.put(gzUrl, new Response(s2, {
        status: 200,
        headers: { "Content-Type": "application/gzip", "Cache-Control": "public, max-age=31536000, immutable" },
      })).catch(() => {});
      rawResp = new Response(s1, { status: 200 });
    } else {
      rawResp = fetched;
    }
  }
  return rawResp.body.pipeThrough(decoderFor(gzUrl));
}

export async function hfFetchGzResponse(gzUrl, contentType = "application/octet-stream", opts = {}) {
  const stream = await hfStreamGz(gzUrl, opts);
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": contentType },
  });
}

export async function hfFetchGzJson(gzUrl, opts = {}) {
  const resp = await hfFetchGzResponse(gzUrl, "application/json; charset=utf-8", opts);
  return resp.json();
}

export async function hfFetchGzBytes(gzUrl, opts = {}) {
  const resp = await hfFetchGzResponse(gzUrl, "application/octet-stream", opts);
  return new Uint8Array(await resp.arrayBuffer());
}

// Stream-compile a .wasm.gz directly from HF (caches decompressed application/wasm in Cache Storage
// so repeat runs hit native V8/JSC WASM code cache with 0 network bytes!).
export async function hfCompileWasmGz(gzUrl, { cacheName = null, priority = "high", watchdog = undefined } = {}) {
  const cache = cacheName && typeof caches !== "undefined" ? await caches.open(cacheName).catch(() => null) : null;
  const wasmKey = gzUrl + "#wasm";
  if (cache) {
    const hit = await cache.match(wasmKey).catch(() => null);
    if (hit) {
      try {
        return await WebAssembly.compileStreaming(hit);
      } catch {
        return await WebAssembly.compile(await hit.clone().arrayBuffer());
      }
    }
  }
  const fetched = await hfFetch(gzUrl, { priority, watchdog });
  if (!fetched.ok) throw new Error(`${gzUrl}: HTTP ${fetched.status}`);
  const decompressed = fetched.body.pipeThrough(decoderFor(gzUrl));
  const [sCompile, sCache] = cache ? decompressed.tee() : [decompressed, null];
  if (cache && sCache) {
    cache.put(wasmKey, new Response(sCache, {
      status: 200,
      headers: { "Content-Type": "application/wasm", "Cache-Control": "public, max-age=31536000, immutable" },
    })).catch(() => {});
  }
  const synth = new Response(sCompile, {
    status: 200,
    headers: { "Content-Type": "application/wasm" },
  });
  try {
    return await WebAssembly.compileStreaming(synth);
  } catch (err) {
    if (watchdog?.tripped) throw new Error("watchdog: " + watchdog.reason);  // caller switches origin
    // Fallback for engines that reject compileStreaming on a synthetic Response stream
    const ab = await (cache ? (await cache.match(wasmKey))?.arrayBuffer() : null)
      ?? await (await hfFetchGzResponse(gzUrl, "application/wasm", { priority })).arrayBuffer();
    return await WebAssembly.compile(ab);
  }
}
