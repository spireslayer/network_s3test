// Zero-PCM streaming multi-channel audio mixer for bs_engine (Range Blob + LRU URL revocation).
// Uses native <audio> elements (0 MiB decoded PCM RAM -> Safari Jetsam-proof).

export class AudioMixer {
  constructor({ fetchAsset }) {
    this.fetchAsset = fetchAsset // (coord) => Promise<Blob>
    this.channels = new Map() // ch -> { el, blobUrl, coord, queue, vol, playing, token }
    this.masterVol = 1.0
    this.channelVol = { music: 0.55, ambience: 0.65, sound: 0.85, sound2: 0.85, audio: 0.85, voice: 0.95 }
    this.oneShots = new Set() // overlapping one-shot SFX for Ren'Py's `audio` channel
    this.preloaded = new Map() // key -> Promise<Blob>
    this.stats = { voicesPlayed: 0, tracksPlayed: 0 }
    this._seq = 0
  }

  _key(coord) {
    return Array.isArray(coord) ? `${coord[0]}:${coord[1]}:${coord[2]}` : String(coord)
  }

  _vol(ch, mul = 1) {
    const base = this.channelVol[ch] ?? 0.8
    return Math.max(0, Math.min(1, this.masterVol * base * mul))
  }

  preload(coord) {
    if (!coord) return
    const k = this._key(coord)
    if (this.preloaded.has(k)) return
    const p = Promise.resolve(this.fetchAsset(coord)).catch(() => null)
    this.preloaded.set(k, p)
    if (this.preloaded.size > 6) {
      const oldest = this.preloaded.keys().next().value
      this.preloaded.delete(oldest)
    }
  }

  _getBlob(coord) {
    const k = this._key(coord)
    if (this.preloaded.has(k)) {
      const p = this.preloaded.get(k)
      this.preloaded.delete(k)
      return p
    }
    return Promise.resolve(this.fetchAsset(coord)).catch(() => null)
  }

  _playCoord(ch, coord, { loop = false, fadein = 0, queue = [] } = {}) {
    if (!coord) return
    this.stop(ch, 0)
    const token = ++this._seq
    const state = { el: null, blobUrl: null, coord, queue: queue.slice(), vol: 1, playing: true, token }
    this.channels.set(ch, state)
    this._getBlob(coord).then((blob) => {
      if (!blob || this.channels.get(ch) !== state || state.token !== token) return
      const blobUrl = URL.createObjectURL(blob)
      const el = new Audio(blobUrl)
      el.loop = loop && !state.queue.length
      el.volume = fadein > 0 ? 0.01 : this._vol(ch, state.vol)
      state.el = el
      state.blobUrl = blobUrl
      el.onended = () => {
        if (this.channels.get(ch) !== state) return
        if (state.queue.length) {
          const next = state.queue.shift()
          this._playCoord(ch, next, { loop: ch === "music" || ch === "ambience", queue: state.queue })
        } else {
          state.playing = false
          if (state.blobUrl) {
            URL.revokeObjectURL(state.blobUrl)
            state.blobUrl = null
          }
        }
      }
      el.play().catch(() => {})
      if (fadein > 0) this._ramp(state, ch, 0.01, 1, fadein * 1000)
      if (ch === "voice") this.stats.voicesPlayed++
      else this.stats.tracksPlayed++
    })
  }

  _ramp(state, ch, fromMul, toMul, durMs, onDone) {
    const t0 = performance.now()
    const step = (now) => {
      if (this.channels.get(ch) !== state && toMul > 0) return
      const p = Math.min(1, (now - t0) / Math.max(16, durMs))
      state.vol = fromMul + (toMul - fromMul) * p
      if (state.el) {
        try {
          state.el.volume = this._vol(ch, state.vol)
        } catch {}
      }
      if (p < 1) requestAnimationFrame(step)
      else if (onDone) onDone()
    }
    requestAnimationFrame(step)
  }

  voice(coord) {
    if (coord) this._playCoord("voice", coord, { loop: false })
  }

  _playOneShot(ch, coord) {
    if (!coord) return
    this._getBlob(coord).then((blob) => {
      if (!blob) return
      const blobUrl = URL.createObjectURL(blob)
      const el = new Audio(blobUrl)
      el.loop = false
      el.volume = this._vol(ch, 1)
      const rec = { el, blobUrl, ch }
      this.oneShots.add(rec)
      const cleanup = () => {
        if (!this.oneShots.has(rec)) return
        this.oneShots.delete(rec)
        try {
          el.pause()
          el.removeAttribute("src")
        } catch {}
        URL.revokeObjectURL(blobUrl)
      }
      el.onended = cleanup
      el.onerror = cleanup
      el.play().catch(cleanup)
      this.stats.tracksPlayed++
    })
  }

  play(ch, coords, { fadein = 0, loop = null } = {}) {
    if (!coords || !coords.length) return
    // Ren'Py's `audio` channel plays overlapping one-shot sound effects without interrupting previous SFX
    if (ch === "audio") {
      for (const c of coords) this._playOneShot(ch, c)
      return
    }
    const shouldLoop = loop !== null ? loop : ch === "music" || ch === "ambience"
    this._playCoord(ch, coords[0], { loop: shouldLoop, fadein, queue: coords.slice(1) })
  }

  queue(ch, coords) {
    if (!coords || !coords.length) return
    const cur = this.channels.get(ch)
    if (cur && cur.playing) {
      if (cur.el) cur.el.loop = false
      cur.queue.push(...coords)
    } else {
      this.play(ch, coords)
    }
  }

  stop(ch, fadeout = 0) {
    const cur = this.channels.get(ch)
    if (!cur) return
    const cleanup = () => {
      cur.playing = false
      if (cur.el) {
        cur.el.pause()
        cur.el.removeAttribute("src")
        cur.el.load()
        cur.el = null
      }
      if (cur.blobUrl) {
        URL.revokeObjectURL(cur.blobUrl)
        cur.blobUrl = null
      }
      if (this.channels.get(ch) === cur) this.channels.delete(ch)
    }
    if (fadeout > 0 && cur.playing && cur.el) this._ramp(cur, ch, cur.vol, 0, fadeout * 1000, cleanup)
    else cleanup()
  }

  setVolume(ch, vol, delay = 0) {
    const cur = this.channels.get(ch)
    if (!cur) return
    if (delay > 0) this._ramp(cur, ch, cur.vol, vol, delay * 1000)
    else {
      cur.vol = vol
      if (cur.el) {
        try {
          cur.el.volume = this._vol(ch, vol)
        } catch {}
      }
    }
  }

  isPlaying(ch = "music") {
    const cur = this.channels.get(ch)
    return !!(cur && cur.playing && cur.el && !cur.el.paused && !cur.el.ended)
  }

  setMaster(v) {
    this.masterVol = Math.max(0, Math.min(1, v))
    for (const [ch, st] of this.channels) {
      if (st.el) {
        try {
          st.el.volume = this._vol(ch, st.vol)
        } catch {}
      }
    }
    for (const rec of this.oneShots) {
      try {
        rec.el.volume = this._vol(rec.ch, 1)
      } catch {}
    }
  }

  snapshot() {
    const out = {}
    for (const [ch, st] of this.channels) {
      if (ch === "voice" || !st.playing) continue
      out[ch] = { coord: st.coord, loop: st.el ? st.el.loop : true, vol: st.vol }
    }
    return out
  }

  restore(snap) {
    for (const ch of [...this.channels.keys()]) this.stop(ch, 0)
    for (const [ch, info] of Object.entries(snap || {})) {
      if (info.coord) this._playCoord(ch, info.coord, { loop: info.loop })
    }
  }

  unlock() {
    for (const st of this.channels.values()) {
      if (st?.el && st.el.paused && st.el.src && !st.el.ended) {
        st.el.play().catch(() => {})
      }
    }
  }

  stopAll() {
    for (const ch of [...this.channels.keys()]) this.stop(ch, 0)
    for (const rec of [...this.oneShots]) {
      try {
        rec.el.pause()
        rec.el.removeAttribute("src")
      } catch {}
      URL.revokeObjectURL(rec.blobUrl)
    }
    this.oneShots.clear()
  }
}
