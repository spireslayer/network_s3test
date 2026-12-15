// Unified Semantic Core: Versioned Object Graph with exact Ren'Py lifecycle separation
// (init vs default vs persistent vs preferences), identity/aliasing preservation (`obj_id`),
// Revertable mutation journal, and O(delta) rollback & rollforward!

import { pyEq, pyTruth } from "./py_rt.mjs"

export class VersionedObjectGraph {
  constructor() {
    this._nextOid = 1
    // Live object heap: oid -> { oid, kind, revertable, classRef, data }
    // kind ∈ "list" | "dict" | "set" | "object"
    this._heap = new Map()

    // Lifecycle domains (Trap 5: exact Ren'Py separation!)
    this.initVars = Object.create(null)     // init-time bindings (NOT rolled back unless rebound on store)
    this.defaultSpecs = Object.create(null) // name -> factory/initial value for new game / missing on load
    this.store = Object.create(null)        // rollback-tracked root namespace (overrides initVars)
    this.persistent = Object.create(null)   // NEVER rolled back
    this.preferences = Object.create(null)  // NEVER rolled back

    // Mutation journal for O(delta) rollback & rollforward
    this._log = []            // array of inverse mutation entries
    this._checkpoints = []    // stack of { id, logPos, meta }
    this._redoStack = []      // stack of { meta, ops } for rollforward
    this._nextCpId = 1
    this._recording = true
    this.version = 1
  }

  // ---- Heap Allocation with Preserved obj_id Identity & Revertable Flag ----

  alloc(kind, initialData, { revertable = true, classRef = null, oid = null } = {}) {
    const id = oid || `obj:${this._nextOid++}`
    if (oid && oid.startsWith("obj:")) {
      const n = parseInt(oid.slice(4), 10)
      if (Number.isFinite(n) && n >= this._nextOid) this._nextOid = n + 1
    }
    let data
    if (kind === "list") data = Array.isArray(initialData) ? initialData.slice() : []
    else if (kind === "set") data = initialData instanceof Set ? new Set(initialData) : new Set(initialData || [])
    else if (kind === "dict" || kind === "object") {
      data = {}
      if (initialData && typeof initialData === "object") {
        for (const [k, v] of Object.entries(initialData)) {
          if (k !== "__proto__") data[k] = v
        }
      }
    } else {
      throw new Error(`Unknown heap kind: ${kind}`)
    }
    const rec = { oid: id, kind, revertable: !!revertable, classRef, data }
    this._heap.set(id, rec)
    return this._box(id)
  }

  // Lightweight handle preserving `is` identity (`__bs_oid__`) and graph mutation routing
  _box(oid) {
    const graph = this
    const rec = this._heap.get(oid)
    if (!rec) throw new Error(`Dangling obj_id: ${oid}`)
    if (rec._handle) return rec._handle
    const handle = {
      __bs_graph_box__: true,
      __bs_oid__: oid,
      get kind() { return rec.kind },
      get revertable() { return rec.revertable },
      get classRef() { return rec.classRef },
      raw() { return rec.data },
      get(key) { return graph.getItem(oid, key) },
      set(key, val) { return graph.setItem(oid, key, val) },
      del(key) { return graph.delItem(oid, key) },
      append(val) { return graph.listAppend(oid, val) },
      pop(idx) { return graph.listPop(oid, idx) },
      add(val) { return graph.setAdd(oid, val) },
      discard(val) { return graph.setDiscard(oid, val) },
      has(val) { return graph.hasItem(oid, val) },
      keys() { return rec.kind === "dict" || rec.kind === "object" ? Object.keys(rec.data) : [] },
      get length() {
        if (rec.kind === "list") return rec.data.length
        if (rec.kind === "set") return rec.data.size
        return Object.keys(rec.data).length
      },
      toJSON() { return { $ref: oid } },
    }
    rec._handle = handle
    return handle
  }

  resolve(val) {
    if (val && typeof val === "object" && typeof val.$ref === "string") {
      return this._box(val.$ref)
    }
    return val
  }

  // ---- Lifecycle Bindings (init / default / store / persistent / preferences) ----

  defineInit(name, val) {
    this.initVars[name] = val
  }

  registerDefault(name, valueOrFactory) {
    this.defaultSpecs[name] = valueOrFactory
  }

  applyDefaults({ onlyMissing = false } = {}) {
    const prevRec = this._recording
    this._recording = false
    try {
      for (const [k, spec] of Object.entries(this.defaultSpecs)) {
        if (onlyMissing && Object.hasOwn(this.store, k)) continue
        const v = typeof spec === "function" ? spec(this) : this._cloneInitial(spec)
        this.store[k] = v
      }
    } finally {
      this._recording = prevRec
    }
  }

  _cloneInitial(v) {
    if (v === null || typeof v !== "object") return v
    if (v.__bs_graph_box__) return v
    if (Array.isArray(v)) return this.alloc("list", v.map((x) => this._cloneInitial(x)), { revertable: true })
    if (v instanceof Set) return this.alloc("set", Array.from(v).map((x) => this._cloneInitial(x)), { revertable: true })
    const obj = {}
    for (const [k, val] of Object.entries(v)) obj[k] = this._cloneInitial(val)
    return this.alloc("dict", obj, { revertable: true })
  }

  readVar(name) {
    if (name.startsWith("persistent.")) {
      const k = name.slice(11)
      return Object.hasOwn(this.persistent, k) ? this.persistent[k] : null
    }
    if (name.startsWith("preferences.") || name.startsWith("_preferences.")) {
      const k = name.slice(name.indexOf(".") + 1)
      return Object.hasOwn(this.preferences, k) ? this.preferences[k] : null
    }
    if (Object.hasOwn(this.store, name)) return this.store[name]
    if (Object.hasOwn(this.initVars, name)) return this.initVars[name]
    return undefined
  }

  hasVar(name) {
    if (name.startsWith("persistent.") || name.startsWith("preferences.") || name.startsWith("_preferences.")) return true
    return Object.hasOwn(this.store, name) || Object.hasOwn(this.initVars, name)
  }

  writeVar(name, val) {
    if (name === "__proto__" || name === "constructor") throw new Error("Reserved identifier")
    this.version++
    if (name.startsWith("persistent.")) {
      // Trap 5: persistent NEVER rolls back!
      this.persistent[name.slice(11)] = val
      return
    }
    if (name.startsWith("preferences.") || name.startsWith("_preferences.")) {
      // Trap 5: preferences NEVER roll back!
      this.preferences[name.slice(name.indexOf(".") + 1)] = val
      return
    }
    const hadPrev = Object.hasOwn(this.store, name)
    const prevVal = hadPrev ? this.store[name] : undefined
    if (this._recording && (!hadPrev || prevVal !== val)) {
      this._log.push({ op: "store_set", key: name, hadPrev, prevVal, newVal: val })
      this._redoStack.length = 0
    }
    this.store[name] = val
  }

  // ---- Revertable Heap Container Operations (Journaled for O(delta) Rollback!) ----

  getItem(oid, key) {
    const rec = this._heap.get(oid)
    if (!rec) throw new Error(`Unknown oid ${oid}`)
    if (rec.kind === "list") {
      let i = Number(key)
      if (i < 0) i += rec.data.length
      if (i < 0 || i >= rec.data.length) throw new RangeError(`IndexError: ${key}`)
      return rec.data[i]
    }
    if (rec.kind === "dict" || rec.kind === "object") {
      const k = String(key)
      return Object.hasOwn(rec.data, k) ? rec.data[k] : undefined
    }
    throw new TypeError(`Cannot index ${rec.kind}`)
  }

  setItem(oid, key, val) {
    const rec = this._heap.get(oid)
    if (!rec) throw new Error(`Unknown oid ${oid}`)
    if (rec.kind === "list") {
      let i = Number(key)
      if (i < 0) i += rec.data.length
      if (i < 0 || i >= rec.data.length) throw new RangeError(`IndexError: ${key}`)
      const prevVal = rec.data[i]
      if (this._recording && rec.revertable) {
        this._log.push({ op: "list_set", oid, idx: i, prevVal, newVal: val })
        this._redoStack.length = 0
      }
      rec.data[i] = val
      return
    }
    if (rec.kind === "dict" || rec.kind === "object") {
      const k = String(key)
      const hadPrev = Object.hasOwn(rec.data, k)
      const prevVal = hadPrev ? rec.data[k] : undefined
      if (this._recording && rec.revertable) {
        this._log.push({ op: "dict_set", oid, key: k, hadPrev, prevVal, newVal: val })
        this._redoStack.length = 0
      }
      rec.data[k] = val
      return
    }
    throw new TypeError(`Cannot setItem on ${rec.kind}`)
  }

  delItem(oid, key) {
    const rec = this._heap.get(oid)
    if (!rec) throw new Error(`Unknown oid ${oid}`)
    if (rec.kind === "dict" || rec.kind === "object") {
      const k = String(key)
      if (!Object.hasOwn(rec.data, k)) return
      const prevVal = rec.data[k]
      if (this._recording && rec.revertable) {
        this._log.push({ op: "dict_del", oid, key: k, prevVal })
        this._redoStack.length = 0
      }
      delete rec.data[k]
      return
    }
    if (rec.kind === "list") {
      let i = Number(key)
      if (i < 0) i += rec.data.length
      if (i < 0 || i >= rec.data.length) throw new RangeError(`IndexError: ${key}`)
      const prevVal = rec.data[i]
      if (this._recording && rec.revertable) {
        this._log.push({ op: "list_del", oid, idx: i, prevVal })
        this._redoStack.length = 0
      }
      rec.data.splice(i, 1)
    }
  }

  listAppend(oid, val) {
    const rec = this._heap.get(oid)
    if (!rec || rec.kind !== "list") throw new TypeError("append requires list")
    if (this._recording && rec.revertable) {
      this._log.push({ op: "list_append", oid, newVal: val })
      this._redoStack.length = 0
    }
    rec.data.push(val)
  }

  listPop(oid, idx = -1) {
    const rec = this._heap.get(oid)
    if (!rec || rec.kind !== "list") throw new TypeError("pop requires list")
    let i = idx < 0 ? rec.data.length + idx : idx
    if (i < 0 || i >= rec.data.length) throw new RangeError("pop index out of range")
    const prevVal = rec.data[i]
    if (this._recording && rec.revertable) {
      this._log.push({ op: "list_del", oid, idx: i, prevVal })
      this._redoStack.length = 0
    }
    rec.data.splice(i, 1)
    return prevVal
  }

  setAdd(oid, val) {
    const rec = this._heap.get(oid)
    if (!rec || rec.kind !== "set") throw new TypeError("add requires set")
    if (rec.data.has(val)) return
    if (this._recording && rec.revertable) {
      this._log.push({ op: "set_add", oid, val })
      this._redoStack.length = 0
    }
    rec.data.add(val)
  }

  setDiscard(oid, val) {
    const rec = this._heap.get(oid)
    if (!rec || rec.kind !== "set") throw new TypeError("discard requires set")
    if (!rec.data.has(val)) return
    if (this._recording && rec.revertable) {
      this._log.push({ op: "set_del", oid, val })
      this._redoStack.length = 0
    }
    rec.data.delete(val)
  }

  hasItem(oid, val) {
    const rec = this._heap.get(oid)
    if (!rec) return false
    if (rec.kind === "set") return rec.data.has(val)
    if (rec.kind === "list") return rec.data.some((x) => pyEq(x, val))
    return Object.hasOwn(rec.data, String(val))
  }

  // ---- Checkpoints, Rollback & Rollforward ----

  checkpoint(meta = null) {
    const cp = {
      id: this._nextCpId++,
      logPos: this._log.length,
      meta: meta ? structuredClone(meta) : null,
    }
    this._checkpoints.push(cp)
    this._redoStack.length = 0
    return cp.id
  }

  canRollback() {
    return this._checkpoints.length > 0
  }

  canRollforward() {
    return this._redoStack.length > 0
  }

  rollback(steps = 1) {
    let lastMeta = null
    for (let s = 0; s < steps; s++) {
      if (!this._checkpoints.length) break
      const cp = this._checkpoints.pop()
      const undone = []
      while (this._log.length > cp.logPos) {
        const entry = this._log.pop()
        this._undoEntry(entry)
        undone.push(entry)
      }
      undone.reverse()
      this._redoStack.push({ meta: cp.meta, ops: undone })
      lastMeta = cp.meta
    }
    if (lastMeta !== null) this.version++
    return lastMeta
  }

  rollforward(steps = 1) {
    let lastMeta = null
    for (let s = 0; s < steps; s++) {
      if (!this._redoStack.length) break
      const frame = this._redoStack.pop()
      this._checkpoints.push({
        id: this._nextCpId++,
        logPos: this._log.length,
        meta: frame.meta,
      })
      for (const entry of frame.ops) {
        this._redoEntry(entry)
        this._log.push(entry)
      }
      lastMeta = frame.meta
    }
    if (lastMeta !== null) this.version++
    return lastMeta
  }

  _undoEntry(e) {
    if (e.op === "store_set") {
      if (e.hadPrev) this.store[e.key] = e.prevVal
      else delete this.store[e.key]
      return
    }
    const rec = this._heap.get(e.oid)
    if (!rec) return
    switch (e.op) {
      case "list_set": rec.data[e.idx] = e.prevVal; break
      case "list_append": rec.data.pop(); break
      case "list_del": rec.data.splice(e.idx, 0, e.prevVal); break
      case "dict_set":
        if (e.hadPrev) rec.data[e.key] = e.prevVal
        else delete rec.data[e.key]
        break
      case "dict_del": rec.data[e.key] = e.prevVal; break
      case "set_add": rec.data.delete(e.val); break
      case "set_del": rec.data.add(e.val); break
    }
  }

  _redoEntry(e) {
    if (e.op === "store_set") {
      this.store[e.key] = e.newVal
      return
    }
    const rec = this._heap.get(e.oid)
    if (!rec) return
    switch (e.op) {
      case "list_set": rec.data[e.idx] = e.newVal; break
      case "list_append": rec.data.push(e.newVal); break
      case "list_del": rec.data.splice(e.idx, 1); break
      case "dict_set": rec.data[e.key] = e.newVal; break
      case "dict_del": delete rec.data[e.key]; break
      case "set_add": rec.data.add(e.val); break
      case "set_del": rec.data.delete(e.val); break
    }
  }

  // ---- Serialization preserving obj_id aliasing & cycles ----

  _encodeVal(v) {
    if (v && typeof v === "object" && v.__bs_graph_box__) return { $ref: v.__bs_oid__ }
    if (Array.isArray(v)) return v.map((x) => this._encodeVal(x))
    return v
  }

  serialize() {
    const heapOut = {}
    for (const [oid, rec] of this._heap) {
      let payload
      if (rec.kind === "list") payload = rec.data.map((x) => this._encodeVal(x))
      else if (rec.kind === "set") payload = Array.from(rec.data).map((x) => this._encodeVal(x))
      else {
        payload = {}
        for (const [k, v] of Object.entries(rec.data)) payload[k] = this._encodeVal(v)
      }
      heapOut[oid] = { kind: rec.kind, revertable: rec.revertable, classRef: rec.classRef, data: payload }
    }
    const storeOut = {}
    for (const [k, v] of Object.entries(this.store)) storeOut[k] = this._encodeVal(v)
    return {
      schema: "bs_graph_v1",
      nextOid: this._nextOid,
      heap: heapOut,
      store: storeOut,
      persistent: structuredClone(this.persistent),
      preferences: structuredClone(this.preferences),
      checkpointCount: this._checkpoints.length,
    }
  }

  // Deserialize graph preserving obj_id identity, aliasing, cycles, and Revertable tags.
  // When preservePersistent=true (e.g. Load Save in Ren'Py), keeps current persistent & preferences
  // (Ren'Py load NEVER overwrites global persistent/preferences with an older save!).
  deserialize(snap, { preservePersistent = true, preserveInit = true } = {}) {
    if (!snap || snap.schema !== "bs_graph_v1") throw new Error("Invalid graph snapshot")
    const prevRec = this._recording
    this._recording = false
    try {
      this._heap.clear()
      this._nextOid = Number(snap.nextOid) || 1
      // Pass 1: allocate all heap shells first so cyclic $ref pointers resolve cleanly!
      for (const [oid, h] of Object.entries(snap.heap || {})) {
        let data
        if (h.kind === "list") data = []
        else if (h.kind === "set") data = new Set()
        else data = {}
        this._heap.set(oid, {
          oid,
          kind: h.kind,
          revertable: h.revertable !== false,
          classRef: h.classRef || null,
          data,
        })
      }
      const decode = (v) => {
        if (v && typeof v === "object" && typeof v.$ref === "string") {
          return this._heap.has(v.$ref) ? this._box(v.$ref) : null
        }
        if (Array.isArray(v)) return v.map(decode)
        return v
      }
      // Pass 2: populate contents with live boxed handles preserving `is` identity & cycles
      for (const [oid, h] of Object.entries(snap.heap || {})) {
        const rec = this._heap.get(oid)
        if (h.kind === "list") {
          for (const x of h.data || []) rec.data.push(decode(x))
        } else if (h.kind === "set") {
          for (const x of h.data || []) rec.data.add(decode(x))
        } else {
          for (const [k, v] of Object.entries(h.data || {})) rec.data[k] = decode(v)
        }
      }
      this.store = Object.create(null)
      for (const [k, v] of Object.entries(snap.store || {})) {
        this.store[k] = decode(v)
      }
      if (!preservePersistent) {
        this.persistent = Object.create(null)
        for (const [k, v] of Object.entries(snap.persistent || {})) this.persistent[k] = structuredClone(v)
        this.preferences = Object.create(null)
        for (const [k, v] of Object.entries(snap.preferences || {})) this.preferences[k] = structuredClone(v)
      }
      if (!preserveInit) {
        this.initVars = Object.create(null)
      }
      // Re-apply missing defaults (exact Ren'Py load behavior for saves from older versions!)
      this.applyDefaults({ onlyMissing: true })
      this._log.length = 0
      this._checkpoints.length = 0
      this._redoStack.length = 0
    } finally {
      this._recording = prevRec
    }
  }

  // Exact Ren'Py New Game reset: clears store & mutation log, re-applies defaultSpecs,
  // while keeping initVars, persistent, and preferences untouched!
  resetForNewGame() {
    this.version++
    const prevRec = this._recording
    this._recording = false
    try {
      this.store = Object.create(null)
      this._log.length = 0
      this._checkpoints.length = 0
      this._redoStack.length = 0
      this.applyDefaults({ onlyMissing: false })
    } finally {
      this._recording = prevRec
    }
  }

  // Canonical state digest (for Tier 1 differential oracle: 0-tolerance store + aliasing check!)
  canonicalStoreSnapshot() {
    const expand = (v, seen = new Map()) => {
      if (v && typeof v === "object" && v.__bs_graph_box__) {
        const oid = v.__bs_oid__
        if (seen.has(oid)) return { $alias: seen.get(oid) }
        const rec = this._heap.get(oid)
        const tag = `id#${seen.size}`
        seen.set(oid, tag)
        if (rec.kind === "list") return { $type: "list", $id: tag, items: rec.data.map((x) => expand(x, seen)) }
        if (rec.kind === "set") return { $type: "set", $id: tag, items: Array.from(rec.data).map((x) => expand(x, seen)).sort() }
        const out = {}
        for (const k of Object.keys(rec.data).sort()) out[k] = expand(rec.data[k], seen)
        return { $type: rec.kind, $id: tag, fields: out }
      }
      return v
    }
    const out = {}
    for (const k of Object.keys(this.store).sort()) {
      out[k] = expand(this.store[k], new Map())
    }
    return out
  }
}
