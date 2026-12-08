// Slay the Princess SOTA Service Worker — Direct HF Bucket Range Coalescing + Signed CDN Ticket Cache
const scope = new URL("./", self.registration.scope);
const CACHE_NAME = "stp-sota-r3-hf";
const DEFAULT_HF = "https://huggingface.co/buckets/nanohit1/branchstate/resolve/slaytheprincess/";
let hfBase = new URL(location.href).searchParams.get("hf") || DEFAULT_HF;
if (!hfBase.endsWith("/")) hfBase += "/";

const MAX_GAP = 16 * 1024;
const MAX_BATCH = 2 * 1024 * 1024;
const BATCH_MS = 3;

let extraIdxPromise = null;
let deskIdxPromise = null;
let mobIdxPromise = null;
const inflight = new Map();
const batchQueue = new Map();
const tickets = new Map();
const opening = new Map();

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k.startsWith("stp-") && k !== CACHE_NAME).map(k => caches.delete(k)));
  await self.clients.claim();
})()));

self.addEventListener("message", event => {
  if (event.data?.type === "stp-config" && event.data.hfBase) {
    hfBase = event.data.hfBase.endsWith("/") ? event.data.hfBase : event.data.hfBase + "/";
  }
});

async function hfFetchSigned(canonicalUrl, rangeHeader) {
  const headers = rangeHeader ? { Range: rangeHeader } : {};
  const opts = { headers, credentials: "omit", ...(rangeHeader ? { cache: "no-store" } : {}), signal: AbortSignal.timeout(45000) };
  if (opening.has(canonicalUrl)) await opening.get(canonicalUrl).catch(() => {});
  const ticket = tickets.get(canonicalUrl);
  if (ticket && ticket.expires > Date.now()) {
    const res = await fetch(ticket.url, opts);
    if (res.ok) return res;
    await res.body?.cancel?.();
    if (tickets.get(canonicalUrl) === ticket) tickets.delete(canonicalUrl);
  }
  const work = fetch(canonicalUrl, opts).then(res => {
    if (res.ok && res.redirected) {
      try {
        const u = new URL(res.url);
        const exp = Number(u.searchParams.get("Expires")) * 1000;
        if (u.protocol === "https:" && u.hostname.endsWith(".cdn.hf.co") && exp > Date.now() + 60000) {
          tickets.set(canonicalUrl, { url: u.href, expires: exp - 60000 });
        }
      } catch {}
    }
    return res;
  });
  opening.set(canonicalUrl, work);
  try { return await work; }
  finally { if (opening.get(canonicalUrl) === work) opening.delete(canonicalUrl); }
}

async function loadGzJsonCached(relPath) {
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  const key = new URL("_idx/" + relPath, scope).href;
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }
  const res = await hfFetchSigned(new URL(relPath, hfBase).href, null);
  if (!res.ok) throw new Error(`${relPath} HTTP ${res.status}`);
  const text = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).text();
  if (cache) {
    cache.put(key, new Response(text, { headers: { "Content-Type": "application/json" } })).catch(() => {});
  }
  return JSON.parse(text);
}

function getExtraIdx() { return extraIdxPromise ??= loadGzJsonCached("engine/sota-extra-index.json.gz").catch(() => ({})); }
function getDeskIdx() { return deskIdxPromise ??= loadGzJsonCached("engine/media-index-desktop.json.gz").catch(() => ({})); }
function getMobIdx() { return mobIdxPromise ??= loadGzJsonCached("engine/media-index-mobile.json.gz").catch(() => ({})); }

async function locateAsset(path, mobileArt) {
  const k = path.normalize("NFC").toLowerCase();
  const extra = await getExtraIdx();
  if (extra[k]) {
    const [offset, length, mime] = extra[k];
    return { packUrl: new URL("engine/sota-extra.bin", hfBase).href, offset, length, mime };
  }
  if (mobileArt) {
    const mob = await getMobIdx();
    if (mob[k]) {
      const [blob, offset, length, mime] = mob[k];
      return { packUrl: new URL("packs/" + blob, hfBase).href, offset, length, mime };
    }
  }
  const desk = await getDeskIdx();
  if (desk[k]) {
    const [blob, offset, length, mime] = desk[k];
    return { packUrl: new URL("packs/" + blob, hfBase).href, offset, length, mime };
  }
  const mob = await getMobIdx();
  if (mob[k]) {
    const [blob, offset, length, mime] = mob[k];
    return { packUrl: new URL("packs/" + blob, hfBase).href, offset, length, mime };
  }
  return null;
}

function enqueueCoalesced(loc) {
  return new Promise((resolve, reject) => {
    let q = batchQueue.get(loc.packUrl);
    if (!q) {
      q = { items: [], timer: null };
      batchQueue.set(loc.packUrl, q);
    }
    q.items.push({ ...loc, resolve, reject });
    if (!q.timer) q.timer = setTimeout(() => flushPack(loc.packUrl), BATCH_MS);
  });
}

async function flushPack(packUrl) {
  const q = batchQueue.get(packUrl);
  if (!q) return;
  batchQueue.delete(packUrl);
  const items = q.items.sort((a, b) => a.offset - b.offset);
  const groups = [];
  for (const it of items) {
    const end = it.offset + it.length;
    const prev = groups[groups.length - 1];
    if (prev && it.offset - prev.end <= MAX_GAP && Math.max(prev.end, end) - prev.start <= MAX_BATCH) {
      prev.end = Math.max(prev.end, end);
      prev.items.push(it);
    } else {
      groups.push({ start: it.offset, end, items: [it] });
    }
  }
  await Promise.all(groups.map(async g => {
    try {
      const resp = await hfFetchSigned(packUrl, `bytes=${g.start}-${g.end - 1}`);
      if (resp.status !== 206) throw new Error("Range HTTP " + resp.status);
      const buf = new Uint8Array(await resp.arrayBuffer());
      for (const it of g.items) {
        const rel = it.offset - g.start;
        it.resolve(buf.slice(rel, rel + it.length));
      }
    } catch (err) {
      for (const it of g.items) it.reject(err);
    }
  }));
}

async function serveRangeFromResponse(resp, rangeHeader) {
  const buf = await resp.arrayBuffer();
  const total = buf.byteLength;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader || "");
  if (!m || (!m[1] && !m[2])) return new Response(buf, { status: 200, headers: resp.headers });
  const lo = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
  const hi = (m[1] && m[2]) ? Math.min(total - 1, Number(m[2])) : total - 1;
  if (lo > hi || lo >= total) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
  }
  const slice = buf.slice(lo, hi + 1);
  return new Response(slice, {
    status: 206,
    headers: {
      "Content-Type": resp.headers.get("Content-Type") || "application/octet-stream",
      "Content-Length": String(slice.byteLength),
      "Content-Range": `bytes ${lo}-${hi}/${total}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

async function handleStreamingMedia(loc, rangeHeader) {
  const total = loc.length;
  let lo = 0, hi = total - 1;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (!m || (!m[1] && !m[2])) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    lo = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
    hi = (m[1] && m[2]) ? Math.min(total - 1, Number(m[2])) : total - 1;
    if (lo > hi || lo >= total) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
  }
  const resp = await hfFetchSigned(loc.packUrl, `bytes=${loc.offset + lo}-${loc.offset + hi}`);
  if (!resp.ok) return new Response("Upstream HTTP " + resp.status, { status: resp.status });
  const headers = {
    "Content-Type": loc.mime || "application/octet-stream",
    "Content-Length": String(hi - lo + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
  };
  if (rangeHeader) headers["Content-Range"] = `bytes ${lo}-${hi}/${total}`;
  return new Response(resp.body, { status: rangeHeader ? 206 : 200, headers });
}

async function handleAsset(request, url) {
  if (request.method !== "GET") return fetch(request);
  const rel = decodeURIComponent(url.pathname.slice(scope.pathname.length));
  const parts = rel.split("/");
  const assetPath = parts.slice(2).join("/");
  const mobileArt = url.searchParams.get("art") === "mobile-v1";
  const rangeHdr = request.headers.get("Range");

  // Stream large video/audio Range requests directly from HF packs without caching whole file!
  if (rangeHdr && /\.(mp4|webm|ogv|flac|ogg|opus|m4a)$/i.test(assetPath)) {
    const loc = await locateAsset(assetPath, mobileArt);
    if (!loc) return new Response("Not found", { status: 404 });
    return handleStreamingMedia(loc, rangeHdr);
  }

  const cacheKey = url.href;
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return rangeHdr ? serveRangeFromResponse(hit, rangeHdr) : hit;
  }

  let p = inflight.get(cacheKey);
  if (!p) {
    p = (async () => {
      const loc = await locateAsset(assetPath, mobileArt);
      if (!loc) return new Response("Not found", { status: 404 });
      const bytes = await enqueueCoalesced(loc);
      const resp = new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": loc.mime || "application/octet-stream",
          "Content-Length": String(bytes.byteLength),
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
      if (cache && bytes.byteLength <= 10 * 1024 * 1024) {
        cache.put(cacheKey, resp.clone()).catch(() => {});
      }
      return resp;
    })().finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, p);
  }
  const resp = await p;
  return rangeHdr ? serveRangeFromResponse(resp.clone(), rangeHdr) : resp.clone();
}

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const rel = url.pathname.slice(scope.pathname.length);
  if (rel.startsWith("asset/")) {
    event.respondWith(handleAsset(event.request, url));
  }
});
