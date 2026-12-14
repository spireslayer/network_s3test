// Semantic Python IR Executor running over VersionedObjectGraph + py_rt + VirtualClock/RNG.
// Supports both full Python semantics (truthiness, //, %, slicing, structural ==, identity `is`,
// tuple unpacking, loops, comprehensions, kwargs, Revertable mutation logging, real rollback)
// AND locally specialized fast-path ops (fast_num, fast_cmp, fast_not, fast_str_add).

import {
  pyTruth, pyNum, pyFloorDiv, pyMod, pyDiv, pyAdd, pyMul,
  pyIs, pyEq, pyCmp, pyIndex, pySlice, pyLen, pyStr, pyInt, pyFloat,
  pyTuple, isPyTuple, unwrapVal,
} from "./py_rt.mjs"

class BreakSignal {}
class ContinueSignal {}
class ReturnSignal {
  constructor(val) { this.val = val }
}

export class PyIRExecutor {
  constructor(graph, { host = null, rng = null, funcs = null } = {}) {
    this.graph = graph
    this.host = host || {}
    this.rng = rng
    this.funcs = new Map(Object.entries(funcs || {}))
    this._frames = [] // stack of { locals: Map, localNames: Set, globalNames: Set }
    this._stepBudget = 100000
  }

  defineFunc(fnDef) {
    this.funcs.set(fnDef.name, fnDef)
  }

  _curFrame() {
    return this._frames.length ? this._frames[this._frames.length - 1] : null
  }

  readVar(name) {
    const f = this._curFrame()
    if (f && f.localNames.has(name) && !f.globalNames.has(name)) {
      if (f.locals.has(name)) return f.locals.get(name)
      throw new ReferenceError(`UnboundLocalError: ${name}`)
    }
    if (this.graph.hasVar(name)) return this.graph.readVar(name)
    if (this.funcs.has(name)) return { __bs_func__: name }
    throw new ReferenceError(`NameError: name '${name}' is not defined`)
  }

  writeVar(name, val) {
    const f = this._curFrame()
    if (f && !f.globalNames.has(name) && f.localNames.has(name)) {
      f.locals.set(name, val)
      return
    }
    this.graph.writeVar(name, val)
  }

  evalExpr(ir) {
    if (!Array.isArray(ir)) return ir
    const op = ir[0]
    switch (op) {
      case "lit": return ir[1]
      case "var": return this.readVar(ir[1])

      // ---- Level 2 Specialized Fast-Path Ops ----
      case "fast_not": return !this.evalExpr(ir[1])
      case "fast_unop": {
        const v = Number(this.evalExpr(ir[2]))
        return ir[1] === "USub" ? -v : +v
      }
      case "fast_num": {
        const a = Number(this.evalExpr(ir[2]))
        const b = Number(this.evalExpr(ir[3]))
        if (ir[1] === "Add") return a + b
        if (ir[1] === "Sub") return a - b
        return a * b
      }
      case "fast_str_add":
        return String(this.evalExpr(ir[1])) + String(this.evalExpr(ir[2]))
      case "fast_cmp": {
        const a = this.evalExpr(ir[2])
        const b = this.evalExpr(ir[3])
        switch (ir[1]) {
          case "Eq": return a === b || (typeof a === "boolean" || typeof b === "boolean" ? Number(a) === Number(b) : false)
          case "NotEq": return !(a === b || (typeof a === "boolean" || typeof b === "boolean" ? Number(a) === Number(b) : false))
          case "Lt": return Number(a) < Number(b)
          case "LtE": return Number(a) <= Number(b)
          case "Gt": return Number(a) > Number(b)
          case "GtE": return Number(a) >= Number(b)
        }
        return false
      }

      // ---- Level 1 Semantically Exact Python Ops ----
      case "unop": {
        const v = this.evalExpr(ir[2])
        if (ir[1] === "Not") return !pyTruth(v)
        if (ir[1] === "USub") return -pyNum(v)
        if (ir[1] === "UAdd") return +pyNum(v)
        throw new Error(`Unknown unop ${ir[1]}`)
      }
      case "boolop": {
        const vals = ir[2]
        let cur = this.evalExpr(vals[0])
        for (let i = 1; i < vals.length; i++) {
          if (ir[1] === "And") {
            if (!pyTruth(cur)) return cur
            cur = this.evalExpr(vals[i])
          } else {
            if (pyTruth(cur)) return cur
            cur = this.evalExpr(vals[i])
          }
        }
        return cur
      }
      case "binop": {
        const a = this.evalExpr(ir[2])
        const b = this.evalExpr(ir[3])
        switch (ir[1]) {
          case "Add": return pyAdd(a, b)
          case "Sub": return pyNum(a) - pyNum(b)
          case "Mult": return pyMul(a, b)
          case "Div": return pyDiv(a, b)
          case "FloorDiv": return pyFloorDiv(a, b)
          case "Mod": return pyMod(a, b)
          case "Pow": return Math.pow(pyNum(a), pyNum(b))
          case "BitAnd": return pyInt(a) & pyInt(b)
          case "BitOr": return pyInt(a) | pyInt(b)
          case "BitXor": return pyInt(a) ^ pyInt(b)
          case "LShift": return pyInt(a) << pyInt(b)
          case "RShift": return pyInt(a) >> pyInt(b)
        }
        throw new Error(`Unknown binop ${ir[1]}`)
      }
      case "store_view": {
        const view = {}
        for (const [k, v] of Object.entries(this.graph.initVars)) view[k] = unwrapVal(v)
        for (const [k, v] of Object.entries(this.graph.store)) view[k] = unwrapVal(v)
        return view
      }
      case "cmp": {
        const ops = ir[1]
        let left = this.evalExpr(ir[2])
        const comps = ir[3]
        for (let i = 0; i < ops.length; i++) {
          const right = this.evalExpr(comps[i])
          if (!pyCmp(ops[i], left, right)) return false
          left = right
        }
        return true
      }
      case "ifexp":
        return pyTruth(this.evalExpr(ir[1])) ? this.evalExpr(ir[2]) : this.evalExpr(ir[3])
      case "list":
        return this.graph.alloc("list", ir[1].map((x) => this.evalExpr(x)), { revertable: true })
      case "tuple":
        return pyTuple(ir[1].map((x) => this.evalExpr(x)))
      case "set":
        return this.graph.alloc("set", ir[1].map((x) => this.evalExpr(x)), { revertable: true })
      case "dict": {
        const obj = {}
        for (const [k, v] of ir[1]) obj[String(this.evalExpr(k))] = this.evalExpr(v)
        return this.graph.alloc("dict", obj, { revertable: true })
      }
      case "attr": {
        const obj = this.evalExpr(ir[1])
        const prop = ir[2]
        if (obj && typeof obj === "object" && obj.__bs_graph_box__) {
          return obj.get(prop)
        }
        if (obj && typeof obj === "object" && Object.hasOwn(obj, prop)) return obj[prop]
        return undefined
      }
      case "index": {
        const obj = this.evalExpr(ir[1])
        const key = this.evalExpr(ir[2])
        if (obj && typeof obj === "object" && obj.__bs_graph_box__) {
          return obj.get(key)
        }
        return pyIndex(obj, key)
      }
      case "slice": {
        const obj = this.evalExpr(ir[1])
        const start = this.evalExpr(ir[2])
        const stop = this.evalExpr(ir[3])
        const step = this.evalExpr(ir[4])
        const res = pySlice(obj, start, stop, step)
        if (obj && obj.__bs_graph_box__ && obj.kind === "list") {
          return this.graph.alloc("list", res, { revertable: true })
        }
        return res
      }
      case "fstr":
        return ir[1].map((p) => pyStr(this.evalExpr(p))).join("")
      case "listcomp": {
        const [_, varName, iterIr, ifsIr, eltIr] = ir
        const seq = this._toIterable(this.evalExpr(iterIr))
        const out = []
        const f = this._curFrame()
        const had = f ? f.locals.has(varName) : this.graph.hasVar(varName)
        const prev = had ? (f ? f.locals.get(varName) : this.graph.readVar(varName)) : undefined
        const compFrame = {
          locals: new Map(f ? f.locals : []),
          localNames: new Set([...(f ? f.localNames : []), varName]),
          globalNames: new Set(f ? f.globalNames : []),
        }
        this._frames.push(compFrame)
        try {
          for (const item of seq) {
            compFrame.locals.set(varName, item)
            let ok = true
            for (const cond of ifsIr) {
              if (!pyTruth(this.evalExpr(cond))) { ok = false; break }
            }
            if (ok) out.push(this.evalExpr(eltIr))
          }
        } finally {
          this._frames.pop()
        }
        return this.graph.alloc("list", out, { revertable: true })
      }
      case "builtin":
        return this._evalBuiltin(ir[1], ir[2].map((a) => this.evalExpr(a)), ir[3])
      case "method":
        return this._evalMethod(this.evalExpr(ir[1]), ir[2], ir[3].map((a) => this.evalExpr(a)), ir[4])
      case "host":
        return this._evalHost(ir[1], ir[2].map((a) => this.evalExpr(a)), ir[3])
      case "call": {
        const evalCallArgs = () => {
          const args = []
          for (const a of ir[2]) {
            if (Array.isArray(a) && a[0] === "star") {
              for (const item of this._toIterable(this.evalExpr(a[1]))) args.push(item)
            } else {
              args.push(this.evalExpr(a))
            }
          }
          const kwargs = {}
          for (const [k, v] of ir[3] || []) {
            if (k === null) {
              const m = unwrapVal(this.evalExpr(v))
              if (m && typeof m === "object") Object.assign(kwargs, m)
            } else {
              kwargs[k] = this.evalExpr(v)
            }
          }
          return [args, kwargs]
        }
        // Resolve dotted host/builtin calls like `renpy.input(...)`, `renpy.music.set_volume(...)`, `_(...)`
        const dottedName = (node) => {
          if (!Array.isArray(node)) return null
          if (node[0] === "var") return node[1]
          if (node[0] === "attr") {
            const p = dottedName(node[1])
            return p ? `${p}.${node[2]}` : null
          }
          return null
        }
        const dname = dottedName(ir[1])
        if (dname && (dname === "_" || dname === "__" || dname.startsWith("renpy.") || dname.startsWith("achievement.") || (this.host && Object.hasOwn(this.host, dname)))) {
          const [args, kwargs] = evalCallArgs()
          const fn = this.host?.[dname]
          if (typeof fn === "function") return fn(args, kwargs)
          return this._evalHost(dname, args, kwargs)
        }
        const target = this.evalExpr(ir[1])
        const [args, kwargs] = evalCallArgs()
        if (target && target.__bs_func__) {
          return this.callFunc(target.__bs_func__, args, kwargs)
        }
        if (target && target.__bs_class__) {
          return this.instantiateClass(target.__bs_class__, args, kwargs)
        }
        if (target && target.__bs_bound__) {
          return this._invokeFnDef(target.fn, [target.self, ...args], kwargs)
        }
        if (typeof target === "function") return target(...args)
        throw new TypeError(`Object is not callable: ${JSON.stringify(target)}`)
      }
      default:
        throw new Error(`Unknown IR expr op: ${op}`)
    }
  }

  _toIterable(v) {
    v = unwrapVal(v)
    if (Array.isArray(v)) return v
    if (v instanceof Set) return Array.from(v)
    if (typeof v === "string") return Array.from(v)
    if (v && typeof v === "object") return Object.keys(v)
    throw new TypeError("Object is not iterable")
  }

  _evalBuiltin(name, args, rawKwargs) {
    switch (name) {
      case "len": return pyLen(args[0])
      case "int": return pyInt(args[0])
      case "float": return pyFloat(args[0])
      case "str": return pyStr(args[0])
      case "bool": return pyTruth(args[0])
      case "abs": return Math.abs(pyNum(args[0]))
      case "round": {
        const x = pyNum(args[0])
        const nd = args.length > 1 ? pyNum(args[1]) : 0
        const f = Math.pow(10, nd)
        return Math.round(x * f) / f
      }
      case "min": {
        const arr = args.length === 1 && Array.isArray(unwrapVal(args[0])) ? unwrapVal(args[0]) : args
        return arr.reduce((a, b) => (pyCmp("Lt", b, a) ? b : a))
      }
      case "max": {
        const arr = args.length === 1 && Array.isArray(unwrapVal(args[0])) ? unwrapVal(args[0]) : args
        return arr.reduce((a, b) => (pyCmp("Gt", b, a) ? b : a))
      }
      case "sum": {
        const arr = this._toIterable(args[0])
        let acc = args.length > 1 ? args[1] : 0
        for (const x of arr) acc = pyAdd(acc, x)
        return acc
      }
      case "any": return this._toIterable(args[0]).some((x) => pyTruth(x))
      case "all": return this._toIterable(args[0]).every((x) => pyTruth(x))
      case "range": {
        let start = 0, stop = 0, step = 1
        if (args.length === 1) stop = pyInt(args[0])
        else if (args.length === 2) { start = pyInt(args[0]); stop = pyInt(args[1]) }
        else { start = pyInt(args[0]); stop = pyInt(args[1]); step = pyInt(args[2]) }
        if (step === 0) throw new RangeError("range() arg 3 must not be zero")
        const out = []
        if (step > 0) for (let i = start; i < stop; i += step) out.push(i)
        else for (let i = start; i > stop; i += step) out.push(i)
        return out
      }
      case "list": return this.graph.alloc("list", args.length ? this._toIterable(args[0]) : [], { revertable: true })
      case "tuple": return pyTuple(args.length ? this._toIterable(args[0]) : [])
      case "set": return this.graph.alloc("set", args.length ? this._toIterable(args[0]) : [], { revertable: true })
      case "dict": {
        const obj = {}
        if (args.length === 1) {
          const src = unwrapVal(args[0])
          if (src && typeof src === "object" && !Array.isArray(src)) Object.assign(obj, src)
        }
        for (const [k, v] of rawKwargs || []) obj[k] = this.evalExpr(v)
        return this.graph.alloc("dict", obj, { revertable: true })
      }
      case "sorted": {
        const arr = this._toIterable(args[0]).slice()
        const kw = Object.fromEntries((rawKwargs || []).map(([k, v]) => [k, this.evalExpr(v)]))
        arr.sort((a, b) => (pyCmp("Lt", a, b) ? -1 : pyCmp("Gt", a, b) ? 1 : 0))
        if (kw.reverse) arr.reverse()
        return this.graph.alloc("list", arr, { revertable: true })
      }
      case "reversed":
        return this._toIterable(args[0]).slice().reverse()
      case "enumerate": {
        const start = args.length > 1 ? pyInt(args[1]) : 0
        return this._toIterable(args[0]).map((v, i) => pyTuple([start + i, v]))
      }
      default:
        throw new Error(`Unsupported builtin: ${name}`)
    }
  }

  _evalMethod(obj, m, args) {
    // Versioned graph box methods (Revertable mutations!)
    if (obj && typeof obj === "object" && obj.__bs_graph_box__) {
      if (obj.kind === "list") {
        if (m === "append") { obj.append(args[0]); return null }
        if (m === "pop") return obj.pop(args.length ? pyInt(args[0]) : -1)
        if (m === "extend") { for (const x of this._toIterable(args[0])) obj.append(x); return null }
        if (m === "copy") return this.graph.alloc("list", obj.raw().slice(), { revertable: true })
        if (m === "clear") { while (obj.length > 0) obj.pop(); return null }
        if (m === "count") return obj.raw().filter((x) => pyEq(x, args[0])).length
        if (m === "remove") {
          const idx = obj.raw().findIndex((x) => pyEq(x, args[0]))
          if (idx < 0) throw new RangeError("list.remove(x): x not in list")
          obj.del(idx)
          return null
        }
      }
      if (obj.kind === "dict") {
        if (m === "get") {
          const v = obj.get(args[0])
          return v === undefined ? (args.length > 1 ? args[1] : null) : v
        }
        if (m === "keys") return Object.keys(obj.raw())
        if (m === "values") return Object.values(obj.raw())
        if (m === "items") return Object.entries(obj.raw()).map(([k, v]) => pyTuple([k, v]))
        if (m === "pop") {
          const k = String(args[0])
          const v = obj.get(k)
          if (v === undefined) {
            if (args.length > 1) return args[1]
            throw new RangeError(`KeyError: ${k}`)
          }
          obj.del(k)
          return v
        }
        if (m === "update") {
          const src = unwrapVal(args[0])
          for (const [k, v] of Object.entries(src || {})) obj.set(k, v)
          return null
        }
        if (m === "copy") return this.graph.alloc("dict", { ...obj.raw() }, { revertable: true })
        if (m === "clear") { for (const k of Object.keys(obj.raw())) obj.del(k); return null }
      }
      if (obj.kind === "set") {
        if (m === "add") { obj.add(args[0]); return null }
        if (m === "discard") { obj.discard(args[0]); return null }
        if (m === "remove") {
          if (!obj.has(args[0])) throw new RangeError(`KeyError: ${args[0]}`)
          obj.discard(args[0])
          return null
        }
        if (m === "copy") return this.graph.alloc("set", new Set(obj.raw()), { revertable: true })
      }
    }

    // String methods
    if (typeof obj === "string") {
      switch (m) {
        case "lower": return obj.toLowerCase()
        case "upper": return obj.toUpperCase()
        case "strip": return args.length ? obj.replace(new RegExp(`^[${args[0]}]+|[${args[0]}]+$`, "g"), "") : obj.trim()
        case "lstrip": return obj.trimStart()
        case "rstrip": return obj.trimEnd()
        case "startswith": return obj.startsWith(String(args[0]))
        case "endswith": return obj.endsWith(String(args[0]))
        case "split": {
          const parts = args.length === 0 || args[0] === null ? obj.trim().split(/\s+/).filter(Boolean) : obj.split(String(args[0]))
          return this.graph.alloc("list", parts, { revertable: true })
        }
        case "join": return this._toIterable(args[0]).map(pyStr).join(obj)
        case "replace": return obj.split(String(args[0])).join(String(args[1]))
        case "find": return obj.indexOf(String(args[0]))
        case "count": return obj.split(String(args[0])).length - 1
      }
    }

    // Plain dict fallback
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      if (m === "get") return Object.hasOwn(obj, String(args[0])) ? obj[String(args[0])] : (args.length > 1 ? args[1] : null)
      if (m === "keys") return Object.keys(obj)
      if (m === "values") return Object.values(obj)
    }

    throw new TypeError(`Unsupported method .${m}() on ${typeof obj}`)
  }

  _evalHost(name, args, rawKwargs) {
    const kwargs = Object.fromEntries((rawKwargs || []).map(([k, v]) => [k, this.evalExpr(v)]))
    if (name === "renpy.random.random" && this.rng) return this.rng.random()
    if (name === "renpy.random.randint" && this.rng) return this.rng.randint(pyInt(args[0]), pyInt(args[1]))
    if (name === "renpy.random.choice" && this.rng) return this.rng.choice(this._toIterable(args[0]))
    if (name === "renpy.rollback") { this.graph.rollback(args[0] ?? 1); return null }
    if (name === "renpy.checkpoint") { this.graph.checkpoint(); return null }
    if (typeof this.host[name] === "function") return this.host[name](args, kwargs, this)
    return null
  }

  _assignTarget(t, val) {
    const kind = t[0]
    if (kind === "t_var") {
      this.writeVar(t[1], val)
      return
    }
    if (kind === "t_attr") {
      const obj = this.evalExpr(t[1])
      if (obj && obj.__bs_graph_box__) obj.set(t[2], val)
      else obj[t[2]] = val
      return
    }
    if (kind === "t_index") {
      const obj = this.evalExpr(t[1])
      const key = this.evalExpr(t[2])
      if (obj && obj.__bs_graph_box__) obj.set(key, val)
      else obj[key] = val
      return
    }
    if (kind === "t_unpack") {
      const seq = this._toIterable(val)
      if (seq.length !== t[1].length) {
        throw new RangeError(`ValueError: unpack expected ${t[1].length}, got ${seq.length}`)
      }
      for (let i = 0; i < t[1].length; i++) this._assignTarget(t[1][i], seq[i])
      return
    }
    throw new Error(`Unknown target kind: ${kind}`)
  }

  _readTarget(t) {
    if (t[0] === "t_var") return this.readVar(t[1])
    if (t[0] === "t_attr") {
      const obj = this.evalExpr(t[1])
      return obj && obj.__bs_graph_box__ ? obj.get(t[2]) : obj[t[2]]
    }
    if (t[0] === "t_index") {
      const obj = this.evalExpr(t[1])
      const key = this.evalExpr(t[2])
      return obj && obj.__bs_graph_box__ ? obj.get(key) : pyIndex(obj, key)
    }
    throw new Error(`Cannot augassign target ${t[0]}`)
  }

  execBlock(stmts) {
    for (const s of stmts) {
      if (--this._stepBudget <= 0) throw new Error("PyIR step budget exceeded")
      this.execStmt(s)
    }
  }

  execStmt(s) {
    switch (s[0]) {
      case "assign": {
        const val = this.evalExpr(s[2])
        for (const t of s[1]) this._assignTarget(t, val)
        return
      }
      case "augassign": {
        const cur = this._readTarget(s[1])
        const rhs = this.evalExpr(s[3])
        let next
        switch (s[2]) {
          case "Add": next = pyAdd(cur, rhs); break
          case "Sub": next = pyNum(cur) - pyNum(rhs); break
          case "Mult": next = pyMul(cur, rhs); break
          case "Div": next = pyDiv(cur, rhs); break
          case "FloorDiv": next = pyFloorDiv(cur, rhs); break
          case "Mod": next = pyMod(cur, rhs); break
        }
        this._assignTarget(s[1], next)
        return
      }
      case "if": {
        if (pyTruth(this.evalExpr(s[1]))) this.execBlock(s[2])
        else if (s[3] && s[3].length) this.execBlock(s[3])
        return
      }
      case "for": {
        const seq = this._toIterable(this.evalExpr(s[2]))
        for (const item of seq) {
          this._assignTarget(s[1], item)
          try {
            this.execBlock(s[3])
          } catch (e) {
            if (e instanceof BreakSignal) break
            if (e instanceof ContinueSignal) continue
            throw e
          }
        }
        return
      }
      case "while": {
        while (pyTruth(this.evalExpr(s[1]))) {
          if (--this._stepBudget <= 0) throw new Error("PyIR loop budget exceeded")
          try {
            this.execBlock(s[2])
          } catch (e) {
            if (e instanceof BreakSignal) break
            if (e instanceof ContinueSignal) continue
            throw e
          }
        }
        return
      }
      case "break": throw new BreakSignal()
      case "continue": throw new ContinueSignal()
      case "return": throw new ReturnSignal(this.evalExpr(s[1]))
      case "expr": this.evalExpr(s[1]); return
      case "del": {
        for (const t of s[1]) {
          if (t[0] === "t_index") {
            const obj = this.evalExpr(t[1])
            const key = this.evalExpr(t[2])
            if (obj && obj.__bs_graph_box__) obj.del(key)
            else delete obj[key]
          }
        }
        return
      }
      case "try": {
        try {
          this.execBlock(s[1])
        } catch (err) {
          if (err instanceof ReturnSignal || err instanceof BreakSignal || err instanceof ContinueSignal) throw err
          let handled = false
          for (const [excType, bindName, body] of s[2]) {
            if (!excType || excType === "Exception" || err.message.startsWith(excType)) {
              if (bindName) this.writeVar(bindName, err.message)
              this.execBlock(body)
              handled = true
              break
            }
          }
          if (!handled) throw err
        }
        return
      }
      case "raise": {
        const exc = this.evalExpr(s[1])
        throw new Error(exc ? pyStr(exc) : "RuntimeError")
      }
      case "def":
        this.defineFunc(s[1])
        return
      case "class": {
        const cdef = s[1]
        if (!this.classes) this.classes = new Map()
        this.classes.set(cdef.name, cdef)
        this.writeVar(cdef.name, { __bs_class__: cdef.name })
        return
      }
      case "nop":
        return
      default:
        throw new Error(`Unknown IR stmt: ${s[0]}`)
    }
  }

  instantiateClass(name, args = [], kwargs = {}) {
    const cdef = this.classes?.get(name)
    if (!cdef) throw new ReferenceError(`Undefined class: ${name}`)
    const inst = this.graph.alloc("object", {}, { revertable: true, classRef: name })
    if (cdef.methods?.__init__) {
      this._invokeFnDef(cdef.methods.__init__, [inst, ...args], kwargs)
    }
    return inst
  }

  _invokeFnDef(fn, args = [], kwargs = {}) {
    const locals = new Map()
    const params = fn.params || []
    const defaults = fn.defaults || []
    const defStart = params.length - defaults.length
    const usedKw = new Set()
    for (let i = 0; i < params.length; i++) {
      const pname = params[i]
      if (i < args.length) locals.set(pname, args[i])
      else if (Object.hasOwn(kwargs, pname)) { locals.set(pname, kwargs[pname]); usedKw.add(pname) }
      else if (i >= defStart) locals.set(pname, this.evalExpr(defaults[i - defStart]))
      else throw new TypeError(`${fn.name}() missing required argument '${pname}'`)
    }
    if (fn.vararg) {
      locals.set(fn.vararg, pyTuple(args.slice(params.length)))
    }
    if (fn.kwarg) {
      const rem = {}
      for (const [k, v] of Object.entries(kwargs)) if (!usedKw.has(k)) rem[k] = v
      locals.set(fn.kwarg, this.graph.alloc("dict", rem, { revertable: true }))
    }
    this._frames.push({
      locals,
      localNames: new Set(fn.locals || params),
      globalNames: new Set(fn.globals || []),
    })
    try {
      this.execBlock(fn.body)
      return null
    } catch (e) {
      if (e instanceof ReturnSignal) return e.val
      throw e
    } finally {
      this._frames.pop()
    }
  }

  callFunc(name, args = [], kwargs = {}) {
    const fn = this.funcs.get(name)
    if (!fn) throw new ReferenceError(`Undefined function: ${name}`)
    return this._invokeFnDef(fn, args, kwargs)
  }
}
