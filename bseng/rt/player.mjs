// Pure-JS Ren'Py runtime player over bs_engine's VM (zero Python, zero WASM).
// Drives Scene/Show/Hide/With, ConditionSwitch, ATL frame-boil animations, audio/voice,
// dialogue, branching menus, instant localization, rollback, and Quick Resume.
import { VM } from "./vm.mjs"

function stripTags(s) {
  return String(s || "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\[\[/g, "[")
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
}

export class BSPlayer {
  constructor({ program, bundle, canvas, assetUrl, lang = "en", onState }) {
    this.program = program
    this.bundle = bundle
    this.canvas = canvas
    this.ctx = canvas.getContext("2d")
    this.assetUrl = assetUrl
    this.lang = lang
    this.onState = onState || (() => {})
    this.vm = new VM(program, null, { project: true })
    this.layers = new Map([["master", []]]) // layer -> [{ tag, name, spec, props, startMs, atl }]
    this.imgCache = new Map() // assetPath -> { bmp, loading, failed }
    this.channels = new Map() // channel -> HTMLAudioElement
    this.voiceEl = null
    this.transition = null // { kind, startMs, dur, fromCanvas }
    this.prevCanvas = document.createElement("canvas")
    this.prevCanvas.width = 1920
    this.prevCanvas.height = 1080
    this.current = null // { type: 'say'|'menu'|'end', ... }
    this.history = [] // rollback stack of lightweight JSON snapshots
    this.stats = {
      imagesLoaded: 0,
      imagesFailed: 0,
      voicesPlayed: 0,
      musicPlayed: 0,
      atlFrames: 0,
      steps: 0,
    }
    this._raf = 0
    this._startLoop()
  }

  snapshot() {
    return {
      vm: this.vm.snapshot(),
      layers: [...this.layers.entries()].map(([k, list]) => [
        k,
        list.map((it) => ({ tag: it.tag, name: it.name, at: it.at, zorder: it.zorder })),
      ]),
      current: this.current ? structuredClone(this.current) : null,
      lang: this.lang,
    }
  }

  restore(snap) {
    this.vm.restore(snap.vm)
    this.lang = snap.lang || this.lang
    this.layers = new Map()
    for (const [layer, list] of snap.layers || []) {
      this.layers.set(
        layer,
        list.map((it) => this._makeLayerItem(it.tag, it.name, it.at, it.zorder)),
      )
    }
    this.current = snap.current ? structuredClone(snap.current) : null
    this.onState(this.current)
  }

  setLang(lang) {
    this.lang = lang
    if (this.current) this.onState(this.current)
  }

  localizeSay(rec) {
    if (this.lang === "ru" && rec.id && this.bundle.ru_say?.[rec.id]) {
      return stripTags(this.bundle.ru_say[rec.id])
    }
    return stripTags(rec.what)
  }

  localizeMenu(text) {
    if (this.lang === "ru" && this.bundle.ru_str?.[text]) {
      return stripTags(this.bundle.ru_str[text])
    }
    return stripTags(text)
  }

  // Step forward until the next Say or Menu interaction point.
  step(choice = null) {
    if (this.current && this.current.type !== "end") {
      this.history.push(this.snapshot())
      if (this.history.length > 40) this.history.shift()
    }
    const vm = this.vm
    const s = vm.s
    const code = this.program.code
    let pendingChoice = choice
    for (let guard = 0; guard < 2000; guard++) {
      if (s.pc === -1) {
        this.current = { type: "end" }
        this.onState(this.current)
        return this.current
      }
      const pc = s.pc
      const n = code[pc]
      if (!n) {
        this.current = { type: "end" }
        this.onState(this.current)
        return this.current
      }
      const [op, next, x] = n
      this.stats.steps++

      // Apply visual/audio side-effects attached to this PC before advancing
      const vop = this.bundle.vops[String(pc)]
      if (vop) this._applyVisualOp(vop)
      const aop = this.bundle.audio[String(pc)]
      if (aop) this._applyAudioOp(aop)

      if (op === "say") {
        s.pc = next
        const rec = this.bundle.say[String(pc)] || { who: null, what: "[missing text]" }
        const ch = rec.who ? this.bundle.characters[rec.who] : null
        this.current = {
          type: "say",
          pc,
          who: ch ? ch.name : rec.who,
          color: ch ? ch.color : "#e8e0d4",
          rec,
        }
        this.onState(this.current)
        return this.current
      }

      if (op === "menu") {
        const valid = x.filter((row) => this._truth(vm.expr(row[1])))
        if (!valid.length) {
          s.pc = next
          continue
        }
        if (pendingChoice === null) {
          const captions = this.bundle.menus[String(pc)] || {}
          this.current = {
            type: "menu",
            pc,
            items: valid.map(([slot]) => ({
              slot,
              raw: captions[String(slot)] || `Choice ${slot}`,
            })),
          }
          this.onState(this.current)
          return this.current
        }
        const picked = valid.find((r) => r[0] === pendingChoice)
        if (!picked) throw new Error("Invalid menu choice " + pendingChoice)
        s.pc = picked[2]
        pendingChoice = null
        continue
      }

      // Delegate all non-interactive opcodes to VM's exact semantics (1 step)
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
          vm.suite(x)
          break
        case "if":
          for (const [cond, target] of x) {
            if (this._truth(vm.expr(cond))) {
              dst = target
              break
            }
          }
          break
        case "block":
          // In playable prototype mode, log and step past non-critical barriers (e.g. show_screen/save)
          dst = next
          break
        default:
          break
      }
      s.pc = dst
    }
    throw new Error("Step limit exceeded")
  }

  rollback() {
    if (!this.history.length) return false
    const prev = this.history.pop()
    this.restore(prev)
    return true
  }

  _truth(v) {
    if (v === null || typeof v !== "object") return !!v
    if (Array.isArray(v)) return !!v.length
    if (v instanceof Set) return !!v.size
    return !!Object.keys(v).length
  }

  _applyVisualOp(vop) {
    const layerName = vop.layer || "master"
    if (!this.layers.has(layerName)) this.layers.set(layerName, [])
    const list = this.layers.get(layerName)
    if (vop.op === "scene") {
      this._capturePrevFrame()
      list.length = 0
      if (vop.name && vop.name.length) {
        const full = vop.name.join(" ")
        list.push(this._makeLayerItem(vop.tag || vop.name[0], full, vop.at || [], vop.zorder ?? 0))
      }
    } else if (vop.op === "show") {
      this._capturePrevFrame()
      const full = (vop.name || []).join(" ")
      const tag = vop.tag || (vop.name && vop.name[0])
      const idx = list.findIndex((it) => it.tag === tag)
      const item = this._makeLayerItem(tag, full, vop.at || [], vop.zorder ?? 0)
      if (idx >= 0) list[idx] = item
      else list.push(item)
      list.sort((a, b) => (a.zorder || 0) - (b.zorder || 0))
    } else if (vop.op === "hide") {
      this._capturePrevFrame()
      const tag = vop.tag || (vop.name && vop.name[0])
      const idx = list.findIndex((it) => it.tag === tag)
      if (idx >= 0) list.splice(idx, 1)
    } else if (vop.op === "with" && vop.tr) {
      const tr = vop.tr
      if (tr.kind === "dissolve" || tr.kind === "fade" || tr.kind === "hpunch" || tr.kind === "vpunch") {
        this.transition = {
          kind: tr.kind,
          startMs: performance.now(),
          dur: Math.max(0.12, tr.dur || (tr.out || 0.35) + (tr.in || 0.35)) * 1000,
        }
      }
    }
  }

  _makeLayerItem(tag, name, at, zorder) {
    const item = { tag, name, at: at || [], zorder: zorder || 0, startMs: performance.now() }
    // Eagerly kick off image decode for whatever this image resolves to right now
    const resolved = this._resolveImage(name, 0)
    if (resolved?.asset) this._loadImage(resolved.asset)
    return item
  }

  // Recursively resolve Image -> ConditionSwitch -> ATL frame -> real asset path!
  _resolveImage(name, elapsedMs, depth = 0) {
    if (!name || depth > 8) return null
    const spec = this.bundle.images[name]
    if (!spec) {
      const asset = this.bundle.assets[name] || this.bundle.assets[name.toLowerCase()]
      if (asset) return { kind: "image", asset }
      if (name === "bg black" || name === "black") return { kind: "solid", color: "#000000" }
      return null
    }
    if (spec.kind === "solid") return { kind: "solid", color: spec.color || "#000" }
    if (spec.kind === "null") return null
    if (spec.kind === "file") {
      const asset = this.bundle.assets[spec.path] || spec.path
      return { kind: "image", asset }
    }
    if (spec.kind === "switch") {
      for (const [cond, ref] of spec.branches) {
        try {
          if (this._truth(this.vm.expr(cond))) {
            return this._resolveImage(ref[0], elapsedMs, depth + 1)
          }
        } catch {
          // If a persistent accessibility flag is unset, treat as falsy and continue
        }
      }
      return null
    }
    if (spec.kind === "atl") {
      // Collect frame timeline from RawMultipurpose steps (supports STP's 2–3 frame pencil boil!)
      const frames = []
      let totalDur = 0
      let repeats = false
      for (const st of spec.ops || []) {
        if (st.op === "repeat") {
          repeats = true
          continue
        }
        if (st.op === "step") {
          const ch = st.children?.[0]
          const dur = typeof st.dur === "number" ? st.dur * 1000 : 0
          if (typeof ch === "string") {
            frames.push({ child: ch, dur: dur || 180 })
            totalDur += dur || 180
          } else if (dur > 0 && frames.length) {
            frames[frames.length - 1].dur = dur
            totalDur = frames.reduce((a, f) => a + f.dur, 0)
          }
        }
      }
      if (!frames.length) return null
      // Preload all boil frames so animation is 60fps with zero flicker
      for (const f of frames) {
        const sub = this._resolveImage(f.child, elapsedMs, depth + 1)
        if (sub?.asset) this._loadImage(sub.asset)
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
      this.stats.atlFrames++
      return this._resolveImage(pick.child, elapsedMs, depth + 1)
    }
    return null
  }

  _loadImage(assetPath) {
    let rec = this.imgCache.get(assetPath)
    if (rec) return rec
    rec = { bmp: null, loading: true, failed: false }
    this.imgCache.set(assetPath, rec)
    fetch(this.assetUrl(assetPath))
      .then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status)
        return r.blob()
      })
      .then((blob) => createImageBitmap(blob))
      .then((bmp) => {
        rec.bmp = bmp
        rec.loading = false
        this.stats.imagesLoaded++
      })
      .catch(() => {
        rec.loading = false
        rec.failed = true
        this.stats.imagesFailed++
      })
    return rec
  }

  _applyAudioOp(aop) {
    if (aop.op === "voice" && aop.file) {
      if (this.voiceEl) {
        this.voiceEl.pause()
        this.voiceEl.src = ""
      }
      const mapped = this.bundle.assets[aop.file] || aop.file
      const el = new Audio(this.assetUrl(mapped))
      el.volume = 0.9
      el.play().catch(() => {})
      this.voiceEl = el
      this.stats.voicesPlayed++
    } else if (aop.op === "play" && aop.files?.length) {
      const ch = aop.channel || "music"
      const old = this.channels.get(ch)
      if (old) {
        old.pause()
        old.src = ""
      }
      const mapped = this.bundle.assets[aop.files[0]] || aop.files[0]
      const el = new Audio(this.assetUrl(mapped))
      el.loop = aop.loop !== null ? aop.loop : ch === "music" || ch === "ambience"
      el.volume = ch === "music" ? 0.5 : 0.8
      el.play().catch(() => {})
      this.channels.set(ch, el)
      this.stats.musicPlayed++
    } else if (aop.op === "stop") {
      const el = this.channels.get(aop.channel || "music")
      if (el) {
        el.pause()
        el.src = ""
        this.channels.delete(aop.channel || "music")
      }
    }
  }

  _capturePrevFrame() {
    const pctx = this.prevCanvas.getContext("2d")
    pctx.clearRect(0, 0, 1920, 1080)
    pctx.drawImage(this.canvas, 0, 0, 1920, 1080)
  }

  _startLoop() {
    const tick = (now) => {
      this._render(now)
      this._raf = requestAnimationFrame(tick)
    }
    this._raf = requestAnimationFrame(tick)
  }

  _render(now) {
    const ctx = this.ctx
    const W = this.canvas.width
    const H = this.canvas.height
    ctx.save()
    ctx.fillStyle = "#08080a"
    ctx.fillRect(0, 0, W, H)

    let shakeX = 0
    let shakeY = 0
    let trAlpha = 1
    if (this.transition) {
      const p = Math.min(1, (now - this.transition.startMs) / this.transition.dur)
      if (p >= 1) {
        this.transition = null
      } else if (this.transition.kind === "hpunch") {
        shakeX = Math.sin(p * Math.PI * 6) * (1 - p) * 18
      } else if (this.transition.kind === "vpunch") {
        shakeY = Math.sin(p * Math.PI * 6) * (1 - p) * 18
      } else if (this.transition.kind === "dissolve") {
        ctx.drawImage(this.prevCanvas, 0, 0, W, H)
        trAlpha = p
      } else if (this.transition.kind === "fade") {
        if (p < 0.5) {
          ctx.drawImage(this.prevCanvas, 0, 0, W, H)
          ctx.fillStyle = `rgba(0,0,0,${p * 2})`
          ctx.fillRect(0, 0, W, H)
          ctx.restore()
          return
        }
        trAlpha = (p - 0.5) * 2
      }
    }

    ctx.globalAlpha = trAlpha
    ctx.translate(shakeX, shakeY)
    for (const list of this.layers.values()) {
      for (const item of list) {
        const res = this._resolveImage(item.name, now - item.startMs)
        if (!res) continue
        if (res.kind === "solid") {
          ctx.fillStyle = res.color
          ctx.fillRect(0, 0, W, H)
        } else if (res.kind === "image") {
          const rec = this._loadImage(res.asset)
          if (rec.bmp) {
            // Fit 1920x1080 or center-bottom for character sprites
            const bw = rec.bmp.width
            const bh = rec.bmp.height
            if (bw >= 1800 && bh >= 1000) {
              ctx.drawImage(rec.bmp, 0, 0, W, H)
            } else {
              const scale = Math.min(W / 1920, H / 1080)
              const dw = bw * scale
              const dh = bh * scale
              const x = (W - dw) / 2
              const y = H - dh
              ctx.drawImage(rec.bmp, x, y, dw, dh)
            }
          }
        }
      }
    }
    ctx.restore()
  }

  destroy() {
    cancelAnimationFrame(this._raf)
    if (this.voiceEl) this.voiceEl.pause()
    for (const el of this.channels.values()) el.pause()
  }
}
