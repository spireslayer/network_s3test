// General Ren'Py Screen Language 2 (SLScreen) + Style + Font + Action Runtime for bs_engine.
// Renders any compiled game's `ui.json` declaratively in exact 1920x1080 virtual coordinates
// (uniformly scaled to viewport), with zero game-specific hand-coded HTML layouts.
import { renderRichText, stripTags } from "./engine.mjs"
import { pyTruth } from "./py_rt.mjs"
import { layoutNode, resolvePos, flattenBoxes, defaultMeasureText } from "./layout.mjs"
import { planRenderPasses, rasterizeSubtreeToCanvas } from "./render_ir.mjs"

const V_W = 1920
const V_H = 1080
const MOVIE_WEB_MAX_BYTES = 25 * 1024 * 1024

const truth = pyTruth
const posPx = resolvePos

function outlinesToTextShadow(outlines) {
  if (!Array.isArray(outlines) || !outlines.length) return ""
  const parts = []
  for (const row of outlines) {
    if (!Array.isArray(row) || row.length < 2) continue
    const r = Math.max(1, Number(row[0]) || 1)
    const col = String(row[1] || "#000000")
    const ox = Number(row[2]) || 0
    const oy = Number(row[3]) || 0
    // Crisp 0px-blur circular stroke ring matching FreeType FT_Stroker (no muddy halo!)
    const steps = r >= 3 ? 16 : 8
    for (let i = 0; i < steps; i++) {
      const ang = (i * Math.PI * 2) / steps
      const dx = +(Math.cos(ang) * r + ox).toFixed(2)
      const dy = +(Math.sin(ang) * r + oy).toFixed(2)
      parts.push(`${dx}px ${dy}px 0px ${col}`)
    }
    if (r >= 2.5) {
      const r2 = r * 0.55
      for (let i = 0; i < 8; i++) {
        const ang = (i * Math.PI * 2) / 8
        const dx = +(Math.cos(ang) * r2 + ox).toFixed(2)
        const dy = +(Math.sin(ang) * r2 + oy).toFixed(2)
        parts.push(`${dx}px ${dy}px 0px ${col}`)
      }
    }
  }
  return parts.join(", ")
}

function isTransparentHex(c) {
  return typeof c === "string" && /^#[0-9a-fA-F]{6}00$/.test(c)
}

function formatSlotTime(ts) {
  if (!ts) return ""
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
    })
  } catch {
    return ""
  }
}

export class ScreenUI {
  constructor({ root, engine, ui, fetchAsset, localBootUrl = "./boot/", mainMenuVideoUrl = null, cursorTarget = null, onActionHook }) {
    this.root = root // Virtual resolution DOM container (from config.screen_width x screen_height)
    this.engine = engine
    this.ui = ui
    this.vW = Number(ui?.config?.screen_width || engine?.boot?.screenSize?.[0]) || V_W
    this.vH = Number(ui?.config?.screen_height || engine?.boot?.screenSize?.[1]) || V_H
    this.fetchAsset = fetchAsset
    this.localBootUrl = typeof location !== "undefined" ? new URL(localBootUrl, location.href).href : localBootUrl
    this.mainMenuVideoUrl = mainMenuVideoUrl
    this.cursorTarget = cursorTarget || root.parentElement || document.body
    this.onActionHook = onActionHook || (() => {})

    this.fontFamilies = new Map() // lowPath -> CSS family name
    this.fontLoading = new Set()
    this.loadedFonts = new Set()
    this.imgUrls = new Map() // lowPath -> blob URL (or null while loading)
    this.imgPromises = new Map()
    this.imgDims = new Map() // lowPath -> [w, h]
    this.cursorUrls = new Map() // cursorName -> CSS cursor string
    this._activeCursorKey = null
    this._uiWarmed = false
    this._activeTimers = new Map() // timerKey -> { id, screenName }

    this.menuStack = [] // e.g. ["main_menu"] or ["preferences"] or ["save"]
    this.screenVars = new Map() // screenName -> { varName: val } for SetScreenVariable
    this.transientScreens = new Map() // screenName -> scope for ShowTransient(...)
    this._mountedOnShow = new Set() // screenName already ran `on "show"` in current mount
    this._screenAnims = [] // active live ATL/transform DOM animations inside screens
    this._screenAnimRaf = 0
    this._tw = null // { pc, timer, el, fullText, done, resolveOpts }
    this.confirmModal = null // { message, yesAction, noAction }
    this.filePage = 1
    this.fileMode = "load" // "save" | "load"
    this.autoMode = false
    this.skipMode = false
    this.autoTimer = null
    this.skipTimer = null
    this.muted = false
    this.volumes = { music: 1.0, sound: 1.0, voice: 1.0 }
    this.autoForwardTime = 15
    this.hoveredChoiceIdx = -1
    this.toastMsg = null
    this.toastTimer = null
    this.keyBindings = []

    // Deterministic Layout Engine + Hybrid Render IR live telemetry & cache
    this.lastScreenIRs = new Map()
    this._measureCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null
    this._measureCtx = this._measureCanvas ? this._measureCanvas.getContext("2d") : null
    this.layoutTrace = {
      screensLaidOut: 0,
      boxesComputed: 0,
      placementCalls: 0,
      barrierPasses: 0,
      domAbsolutePasses: 0,
      webglPasses: 0,
    }

    // Clean base styles for the virtual 1920x1080 layer (matching Ren'Py FreeType grayscale AA, never bold)
    this.root.style.position = "absolute"
    this.root.style.left = "0"
    this.root.style.top = "0"
    this.root.style.width = this.vW + "px"
    this.root.style.height = this.vH + "px"
    this.root.style.transformOrigin = "0 0"
    this.root.style.pointerEvents = "none"
    this.root.style.userSelect = "none"
    this.root.style.overflow = "hidden"
    this.root.style.fontWeight = "400"
    this.root.style.fontSynthesis = "style"
    this.root.style.webkitFontSmoothing = "antialiased"
    this.root.style.MozOsxFontSmoothing = "grayscale"
    this.root.style.textRendering = "geometricPrecision"

    this._onKeyDown = (e) => this._handleKey(e)
    window.addEventListener("keydown", this._onKeyDown)

    this._preloadPrimaryFonts()
    this._syncCursor()
    setTimeout(() => this.warmUiAssets(), 180)
  }

  destroy() {
    window.removeEventListener("keydown", this._onKeyDown)
    this.stopAuto()
    this.stopSkip()
    this._stopTypewriter(false)
    if (this._screenAnimRaf) cancelAnimationFrame(this._screenAnimRaf)
    this._screenAnimRaf = 0
    for (const rec of this._activeTimers.values()) clearTimeout(rec.id)
    this._activeTimers.clear()
    for (const url of this.imgUrls.values()) {
      if (url) URL.revokeObjectURL(url)
    }
  }

  _stopTypewriter(fireDone = false) {
    if (this._tw?.timer) clearTimeout(this._tw.timer)
    if (fireDone && this._tw && !this._tw.done) {
      this._tw.done = true
      if (this._tw.el && this._tw.el.isConnected) {
        renderRichText(this._tw.el, this._tw.fullText, this._tw.resolveOpts)
      }
      this.engine.fireSayCallback?.("slow_done")
    }
    this._tw = null
  }

  isTypewriterRunning() {
    return !!(this._tw && !this._tw.done)
  }

  finishTypewriter() {
    if (!this.isTypewriterRunning()) return false
    this._stopTypewriter(true)
    return true
  }

  _startTypewriter(el, rawText, pc, resolveOpts) {
    // Strip {nw} and parse inline {w=N} / {p} / {fast} / {cps=N}
    const textCpsPref = Number(this.engine.vm?.s?.vars?.["preferences.text_cps"] ?? 0)
    const hasWaitTag = /\{w(?:=[0-9.]+)?\}|\{p(?:=[0-9.]+)?\}/.test(rawText)
    const hasCallback = !!this.engine._activeSayChar?.callback
    const wantsSlow = textCpsPref > 0 || hasWaitTag || hasCallback

    // If we already finished this exact PC (e.g. re-render on font load or hover), show full immediately!
    if (!wantsSlow || (this._tw && this._tw.pc === pc && this._tw.done)) {
      renderRichText(el, rawText, resolveOpts)
      if (hasCallback && (!this._tw || this._tw.pc !== pc)) {
        this._tw = { pc, timer: 0, el, fullText: rawText, done: true, resolveOpts }
        this.engine.fireSayCallback?.("slow_done")
      }
      return
    }

    // Build timeline segments of { text, pauseMs, cps }
    const baseCps = textCpsPref > 0 ? Math.max(15, textCpsPref) : 55
    const fullClean = rawText
    // Tokenize tags vs characters so Ren'Py tags like {i}, {color=...} never break mid-reveal
    const tokens = []
    let i = 0
    while (i < rawText.length) {
      if (rawText[i] === "{") {
        const close = rawText.indexOf("}", i)
        if (close > i) {
          const tag = rawText.slice(i, close + 1)
          const wm = /^\{(?:w|p)=([0-9.]+)\}$/.exec(tag)
          if (wm) {
            tokens.push({ pauseMs: Math.round(parseFloat(wm[1]) * 1000) })
          } else if (tag === "{w}" || tag === "{p}") {
            tokens.push({ pauseMs: 420 })
          } else if (tag === "{fast}") {
            tokens.push({ fast: true })
          } else {
            tokens.push({ tag })
          }
          i = close + 1
          continue
        }
      }
      tokens.push({ ch: rawText[i] })
      i++
    }

    if (this._tw?.timer) clearTimeout(this._tw.timer)
    const tw = { pc, timer: 0, el, fullText: fullClean, done: false, resolveOpts }
    this._tw = tw

    let idx = 0
    let acc = ""
    const stepMs = Math.max(16, Math.round(1000 / baseCps))
    const charsPerTick = Math.max(1, Math.round((baseCps * stepMs) / 1000))

    const tick = () => {
      if (this._tw !== tw || tw.done || !el.isConnected) return
      let emitted = 0
      let pauseMs = 0
      while (idx < tokens.length && emitted < charsPerTick) {
        const tok = tokens[idx++]
        if (tok.tag) {
          acc += tok.tag
        } else if (tok.pauseMs) {
          pauseMs = tok.pauseMs
          break
        } else if (tok.fast) {
          // Reveal everything before {fast} already accumulated; continue immediately
        } else if (tok.ch) {
          acc += tok.ch
          emitted++
        }
      }
      renderRichText(el, acc, resolveOpts)
      if (idx >= tokens.length) {
        tw.done = true
        this.engine.fireSayCallback?.("slow_done")
        return
      }
      tw.timer = setTimeout(tick, pauseMs > 0 ? pauseMs : stepMs)
    }
    tick()
  }

  fitTo(wrapW, wrapH) {
    const scale = Math.min(wrapW / this.vW, wrapH / this.vH)
    const ox = (wrapW - this.vW * scale) * 0.5
    const oy = (wrapH - this.vH * scale) * 0.5
    this.root.style.transform = `translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px) scale(${scale.toFixed(6)})`
  }

  _langKey() {
    return this.engine._toRenpyLang ? this.engine._toRenpyLang(this.engine.lang) : (this.engine.lang === "ru" ? "russian" : null)
  }

  _activeGui() {
    const base = this.ui.gui || {}
    const lang = this._langKey()
    const ov = lang ? this.ui.langOverrides?.[lang]?.gui : null
    return ov ? Object.assign({}, base, ov) : base
  }

  _activeConfig() {
    const base = this.ui.config || {}
    const lang = this._langKey()
    const ovScale = lang ? this.ui.langOverrides?.[lang]?.ftfont_scale : null
    if (!ovScale) return base
    return Object.assign({}, base, { ftfont_scale: Object.assign({}, base.ftfont_scale || {}, ovScale) })
  }

  _resolveStyle(name, stylePrefix = null, extra = null) {
    const baseStyles = this.ui.styles || {}
    const lang = this._langKey()
    const langStyles = lang ? this.ui.langOverrides?.[lang]?.styles || {} : {}
    const lookup = (sn) => {
      if (!sn) return null
      const a = baseStyles[sn]
      const b = langStyles[sn]
      if (!a && !b) return null
      return b ? Object.assign({}, a || {}, b) : a
    }
    const merged = Object.assign({}, lookup("default") || {})
    if (name && name !== "default") {
      Object.assign(merged, lookup(name) || {})
    }
    if (stylePrefix && name) {
      const prefName = `${stylePrefix}_${name}`
      const pHit = lookup(prefName)
      if (pHit) Object.assign(merged, pHit)
    } else if (stylePrefix && !name) {
      const pHit = lookup(stylePrefix)
      if (pHit) Object.assign(merged, pHit)
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) merged[k] = v
      }
    }
    return merged
  }

  _fontFamilyFor(fontPath) {
    if (!fontPath) return 'Georgia, "Times New Roman", serif'
    const low = String(fontPath).toLowerCase()
    if (this.fontFamilies.has(low)) return this.fontFamilies.get(low)
    if (low.includes("dejavusans")) {
      const fam = "BSFont_DejaVuSans"
      const fallback = `"${fam}", "DejaVu Sans", "Liberation Sans", sans-serif`
      this.fontFamilies.set(low, fallback)
      if (!this.fontLoading.has(low)) {
        this.fontLoading.add(low)
        const url = new URL("DejaVuSans.woff2", this.localBootUrl).href
        const ff = new FontFace(fam, `url("${url}") format("woff2")`, { weight: "400", style: "normal" })
        ff.load().then((loaded) => { document.fonts.add(loaded); this.loadedFonts.add(low); this.render() }).catch(() => { this.loadedFonts.add(low) })
      }
      return fallback
    }
    const coord = this.engine.findUiAsset(low) || this.engine.findUiAsset(fontPath)
    if (!coord) return 'Georgia, "Times New Roman", serif'
    const fam = "BSFont_" + low.replace(/[^a-z0-9]/gi, "_")
    const fallback = low.includes("amatic") || low.includes("dokdo")
      ? `"${fam}", Georgia, serif`
      : low.includes("sans")
        ? `"${fam}", "BSFont_DejaVuSans", sans-serif`
        : `"${fam}", Georgia, "Times New Roman", serif`
    this.fontFamilies.set(low, fallback)
    if (!this.fontLoading.has(low)) {
      this.fontLoading.add(low)
      const isVar = low.includes("variable")
      const desc = isVar ? { weight: "100 900", style: "normal" } : { weight: "400", style: "normal" }
      Promise.resolve(this.fetchAsset(coord))
        .then((blob) => blob.arrayBuffer())
        .then((buf) => {
          const ff = new FontFace(fam, buf, desc)
          return ff.load().then((loaded) => {
            document.fonts.add(loaded)
            this.loadedFonts.add(low)
            this.render()
          })
        })
        .catch(() => {
          this.loadedFonts.add(low)
        })
    }
    return fallback
  }

  _preloadPrimaryFonts() {
    const gui = this._activeGui()
    const primary = new Set()
    for (const k of ["text_font", "interface_text_font", "name_text_font", "system_font", "glyph_font"]) {
      if (gui[k]) primary.add(gui[k])
    }
    const styles = this.ui?.styles || {}
    for (const sn of ["default", "say_dialogue", "say_label", "button_text", "navigation_button_text", "main_menu_button_text"]) {
      if (styles[sn]?.font) primary.add(styles[sn].font)
    }
    for (const f of primary) this._fontFamilyFor(f)
    // Background-preload secondary fonts from styles & langOverrides during menu idle so custom fonts NEVER FOUC
    setTimeout(() => {
      const secondary = new Set()
      for (const st of Object.values(this.ui?.styles || {})) {
        if (st && typeof st.font === "string" && !primary.has(st.font)) secondary.add(st.font)
      }
      const lang = this._langKey()
      const lOv = lang ? this.ui?.langOverrides?.[lang] : null
      if (lOv?.gui) {
        for (const v of Object.values(lOv.gui)) {
          if (typeof v === "string" && /\.(ttf|otf|woff2?)$/i.test(v)) secondary.add(v)
        }
      }
      if (lOv?.styles) {
        for (const st of Object.values(lOv.styles)) {
          if (st && typeof st.font === "string") secondary.add(st.font)
        }
      }
      let n = 0
      for (const f of secondary) {
        if (n++ >= 12) break
        this._fontFamilyFor(f)
      }
    }, 500)
  }

  _collectScreenAssets(screenName, out = new Set(), visited = new Set()) {
    if (!screenName || visited.has(screenName)) return out
    visited.add(screenName)
    const scr = this.ui?.screens?.[screenName]
    if (!scr) return out
    const addMaybe = (tpl) => {
      if (!tpl) return
      if (typeof tpl === "string") {
        if (tpl.startsWith("#")) return
        for (const st of ["idle", "hover", "selected_idle"]) {
          const hit = this._resolveAutoImage(tpl, st)
          if (hit) out.add(hit)
        }
      } else if (tpl.__frame__) {
        addMaybe(tpl.__frame__)
      }
    }
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (!node) continue
        if (node.op === "use" && node.t) {
          this._collectScreenAssets(node.t, out, visited)
          if (node.c) walk(node.c)
        } else if (node.op === "if") {
          for (const [, body] of node.b || []) walk(body)
        } else if (node.op === "for" || node.op === "block") {
          walk(node.c)
        } else if (node.op === "disp") {
          const kw = node.kw || {}
          for (const k of ["background", "foreground", "auto", "idle", "hover", "selected_idle", "selected_hover"]) {
            const v = kw[k]
            if (Array.isArray(v) && v[0] === "lit" && typeof v[1] === "string") addMaybe(v[1])
          }
          if (node.k === "add" && Array.isArray(node.p?.[0]) && node.p[0][0] === "lit" && typeof node.p[0][1] === "string") {
            addMaybe(node.p[0][1])
          }
          const stName = (Array.isArray(kw.style) && kw.style[0] === "lit" ? kw.style[1] : null) || node.s
          if (stName && this.ui?.styles?.[stName]) {
            const st = this.ui.styles[stName]
            addMaybe(st.background)
            addMaybe(st.foreground)
          }
          if (node.c) walk(node.c)
        }
      }
    }
    walk(scr.c)
    return out
  }

  warmUiAssets() {
    if (this._uiWarmed) return
    this._uiWarmed = true
    const warm = new Set()
    // Automatically discover ALL UI textures, frames, sliders, scrollbars, and buttons from compiled styles & screens
    for (const st of Object.values(this.ui?.styles || {})) {
      if (!st || typeof st !== "object") continue
      for (const k of ["background", "foreground", "base_bar", "left_bar", "right_bar", "thumb"]) {
        const v = st[k]
        const tpl = typeof v === "string" ? v : v?.__frame__
        if (tpl && !tpl.startsWith("#")) {
          for (const state of ["idle", "hover", "selected_idle"]) {
            const hit = this._resolveAutoImage(tpl, state)
            if (hit) warm.add(hit)
          }
        }
      }
    }
    for (const sn of ["main_menu", "game_menu", "navigation", "quick_menu", "say", "choice", "preferences", "save", "load", "history", "confirm"]) {
      this._collectScreenAssets(sn, warm)
    }
    let count = 0
    for (const p of warm) {
      if (count++ >= 64) break
      this._getImgUrl(p, () => {})
    }
  }

  _syncCursor() {
    const mouseCfg = this.ui.config?.mouse
    if (!mouseCfg || typeof mouseCfg !== "object") return
    const key = String(this.engine.vm?.s?.vars?.["default_mouse"] || "default")
    if (key === this._activeCursorKey && this.cursorUrls.has(key)) return
    this._activeCursorKey = key
    const entry = mouseCfg[key] || mouseCfg["default"]
    if (!Array.isArray(entry) || !entry.length) return
    const [imgPath, hx = 0, hy = 0] = entry[0]
    if (!imgPath) return
    if (this.cursorUrls.has(key)) {
      this.cursorTarget.style.cursor = this.cursorUrls.get(key)
      return
    }
    const coord = this.engine.findUiAsset(imgPath)
    if (!coord) return
    Promise.resolve(this.fetchAsset(coord))
      .then((blob) => createImageBitmap(blob))
      .then((bmp) => {
        // Scale cursor cleanly to max 32x32 (browser CSS cursor spec limit on Windows/macOS)
        const scale = Math.min(1, 32 / Math.max(bmp.width, bmp.height))
        const w = Math.max(16, Math.round(bmp.width * scale))
        const h = Math.max(16, Math.round(bmp.height * scale))
        const cv = document.createElement("canvas")
        cv.width = w
        cv.height = h
        const ctx = cv.getContext("2d")
        ctx.drawImage(bmp, 0, 0, w, h)
        bmp.close?.()
        const css = `url("${cv.toDataURL("image/png")}") ${Math.round(hx * scale)} ${Math.round(hy * scale)}, auto`
        this.cursorUrls.set(key, css)
        if (this._activeCursorKey === key) this.cursorTarget.style.cursor = css
      })
      .catch(() => {})
  }

  _fontScaleFor(fontPath) {
    if (!fontPath) return 1
    const scales = this._activeConfig().ftfont_scale || {}
    if (scales[fontPath]) return scales[fontPath]
    const low = String(fontPath).toLowerCase()
    for (const [k, v] of Object.entries(scales)) {
      if (k.toLowerCase() === low) return v
    }
    return 1
  }

  _getImgUrl(path, onReady) {
    if (!path) return null
    const low = String(path).toLowerCase()
    if (this.imgUrls.has(low)) return this.imgUrls.get(low)
    const coord = this.engine.findUiAsset(low) || this.engine.findUiAsset(path)
    if (!coord) {
      this.imgUrls.set(low, "")
      return ""
    }
    this.imgUrls.set(low, null)
    if (!this.imgPromises.has(low)) {
      const p = Promise.resolve(this.fetchAsset(coord))
        .then(
          (blob) =>
            new Promise((resolve) => {
              const url = URL.createObjectURL(blob)
              this.imgUrls.set(low, url)
              // Measure natural pixel size & decode bitmap so modal backgrounds & hover icons never flash or squash
              const img = new Image()
              img.onload = () => {
                const scale = this.engine.stage?.packScale?.(coord) || 1
                this.imgDims.set(low, [img.naturalWidth * scale, img.naturalHeight * scale])
                if (onReady) onReady(url)
                else this.render()
                resolve(url)
              }
              img.onerror = () => resolve(url)
              img.src = url
            }),
        )
        .catch(() => {
          this.imgUrls.set(low, "")
          return ""
        })
      this.imgPromises.set(low, p)
    }
    return null
  }

  async _waitScreenAssets(screenName, maxMs = 150) {
    const assets = this._collectScreenAssets(screenName)
    if (!assets.size) return
    const pending = []
    for (const p of assets) {
      const low = String(p).toLowerCase()
      if (this.imgUrls.get(low)) continue
      this._getImgUrl(p, () => {})
      const pr = this.imgPromises.get(low)
      if (pr) pending.push(pr)
    }
    if (!pending.length) return
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((r) => setTimeout(r, maxMs)),
    ])
  }

  _resolveAutoImage(tpl, state = "idle") {
    if (!tpl) return null
    let list = null
    if (Array.isArray(tpl)) list = tpl
    else if (typeof tpl === "string" && tpl.startsWith("[") && tpl.endsWith("]")) {
      list = tpl.slice(1, -1).split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
    }
    if (list) {
      for (const item of list) {
        const hit = this._resolveAutoImage(item, state)
        if (hit) return hit
      }
      return null
    }
    // Exact Ren'Py [prefix_] search order: NEVER fall back idle -> "" when template has [prefix_]
    // (otherwise hover/generic background leaks onto idle buttons like Tiny Bunny's white brush!).
    const hasPrefix = tpl.includes("[prefix_]")
    const chain =
      state === "selected_hover"
        ? ["selected_hover", "selected_idle", "selected", "hover", "idle"]
        : state === "selected_idle"
          ? ["selected_idle", "selected", "idle"]
          : state === "hover"
            ? ["hover", "idle", ...(hasPrefix ? [] : [""])]
            : ["idle", ...(hasPrefix ? [] : [""])]
    for (const st of chain) {
      const cand = tpl.includes("%s")
        ? tpl.replace(/%s/g, st || "idle")
        : tpl.replace(/\[prefix_\]/g, st ? st + "_" : "")
      if (this.engine.findUiAsset(cand)) return cand
    }
    return null
  }

  showMainMenu() {
    this.stopAuto()
    this.stopSkip()
    this.confirmModal = null
    this.menuStack = ["main_menu"]
    this.engine.enterMainMenu()
    this._syncBackdrop()
    this.render()
  }

  async openScreen(name) {
    this.stopAuto()
    this.stopSkip()
    if (name === "save") this.fileMode = "save"
    else if (name === "load") this.fileMode = "load"
    if (name === "main_menu") {
      this.showMainMenu()
      return
    }
    // Decode modal background/overlay assets briefly before painting text so backgrounds never lag behind text
    await this._waitScreenAssets(name, 160)
    const idx = this.menuStack.indexOf(name)
    if (idx >= 0) this.menuStack.splice(idx, 1)
    this.menuStack.push(name)
    this._syncBackdrop()
    this.render()
  }

  closeTopScreen() {
    if (this.confirmModal) {
      this.confirmModal = null
      this.render()
      return
    }
    if (this.menuStack.length > 0) {
      const top = this.menuStack[this.menuStack.length - 1]
      if (top === "main_menu" && this.engine.inMainMenu) return
      this.menuStack.pop()
      this._syncBackdrop()
      this.render()
    }
  }

  toggleScreen(name) {
    const idx = this.menuStack.indexOf(name)
    if (idx >= 0) {
      this.menuStack.splice(idx, 1)
      this._syncBackdrop()
      this.render()
    } else {
      this.openScreen(name)
    }
  }

  inGameMenu() {
    return this.menuStack.length > 0 || !!this.confirmModal
  }

  _syncBackdrop() {
    const top = this.menuStack[this.menuStack.length - 1]
    if (top === "main_menu") {
      const items = []
      const staticCoord = this.engine.findUiAsset("images/menu/menu static.png") || this.engine.findUiAsset("menu static")
      const logoCoord = this.engine.findUiAsset("images/menu/logo_menu_pristine.png") || this.engine.findUiAsset("logo_menu_pristine")
      const distTf = this.ui.transforms?.distortion?.static || {}
      const flickerOn = this.engine.vm.s.vars["persistent.performance_mode"] !== true && this.engine.vm.s.vars["persistent.flickering"] !== false
      if (staticCoord) {
        items.push({
          kind: "image",
          coord: staticCoord,
          props: { xalign: 0.5, yalign: 0.5 },
          shader: flickerOn ? distTf.shader || "distortion_perlin" : null,
          uniforms: distTf,
          parallax: 0,
        })
      }
      if (flickerOn && this.mainMenuVideoUrl) {
        items.push({
          kind: "movie",
          url: this.mainMenuVideoUrl,
          loop: true,
          fillScreen: true,
          optional: true,
          props: { xalign: 0.5, yalign: 0.5 },
          shader: null,
          uniforms: {},
          parallax: 0,
        })
      }
      if (logoCoord) {
        items.push({
          kind: "image",
          coord: logoCoord,
          props: { xalign: 0.5, yalign: 0.5 },
          shader: null,
          uniforms: {},
          parallax: 0,
        })
      }
      this.engine.backdropOverride = items.length ? items : null
    } else if (top === "language_select_menu") {
      const bgCoord = this.engine.findUiAsset("images/_sprites/special/farback quiet p.png")
      const distTf = this.ui.transforms?.distortion?.static || {}
      this.engine.backdropOverride = bgCoord
        ? [{ kind: "image", coord: bgCoord, props: { xalign: 0.5, yalign: 0.5 }, shader: distTf.shader || "distortion_perlin", uniforms: distTf, parallax: 0 }]
        : [{ kind: "solid", color: "#0b0a0a", props: {} }]
    } else if (top && top !== "say" && top !== "choice" && this.engine.inMainMenu) {
      // Keep main_menu backdrop behind preferences/load when opened from main_menu
      const staticCoord = this.engine.findUiAsset("images/menu/menu static.png")
      this.engine.backdropOverride = staticCoord
        ? [{ kind: "image", coord: staticCoord, props: { xalign: 0.5, yalign: 0.5 }, shader: null, uniforms: {}, parallax: 0 }]
        : null
    } else {
      this.engine.backdropOverride = null
    }
  }

  showToast(msg, ms = 2200) {
    this.toastMsg = msg
    clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastMsg = null
      this.render()
    }, ms)
    this.render()
  }

  toggleAuto() {
    if (this.autoMode) this.stopAuto()
    else {
      this.stopSkip()
      this.autoMode = true
      this._scheduleAuto()
      this.render()
    }
  }

  stopAuto() {
    this.autoMode = false
    clearTimeout(this.autoTimer)
    this.autoTimer = null
  }

  _scheduleAuto() {
    clearTimeout(this.autoTimer)
    if (!this.autoMode || this.inGameMenu()) return
    const cur = this.engine.current
    if (!cur || cur.type !== "say") {
      this.stopAuto()
      this.render()
      return
    }
    const ms = Math.max(900, Math.min(8000, this.autoForwardTime * 220))
    this.autoTimer = setTimeout(async () => {
      if (!this.autoMode || this.inGameMenu()) return
      if (this.engine.current?.type === "say") {
        await this.engine.step()
        this._scheduleAuto()
      } else {
        this.stopAuto()
        this.render()
      }
    }, ms)
  }

  toggleSkip() {
    if (this.skipMode) this.stopSkip()
    else {
      this.stopAuto()
      this.skipMode = true
      this._scheduleSkip()
      this.render()
    }
  }

  stopSkip() {
    this.skipMode = false
    clearTimeout(this.skipTimer)
    this.skipTimer = null
  }

  _scheduleSkip() {
    clearTimeout(this.skipTimer)
    if (!this.skipMode || this.inGameMenu()) return
    const cur = this.engine.current
    if (!cur || cur.type === "menu" || cur.type === "end") {
      this.stopSkip()
      this.render()
      return
    }
    this.skipTimer = setTimeout(async () => {
      if (!this.skipMode || this.inGameMenu()) return
      if (this.engine.current?.type === "say" || this.engine.current?.type === "pause") {
        await this.engine.step()
        this._scheduleSkip()
      } else {
        this.stopSkip()
        this.render()
      }
    }, 65)
  }

  // ---------- Expression & Action Evaluator for Compiled SLScreen AST ----------

  _eval(expr, scope) {
    if (expr === null || expr === undefined) return null
    if (!Array.isArray(expr)) return expr
    const op = expr[0]
    switch (op) {
      case "lit": return expr[1]
      case "var": return this._readVar(expr[1], scope)
      case "attr": {
        const obj = this._eval(expr[1], scope)
        return obj != null ? obj[expr[2]] : null
      }
      case "idx": {
        const obj = this._eval(expr[1], scope)
        const k = this._eval(expr[2], scope)
        if (obj == null) return null
        if (k === null && Object.prototype.hasOwnProperty.call(obj, "__none__")) return obj["__none__"]
        return obj[k]
      }
      case "list": return expr[1].map((e) => this._eval(e, scope))
      case "dict": {
        const o = {}
        for (const [k, v] of expr[1]) o[this._eval(k, scope)] = this._eval(v, scope)
        return o
      }
      case "not": return !truth(this._eval(expr[1], scope))
      case "neg": return -Number(this._eval(expr[1], scope) || 0)
      case "pos": return +Number(this._eval(expr[1], scope) || 0)
      case "bin": {
        const a = this._eval(expr[2], scope)
        const b = this._eval(expr[3], scope)
        switch (expr[1]) {
          case "+": return typeof a === "string" || typeof b === "string" ? String(a ?? "") + String(b ?? "") : Number(a || 0) + Number(b || 0)
          case "-": return Number(a || 0) - Number(b || 0)
          case "*": return Number(a || 0) * Number(b || 0)
          case "/": return Number(b) ? Number(a || 0) / Number(b) : 0
          case "//": return Number(b) ? Math.floor(Number(a || 0) / Number(b)) : 0
          case "%": return Number(b) ? Number(a || 0) % Number(b) : 0
        }
        return null
      }
      case "and": {
        let last = true
        for (const e of expr[1]) {
          last = this._eval(e, scope)
          if (!truth(last)) return last
        }
        return last
      }
      case "or": {
        let last = false
        for (const e of expr[1]) {
          last = this._eval(e, scope)
          if (truth(last)) return last
        }
        return last
      }
      case "cmp": {
        const ops = expr[1]
        const vals = expr[2].map((e) => this._eval(e, scope))
        for (let i = 0; i < ops.length; i++) {
          const a = vals[i], b = vals[i + 1], c = ops[i]
          let ok = false
          if (c === "==") ok = a === b
          else if (c === "!=") ok = a !== b
          else if (c === "<") ok = a < b
          else if (c === "<=") ok = a <= b
          else if (c === ">") ok = a > b
          else if (c === ">=") ok = a >= b
          else if (c === "in") ok = Array.isArray(b) ? b.includes(a) : typeof b === "string" ? b.includes(String(a)) : !!(b && a in b)
          else if (c === "not_in") ok = !(Array.isArray(b) ? b.includes(a) : typeof b === "string" ? b.includes(String(a)) : !!(b && a in b))
          if (!ok) return false
        }
        return true
      }
      case "ifexp": return truth(this._eval(expr[1], scope)) ? this._eval(expr[2], scope) : this._eval(expr[3], scope)
      case "fstr": return expr[1].map((e) => String(this._eval(e, scope) ?? "")).join("")
      case "call": return this._evalCall(expr[1], expr[2] || [], expr[3] || {}, scope)
      case "call_expr": return { __action__: "noop" }
      case "raw": return null
    }
    return null
  }

  _readVar(name, scope) {
    if (scope && Object.prototype.hasOwnProperty.call(scope, name)) return scope[name]
    if (name === "True") return true
    if (name === "False") return false
    if (name === "None") return null
    if (name === "main_menu") return this.engine.inMainMenu
    if (name === "_in_replay") return false
    if (name === "quick_menu") return this.engine.vm.s.vars["quick_menu"] !== false
    if (name === "_history_list") return this.engine.backlog.map((h) => ({ who: h.who ? this.engine.localizeWho(h.who) : null, what: this.engine.localizeSayRaw(h.pc, h.rawWhat) }))
    if (name === "renpy.newest_slot") {
      const keys = Object.keys(this.engine.saveSlots)
      return keys.length ? keys[0] : null
    }
    if (name === "_preferences.language" || name === "preferences.language") return this._langKey()
    if (name.startsWith("gui.")) {
      const k = name.slice(4)
      const g = this._activeGui()
      return g[k] ?? null
    }
    if (name.startsWith("config.")) {
      const k = name.slice(7)
      const c = this._activeConfig()
      if (k in c) return c[k]
      if (k === "has_autosave" || k === "has_quicksave" || k === "has_music" || k === "has_sound" || k === "has_voice") return true
      return null
    }
    // Check dot-paths in scope first (e.g. i.caption, h.who)
    const dot = name.indexOf(".")
    if (dot > 0 && scope && Object.prototype.hasOwnProperty.call(scope, name.slice(0, dot))) {
      let cur = scope[name.slice(0, dot)]
      for (const part of name.slice(dot + 1).split(".")) {
        cur = cur != null ? cur[part] : null
      }
      return cur
    }
    if (name in this.engine.vm.s.vars) return this.engine.vm.s.vars[name]
    if (name in (this.engine.boot.defaults || {})) return this.engine.boot.defaults[name]
    if (this.engine.boot.transforms?.[name] || this.ui?.transforms?.[name]) return { __transform__: name }
    return null
  }

  _evalCall(fname, rawArgs, rawKw, scope) {
    const evalArgs = () => rawArgs.map((a) => this._eval(a, scope))
    const evalKw = () => {
      const o = {}
      for (const [k, v] of Object.entries(rawKw)) o[k] = this._eval(v, scope)
      return o
    }
    if (fname === "_" || fname === "__") {
      const [s] = evalArgs()
      return this.engine.localizeUi(s)
    }
    if (fname === "renpy.variant") {
      const [v] = evalArgs()
      if (v === "web") return true
      if (v === "mobile" || v === "touch" || v === "small") return navigator.maxTouchPoints > 0 && window.innerWidth < 960
      if (v === "pc") return false // Hide Steam/Discord/Quit desktop buttons on web
      if (v === "console" || v === "steam_deck" || v === "console_nintendo_switch") return false
      return false
    }
    if (fname === "renpy.get_screen") {
      const [n] = evalArgs()
      return this.menuStack.includes(n)
    }
    if (fname === "renpy.filter_text_tags") {
      const [s] = evalArgs()
      return stripTags(s || "")
    }
    if (fname === "enumerate") {
      const [arr] = evalArgs()
      return Array.isArray(arr) ? arr.map((item, idx) => [idx, item]) : []
    }
    if (fname === "range") {
      const a = evalArgs()
      const start = a.length >= 2 ? Number(a[0]) : 0
      const end = a.length >= 2 ? Number(a[1]) : Number(a[0] || 0)
      const out = []
      for (let i = start; i < end; i++) out.push(i)
      return out
    }
    if (fname === "len") {
      const [x] = evalArgs()
      return x ? x.length || 0 : 0
    }
    if (fname === "str") return String(evalArgs()[0] ?? "")
    if (fname === "int") return parseInt(evalArgs()[0] ?? 0, 10) || 0
    if (fname === "GamepadExists") return false
    if (fname === "Movie") return { __movie__: evalKw() }
    if (fname === "Null") return { __null__: evalKw() }
    if (fname === "SideImage") return null
    if (fname === "ui.adjustment") return { __adj__: true, scrollEl: null }
    if (fname === "FilePageNameInputValue") {
      const kw = evalKw()
      return { __pageName__: true, pattern: kw.pattern || "Page {}", auto: kw.auto || "Automatic saves", quick: kw.quick || "Quick saves" }
    }
    if (fname === "FileScreenshot") {
      const [slot] = evalArgs()
      const key = `${this.filePage}-${slot}`
      return { __screenshot__: this.engine.saveSlots[key]?.thumb || null }
    }
    if (fname === "FileTime") {
      const [slot] = evalArgs()
      const kw = evalKw()
      const key = `${this.filePage}-${slot}`
      const rec = this.engine.saveSlots[key]
      return rec?.ts ? formatSlotTime(rec.ts) : kw.empty || this.engine.localizeUi("empty slot")
    }
    if (fname === "FileSaveName") {
      const [slot] = evalArgs()
      const key = `${this.filePage}-${slot}`
      return this.engine.saveSlots[key]?.desc || ""
    }
    // Dispatch game-defined `init python` helper functions (pyIrFunctions OR lowered scan.py functions!)
    if (this.engine?.boot?.pyIrFunctions?.[fname] && this.engine.vm?.pyExec) {
      try {
        return this.engine.vm.pyExec.callFunc(fname, evalArgs(), evalKw())
      } catch {
        return false
      }
    }
    if (this.engine?.boot?.functions?.[fname] && this.engine.vm?.call) {
      try {
        return this.engine.vm.call(fname, evalArgs())
      } catch {
        return false
      }
    }
    // Screen Actions (returned as declarative descriptors and executed on click/event)
    return { __action__: fname, args: evalArgs(), kw: evalKw() }
  }

  _isActionSelected(act) {
    if (!act) return false
    if (Array.isArray(act)) return act.some((a) => this._isActionSelected(a))
    if (typeof act !== "object" || !act.__action__) return false
    const { __action__: fn, args = [] } = act
    if (fn === "InvertSelected") return !this._isActionSelected(args[0])
    if (fn === "Preference") {
      const [k, v] = args
      if (k === "auto-forward") return this.autoMode
      if (k === "all mute") return this.muted
      if (k === "display") return v === "fullscreen" ? !!document.fullscreenElement : !document.fullscreenElement
      if (k === "skip") return !!this.engine.vm.s.vars["preferences.skip_unseen"]
      if (k === "after choices") return !!this.engine.vm.s.vars["preferences.skip_after_choices"]
      if (k === "transitions") return this.engine.vm.s.vars["preferences.transitions"] !== 0
    }
    if (fn === "Skip") return this.skipMode
    if (fn === "Language") {
      const cur = this._langKey()
      return (args[0] || null) === cur
    }
    if (fn === "ShowMenu") return this.menuStack[this.menuStack.length - 1] === args[0]
    if (fn === "FilePage") return String(this.filePage) === String(args[0])
    if (fn === "SetVariable") return this.engine.vm.s.vars[args[0]] === args[1]
    if (fn === "SetScreenVariable") {
      const top = this.menuStack[this.menuStack.length - 1]
      const sv = top ? this.screenVars.get(top) : null
      return sv ? sv[args[0]] === args[1] : args[1] === "keyboard"
    }
    return false
  }

  async _runAction(act) {
    if (!act) return
    if (Array.isArray(act)) {
      for (const a of act) await this._runAction(a)
      return
    }
    if (typeof act === "function") {
      await act()
      return
    }
    if (typeof act !== "object" || !act.__action__) return
    const { __action__: fn, args = [], kw = {} } = act
    this.onActionHook(fn, args, kw)

    switch (fn) {
      case "Start":
        this.menuStack = []
        this.confirmModal = null
        await this.engine.newGame(args[0] || null)
        this._syncBackdrop()
        this.render()
        return
      case "Continue": {
        const newest = this.engine._buildHost()["renpy.newest_slot"]([""])
        if (newest && this.engine.saveSlots[newest]) {
          this.menuStack = []
          this.confirmModal = null
          this.engine.inMainMenu = false
          await this.engine.loadSlot(newest)
          this._syncBackdrop()
          this.render()
        } else {
          await this._runAction({ __action__: "Start", args: [] })
        }
        return
      }
      case "ShowMenu": {
        const target = args[0] || "save"
        if (target === "gallery") {
          this.showToast("Memories gallery unlocks after completing routes.")
          return
        }
        this.openScreen(target)
        return
      }
      case "Return":
        if (this.engine.current?.type === "call_screen" && !this.menuStack.length && !this.confirmModal) {
          await this.engine.finishCallScreen(args[0] ?? null)
          this.render()
        } else {
          this.closeTopScreen()
        }
        return
      case "Jump": {
        const target = args[0]
        if (target && Object.hasOwn(this.engine.boot.labels, target)) {
          this.menuStack = []
          this.confirmModal = null
          this.engine.inMainMenu = false
          this.engine.activeScreens.clear()
          await this.engine.start(target)
          this._syncBackdrop()
          this.render()
        }
        return
      }
      case "Show":
        if (args[0] || kw.screen) this.openScreen(args[0] || kw.screen)
        return
      case "ShowTransient": {
        const nm = args[0] || kw.screen
        if (nm && this.ui.screens?.[nm]) {
          this.transientScreens.set(nm, Object.assign({}, kw))
          this.render()
        }
        return
      }
      case "Hide":
        if (args[0] || kw.screen) {
          const nm = args[0] || kw.screen
          const idx = this.menuStack.indexOf(nm)
          if (idx >= 0) this.menuStack.splice(idx, 1)
          if (this.engine.activeScreens.has(nm)) this.engine.activeScreens.delete(nm)
          if (this.transientScreens.has(nm)) this.transientScreens.delete(nm)
          this._mountedOnShow.delete(nm)
          this._syncBackdrop()
          this.render()
        }
        return
      case "ToggleScreen": {
        const nm = args[0]
        if (nm === "_accessibility") {
          this.openScreen("preferences")
          return
        }
        if (nm) this.toggleScreen(nm)
        return
      }
      case "MainMenu":
        if (kw.confirm === false) {
          this.showMainMenu()
        } else {
          this.confirmModal = {
            message: "Are you sure you want to return to the main menu?\nThis will lose unsaved progress.",
            yesAction: () => {
              this.confirmModal = null
              this.showMainMenu()
            },
            noAction: () => {
              this.confirmModal = null
              this.render()
            },
          }
          this.render()
        }
        return
      case "Confirm":
        this.confirmModal = {
          message: args[0] || kw.message || "Are you sure?",
          yesAction: kw.yes || args[1],
          noAction: kw.no || args[2] || (() => { this.confirmModal = null; this.render() }),
        }
        this.render()
        return
      case "Rollback":
        this.stopAuto()
        this.stopSkip()
        this.engine.rollback()
        this.render()
        return
      case "Skip":
        this.toggleSkip()
        return
      case "Preference": {
        const [k, v] = args
        if (k === "auto-forward") this.toggleAuto()
        else if (k === "display") {
          if (v === "fullscreen" && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {})
          else if (v === "window" && document.fullscreenElement) document.exitFullscreen?.().catch(() => {})
        } else if (k === "all mute") {
          this.muted = !this.muted
          this._applyVolumes()
        } else if (k === "skip") {
          this.engine.vm.s.vars["preferences.skip_unseen"] = !this.engine.vm.s.vars["preferences.skip_unseen"]
        } else if (k === "after choices") {
          this.engine.vm.s.vars["preferences.skip_after_choices"] = !this.engine.vm.s.vars["preferences.skip_after_choices"]
        } else if (k === "transitions") {
          this.engine.vm.s.vars["preferences.transitions"] = this.engine.vm.s.vars["preferences.transitions"] === 0 ? 2 : 0
        }
        this.render()
        return
      }
      case "InvertSelected":
        await this._runAction(args[0])
        return
      case "Language": {
        const lang = args[0] ?? null
        this.transientScreens.clear()
        this._mountedOnShow.clear()
        await this.engine.setLang(lang)
        this._preloadPrimaryFonts()
        this.render()
        return
      }
      case "SetVariable": {
        const [k, v] = args
        if (k) this.engine.vm.s.vars[k] = v
        if (k === "persistent.performance_mode" || k === "persistent.flickering") this._syncBackdrop()
        this.render()
        return
      }
      case "SetScreenVariable": {
        const [k, v] = args
        const top =
          this.menuStack[this.menuStack.length - 1] ||
          (this.engine.current?.type === "call_screen" ? this.engine.current.screen : null) ||
          [...this.engine.activeScreens.keys()].slice(-1)[0]
        if (top && k) {
          if (!this.screenVars.has(top)) this.screenVars.set(top, {})
          this.screenVars.get(top)[k] = v
          this.render()
        }
        return
      }
      case "ToggleVariable": {
        const [k] = args
        if (k) this.engine.vm.s.vars[k] = !this.engine.vm.s.vars[k]
        this.render()
        return
      }
      case "FilePage":
        this.filePage = args[0] ?? 1
        this.render()
        return
      case "FilePageNext":
        this.filePage = typeof this.filePage === "number" ? Math.min(kw.max || 9, this.filePage + 1) : 1
        this.render()
        return
      case "FilePagePrevious":
        this.filePage = typeof this.filePage === "number" ? Math.max(1, this.filePage - 1) : 1
        this.render()
        return
      case "FileAction": {
        const slot = args[0]
        const key = `${this.filePage}-${slot}`
        if (this.fileMode === "save") {
          const doSave = () => {
            this.engine.saveSlot(key)
            this.confirmModal = null
            this.showToast(this.engine.lang === "ru" ? `Сохранено в слот ${key}` : `Saved slot ${key}`)
            this.render()
          }
          if (this.engine.saveSlots[key]) {
            this.confirmModal = {
              message: "Are you sure you want to overwrite your save?",
              yesAction: doSave,
              noAction: () => { this.confirmModal = null; this.render() },
            }
            this.render()
          } else {
            doSave()
          }
        } else {
          if (this.engine.saveSlots[key]) {
            this.menuStack = []
            this.confirmModal = null
            this.engine.inMainMenu = false
            await this.engine.loadSlot(key)
            this._syncBackdrop()
            this.render()
          }
        }
        return
      }
      case "FileDelete": {
        const key = `${this.filePage}-${args[0]}`
        if (this.engine.saveSlots[key]) {
          delete this.engine.saveSlots[key]
          this.engine._persistSaveIndex()
          this.render()
        }
        return
      }
      case "OpenURL":
        if (args[0]) window.open(args[0], "_blank", "noopener")
        return
      case "ChoicePick": {
        const slot = args[0]
        this.stopAuto()
        this.stopSkip()
        this.hoveredChoiceIdx = -1
        await this.engine.step(slot)
        this.render()
        return
      }
      case "ScrollViewport": {
        const [adj, dir] = args
        if (adj?.scrollEl) {
          adj.scrollEl.scrollBy({ top: dir === "up" ? -80 : 80, behavior: "smooth" })
        }
        return
      }
      case "Play":
      case "Stop":
      case "PauseAudio":
      case "Function":
      case "NullAction":
      case "Quit":
        return
    }
  }

  _applyVolumes() {
    const m = this.muted ? 0 : 1
    this.engine.audio?.setVolume("music", this.volumes.music * m, 0)
    this.engine.audio?.setVolume("sound", this.volumes.sound * m, 0)
    this.engine.audio?.setVolume("voice", this.volumes.voice * m, 0)
  }

  _handleKey(e) {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return
    if (e.key === "Escape") {
      e.preventDefault()
      if (this.inGameMenu()) this.closeTopScreen()
      else if (!this.engine.inMainMenu) {
        const qm = this.ui?.screens?.quick_menu
        this.openScreen(qm && (qm.modal?.[1] || qm.tag === "menu") ? "quick_menu" : "preferences")
      }
      return
    }
    if (this.inGameMenu()) return
    if (e.key === " " || e.key === "Enter") {
      if (this.engine.current?.type === "say" || this.engine.current?.type === "pause") {
        e.preventDefault()
        if (this.finishTypewriter()) return
        this.stopAuto()
        this.stopSkip()
        this.engine.step()
      }
    } else if (e.key === "Backspace") {
      e.preventDefault()
      this.engine.rollback()
    } else if (e.key === "j" || e.key === "J") {
      e.preventDefault()
      this.openScreen("history")
    }
  }

  // ---------- Styling & Layout Helpers (Virtual 1920x1080 Pixels) ----------

  _applyPlacement(el, st, parentLayout) {
    // Guard Ren'Py Window xsize vs horizontal padding (e.g. Roadwarden choice_button xsize=200, padding=150):
    // CSS border-box would crush content width to 0px if paddingL + paddingR >= xsize!
    const padL = Number(st.left_padding ?? st.xpadding ?? (Array.isArray(st.padding) ? st.padding[0] : st.padding) ?? 0)
    const padR = Number(st.right_padding ?? st.xpadding ?? (Array.isArray(st.padding) ? st.padding[2] : st.padding) ?? 0)
    const xsizePx = st.xsize != null ? posPx(st.xsize, this.vW) : null
    if (xsizePx != null) {
      if (padL + padR >= xsizePx - 16) {
        el.style.minWidth = xsizePx + "px"
        el.style.width = "auto"
      } else {
        el.style.width = xsizePx + "px"
      }
    }
    if (st.ysize != null) el.style.height = posPx(st.ysize, this.vH) + "px"
    if (st.xysize && Array.isArray(st.xysize)) {
      el.style.width = posPx(st.xysize[0], this.vW) + "px"
      el.style.height = posPx(st.xysize[1], this.vH) + "px"
    }
    if (st.xmaximum != null) el.style.maxWidth = posPx(st.xmaximum, this.vW) + "px"
    if (st.ymaximum != null) el.style.maxHeight = posPx(st.ymaximum, this.vH) + "px"
    if (st.xminimum != null && st.xminimum > 0 && xsizePx == null) el.style.minWidth = posPx(st.xminimum, this.vW) + "px"
    if (st.yminimum != null && st.yminimum > 0 && st.ysize == null) el.style.minHeight = posPx(st.yminimum, this.vH) + "px"
    if (st.min_width != null && st.min_width > 0 && !(st.xminimum > 0) && xsizePx == null) el.style.minWidth = posPx(st.min_width, this.vW) + "px"
    if (st.xfill) el.style.width = "100%"
    if (st.yfill) el.style.height = "100%"
    if (Array.isArray(st.padding)) {
      const [l, t, r, b] = st.padding
      el.style.padding = `${t || 0}px ${r || 0}px ${b || 0}px ${l || 0}px`
    } else if (typeof st.padding === "number") {
      el.style.padding = st.padding + "px"
    }
    if (st.xpadding != null) { el.style.paddingLeft = st.xpadding + "px"; el.style.paddingRight = st.xpadding + "px" }
    if (st.ypadding != null) { el.style.paddingTop = st.ypadding + "px"; el.style.paddingBottom = st.ypadding + "px" }
    if (st.left_padding != null) el.style.paddingLeft = st.left_padding + "px"
    if (st.right_padding != null) el.style.paddingRight = st.right_padding + "px"
    if (st.top_padding != null) el.style.paddingTop = st.top_padding + "px"
    if (st.bottom_padding != null) el.style.paddingBottom = st.bottom_padding + "px"
    if (st.xmargin != null) { el.style.marginLeft = st.xmargin + "px"; el.style.marginRight = st.xmargin + "px" }
    if (st.ymargin != null) { el.style.marginTop = st.ymargin + "px"; el.style.marginBottom = st.ymargin + "px" }
    if (st.left_margin != null) el.style.marginLeft = st.left_margin + "px"
    if (st.right_margin != null) el.style.marginRight = st.right_margin + "px"
    if (st.top_margin != null) el.style.marginTop = st.top_margin + "px"
    if (st.bottom_margin != null) el.style.marginBottom = st.bottom_margin + "px"

    this.layoutTrace.placementCalls++
    // Unpack Ren'Py shorthand tuples: pos=(x, y), anchor=(ax, ay), align=(ax, ay)
    const stXpos = st.xpos ?? (Array.isArray(st.pos) ? st.pos[0] : null)
    const stYpos = st.ypos ?? (Array.isArray(st.pos) ? st.pos[1] : null)
    const stXanchor = st.xanchor ?? (Array.isArray(st.anchor) ? st.anchor[0] : null)
    const stYanchor = st.yanchor ?? (Array.isArray(st.anchor) ? st.anchor[1] : null)
    const hasPos = stXpos != null || stYpos != null || st.xalign != null || st.yalign != null || Array.isArray(st.align)
    if (parentLayout === "viewport") {
      // Ren'Py Viewport places its direct child at (0, 0) of the scrollable area, ignoring xpos/ypos.
      el.style.position = "relative"
      el.style.width = "100%"
    } else if (parentLayout === "fixed" || parentLayout === "screen" || parentLayout === "window") {
      el.style.position = "absolute"
      const xalign = st.xalign ?? (Array.isArray(st.align) ? st.align[0] : null)
      const yalign = st.yalign ?? (Array.isArray(st.align) ? st.align[1] : null)
      const xanchor = stXanchor ?? xalign ?? 0
      const yanchor = stYanchor ?? yalign ?? 0
      const hasX = stXpos != null || xalign != null
      const hasY = stYpos != null || yalign != null

      let tx = 0
      let ty = 0
      if (hasX) {
        const xp = stXpos != null ? stXpos : xalign
        if (Math.abs(xp) <= 1.0 && xp !== 0) el.style.left = (xp * 100).toFixed(4) + "%"
        else el.style.left = xp + "px"
        tx = -(xanchor * 100)
      } else {
        el.style.left = "0px"
      }
      if (hasY) {
        const yp = stYpos != null ? stYpos : yalign
        if (Math.abs(yp) <= 1.0 && yp !== 0) el.style.top = (yp * 100).toFixed(4) + "%"
        else el.style.top = yp + "px"
        ty = -(yanchor * 100)
      } else {
        el.style.top = "0px"
      }
      const ox = Number(st.xoffset) || 0
      const oy = Number(st.yoffset) || 0
      if (tx !== 0 || ty !== 0 || ox !== 0 || oy !== 0) {
        el.style.transform = `translate(${tx}%, ${ty}%) translate(${ox}px, ${oy}px)`
      }
    } else if (parentLayout === "vbox") {
      if (st.xpos != null && Math.abs(st.xpos) > 1 && st.xalign != null) {
        // Exact Ren'Py MultiBox(vertical) + place(): left/top offset visual placement without inflating next sibling's y!
        el.style.position = "relative"
        el.style.left = st.xpos + "px"
        el.style.alignSelf = "flex-start"
        const tx = -(st.xalign * 100)
        el.style.transform = `translate(${tx}%, 0%) translate(${st.xoffset || 0}px, ${st.yoffset || 0}px)`
      } else {
        if (st.xalign != null) {
          el.style.alignSelf = st.xalign <= 0.1 ? "flex-start" : st.xalign >= 0.9 ? "flex-end" : "center"
        }
        if (st.xpos != null && Math.abs(st.xpos) > 1) { el.style.position = "relative"; el.style.left = st.xpos + "px" }
        if (st.xoffset || st.yoffset) el.style.transform = `translate(${st.xoffset || 0}px, ${st.yoffset || 0}px)`
      }
      if (st.ypos != null && Math.abs(st.ypos) > 1) {
        el.style.position = "relative"
        el.style.top = st.ypos + "px"
      }
    } else if (parentLayout === "hbox") {
      if (st.yalign != null) {
        el.style.alignSelf = st.yalign <= 0.1 ? "flex-start" : st.yalign >= 0.9 ? "flex-end" : "center"
      }
      if (hasPos && st.xoffset) el.style.marginLeft = st.xoffset + "px"
    }
  }

  _applyTextStyle(el, st) {
    const fontPath = st.font || this._activeGui().text_font
    el.style.fontFamily = this._fontFamilyFor(fontPath)
    // Prevent FOUC when a custom character font (e.g. EastSeaDokdo) is still decoding:
    // keep invisible briefly until FontFace resolves (250ms max safety reveal).
    const lowFont = fontPath ? String(fontPath).toLowerCase() : ""
    if (lowFont && this.fontLoading.has(lowFont) && !this.loadedFonts.has(lowFont)) {
      el.style.opacity = "0"
      setTimeout(() => {
        if (el.isConnected) el.style.opacity = ""
      }, 260)
    }
    const scale = this._fontScaleFor(fontPath)
    const size = Math.round((Number(st.size) || 36) * scale)
    el.style.fontSize = size + "px"
    el.style.fontWeight = st.bold ? "700" : "400"
    el.style.fontVariationSettings = st.bold ? '"wght" 700, "wdth" 100' : '"wght" 400, "wdth" 100'
    el.style.fontSynthesis = "style"
    el.style.lineHeight = "1.26"
    let col = st.color
    if (typeof col === "string" && col.trim() && !col.startsWith("#") && /^[0-9a-fA-F]{3,8}$/.test(col.trim())) {
      col = "#" + col.trim()
    }
    if (col && !isTransparentHex(col)) el.style.color = col
    else if (isTransparentHex(col)) el.style.color = "transparent"
    if (st.text_align != null) {
      el.style.textAlign = st.text_align >= 0.9 ? "right" : st.text_align >= 0.4 ? "center" : "left"
    }
    if (st.italic) el.style.fontStyle = "italic"
    if (st.outlines && Array.isArray(st.outlines) && st.outlines.length) {
      // Exact Ren'Py FreeType outer stroke: use CSS paint-order: stroke fill + -webkit-text-stroke
      // for centered outlines (ox=0, oy=0) so bright white glyph fills stay 100% crisp without dark halo bleed!
      const zeroOff = st.outlines.filter((r) => Array.isArray(r) && r.length >= 2 && !(Number(r[2]) || 0) && !(Number(r[3]) || 0))
      const shifted = st.outlines.filter((r) => Array.isArray(r) && r.length >= 2 && ((Number(r[2]) || 0) || (Number(r[3]) || 0)))
      if (zeroOff.length === 1 && shifted.length === 0) {
        const r = Math.max(0.5, Number(zeroOff[0][0]) || 1)
        const col = String(zeroOff[0][1] || "#000000")
        el.style.paintOrder = "stroke fill"
        el.style.webkitTextStroke = `${+(r * 1.85).toFixed(2)}px ${col}`
        el.style.textShadow = ""
      } else {
        const sh = outlinesToTextShadow(st.outlines)
        if (sh) el.style.textShadow = sh
      }
    }
  }

  _extractTransformStates(atVal) {
    const list = Array.isArray(atVal) ? atVal : atVal ? [atVal] : []
    const init = {}
    const onIdle = {}
    const onHover = {}
    let idleDur = 0.2
    let hoverDur = 0.2
    const readSteps = (ops, dst, durRef) => {
      for (const st of ops || []) {
        if (!st) continue
        if (st.op === "parallel" && Array.isArray(st.blocks)) {
          for (const b of st.blocks) readSteps(b, dst, durRef)
          continue
        }
        if (st.op === "block" && Array.isArray(st.ops)) {
          readSteps(st.ops, dst, durRef)
          continue
        }
        if (st.op === "step") {
          if (typeof st.dur === "number" && st.dur > 0 && st.dur < 2.0) durRef.d = st.dur
          if (st.props) {
            for (const [k, v] of Object.entries(st.props)) {
              if (typeof v === "number") {
                // Keep first target state for hover/idle (ignore subsequent flicker loops like mm_but 10s blink)
                if (!(k in dst)) dst[k] = v
              }
            }
          }
        }
      }
    }
    for (const item of list) {
      const tfName = typeof item === "string" ? item : item?.__transform__
      if (!tfName) continue
      const tf = this.engine.boot.transforms?.[tfName] || this.ui?.transforms?.[tfName]
      const ops = tf?.ops || tf?.steps || []
      for (const st of ops) {
        if (st.op === "step" && st.props) {
          for (const [k, v] of Object.entries(st.props)) {
            if (typeof v === "number") init[k] = v
          }
        } else if (st.op === "on" && st.handlers) {
          for (const [hk, hOps] of Object.entries(st.handlers)) {
            if (hk.includes("idle") && !hk.includes("selected")) {
              const d = { d: idleDur }
              readSteps(hOps, onIdle, d)
              idleDur = d.d
            } else if (hk.includes("hover") && !hk.includes("selected")) {
              const d = { d: hoverDur }
              readSteps(hOps, onHover, d)
              hoverDur = d.d
            }
          }
        }
      }
    }
    const hasIdle = Object.keys(onIdle).length > 0 || Object.keys(init).length > 0
    const hasHover = Object.keys(onHover).length > 0
    if (!hasIdle && !hasHover) return null
    return { init, onIdle, onHover, idleDur, hoverDur }
  }

  _applyWidgetAtTransform(el, atVal) {
    const info = this._extractTransformStates(atVal)
    if (!info) return
    const baseTransform = el.style.transform || ""
    const applyProps = (p, durSec) => {
      if (durSec > 0) {
        const tr = `opacity ${durSec}s ease, transform ${durSec}s ease`
        el.style.transition = el.style.transition ? `${el.style.transition}, ${tr}` : tr
      }
      if (typeof p.alpha === "number") el.style.opacity = String(Math.max(0, Math.min(1, p.alpha)))
      const dx = typeof p.xpos === "number" && Math.abs(p.xpos) > 1 ? p.xpos : (typeof p.xoffset === "number" ? p.xoffset : 0)
      const dy = typeof p.ypos === "number" && Math.abs(p.ypos) > 1 ? p.ypos : (typeof p.yoffset === "number" ? p.yoffset : 0)
      if (dx !== 0 || dy !== 0) {
        el.style.transform = `${baseTransform} translate(${dx}px, ${dy}px)`.trim()
      } else {
        el.style.transform = baseTransform
      }
    }
    const startProps = Object.assign({}, info.init, info.onIdle)
    applyProps(startProps, 0)
    if (Object.keys(info.onHover).length > 0) {
      el.addEventListener("pointerenter", () => applyProps(info.onHover, info.hoverDur))
      el.addEventListener("pointerleave", () => applyProps(startProps, info.idleDur))
    }
  }

  _applyBackground(el, bg, state = "idle") {
    if (!bg) {
      el.style.backgroundImage = "none"
      el.style.backgroundColor = "transparent"
      return
    }
    if (typeof bg === "string") {
      if (bg.startsWith("#")) {
        el.style.backgroundImage = "none"
        el.style.backgroundColor = bg
      } else {
        const resolved = this._resolveAutoImage(bg, state)
        const url = resolved ? this._getImgUrl(resolved) : null
        if (url) {
          el.style.backgroundImage = `url("${url}")`
          el.style.backgroundSize = "100% 100%"
          el.style.backgroundRepeat = "no-repeat"
          el.style.backgroundPosition = "center"
        } else {
          el.style.backgroundImage = "none"
        }
      }
    } else if (bg.__solid__) {
      el.style.backgroundImage = "none"
      el.style.backgroundColor = bg.__solid__
    } else if (bg.__image__) {
      // Non-Frame Ren'Py Image("...", xalign=..., yalign=...): natural pixel size, NEVER stretched to 100% 100%!
      const resolved = this._resolveAutoImage(bg.__image__, state)
      const url = resolved ? this._getImgUrl(resolved) : null
      if (url) {
        el.style.backgroundImage = `url("${url}")`
        const dims = this.imgDims.get(String(resolved).toLowerCase())
        el.style.backgroundSize = dims ? `${dims[0]}px ${dims[1]}px` : "auto"
        el.style.backgroundRepeat = "no-repeat"
        const xa = bg.xalign != null ? bg.xalign : bg.xpos != null && bg.xpos <= 1 ? bg.xpos : 0
        const ya = bg.yalign != null ? bg.yalign : bg.ypos != null && bg.ypos <= 1 ? bg.ypos : 0
        el.style.backgroundPosition = `${(xa * 100).toFixed(2)}% ${(ya * 100).toFixed(2)}%`
      } else {
        el.style.backgroundImage = "none"
      }
    } else if (bg.__frame__) {
      const resolved = this._resolveAutoImage(bg.__frame__, state)
      const url = resolved ? this._getImgUrl(resolved) : null
      if (url) {
        el.style.backgroundImage = `url("${url}")`
        el.style.backgroundSize = "100% 100%"
        el.style.backgroundRepeat = "no-repeat"
        el.style.backgroundPosition = "center"
      } else {
        el.style.backgroundImage = "none"
      }
    }
  }

  // ---------- Recursive SLNode DOM Builder ----------

  _renderNodes(nodes, parentEl, scope, ctx) {
    for (const node of nodes || []) {
      this._renderNode(node, parentEl, scope, ctx)
    }
  }

  _renderNode(node, parentEl, scope, ctx) {
    if (!node) return
    switch (node.op) {
      case "default": {
        if (!(node.v in scope)) scope[node.v] = this._eval(node.e, scope)
        return
      }
      case "py": {
        for (const st of node.s || []) {
          if (st[0] === "set") scope[st[1]] = this._eval(st[2], scope)
          else if (st[0] === "unpack") {
            const vals = this._eval(st[2], scope)
            if (Array.isArray(vals)) {
              st[1].forEach((v, i) => { scope[v] = vals[i] })
            }
          }
        }
        return
      }
      case "block":
        this._renderNodes(node.c, parentEl, scope, ctx)
        return
      case "if": {
        for (const [cond, children] of node.b || []) {
          if (cond === null || truth(this._eval(cond, scope))) {
            this._renderNodes(children, parentEl, scope, ctx)
            break
          }
        }
        return
      }
      case "for": {
        const items = this._eval(node.it, scope)
        if (!Array.isArray(items)) return
        for (const val of items) {
          const childScope = Object.create(scope)
          childScope[node.v] = val
          this._renderNodes(node.c, parentEl, childScope, ctx)
        }
        return
      }
      case "use": {
        const target = this.ui.screens?.[node.t]
        if (!target) return
        const useScope = Object.create(scope)
        // Bind formal params + defaults
        const posVals = []
        const kwVals = {}
        for (const [k, expr] of node.a || []) {
          if (k === null) posVals.push(this._eval(expr, scope))
          else kwVals[k] = this._eval(expr, scope)
        }
        ;(target.params || []).forEach(([pname, defExpr], idx) => {
          if (pname in kwVals) useScope[pname] = kwVals[pname]
          else if (idx < posVals.length) useScope[pname] = posVals[idx]
          else useScope[pname] = defExpr ? this._eval(defExpr, scope) : null
        })
        const usePrefix = node.kw?.style_prefix ? this._eval(node.kw.style_prefix, scope) : ctx.stylePrefix
        const subCtx = Object.assign({}, ctx, {
          screenName: node.t,
          stylePrefix: target.kw?.style_prefix ? this._eval(target.kw.style_prefix, useScope) : usePrefix,
          transclude: node.c || [],
          transcludeScope: scope,
          transcludeStylePrefix: usePrefix,
          transcludeScreenName: ctx.screenName,
        })
        this._renderNodes(target.c, parentEl, useScope, subCtx)
        return
      }
      case "transclude":
        if (ctx.transclude) {
          const tCtx = Object.assign({}, ctx, {
            stylePrefix: ctx.transcludeStylePrefix ?? null,
            screenName: ctx.transcludeScreenName || ctx.screenName,
          })
          this._renderNodes(ctx.transclude, parentEl, ctx.transcludeScope || scope, tCtx)
        }
        return
      case "disp":
        this._renderDisp(node, parentEl, scope, ctx)
        return
    }
  }

  _interpolate(raw, scope) {
    const s = String(raw ?? "")
    if (!s.includes("[")) return s
    return s.replace(/\[([a-zA-Z_][a-zA-Z0-9_.]*)(![a-z]+)?\]/g, (full, key, flags) => {
      let val = this._readVar(key, scope)
      if (val === null || val === undefined) return full
      let str = String(val)
      if (flags && flags.includes("t")) str = this.engine.localizeUi(str)
      return str
    })
  }

  _evalKw(kwObj, scope) {
    const out = {}
    for (const [k, v] of Object.entries(kwObj || {})) {
      out[k] = this._eval(v, scope)
    }
    return out
  }

  _renderDisp(node, parentEl, scope, ctx) {
    const kind = node.k
    const kw = this._evalKw(node.kw, scope)
    const pos = (node.p || []).map((e) => this._eval(e, scope))
    const stylePrefix = kw.style_prefix ?? ctx.stylePrefix
    const baseStyleName = kw.style || node.s || kind

    if (kind === "key") {
      return
    }
    if (kind === "on") {
      const ev = String(pos[0] || kw.event || "")
      if (ev === "show" && kw.action && !this._mountedOnShow.has(ctx.screenName)) {
        this._mountedOnShow.add(ctx.screenName)
        // Schedule microtask so current render completes cleanly before ShowTransient triggers re-render
        Promise.resolve().then(() => this._runAction(kw.action))
      }
      return
    }

    if (kind === "timer") {
      const delaySec = Number(pos[0] ?? kw.delay ?? 0)
      if (delaySec > 0 && kw.action) {
        const tKey = `${ctx.screenName}:${delaySec}:${JSON.stringify(kw.action)}`
        ctx.seenTimers?.add(tKey)
        if (!this._activeTimers.has(tKey)) {
          const action = kw.action
          const repeat = !!kw.repeat
          const schedule = () => {
            const id = setTimeout(() => {
              if (!repeat) this._activeTimers.delete(tKey)
              this._runAction(action)
              if (repeat && this._activeTimers.has(tKey)) schedule()
            }, Math.max(16, Math.round(delaySec * 1000)))
            this._activeTimers.set(tKey, { id, screenName: ctx.screenName })
          }
          schedule()
        }
      }
      return
    }

    if (kind === "null") {
      const div = document.createElement("div")
      if (kw.width) div.style.width = kw.width + "px"
      if (kw.height) div.style.height = kw.height + "px"
      parentEl.appendChild(div)
      return
    }

    if (kind === "add") {
      let src = pos[0]
      if (!src || typeof src === "object") {
        if (src?.__screenshot__) {
          const img = document.createElement("img")
          img.src = src.__screenshot__
          img.style.width = "384px"
          img.style.height = "216px"
          img.style.objectFit = "cover"
          img.style.display = "block"
          img.style.borderRadius = "2px"
          this._applyPlacement(img, kw, ctx.layout)
          parentEl.appendChild(img)
        } else if (src && Object.prototype.hasOwnProperty.call(src, "__screenshot__")) {
          // Empty FileScreenshot(slot) is transparent Null(384,216) so slot_idle_background.png shows through!
          const ph = document.createElement("div")
          ph.style.width = "384px"
          ph.style.height = "216px"
          ph.style.background = "transparent"
          this._applyPlacement(ph, kw, ctx.layout)
          parentEl.appendChild(ph)
        }
        return
      }
      // Interpolate Ren'Py string expressions like `add "[logo!t]"`!
      src = this._interpolate(src, scope)
      // Skip items already rendered on the WebGL2 backdrop with real shader!
      if (ctx.screenName === "main_menu" && (src === "menu static" || src === "logo_menu_pristine")) return
      if (ctx.screenName === "language_select_menu" && String(src).includes("farback quiet")) return

      // Resolve either direct file path OR compiled Ren'Py `image <name> = ...` (file / ATL / Composite / Switch)!
      let resolvedPath = src
      let atlSpec = null
      let staticProps = {}
      const uiImgSpec = this.ui.images?.[src] || this.ui.images?.[String(src).toLowerCase()]
      if (uiImgSpec) {
        const pickFromSpec = (sp, d = 0) => {
          if (!sp || d > 5) return null
          if (sp.kind === "file") return sp.path
          if (sp.kind === "solid") return { __solid__: sp.color || "#000" }
          if (sp.kind === "at" || sp.kind === "scale" || sp.kind === "flip" || sp.kind === "alpha" || sp.kind === "transform") {
            if (sp.props) Object.assign(staticProps, sp.props)
            return typeof sp.src === "string" ? (this.ui.images?.[sp.src] ? pickFromSpec(this.ui.images[sp.src], d + 1) : sp.src) : null
          }
          if (sp.kind === "atl") {
            atlSpec = sp
            for (const step of sp.ops || []) {
              if (step.props) {
                for (const [pk, pv] of Object.entries(step.props)) {
                  if (typeof pv === "number" && !(pk in staticProps)) staticProps[pk] = pv
                }
              }
              const ch = step.children?.[0]
              if (typeof ch === "string") return this.ui.images?.[ch] ? pickFromSpec(this.ui.images[ch], d + 1) : ch
            }
          }
          if (sp.kind === "composite") {
            const layers = sp.layers || []
            for (let i = 1; i < layers.length; i += 2) {
              const ref = layers[i]
              if (typeof ref === "string") return this.ui.images?.[ref] ? pickFromSpec(this.ui.images[ref], d + 1) : ref
              if (ref && typeof ref === "object") {
                const sub = pickFromSpec(ref, d + 1)
                if (sub) return sub
              }
            }
          }
          if (sp.kind === "switch") {
            for (const [cond, ref] of sp.branches || []) {
              try {
                if (truth(this.engine.vm.expr(cond))) {
                  const nm = Array.isArray(ref) ? ref[0] : ref
                  return this.ui.images?.[nm] ? pickFromSpec(this.ui.images[nm], d + 1) : nm
                }
              } catch {}
            }
          }
          return null
        }
        const hit = pickFromSpec(uiImgSpec)
        if (hit && typeof hit === "object" && hit.__solid__) {
          const div = document.createElement("div")
          div.style.position = "absolute"
          div.style.inset = "0"
          div.style.backgroundColor = hit.__solid__
          div.style.pointerEvents = "none"
          if (kw.alpha != null) div.style.opacity = String(kw.alpha)
          parentEl.appendChild(div)
          return
        }
        if (hit) resolvedPath = hit
      }
      const url = this._getImgUrl(resolvedPath)
      if (!url) return
      const img = document.createElement("img")
      img.src = url
      img.draggable = false
      img.style.pointerEvents = "none"
      img.style.display = "block"
      const mergedKw = Object.assign({}, staticProps, kw)
      const dims = this.imgDims.get(String(resolvedPath).toLowerCase())
      const addZoom = Number(mergedKw.zoom ?? 1)
      const addXz = Number(mergedKw.xzoom ?? 1) * addZoom
      const addYz = Number(mergedKw.yzoom ?? 1) * addZoom
      if (dims && !mergedKw.xsize && !mergedKw.xysize) {
        img.style.width = Math.round(dims[0] * Math.abs(addXz)) + "px"
        img.style.height = Math.round(dims[1] * Math.abs(addYz)) + "px"
      }
      if (mergedKw.alpha != null) img.style.opacity = String(Math.max(0, Math.min(1, Number(mergedKw.alpha))))
      this._applyPlacement(img, mergedKw, ctx.layout)
      parentEl.appendChild(img)

      // Register live ATL animation (and `on show` fade-in/out like Roadwarden titlescreen07) for screen `add` elements!
      if (atlSpec && Array.isArray(atlSpec.ops)) {
        for (const st of atlSpec.ops) {
          if (st.op === "on" && st.handlers) {
            const showOps = st.handlers.show || st.handlers["('show',)"] || null
            if (Array.isArray(showOps)) {
              let targetAlpha = null
              let durSec = 0.5
              for (const sop of showOps) {
                if (typeof sop.dur === "number" && sop.dur > 0) durSec = sop.dur
                if (sop.props && typeof sop.props.alpha === "number") targetAlpha = sop.props.alpha
              }
              if (targetAlpha !== null) {
                img.style.transition = `opacity ${Math.min(durSec, 1.5)}s ease`
                requestAnimationFrame(() => { if (img.isConnected) img.style.opacity = String(targetAlpha) })
              }
            }
          }
        }
      }
      if (atlSpec && Array.isArray(atlSpec.ops) && atlSpec.ops.length > 1) {
        const frames = []
        let repeats = false
        let hasMotion = false
        for (const st of atlSpec.ops) {
          if (st.op === "repeat") { repeats = true; continue }
          if (st.op !== "step") continue
          const ch = st.children?.[0]
          const dur = typeof st.dur === "number" && st.dur > 0 ? st.dur * 1000 : typeof ch === "number" && ch > 0 ? ch * 1000 : 0
          if (st.props && (st.props.xpos != null || st.props.ypos != null || st.props.alpha != null)) hasMotion = true
          if (typeof ch === "string") {
            const pUrl = this._getImgUrl(ch, () => {})
            frames.push({ path: ch, url: pUrl, dur: dur || 180, props: st.props || null })
          } else if (dur > 0) {
            if (frames.length && !st.props) frames[frames.length - 1].dur = dur
            else frames.push({ path: frames[frames.length - 1]?.path || resolvedPath, url: null, dur, props: st.props || null })
          }
        }
        if (frames.length > 1 || hasMotion) {
          this._screenAnims.push({ el: img, frames, repeats, startMs: performance.now(), curIdx: 0 })
        }
      }
      return
    }

    if (kind === "vbox" || kind === "hbox" || kind === "fixed" || kind === "window" || kind === "grid") {
      const el = document.createElement("div")
      el.style.boxSizing = "border-box"
      const st = this._resolveStyle(baseStyleName, kw.style ? null : stylePrefix, kw)
      if (kw.id) el.dataset.renpyId = kw.id

      const isFrame = kind === "window" && (node.s === "frame" || String(baseStyleName).endsWith("_frame"))
      const isShrinkWindow = kind === "window" && !isFrame && st.xsize == null && !st.xfill && baseStyleName !== "window"
      if (kind === "vbox") {
        el.style.display = "flex"
        el.style.flexDirection = "column"
        el.style.alignItems = "flex-start"
        if (st.spacing != null) el.style.gap = st.spacing + "px"
        if (ctx.layout === "frame") { el.style.width = "100%"; el.style.height = "100%" }
        else if ((ctx.layout === "screen" || ctx.layout === "fixed") && st.xsize == null && !st.xfill) {
          el.style.width = "max-content"
          el.style.maxWidth = this.vW + "px"
        }
      } else if (kind === "hbox") {
        el.style.display = "flex"
        el.style.flexDirection = "row"
        el.style.alignItems = "flex-start"
        if (st.spacing != null) el.style.gap = st.spacing + "px"
        if (kw.box_wrap) el.style.flexWrap = "wrap"
        if (ctx.layout === "frame") { el.style.width = "100%"; el.style.height = "100%" }
        else if ((ctx.layout === "screen" || ctx.layout === "fixed") && st.xsize == null && !st.xfill) {
          el.style.width = "max-content"
          el.style.maxWidth = this.vW + "px"
        }
      } else if (kind === "grid") {
        el.style.display = "grid"
        const cols = Number(pos[0]) || 1
        el.style.gridTemplateColumns = `repeat(${cols}, auto)`
        if (st.spacing != null) el.style.gap = st.spacing + "px"
      } else if (isShrinkWindow) {
        el.style.display = "flex"
        el.style.alignItems = "center"
        el.style.justifyContent = "center"
        el.style.whiteSpace = "nowrap"
      } else if (isFrame) {
        // Ren'Py Frame is a single-child container that fills/wraps its child cleanly
        el.style.position = "relative"
        el.style.display = "flex"
        el.style.flexDirection = "column"
        if (baseStyleName === "game_menu_outer_frame") {
          el.style.width = this.vW + "px"
          el.style.height = this.vH + "px"
          el.style.pointerEvents = "auto"
        } else if (baseStyleName === "game_menu_content_frame") {
          el.style.flex = "1 1 auto"
          el.style.height = "100%"
          el.style.minWidth = "0"
        } else if (baseStyleName === "game_menu_navigation_frame") {
          el.style.flex = `0 0 ${st.xsize || 420}px`
          el.style.height = "100%"
        }
      } else {
        el.style.position = "relative"
        if (kind === "fixed" && ctx.layout === "frame") {
          el.style.width = "100%"
          el.style.height = "100%"
        }
      }

      this._applyBackground(el, st.background)
      this._applyPlacement(el, st, ctx.layout)
      if (ctx.screenName === "say" && kw.id === "window") {
        el.style.pointerEvents = "none"
      }
      const nextLayout =
        isShrinkWindow ? "hbox"
        : isFrame ? "frame"
        : kind === "grid" ? "grid"
        : kind === "vbox" ? "vbox"
        : kind === "hbox" ? "hbox"
        : "fixed"
      this._renderNodes(node.c, el, scope, Object.assign({}, ctx, { stylePrefix, layout: nextLayout }))
      parentEl.appendChild(el)
      return
    }

    if (kind === "viewport" || kind === "vpgrid") {
      const st = this._resolveStyle(baseStyleName, stylePrefix, kw)
      const wrap = document.createElement("div")
      wrap.style.boxSizing = "border-box"
      wrap.style.pointerEvents = "auto"
      wrap.style.display = "flex"
      wrap.style.flexDirection = "row"
      wrap.style.alignItems = "stretch"
      this._applyPlacement(wrap, st, ctx.layout)
      if (!st.ysize && ctx.layout !== "fixed") wrap.style.height = "100%"
      if (!st.xsize && ctx.layout !== "fixed") wrap.style.width = "100%"

      const scrollEl = document.createElement("div")
      scrollEl.className = "bs-vp-scroll"
      scrollEl.style.flex = "1 1 auto"
      scrollEl.style.overflowY = "auto"
      scrollEl.style.overflowX = "hidden"
      scrollEl.style.scrollbarWidth = "none"
      scrollEl.style.position = "relative"
      if (kind === "vpgrid") {
        scrollEl.style.display = "flex"
        scrollEl.style.flexDirection = "column"
        scrollEl.style.gap = "14px"
      }
      if (kw.yadjustment && typeof kw.yadjustment === "object") kw.yadjustment.scrollEl = scrollEl

      this._renderNodes(node.c, scrollEl, scope, Object.assign({}, ctx, { stylePrefix, layout: "viewport" }))
      wrap.appendChild(scrollEl)

      // Authentic Ren'Py custom vscrollbar (e.g. STP's hand-drawn sword thumb!)
      if (kw.scrollbars === "vertical") {
        const vsStyle = this._resolveStyle("vscrollbar", stylePrefix)
        const trackW = Number(vsStyle.xsize) || 30
        const track = document.createElement("div")
        track.style.position = "relative"
        track.style.flex = `0 0 ${trackW}px`
        track.style.width = trackW + "px"
        track.style.height = "100%"
        track.style.marginLeft = "6px"
        track.style.pointerEvents = "auto"
        const barPath = vsStyle.base_bar?.__frame__ || (typeof vsStyle.base_bar === "string" ? vsStyle.base_bar : null)
        const barResolved = barPath ? this._resolveAutoImage(barPath, "idle") : null
        const barUrl = barResolved ? this._getImgUrl(barResolved) : null
        if (barUrl) {
          track.style.backgroundImage = `url("${barUrl}")`
          track.style.backgroundSize = "100% 100%"
          track.style.backgroundRepeat = "no-repeat"
        }

        const thumb = document.createElement("div")
        thumb.style.position = "absolute"
        thumb.style.left = "0"
        thumb.style.width = trackW + "px"
        thumb.style.height = "80px"
        thumb.style.cursor = "grab"
        const thumbPath = typeof vsStyle.thumb === "string" ? vsStyle.thumb : vsStyle.thumb?.__frame__
        const thumbResolved = thumbPath ? this._resolveAutoImage(thumbPath, "idle") : null
        const thumbUrl = thumbResolved ? this._getImgUrl(thumbResolved) : null
        if (thumbUrl) {
          thumb.style.backgroundImage = `url("${thumbUrl}")`
          thumb.style.backgroundSize = "contain"
          thumb.style.backgroundPosition = "center"
          thumb.style.backgroundRepeat = "no-repeat"
        } else {
          thumb.style.background = "rgba(255,255,255,0.6)"
          thumb.style.borderRadius = "4px"
        }
        track.appendChild(thumb)

        const syncThumb = () => {
          const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
          if (maxScroll <= 2) {
            track.style.opacity = "0.25"
            thumb.style.top = "0px"
            return
          }
          track.style.opacity = "1"
          const frac = scrollEl.scrollTop / maxScroll
          const maxTop = Math.max(0, track.clientHeight - 80)
          thumb.style.top = Math.round(frac * maxTop) + "px"
        }
        scrollEl.addEventListener("scroll", syncThumb, { passive: true })
        // Drag thumb
        thumb.addEventListener("pointerdown", (ev) => {
          ev.preventDefault()
          const startY = ev.clientY
          const startScroll = scrollEl.scrollTop
          const maxScroll = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight)
          const maxTop = Math.max(1, track.clientHeight - 80)
          const scale = this.root.getBoundingClientRect().height / V_H
          const onMove = (me) => {
            const dy = (me.clientY - startY) / Math.max(0.1, scale)
            scrollEl.scrollTop = Math.max(0, Math.min(maxScroll, startScroll + (dy / maxTop) * maxScroll))
          }
          const onUp = () => {
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onUp)
          }
          window.addEventListener("pointermove", onMove)
          window.addEventListener("pointerup", onUp)
        })
        requestAnimationFrame(() => {
          if (kw.yinitial === 1 || kw.yinitial === 1.0) scrollEl.scrollTop = scrollEl.scrollHeight
          syncThumb()
        })
        wrap.appendChild(track)
      }
      parentEl.appendChild(wrap)
      return
    }

    if (kind === "label") {
      const raw = pos[0]
      if (raw === null || raw === undefined || raw === "") return
      // In Ren'Py, `_label` is a box (`label` style, e.g. game_menu_label xpos=75 ysize=180)
      // containing a Text (`label_text` style, e.g. game_menu_label_text size=75 yalign=0.5).
      const box = document.createElement("div")
      box.style.boxSizing = "border-box"
      box.style.display = "flex"
      const boxSt = this._resolveStyle(kw.style || "label", kw.style ? null : stylePrefix, kw)
      const txtStyleName = kw.text_style || (kw.style ? `${kw.style}_text` : "label_text")
      const txtSt = this._resolveStyle(txtStyleName, kw.text_style || kw.style ? null : stylePrefix)
      box.style.alignItems = txtSt.yalign >= 0.8 ? "flex-end" : txtSt.yalign >= 0.4 ? "center" : "flex-start"
      box.style.justifyContent = txtSt.text_align >= 0.9 ? "flex-end" : txtSt.text_align >= 0.4 ? "center" : "flex-start"
      this._applyPlacement(box, boxSt, ctx.layout)
      const inner = document.createElement("div")
      inner.style.whiteSpace = "pre-wrap"
      this._applyTextStyle(inner, txtSt)
      const textVal = kw.substitute === false ? String(raw) : this._interpolate(raw, scope)
      renderRichText(inner, textVal, { resolveFont: (f) => this._fontFamilyFor(f), resolveStyle: (sn) => this._resolveStyle(sn) })
      box.appendChild(inner)
      parentEl.appendChild(box)
      return
    }

    if (kind === "text" || (node.s === "text" && kind !== "textbutton" && kind !== "label")) {
      const raw = pos[0]
      if (raw === null || raw === undefined || raw === "" || typeof raw === "object") return
      const el = document.createElement("div")
      el.style.boxSizing = "border-box"
      el.style.overflowWrap = "break-word"
      el.style.wordBreak = "normal"
      if (kw.id) el.dataset.renpyId = kw.id
      let styleName = "text"
      if (kw.style) styleName = kw.style
      else if (ctx.screenName === "say" && kw.id === "who") styleName = "say_label"
      else if (ctx.screenName === "say" && kw.id === "what") styleName = "say_dialogue"
      else if (stylePrefix) styleName = `${stylePrefix}_text`

      // Apply Character-specific what_style / who_style / outlines / colors on `screen say`!
      const extra = Object.assign({}, kw)
      if (ctx.screenName === "say" && ctx.sayState) {
        const ss = ctx.sayState
        if (kw.id === "what") {
          if (ss.whatStyle) styleName = ss.whatStyle
          if (ss.whatColor) extra.color = ss.whatColor
          if (ss.whatOutlines) extra.outlines = ss.whatOutlines
          else if (ss.outline) extra.outlines = [[2, ss.outline]]
          if (ss.whatTextAlign != null) extra.text_align = ss.whatTextAlign
        } else if (kw.id === "who") {
          if (ss.whoStyle) styleName = ss.whoStyle
          if (ss.color) extra.color = ss.color
          if (ss.whoOutlines) extra.outlines = ss.whoOutlines
        }
      }
      const st = this._resolveStyle(styleName, kw.style || ctx.sayState?.whatStyle ? null : stylePrefix, extra)
      el.style.whiteSpace = st.xsize == null && st.xmaximum == null && !String(raw).includes("\n") && ctx.layout === "screen" ? "nowrap" : "pre-wrap"
      this._applyTextStyle(el, st)
      // Inside a Button (like slot_button -> slot_time_text), honor idle_color (#aaaaaa) like Ren'Py!
      if (ctx.inButton && st.idle_color) el.style.color = st.idle_color
      this._applyPlacement(el, st, ctx.layout)
      const textVal = kw.substitute === false ? String(raw) : this._interpolate(raw, scope)
      const richOpts = { resolveFont: (f) => this._fontFamilyFor(f), resolveStyle: (sn) => this._resolveStyle(sn) }
      if (ctx.screenName === "say" && kw.id === "what" && ctx.sayState && this.engine.current?.type === "say") {
        this._startTypewriter(el, textVal, ctx.sayState.pc, richOpts)
      } else {
        renderRichText(el, textVal, richOpts)
      }
      parentEl.appendChild(el)
      return
    }

    if (kind === "textbutton") {
      const raw = pos[0]
      if (raw && typeof raw === "object") return
      const btn = document.createElement("button")
      btn.type = "button"
      btn.style.boxSizing = "border-box"
      btn.style.background = "transparent"
      btn.style.border = "0"
      btn.style.cursor = "pointer"
      btn.style.pointerEvents = "auto"
      btn.style.textAlign = "left"
      btn.style.padding = "0"
      btn.style.flex = "0 0 auto"
      btn.style.overflowWrap = "break-word"
      btn.style.wordBreak = "normal"
      btn.style.transition = "color 0.08s ease, opacity 0.1s ease"

      const btnStyleName = kw.style || "button"
      const btnSt = this._resolveStyle(btnStyleName, kw.style ? null : stylePrefix, kw)
      const txtStyleName = kw.text_style || (kw.style ? `${kw.style}_text` : "button_text")
      const txtExtra = {}
      if (kw.text_size != null) txtExtra.size = kw.text_size
      if (kw.text_color != null) txtExtra.color = kw.text_color
      const txtSt = this._resolveStyle(txtStyleName, kw.text_style || kw.style ? null : stylePrefix, txtExtra)

      this._applyPlacement(btn, btnSt, ctx.layout)
      if ((ctx.layout === "vbox" || ctx.layout === "viewport") && btnSt.xmaximum == null) btn.style.maxWidth = "100%"
      this._applyTextStyle(btn, txtSt)
      if (txtSt.xalign != null) {
        btn.style.textAlign = txtSt.xalign >= 0.9 ? "right" : txtSt.xalign >= 0.4 ? "center" : "left"
      }

      const selected = this._isActionSelected(kw.action)
      const idleColor = selected
        ? txtSt.selected_idle_color || txtSt.selected_color || txtSt.idle_color || txtSt.color || "#ffffff"
        : txtSt.idle_color || txtSt.color || "#ffffff"
      const hoverColor = selected
        ? txtSt.selected_hover_color || txtSt.hover_color || "#a84232"
        : txtSt.hover_color || "#a84232"
      btn.style.color = idleColor

      const idleBg = selected
        ? (btnSt.selected_idle_background ?? btnSt.background ?? null)
        : (btnSt.idle_background ?? btnSt.background ?? null)
      const hoverBg = selected
        ? (btnSt.selected_hover_background ?? btnSt.hover_background ?? idleBg)
        : (btnSt.hover_background ?? idleBg)
      this._applyBackground(btn, idleBg, selected ? "selected_idle" : "idle")

      const labelStr = kw.substitute === false ? String(raw ?? "") : this._interpolate(raw, scope)
      const fgSpec = btnSt.foreground
      const fgTpl = typeof fgSpec === "string" ? fgSpec : fgSpec?.__frame__ || null
      if (fgTpl) {
        btn.style.position = "relative"
        const fgIdlePath = this._resolveAutoImage(fgTpl, selected ? "selected_idle" : "idle")
        const fgHoverPath = this._resolveAutoImage(fgTpl, selected ? "selected_hover" : "hover")
        const fgImg = document.createElement("img")
        fgImg.draggable = false
        fgImg.style.position = "absolute"
        fgImg.style.left = "0"
        fgImg.style.top = "50%"
        fgImg.style.transform = "translateY(-50%)"
        fgImg.style.pointerEvents = "none"
        const u0 = fgIdlePath ? this._getImgUrl(fgIdlePath) : null
        if (u0) fgImg.src = u0
        else fgImg.style.visibility = "hidden"
        btn.appendChild(fgImg)
        const sp = document.createElement("span")
        renderRichText(sp, labelStr, { resolveFont: (f) => this._fontFamilyFor(f), resolveStyle: (sn) => this._resolveStyle(sn) })
        btn.appendChild(sp)
        btn.addEventListener("pointerenter", () => {
          btn.style.color = hoverColor
          this._applyBackground(btn, hoverBg, selected ? "selected_hover" : "hover")
          const uh = fgHoverPath ? this._getImgUrl(fgHoverPath) : null
          if (uh) { fgImg.src = uh; fgImg.style.visibility = "" }
          if (kw.hovered) this._runAction(kw.hovered)
        })
        btn.addEventListener("pointerleave", () => {
          btn.style.color = idleColor
          this._applyBackground(btn, idleBg, selected ? "selected_idle" : "idle")
          const ui = fgIdlePath ? this._getImgUrl(fgIdlePath) : null
          if (ui) { fgImg.src = ui; fgImg.style.visibility = "" }
          if (kw.unhovered) this._runAction(kw.unhovered)
        })
      } else {
        renderRichText(btn, labelStr, { resolveFont: (f) => this._fontFamilyFor(f), resolveStyle: (sn) => this._resolveStyle(sn) })
        btn.addEventListener("pointerenter", () => {
          btn.style.color = hoverColor
          this._applyBackground(btn, hoverBg, selected ? "selected_hover" : "hover")
          if (kw.hovered) this._runAction(kw.hovered)
        })
        btn.addEventListener("pointerleave", () => {
          btn.style.color = idleColor
          this._applyBackground(btn, idleBg, selected ? "selected_idle" : "idle")
          if (kw.unhovered) this._runAction(kw.unhovered)
        })
      }
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this._runAction(kw.action)
      })
      if (kw.at) this._applyWidgetAtTransform(btn, kw.at)
      parentEl.appendChild(btn)
      return
    }

    if (kind === "imagebutton") {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.style.background = "transparent"
      btn.style.border = "0"
      btn.style.padding = "0"
      btn.style.cursor = "pointer"
      btn.style.pointerEvents = "auto"
      btn.style.lineHeight = "0"
      btn.style.flex = "0 0 auto"
      btn.style.display = "inline-flex"
      btn.style.alignItems = "flex-start"
      btn.style.justifyContent = "flex-start"
      const selected = this._isActionSelected(kw.action)
      const _extractImgPath = (v) => {
        if (!v) return null
        if (typeof v === "string") return v
        if (typeof v === "object") {
          if (typeof v.__frame__ === "string") return v.__frame__
          if (Array.isArray(v.args) && typeof v.args[0] === "string") return v.args[0]
          if (typeof v.src === "string") return v.src
        }
        return null
      }
      const idlePath = kw.auto ? this._resolveAutoImage(kw.auto, selected ? "selected_idle" : "idle") : _extractImgPath(kw.idle)
      const hoverPath = kw.auto ? this._resolveAutoImage(kw.auto, selected ? "selected_hover" : "hover") : _extractImgPath(kw.hover) || idlePath
      const img = document.createElement("img")
      img.draggable = false
      img.style.display = "block"
      img.style.objectFit = "contain"
      const explicitW = kw.xsize != null ? posPx(kw.xsize, this.vW) : Array.isArray(kw.xysize) ? posPx(kw.xysize[0], this.vW) : null
      const explicitH = kw.ysize != null ? posPx(kw.ysize, this.vH) : Array.isArray(kw.xysize) ? posPx(kw.xysize[1], this.vH) : null
      const applyStateImg = (path, fallbackUrl) => {
        const sp = typeof path === "string" ? path : null
        const u = sp ? this._getImgUrl(sp) : fallbackUrl
        if (u) img.src = u
        if (explicitW != null || explicitH != null) {
          if (explicitW != null) img.style.width = explicitW + "px"
          if (explicitH != null) img.style.height = explicitH + "px"
          return
        }
        const dims = sp ? this.imgDims.get(sp.toLowerCase()) : null
        if (dims) {
          img.style.width = dims[0] + "px"
          img.style.height = dims[1] + "px"
        } else {
          img.style.width = "auto"
          img.style.height = "auto"
        }
      }
      // Pre-warm hover image silently so hover swap is instant and uses exact natural aspect ratio
      const idleUrl = idlePath ? this._getImgUrl(idlePath) : null
      const hoverUrl = hoverPath ? this._getImgUrl(hoverPath, () => {}) : null
      applyStateImg(idlePath, idleUrl)
      btn.addEventListener("pointerenter", () => {
        applyStateImg(hoverPath, hoverUrl)
        if (kw.hovered) this._runAction(kw.hovered)
      })
      btn.addEventListener("pointerleave", () => {
        applyStateImg(idlePath, idleUrl)
        if (kw.unhovered) this._runAction(kw.unhovered)
      })
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this._runAction(kw.action)
      })
      this._applyPlacement(btn, kw, ctx.layout)
      if (kw.at) this._applyWidgetAtTransform(btn, kw.at)
      btn.appendChild(img)
      parentEl.appendChild(btn)
      return
    }

    if (kind === "button") {
      const btn = document.createElement("div")
      btn.role = "button"
      btn.tabIndex = 0
      btn.style.boxSizing = "border-box"
      btn.style.cursor = "pointer"
      btn.style.pointerEvents = "auto"
      const st = this._resolveStyle(kw.style || "button", kw.style ? null : stylePrefix, kw)
      this._applyPlacement(btn, st, ctx.layout)
      const selected = this._isActionSelected(kw.action)
      const idleBg = selected ? (st.selected_idle_background ?? st.background ?? null) : (st.idle_background ?? st.background ?? null)
      const hoverBg = selected ? (st.selected_hover_background ?? st.hover_background ?? idleBg) : (st.hover_background ?? idleBg)
      this._applyBackground(btn, idleBg, selected ? "selected_idle" : "idle")
      btn.addEventListener("pointerenter", () => {
        this._applyBackground(btn, hoverBg, selected ? "selected_hover" : "hover")
        if (kw.hovered) this._runAction(kw.hovered)
      })
      btn.addEventListener("pointerleave", () => {
        this._applyBackground(btn, idleBg, selected ? "selected_idle" : "idle")
        if (kw.unhovered) this._runAction(kw.unhovered)
      })
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        this._runAction(kw.action)
      })
      if (kw.at) this._applyWidgetAtTransform(btn, kw.at)
      this._renderNodes(node.c, btn, scope, Object.assign({}, ctx, { stylePrefix, layout: "vbox", inButton: true }))
      parentEl.appendChild(btn)
      return
    }

    if (kind === "bar") {
      const valAct = kw.value
      const prefKey = valAct?.__action__ === "Preference" ? valAct.args?.[0] : null
      // Exact Ren'Py Bar/Slider style resolution (`slider` -> `slider_slider` when style_prefix="slider")
      const barBase = kw.style || (prefKey ? "slider" : "bar")
      const barSt = this._resolveStyle(barBase, kw.style ? null : stylePrefix, kw)
      const barW = Number(barSt.xsize) || 525
      const barH = Number(barSt.ysize) || 38

      let frac = 0.75
      if (prefKey === "music volume") frac = this.volumes.music
      else if (prefKey === "sound volume") frac = this.volumes.sound
      else if (prefKey === "voice volume") frac = this.volumes.voice
      else if (prefKey === "auto-forward time") frac = Math.max(0, Math.min(1, this.autoForwardTime / 30))

      const track = document.createElement("div")
      track.role = "slider"
      track.tabIndex = 0
      track.dataset.renpyBar = prefKey || "bar"
      track.style.position = "relative"
      track.style.width = barW + "px"
      track.style.height = barH + "px"
      track.style.pointerEvents = "auto"
      track.style.cursor = "pointer"
      track.style.boxSizing = "border-box"
      this._applyPlacement(track, barSt, ctx.layout)

      const baseBarSpec = barSt.base_bar || barSt.left_bar
      const baseBarTpl = typeof baseBarSpec === "string" ? baseBarSpec : baseBarSpec?.__frame__ || null
      const thumbSpec = barSt.thumb
      const thumbTpl = typeof thumbSpec === "string" ? thumbSpec : thumbSpec?.__frame__ || null

      const applyBarState = (state) => {
        const bp = baseBarTpl ? this._resolveAutoImage(baseBarTpl, state) : null
        const bu = bp ? this._getImgUrl(bp) : null
        if (bu) {
          track.style.backgroundImage = `url("${bu}")`
          track.style.backgroundSize = "100% 100%"
          track.style.backgroundRepeat = "no-repeat"
        } else {
          track.style.backgroundColor = "#6f6f6f"
        }
        const tp = thumbTpl ? this._resolveAutoImage(thumbTpl, state) : null
        const tu = tp ? this._getImgUrl(tp) : null
        if (tu) {
          thumb.style.backgroundImage = `url("${tu}")`
          thumb.style.backgroundSize = "100% 100%"
          thumb.style.backgroundRepeat = "no-repeat"
          const dims = this.imgDims.get(tp.toLowerCase())
          if (dims) {
            thumbW = dims[0]
            thumb.style.width = dims[0] + "px"
            thumb.style.height = dims[1] + "px"
          }
        } else {
          thumb.style.backgroundColor = "#0a0a0a"
        }
      }

      let thumbW = 14
      const thumb = document.createElement("div")
      thumb.style.position = "absolute"
      thumb.style.top = "50%"
      thumb.style.transform = "translateY(-50%)"
      thumb.style.width = thumbW + "px"
      thumb.style.height = barH + "px"
      thumb.style.pointerEvents = "none"
      track.appendChild(thumb)

      const positionThumb = (f) => {
        frac = Math.max(0, Math.min(1, f))
        const maxLeft = Math.max(0, barW - thumbW)
        thumb.style.left = Math.round(frac * maxLeft) + "px"
        track.setAttribute("aria-valuenow", String(Math.round(frac * 100)))
      }
      const commitFrac = (f) => {
        positionThumb(f)
        if (prefKey === "music volume") { this.volumes.music = frac; this._applyVolumes() }
        else if (prefKey === "sound volume") { this.volumes.sound = frac; this._applyVolumes() }
        else if (prefKey === "voice volume") { this.volumes.voice = frac; this._applyVolumes() }
        else if (prefKey === "auto-forward time") { this.autoForwardTime = Math.max(2, Math.round(frac * 30)) }
      }

      applyBarState("idle")
      positionThumb(frac)

      track.addEventListener("pointerenter", () => applyBarState("hover"))
      track.addEventListener("pointerleave", () => applyBarState("idle"))
      track.addEventListener("pointerdown", (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        const updateFromEvent = (e) => {
          const r = track.getBoundingClientRect()
          if (r.width > 0) commitFrac((e.clientX - r.left) / r.width)
        }
        updateFromEvent(ev)
        const onMove = (me) => updateFromEvent(me)
        const onUp = () => {
          window.removeEventListener("pointermove", onMove)
          window.removeEventListener("pointerup", onUp)
        }
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onUp)
      })
      parentEl.appendChild(track)
      return
    }

    if (kind === "input") {
      const val = kw.value
      const div = document.createElement("div")
      const st = this._resolveStyle(kw.style || "input", stylePrefix, kw)
      this._applyTextStyle(div, st)
      if (val?.__pageName__) {
        div.textContent = val.pattern.replace("{}", String(this.filePage))
      }
      parentEl.appendChild(div)
      return
    }
  }

  _measureTextLive(text, style = {}, maxW = this.vW) {
    if (!this._measureCtx) return defaultMeasureText(text, style, maxW)
    const str = String(text ?? "")
    const size = Number(style.size) || 36
    const lineH = Math.ceil(size * 1.26) + (Number(style.line_spacing) || 0)
    if (!str) return { w: 0, h: lineH }
    const fam = this._fontFamilyFor(style.font || this._activeGui().text_font)
    this._measureCtx.font = `${style.italic ? "italic " : ""}${style.bold ? "700 " : "400 "}${size}px ${fam}`
    const rawLines = str.split("\n")
    let totalLines = 0
    let maxLineW = 0
    for (const raw of rawLines) {
      const wFull = this._measureCtx.measureText(raw).width
      if (wFull <= maxW || maxW <= 0) {
        maxLineW = Math.max(maxLineW, wFull)
        totalLines += 1
      } else {
        const words = raw.split(/\s+/)
        let line = ""
        let count = 1
        for (const word of words) {
          const test = line ? line + " " + word : word
          const tw = this._measureCtx.measureText(test).width
          if (line && tw > maxW) {
            maxLineW = Math.max(maxLineW, this._measureCtx.measureText(line).width)
            line = word
            count++
          } else {
            line = test
          }
        }
        maxLineW = Math.max(maxLineW, this._measureCtx.measureText(line).width)
        totalLines += count
      }
    }
    return { w: Math.min(maxW, Math.ceil(maxLineW)), h: Math.ceil(totalLines * lineH) }
  }

  // Evaluate SL2 AST into a backend-agnostic LayoutSpec for layout.mjs + render_ir.mjs!
  _slNodesToLayoutChildren(nodes, scope, ctx, out = []) {
    for (const node of nodes || []) {
      if (!node) continue
      if (node.op === "if") {
        for (const [cond, body] of node.b || []) {
          if (cond === null || truth(this._eval(cond, scope))) {
            this._slNodesToLayoutChildren(body, scope, ctx, out)
            break
          }
        }
        continue
      }
      if (node.op === "for") {
        const seq = this._eval(node.i, scope)
        const arr = Array.isArray(seq) ? seq : seq instanceof Set ? Array.from(seq) : []
        for (const item of arr) {
          const sub = Object.create(scope)
          if (Array.isArray(node.v)) node.v.forEach((vn, idx) => { sub[vn] = Array.isArray(item) ? item[idx] : item })
          else sub[node.v] = item
          this._slNodesToLayoutChildren(node.c, sub, ctx, out)
        }
        continue
      }
      if (node.op === "use") {
        const target = this.ui.screens?.[node.t]
        if (!target) continue
        const useScope = Object.create(scope)
        const posVals = []
        const kwVals = {}
        for (const [k, expr] of node.a || []) {
          if (k === null) posVals.push(this._eval(expr, scope))
          else kwVals[k] = this._eval(expr, scope)
        }
        ;(target.params || []).forEach(([pname, defExpr], idx) => {
          if (pname in kwVals) useScope[pname] = kwVals[pname]
          else if (idx < posVals.length) useScope[pname] = posVals[idx]
          else useScope[pname] = defExpr ? this._eval(defExpr, scope) : null
        })
        const usePrefix = node.kw?.style_prefix ? this._eval(node.kw.style_prefix, scope) : ctx.stylePrefix
        const subCtx = Object.assign({}, ctx, {
          screenName: node.t,
          stylePrefix: target.kw?.style_prefix ? this._eval(target.kw.style_prefix, useScope) : usePrefix,
          transclude: node.c || [],
          transcludeScope: scope,
          transcludeStylePrefix: usePrefix,
          transcludeScreenName: ctx.screenName,
        })
        this._slNodesToLayoutChildren(target.c, useScope, subCtx, out)
        continue
      }
      if (node.op === "transclude") {
        if (ctx.transclude) {
          const tCtx = Object.assign({}, ctx, {
            stylePrefix: ctx.transcludeStylePrefix ?? null,
            screenName: ctx.transcludeScreenName || ctx.screenName,
          })
          this._slNodesToLayoutChildren(ctx.transclude, ctx.transcludeScope || scope, tCtx, out)
        }
        continue
      }
      if (node.op !== "disp") continue
      const kind = node.k
      if (kind === "key" || kind === "on" || kind === "timer") continue
      const kw = this._evalKw(node.kw, scope)
      const pos = (node.p || []).map((e) => this._eval(e, scope))
      const stylePrefix = kw.style_prefix ?? ctx.stylePrefix
      const baseStyleName = kw.style || node.s || kind
      const st = this._resolveStyle(baseStyleName, kw.style ? null : stylePrefix, kw)

      // Detect shader/blur transform attached via `at` or direct kw
      let shaderProp = null
      if (Number(kw.blur) > 0.25) shaderProp = { kind: "blur", radius: Number(kw.blur) }
      else if (typeof kw.shader === "string" && kw.shader) shaderProp = { kind: "custom", name: kw.shader }
      else if (kw.at) {
        const atList = Array.isArray(kw.at) ? kw.at : [kw.at]
        for (const tn of atList) {
          const tfDef = this.ui?.transforms?.[tn]
          if (tfDef?.shader) { shaderProp = { kind: "custom", name: tfDef.shader }; break }
          if (Number(tfDef?.blur) > 0.25) { shaderProp = { kind: "blur", radius: Number(tfDef.blur) }; break }
        }
      }

      const props = Object.assign({}, st, shaderProp ? { shader: shaderProp } : null)
      const subCtx = Object.assign({}, ctx, { stylePrefix })

      if (kind === "null") {
        out.push({ kind: "null", id: kw.id || null, props: { ...props, width: kw.width ?? 0, height: kw.height ?? 0 } })
      } else if (kind === "text") {
        const txt = stripTags(this._interpolate(pos[0] ?? "", scope))
        out.push({ kind: "text", id: kw.id || null, text: txt, props })
      } else if (kind === "textbutton") {
        const txt = stripTags(this._interpolate(pos[0] ?? "", scope))
        const tst = this._resolveStyle(`${baseStyleName}_text`, kw.style ? null : stylePrefix, kw)
        out.push({ kind: "textbutton", id: kw.id || null, text: txt, props, textProps: tst })
      } else if (kind === "bar" || kind === "vbar") {
        out.push({ kind, id: kw.id || null, props })
      } else if (kind === "add") {
        const src = typeof pos[0] === "string" ? pos[0] : ""
        out.push({ kind: "image", id: kw.id || null, src, props })
      } else if (kind === "grid") {
        out.push({
          kind: "grid",
          id: kw.id || null,
          cols: Number(pos[0]) || 1,
          rows: Number(pos[1]) || undefined,
          props,
          children: this._slNodesToLayoutChildren(node.c, scope, subCtx, []),
        })
      } else if (kind === "viewport" || kind === "vpgrid") {
        out.push({
          kind: "viewport",
          id: kw.id || null,
          props,
          children: this._slNodesToLayoutChildren(node.c, scope, subCtx, []),
        })
      } else {
        const isFrame = kind === "window" && (node.s === "frame" || String(baseStyleName).endsWith("_frame"))
        const mappedKind = isFrame ? "frame" : (kind === "window" || kind === "vbox" || kind === "hbox" || kind === "button" ? kind : "fixed")
        out.push({
          kind: mappedKind,
          id: kw.id || null,
          props,
          children: this._slNodesToLayoutChildren(node.c, scope, subCtx, []),
        })
      }
    }
    return out
  }

  _runDeterministicLayoutPass(screenName, sc, scope, ctx, rasterOut) {
    try {
      const spec = {
        kind: "fixed",
        id: `screen:${screenName}`,
        props: { xsize: this.vW, ysize: this.vH },
        children: this._slNodesToLayoutChildren(sc.c, scope, ctx, []),
      }
      const ir = layoutNode(spec, this.vW, this.vH, {
        measureText: (txt, st, maxW) => this._measureTextLive(txt, st, maxW),
        imageDims: (src) => this.imgDims.get(String(src).toLowerCase()) || [100, 100],
      })
      const boxes = flattenBoxes(ir)
      const passes = planRenderPasses(ir)
      this.lastScreenIRs.set(screenName, { ir, boxes, passes })
      this.layoutTrace.screensLaidOut++
      this.layoutTrace.boxesComputed += boxes.length
      for (const p of passes) {
        if (p.backend === "webgl_rasterized_subtree") {
          this.layoutTrace.barrierPasses++
          const canvas = rasterizeSubtreeToCanvas(p.subtree, {
            dpr: 1,
            resolveFont: (f) => this._fontFamilyFor(f || this._activeGui().text_font),
          })
          rasterOut.push({
            key: `screen_${screenName}_${rasterOut.length}`,
            canvas,
            x: p.x,
            y: p.y,
            w: p.w,
            h: p.h,
            alpha: p.alpha,
            shader: p.shader,
          })
        } else if (p.backend === "dom_absolute") {
          this.layoutTrace.domAbsolutePasses++
        } else {
          this.layoutTrace.webglPasses++
        }
      }
      return { ir, boxes, passes }
    } catch {
      return null
    }
  }

  // Trigger a live Hybrid Render IR Rasterization Barrier test or blurred overlay subtree in WebGL2!
  renderOverlayWithBarrier(spec) {
    const ir = layoutNode(spec, this.vW, this.vH, {
      measureText: (txt, st, maxW) => this._measureTextLive(txt, st, maxW),
      imageDims: (src) => this.imgDims.get(String(src).toLowerCase()) || [100, 100],
    })
    const passes = planRenderPasses(ir)
    const rasterPasses = []
    for (const p of passes) {
      if (p.backend === "webgl_rasterized_subtree") {
        this.layoutTrace.barrierPasses++
        const canvas = rasterizeSubtreeToCanvas(p.subtree, {
          dpr: 1,
          resolveFont: (f) => this._fontFamilyFor(f || this._activeGui().text_font),
        })
        rasterPasses.push({
          key: `overlay_barrier_${rasterPasses.length}`,
          canvas,
          x: p.x,
          y: p.y,
          w: p.w,
          h: p.h,
          alpha: p.alpha,
          shader: p.shader,
        })
      }
    }
    this.engine.stage?.setOverlayRasterPasses(rasterPasses)
    return { ir, passes, rasterCount: rasterPasses.length }
  }

  _mountScreen(screenName, extraScope = {}, extraCtx = {}) {
    const sc = this.ui.screens?.[screenName]
    if (!sc) return
    const layer = document.createElement("div")
    layer.dataset.screen = screenName
    layer.style.position = "absolute"
    layer.style.inset = "0"
    layer.style.width = this.vW + "px"
    layer.style.height = this.vH + "px"
    layer.style.pointerEvents = sc.modal?.[1] ? "auto" : "none"
    const scope = Object.assign({}, extraScope, this.screenVars.get(screenName) || {})
    const posArgs = Array.isArray(extraScope?._args) ? extraScope._args : []
    ;(sc.params || []).forEach(([pname, defExpr], idx) => {
      if (!(pname in scope)) {
        if (idx < posArgs.length) scope[pname] = posArgs[idx]
        else scope[pname] = defExpr ? this._eval(defExpr, scope) : null
      }
    })
    const stylePrefix = sc.kw?.style_prefix ? this._eval(sc.kw.style_prefix, scope) : (this.ui.styles?.[`${screenName}_label`] || this.ui.styles?.[`${screenName}_button`] ? screenName : null)
    const ctx = Object.assign({ screenName, stylePrefix, layout: "screen", seenTimers: this._renderSeenTimers }, extraCtx)
    // Run Deterministic Layout Engine + Hybrid Render IR Planner on every live screen!
    this._runDeterministicLayoutPass(screenName, sc, scope, ctx, this._pendingRasterPasses)
    this._renderNodes(sc.c, layer, scope, ctx)
    this.root.appendChild(layer)
  }

  // ---------- Main Render Pass ----------

  render() {
    this._renderSeenTimers = new Set()
    this._pendingRasterPasses = []
    this._screenAnims = []
    if (this._screenAnimRaf) {
      cancelAnimationFrame(this._screenAnimRaf)
      this._screenAnimRaf = 0
    }
    this.lastScreenIRs.clear()
    this.root.textContent = ""
    const topMenu = this.menuStack[this.menuStack.length - 1] || null

    if (topMenu) {
      this._mountScreen(topMenu)
    } else if (!this.engine.inMainMenu) {
      const cur = this.engine.current
      const sayToDraw = cur?.type === "say" ? cur : cur?.type === "menu" ? this.engine.lastSay : null

      // 1. Render `screen nvl` (NVL mode like Roadwarden) OR `screen say` during dialogue AND under `screen choice`!
      if (sayToDraw) {
        if (sayToDraw.kind === "nvl" && this.ui.screens?.nvl) {
          this._mountScreen("nvl", { dialogue: this.engine.nvlList || [] }, { sayState: sayToDraw })
        } else {
          const who = sayToDraw.hideWho || !sayToDraw.who ? null : this.engine.localizeWho(sayToDraw.who)
          const body = (sayToDraw.parts || [{ pc: sayToDraw.pc, rawWhat: sayToDraw.rawWhat }])
            .map((p) => this.engine.localizeSayRaw(p.pc, p.rawWhat))
            .join(" ")
          const what = (sayToDraw.whatPrefix || "") + body + (sayToDraw.whatSuffix || "")
          this._mountScreen("say", { who, what }, { sayState: sayToDraw })
        }
      }

      // 2. Render `screen choice` on top of `screen say` when at a menu!
      if (cur?.type === "menu") {
        const items = cur.items.map((it) => ({
          caption: this.engine.localizeStr(cur.chunk, it.raw),
          action: { __action__: "ChoicePick", args: [it.slot] },
        }))
        this._mountScreen("choice", { items, hovered_choice: this.hoveredChoiceIdx })
      }

      // 3. Non-modal active screens shown via `show screen` / `renpy.show_screen` (e.g. credits_1..10, song)
      for (const [sname, skw] of this.engine.activeScreens.entries()) {
        if (this.ui.screens?.[sname]) {
          this._mountScreen(sname, skw || {})
        }
      }

      // 4. `call screen <name>` active screen (e.g. `ending`, `language_select`)
      if (cur?.type === "call_screen" && cur.screen && this.ui.screens?.[cur.screen]) {
        this._mountScreen(cur.screen)
      }

      // 5. Overlay title text (`show text "..."`) when active
      if (this.engine.overlayText) {
        const ov = document.createElement("div")
        ov.style.position = "absolute"
        ov.style.left = "50%"
        ov.style.top = "50%"
        ov.style.transform = "translate(-50%, -50%)"
        ov.style.width = Math.round(this.vW * 0.78) + "px"
        ov.style.textAlign = "center"
        ov.style.pointerEvents = "none"
        const st = this._resolveStyle("say_dialogue", null, { size: 48, outlines: [[3, "#000000"]] })
        this._applyTextStyle(ov, st)
        renderRichText(ov, this.engine.localizeStr(this.engine.activeChunkId, this.engine.overlayText), {
          resolveFont: (f) => this._fontFamilyFor(f),
          resolveStyle: (sn) => this._resolveStyle(sn),
        })
        this.root.appendChild(ov)
      }

      // 6. Render native Ren'Py `config.overlay_screens` (NEVER mount modal/tag=menu pause screens like Tiny Bunny's `quick_menu`!)
      if (cur?.type !== "call_screen") {
        const overlays = Array.isArray(this._activeConfig().overlay_screens) ? this._activeConfig().overlay_screens : ["quick_menu"]
        for (const ovName of overlays) {
          const osc = this.ui.screens?.[ovName]
          if (osc && !osc.modal?.[1] && osc.tag !== "menu") {
            this._mountScreen(ovName)
          }
        }
      }
    }

    // Sync custom game cursor (`config.mouse[default_mouse]`) & WebGL2 Hybrid Rasterization Barrier passes
    this._syncCursor()
    if (this.engine.stage?.setOverlayRasterPasses) {
      this.engine.stage.setOverlayRasterPasses(this._pendingRasterPasses || [])
    }

    // 4b. Mount any ShowTransient screens (e.g. Tiny Bunny's "ЯЗЫК" label & hover tooltips!)
    for (const [tname, tscope] of this.transientScreens.entries()) {
      if (this.ui.screens?.[tname]) {
        this._mountScreen(tname, tscope || {})
      }
    }

    // 4c. Start lightweight live ATL animation loop for animated screen `add` elements
    if (this._screenAnims.length > 0) {
      const stepAnims = (now) => {
        let alive = false
        for (const a of this._screenAnims) {
          if (!a.el.isConnected) continue
          alive = true
          const total = a.frames.reduce((s, f) => s + (f.dur || 180), 0)
          if (total <= 0) continue
          const elapsed = now - a.startMs
          let t = a.repeats ? elapsed % total : Math.min(elapsed, total - 1)
          let idx = 0
          for (let i = 0; i < a.frames.length; i++) {
            const d = a.frames[i].dur || 180
            if (t < d) {
              idx = i
              // Interpolate linear xpos/ypos/alpha between prev frame and current frame when props exist
              const curF = a.frames[i]
              const prevF = i > 0 ? a.frames[i - 1] : null
              if (curF.props && prevF?.props && d > 20) {
                const frac = Math.max(0, Math.min(1, t / d))
                if (typeof curF.props.xpos === "number" && typeof prevF.props.xpos === "number") {
                  a.el.style.left = (prevF.props.xpos + (curF.props.xpos - prevF.props.xpos) * frac).toFixed(1) + "px"
                }
                if (typeof curF.props.ypos === "number" && typeof prevF.props.ypos === "number") {
                  a.el.style.top = (prevF.props.ypos + (curF.props.ypos - prevF.props.ypos) * frac).toFixed(1) + "px"
                }
                if (typeof curF.props.alpha === "number" && typeof prevF.props.alpha === "number") {
                  a.el.style.opacity = (prevF.props.alpha + (curF.props.alpha - prevF.props.alpha) * frac).toFixed(3)
                }
              }
              break
            }
            t -= d
          }
          if (idx !== a.curIdx) {
            a.curIdx = idx
            const f = a.frames[idx]
            const u = f.url || (f.path ? this._getImgUrl(f.path, () => {}) : null)
            if (u && a.el.src !== u) a.el.src = u
          }
        }
        if (alive) this._screenAnimRaf = requestAnimationFrame(stepAnims)
        else this._screenAnimRaf = 0
      }
      this._screenAnimRaf = requestAnimationFrame(stepAnims)
    }

    // 5. Render native `screen confirm` modal when open
    if (this.confirmModal) {
      this._mountScreen("confirm", {
        message: this.confirmModal.message,
        yes_action: this.confirmModal.yesAction,
        no_action: this.confirmModal.noAction,
      })
    }

    // 6. Lightweight transient toast (e.g. Saved slot / Controls hint)
    if (this.toastMsg) {
      const t = document.createElement("div")
      t.textContent = this.toastMsg
      t.style.position = "absolute"
      t.style.left = "50%"
      t.style.bottom = "36px"
      t.style.transform = "translateX(-50%)"
      t.style.padding = "10px 24px"
      t.style.background = "rgba(12, 10, 10, 0.88)"
      t.style.border = "1px solid rgba(255, 255, 255, 0.22)"
      t.style.color = "#f2ece1"
      t.style.fontFamily = this._fontFamilyFor(this._activeGui().interface_text_font)
      t.style.fontSize = "28px"
      t.style.pointerEvents = "none"
      this.root.appendChild(t)
    }

    // Cancel timers belonging to screens that are no longer mounted
    for (const [tKey, rec] of [...this._activeTimers.entries()]) {
      if (!this._renderSeenTimers.has(tKey)) {
        clearTimeout(rec.id)
        this._activeTimers.delete(tKey)
      }
    }

    if (this.autoMode && !this.inGameMenu() && this.engine.current?.type === "say") {
      this._scheduleAuto()
    }
    if (this.skipMode && !this.inGameMenu() && (this.engine.current?.type === "say" || this.engine.current?.type === "pause")) {
      this._scheduleSkip()
    }
  }
}
