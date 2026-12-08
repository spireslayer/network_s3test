// VA-11 Hall-A SOTA Web Worker — Direct HF Bucket Range + Signed CDN Ticket Cache + 2-tier Priority Queue
let atlasesUrl = null;
let signedTicket = null; // { url: string, expires: number }
let resolvingTicket = null;

const compressedCache = new Map(); // hash -> Uint8Array (LRU <= 5 MB)
let compressedBytes = 0;
const COMPRESSED_BUDGET = 5 * 1024 * 1024;
const inFlightFetch = new Map(); // hash -> Promise<Uint8Array>

const urgentQueue = [];
const prefetchQueue = [];
let pumpRunning = false;

async function fetchAtlasRange(start, endByte) {
  const opts = {
    headers: { Range: `bytes=${start}-${endByte}` },
    credentials: "omit",
    cache: "no-store",
  };
  if (resolvingTicket) await resolvingTicket.catch(() => {});
  if (signedTicket && signedTicket.expires > Date.now()) {
    const resp = await fetch(signedTicket.url, opts);
    if (resp.status === 206 || resp.status === 200) return resp;
    await resp.body?.cancel?.().catch?.(() => {});
    signedTicket = null;
  }
  const work = fetch(atlasesUrl, opts).then(resp => {
    if (resp.ok && resp.redirected) {
      try {
        const u = new URL(resp.url);
        const exp = Number(u.searchParams.get("Expires")) * 1000;
        if (u.protocol === "https:" && u.hostname.endsWith(".cdn.hf.co") && exp > Date.now() + 60000) {
          signedTicket = { url: u.href, expires: exp - 60000 };
        }
      } catch {}
    }
    return resp;
  });
  resolvingTicket = work;
  try {
    return await work;
  } finally {
    if (resolvingTicket === work) resolvingTicket = null;
  }
}

function rememberCompressed(hash, bytes) {
  if (bytes.byteLength > COMPRESSED_BUDGET) return;
  const prev = compressedCache.get(hash);
  if (prev) {
    compressedCache.delete(hash);
    compressedBytes -= prev.byteLength;
  }
  const owned = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
  compressedCache.set(hash, owned);
  compressedBytes += owned.byteLength;
  while (compressedBytes > COMPRESSED_BUDGET) {
    const firstKey = compressedCache.keys().next().value;
    compressedBytes -= compressedCache.get(firstKey).byteLength;
    compressedCache.delete(firstKey);
  }
}

function startCoalescedFetch(items, maxBatchBytes = 384 * 1024) {
  const missing = [];
  for (const item of items) {
    if (compressedCache.has(item.hash) || inFlightFetch.has(item.hash)) continue;
    missing.push(item);
  }
  if (!missing.length) return;
  missing.sort((a, b) => a.offset - b.offset);

  const groups = [];
  for (const item of missing) {
    const last = groups.at(-1);
    const gap = last ? item.offset - last.end : Infinity;
    const newSpan = last ? (item.offset + item.size) - last.start : item.size;
    if (last && gap >= 0 && gap <= 8192 && newSpan <= maxBatchBytes) {
      last.end = Math.max(last.end, item.offset + item.size);
      last.items.push(item);
    } else {
      groups.push({ start: item.offset, end: item.offset + item.size, items: [item] });
    }
  }

  for (const group of groups) {
    const p = (async () => {
      const endByte = group.end - 1;
      let resp;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          resp = await fetchAtlasRange(group.start, endByte);
          if (resp.status === 206 || resp.status === 200) break;
          await resp.body?.cancel?.().catch?.(() => {});
          throw new Error(`HTTP ${resp.status}`);
        } catch (err) {
          if (attempt === 2) throw err;
          await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
        }
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      const baseOff = resp.status === 200 ? group.start : 0;
      for (const it of group.items) {
        const rel = it.offset - group.start + baseOff;
        rememberCompressed(it.hash, buf.slice(rel, rel + it.size));
      }
    })();

    for (const it of group.items) {
      const itemP = p.then(() => compressedCache.get(it.hash)).finally(() => inFlightFetch.delete(it.hash));
      inFlightFetch.set(it.hash, itemP);
    }
  }
}

async function getCompressed(item) {
  const cached = compressedCache.get(item.hash);
  if (cached) {
    compressedCache.delete(item.hash);
    compressedCache.set(item.hash, cached);
    return cached;
  }
  let p = inFlightFetch.get(item.hash);
  if (!p) {
    startCoalescedFetch([item], item.size);
    p = inFlightFetch.get(item.hash);
  }
  const res = p ? await p : compressedCache.get(item.hash);
  if (!res) throw new Error(`Missing compressed atlas ${item.hash}`);
  return res;
}

async function decodePalBlob(blob) {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const m0 = blob[0], m1 = blob[1], m2 = blob[2], m3 = blob[3];
  let mode = 0;
  if (m0 === 0x50 && m1 === 0x4c && m2 === 0x38 && m3 === 0x5a) mode = 1; // "PL8Z"
  else if (m0 === 0x50 && m1 === 0x31 && m2 === 0x36 && m3 === 0x5a) mode = 2; // "P16Z"
  else throw new Error("Invalid paletted atlas magic");

  const w = dv.getUint16(4, true);
  const h = dv.getUint16(6, true);
  const nColors = dv.getUint16(8, true);
  const palBytes = nColors * 4;
  const palH = mode === 1 ? 1 : Math.ceil(nColors / 256);

  const palette = new Uint8Array(256 * palH * 4);
  palette.set(blob.subarray(12, 12 + palBytes), 0);

  const compSlice = blob.subarray(12 + palBytes);
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writeP = writer.write(compSlice).then(() => writer.close());
  const indicesBuf = await new Response(ds.readable).arrayBuffer();
  await writeP;
  const indices = new Uint8Array(indicesBuf);

  const expectedLen = w * h * (mode === 1 ? 1 : 2);
  if (indices.byteLength !== expectedLen) {
    throw new Error(`Decoded length mismatch: got ${indices.byteLength}, expected ${expectedLen}`);
  }
  return { w, h, mode, palH, vram: expectedLen + palette.byteLength, palette, indices };
}

async function processItem(item, urgent) {
  try {
    const blob = await getCompressed(item);
    const dec = await decodePalBlob(blob);
    self.postMessage(
      { type: "decoded", hash: item.hash, pageIds: item.pageIds, urgent, ...dec },
      [dec.palette.buffer, dec.indices.buffer],
    );
  } catch (err) {
    self.postMessage({ type: "error", hash: item.hash, urgent, message: String(err) });
  }
}

async function pumpQueue() {
  if (pumpRunning) return;
  pumpRunning = true;
  try {
    while (urgentQueue.length > 0 || prefetchQueue.length > 0) {
      if (urgentQueue.length > 0) {
        await processItem(urgentQueue.shift(), true);
      } else {
        await processItem(prefetchQueue.shift(), false);
        if (prefetchQueue.length > 0) await new Promise(r => setTimeout(r, 0));
      }
    }
  } finally {
    pumpRunning = false;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === "init") {
    atlasesUrl = msg.url;
    signedTicket = null;
    return;
  }
  if (msg.type === "clearPrefetch") {
    prefetchQueue.length = 0;
    return;
  }
  if (msg.type === "decodeUrgent") {
    const item = msg.item;
    for (let i = prefetchQueue.length - 1; i >= 0; i--) {
      if (prefetchQueue[i].hash === item.hash) prefetchQueue.splice(i, 1);
    }
    if (!compressedCache.has(item.hash) && !inFlightFetch.has(item.hash)) {
      startCoalescedFetch([item], item.size);
    }
    urgentQueue.unshift(item);
    void pumpQueue();
    return;
  }
  if (msg.type === "prefetchBatch") {
    startCoalescedFetch(msg.items, 384 * 1024);
    for (const item of msg.items) prefetchQueue.push(item);
    void pumpQueue();
  }
};
