// Shared Generic Web Player Shell for ALL bs_engine Ren'Py titles.
// One runtime directory (/bseng/rt/) powers every game on branchstate.com.
import { GLStage } from "./gl_stage.mjs"
import { AudioMixer } from "./audio.mjs"
import { BSEngine, stringifySnap, parseSnap } from "./engine.mjs"
import { ScreenUI } from "./screen_ui.mjs"
import { DiagnosticsHUD, HUD_CSS } from "./hud.mjs"
import { wrapFetchAssetWithBsDecoder } from "./bs_image.mjs"

function mimeFromPath(p) {
  const low = String(p || "").toLowerCase()
  if (low.endsWith(".png")) return "image/png"
  if (low.endsWith(".webp")) return "image/webp"
  if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg"
  if (low.endsWith(".ogg") || low.endsWith(".opus")) return "audio/ogg"
  if (low.endsWith(".m4a")) return "audio/mp4"
  if (low.endsWith(".mp3")) return "audio/mpeg"
  if (low.endsWith(".wav")) return "audio/wav"
  if (low.endsWith(".mp4")) return "video/mp4"
  if (low.endsWith(".webm")) return "video/webm"
  if (low.endsWith(".ttf")) return "font/ttf"
  if (low.endsWith(".otf")) return "font/otf"
  if (low.endsWith(".woff2")) return "font/woff2"
  return "application/octet-stream"
}

export async function bootGame(cfg) {
  const {
    game,
    title = game,
    build = `bseng-${game}-v1`,
    hfTransport, // { getHfBase, hfFetch, hfFetchRange }
    mediaSubpath = `${game}/`,
    bsengSubpath = `bseng/${game}/`,
    localBootUrl = null,
    mainMenuVideo = null,
    defaultLang = "en",
    prewarmPacks = [],
    defaultChunk = null,
  } = cfg

  const t0 = performance.now()
  const marks = (window.bsMarks = {})
  const mark = (k) => { marks[k] = +(performance.now() - t0).toFixed(1) }
  const q = new URLSearchParams(location.search)
  const QR_KEY = `bseng-${game}-qr-v1`
  const LANG_KEY = `bseng-${game}-lang`
  const CACHE_NAME = build

  const { getHfBase, hfFetch, hfFetchRange } = hfTransport
  const HF_ROOT = getHfBase()
  const BSENG_HF = q.get("bsengBase") ? new URL(q.get("bsengBase"), location.href).href : new URL(bsengSubpath, HF_ROOT).href
  const MEDIA_HF = q.get("mediaBase") ? new URL(q.get("mediaBase"), location.href).href : new URL(mediaSubpath, HF_ROOT).href
  const LOCAL_BOOT = localBootUrl ? new URL(localBootUrl, location.href).href : null
  const preferHf = q.get("boot") === "hf"

  const useMobileArt =
    q.get("art") === "mobile" ||
    (q.get("art") !== "desktop" &&
      navigator.maxTouchPoints > 0 &&
      Math.min(screen.width || innerWidth, screen.height || innerHeight) <= 900)

  // Inject shared HUD CSS once
  if (!document.getElementById("bshud-style")) {
    const st = document.createElement("style")
    st.id = "bshud-style"
    st.textContent = HUD_CSS
    document.head.appendChild(st)
  }

  const netStats = { chunkReq: 0, chunkHits: 0, rangeReq: 0, rangeHits: 0, bytes: 0, errors: [], bootOrigin: null }
  const cacheP = self.caches ? caches.open(CACHE_NAME).catch(() => null) : Promise.resolve(null)

  async function gunzipBody(body) {
    const ds = new DecompressionStream("gzip")
    return new Response(body.pipeThrough(ds)).arrayBuffer()
  }

  async function fetchGzJson(relPath, localFallbackUrl = null) {
    const hfUrl = new URL(relPath, BSENG_HF).href
    const cache = await cacheP
    if (cache && !q.has("nocache")) {
      const hit = await cache.match(hfUrl).catch(() => null)
      if (hit) {
        netStats.chunkHits++
        if (!netStats.bootOrigin && localFallbackUrl) netStats.bootOrigin = "cache"
        return hit.json()
      }
    }
    const sources = localFallbackUrl
      ? preferHf
        ? [[hfUrl, "hf"], [localFallbackUrl, "edge"]]
        : [[localFallbackUrl, "edge"], [hfUrl, "hf"]]
      : [[hfUrl, "hf"]]

    let lastErr
    for (const [url, origin] of sources) {
      try {
        netStats.chunkReq++
        const res = await hfFetch(url, { watchdog: { stallMs: 4500, graceMs: 3500, minBps: 32768 } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const rawBytes = url.endsWith(".gz") ? await gunzipBody(res.body) : await res.arrayBuffer()
        netStats.bytes += rawBytes.byteLength
        const text = new TextDecoder().decode(rawBytes)
        const data = JSON.parse(text)
        if (!netStats.bootOrigin && localFallbackUrl) netStats.bootOrigin = origin
        if (cache) cache.put(hfUrl, new Response(text, { headers: { "Content-Type": "application/json" } })).catch(() => {})
        return data
      } catch (e) {
        lastErr = e
        netStats.errors.push(`${origin} ${relPath}: ${e.message || e}`)
      }
    }
    throw lastErr
  }

  const inflightRange = new Map()
  async function fetchMediaCoord(packs, coord) {
    // Support direct loose URL string (e.g. "music/track.m4a", "media/videos/intro.mp4")
    if (typeof coord === "string") {
      const rel = coord.replace(/^url:/, "").replace(/^\/+/, "")
      const isBseng = rel.startsWith("bseng:")
      const url = isBseng ? new URL(rel.slice(6), BSENG_HF).href : new URL(rel, MEDIA_HF).href
      const key = url
      if (inflightRange.has(key)) return inflightRange.get(key)
      const p = (async () => {
        const cache = await cacheP
        if (cache) {
          const hit = await cache.match(key).catch(() => null)
          if (hit) { netStats.rangeHits++; return hit.blob() }
        }
        netStats.rangeReq++
        const res = await hfFetch(url)
        if (!res.ok) throw new Error(`HTTP ${res.status} ${rel}`)
        const buf = await res.arrayBuffer()
        netStats.bytes += buf.byteLength
        const mime = mimeFromPath(rel)
        const blob = new Blob([buf], { type: mime })
        if (cache && buf.byteLength <= 4 << 20) {
          cache.put(key, new Response(buf, { headers: { "Content-Type": mime } })).catch(() => {})
        }
        return blob
      })().finally(() => inflightRange.delete(key))
      inflightRange.set(key, p)
      return p
    }
    const [pid, off, len, mime] = coord
    const packName = packs[pid]
    const isBsengPack = packName.startsWith("bseng:") || packName === "extra.bin"
    const cleanPack = packName.startsWith("bseng:") ? packName.slice(6) : packName
    const packUrl = new URL(cleanPack, isBsengPack ? BSENG_HF : MEDIA_HF).href
    const key = `${packUrl}?r=${off}-${len}`
    if (inflightRange.has(key)) return inflightRange.get(key)
    const p = (async () => {
      const cache = await cacheP
      if (cache) {
        const hit = await cache.match(key).catch(() => null)
        if (hit) {
          netStats.rangeHits++
          return hit.blob()
        }
      }
      netStats.rangeReq++
      const res = await hfFetchRange(packUrl, off, off + len - 1)
      const buf = await res.arrayBuffer()
      netStats.bytes += buf.byteLength
      const blob = new Blob([buf], { type: mime || "application/octet-stream" })
      if (cache && len <= 4 << 20) {
        cache.put(key, new Response(buf, { headers: { "Content-Type": mime || "application/octet-stream" } })).catch(() => {})
      }
      return blob
    })().finally(() => inflightRange.delete(key))
    inflightRange.set(key, p)
    return p
  }

  async function wantResume() {
    const fresh = q.has("fresh")
    if (fresh) {
      q.delete("fresh")
      try { history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "")) } catch {}
    }
    const sw = navigator.serviceWorker
    if (!sw) return !fresh
    const controlled = !!sw.controller
    try {
      const reg = await sw.getRegistration(location.href)
      sw.register("../qr-sw.js", { updateViaCache: "none" }).catch(() => {})
      return !fresh && (controlled || !(reg && reg.active))
    } catch {
      return !fresh
    }
  }

  const bootFill = document.getElementById("boot-fill")
  const bootBar = document.getElementById("boot-bar")
  const wrapEl = document.getElementById("wrap")
  const canvasEl = document.getElementById("c")
  const screenRoot = document.getElementById("screen-root")
  const hudEl = document.getElementById("hud")

  for (const pk of prewarmPacks) {
    hfFetchRange(new URL(pk, MEDIA_HF).href, 0, 0).catch(() => {})
  }

  const initialLabel = q.get("label") || null
  const [boot, ui, preChunk, resumeOk] = await Promise.all([
    fetchGzJson("boot.json.gz", LOCAL_BOOT ? LOCAL_BOOT + "boot.json.gz" : null).then((d) => { mark("boot"); return d }),
    fetchGzJson("ui.json.gz", LOCAL_BOOT ? LOCAL_BOOT + "ui.json.gz" : null).then((d) => { mark("ui"); return d }),
    defaultChunk && !initialLabel
      ? fetchGzJson(`chunks/${defaultChunk}.json.gz`, LOCAL_BOOT ? LOCAL_BOOT + `${defaultChunk}.json.gz` : null).catch(() => null)
      : Promise.resolve(null),
    wantResume(),
  ])
  if (bootFill) bootFill.style.width = "82%"
  mark("ready")

  // Configure virtual resolution & aspect ratio dynamically from compiled game!
  const vW = Number(ui?.config?.screen_width || boot?.screenSize?.[0]) || 1920
  const vH = Number(ui?.config?.screen_height || boot?.screenSize?.[1]) || 1080
  canvasEl.width = vW
  canvasEl.height = vH
  screenRoot.style.width = vW + "px"
  screenRoot.style.height = vH + "px"
  wrapEl.style.aspectRatio = `${vW} / ${vH}`
  wrapEl.style.maxWidth = `calc(100vh * ${vW} / ${vH})`
  wrapEl.style.maxHeight = `calc(100vw * ${vH} / ${vW})`

  const rawFetchAsset = (coord) => fetchMediaCoord(boot.packs || [], coord)
  const fetchAsset = wrapFetchAssetWithBsDecoder(rawFetchAsset, boot)
  const mobileScaleMap = boot.mobilePackScale || {}
  const packScale = (coord) => {
    if (!Array.isArray(coord)) return 1
    const pname = (boot.packs || [])[coord[0]]
    return mobileScaleMap[pname] || 1
  }

  const stage = new GLStage(canvasEl, { fetchAsset, packScale, width: vW, height: vH })
  const audio = new AudioMixer({ fetchAsset })

  wrapEl.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return
    const r = wrapEl.getBoundingClientRect()
    stage.mouseX = (e.clientX - r.left) / Math.max(1, r.width) - 0.5
    stage.mouseY = (e.clientY - r.top) / Math.max(1, r.height) - 0.5
  })

  let pauseTimer = 0
  let nwTimer = 0
  const clearTimers = () => { clearTimeout(pauseTimer); clearTimeout(nwTimer); pauseTimer = nwTimer = 0 }

  let screenUI = null
  let hud = null

  function persistQuickResume() {
    if (!eng || eng.inMainMenu || !eng.current || eng.current.type === "end") return
    try {
      const snap = eng.snapshot()
      localStorage.setItem(QR_KEY, stringifySnap({ ts: Date.now(), snap }))
    } catch {}
  }

  function clearQuickResume() {
    try { localStorage.removeItem(QR_KEY) } catch {}
  }

  const initLang = q.get("lang") || localStorage.getItem(LANG_KEY) || defaultLang

  const hasRu = boot.hasRu ?? Boolean(boot.ruCharNames && Object.keys(boot.ruCharNames).length)
  const hasTl = Array.isArray(boot.languages) && boot.languages.length > 0
  const eng = new BSEngine({
    boot,
    ui,
    stage,
    audio,
    lang: initLang,
    useMobileArt,
    fetchChunk: (cid) =>
      defaultChunk && cid === defaultChunk && preChunk
        ? Promise.resolve(preChunk)
        : fetchGzJson(`chunks/${cid}.json.gz`, defaultChunk && cid === defaultChunk && LOCAL_BOOT ? LOCAL_BOOT + `${defaultChunk}.json.gz` : null),
    fetchRuChunk: hasRu ? (cid) => fetchGzJson(`chunks/ru/${cid}.json.gz`) : null,
    fetchTlChunk: hasTl ? (rl, cid) => fetchGzJson(`chunks/tl_${rl}/${cid}.json.gz`) : null,
    onState: (st) => {
      clearTimers()
      if (!marks.firstFrame) mark("firstFrame")
      if (st?.type === "pause" && typeof st.dur === "number") {
        pauseTimer = setTimeout(() => eng.step(), Math.round(st.dur * 1000))
      } else if (st?.type === "say" && st.nw) {
        nwTimer = setTimeout(() => eng.step(), Math.round((st.waitSec || 0.35) * 1000))
      }
      if (st && !eng.inMainMenu) persistQuickResume()
      screenUI?.render()
      hud?.refresh()
    },
    onOverlayText: () => { screenUI?.render() },
    onScreen: () => { screenUI?.render() },
  })

  screenUI = new ScreenUI({
    root: screenRoot,
    engine: eng,
    ui,
    fetchAsset,
    localBootUrl: LOCAL_BOOT || "../rt/",
    mainMenuVideoUrl: mainMenuVideo ? new URL(mainMenuVideo, BSENG_HF).href : null,
    cursorTarget: wrapEl,
    onActionHook: (fn, args) => {
      audio.unlock()
      if (fn === "Start") clearQuickResume()
      if (fn === "Language") {
        const l = args[0] == null ? defaultLang : String(args[0])
        try { localStorage.setItem(LANG_KEY, l) } catch {}
      }
    },
  })

  const fitUI = () => {
    const r = wrapEl.getBoundingClientRect()
    screenUI.fitTo(r.width || innerWidth, r.height || innerHeight)
  }
  new ResizeObserver(fitUI).observe(wrapEl)
  window.addEventListener("resize", fitUI)
  fitUI()

  wrapEl.addEventListener("click", (e) => {
    audio.unlock()
    if (screenUI.inGameMenu() || eng.inMainMenu) return
    if (eng.activeScreens.has("disableclick")) return
    if (e.target.closest("button, a, input, [role=button], [role=slider], .bs-vp-scroll")) return
    if (eng.current?.type === "say" || eng.current?.type === "pause") {
      if (screenUI.finishTypewriter()) return
      screenUI.stopAuto()
      screenUI.stopSkip()
      eng.step()
    }
  })

  function snapshotDiag() {
    const mem = performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null
    return {
      build,
      game,
      title,
      screenSize: [vW, vH],
      art: useMobileArt ? "mobile" : "desktop",
      lang: eng.lang,
      inMainMenu: eng.inMainMenu,
      screen: eng.inMainMenu ? "main_menu" : screenUI.menuStack.slice(-1)[0] || eng.current?.type || "game",
      activeMenu: screenUI.menuStack,
      label: eng.current?.label || eng.activeChunkId || null,
      chunk: eng.activeChunkId,
      pc: eng.vm.s.pc,
      marks,
      vramMB: stage.vramMB(),
      jsHeapMB: mem,
      wasmMB: 0,
      engine: eng.stats,
      stage: stage.stats,
      audio: audio.stats || {},
      coreTrace: eng.coreTrace(),
      layout: { ...screenUI.layoutTrace },
      net: {
        bootOrigin: netStats.bootOrigin,
        reqs: netStats.chunkReq + netStats.rangeReq,
        chunkReq: netStats.chunkReq,
        chunkHits: netStats.chunkHits,
        rangeReq: netStats.rangeReq,
        rangeHits: netStats.rangeHits,
        bytes: netStats.bytes,
        transferKB: +(netStats.bytes / 1024).toFixed(1),
      },
      errors: netStats.errors.slice(-8),
    }
  }

  hud = new DiagnosticsHUD({
    rootEl: hudEl,
    build,
    game: title,
    getSnapshot: snapshotDiag,
    onMainMenu: () => screenUI.showMainMenu(),
    onFreshStart: () => { clearQuickResume(); location.href = location.pathname + "?fresh=1" },
  })

  const btnHud = document.getElementById("btn-hud")
  if (btnHud) btnHud.onclick = () => hud.toggle()
  const btnFs = document.getElementById("btn-fs")
  if (btnFs) {
    btnFs.onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {})
      else document.documentElement.requestFullscreen?.().catch(() => {})
    }
  }
  const rotDismiss = document.getElementById("rotate-dismiss")
  if (rotDismiss) rotDismiss.onclick = () => document.getElementById("rotate-hint")?.classList.remove("show")
  window.addEventListener("keydown", (e) => {
    if (e.key === "F12" || e.key === "\\") { e.preventDefault(); hud.toggle() }
  })

  // Boot sequence
  let resumed = false
  if (initialLabel) {
    if (initLang === "ru" && hasRu) await eng.ensureRuUi()
    await eng.start(initialLabel)
  } else if (resumeOk) {
    try {
      const raw = localStorage.getItem(QR_KEY)
      if (raw) {
        const saved = parseSnap(raw)
        if (saved?.snap?.current) {
          await eng.restore(saved.snap)
          if (eng.lang === "ru" && hasRu) await eng.ensureRuUi()
          resumed = true
          mark("quick-resume")
        }
      }
    } catch {}
  }
  if (!resumed && !initialLabel) {
    if (initLang === "ru" && hasRu) await eng.ensureRuUi()
    if (q.get("autostart") === "1" || !ui?.screens?.main_menu) {
      await eng.start(boot.startLabel || "start")
    } else {
      screenUI.showMainMenu()
    }
  }

  if (bootFill) bootFill.style.width = "100%"
  mark("interactive")
  if (bootBar) {
    bootBar.classList.add("done")
    setTimeout(() => { bootBar.style.display = "none" }, 280)
  }

  window.__bs = { eng, stage, audio, screenUI, hud, diag: snapshotDiag }
  return window.__bs
}
