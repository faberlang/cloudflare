// Unified zero-dependency JS host runtime for `faber-emit-wasm`.
// Shared by `browser.mjs` and `host.mjs` so browser and Node hosts never drift.

const UTF8_DECODER = new TextDecoder("utf-8");

function createTextStore(getMemory) {
  const strings = [""]; // handle 0 = ""
  const byValue = new Map([["", 0]]);

  function intern(str) {
    const s = String(str);
    const existing = byValue.get(s);
    if (existing !== undefined) return existing;
    const id = strings.length;
    strings.push(s);
    byValue.set(s, id);
    return id;
  }

  function read(handle) {
    if (handle >= 0 && handle < strings.length) return strings[handle];
    return "";
  }

  function readMem(ptr, len) {
    const mem = getMemory();
    if (!mem) throw new Error("wasm module does not export linear memory");
    const bytes = new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0);
    return UTF8_DECODER.decode(bytes);
  }

  return { intern, read, readMem };
}

function createHandleTable() {
  const items = [null]; // 0 reserved for none/null
  function alloc(val) {
    const id = items.length;
    items.push(val);
    return id;
  }
  function get(id) {
    if (id <= 0 || id >= items.length) {
      throw new Error(`invalid faber host handle: ${id}`);
    }
    return items[id];
  }
  function tryGet(id) {
    if (id <= 0 || id >= items.length) return null;
    return items[id];
  }
  return { alloc, get, tryGet };
}

function formatFloat(v) {
  if (Number.isFinite(v) && Number.isInteger(v)) return v.toFixed(1);
  return String(v);
}

function formatTemplate(template, args) {
  let out = "";
  let argIdx = 0;
  for (let i = 0; i < template.length; i++) {
    if (template[i] === "§" && argIdx < args.length) {
      out += String(args[argIdx++]);
    } else {
      out += template[i];
    }
  }
  return out;
}

export function buildFaberHost({ onDiagnostic = () => {}, seams = null, external = null, routes = null } = {}) {
  let instanceRef = null;
  let routeTable = null;
  const getMemory = () => instanceRef?.exports?.memory ?? null;
  const texts = createTextStore(getMemory);
  const handles = createHandleTable();
  const displayTokens = { true: "true", false: "false", none: "none", tuple: "tuple" };
  let errActive = 0;
  let errPayload = 0n;
  let catchDepth = 0;

  function raiseHostError(msg) {
    if (catchDepth > 0) {
      errActive = 1;
      errPayload = BigInt(texts.intern(msg));
      return true;
    }
    return false;
  }

  function aggregateEq(aH, bH) {
    if (aH === bH) return 1;
    const a = handles.tryGet(aH);
    const b = handles.tryGet(bH);
    if (!a && b?.kind === "option") return b.present ? 0 : 1;
    if (!b && a?.kind === "option") return a.present ? 0 : 1;
    if (a?.kind === "option" && b?.kind === "option") {
      if (!a.present && !b.present) return 1;
      if (a.present !== b.present) return 0;
      if (a.value === b.value) return 1;
      if (a.elemKind === 3 && b.elemKind === 3) {
        const av = handles.tryGet(Number(a.value));
        const bv = handles.tryGet(Number(b.value));
        if (av && bv) return aggregateEq(Number(a.value), Number(b.value));
      }
      return 0;
    }
    if (!a || !b || a.kind !== "struct" || b.kind !== "struct") return 0;
    if (a.genusId !== b.genusId || a.fields.length !== b.fields.length) return 0;
    for (let i = 0; i < a.fields.length; i += 1) {
      if (a.fields[i] !== b.fields[i]) {
        const af = handles.tryGet(Number(a.fields[i]));
        const bf = handles.tryGet(Number(b.fields[i]));
        if (af && bf && aggregateEq(Number(a.fields[i]), Number(b.fields[i])) === 1) continue;
        return 0;
      }
    }
    return 1;
  }

  function answer(route, payload = "") {
    const fn = instanceRef?.exports?.__faber_answer;
    if (typeof fn !== "function") {
      throw new Error(`wasm module exports no __faber_answer handler for route: ${route}`);
    }
    const rH = texts.intern(String(route));
    const pH = texts.intern(String(payload));
    const resH = fn(rH, pH);
    return resH < 0 ? undefined : texts.read(resH);
  }

  function decodeRouteOpener(kind, bits) {
    switch (kind) {
      case 0:
        return undefined;
      case 1:
        return Number(bits);
      case 2: {
        const buf = new ArrayBuffer(8);
        new DataView(buf).setBigInt64(0, BigInt(bits), true);
        return new DataView(buf).getFloat64(0, true);
      }
      case 3:
        return Number(bits) !== 0;
      case 4:
        return texts.read(Number(bits));
      case 5: {
        const arr = handles.get(Number(bits));
        return arr.items.map((x) => texts.read(Number(x)));
      }
      case 6: {
        const arr = handles.get(Number(bits));
        return arr.items.map((x) => Number(x));
      }
      case 7:
      case 8:
        return handles.get(Number(bits));
      default:
        return undefined;
    }
  }

  function dispatchHostRoute(routeH, openerKind, openerBits) {
    const route = texts.read(routeH);
    const opener = decodeRouteOpener(openerKind, openerBits);
    if (route === "runtime:echo") return opener;
    const handler = routeTable && Object.prototype.hasOwnProperty.call(routeTable, route)
      ? routeTable[route]
      : null;
    if (typeof handler !== "function") {
      throw new Error(`host route not implemented: ${route}`);
    }
    return handler(opener, answer);
  }

  function emitLine(line) {
    onDiagnostic(String(line));
  }

  const rtV1 = {
    // --- Diagnostics, printing, assertions, traps ---
    __faber_rt_v1_set_display_tokens(tTrue, tFalse, tNone, tTuple) {
      displayTokens.true = texts.read(tTrue);
      displayTokens.false = texts.read(tFalse);
      displayTokens.none = texts.read(tNone);
      displayTokens.tuple = texts.read(tTuple);
    },
    __faber_rt_v1_diagnostic_nota_i1(v) {
      emitLine(v ? displayTokens.true : displayTokens.false);
    },
    __faber_rt_v1_diagnostic_nota_i64(v) {
      emitLine(v.toString());
    },
    __faber_rt_v1_diagnostic_nota_f64(v) {
      emitLine(formatFloat(v));
    },
    __faber_rt_v1_diagnostic_nota_ptr(h) {
      emitLine(texts.read(h));
    },
    __faber_rt_v1_print_i64(v) {
      emitLine(v.toString());
    },
    __faber_rt_v1_print_f64(v) {
      emitLine(formatFloat(v));
    },
    __faber_rt_v1_print_bool(v) {
      emitLine(v ? displayTokens.true : displayTokens.false);
    },
    __faber_rt_v1_print_text(h) {
      emitLine(texts.read(h));
    },
    __faber_rt_v1_assert(cond) {
      if (!cond) throw new Error("faber assertion failed");
    },
    __faber_rt_v1_assert_message(cond, msgH) {
      if (!cond) throw new Error(`faber assertion failed: ${texts.read(msgH)}`);
    },
    __faber_rt_v1_trap(msgH, kind) {
      throw new Error(`faber trap(${kind}): ${texts.read(msgH)}`);
    },
    __faber_rt_v1_err_enter() {
      catchDepth += 1;
    },
    __faber_rt_v1_err_leave() {
      if (catchDepth > 0) catchDepth -= 1;
    },
    __faber_rt_v1_err_throw(payload) {
      if (catchDepth > 0) {
        errActive = 1;
        errPayload = BigInt(payload);
        return;
      }
      throw new Error(`uncaught faber error: ${payload}`);
    },
    __faber_rt_v1_err_is_set() {
      return errActive;
    },
    __faber_rt_v1_err_take() {
      const p = errPayload;
      errActive = 0;
      errPayload = 0n;
      return p;
    },
    __faber_rt_v1_aggregate_eq(aH, bH) {
      return aggregateEq(aH, bH);
    },

    // --- Text literal & full string operations (GAP-HOST-1) ---
    __faber_rt_v1_text_from_mem(ptr, len) {
      return texts.intern(texts.readMem(ptr, len));
    },
    __faber_rt_v1_text_from_i64(v) {
      return texts.intern(v.toString());
    },
    __faber_rt_v1_text_from_f64(v) {
      return texts.intern(formatFloat(v));
    },
    __faber_rt_v1_text_from_bool(v) {
      return texts.intern(v ? displayTokens.true : displayTokens.false);
    },
    __faber_rt_v1_text_concat(a, b) {
      return texts.intern(texts.read(a) + texts.read(b));
    },
    __faber_rt_v1_text_eq(a, b) {
      return texts.read(a) === texts.read(b) ? 1 : 0;
    },
    __faber_rt_v1_text_cmp(a, b) {
      const sa = texts.read(a);
      const sb = texts.read(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    },
    __faber_rt_v1_text_length(h) {
      return BigInt([...texts.read(h)].length);
    },
    __faber_rt_v1_text_is_empty(h) {
      return [...texts.read(h)].length === 0 ? 1 : 0;
    },
    __faber_rt_v1_text_uppercase(h) {
      return texts.intern(texts.read(h).toUpperCase());
    },
    __faber_rt_v1_text_lowercase(h) {
      return texts.intern(texts.read(h).toLowerCase());
    },
    __faber_rt_v1_text_trim(h) {
      return texts.intern(texts.read(h).trim());
    },
    __faber_rt_v1_text_contains(h, needle) {
      return texts.read(h).includes(texts.read(needle)) ? 1 : 0;
    },
    __faber_rt_v1_text_starts_with(h, prefix) {
      return texts.read(h).startsWith(texts.read(prefix)) ? 1 : 0;
    },
    __faber_rt_v1_text_ends_with(h, suffix) {
      return texts.read(h).endsWith(texts.read(suffix)) ? 1 : 0;
    },
    __faber_rt_v1_text_replace(h, fromH, toH) {
      return texts.intern(texts.read(h).split(texts.read(fromH)).join(texts.read(toH)));
    },
    __faber_rt_v1_text_slice(h, start, end) {
      const chars = [...texts.read(h)];
      const s = Number(start);
      const e = Number(end);
      if (s < 0 || e < s || e > chars.length) {
        if (raiseHostError("string slice out of bounds")) return 0;
        throw new Error(`string slice out of bounds: ${s}..${e} (len ${chars.length})`);
      }
      return texts.intern(chars.slice(s, e).join(""));
    },
    __faber_rt_v1_text_split(h, sepH) {
      const parts = texts.read(h).split(texts.read(sepH)).map((p) => BigInt(texts.intern(p)));
      return handles.alloc({ kind: "array", elemKind: 3, items: parts });
    },
    __faber_rt_v1_text_parse_integer(h) {
      const s = texts.read(h).trim();
      if (!/^[+-]?\d+$/.test(s)) {
        if (raiseHostError(`invalid integer: ${s}`)) return 0n;
        throw new Error(`invalid integer: ${s}`);
      }
      return BigInt(s);
    },

    // --- Formatting ---
    __faber_rt_v1_format_i64(tpl, a) {
      return texts.intern(formatTemplate(texts.read(tpl), [a.toString()]));
    },
    __faber_rt_v1_format_i64_i64(tpl, a, b) {
      return texts.intern(formatTemplate(texts.read(tpl), [a.toString(), b.toString()]));
    },
    __faber_rt_v1_format_f64(tpl, a) {
      return texts.intern(formatTemplate(texts.read(tpl), [formatFloat(a)]));
    },
    __faber_rt_v1_format_text(tpl, a) {
      return texts.intern(formatTemplate(texts.read(tpl), [texts.read(a)]));
    },
    __faber_rt_v1_format_1_ptr_to_ptr(tpl, a) {
      return texts.intern(formatTemplate(texts.read(tpl), [texts.read(a)]));
    },
    __faber_rt_v1_format_text_text(tpl, a, b) {
      return texts.intern(formatTemplate(texts.read(tpl), [texts.read(a), texts.read(b)]));
    },
    __faber_rt_v1_format_text_text_text(tpl, a, b, c) {
      return texts.intern(formatTemplate(texts.read(tpl), [texts.read(a), texts.read(b), texts.read(c)]));
    },

    // --- Options ---
    __faber_rt_v1_option_none(elemKind) {
      return handles.alloc({ kind: "option", elemKind, present: false, value: 0n });
    },
    __faber_rt_v1_option_some(val, elemKind) {
      return handles.alloc({ kind: "option", elemKind, present: true, value: val });
    },
    __faber_rt_v1_option_is_present(h) {
      return h !== 0 && handles.get(h).present ? 1 : 0;
    },
    __faber_rt_v1_option_get(h) {
      const opt = handles.get(h);
      if (!opt.present) throw new Error("faber unwrap of none option");
      return opt.value;
    },
    __faber_rt_v1_option_get_or(h, fallback) {
      const opt = handles.get(h);
      return opt.present ? opt.value : fallback;
    },

    // --- Lists / Arrays (GAP-HOST-1 complete suite) ---
    __faber_rt_v1_array_new(elemKind) {
      return handles.alloc({ kind: "array", elemKind, items: [] });
    },
    __faber_rt_v1_array_push(h, val) {
      const arr = handles.get(h);
      arr.items.push(val);
      return h;
    },
    __faber_rt_v1_array_push_f64(h, val) {
      const arr = handles.get(h);
      arr.items.push(val);
      return h;
    },
    __faber_rt_v1_array_length(h) {
      return BigInt(handles.get(h).items.length);
    },
    __faber_rt_v1_array_is_empty(h) {
      return handles.get(h).items.length === 0 ? 1 : 0;
    },
    __faber_rt_v1_array_get(h, idx) {
      const arr = handles.get(h);
      const i = Number(idx);
      if (i < 0 || i >= arr.items.length) throw new Error(`array index out of bounds: ${i}`);
      return arr.items[i];
    },
    __faber_rt_v1_array_get_f64(h, idx) {
      const arr = handles.get(h);
      const i = Number(idx);
      if (i < 0 || i >= arr.items.length) throw new Error(`array index out of bounds: ${i}`);
      return arr.items[i];
    },
    __faber_rt_v1_array_set(h, idx, val) {
      const arr = handles.get(h);
      const i = Number(idx);
      if (i < 0 || i >= arr.items.length) throw new Error(`array index out of bounds: ${i}`);
      arr.items[i] = val;
    },
    __faber_rt_v1_array_set_f64(h, idx, val) {
      const arr = handles.get(h);
      const i = Number(idx);
      if (i < 0 || i >= arr.items.length) throw new Error(`array index out of bounds: ${i}`);
      arr.items[i] = val;
    },
    __faber_rt_v1_array_contains(h, val) {
      return handles.get(h).items.includes(val) ? 1 : 0;
    },
    __faber_rt_v1_array_reverse(h) {
      const arr = handles.get(h);
      arr.items.reverse();
      return h;
    },
    __faber_rt_v1_array_sort(h) {
      const arr = handles.get(h);
      arr.items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return h;
    },
    __faber_rt_v1_array_sum_i64(h) {
      return handles.get(h).items.reduce((a, b) => a + b, 0n);
    },
    __faber_rt_v1_array_first(h) {
      const arr = handles.get(h);
      if (arr.items.length === 0) throw new Error("array_first on empty list");
      return arr.items[0];
    },
    __faber_rt_v1_array_first_f64(h) {
      const arr = handles.get(h);
      if (arr.items.length === 0) throw new Error("array_first on empty list");
      return arr.items[0];
    },
    __faber_rt_v1_array_last(h) {
      const arr = handles.get(h);
      if (arr.items.length === 0) throw new Error("array_last on empty list");
      return arr.items[arr.items.length - 1];
    },
    __faber_rt_v1_array_last_f64(h) {
      const arr = handles.get(h);
      if (arr.items.length === 0) throw new Error("array_last on empty list");
      return arr.items[arr.items.length - 1];
    },
    __faber_rt_v1_array_slice(h, start, end) {
      const arr = handles.get(h);
      const s = Number(start);
      const e = Number(end);
      if (s < 0 || e < s || e > arr.items.length) {
        if (raiseHostError("list slice out of bounds")) return handles.alloc({ kind: "array", elemKind: arr.elemKind, items: [] });
        throw new Error(`list slice out of bounds: ${s}..${e} (len ${arr.items.length})`);
      }
      return handles.alloc({ kind: "array", elemKind: arr.elemKind, items: arr.items.slice(s, e) });
    },

    // --- Maps & Sets (GAP-HOST-1) ---
    __faber_rt_v1_map_new(keyKind, valKind) {
      return handles.alloc({ kind: "map", keyKind, valKind, entries: new Map() });
    },
    __faber_rt_v1_map_set(h, k, v) {
      handles.get(h).entries.set(k, v);
      return h;
    },
    // ABI spelling; same as map_set (emit/host keep both).
    __faber_rt_v1_map_put(h, k, v) {
      handles.get(h).entries.set(k, v);
      return h;
    },
    __faber_rt_v1_map_get(h, k) {
      const m = handles.get(h).entries;
      if (!m.has(k)) {
        if (raiseHostError("map key not found")) return 0n;
        throw new Error("map key not found");
      }
      return m.get(k);
    },
    __faber_rt_v1_map_keys(h) {
      const m = handles.get(h);
      return handles.alloc({ kind: "array", elemKind: m.keyKind, items: Array.from(m.entries.keys()) });
    },
    __faber_rt_v1_map_values(h) {
      const m = handles.get(h);
      return handles.alloc({ kind: "array", elemKind: m.valKind, items: Array.from(m.entries.values()) });
    },
    __faber_rt_v1_map_contains(h, k) {
      return handles.get(h).entries.has(k) ? 1 : 0;
    },
    __faber_rt_v1_map_length(h) {
      return BigInt(handles.get(h).entries.size);
    },
    __faber_rt_v1_map_is_empty(h) {
      return handles.get(h).entries.size === 0 ? 1 : 0;
    },
    __faber_rt_v1_map_delete(h, k) {
      return handles.get(h).entries.delete(k) ? 1 : 0;
    },
    __faber_rt_v1_set_new(elemKind) {
      return handles.alloc({ kind: "set", elemKind, items: new Set() });
    },
    __faber_rt_v1_set_from_array(arrH) {
      const arr = handles.get(arrH);
      return handles.alloc({ kind: "set", elemKind: arr.elemKind, items: new Set(arr.items) });
    },
    __faber_rt_v1_set_add(h, val) {
      handles.get(h).items.add(val);
      return h;
    },
    __faber_rt_v1_set_contains(h, val) {
      return handles.get(h).items.has(val) ? 1 : 0;
    },
    __faber_rt_v1_set_length(h) {
      return BigInt(handles.get(h).items.size);
    },
    __faber_rt_v1_set_is_empty(h) {
      return handles.get(h).items.size === 0 ? 1 : 0;
    },
    __faber_rt_v1_set_is_subset(aH, bH) {
      const a = handles.get(aH).items;
      const b = handles.get(bH).items;
      for (const x of a) if (!b.has(x)) return 0;
      return 1;
    },
    __faber_rt_v1_set_is_superset(aH, bH) {
      const a = handles.get(aH).items;
      const b = handles.get(bH).items;
      for (const x of b) if (!a.has(x)) return 0;
      return 1;
    },
    __faber_rt_v1_f64_slice_write(arrH, offset) {
      const mem = getMemory();
      if (!mem) throw new Error("wasm module does not export linear memory");
      const arr = handles.get(arrH);
      const view = new Float64Array(mem.buffer, offset >>> 0, arr.items.length);
      for (let i = 0; i < arr.items.length; i++) view[i] = Number(arr.items[i]);
      return arr.items.length;
    },

    // --- Arbitrary-precision integers (inf) ---
    __faber_rt_v1_inf_int(v) {
      return handles.alloc({ kind: "inf", value: BigInt(v) });
    },
    __faber_rt_v1_inf_neg(h) {
      return handles.alloc({ kind: "inf", value: -handles.get(h).value });
    },
    __faber_rt_v1_inf_compare(a, b) {
      const va = handles.get(a).value;
      const vb = handles.get(b).value;
      return va < vb ? -1 : va > vb ? 1 : 0;
    },
    __faber_rt_v1_inf_text(h) {
      return texts.intern(handles.get(h).value.toString());
    },

    // --- Call / Answer host routes ---
    __faber_rt_v1_route_call_void(routeH, openerKind, openerBits) {
      dispatchHostRoute(routeH, openerKind, openerBits);
    },
    __faber_rt_v1_route_call_i64(routeH, openerKind, openerBits) {
      const res = dispatchHostRoute(routeH, openerKind, openerBits);
      return BigInt(Math.trunc(Number(res ?? 0)));
    },
    __faber_rt_v1_route_call_f64(routeH, openerKind, openerBits) {
      const res = dispatchHostRoute(routeH, openerKind, openerBits);
      return Number(res ?? 0);
    },
    __faber_rt_v1_route_call_bool(routeH, openerKind, openerBits) {
      return dispatchHostRoute(routeH, openerKind, openerBits) ? 1 : 0;
    },
    __faber_rt_v1_route_call_text(routeH, openerKind, openerBits) {
      const res = dispatchHostRoute(routeH, openerKind, openerBits);
      return texts.intern(res == null ? "" : String(res));
    },
    __faber_rt_v1_route_call_list_i64(routeH, openerKind, openerBits) {
      const res = dispatchHostRoute(routeH, openerKind, openerBits);
      const items = Array.isArray(res) ? res.map((x) => BigInt(Math.trunc(Number(x)))) : [];
      return handles.alloc({ kind: "array", elemKind: 1, items });
    },
    __faber_rt_v1_route_call_list_text(routeH, openerKind, openerBits) {
      const res = dispatchHostRoute(routeH, openerKind, openerBits);
      const items = Array.isArray(res) ? res.map((x) => BigInt(texts.intern(String(x)))) : [];
      return handles.alloc({ kind: "array", elemKind: 3, items });
    },
  };

  // --- Aggregate (struct/class) host functions ---
  function resolveAggregateImport(name) {
    if (name === "genus_id") {
      return (h) => handles.get(h).genusId;
    }
    if (name.startsWith("struct_")) {
      return (genusId, ...fields) => handles.alloc({ kind: "struct", genusId, fields });
    }
    if (name.startsWith("field_i32_to_")) {
      return (h, slot) => handles.get(h).fields[slot];
    }
    if (name.startsWith("set_field_i32_")) {
      return (h, slot, val) => {
        handles.get(h).fields[slot] = val;
      };
    }
    return null;
  }

  // --- Closed browser seams (GAP-HOST-2): tela|web × dom|canvas2d|audio ---
  // Providers may be nested (`seams.tela.dom.scope`) or flat (`seams.dom.scope`).
  const ALLOWED_SEAMS = new Set([
    "dom.scope",
    "dom.text_set",
    "canvas2d.context",
    "canvas2d.fill_rect",
    "audio.context",
    "audio.play",
    "audio.on_ended",
  ]);

  function resolveSeamImport(modName, fieldName) {
    if (modName !== "tela" && modName !== "web" && modName !== "pagina") {
      return null;
    }
    if (!ALLOWED_SEAMS.has(fieldName)) {
      return null;
    }
    const [family, fnName] = fieldName.split(".");
    const provider = seams?.[modName]?.[family]?.[fnName] ?? seams?.[family]?.[fnName];
    if (typeof provider !== "function") {
      throw new Error(`host seam provider missing: ${modName}::${fieldName}`);
    }

    if (fieldName === "dom.scope") {
      return (selH) => handles.alloc({ kind: "seam", value: provider(texts.read(selH)) });
    }
    if (fieldName === "dom.text_set") {
      return (nodeH, txtH) => provider(handles.get(nodeH).value, texts.read(txtH));
    }
    if (fieldName === "canvas2d.context") {
      return (canvasH) => handles.alloc({ kind: "seam", value: provider(handles.get(canvasH).value) });
    }
    if (fieldName === "canvas2d.fill_rect") {
      return (ctxH, x, y, w, h) => provider(handles.get(ctxH).value, Number(x), Number(y), Number(w), Number(h));
    }
    if (fieldName === "audio.context") {
      return () => handles.alloc({ kind: "seam", value: provider() });
    }
    if (fieldName === "audio.play") {
      return (ctxH, ptr, count) => {
        const mem = getMemory();
        if (!mem) throw new Error("wasm module does not export linear memory");
        const slice = new Float64Array(mem.buffer, ptr >>> 0, Number(count) >>> 0);
        return provider(handles.get(ctxH).value, slice);
      };
    }
    if (fieldName === "audio.on_ended") {
      return (ctxH, callableId) => {
        const table = instanceRef?.exports?.faber_callables;
        const cb = table
          ? () => {
              const fn = table.get(Number(callableId) - 1);
              if (typeof fn === "function") fn();
            }
          : () => {};
        return provider(handles.get(ctxH).value, cb);
      };
    }
    throw new Error(`host seam provider missing: ${modName}::${fieldName}`);
  }

  function resolveExternalImport(fieldName) {
    // Explicit policy: bind only an own `options.external[name]` function
    // (sibling-alias surface for the JS host); otherwise refuse by identity.
    // Own-property check: inherited Object.prototype members (toString, …)
    // must not satisfy the alias-only policy.
    const alias =
      external && Object.prototype.hasOwnProperty.call(external, fieldName)
        ? external[fieldName]
        : undefined;
    if (typeof alias === "function") {
      return alias;
    }
    throw new Error(`host faber_external refused: ${fieldName}`);
  }

  function buildImportsForModule(mod) {
    const imports = {};
    for (const desc of WebAssembly.Module.imports(mod)) {
      if (desc.kind !== "function") {
        throw new Error(`host does not support non-function import: ${desc.module}::${desc.name}`);
      }
      let fn = null;
      if (desc.module === "faber_rt_v1") {
        fn = rtV1[desc.name] ?? null;
      } else if (desc.module === "faber_aggregate") {
        fn = resolveAggregateImport(desc.name);
      } else if (desc.module === "tela" || desc.module === "web" || desc.module === "pagina") {
        fn = resolveSeamImport(desc.module, desc.name);
      } else if (desc.module === "faber_external") {
        fn = resolveExternalImport(desc.name);
      }
      if (!fn) {
        throw new Error(`host does not implement: ${desc.module}::${desc.name}`);
      }
      if (!imports[desc.module]) imports[desc.module] = {};
      imports[desc.module][desc.name] = fn;
    }
    return imports;
  }

  function instantiate(input) {
    if (input instanceof WebAssembly.Instance) {
      throw new TypeError("instantiateFaber does not accept an existing WebAssembly.Instance");
    }
    const mod = input instanceof WebAssembly.Module ? input : new WebAssembly.Module(input);
    routeTable = typeof routes === "function" ? routes(answer) : routes;
    const importObject = buildImportsForModule(mod);
    const instance = new WebAssembly.Instance(mod, importObject);
    instanceRef = instance;
    return { module: mod, instance, exports: instance.exports, answer, texts, handles };
  }

  async function instantiateAsync(input) {
    if (input instanceof WebAssembly.Instance) {
      throw new TypeError("instantiateFaberAsync does not accept an existing WebAssembly.Instance");
    }
    let mod;
    if (input instanceof WebAssembly.Module) {
      mod = input;
    } else if (typeof Response !== "undefined" && input instanceof Response) {
      const bytes = await input.arrayBuffer();
      mod = await WebAssembly.compile(bytes);
    } else {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
      mod = await WebAssembly.compile(bytes);
    }
    routeTable = typeof routes === "function" ? routes(answer) : routes;
    const importObject = buildImportsForModule(mod);
    const instance = await WebAssembly.instantiate(mod, importObject);
    instanceRef = instance;
    return { module: mod, instance, exports: instance.exports, answer, texts, handles };
  }

  return { instantiate, instantiateAsync, answer, texts, handles };
}

export function instantiateFaber(input, options = {}) {
  return buildFaberHost(options).instantiate(input);
}

export function instantiateFaberAsync(input, options = {}) {
  return buildFaberHost(options).instantiateAsync(input);
}
