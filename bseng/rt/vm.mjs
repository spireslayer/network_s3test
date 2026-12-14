// General Ren'Py IR VM backed directly by the Unified Semantic Core:
// - VersionedObjectGraph (core_graph.mjs): obj_id aliasing, init/default/store/persistent separation, O(delta) rollback
// - Two-level Python runtime (py_rt.mjs) + PyIRExecutor (py_vm.mjs): exact Python semantics + local specialization
// - Deterministic VirtualClock & DeterministicRNG (clock.mjs)
// Zero eval, zero title dependency. Live execution counters exposed on `vm.trace`.

import { VersionedObjectGraph } from "./core_graph.mjs"
import {
  pyTruth, pyNum, pyFloorDiv, pyMod, pyDiv, pyAdd, pyMul,
  pyCmp, pyIndex, pyLen, pyStr, pyInt, pyFloat, unwrapVal,
} from "./py_rt.mjs"
import { PyIRExecutor } from "./py_vm.mjs"
import { VirtualClock, DeterministicRNG } from "./clock.mjs"

export class Barrier extends Error {}

function check(ok, msg) {
  if (!ok) throw new Barrier(msg)
}

function safe(v) {
  check(Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)), "numeric range")
  return v
}

function defaultHostExpr(name) {
  switch (name) {
    case "renpy.list_saved_games":
      return []
    case "renpy.newest_slot":
      return null
    case "renpy.music.is_playing":
    case "renpy.showing":
    case "renpy.has_screen":
    case "renpy.activity_available":
    case "achievement.has":
      return false
    case "datetime.date.today":
      return new Date().toISOString().slice(0, 10)
    default:
      return null
  }
}

export class VM {
  constructor(program, seed = null, { project = false, entry = "start", host = null, rngSeed = 0x5f3759df } = {}) {
    check(program.version === 1 && Object.hasOwn(program.labels, entry), "program or entry")
    seed ??= ["seed", program.defaults, ["large", "web", null], "gles2"]
    this.p = program
    this.project = project
    this.host = host

    // Unified Semantic Core primitives
    this.graph = new VersionedObjectGraph()
    this.clock = new VirtualClock(0)
    this.rng = new DeterministicRNG(rngSeed)

    // Live execution telemetry proving the new core actually runs in production
    this.trace = {
      graphReads: 0,
      graphWrites: 0,
      graphAllocs: 0,
      pyRtOps: 0,
      pyIrBlocks: 0,
      checkpoints: 0,
      rollbacks: 0,
      rollforwards: 0,
    }

    // Register program init vs default lifecycle domains on VersionedObjectGraph
    const defaultsObj = program.defaults || {}
    const initObj = program.initVars || {}
    for (const [k, v] of Object.entries(initObj)) {
      this.graph.defineInit(k, this._boxIncoming(v, false))
    }
    for (const [k, v] of Object.entries(defaultsObj)) {
      if (k.startsWith("persistent.") || k.startsWith("preferences.") || k.startsWith("_preferences.")) continue
      this.graph.registerDefault(k, v)
    }

    // Load initial seed into VersionedObjectGraph (without polluting mutation log)
    this._loadRawVarsIntoGraph(seed[1] || {}, { record: false })

    // Semantic Python IR Executor sharing the exact same VersionedObjectGraph & RNG!
    this.pyExec = new PyIRExecutor(this.graph, {
      rng: this.rng,
      host: new Proxy({}, {
        get: (_, prop) => (args, kwargs) => this._callHostEvaluated(String(prop), args, kwargs, true),
      }),
    })
    if (program.pyIrFunctions) {
      for (const fnDef of Object.values(program.pyIrFunctions)) {
        this.pyExec.defineFunc(fnDef)
      }
    }

    // Backward-compatible `this.s.vars` Proxy directly backed by VersionedObjectGraph!
    const vm = this
    const varsProxy = this._makeVarsProxy()
    this._varsProxy = varsProxy

    this.s = {
      pc: program.labels[entry],
      stack: [],
      get vars() {
        return vm._varsProxy
      },
      set vars(obj) {
        vm._replaceGraphVars(obj || {})
      },
      variants: seed[2],
      renderer: seed[3],
      writes: new Set(),
    }

    this.events = []
    this.effects = []
    this.visited = new Set()
  }

  _boxIncoming(v, revertable = true) {
    if (v === null || v === undefined || typeof v !== "object") return v
    if (v.__bs_graph_box__) return v
    if (Array.isArray(v)) {
      this.trace.graphAllocs++
      return this.graph.alloc("list", v.map((x) => this._boxIncoming(x, revertable)), { revertable })
    }
    if (v instanceof Set) {
      this.trace.graphAllocs++
      return this.graph.alloc("set", Array.from(v).map((x) => this._boxIncoming(x, revertable)), { revertable })
    }
    if (v.constructor === Object || Object.getPrototypeOf(v) === null) {
      this.trace.graphAllocs++
      const obj = {}
      for (const [k, val] of Object.entries(v)) obj[k] = this._boxIncoming(val, revertable)
      return this.graph.alloc("dict", obj, { revertable })
    }
    return v
  }

  _loadRawVarsIntoGraph(obj, { record = false } = {}) {
    const prevRec = this.graph._recording
    this.graph._recording = record
    try {
      for (const [k, v] of Object.entries(obj)) {
        if (k === "__proto__") continue
        if (k.startsWith("persistent.") || k.startsWith("preferences.") || k.startsWith("_preferences.")) {
          this.graph.writeVar(k, structuredClone(v))
        } else {
          this.graph.store[k] = this._boxIncoming(v, true)
        }
      }
    } finally {
      this.graph._recording = prevRec
    }
  }

  _replaceGraphVars(obj) {
    const prevRec = this.graph._recording
    this.graph._recording = false
    try {
      this.graph.store = Object.create(null)
      this.graph.persistent = Object.create(null)
      this.graph.preferences = Object.create(null)
      for (const [k, v] of Object.entries(obj)) {
        if (k === "__proto__") continue
        if (k.startsWith("persistent.") || k.startsWith("preferences.") || k.startsWith("_preferences.")) {
          this.graph.writeVar(k, v)
        } else {
          this.graph.store[k] = this._boxIncoming(v, true)
        }
      }
    } finally {
      this.graph._recording = prevRec
    }
  }

  _allVarKeys() {
    const keys = new Set()
    for (const k of Object.keys(this.graph.initVars)) keys.add(k)
    for (const k of Object.keys(this.graph.store)) keys.add(k)
    for (const k of Object.keys(this.graph.persistent)) keys.add("persistent." + k)
    for (const k of Object.keys(this.graph.preferences)) keys.add("preferences." + k)
    return Array.from(keys)
  }

  _makeVarsProxy() {
    const vm = this
    return new Proxy(Object.create(null), {
      get(_, prop) {
        if (typeof prop === "symbol") return undefined
        if (prop === "toJSON") return () => vm.exportPlainVars()
        const v = vm.graph.readVar(prop)
        return unwrapVal(v)
      },
      set(_, prop, val) {
        if (typeof prop === "symbol") return false
        vm.write(prop, val)
        return true
      },
      has(_, prop) {
        if (typeof prop === "symbol") return false
        if (prop.startsWith("persistent.")) return Object.hasOwn(vm.graph.persistent, prop.slice(11))
        if (prop.startsWith("preferences.") || prop.startsWith("_preferences.")) {
          return Object.hasOwn(vm.graph.preferences, prop.slice(prop.indexOf(".") + 1))
        }
        return Object.hasOwn(vm.graph.store, prop) || Object.hasOwn(vm.graph.initVars, prop)
      },
      ownKeys() {
        return vm._allVarKeys()
      },
      getOwnPropertyDescriptor(_, prop) {
        if (typeof prop === "symbol") return undefined
        const exists =
          prop.startsWith("persistent.")
            ? Object.hasOwn(vm.graph.persistent, prop.slice(11))
            : prop.startsWith("preferences.") || prop.startsWith("_preferences.")
              ? Object.hasOwn(vm.graph.preferences, prop.slice(prop.indexOf(".") + 1))
              : Object.hasOwn(vm.graph.store, prop) || Object.hasOwn(vm.graph.initVars, prop)
        if (!exists) return undefined
        return { configurable: true, enumerable: true, writable: true, value: unwrapVal(vm.graph.readVar(prop)) }
      },
    })
  }

  exportPlainVars() {
    const out = {}
    for (const k of this._allVarKeys()) {
      const v = unwrapVal(this.graph.readVar(k))
      if (v instanceof Set) out[k] = Array.from(v)
      else out[k] = v
    }
    return out
  }

  // ---- O(delta) Checkpoint, Rollback, Rollforward & New Game Lifecycle ----

  checkpoint(meta = null) {
    this.trace.checkpoints++
    return this.graph.checkpoint({
      pc: this.s.pc,
      stack: this.s.stack.slice(),
      rng: this.rng.snapshot(),
      clock: this.clock.snapshot(),
      meta,
    })
  }

  rollback() {
    if (!this.graph.canRollback()) return null
    this.trace.rollbacks++
    const forward = {
      pc: this.s.pc,
      stack: this.s.stack.slice(),
      rng: this.rng.snapshot(),
      clock: this.clock.snapshot(),
    }
    const cp = this.graph.rollback(1)
    if (this.graph._redoStack.length) {
      this.graph._redoStack[this.graph._redoStack.length - 1]._vmForward = forward
    }
    if (cp) {
      this.s.pc = cp.pc
      this.s.stack = (cp.stack || []).slice()
      if (cp.rng !== undefined) this.rng.restore(cp.rng)
      if (cp.clock) this.clock.restore(cp.clock)
    }
    return cp ? cp.meta : null
  }

  rollforward() {
    if (!this.graph.canRollforward()) return null
    this.trace.rollforwards++
    const topRedo = this.graph._redoStack[this.graph._redoStack.length - 1]
    const fwd = topRedo?._vmForward || null
    const cp = this.graph.rollforward(1)
    if (fwd) {
      this.s.pc = fwd.pc
      this.s.stack = (fwd.stack || []).slice()
      if (fwd.rng !== undefined) this.rng.restore(fwd.rng)
      if (fwd.clock) this.clock.restore(fwd.clock)
    } else if (cp) {
      this.s.pc = cp.pc
      this.s.stack = (cp.stack || []).slice()
    }
    return cp ? cp.meta : null
  }

  // Exact Ren'Py New Game lifecycle: resets default store vars, keeps init & persistent & preferences!
  resetForNewGame(entry = "start") {
    this.graph.resetForNewGame()
    this.s.pc = this.p.labels[entry]
    this.s.stack = []
    this.s.writes = new Set()
    this.events = []
    this.effects = []
    this.visited.clear()
  }

  // Full Save/Quick-Resume snapshot preserving obj_id aliasing, cycles, and Revertable tags
  snapshot() {
    return {
      hash: this.p.hash,
      state: {
        pc: this.s.pc,
        stack: this.s.stack.slice(),
        variants: this.s.variants.slice(),
        renderer: this.s.renderer,
        writes: Array.from(this.s.writes),
        graph: this.graph.serialize(),
        rng: this.rng.snapshot(),
        clock: this.clock.snapshot(),
      },
    }
  }

  restore(snap, { preservePersistent = false } = {}) {
    check(snap.hash === this.p.hash, "snapshot version")
    const st = snap.state
    this.s.pc = st.pc
    this.s.stack = (st.stack || []).slice()
    this.s.variants = (st.variants || ["large", "web", null]).slice()
    this.s.renderer = st.renderer || "gles2"
    this.s.writes = new Set(Array.isArray(st.writes) ? st.writes : [])
    if (st.graph && st.graph.schema === "bs_graph_v1") {
      this.graph.deserialize(st.graph, { preservePersistent, preserveInit: true })
    } else if (st.vars) {
      // Backwards compatibility with older snapshots
      const prevPers = preservePersistent ? structuredClone(this.graph.persistent) : null
      const prevPref = preservePersistent ? structuredClone(this.graph.preferences) : null
      this._replaceGraphVars(st.vars)
      if (prevPers) this.graph.persistent = prevPers
      if (prevPref) this.graph.preferences = prevPref
    }
    if (st.rng !== undefined) this.rng.restore(st.rng)
    if (st.clock) this.clock.restore(st.clock)
    this.events = []
    this.effects = []
    this.visited.clear()
  }

  readBoxed(k) {
    this.trace.graphReads++
    if (this.local?.names.includes(k)) {
      check(Object.hasOwn(this.local.values, k), "undefined " + k)
      return this.local.values[k]
    }
    if (k.startsWith("persistent.") || k.startsWith("_preferences.") || k.startsWith("preferences.")) {
      return this.graph.readVar(k)
    }
    check(this.graph.hasVar(k), "undefined " + k)
    return this.graph.readVar(k)
  }

  read(k) {
    return unwrapVal(this.readBoxed(k))
  }

  write(k, v) {
    check(k !== "__proto__", "reserved name")
    this.trace.graphWrites++
    if (this.local?.names.includes(k)) {
      this.local.values[k] = v
      return
    }
    if (k.startsWith("persistent.") || k.startsWith("preferences.") || k.startsWith("_preferences.")) {
      this.graph.writeVar(k, unwrapVal(v))
    } else {
      this.graph.writeVar(k, this._boxIncoming(v, true))
    }
    this.s.writes.add(k)
  }

  effect(k) {
    check(this.project, "unimplemented effect " + k)
    this.effects.push(k)
  }

  _callHostEvaluated(name, args, kwargs, isExpr) {
    if (this.host && typeof this.host[name] === "function") {
      return this.host[name](args, kwargs, this)
    }
    check(this.project, "unimplemented host " + name)
    this.effects.push(name)
    return isExpr ? defaultHostExpr(name) : null
  }

  callHost(name, rawArgs, rawKwargs, isExpr) {
    const evalArg = (x) => (Array.isArray(x) && x[0] === "raw" ? { raw: x[1] } : this.expr(x))
    const args = (rawArgs || []).map(evalArg)
    const kwargs = Object.fromEntries((rawKwargs || []).map(([k, v]) => [k, evalArg(v)]))
    return this._callHostEvaluated(name, args, kwargs, isExpr)
  }

  select(table, id) {
    const row = table.images[id]
    check(row, "unknown image")
    const [, pattern, choices] = row
    const index = table.selectors[pattern].findIndex((x) => {
      this.trace.pyRtOps++
      return pyTruth(this.expr(x))
    })
    return { index, ref: index === -1 ? null : choices[index] }
  }

  expr(a) {
    if (!Array.isArray(a)) return a
    const [op, u, v] = a
    const e = (x) => this.expr(x)
    this.trace.pyRtOps++
    switch (op) {
      case "pyir_expr":
        this.trace.pyIrBlocks++
        return this.pyExec.evalExpr(u)
      case "get":
        return this.readBoxed(u)
      case "variant":
        return this.s.variants.includes(e(u))
      case "renderer":
        return this.s.renderer
      case "Not":
        return !pyTruth(e(u))
      case "USub": {
        const x = unwrapVal(e(u))
        check(typeof x === "number" || typeof x === "boolean", "negation")
        return safe(-pyNum(x))
      }
      case "UAdd": {
        const x = unwrapVal(e(u))
        check(typeof x === "number" || typeof x === "boolean", "unary plus")
        return safe(+pyNum(x))
      }
      case "And":
      case "Or": {
        let r
        for (let i = 1; i < a.length; i++) {
          r = e(a[i])
          if (pyTruth(r) === (op === "Or")) return r
        }
        return r
      }
      case "cmp": {
        let l = e(v)
        for (let i = 0; i < u.length; i++) {
          const r = e(a[3 + i])
          try {
            if (!pyCmp(u[i], l, r)) return false
          } catch (err) {
            throw new Barrier(err.message)
          }
          l = r
        }
        return true
      }
      case "Add":
      case "Sub":
      case "Mult":
      case "Div":
      case "FloorDiv":
      case "Mod": {
        const x = e(u)
        const y = e(v)
        try {
          if (op === "Add") {
            const res = pyAdd(x, y)
            return typeof res === "number" ? safe(res) : res
          }
          if (op === "Sub") return safe(pyNum(unwrapVal(x)) - pyNum(unwrapVal(y)))
          if (op === "Mult") {
            const res = pyMul(x, y)
            return typeof res === "number" ? safe(res) : res
          }
          if (op === "Div") return safe(pyDiv(unwrapVal(x), unwrapVal(y)))
          if (op === "FloorDiv") return safe(pyFloorDiv(unwrapVal(x), unwrapVal(y)))
          return safe(pyMod(unwrapVal(x), unwrapVal(y)))
        } catch (err) {
          throw new Barrier(err.message)
        }
      }
      case "fn":
        return this.invoke(u, a.slice(2).map(e))
      case "host":
        return this.callHost(u, v, a[3], true)
      case "builtin": {
        const xs = a.slice(2).map(e)
        if (u === "len") {
          check(xs.length === 1 && xs[0] != null, "len")
          return pyLen(xs[0])
        }
        if (u === "str") return xs.length === 1 ? pyStr(xs[0]) : ""
        if (u === "int") return safe(pyInt(xs[0]))
        if (u === "float") return safe(pyFloat(xs[0]))
        if (u === "bool") return pyTruth(xs[0])
        const nums = xs.map((z) => pyNum(unwrapVal(z)))
        check(u === "abs" ? nums.length === 1 : nums.length >= 2, "builtin")
        return safe(Math[u](...nums))
      }
      case "strm": {
        const s = unwrapVal(e(v))
        check(typeof s === "string", "string method")
        if (u === "lower") return s.toLowerCase()
        if (u === "upper") return s.toUpperCase()
        if (u === "strip") return s.trim()
        throw new Barrier("strm " + u)
      }
      case "dict": {
        const obj = {}
        for (const [k, x] of u) obj[String(unwrapVal(e(k)))] = e(x)
        this.trace.graphAllocs++
        return this.graph.alloc("dict", obj, { revertable: true })
      }
      case "list": {
        this.trace.graphAllocs++
        return this.graph.alloc("list", a.slice(1).map(e), { revertable: true })
      }
      case "emptyset": {
        this.trace.graphAllocs++
        return this.graph.alloc("set", [], { revertable: true })
      }
      case "item":
      case "lookup": {
        const obj = e(u)
        const key = unwrapVal(e(v))
        const fallback = a.length > 3 ? e(a[3]) : null
        if (obj && typeof obj === "object" && obj.__bs_graph_box__) {
          if (obj.kind === "list" && op === "item" && Number.isInteger(key)) {
            try { return obj.get(key) } catch { throw new Barrier("index") }
          }
          if (obj.kind === "dict" && typeof key === "string") {
            const val = obj.get(key)
            if (val !== undefined) return val
            check(op === "lookup", "missing key " + key)
            return fallback
          }
        }
        const raw = unwrapVal(obj)
        if (Array.isArray(raw) && op === "item" && Number.isInteger(key)) {
          try { return pyIndex(raw, key) } catch { throw new Barrier("index") }
        }
        check(raw && typeof raw === "object" && typeof key === "string", "dict lookup")
        if (Object.hasOwn(raw, key)) return raw[key]
        check(op === "lookup", "missing key " + key)
        return fallback
      }
      case "block": {
        const m = typeof u === "string" && /^call\s+([a-zA-Z0-9_.]+)$/.exec(u)
        if (m && this.host && Object.hasOwn(this.host, m[1])) {
          return this.host[m[1]]([])
        }
        throw new Barrier(u)
      }
      default:
        throw new Barrier("expression " + op)
    }
  }

  invoke(name, args = []) {
    if (this.pyExec.funcs.has(name)) {
      this.trace.pyIrBlocks++
      return this.pyExec.callFunc(name, args)
    }
    const fn = this.p.functions[name]
    const [params, names, body] = fn
    const defaults = fn[3] || []
    const outer = this.local
    const minArgs = params.length - defaults.length
    check(args.length >= minArgs && args.length <= params.length && (outer?.depth ?? 0) < 64, "signature or recursion limit")
    const full = args.slice()
    for (let i = args.length; i < params.length; i++) {
      full.push(this.expr(defaults[i - minArgs]))
    }
    this.local = {
      names,
      depth: (outer?.depth ?? 0) + 1,
      values: Object.fromEntries(params.map((k, i) => [k, full[i]])),
    }
    try {
      return this.suite(body)?.result ?? null
    } finally {
      this.local = outer
    }
  }

  suite(body) {
    // Support full Semantic Python IR blocks directly!
    if (body && body.length === 1 && Array.isArray(body[0]) && body[0][0] === "pyir") {
      this.trace.pyIrBlocks++
      this.pyExec.execBlock(body[0][1])
      return
    }
    for (const [op, x, y, z] of body) {
      switch (op) {
        case "pyir":
          this.trace.pyIrBlocks++
          this.pyExec.execBlock(x)
          break
        case "set": {
          const val = this.expr(y)
          for (const k of x) this.write(k, val)
          break
        }
        case "put": {
          const val = this.expr(z)
          const obj = this.readBoxed(x)
          const key = unwrapVal(this.expr(y))
          if (obj && typeof obj === "object" && obj.__bs_graph_box__) {
            // Mutates through VersionedObjectGraph -> O(delta) Revertable Mutation Log!
            obj.set(key, this._boxIncoming(val, true))
            this.s.writes.add(x)
            break
          }
          if (Array.isArray(obj) && Number.isInteger(key)) {
            const idx = key < 0 ? obj.length + key : key
            check(idx >= 0 && idx < obj.length, "list index write")
            obj[idx] = val
            this.write(x, obj)
            break
          }
          check(obj?.constructor === Object && typeof key === "string" && key !== "__proto__", "dict write")
          obj[key] = val
          this.write(x, obj)
          break
        }
        case "append": {
          const arr = this.readBoxed(x)
          const val = this.expr(y)
          if (arr && typeof arr === "object" && arr.__bs_graph_box__ && arr.kind === "list") {
            arr.append(this._boxIncoming(val, true))
            this.s.writes.add(x)
            break
          }
          check(Array.isArray(arr), "append target")
          arr.push(val)
          this.write(x, arr)
          break
        }
        case "eval":
          this.expr(x)
          break
        case "host":
          this.callHost(x, y, z, false)
          break
        case "effect":
          this.effect(x)
          break
        case "if": {
          const r = this.suite(pyTruth(this.expr(x)) ? y : z)
          if (r) return r
          break
        }
        case "ret":
          return { result: this.expr(x) }
        default:
          throw new Barrier("statement " + op)
      }
    }
  }

  run(choice = null, limit = 25000) {
    const s = this.s
    this.events = []
    for (let i = 0; i < limit; i++) {
      if (s.pc === -1) return null
      const n = this.p.code[s.pc]
      check(n, "invalid pc " + s.pc)
      this.visited.add(s.pc)
      const [op, next, x, file, line] = n
      let dst = next
      try {
        switch (op) {
          case "label":
            this.events.push([op, x])
            break
          case "jump":
            dst = x
            break
          case "call":
            s.stack.push(next)
            dst = x
            break
          case "return":
            this.write("_return", this.expr(x))
            dst = s.stack.pop() ?? -1
            break
          case "python":
            this.suite(x)
            break
          case "effect":
            this.effect(x)
            break
          case "next":
            break
          case "if":
            for (const [cond, target] of x) {
              this.trace.pyRtOps++
              if (pyTruth(this.expr(cond))) {
                dst = target
                break
              }
            }
            break
          case "say":
          case "voice":
            this.events.push([op, file, line, x])
            break
          case "menu": {
            const valid = x.filter((row) => {
              this.trace.pyRtOps++
              return pyTruth(this.expr(row[1]))
            })
            if (!valid.length) break
            if (choice === null) {
              const menu = ["menu", file, line, valid.map(([index, , , hash]) => [index, hash])]
              this.events.push(menu)
              return menu
            }
            const picked = valid.find((r) => r[0] === choice)
            check(picked, "invalid choice " + choice)
            dst = picked[2]
            choice = null
            break
          }
          case "block":
            throw new Barrier(x)
          default:
            throw new Barrier("opcode " + op)
        }
      } catch (e) {
        e.message = file + ":" + line + " " + e.message
        throw e
      }
      s.pc = dst
    }
    throw new Barrier("step limit")
  }
}
