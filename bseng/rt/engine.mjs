// Full-game streaming chunked engine for bs_engine (v2: exact Ren'Py layers + MouseParallax,
// `extend` dialogue appending, Character what_color/outlines, `show text` title cards,
// looping ATL transforms + distortion_perlin boil, mobile-art selection, and full host syscalls).
import { VM } from "./vm.mjs"
import { evalAtlBlock } from "./atl.mjs"

export function stringifySnap(obj) {
  return JSON.stringify(obj, (_, v) => (v instanceof Set ? { __bsSet: [...v] } : v))
}

export function parseSnap(str) {
  return JSON.parse(str, (_, v) => (v && typeof v === "object" && Array.isArray(v.__bsSet) ? new Set(v.__bsSet) : v))
}

export function stripTags(s) {
  return String(s || "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\[\[/g, "[")
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
}

// Safe DOM builder for Ren'Py rich text tags: {i}, {b}, {u}, {s}, {color=#...}, {size=N}, {font=...}, {=style}, {a=url}
export function renderRichText(container, rawText, { resolveFont, resolveStyle } = {}) {
  container.textContent = ""
  const s = String(rawText || "")
    .replace(/\{#[^}]*\}/g, "")
    .replace(/\[\[/g, "[")
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
  const stack = [container]
  const rx = /\{(\/?)(=|i|b|u|s|a|color|size|font|outlinecolor|alpha|cps|w|p|nw|fast)(?:=([^}]*))?\}/g
  // Also handle `{=stylename}` and `{/=stylename}` where `=` is immediately followed by name without second `=`
  const norm = s.replace(/\{(\/?)=([a-zA-Z0-9_]+)\}/g, "{$1==$2}")
  let last = 0
  let m
  const appendText = (txt) => {
    if (txt) stack[stack.length - 1].appendChild(document.createTextNode(txt))
  }
  while ((m = rx.exec(norm))) {
    appendText(norm.slice(last, m.index))
    last = rx.lastIndex
    const [, close, tag, val] = m
    if (tag === "w" || tag === "p" || tag === "nw" || tag === "fast" || tag === "outlinecolor" || tag === "cps") continue
    if (close) {
      if (stack.length > 1) stack.pop()
    } else {
      let el
      if (tag === "i") el = document.createElement("em")
      else if (tag === "b") el = document.createElement("strong")
      else if (tag === "u") el = document.createElement("u")
      else if (tag === "s") el = document.createElement("s")
      else if (tag === "a" && val && /^https?:\/\//i.test(val)) {
        el = document.createElement("a")
        el.href = val
        el.target = "_blank"
        el.rel = "noopener"
        el.style.color = "inherit"
        el.style.textDecoration = "underline"
        el.style.pointerEvents = "auto"
      } else {
        el = document.createElement("span")
        if (tag === "=" && val && resolveStyle) {
          const st = resolveStyle(val)
          if (st) {
            if (st.font && resolveFont) el.style.fontFamily = resolveFont(st.font)
            if (st.size) el.style.fontSize = st.size + "px"
            if (st.color) el.style.color = st.color
            if (st.italic) el.style.fontStyle = "italic"
            if (st.bold) el.style.fontWeight = "700"
          }
        } else if (tag === "color" && val) {
          const hex = val.startsWith("#") ? val : "#" + val
          if (/^#[0-9a-fA-F]{3,8}$/.test(hex)) el.style.color = hex
        } else if (tag === "size" && val) {
          if (val.startsWith("+") || val.startsWith("-")) {
            const delta = parseFloat(val)
            if (Number.isFinite(delta)) el.style.fontSize = `calc(1em + ${delta}px)`
          } else {
            const px = parseFloat(val)
            if (Number.isFinite(px) && px > 6 && px < 260) el.style.fontSize = px + "px"
          }
        } else if (tag === "font" && val && resolveFont) {
          const fam = resolveFont(val)
          if (fam) el.style.fontFamily = fam
        } else if (tag === "alpha" && val) {
          const a = parseFloat(val)
          if (Number.isFinite(a)) el.style.opacity = String(Math.max(0, Math.min(1, a)))
        }
      }
      stack[stack.length - 1].appendChild(el)
      stack.push(el)
    }
  }
  appendText(norm.slice(last))
}

function truth(v) {
  if (v === null || typeof v !== "object") return !!v
  if (Array.isArray(v)) return !!v.length
  if (v instanceof Set) return !!v.size
  return !!Object.keys(v).length
}

function warp(name, t) {
  t = Math.max(0, Math.min(1, t))
  if (name === "ease") return 0.5 - Math.cos(t * Math.PI) * 0.5
  if (name === "easein") return t * t
  if (name === "easeout") return 1 - (1 - t) * (1 - t)
  return t
}

export class BSEngine {
  constructor({
    boot,
    ui = null,
    fetchChunk,
    fetchRuChunk,
    fetchTlChunk = null,
    stage,
    audio,
    lang = "en",
    useMobileArt = false,
    onState,
    onScreen,
    onOverlayText,
    storagePrefix = "bs-stp-",
  }) {
    this.boot = boot
    this.ui = ui
    this.fetchChunk = fetchChunk
    this.fetchRuChunk = fetchRuChunk
    this.fetchTlChunk = fetchTlChunk
    this.stage = stage
    this.audio = audio
    this.lang = lang
    this.useMobileArt = useMobileArt
    this.onState = onState || (() => {})
    this.onScreen = onScreen || (() => {})
    this.onOverlayText = onOverlayText || (() => {})
    this.storagePrefix = storagePrefix

    this.layerOrder = boot.layers || ["master", "farback", "back", "front", "inyourface", "transient", "screens", "overlay"]
    this.parallaxMap = boot.parallax || { farback: 40, back: 20, front: -20, inyourface: -40 }

    if (this.stage && ui?.shaders) this.stage.registerShaders(ui.shaders)
    this.backdropOverride = null // Optional drawList items when main_menu or modal screen is active
    this.ruUiStrings = null
    this.inMainMenu = false
    this.activeScreens = new Map() // non-modal screens shown via `show screen` / `renpy.show_screen` (e.g. credits_1..10)
    this._openingWarmed = false

    this.chunks = new Map()
    this.chunkPromises = new Map()
    this.ruChunks = new Map()
    this.ruPromises = new Map()
    this.tlChunks = new Map() // renpyLang -> Map<cid, data>
    this.tlPromises = new Map() // `${renpyLang}:${cid}` -> Promise
    this.activeChunkId = null

    this.layers = new Map(this.layerOrder.map((l) => [l, []]))
    this.layerTransforms = new Map() // layerName -> { at, atl, startMs } for `show layer` / `camera`
    this.tagLayer = new Map() // Ren'Py sticky tag -> layer tracking
    this.activeScreens.clear()
    this.overlayText = null
    this.current = null
    this.lastSay = null // for `extend` speaker appending and keeping `screen say` under `screen choice`
    this.nvlList = []
    this._activeSayChar = null
    this._lastDrawList = []
    this._switchCache = new WeakMap() // spec -> { ver, idx }
    this.history = []
    this.redoHistory = []
    this.backlog = []
    this._stepInFlight = false
    this._imgIndexCache = new WeakMap() // chunk -> { bySorted, byTag }
    this.achievements = this._loadAchievements()
    this.saveSlots = this._loadSaveIndex()
    this.stats = { steps: 0, chunksLoaded: 0, chunkPrefetches: 0, barriersHit: 0 }

    const fakeProgram = {
      version: 1,
      hash: boot.hash,
      defaults: boot.defaults,
      functions: boot.functions,
      pyIrFunctions: boot.pyIrFunctions || null,
      labels: boot.labels,
      code: [],
    }
    this.vm = new VM(fakeProgram, null, {
      project: true,
      entry: boot.entry || "start",
      host: this._buildHost(),
    })
    const initRenpyLang = this._toRenpyLang(lang)
    this.vm.s.vars["_preferences.language"] = initRenpyLang
    this.vm.s.vars["preferences.language"] = initRenpyLang
    if (this.vm.s.vars["persistent.quick_menu"] === undefined) this.vm.s.vars["persistent.quick_menu"] = true
    if (this.vm.s.vars["quick_menu"] === undefined) this.vm.s.vars["quick_menu"] = true
    if (this.vm.s.vars["persistent.parallax_on"] === undefined) this.vm.s.vars["persistent.parallax_on"] = true
    if (this.vm.s.vars["persistent.flickering"] === undefined) this.vm.s.vars["persistent.flickering"] = true
    if (this.vm.s.vars["persistent.ctc"] === undefined) this.vm.s.vars["persistent.ctc"] = true
    if (this.vm.s.vars["persistent.performance_mode"] === undefined) this.vm.s.vars["persistent.performance_mode"] = false
    if (this.vm.s.vars["preferences.afm_enable"] === undefined) this.vm.s.vars["preferences.afm_enable"] = false
    if (this.vm.s.vars["preferences.text_cps"] === undefined) {
      const defCps = Number(ui?.config?.default_text_cps)
      this.vm.s.vars["preferences.text_cps"] = Number.isFinite(defCps) ? defCps : 0
    }

    this._raf = 0
    if (this.stage) this._startLoop()
  }

  _toRenpyLang(lang) {
    if (!lang || lang === "none" || lang === "None") return null
    const avail = new Set(this.boot.languages || Object.keys(this.ui?.translations || {}))
    if (avail.has(lang)) return lang
    if (lang === "ru") return avail.has("russian") ? "russian" : null
    if (lang === "en") return avail.has("english") ? "english" : null
    return lang
  }

  _loadAchievements() {
    try {
      return new Set(JSON.parse(localStorage.getItem(this.storagePrefix + "ach") || "[]"))
    } catch {
      return new Set()
    }
  }
  _saveAchievements() {
    try {
      localStorage.setItem(this.storagePrefix + "ach", JSON.stringify([...this.achievements]))
    } catch {}
  }
  _loadSaveIndex() {
    try {
      return parseSnap(localStorage.getItem(this.storagePrefix + "saves") || "{}")
    } catch {
      return {}
    }
  }
  _persistSaveIndex() {
    try {
      localStorage.setItem(this.storagePrefix + "saves", stringifySnap(this.saveSlots))
    } catch {}
  }

  _buildHost() {
    const self = this
    return {
      "renpy.music.is_playing": ([ch = "music"]) => self.audio?.isPlaying(ch) ?? false,
      "renpy.showing": ([name, layer = "master"]) => {
        const list = self.layers.get(layer) || []
        const tag = String(name || "").split(" ")[0]
        return list.some((it) => it.tag === tag || it.name === name)
      },
      "renpy.has_screen": ([name]) => !!self.ui?.screens?.[name],
      "renpy.get_screen": ([name]) => self.activeScreens.has(name),
      "renpy.activity_available": () => false,
      "renpy.activity_resume": () => null,
      "renpy.activity_end": () => null,
      "renpy.log": () => null,
      "renpy.free_memory": () => {
        self.stage?.gc(true, self._pinnedKeys())
        return null
      },
      "renpy.start_predict": () => null,
      "renpy.stop_predict": () => null,
      "renpy.show_screen": ([name], kw) => {
        if (name && name !== "keymap_screen") self.activeScreens.set(name, kw || {})
        self.onScreen("show", name, kw)
        return null
      },
      "renpy.hide_screen": ([name]) => {
        if (name) self.activeScreens.delete(name)
        self.onScreen("hide", name, {})
        return null
      },
      "renpy.change_language": ([lang]) => {
        self.setLang(lang === "russian" ? "ru" : "en")
        return null
      },
      "renpy.save": ([slot = "1"]) => {
        self.saveSlot(String(slot))
        return null
      },
      "renpy.load": ([slot = "1"]) => {
        self.loadSlot(String(slot))
        return null
      },
      "renpy.unlink_save": ([slot]) => {
        delete self.saveSlots[String(slot)]
        self._persistSaveIndex()
        return null
      },
      "renpy.list_saved_games": ([regexp = ""]) => {
        const rx = regexp ? new RegExp(regexp) : null
        return Object.entries(self.saveSlots)
          .filter(([k]) => !rx || rx.test(k))
          .map(([k, v]) => [k, v.desc || "", null, v.ts || 0])
      },
      "renpy.newest_slot": ([regexp = ""]) => {
        const rx = regexp ? new RegExp(regexp) : null
        let best = null
        for (const [k, v] of Object.entries(self.saveSlots)) {
          if (rx && !rx.test(k)) continue
          if (!best || (v.ts || 0) > best.ts) best = { k, ts: v.ts || 0 }
        }
        return best ? best.k : null
      },
      "renpy.run": ([action]) => {
        self.onScreen("run", action?.raw || String(action || ""), {})
        return null
      },
      "_": ([s = ""]) => self.localizeUi(String(s ?? "")),
      "__": ([s = ""]) => self.localizeUi(String(s ?? "")),
      "renpy.translate_string": ([s = ""]) => self.localizeUi(String(s ?? "")),
      "renpy.quit": () => {
        self.onScreen("quit", null, {})
        return null
      },
      "renpy.input": ([promptTxt = "", defaultVal = ""]) => {
        if (typeof window !== "undefined" && typeof window.prompt === "function" && !navigator.webdriver) {
          const ans = window.prompt(String(promptTxt || ""), String(defaultVal || ""))
          return ans != null ? ans : String(defaultVal || "")
        }
        return String(defaultVal || "Player")
      },
      "renpy.block_rollback": () => null,
      "renpy.fix_rollback": () => null,
      "renpy.checkpoint": () => null,
      "renpy.pause": ([dur = null]) => {
        if (dur === null || dur === undefined) {
          self._pendingPause = { dur: null }
        } else {
          const n = Number(dur)
          if (Number.isFinite(n) && n >= 0.35) self._pendingPause = { dur: Math.min(n, 12.0) }
        }
        return null
      },
      "renpy.jump": ([label]) => {
        if (label && Object.hasOwn(self.boot.labels, String(label))) {
          self._pendingJump = self.boot.labels[String(label)]
        }
        return null
      },
      "renpy.show": ([name, at_list = null, layer = "master"]) => {
        if (name) {
          const parts = Array.isArray(name) ? name.map(String) : String(name).trim().split(/\s+/)
          self._applyVisualOp({ op: "show", name: parts, at: Array.isArray(at_list) ? at_list : [], layer: String(layer || "master") }, self.chunks.get(self.activeChunkId))
        }
        return null
      },
      "renpy.hide": ([name, layer = "master"]) => {
        if (name) {
          const parts = Array.isArray(name) ? name.map(String) : String(name).trim().split(/\s+/)
          self._applyVisualOp({ op: "hide", name: parts, layer: String(layer || "master") }, self.chunks.get(self.activeChunkId))
        }
        return null
      },
      "renpy.music.set_volume": ([vol = 1, delay = 0, ch = "music"], kw = {}) => {
        self.audio?.setVolume(String(kw.channel || ch || "music"), Number(vol) || 0, Number(kw.delay ?? delay) || 0)
        return null
      },
      "renpy.music.play": ([fn, ch = "music"], kw = {}) => {
        const list = Array.isArray(fn) ? fn : [fn]
        const coords = list.map((f) => self._findAsset(f, self.chunks.get(self.activeChunkId)) || self.findUiAsset(f)).filter(Boolean)
        if (coords.length) self.audio?.play(String(kw.channel || ch || "music"), coords, { loop: kw.loop, fadein: Number(kw.fadein || 0) })
        return null
      },
      "renpy.music.stop": ([ch = "music", fadeout = 0], kw = {}) => {
        self.audio?.stop(String(kw.channel || ch || "music"), Number(kw.fadeout ?? fadeout) || 0)
        return null
      },
      "renpy.sound.play": ([fn, ch = "sound"], kw = {}) => {
        const list = Array.isArray(fn) ? fn : [fn]
        const coords = list.map((f) => self._findAsset(f, self.chunks.get(self.activeChunkId)) || self.findUiAsset(f)).filter(Boolean)
        if (coords.length) self.audio?.play(String(kw.channel || ch || "sound"), coords, { loop: kw.loop ?? false, fadein: Number(kw.fadein || 0) })
        return null
      },
      "renpy.sound.stop": ([ch = "sound", fadeout = 0], kw = {}) => {
        self.audio?.stop(String(kw.channel || ch || "sound"), Number(kw.fadeout ?? fadeout) || 0)
        return null
      },
      "renpy.sound.set_volume": ([vol = 1, delay = 0, ch = "sound"], kw = {}) => {
        self.audio?.setVolume(String(kw.channel || ch || "sound"), Number(vol) || 0, Number(kw.delay ?? delay) || 0)
        return null
      },
      "renpy.change_language": ([lang = null]) => {
        self.setLang(lang)
        return null
      },
      "nvl_clear": () => {
        self.nvlList.length = 0
        return null
      },
      "renpy.music.get_playing": ([ch = "music"]) => {
        const st = self.audio?.channels?.get(String(ch || "music"))
        return st && st.playing ? (Array.isArray(st.coord) ? String(st.coord[0]) : String(st.coord || "")) : null
      },
      "renpy.notify": ([msg = ""]) => {
        if (msg) self.onScreen("notify", String(msg), {})
        return null
      },
      "narrator.add_history": ([kind, who, what]) => {
        if (what) {
          self.backlog.push({ pc: self.vm.s.pc, who: who || "", color: null, rawWhat: String(what) })
          if (self.backlog.length > 200) self.backlog.shift()
        }
        return null
      },
      "achievement.grant": ([id]) => {
        if (id) {
          self.achievements.add(String(id))
          self._saveAchievements()
        }
        return null
      },
      "achievement.has": ([id]) => self.achievements.has(String(id)),
      "achievement.sync": () => null,
      "datetime.date.today": () => new Date().toISOString().slice(0, 10),
    }
  }

  chunkIdForPc(pc) {
    const ranges = this.boot.pcRanges
    let lo = 0
    let hi = ranges.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [a, b, cid] = ranges[mid]
      if (pc < a) hi = mid - 1
      else if (pc > b) lo = mid + 1
      else return cid
    }
    return null
  }

  async ensureChunk(cid) {
    if (!cid) return null
    if (this.chunks.has(cid)) return this.chunks.get(cid)
    if (!this.chunkPromises.has(cid)) {
      const p = Promise.resolve(this.fetchChunk(cid)).then((data) => {
        this.chunks.set(cid, data)
        this.stats.chunksLoaded++
        return data
      })
      this.chunkPromises.set(cid, p)
    }
    return this.chunkPromises.get(cid)
  }

  async ensureRuChunk(cid) {
    if (!cid || !this.fetchRuChunk) return null
    if (this.ruChunks.has(cid)) return this.ruChunks.get(cid)
    if (!this.ruPromises.has(cid)) {
      const p = Promise.resolve(this.fetchRuChunk(cid))
        .then((data) => {
          this.ruChunks.set(cid, data || { say: {}, str: {} })
          return this.ruChunks.get(cid)
        })
        .catch(() => ({ say: {}, str: {} }))
      this.ruPromises.set(cid, p)
    }
    return this.ruPromises.get(cid)
  }

  _prefetchSuccessors(cid) {
    const nexts = this.boot.chunkGraph[cid] || []
    for (const nx of nexts.slice(0, 3)) {
      if (!this.chunks.has(nx) && !this.chunkPromises.has(nx)) {
        this.stats.chunkPrefetches++
        this.ensureChunk(nx).catch(() => {})
        if (this.lang === "ru") this.ensureRuChunk(nx).catch(() => {})
      }
    }
  }

  async ensureRuUi() {
    if (this.ruUiStrings || !this.fetchRuChunk) return this.ruUiStrings
    try {
      const d = await this.fetchRuChunk("ui")
      this.ruUiStrings = d?.str || {}
    } catch {
      this.ruUiStrings = {}
    }
    return this.ruUiStrings
  }

  async ensureTlChunk(renpyLang, cid) {
    if (!renpyLang || !cid) return null
    if (renpyLang === "russian" && this.fetchRuChunk && !this.fetchTlChunk) {
      return this.ensureRuChunk(cid)
    }
    if (!this.fetchTlChunk) return null
    let lmap = this.tlChunks.get(renpyLang)
    if (!lmap) {
      lmap = new Map()
      this.tlChunks.set(renpyLang, lmap)
    }
    if (lmap.has(cid)) return lmap.get(cid)
    const pk = `${renpyLang}:${cid}`
    if (!this.tlPromises.has(pk)) {
      const p = Promise.resolve(this.fetchTlChunk(renpyLang, cid))
        .then((data) => {
          lmap.set(cid, data || { say: {}, str: {} })
          return lmap.get(cid)
        })
        .catch(() => ({ say: {}, str: {} }))
      this.tlPromises.set(pk, p)
    }
    return this.tlPromises.get(pk)
  }

  async setLang(lang) {
    this.lang = lang
    const rl = this._toRenpyLang(lang)
    this.vm.s.vars["_preferences.language"] = rl
    this.vm.s.vars["preferences.language"] = rl
    if (rl === "russian" && this.fetchRuChunk && !this.fetchTlChunk) {
      await Promise.all([
        this.ensureRuUi(),
        this.activeChunkId ? this.ensureRuChunk(this.activeChunkId) : Promise.resolve(),
      ])
    } else if (rl && this.activeChunkId && this.fetchTlChunk) {
      await this.ensureTlChunk(rl, this.activeChunkId)
    }
    if (this.current) this.onState(this.current)
    else this.onState(null)
    if (this.overlayText) this.onOverlayText(this.localizeStr(this.activeChunkId, this.overlayText))
  }

  localizeUi(rawText) {
    if (!rawText) return ""
    let s = String(rawText)
    const rl = this._toRenpyLang(this.lang)
    if (rl && this.ui?.translations?.[rl]?.[s]) {
      s = this.ui.translations[rl][s]
    } else if (this.lang === "ru" || rl === "russian") {
      const hit = this.ruUiStrings?.[s] || this.boot.ruCharNames?.[s]
      if (hit) s = hit
    }
    // Strip Ren'Py disambiguation prefix like {#file_time} or {#auto_page}
    return s.replace(/^\{#[^}]*\}/, "")
  }

  findUiAsset(ref) {
    if (!ref || !this.ui) return null
    const low = String(ref).toLowerCase()
    if (this.useMobileArt && this.ui.mobAssets?.[low]) return this.ui.mobAssets[low]
    if (this.useMobileArt && this.ui.mobAssets?.[ref]) return this.ui.mobAssets[ref]
    return this.ui.assets?.[low] || this.ui.assets?.[ref] || null
  }

  localizeWho(whoName) {
    if (!whoName) return ""
    const rl = this._toRenpyLang(this.lang)
    if (rl && this.ui?.translations?.[rl]?.[whoName]) return this.ui.translations[rl][whoName]
    if ((this.lang === "ru" || rl === "russian") && this.boot.ruCharNames?.[whoName]) return this.boot.ruCharNames[whoName]
    return whoName
  }

  localizeSayRaw(pc, rawWhat) {
    const rl = this._toRenpyLang(this.lang)
    const cid = this.chunkIdForPc(pc)
    if (rl && cid) {
      const tlRec = this.tlChunks.get(rl)?.get(cid)?.say?.[String(pc)]
      if (Array.isArray(tlRec) && typeof tlRec[1] === "string") return tlRec[1]
      if (typeof tlRec === "string") return tlRec
    }
    if (this.lang === "ru" || rl === "russian") {
      const ru = cid && this.ruChunks.get(cid)?.say?.[String(pc)]
      if (ru) return Array.isArray(ru) ? ru[1] : ru
    }
    return rawWhat || ""
  }

  localizeSay(pc, rawWhat) {
    return stripTags(this.localizeSayRaw(pc, rawWhat))
  }

  localizeStr(cid, rawText) {
    const rl = this._toRenpyLang(this.lang)
    if (rl && this.ui?.translations?.[rl]?.[rawText]) return this.ui.translations[rl][rawText]
    if (this.lang === "ru" || rl === "russian") {
      const ru = (cid && this.ruChunks.get(cid)?.str?.[rawText]) || this.boot.ruCharNames?.[rawText]
      if (ru) return ru
    }
    return rawText || ""
  }

  localizeMenu(pc, rawText) {
    return stripTags(this.localizeStr(this.chunkIdForPc(pc), rawText))
  }

  fireSayCallback(event) {
    const cb = this._activeSayChar?.callback
    if (!cb || !cb.fn || !this.vm?.pyExec) return
    try {
      const args = [...(cb.args || []), event]
      const kwargs = Object.assign({ interact: true }, cb.kwargs || {})
      if (this.vm.pyExec.hasFunc && this.vm.pyExec.hasFunc(cb.fn)) {
        this.vm.pyExec.callFunc(cb.fn, args, kwargs)
      }
    } catch {}
  }

  async newGame(label = null) {
    this.inMainMenu = false
    this.backdropOverride = null
    this.layers = new Map(this.layerOrder.map((l) => [l, []]))
    this.tagLayer.clear()
    this.activeScreens.clear()
    this.overlayText = null
    this.current = null
    this.lastSay = null
    this.nvlList = []
    this._activeSayChar = null
    this.history = []
    this.redoHistory = []
    this.backlog = []
    this._stepInFlight = false
    this.audio?.stopAll()
    // Exact Ren'Py New Game lifecycle on VersionedObjectGraph:
    // resets all default store variables & mutation log, while preserving initVars,
    // ALL persistent.* (gallery unlocks, deaths, settings), and ALL preferences.*!
    this.vm.resetForNewGame(label || this.boot.entry || "start")
    if (this.vm.s.vars["persistent.quick_menu"] == null) this.vm.s.vars["persistent.quick_menu"] = true
    this.vm.s.vars["quick_menu"] = true
    if (this.vm.s.vars["persistent.parallax_on"] == null) this.vm.s.vars["persistent.parallax_on"] = true
    if (this.vm.s.vars["persistent.flickering"] == null) this.vm.s.vars["persistent.flickering"] = true
    if (this.vm.s.vars["persistent.ctc"] == null) this.vm.s.vars["persistent.ctc"] = true
    if (this.vm.s.vars["persistent.performance_mode"] == null) this.vm.s.vars["persistent.performance_mode"] = false
    if (this.vm.s.vars["preferences.afm_enable"] == null) this.vm.s.vars["preferences.afm_enable"] = false
    return this.start(label || this.boot.entry || "start")
  }

  async warmOpening() {
    if (this._openingWarmed || !this.stage) return
    this._openingWarmed = true
    const op = this.boot.openingPredict
    if (!op) return
    try {
      const ch = await this.ensureChunk(op.chunk)
      if (!ch) return
      for (const imgName of op.i || []) {
        const res = this._resolveImage(imgName, 0, ch)
        if (res?.kind === "image" && res.coord) this.stage.preload(res.coord, 1)
      }
      for (const af of op.a || []) {
        const coord = this._findAsset(af, ch)
        if (coord) this.audio?.preload(coord)
      }
    } catch {}
  }

  enterMainMenu() {
    this.inMainMenu = true
    this.activeScreens.clear()
    this.audio?.stopAll()
    const mm = this.ui?.config?.main_menu_music
    if (mm) {
      const coord = this.findUiAsset(mm)
      if (coord) this.audio?.play("music", [coord], { loop: true, fadein: 0.4 })
    }
    this.onState(null)
    // Pre-warm opening chapter assets in background while player is on Main Menu!
    setTimeout(() => this.warmOpening(), 120)
  }

  async start(label = null) {
    this.inMainMenu = false
    this.backdropOverride = null
    if (label && Object.hasOwn(this.boot.labels, label)) {
      this.vm.s.pc = this.boot.labels[label]
    }
    const cid = this.chunkIdForPc(this.vm.s.pc)
    await this.ensureChunk(cid)
    if (this.lang === "ru") {
      await Promise.all([this.ensureRuChunk(cid), this.ensureRuUi()])
    }
    this.activeChunkId = cid
    this._prefetchSuccessors(cid)
    return this.step()
  }

  async step(choice = null) {
    if (this._stepInFlight) return this.current
    if (choice === null && this.activeScreens.has("disableclick")) return this.current
    // Ren'Py click semantics: if a non-forced visual transition is mid-flight, finish it cleanly
    if (choice === null && this.stage?.transition) {
      this.stage.finishTransition()
    }
    this._stepInFlight = true
    try {
      return await this._stepInner(choice)
    } finally {
      this._stepInFlight = false
    }
  }

  async _stepInner(choice = null) {
    if (this.current?.type === "say" && this._activeSayChar) {
      this.fireSayCallback("end")
      this._activeSayChar = null
    }
    if (this.current && this.current.type !== "end" && this.current.type !== "pause") {
      // O(delta) VersionedObjectGraph checkpoint — records ONLY scene/audio meta + logPos!
      // Zero full-store cloning per click!
      this.vm.checkpoint(this._captureSceneMeta())
    }
    const vm = this.vm
    const s = vm.s
    let pendingChoice = choice
    let sawOverlayOrVisual = false

    for (let guard = 0; guard < 5000; guard++) {
      if (s.pc === -1) {
        this.current = { type: "end" }
        this.onState(this.current)
        return this.current
      }
      const pc = s.pc
      const cid = this.chunkIdForPc(pc)
      if (!cid) {
        this.current = { type: "end" }
        this.onState(this.current)
        return this.current
      }
      if (cid !== this.activeChunkId) {
        this.activeChunkId = cid
        this._prefetchSuccessors(cid)
      }
      const chunk = this.chunks.get(cid) || (await this.ensureChunk(cid))
      const rl = this._toRenpyLang(this.lang)
      if (rl && this.fetchTlChunk && !this.tlChunks.get(rl)?.has(cid)) {
        await this.ensureTlChunk(rl, cid)
      } else if (this.lang === "ru" && this.fetchRuChunk && !this.ruChunks.has(cid)) {
        await this.ensureRuChunk(cid)
      }
      const ins = chunk.code[String(pc)]
      if (!ins) {
        this.current = { type: "end" }
        this.onState(this.current)
        return this.current
      }

      const [op, next, x] = ins
      this.stats.steps++

      const vop = chunk.vops[String(pc)]
      if (vop) {
        if (vop.op === "call_screen" && this.stage) {
          s.pc = next
          this.current = { type: "call_screen", pc, chunk: cid, screen: vop.screen }
          this.onState(this.current)
          return this.current
        }
        if (vop.op === "pause" && this.stage) {
          const hasVisual = sawOverlayOrVisual || this.activeScreens.size > 0 || !!this.overlayText
          if (hasVisual && (vop.dur === null || vop.dur >= 0.35)) {
            s.pc = next
            this.current = { type: "pause", pc, chunk: cid, dur: vop.dur === null ? null : Math.min(vop.dur, 12.0) }
            this.onState(this.current)
            return this.current
          }
        }
        this._applyVisualOp(vop, chunk)
        if (vop.op === "show_text" || vop.op === "scene" || vop.op === "show" || vop.op === "show_screen") {
          sawOverlayOrVisual = true
        }
      }
      const aop = chunk.audio[String(pc)]
      if (aop) this._applyAudioOp(aop, chunk)

      if (op === "say") {
        s.pc = next
        const sayRec = chunk.say[String(pc)] || [null, ""]
        const whoKey = sayRec[0]
        const rawWhat = sayRec[1] ?? ""
        const interact = sayRec.length >= 3 ? sayRec[2] !== false : true

        const normHex = (c) => {
          if (typeof c !== "string") return c
          const t = c.trim()
          if (t && !t.startsWith("#") && /^[0-9a-fA-F]{3,8}$/.test(t)) return "#" + t
          return t
        }

        let whoName = null
        let whoColor = null
        let whatColor = null
        let outline = null
        let whatOutlines = null
        let whoOutlines = null
        let whatStyle = null
        let whoStyle = null
        let whatTextAlign = null
        let hideWho = false
        let charKey = whoKey
        let whatPrefix = ""
        let whatSuffix = ""
        let charKind = "adv"
        let charObj = null
        let combinedParts = [{ pc, rawWhat }]

        if (whoKey === "extend" && this.lastSay) {
          whoName = this.lastSay.who
          whoColor = this.lastSay.color
          whatColor = this.lastSay.whatColor
          outline = this.lastSay.outline
          whatOutlines = this.lastSay.whatOutlines
          whoOutlines = this.lastSay.whoOutlines
          whatStyle = this.lastSay.whatStyle
          whoStyle = this.lastSay.whoStyle
          whatTextAlign = this.lastSay.whatTextAlign
          hideWho = this.lastSay.hideWho
          charKey = this.lastSay.whoKey
          whatPrefix = this.lastSay.whatPrefix || ""
          whatSuffix = this.lastSay.whatSuffix || ""
          charKind = this.lastSay.kind || "adv"
          charObj = charKey ? this.boot.characters[charKey] : null
          combinedParts = [...this.lastSay.parts, { pc, rawWhat }]
        } else {
          const ch = whoKey ? this.boot.characters[whoKey] : null
          charObj = ch
          whoName = ch ? ch.name : whoKey
          whoColor = normHex(ch?.color || ch?.who_color) || null
          whatColor = normHex(ch?.what_color) || null
          outline = ch?.outline || null
          whatOutlines = ch?.what_outlines || null
          whoOutlines = ch?.who_outlines || null
          whatStyle = ch?.what_style || null
          whoStyle = ch?.who_style || null
          whatTextAlign = ch?.what_text_align ?? null
          whatPrefix = ch?.what_prefix || ""
          whatSuffix = ch?.what_suffix || ""
          charKind = ch?.kind || (ch?.screen === "nvl" ? "nvl" : "adv")
          hideWho = typeof whoColor === "string" && /^#[0-9a-fA-F]{6}00$/.test(whoColor)
        }

        const nw = /\{nw\}/.test(rawWhat || "")
        const visibleText = stripTags(rawWhat).trim()

        if (!interact) {
          if (visibleText) {
            this.lastSay = {
              type: "say",
              pc,
              chunk: cid,
              whoKey: charKey,
              who: whoName,
              color: whoColor,
              whatColor,
              outline,
              whatOutlines,
              whoOutlines,
              whatStyle,
              whoStyle,
              whatTextAlign,
              whatPrefix,
              whatSuffix,
              kind: charKind,
              hideWho,
              rawWhat,
              parts: combinedParts,
              nw: false,
            }
            if (charKind === "nvl") {
              this.nvlList.push({ who: hideWho ? null : whoName, what: whatPrefix + rawWhat + whatSuffix, who_color: whoColor, what_color: whatColor })
              if (this.nvlList.length > 40) this.nvlList.shift()
            }
          }
          continue
        }

        if (nw && !visibleText) {
          const wm = /\{w=([0-9.]+)\}/.exec(rawWhat || "")
          const dur = wm ? parseFloat(wm[1]) : 0.25
          if (this.stage && dur >= 0.08) {
            this.current = { type: "pause", pc, chunk: cid, dur: Math.min(dur, 8.0), silent: true }
            this._runPredict(pc, next, chunk)
            this.onState(this.current)
            return this.current
          }
          continue
        }

        const wm = /\{w=([0-9.]+)\}/.exec(rawWhat || "")
        const waitSec = wm ? parseFloat(wm[1]) : null
        this._activeSayChar = charObj || null
        if (charKind === "nvl") {
          this.nvlList.push({ who: hideWho ? null : whoName, what: whatPrefix + rawWhat + whatSuffix, who_color: whoColor, what_color: whatColor })
          if (this.nvlList.length > 40) this.nvlList.shift()
        }
        this.current = {
          type: "say",
          pc,
          chunk: cid,
          whoKey: charKey,
          who: whoName,
          color: whoColor,
          whatColor,
          outline,
          whatOutlines,
          whoOutlines,
          whatStyle,
          whoStyle,
          whatTextAlign,
          whatPrefix,
          whatSuffix,
          kind: charKind,
          hideWho,
          rawWhat,
          parts: combinedParts,
          nw,
          waitSec,
        }
        this.lastSay = this.current
        this.backlog.push({ pc, who: hideWho ? "" : whoName, color: whatColor, rawWhat: whatPrefix + rawWhat + whatSuffix })
        if (this.backlog.length > 200) this.backlog.shift()
        this.fireSayCallback("show")
        this._runPredict(pc, next, chunk)
        this.onState(this.current)
        return this.current
      }

      if (op === "menu") {
        const valid = x.filter((row) => truth(vm.expr(row[1])))
        if (!valid.length) {
          s.pc = next
          continue
        }
        if (pendingChoice === null) {
          const captions = chunk.menus[String(pc)] || {}
          this.current = {
            type: "menu",
            pc,
            chunk: cid,
            items: valid.map(([slot]) => ({
              slot,
              raw: captions[String(slot)] || `Choice ${slot}`,
            })),
          }
          this._runPredict(pc, next, chunk)
          this.onState(this.current)
          return this.current
        }
        const picked = valid.find((r) => r[0] === pendingChoice)
        if (!picked) throw new Error("Invalid menu choice " + pendingChoice)
        s.pc = picked[2]
        pendingChoice = null
        continue
      }

      let dst = next
      switch (op) {
        case "label":
        case "next":
        case "voice":
        case "effect":
          break
        case "jump":
          dst = x
          break
        case "call":
          s.stack.push(next)
          dst = x
          break
        case "return":
          vm.write("_return", vm.expr(x))
          dst = s.stack.pop() ?? -1
          break
        case "python":
          try {
            vm.suite(x)
          } catch {
            this.stats.barriersHit++
          }
          break
        case "if":
          for (const [cond, target] of x) {
            try {
              if (truth(vm.expr(cond))) {
                dst = target
                break
              }
            } catch {
              this.stats.barriersHit++
            }
          }
          break
        case "block": {
          const ir = chunk.py_ir?.[String(pc)]
          this._pendingPause = null
          this._pendingJump = null
          if (Array.isArray(ir) && vm.pyExec) {
            try {
              vm.pyExec.execBlock(ir)
              vm.trace.pyIrBlocks++
            } catch {
              this.stats.barriersHit++
            }
          } else {
            this.stats.barriersHit++
          }
          if (this._pendingJump !== null) {
            dst = this._pendingJump
            this._pendingJump = null
            break
          }
          if (this._pendingPause !== null) {
            const pRec = this._pendingPause
            this._pendingPause = null
            s.pc = next
            this.current = { type: "pause", pc, chunk: cid, dur: pRec.dur }
            this.onState(this.current)
            return this.current
          }
          dst = next
          break
        }
        default:
          break
      }
      s.pc = dst
    }
    throw new Error("Step limit exceeded")
  }

  _runPredict(pc, nextPc, chunk) {
    if (!this.stage && !this.audio) return
    const pred = chunk.predict?.[String(pc)]
    if (pred) {
      for (const imgName of pred.i || []) {
        const res = this._resolveImage(imgName, 0, chunk)
        if (res?.kind === "image" && res.coord) this.stage?.preload(res.coord, 1)
        else if (res?.kind === "movie" && res.coord) this.stage?.preloadMovie(res.coord, res.loop)
      }
      for (const af of pred.a || []) {
        const coord = this._findAsset(af, chunk)
        if (coord) this.audio?.preload(coord)
      }
      for (const dstCid of pred.c || []) {
        if (!this.chunks.has(dstCid) && !this.chunkPromises.has(dstCid)) {
          this.stats.chunkPrefetches++
          this.ensureChunk(dstCid).catch(() => {})
          if (this.lang === "ru") this.ensureRuChunk(dstCid).catch(() => {})
        }
      }
    }
    this._prefetchLookahead(nextPc, chunk)
  }

  _prefetchLookahead(startPc, chunk) {
    if (!this.stage && !this.audio) return
    let pc = startPc
    for (let i = 0; i < 10 && pc >= 0; i++) {
      const ins = chunk.code[String(pc)]
      if (!ins) break
      const vop = chunk.vops[String(pc)]
      if (vop && (vop.op === "scene" || vop.op === "show") && vop.name?.length) {
        const res = this._resolveImage(vop.name.join(" "), 0, chunk)
        if (res?.kind === "image" && res.coord) this.stage?.preload(res.coord, 1)
        else if (res?.kind === "movie" && res.coord) this.stage?.preloadMovie(res.coord, res.loop)
      }
      const aop = chunk.audio[String(pc)]
      if (aop && aop.op === "voice" && aop.file) {
        const coord = this._findAsset(aop.file, chunk)
        if (coord) this.audio?.preload(coord)
      }
      if (ins[0] === "jump") pc = ins[2]
      else if (ins[0] === "if" || ins[0] === "menu" || ins[0] === "return") break
      else pc = ins[1]
    }
  }

  async finishCallScreen(retVal = null) {
    this.vm.write("_return", retVal)
    return this.step()
  }

  _getChunkImgIndex(ch) {
    if (!ch) return null
    let idx = this._imgIndexCache.get(ch)
    if (idx) return idx
    const bySorted = new Map()
    const byTag = new Map()
    for (const k of Object.keys(ch.images || {})) {
      const parts = k.split(" ")
      const tag = parts[0]
      const attrs = parts.slice(1)
      const sortedKey = tag + "|" + attrs.slice().sort().join(" ")
      if (!bySorted.has(sortedKey)) bySorted.set(sortedKey, k)
      if (!byTag.has(tag)) byTag.set(tag, [])
      byTag.get(tag).push({ name: k, attrs: new Set(attrs), len: attrs.length })
    }
    idx = { bySorted, byTag }
    this._imgIndexCache.set(ch, idx)
    return idx
  }

  _lookupCanonicalImage(tag, attrs, preferredChunk) {
    const exact = attrs.length ? tag + " " + attrs.join(" ") : tag
    const [direct] = this._findImageSpec(exact, preferredChunk)
    if (direct) return exact
    const sortedKey = tag + "|" + attrs.slice().sort().join(" ")
    const checkList = preferredChunk ? [preferredChunk, ...[...this.chunks.values()].filter((c) => c !== preferredChunk)] : [...this.chunks.values()]
    for (const ch of checkList) {
      const idx = this._getChunkImgIndex(ch)
      const hit = idx?.bySorted.get(sortedKey)
      if (hit) return hit
    }
    return null
  }

  _resolveShowName(layerName, tag, rawName, preferredChunk) {
    const parts = (rawName || "").split(" ").filter(Boolean)
    const attrs = parts.slice(1)
    // 1. Exact or attribute-order-independent match
    const direct = this._lookupCanonicalImage(tag, attrs, preferredChunk)
    if (direct) return direct
    // 2. Sticky attributes from currently shown image with the same tag (Ren'Py choose_image)
    const list = this.layers.get(layerName) || []
    const prev = list.find((it) => it.tag === tag)
    if (prev?.name) {
      // Tag-only `show narrator at screenshake` / `show bg at collapse`: preserve current full image name!
      if (!attrs.length) return prev.name
      const prevAttrs = prev.name.split(" ").slice(1)
      const desired = new Set(attrs)
      const extras = prevAttrs.filter((a) => !desired.has(a))
      // Try keeping all non-conflicting previous attributes, then dropping one-by-one
      for (let mask = (1 << Math.min(extras.length, 6)) - 1; mask >= 1; mask--) {
        const merged = [...attrs]
        for (let b = 0; b < Math.min(extras.length, 6); b++) {
          if (mask & (1 << b)) merged.push(extras[b])
        }
        const hit = this._lookupCanonicalImage(tag, merged, preferredChunk)
        if (hit) return hit
      }
    }
    // 3. Minimal-superset fallback (e.g. `mound talk` -> `mound neutral talk`)
    if (attrs.length) {
      const checkList = preferredChunk ? [preferredChunk, ...[...this.chunks.values()].filter((c) => c !== preferredChunk)] : [...this.chunks.values()]
      let best = null
      for (const ch of checkList) {
        const cands = this._getChunkImgIndex(ch)?.byTag.get(tag)
        if (!cands) continue
        for (const c of cands) {
          if (attrs.every((a) => c.attrs.has(a))) {
            const score = c.len * 10 - (c.attrs.has("neutral") ? 2 : 0)
            if (!best || score < best.score) best = { name: c.name, score }
          }
        }
        if (best) return best.name
      }
    }
    return rawName
  }

  _extractInheritableProps(props) {
    const KEEP = ["xpos", "ypos", "xalign", "yalign", "xanchor", "yanchor", "xzoom", "yzoom", "zoom", "rotate", "alpha"]
    const out = {}
    for (const k of KEEP) {
      if (typeof props[k] === "number") out[k] = props[k]
    }
    return Object.keys(out).length ? out : null
  }

  _applyVisualOp(vop, chunk) {
    if (vop.op === "showlayer" || vop.op === "camera") {
      const layerName = vop.layer || "master"
      if (vop.atl || (vop.at && vop.at.length)) {
        this.layerTransforms.set(layerName, { at: vop.at || [], atl: vop.atl || null, startMs: performance.now() })
      } else {
        this.layerTransforms.delete(layerName)
      }
      return
    }
    if (vop.op === "show_screen") {
      const screenArgs = vop.args?.length ? { _args: vop.args } : {}
      if (vop.screen && vop.screen !== "keymap_screen") this.activeScreens.set(vop.screen, screenArgs)
      this.onScreen("show", vop.screen, screenArgs)
      return
    }
    if (vop.op === "hide_screen") {
      if (vop.screen) this.activeScreens.delete(vop.screen)
      this.onScreen("hide", vop.screen, {})
      return
    }
    if (vop.op === "call_screen") {
      this.onScreen("call", vop.screen, {})
      return
    }
    if (vop.op === "show_text") {
      // STP uses {color=#FFFFFF00}...{/color} for invisible screen-reader-only chapter labels.
      if (/^\{color=#[0-9a-fA-F]{6}00\}/.test(String(vop.text || "").trim())) return
      this.overlayText = vop.text
      this.onOverlayText(this.localizeStr(chunk.id, vop.text))
      return
    }
    if (vop.op === "hide_text") {
      this.overlayText = null
      this.onOverlayText(null)
      return
    }
    if (vop.op === "pause") return
    const explicitLayer = vop.layer || null
    const tag = vop.tag || (vop.name && vop.name[0])
    let layerName = explicitLayer || "master"
    // Ren'Py sticky layer lookup: if hide/show omits onlayer and tag lives on another layer, target it
    if (!explicitLayer && (vop.op === "hide" || vop.op === "show") && tag) {
      const masterList = this.layers.get("master") || []
      if (!masterList.some((it) => it.tag === tag)) {
        const sticky = this.tagLayer.get(tag)
        if (sticky && (this.layers.get(sticky) || []).some((it) => it.tag === tag)) {
          layerName = sticky
        }
      }
    }
    if (!this.layers.has(layerName)) this.layers.set(layerName, [])
    const list = this.layers.get(layerName)
    const now = performance.now()

    if (vop.op === "scene") {
      if (layerName === "master" && this.overlayText) {
        this.overlayText = null
        this.onOverlayText(null)
      }
      for (const old of list) {
        if (this.tagLayer.get(old.tag) === layerName) this.tagLayer.delete(old.tag)
      }
      list.length = 0
      if (vop.name && vop.name.length) {
        const rawFull = vop.name.join(" ")
        const full = this._resolveShowName(layerName, tag, rawFull, chunk)
        list.push(this._makeLayerItem(tag, full, vop.at || [], vop.zorder ?? 0, chunk.id, vop.atl, null, now))
        this.tagLayer.set(tag, layerName)
      }
    } else if (vop.op === "show") {
      const rawFull = (vop.name || []).join(" ")
      const full = this._resolveShowName(layerName, tag, rawFull, chunk)
      const idx = list.findIndex((it) => it.tag === tag)
      const prev = idx >= 0 ? list[idx] : null
      const hasNewAt = !!(vop.at && vop.at.length)
      const hasNewAtl = !!vop.atl
      const atChanged = hasNewAt || hasNewAtl
      let nextAt = hasNewAt ? vop.at : prev ? prev.at : []
      let nextAtl = hasNewAtl ? vop.atl : !hasNewAt && prev ? prev.inlineAtl : null
      let inheritedProps = prev ? prev.inheritedProps || null : null
      let startMs = now

      if (prev) {
        if (atChanged) {
          // Ren'Py Transform.take_state(old): preserve static placement/scale/alpha from previous transform!
          const prevEval = this._evalTransformProps(prev.at, prev.inlineAtl, now - prev.startMs, prev.inheritedProps)
          inheritedProps = this._extractInheritableProps(prevEval.props)
          startMs = now
        } else {
          // Same transform (e.g. talk <-> neutral swap): keep animation phase so sprites/doors NEVER jerk!
          startMs = prev.startMs
        }
      }

      const item = this._makeLayerItem(
        tag,
        full,
        nextAt,
        vop.zorder ?? (prev ? prev.zorder : 0),
        chunk.id,
        nextAtl,
        inheritedProps,
        startMs,
      )
      if (idx >= 0) {
        list[idx] = item
      } else if (vop.behind?.length) {
        const bIdx = list.findIndex((it) => vop.behind.includes(it.tag))
        if (bIdx >= 0) list.splice(bIdx, 0, item)
        else list.push(item)
      } else {
        list.push(item)
      }
      this.tagLayer.set(tag, layerName)
      list.sort((a, b) => (a.zorder || 0) - (b.zorder || 0))
    } else if (vop.op === "hide") {
      const idx = list.findIndex((it) => it.tag === tag)
      if (idx >= 0) list.splice(idx, 1)
      if (this.tagLayer.get(tag) === layerName) this.tagLayer.delete(tag)
    } else if (vop.op === "with" && vop.tr) {
      let tr = vop.tr
      if (tr.kind === "named" && tr.name && this.boot.transitions?.[tr.name]) {
        tr = this.boot.transitions[tr.name]
      }
      let maskCoord = null
      if (tr.kind === "imagedissolve" && tr.img) {
        maskCoord = this._findAsset(tr.img, chunk) || this.findUiAsset(tr.img)
      }
      this.stage?.startTransition(tr, maskCoord)
    }
  }

  _applyAudioOp(aop, chunk) {
    if (!this.audio) return
    const mapCoord = (f) => this._findAsset(f, chunk)
    if (aop.op === "voice" && aop.file) {
      this.audio.voice(mapCoord(aop.file))
    } else if (aop.op === "play" && aop.files?.length) {
      const coords = aop.files.map(mapCoord).filter(Boolean)
      if (coords.length) this.audio.play(aop.channel || "music", coords, { fadein: aop.fadein, loop: aop.loop })
    } else if (aop.op === "queue" && aop.files?.length) {
      const coords = aop.files.map(mapCoord).filter(Boolean)
      if (coords.length) this.audio.queue(aop.channel || "music", coords)
    } else if (aop.op === "stop") {
      this.audio.stop(aop.channel || "music", aop.fadeout || 0)
    } else if (aop.op === "volume" && aop.raw) {
      const m = /^([0-9.]+)(?:\s*,\s*delay=([0-9.]+))?/.exec(aop.raw)
      const chm = /channel=['"]([^'"]+)['"]/.exec(aop.raw)
      if (m) this.audio.setVolume(chm ? chm[1] : "music", parseFloat(m[1]), m[2] ? parseFloat(m[2]) : 0)
    }
  }

  _makeLayerItem(tag, name, at, zorder, chunkId, inlineAtl = null, inheritedProps = null, startMs = null) {
    const item = {
      tag,
      name,
      at: at || [],
      zorder: zorder || 0,
      chunkId,
      inlineAtl,
      inheritedProps: inheritedProps || null,
      startMs: startMs != null ? startMs : performance.now(),
      _needsAnimSync: startMs == null,
    }
    const chunk = this.chunks.get(chunkId)
    if (chunk) {
      const res = this._resolveImage(name, 0, chunk)
      this._preloadResolved(res, 0)
    }
    return item
  }

  _preloadResolved(res, priority = 1) {
    if (!res || !this.stage) return
    if (res.kind === "image" && res.coord) this.stage.preload(res.coord, priority)
    else if (res.kind === "movie" && res.coord) this.stage.preloadMovie(res.coord, res.loop)
    else if (res.kind === "composite" && Array.isArray(res.children)) {
      for (const ch of res.children) this._preloadResolved(ch.item, priority)
    }
  }

  _findImageSpec(name, preferredChunk) {
    if (preferredChunk?.images?.[name]) return [preferredChunk.images[name], preferredChunk]
    for (const ch of this.chunks.values()) {
      if (ch.images?.[name]) return [ch.images[name], ch]
    }
    return [null, preferredChunk]
  }

  _findAsset(ref, preferredChunk) {
    if (!ref) return null
    const pick = (ch) => {
      if (!ch) return null
      if (this.useMobileArt && ch.mobAssets?.[ref]) return ch.mobAssets[ref]
      return ch.assets?.[ref] || null
    }
    const direct = pick(preferredChunk)
    if (direct) return direct
    for (const ch of this.chunks.values()) {
      const hit = pick(ch)
      if (hit) return hit
    }
    return null
  }

  _applyAtlOps(ops, elapsedMs, props) {
    let boil = false
    if (!ops || !ops.length) return boil
    const steps = []
    let hasRepeat = false
    let totalDur = 0
    for (const st of ops) {
      if (st.op === "repeat") {
        hasRepeat = true
        continue
      }
      if (st.op !== "step") continue
      const dur = typeof st.dur === "number" ? st.dur * 1000 : 0
      steps.push({ dur, warper: st.warper || "linear", props: st.props || {} })
      totalDur += dur
    }
    let t = hasRepeat && totalDur > 0 ? elapsedMs % totalDur : elapsedMs
    for (const st of steps) {
      if (st.props.shader && String(st.props.shader).includes("distortion")) boil = true
      if (st.dur <= 0) {
        for (const [k, v] of Object.entries(st.props)) if (typeof v === "number") props[k] = v
        continue
      }
      if (t <= 0) break
      const f = warp(st.warper, Math.min(1, t / st.dur))
      for (const [k, v] of Object.entries(st.props)) {
        if (typeof v !== "number") continue
        const prev = props[k] ?? (k === "alpha" || k.includes("zoom") ? 1 : 0)
        props[k] = prev + (v - prev) * f
      }
      t -= st.dur
    }
    return boil
  }

  _applyShaderTransform(tfName, props, uniforms) {
    if (!tfName) return null
    const uiTf = this.ui?.transforms?.[tfName]
    if (!uiTf?.static) return null
    let shader = null
    for (const [k, v] of Object.entries(uiTf.static)) {
      if (k === "shader" && typeof v === "string") shader = v
      else if (k.startsWith("u_") && typeof v === "number") uniforms[k] = v
      else if (typeof v === "number") props[k] = v
    }
    return shader
  }

  _evalTransformProps(atList, inlineAtl, elapsedMs, inheritedProps = null) {
    const props = inheritedProps ? Object.assign({}, inheritedProps) : {}
    const uniforms = {}
    let shader = null
    for (const rawTf of atList || []) {
      const s = String(rawTf).trim()
      const paren = s.indexOf("(")
      const nm = (paren >= 0 ? s.slice(0, paren) : s).trim()
      // Parse Position(xpos=..., ypos=..., ...) / Transform(...) kwargs directly!
      if ((nm === "Position" || nm === "Transform") && paren >= 0) {
        if (nm === "Position") props._fromPosition = true
        const inner = s.slice(paren + 1, s.lastIndexOf(")"))
        const rx = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(-?[0-9]+(?:\.[0-9]+)?)/g
        let m
        while ((m = rx.exec(inner))) {
          props[m[1]] = parseFloat(m[2])
        }
        continue
      }
      if (nm === "left") Object.assign(props, { xalign: 0.15, yalign: 1.0 })
      else if (nm === "right") Object.assign(props, { xalign: 0.85, yalign: 1.0 })
      else if (nm === "center" || nm === "mid" || nm === "truecenter") {
        Object.assign(props, { xalign: 0.5, yalign: nm === "truecenter" ? 0.5 : 1.0 })
      } else if (nm === "flip" || nm === "xflip") {
        props.xzoom = -1.0
      } else if (nm === "yflip") {
        props.yzoom = -1.0
      }
      const sh = this._applyShaderTransform(nm, props, uniforms)
      if (sh) shader = sh
      const uiSteps = this.ui?.transforms?.[nm]?.steps
      if (uiSteps) {
        const sh2 = evalAtlBlock(uiSteps, elapsedMs, props, uniforms)
        if (sh2) shader = sh2
      } else {
        const tf = this.boot.transforms?.[nm]
        if (tf?.ops) {
          const sh2 = evalAtlBlock(tf.ops, elapsedMs, props, uniforms)
          if (sh2) shader = sh2
        }
      }
    }
    if (inlineAtl) {
      const sh3 = evalAtlBlock(inlineAtl, elapsedMs, props, uniforms)
      if (sh3) shader = sh3
    }
    return { props, shader, uniforms }
  }

  _resolveImage(name, elapsedMs, chunk, depth = 0) {
    if (!name || depth > 9) return null
    let spec = null
    let owner = chunk
    if (typeof name === "object") {
      spec = name
    } else {
      ;[spec, owner] = this._findImageSpec(name, chunk)
      if (!spec) {
        const coord = this._findAsset(name, chunk) || this.findUiAsset(name)
        if (coord) return { kind: "image", coord, shader: null, uniforms: {} }
        if (name === "bg black" || name === "black") return { kind: "solid", color: "#000000" }
        return null
      }
    }
    if (spec.kind === "solid") return { kind: "solid", color: spec.color || "#000000" }
    if (spec.kind === "null") return null
    if (spec.kind === "ref") return this._resolveImage(spec.name, elapsedMs, owner, depth + 1)
    if (spec.kind === "offset") {
      const sub = this._resolveImage(spec.child, elapsedMs, owner, depth + 1)
      if (!sub) return null
      const [ox, oy] = Array.isArray(spec.pos) ? spec.pos : [0, 0]
      sub.extraProps = Object.assign({}, sub.extraProps, { xoffset: (sub.extraProps?.xoffset || 0) + ox, yoffset: (sub.extraProps?.yoffset || 0) + oy })
      return sub
    }
    if (spec.kind === "while_speaking") {
      const curSp = this.vm.graph ? this.vm.graph.readVar("speaking") : this.vm.s.vars["speaking"]
      const target = curSp === spec.name ? spec.speaking : spec.done
      return this._resolveImage(target, elapsedMs, owner, depth + 1)
    }
    if (spec.kind === "file") {
      const coord = this._findAsset(spec.path, owner) || this.findUiAsset(spec.path)
      return coord ? { kind: "image", coord, shader: null, uniforms: {} } : null
    }
    if (spec.kind === "movie") {
      const coord = this._findAsset(spec.play, owner) || this.findUiAsset(spec.play)
      if (!coord) return null
      let startCoord = null
      if (spec.start_image) {
        const sub = this._resolveImage(spec.start_image, 0, owner, depth + 1)
        if (sub?.kind === "image" && sub.coord) startCoord = sub.coord
      }
      return {
        kind: "movie",
        coord,
        loop: spec.loop !== false,
        sideMask: !!spec.side_mask,
        size: Array.isArray(spec.size) ? spec.size : null,
        startCoord,
      }
    }
    if (spec.kind === "switch") {
      const gVer = this.vm.graph?.version ?? -1
      const cached = gVer >= 0 ? this._switchCache.get(spec) : null
      let pickedIdx = -1
      if (cached && cached.ver === gVer) {
        pickedIdx = cached.idx
      } else {
        for (let bi = 0; bi < (spec.branches || []).length; bi++) {
          const [cond] = spec.branches[bi]
          try {
            if (truth(this.vm.expr(cond))) {
              pickedIdx = bi
              break
            }
          } catch {}
        }
        if (gVer >= 0) this._switchCache.set(spec, { ver: gVer, idx: pickedIdx })
      }
      if (pickedIdx < 0) return null
      const [, ref] = spec.branches[pickedIdx]
      const sub = this._resolveImage(ref[0], elapsedMs, owner, depth + 1)
      if (sub && ref[1]) {
        const uniforms = sub.uniforms || {}
        const extraProps = {}
        const sh = this._applyShaderTransform(ref[1], extraProps, uniforms)
        if (sh) sub.shader = sh
        sub.uniforms = uniforms
        if (Object.keys(extraProps).length) sub.extraProps = Object.assign(sub.extraProps || {}, extraProps)
      }
      return sub
    }
    if (spec.kind === "composite") {
      const layers = spec.layers || []
      const children = []
      for (let i = 0; i + 1 < layers.length; i += 2) {
        const pos = Array.isArray(layers[i]) ? layers[i] : [0, 0]
        const childSpec = layers[i + 1]
        if (typeof childSpec !== "string" && (typeof childSpec !== "object" || !childSpec)) continue
        const sub = this._resolveImage(childSpec, elapsedMs, owner, depth + 1)
        if (sub) children.push({ x: Number(pos[0]) || 0, y: Number(pos[1]) || 0, item: sub })
      }
      if (!children.length) return null
      return { kind: "composite", size: Array.isArray(spec.size) ? spec.size : null, children }
    }
    if (spec.kind === "scale") {
      const sub = this._resolveImage(spec.src, elapsedMs, owner, depth + 1)
      if (!sub) return null
      if (Array.isArray(spec.size) && spec.size.length === 2) sub.explicitSize = spec.size
      else if (Array.isArray(spec.factor)) {
        sub.extraProps = Object.assign({}, sub.extraProps, { xzoom: spec.factor[0], yzoom: spec.factor[1] ?? spec.factor[0] })
      }
      return sub
    }
    if (spec.kind === "flip") {
      const sub = this._resolveImage(spec.src, elapsedMs, owner, depth + 1)
      if (!sub) return null
      sub.extraProps = Object.assign({}, sub.extraProps, {
        ...(spec.h ? { xzoom: -1 } : null),
        ...(spec.v ? { yzoom: -1 } : null),
      })
      return sub
    }
    if (spec.kind === "alpha") {
      const sub = this._resolveImage(spec.src, elapsedMs, owner, depth + 1)
      if (!sub) return null
      sub.extraProps = Object.assign({}, sub.extraProps, { alpha: spec.alpha })
      return sub
    }
    if (spec.kind === "transform") {
      const sub = this._resolveImage(spec.src, elapsedMs, owner, depth + 1)
      if (!sub) return null
      if (spec.props && typeof spec.props === "object") {
        sub.extraProps = Object.assign({}, sub.extraProps, spec.props)
      }
      return sub
    }
    if (spec.kind === "at") {
      const sub = this._resolveImage(spec.src, elapsedMs, owner, depth + 1)
      const tfList = Array.isArray(spec.transforms) ? spec.transforms : spec.transform ? [spec.transform] : []
      if (sub && tfList.length) {
        const tf = this._evalTransformProps(tfList, null, elapsedMs)
        if (tf.shader) sub.shader = tf.shader
        sub.uniforms = Object.assign(sub.uniforms || {}, tf.uniforms)
        if (Object.keys(tf.props).length) sub.extraProps = Object.assign(sub.extraProps || {}, tf.props)
      }
      return sub
    }
    if (spec.kind === "atl") {
      const frames = []
      let repeats = false
      const atlProps = {}
      const pickChoice = (choices, seed) => {
        if (!choices || !choices.length) return []
        const weights = choices.map((c) => (typeof c[0] === "number" && c[0] > 0 ? c[0] : 1))
        const sum = weights.reduce((a, b) => a + b, 0)
        const h = ((Math.imul(seed ^ 0x9e3779b1, 0x85ebca6b) >>> 0) / 4294967296) * sum
        let acc = 0
        for (let i = 0; i < choices.length; i++) {
          acc += weights[i]
          if (h <= acc) return choices[i][1] || []
        }
        return choices[choices.length - 1][1] || []
      }
      const cycleSeed = Math.floor(elapsedMs / 3500) + depth * 31
      const walkOps = (ops, choiceIdx = 0) => {
        for (const st of ops || []) {
          if (!st) continue
          if (st.op === "repeat") {
            repeats = true
            continue
          }
          if (st.op === "block") {
            walkOps(st.ops, choiceIdx)
            continue
          }
          if (st.op === "parallel") {
            if (st.blocks?.[0]) walkOps(st.blocks[0], choiceIdx)
            continue
          }
          if (st.op === "choice") {
            const chosen = pickChoice(st.choices, cycleSeed + choiceIdx * 17)
            choiceIdx++
            walkOps(chosen, choiceIdx)
            continue
          }
          if (st.op === "step") {
            const ch = st.children?.[0]
            if (st.props && typeof st.props === "object") {
              for (const [pk, pv] of Object.entries(st.props)) {
                if (typeof pv === "number") atlProps[pk] = pv
              }
            }
            const dur =
              typeof st.dur === "number" && st.dur > 0
                ? st.dur * 1000
                : typeof ch === "number" && ch > 0
                  ? ch * 1000
                  : 0
            if (typeof ch === "string" || (ch && typeof ch === "object" && ch.kind)) {
              frames.push({ child: ch, dur: dur || 180 })
            } else if (dur > 0 && frames.length) {
              frames[frames.length - 1].dur = dur
            }
          }
        }
      }
      walkOps(spec.ops)
      if (!frames.length) return null
      const totalDur = frames.reduce((a, f) => a + f.dur, 0)
      for (const f of frames) {
        const sub = this._resolveImage(f.child, elapsedMs, owner, depth + 1)
        if (sub?.kind === "image" && sub.coord) this.stage?.preload(sub.coord, 1)
      }
      let t = totalDur > 0 ? (repeats ? elapsedMs % totalDur : Math.min(elapsedMs, totalDur - 1)) : 0
      let pick = frames[0]
      for (const f of frames) {
        if (t < f.dur) {
          pick = f
          break
        }
        t -= f.dur
      }
      const res = this._resolveImage(pick.child, elapsedMs, owner, depth + 1)
      if (res && Object.keys(atlProps).length) {
        res.extraProps = Object.assign({}, atlProps, res.extraProps || {})
      }
      return res
    }
    return null
  }

  _pinnedKeys() {
    const set = new Set()
    for (const list of this.layers.values()) {
      for (const it of list) {
        const ch = this.chunks.get(it.chunkId)
        const res = this._resolveImage(it.name, 0, ch)
        if (res?.coord) set.add(this.stage._coordKey(res.coord))
      }
    }
    return set
  }

  _startLoop() {
    if (this.stage) {
      this.stage.onSceneCommit = (nowMs) => {
        for (const list of this.layers.values()) {
          for (const it of list) {
            if (it._needsAnimSync) {
              it.startMs = nowMs
              it._needsAnimSync = false
            }
          }
        }
      }
    }
    const pushResolved = (drawList, res, mergedProps, shader, uniforms, parallax, compBox = null, compOff = null, meta = null) => {
      if (!res) return
      if (res.kind === "composite" && Array.isArray(res.children)) {
        // In Ren'Py, Fixed() (used by LiveComposite/MultiBox) fills the screen (W x H) unless explicit size is given!
        const box = res.size || compBox || [this.stage?.W || 1920, this.stage?.H || 1080]
        for (const ch of res.children) {
          const ox = (compOff ? compOff[0] : 0) + (ch.x || 0)
          const oy = (compOff ? compOff[1] : 0) + (ch.y || 0)
          const subProps = ch.item.extraProps ? Object.assign({}, mergedProps, ch.item.extraProps) : mergedProps
          pushResolved(drawList, ch.item, subProps, shader || ch.item.shader || null, Object.assign({}, uniforms, ch.item.uniforms || {}), parallax, box, [ox, oy], meta)
        }
        return
      }
      drawList.push({
        ...res,
        ...(meta || null),
        props: mergedProps,
        shader: shader || res.shader || null,
        uniforms,
        parallax,
        ...(compBox ? { compositeBox: compBox } : null),
        ...(compOff ? { compositeOffset: compOff } : null),
      })
    }
    const tick = (now) => {
      const drawList = []
      if (this.backdropOverride && this.backdropOverride.length) {
        for (const item of this.backdropOverride) drawList.push(item)
      } else {
        // Iterate in EXACT Ren'Py config.layers order (master -> farback -> back -> front -> inyourface)
        const parallaxOn = (this.vm.graph ? this.vm.graph.readVar("persistent.parallax_on") : this.vm.s.vars["persistent.parallax_on"]) !== false
        for (const layerName of this.layerOrder) {
          const list = this.layers.get(layerName)
          if (!list || !list.length) continue
          const parallax = parallaxOn ? this.parallaxMap[layerName] || 0 : 0
          const ltfRec = this.layerTransforms.get(layerName)
          const ltf = ltfRec ? this._evalTransformProps(ltfRec.at, ltfRec.atl, Math.max(0, now - ltfRec.startMs)) : null
          for (const it of list) {
            const ch = this.chunks.get(it.chunkId)
            const elapsed = it._needsAnimSync ? 0 : Math.max(0, now - it.startMs)
            const res = this._resolveImage(it.name, elapsed, ch)
            if (!res) continue
            const tf = this._evalTransformProps(it.at, it.inlineAtl, elapsed, it.inheritedProps)
            const mergedProps = Object.assign({}, res.extraProps || {}, tf.props)
            if (ltf?.props) {
              if (typeof ltf.props.zoom === "number") mergedProps.zoom = (mergedProps.zoom ?? 1) * ltf.props.zoom
              if (typeof ltf.props.xoffset === "number") mergedProps.xoffset = (mergedProps.xoffset || 0) + ltf.props.xoffset
              if (typeof ltf.props.yoffset === "number") mergedProps.yoffset = (mergedProps.yoffset || 0) + ltf.props.yoffset
              if (typeof ltf.props.alpha === "number") mergedProps.alpha = (mergedProps.alpha ?? 1) * ltf.props.alpha
              if (typeof ltf.props.blur === "number") mergedProps.blur = Math.max(mergedProps.blur || 0, ltf.props.blur)
            }
            const mergedUniforms = Object.assign({}, res.uniforms || {}, tf.uniforms, ltf?.uniforms || {})
            pushResolved(drawList, res, mergedProps, tf.shader || ltf?.shader || res.shader || null, mergedUniforms, parallax, null, null, { layer: layerName, tag: it.tag, name: it.name })
          }
        }
      }
      this._lastDrawList = drawList
      this.stage.render(drawList, now)
      this._raf = requestAnimationFrame(tick)
    }
    this._raf = requestAnimationFrame(tick)
  }

  _captureSceneMeta() {
    return {
      activeChunkId: this.activeChunkId,
      layers: [...this.layers.entries()].map(([k, list]) => [
        k,
        list.map((it) => ({
          tag: it.tag,
          name: it.name,
          at: it.at,
          zorder: it.zorder,
          chunkId: it.chunkId,
          inlineAtl: it.inlineAtl || null,
          inheritedProps: it.inheritedProps || null,
        })),
      ]),
      overlayText: this.overlayText,
      activeScreens: [...this.activeScreens.entries()],
      audio: this.audio?.snapshot() || {},
      current: this.current ? structuredClone(this.current) : null,
      lastSay: this.lastSay ? structuredClone(this.lastSay) : null,
    }
  }

  async _applySceneMeta(meta) {
    if (!meta) return
    const needed = new Set([meta.activeChunkId, this.chunkIdForPc(this.vm.s.pc)])
    for (const [, list] of meta.layers || []) for (const it of list) if (it.chunkId) needed.add(it.chunkId)
    await Promise.all([...needed].filter(Boolean).map((cid) => this.ensureChunk(cid)))
    if (this.lang === "ru") {
      await Promise.all([...needed].filter(Boolean).map((cid) => this.ensureRuChunk(cid)))
    }
    this.activeChunkId = meta.activeChunkId || this.chunkIdForPc(this.vm.s.pc)
    this.layers = new Map(this.layerOrder.map((l) => [l, []]))
    this.tagLayer.clear()
    for (const [layer, list] of meta.layers || []) {
      this.layers.set(
        layer,
        list.map((it) => {
          this.tagLayer.set(it.tag, layer)
          return this._makeLayerItem(it.tag, it.name, it.at, it.zorder, it.chunkId, it.inlineAtl, it.inheritedProps)
        }),
      )
    }
    this.overlayText = meta.overlayText || null
    this.activeScreens = new Map(meta.activeScreens || [])
    this.onOverlayText(this.overlayText ? this.localizeStr(this.activeChunkId, this.overlayText) : null)
    this.audio?.restore(meta.audio)
    this.current = meta.current ? structuredClone(meta.current) : null
    this.lastSay = meta.lastSay ? structuredClone(meta.lastSay) : null
    this._prefetchSuccessors(this.activeChunkId)
    this.onState(this.current)
  }

  rollback() {
    if (!this.vm.graph.canRollback()) return false
    // Save current forward scene meta on the redo stack top so rollforward restores exact UI state too
    const forwardMeta = this._captureSceneMeta()
    const prevMeta = this.vm.rollback()
    if (this.vm.graph._redoStack.length) {
      const topRedo = this.vm.graph._redoStack[this.vm.graph._redoStack.length - 1]
      topRedo._forwardSceneMeta = forwardMeta
      topRedo._forwardPc = this.vm.s.pc // overwritten below with pre-rollback pc
    }
    this._redoSceneMetas = this._redoSceneMetas || []
    this._redoSceneMetas.push(forwardMeta)
    this._applySceneMeta(prevMeta)
    return true
  }

  rollforward() {
    if (!this.vm.graph.canRollforward()) return false
    this.vm.rollforward()
    const nextMeta = this._redoSceneMetas?.pop() || null
    if (nextMeta) {
      this._applySceneMeta(nextMeta)
    } else {
      this.onState(this.current)
    }
    return true
  }

  coreTrace() {
    return {
      ...this.vm.trace,
      heapObjects: this.vm.graph._heap.size,
      mutationLogEntries: this.vm.graph._log.length,
      checkpointsDepth: this.vm.graph._checkpoints.length,
      redoDepth: this.vm.graph._redoStack.length,
      initVarCount: Object.keys(this.vm.graph.initVars).length,
      defaultSpecCount: Object.keys(this.vm.graph.defaultSpecs).length,
      persistentCount: Object.keys(this.vm.graph.persistent).length,
    }
  }

  snapshot() {
    return {
      vm: this.vm.snapshot(),
      ...this._captureSceneMeta(),
      lang: this.lang,
    }
  }

  async restore(snap, { isRollback = false, preservePersistent = false } = {}) {
    const preservedLang = this.lang
    this.vm.restore(snap.vm, { preservePersistent: isRollback || preservePersistent })
    if (isRollback) {
      this.lang = preservedLang
    } else {
      this.lang = snap.lang || this.lang
    }
    this._redoSceneMetas = []
    await this._applySceneMeta(snap)
  }

  saveSlot(slotId) {
    const thumb = this.stage ? this.stage.captureThumbnailDataUrl() : null
    const desc =
      this.current?.type === "say"
        ? this.localizeSay(this.current.pc, this.current.rawWhat).slice(0, 64)
        : this.activeChunkId
    this.saveSlots[slotId] = { ts: Date.now(), desc, thumb, snap: this.snapshot() }
    this._persistSaveIndex()
    return this.saveSlots[slotId]
  }

  async loadSlot(slotId) {
    const rec = this.saveSlots[slotId]
    if (!rec?.snap) return false
    // Exact Ren'Py Load semantics: restores store + obj_id aliasing + call stack + RNG,
    // WITHOUT clobbering newer global persistent.* progress or user preferences.*!
    await this.restore(rec.snap, { preservePersistent: true })
    return true
  }

  destroy() {
    cancelAnimationFrame(this._raf)
    this.audio?.stopAll()
  }
}
