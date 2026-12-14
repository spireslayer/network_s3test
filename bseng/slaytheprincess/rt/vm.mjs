// General Ren'Py IR VM. Zero eval, zero title dependency.
// Effects and host syscalls are dispatched to `host` when provided, recorded as observable
// events in projection mode, or raise explicit Barrier errors in strict mode.
export class Barrier extends Error {}
function check(ok, msg) {
  if (!ok) throw new Barrier(msg)
}
function scalar(v) {
  return v === null || ["string", "boolean", "number"].includes(typeof v)
}
function numeric(v) {
  return typeof v === "number" || typeof v === "boolean"
}
function safe(v) {
  check(Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)), "numeric range")
  return v
}
function truth(v) {
  if (scalar(v)) return !!v
  if (Array.isArray(v)) return !!v.length
  if (v instanceof Set) return !!v.size
  return !!Object.keys(v).length
}
function cmp(op, x, y) {
  if (op === "Is" || op === "IsNot") {
    const eq = x === y
    return op === "Is" ? eq : !eq
  }
  if (op === "In" || op === "NotIn") {
    let hit
    if (Array.isArray(y) || y instanceof Set) hit = Array.from(y).some((v) => cmp("Eq", x, v))
    else if (typeof y === "string" && typeof x === "string") hit = y.includes(x)
    else {
      check(y && typeof y === "object" && typeof x === "string", "membership")
      hit = Object.hasOwn(y, x)
    }
    return op === "In" ? hit : !hit
  }
  if (numeric(x) && numeric(y)) {
    x = +x
    y = +y
  }
  if (op === "Eq" || op === "NotEq") {
    check(scalar(x) && scalar(y), "complex equality")
    return op === "Eq" ? x === y : x !== y
  }
  check(numeric(x) && numeric(y), "non-numeric order")
  switch (op) {
    case "Lt":
      return x < y
    case "LtE":
      return x <= y
    case "Gt":
      return x > y
    case "GtE":
      return x >= y
  }
  throw new Barrier("comparison " + op)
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
  constructor(program, seed = null, { project = false, entry = "start", host = null } = {}) {
    check(program.version === 1 && Object.hasOwn(program.labels, entry), "program or entry")
    seed ??= ["seed", program.defaults, ["large", "web", null], "gles2"]
    this.p = program
    this.project = project
    this.host = host
    this.s = {
      pc: program.labels[entry],
      stack: [],
      vars: structuredClone(seed[1]),
      variants: seed[2],
      renderer: seed[3],
      writes: new Set(),
    }
    this.events = []
    this.effects = []
    this.visited = new Set()
  }
  snapshot() {
    return structuredClone({ hash: this.p.hash, state: this.s })
  }
  restore(snap) {
    check(snap.hash === this.p.hash, "snapshot version")
    this.s = structuredClone(snap.state)
    if (!(this.s.writes instanceof Set)) {
      this.s.writes = new Set(Array.isArray(this.s.writes) ? this.s.writes : [])
    }
    this.events = []
    this.effects = []
    this.visited.clear()
  }
  read(k) {
    const src = this.local?.names.includes(k) ? this.local.values : this.s.vars
    if (
      !Object.hasOwn(src, k) &&
      (k.startsWith("persistent.") || k.startsWith("_preferences.") || k.startsWith("preferences."))
    )
      return null
    check(Object.hasOwn(src, k), "undefined " + k)
    return src[k]
  }
  write(k, v) {
    check(k !== "__proto__", "reserved name")
    if (this.local?.names.includes(k)) this.local.values[k] = v
    else {
      this.s.vars[k] = v
      this.s.writes.add(k)
    }
  }
  effect(k) {
    check(this.project, "unimplemented effect " + k)
    this.effects.push(k)
  }
  callHost(name, rawArgs, rawKwargs, isExpr) {
    const evalArg = (x) => (Array.isArray(x) && x[0] === "raw" ? { raw: x[1] } : this.expr(x))
    const args = (rawArgs || []).map(evalArg)
    const kwargs = Object.fromEntries((rawKwargs || []).map(([k, v]) => [k, evalArg(v)]))
    if (this.host && typeof this.host[name] === "function") {
      return this.host[name](args, kwargs, this)
    }
    check(this.project, "unimplemented host " + name)
    this.effects.push(name)
    return isExpr ? defaultHostExpr(name) : null
  }
  // Result describes a displayable. Applying transforms belongs to the renderer.
  select(table, id) {
    const row = table.images[id]
    check(row, "unknown image")
    const [, pattern, choices] = row
    const index = table.selectors[pattern].findIndex((x) => truth(this.expr(x)))
    return { index, ref: index === -1 ? null : choices[index] }
  }
  expr(a) {
    if (!Array.isArray(a)) return a
    const [op, u, v] = a,
      e = (x) => this.expr(x)
    switch (op) {
      case "get":
        return this.read(u)
      case "variant":
        return this.s.variants.includes(e(u))
      case "renderer":
        return this.s.renderer
      case "Not":
        return !truth(e(u))
      case "USub": {
        const x = e(u)
        check(numeric(x), "negation")
        return safe(-x)
      }
      case "UAdd": {
        const x = e(u)
        check(numeric(x), "unary plus")
        return safe(+x)
      }
      case "And":
      case "Or": {
        let r
        for (let i = 1; i < a.length; i++) {
          r = e(a[i])
          if (truth(r) === (op === "Or")) return r
        }
        return r
      }
      case "cmp": {
        let l = e(v)
        for (let i = 0; i < u.length; i++) {
          const r = e(a[3 + i])
          if (!cmp(u[i], l, r)) return false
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
        const x = e(u),
          y = e(v)
        if (op === "Add" && typeof x === "string" && typeof y === "string") return x + y
        if (op === "Add" && Array.isArray(x) && Array.isArray(y)) return [...x, ...y]
        check(numeric(x) && numeric(y), "arithmetic")
        if (op === "Add") return safe(+x + +y)
        if (op === "Sub") return safe(x - y)
        if (op === "Mult") return safe(x * y)
        check(+y !== 0, "division by zero")
        if (op === "Div") return safe(x / y)
        if (op === "FloorDiv") return safe(Math.floor(x / y))
        return safe(((x % y) + y) % y)
      }
      case "fn":
        return this.invoke(u, a.slice(2).map(e))
      case "host":
        return this.callHost(u, v, a[3], true)
      case "builtin": {
        const xs = a.slice(2).map(e)
        if (u === "len") {
          check(xs.length === 1 && xs[0] != null, "len")
          const t = xs[0]
          if (typeof t === "string" || Array.isArray(t)) return t.length
          if (t instanceof Set) return t.size
          return Object.keys(t).length
        }
        if (u === "str") return xs.length === 1 ? (xs[0] === null ? "None" : String(xs[0])) : ""
        if (u === "int") return safe(Math.trunc(Number(xs[0])))
        if (u === "float") return safe(Number(xs[0]))
        if (u === "bool") return truth(xs[0])
        check(xs.every(numeric) && (u === "abs" ? xs.length === 1 : xs.length >= 2), "builtin")
        return safe(Math[u](...xs))
      }
      case "strm": {
        const s = e(v)
        check(typeof s === "string", "string method")
        if (u === "lower") return s.toLowerCase()
        if (u === "upper") return s.toUpperCase()
        if (u === "strip") return s.trim()
        throw new Barrier("strm " + u)
      }
      case "dict":
        return Object.fromEntries(u.map(([k, x]) => [e(k), e(x)]))
      case "list":
        return a.slice(1).map(e)
      case "emptyset":
        return new Set()
      case "item":
      case "lookup": {
        const obj = e(u),
          key = e(v),
          fallback = a.length > 3 ? e(a[3]) : null
        if (Array.isArray(obj) && op === "item" && Number.isInteger(key)) {
          check(key >= -obj.length && key < obj.length, "index")
          return obj.at(key)
        }
        check(obj?.constructor === Object && typeof key === "string", "dict lookup")
        if (Object.hasOwn(obj, key)) return obj[key]
        check(op === "lookup", "missing key " + key)
        return fallback
      }
      case "block":
        throw new Barrier(u)
      default:
        throw new Barrier("expression " + op)
    }
  }
  invoke(name, args = []) {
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
    for (const [op, x, y, z] of body) {
      switch (op) {
        case "set": {
          const val = this.expr(y)
          for (const k of x) this.write(k, val)
          break
        }
        case "put": {
          const val = this.expr(z),
            obj = this.read(x),
            key = this.expr(y)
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
          const arr = this.read(x)
          check(Array.isArray(arr), "append target")
          arr.push(this.expr(y))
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
          const r = this.suite(truth(this.expr(x)) ? y : z)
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
  // Choose the source slot rather than the visible row. Filtering can change
  // both the number and order of rows between two visits to the same menu.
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
            for (const [cond, target] of x)
              if (truth(this.expr(cond))) {
                dst = target
                break
              }
            break
          case "say":
          case "voice":
            this.events.push([op, file, line, x])
            break
          case "menu": {
            const valid = x.filter((row) => truth(this.expr(row[1])))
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
