// Deterministic Virtual Clock, Seeded PRNG (Ren'Py-compatible Mersenne/Mulberry),
// and Unified Deterministic Scheduler for scripts, screens, ATL, transitions, typewriter, and audio.

export class VirtualClock {
  constructor(initialMs = 0) {
    this._now = initialMs
    this._manual = false
    this._baseWall = 0
  }

  enableVirtual(startMs = 0) {
    this._manual = true
    this._now = startMs
  }

  enableRealtime(nowFn = () => performance.now()) {
    this._manual = false
    this._nowFn = nowFn
    this._baseWall = nowFn()
  }

  now() {
    if (this._manual) return this._now
    return this._nowFn ? this._nowFn() - this._baseWall : performance.now()
  }

  advance(dtMs) {
    if (!this._manual) throw new Error("Cannot manually advance realtime clock")
    if (dtMs < 0) throw new Error("VirtualClock cannot move backwards directly; use restore()")
    this._now += dtMs
    return this._now
  }

  snapshot() {
    return { now: this.now(), manual: this._manual }
  }

  restore(snap) {
    this._manual = !!snap.manual
    this._now = Number(snap.now) || 0
  }
}

// Deterministic 32-bit PRNG (xoshiro128** / Mulberry32) with snapshot/restore for differential oracle
export class DeterministicRNG {
  constructor(seed = 0x5f3759df) {
    this._state = (seed >>> 0) || 1
  }

  seed(s) {
    if (typeof s === "string") {
      let h = 2166136261 >>> 0
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i)
        h = Math.imul(h, 16777619) >>> 0
      }
      this._state = h || 1
    } else {
      this._state = ((Number(s) || 1) >>> 0) || 1
    }
  }

  random() {
    let t = (this._state = (this._state + 0x6d2b79f5) >>> 0)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  randint(a, b) {
    return a + Math.floor(this.random() * (b - a + 1))
  }

  choice(seq) {
    if (!seq || !seq.length) throw new Error("Cannot choose from an empty sequence")
    return seq[Math.floor(this.random() * seq.length)]
  }

  snapshot() {
    return this._state
  }

  restore(s) {
    this._state = (s >>> 0) || 1
  }
}

// Unified deterministic timer/animation scheduler driven by VirtualClock
export class UnifiedScheduler {
  constructor(clock) {
    this.clock = clock
    this._nextId = 1
    this._tasks = new Map() // id -> { id, tag, dueMs, repeatMs, fn, cancelled }
  }

  schedule(delayMs, fn, { tag = "timer", repeat = false } = {}) {
    const id = this._nextId++
    const now = this.clock.now()
    const d = Math.max(0, Number(delayMs) || 0)
    this._tasks.set(id, {
      id,
      tag,
      dueMs: now + d,
      repeatMs: repeat ? Math.max(1, d) : 0,
      fn,
      cancelled: false,
    })
    return id
  }

  cancel(id) {
    const t = this._tasks.get(id)
    if (t) {
      t.cancelled = true
      this._tasks.delete(id)
    }
  }

  cancelByTag(tag) {
    for (const [id, t] of this._tasks) {
      if (t.tag === tag) {
        t.cancelled = true
        this._tasks.delete(id)
      }
    }
  }

  // Fires all tasks due at or before clock.now() in deterministic (dueMs, id) order
  tick() {
    const now = this.clock.now()
    const fired = []
    while (true) {
      let earliest = null
      for (const t of this._tasks.values()) {
        if (!t.cancelled && t.dueMs <= now) {
          if (!earliest || t.dueMs < earliest.dueMs || (t.dueMs === earliest.dueMs && t.id < earliest.id)) {
            earliest = t
          }
        }
      }
      if (!earliest) break
      if (earliest.repeatMs > 0) {
        earliest.dueMs += earliest.repeatMs
      } else {
        this._tasks.delete(earliest.id)
      }
      earliest.fn(now)
      fired.push({ id: earliest.id, tag: earliest.tag, at: now })
    }
    return fired
  }

  pendingCount() {
    return this._tasks.size
  }

  clear() {
    this._tasks.clear()
  }
}
