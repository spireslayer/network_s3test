// Tiny Bunny SOTA Service Worker — Direct HF Bucket Range Coalescing + Signed CDN Ticket Cache
const scope = new URL("./", self.registration.scope);
const CACHE_NAME = "tb-sota-r3-hf";
const DEFAULT_HF = "https://huggingface.co/buckets/nanohit1/branchstate/resolve/tinybunny/";
let hfBase = new URL(location.href).searchParams.get("hf") || DEFAULT_HF;
if (!hfBase.endsWith("/")) hfBase += "/";

const MIME = {
  ogv: "video/ogg", webm: "video/webm", mp4: "video/mp4", m4v: "video/mp4",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  ttf: "font/ttf", otf: "font/otf", woff2: "font/woff2", ogg: "audio/ogg", wav: "audio/wav",
  rpyc: "application/octet-stream", rpyb: "application/octet-stream", zip: "application/zip",
  json: "application/json",
};

let catalog = null;
const tickets = new Map();
const opening = new Map();
const batch = new Map();

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k.startsWith("tb-sota-") && k !== CACHE_NAME).map(k => caches.delete(k)));
  await self.clients.claim();
})()));

class HTTPError extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

async function upstream(file, range, priority = "auto") {
  const relative = file.split("/").map(encodeURIComponent).join("/");
  const canonical = new URL(relative, hfBase).href;
  const expected = range ? `bytes=${range[0]}-${range[1]}` : null;
  const fetchObj = url => {
    const headers = {};
    if (expected) headers.Range = expected;
    const opts = { headers, credentials: "omit", priority, signal: AbortSignal.timeout(55000) };
    if (expected) opts.cache = "no-store";
    return fetch(url, opts);
  };
  if (opening.has(canonical)) await opening.get(canonical).catch(() => {});
  const ticket = tickets.get(canonical);
  if (ticket && ticket.expires > Date.now()) {
    const reply = await fetchObj(ticket.url);
    if (reply.ok) return reply;
    await reply.body?.cancel?.();
    if (tickets.get(canonical) === ticket) tickets.delete(canonical);
  }
  const work = fetchObj(canonical).then(reply => {
    if (reply.ok && reply.redirected) {
      try {
        const u = new URL(reply.url);
        const exp = Number(u.searchParams.get("Expires")) * 1000;
        if (u.protocol === "https:" && u.hostname.endsWith(".cdn.hf.co") && exp > Date.now() + 60000) {
          tickets.set(canonical, { url: u.href, expires: exp - 60000 });
        }
      } catch {}
    }
    return reply;
  });
  opening.set(canonical, work);
  try { return await work; }
  finally { if (opening.get(canonical) === work) opening.delete(canonical); }
}

async function responseFor(file, range, size, priority) {
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await upstream(file, range, priority);
      if (reply.ok && (!range || (reply.status === 206 &&
          reply.headers.get("Content-Range") === `bytes ${range[0]}-${range[1]}/${size}`))) {
        return reply;
      }
      await reply.body?.cancel?.();
      throw new HTTPError(reply.ok ? 502 : reply.status, "Upstream HTTP " + (reply.ok ? 502 : reply.status));
    } catch (error) {
      if (attempt || [401, 403, 404, 416].includes(error.status)) throw error;
      await new Promise(r => setTimeout(r, 150));
    }
  }
}

async function fileMap() {
  if (!catalog) {
    catalog = (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cacheKey = new URL("_cache/index.json", scope).href;
      const hit = await cache.match(cacheKey);
      if (hit) return hit.json();
      const reply = await responseFor("index.json.gz", null, null, "high");
      const text = await new Response(reply.body.pipeThrough(new DecompressionStream("gzip"))).text();
      await cache.put(cacheKey, new Response(text, { headers: { "Content-Type": "application/json" } }));
      return JSON.parse(text);
    })().catch(error => {
      catalog = null;
      throw error;
    });
  }
  return catalog;
}

function mediaRange(raw, length) {
  if (!raw) return [0, length - 1];
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, length - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), length - 1) : length - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < length ? [start, end] : null;
}

function assemble(data, offset, length, type) {
  const slice = data.slice(offset, offset + length);
  return new Response(slice, {
    headers: {
      "Content-Type": type || "application/octet-stream",
      "Content-Length": String(length),
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

function groupRequest(shard, size, start, length, contentType, cacheKey) {
  return new Promise((resolve, reject) => {
    let list = batch.get(shard);
    if (!list) {
      list = [];
      batch.set(shard, list);
      setTimeout(() => {
        batch.delete(shard);
        const groups = [];
        for (const job of list.sort((a, b) => a.start - b.start)) {
          const last = groups.at(-1);
          const end = job.start + job.length - 1;
          if (last && job.start - last.end <= 32768 && end - last.start < 1572864) {
            last.end = Math.max(last.end, end);
            last.jobs.push(job);
          } else {
            groups.push({ start: job.start, end, jobs: [job] });
          }
        }
        for (const group of groups) {
          responseFor(shard, [group.start, group.end], size, "high")
            .then(async response => {
              const data = new Uint8Array(await response.arrayBuffer());
              if (data.length !== group.end - group.start + 1) throw new HTTPError(502, "Truncated range");
              const cache = await caches.open(CACHE_NAME);
              for (const job of group.jobs) {
                const resp = assemble(data, job.start - group.start, job.length, job.contentType);
                if (job.cacheKey) cache.put(job.cacheKey, resp.clone()).catch(() => {});
                job.resolve(resp);
              }
            })
            .catch(error => { for (const job of group.jobs) job.reject(error); });
        }
      }, 3);
    }
    list.push({ start, length, contentType, cacheKey, resolve, reject });
  });
}

async function assetResponse(event, route) {
  const [category, ...parts] = route.split("/");
  const path = parts.map(decodeURIComponent).join("/");
  if (category !== "video") {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(event.request.url);
    if (hit) return hit;
  }
  const index = await fileMap();
  const entry = Object.hasOwn(index.files, path) && index.files[path];
  if (!entry) throw new HTTPError(404, "Asset not found: " + path);
  const [shard, offset, length] = entry;
  const contentType = MIME[path.split(".").at(-1).toLowerCase()];
  if (category !== "video") {
    return groupRequest(shard, index.sizes[shard], offset, length, contentType, event.request.url);
  }
  const raw = event.request.headers.get("Range");
  const range = mediaRange(raw, length);
  if (!range) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + length } });
  const [start, end] = range;
  const reply = await responseFor(shard, [offset + start, offset + end], index.sizes[shard], "high");
  const headers = {
    "Content-Type": contentType || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    "Cache-Control": "private, no-store",
  };
  if (raw) headers["Content-Range"] = `bytes ${start}-${end}/${length}`;
  return new Response(reply.body, { status: raw ? 206 : 200, headers });
}

self.addEventListener("message", event => {
  if (event.data?.type === "tiny-config" && event.data.hfBase) {
    hfBase = event.data.hfBase.endsWith("/") ? event.data.hfBase : event.data.hfBase + "/";
    return;
  }
  if (event.data === "tiny-warm-catalog") {
    event.waitUntil(fileMap().catch(() => {}));
  }
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (!path.startsWith("files/")) return;
  event.respondWith((async () => {
    const start = performance.now();
    let result;
    try {
      result = await assetResponse(event, path.slice(6));
    } catch (error) {
      result = new Response(error.status ? error.message : "File could not be loaded.", {
        status: error.status || 502,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const client = await self.clients.get(event.clientId);
    client?.postMessage({
      type: "tiny-network",
      details: [path, result.status, Math.round(performance.now() - start), Number(result.headers.get("Content-Length") || 0)],
    });
    return result;
  })());
});
