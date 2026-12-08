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

export async function hfFetch(url, opts = {}) {
  const canonical = String(url);
  const isRange = Boolean(opts.headers && (opts.headers.Range || opts.headers.range));
  const baseOpts = {
    credentials: "omit",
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

// Fetch a .gz file from HF (optionally caching the compact .gz payload in Cache Storage!)
// Returns a live ReadableStream<Uint8Array> of the DECOMPRESSED bytes (zero extra RAM spike!).
export async function hfStreamGz(gzUrl, { cacheName = null, priority = "high", signal = undefined } = {}) {
  let rawResp = null;
  const cache = cacheName && typeof caches !== "undefined" ? await caches.open(cacheName).catch(() => null) : null;
  if (cache) {
    rawResp = await cache.match(gzUrl).catch(() => null);
  }
  if (!rawResp) {
    const fetched = await hfFetch(gzUrl, { priority, signal });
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
  return rawResp.body.pipeThrough(new DecompressionStream("gzip"));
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
export async function hfCompileWasmGz(gzUrl, { cacheName = null, priority = "high" } = {}) {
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
  const fetched = await hfFetch(gzUrl, { priority });
  if (!fetched.ok) throw new Error(`${gzUrl}: HTTP ${fetched.status}`);
  const decompressed = fetched.body.pipeThrough(new DecompressionStream("gzip"));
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
  } catch {
    // Fallback for engines that reject compileStreaming on a synthetic Response stream
    const ab = await (cache ? (await cache.match(wasmKey))?.arrayBuffer() : null)
      ?? await (await hfFetchGzResponse(gzUrl, "application/wasm", { priority })).arrayBuffer();
    return await WebAssembly.compile(ab);
  }
}
