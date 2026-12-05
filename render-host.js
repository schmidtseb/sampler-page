/* Offline render host (phase 5 of the engine port, docs/WASM-PORT.md "Offline render").
 *
 * Runs the engine's own AudioWorklet processors (worklets.js, engine-worklet.js: the Rust engine
 * inside) in a dedicated Worker, as fast as it can, with the few native nodes the app still puts
 * between them: GainNode (its AudioParam on the same blink timeline as engine/src/graph.rs, through
 * the `hp_*` exports), ChannelSplitter / Merger, AnalyserNode (a pass-through that keeps its last
 * frames for the main thread) and the destination. Any other native node is a stub that outputs
 * silence and reports itself as soon as sound reaches it (or a source of it starts): the render is
 * then not trusted, and the app bounces in real time instead.
 *
 * The main thread (src/audio/offline.ts, `EmuCtx`) builds the graph as on an AudioContext and
 * sends what it did as ops; each `render` message applies its ops at the current frame, renders
 * `quanta` render quanta and answers with what the processors posted meanwhile. Rendering follows
 * Chrome: one pass per 128-frame quantum, every node once, pulled from the destination first (a
 * node pulled again inside its own pull, a cycle, gives its last quantum's output), inputs summed
 * and up- / down-mixed as channelCount / channelCountMode / channelInterpretation say.
 *
 * Plain JS like the worklets (loaded with importScripts in the Worker; the tests evaluate it in
 * Node with `RenderHost` from it).
 */
'use strict';
(function (G) {
  const BLOCK = 128;
  const F32_MAX = 3.4028234663852886e38;

  // ------------------------------------------------------------ AudioWorkletGlobalScope shims
  const registry = new Map();
  let pendingPort = null;
  G.AudioWorkletProcessor = class AudioWorkletProcessor {
    constructor() {
      this.port = pendingPort;
    }
  };
  G.registerProcessor = (name, cls) => registry.set(name, cls);
  G.sampleRate = 48000;
  G.currentFrame = 0;
  G.currentTime = 0;

  /** The processor's end of its node's MessagePort. */
  class ProcPort {
    constructor(host, id) {
      this.host = host;
      this.id = id;
      this.onmessage = null;
      this.ls = [];
    }
    postMessage(m, transfer) {
      this.host.out.push([this.id, m]);
      if (transfer) for (const t of transfer) if (t instanceof ArrayBuffer && !this.host.xfer.includes(t)) this.host.xfer.push(t);
    }
    addEventListener(type, fn) { if (type === 'message') this.ls.push(fn); }
    removeEventListener(type, fn) { this.ls = this.ls.filter((f) => f !== fn); }
    start() {}
    close() {}
    deliver(m) {
      const ev = { data: m };
      if (this.onmessage) this.onmessage(ev);
      for (const f of this.ls) f(ev);
    }
  }

  const MODES = ['max', 'clamped-max', 'explicit'];

  function bus(ch) {
    const d = [];
    for (let c = 0; c < Math.max(ch, 1); c++) d.push(new Float32Array(BLOCK));
    return { ch, d };
  }

  /** Make `b` hold `ch` channels (new arrays only when it grows). */
  function shape(b, ch) {
    while (b.d.length < ch) b.d.push(new Float32Array(BLOCK));
    b.ch = ch;
    return b;
  }

  /** Add `s` into `t` (blink AudioBus::SumFrom: speakers up- / down-mix for mono <-> stereo, else discrete). */
  function sumInto(t, s, speakers) {
    const a = s.ch;
    const b = t.ch;
    if (a === b) {
      for (let c = 0; c < a; c++) { const x = s.d[c]; const y = t.d[c]; for (let i = 0; i < BLOCK; i++) y[i] += x[i]; }
    } else if (speakers && a === 1 && b === 2) {
      const x = s.d[0];
      for (let i = 0; i < BLOCK; i++) { t.d[0][i] += x[i]; t.d[1][i] += x[i]; }
    } else if (speakers && a === 2 && b === 1) {
      const l = s.d[0];
      const r = s.d[1];
      const y = t.d[0];
      for (let i = 0; i < BLOCK; i++) y[i] += 0.5 * (l[i] + r[i]);
    } else {
      // discrete: channel for channel, the rest dropped or left silent
      for (let c = 0; c < Math.min(a, b); c++) { const x = s.d[c]; const y = t.d[c]; for (let i = 0; i < BLOCK; i++) y[i] += x[i]; }
    }
  }

  class Host {
    /** `w`: the engine module's exports (for the `hp_*` params); `sr`: the sample rate. */
    constructor(w, sr) {
      this.w = w;
      this.sr = sr;
      this.frame = 0;
      this.nodes = new Map();
      this.dest = null;
      this.out = [];
      this.xfer = [];
      this.errors = [];
      /** native node types that were given sound (or started) but are not emulated */
      this.unsupported = new Set();
      this.taps = new Map();
      G.sampleRate = sr;
    }

    // ------------------------------------------------------------------ ops

    apply(op) {
      if (op[0] === 'n' || op[0] === 'c' || op[0] === 'd') this.dirty = true;
      switch (op[0]) {
        case 'n': return this.add(op[1], op[2], op[3] || {});
        case 'a': { const n = this.nodes.get(op[1]); if (n) { n.count = op[2]; n.mode = op[3]; n.speakers = op[4] !== 'discrete'; } return; }
        case 'c': return this.connect(op[1], op[2], op[3], op[4], op[5]);
        case 'd': return this.disconnect(op[1], op[2], op[3], op[4], op[5], op[6]);
        case 'p': return this.param(op[1], op[2], op[3], op[4], op[5], op[6]);
        case 'm': { const n = this.nodes.get(op[1]); if (n && n.port && !n.dead) { try { n.port.deliver(op[2]); } catch (e) { this.fail(n, e); } } return; }
        case 'f': { const n = this.nodes.get(op[1]); if (n && n.an) n.an = new Float32Array(op[2]); return; }
        case 's': { const n = this.nodes.get(op[1]); if (n) n.started = true; return; }
        // debug: keep output 0 of node `id` from now on (`taps`)
        case 'T': this.taps.set(op[1], [[], []]); return;
        default: throw new Error(`render host: op ${op[0]}`);
      }
    }

    add(id, type, o) {
      const n = {
        id, type, ins: [], outs: [], params: [], count: 2, mode: 'max', speakers: true,
        done: false, busy: false, proc: null, port: null, dead: false, an: null, sources: 0,
      };
      let nIn = 1;
      let nOut = 1;
      switch (type) {
        case 'gain': n.params.push(this.newParam(1, -F32_MAX, F32_MAX)); break;
        case 'dest': nOut = 0; n.mode = 'explicit'; this.dest = n; break;
        case 'splitter': nOut = o.n; n.count = o.n; n.mode = 'explicit'; n.speakers = false; break;
        case 'merger': nIn = o.n; n.count = 1; n.mode = 'explicit'; break;
        case 'analyser': n.an = new Float32Array(o.fft || 2048); break;
        case 'worklet': {
          nIn = o.numberOfInputs ?? 1;
          nOut = o.numberOfOutputs ?? 1;
          n.occ = o.outputChannelCount || null;
          n.name = o.name;
          if (o.channelCount !== undefined) n.count = o.channelCount;
          if (o.channelCountMode) n.mode = o.channelCountMode;
          if (o.channelInterpretation) n.speakers = o.channelInterpretation !== 'discrete';
          const cls = registry.get(o.name);
          if (!cls) throw new Error(`render host: no processor '${o.name}'`);
          n.port = new ProcPort(this, id);
          pendingPort = n.port;
          G.currentFrame = this.frame;
          G.currentTime = this.frame / this.sr;
          try {
            n.proc = new cls({ numberOfInputs: nIn, numberOfOutputs: nOut, outputChannelCount: o.outputChannelCount, processorOptions: o.processorOptions, parameterData: {} });
          } catch (e) {
            this.fail(n, e);
          } finally {
            pendingPort = null;
          }
          n.inArr = [];
          for (let k = 0; k < nIn; k++) n.inArr.push([]);
          n.outArr = [];
          break;
        }
        default:
          // not emulated: silent; `o.source` for a source node (it reports when started)
          nIn = o.numberOfInputs ?? (o.source ? 0 : 1);
          nOut = o.numberOfOutputs ?? 1;
          n.stub = true;
          break;
      }
      for (let k = 0; k < nIn; k++) n.ins.push([]);
      for (let k = 0; k < nOut; k++) n.outs.push(bus(1));
      this.nodes.set(id, n);
    }

    newParam(def, min, max) {
      return { p: this.w.hp_new(def, min, max), def, min, max, conns: [], vals: new Float32Array(BLOCK), inp: new Float32Array(BLOCK) };
    }

    connect(src, out, dst, inp, param) {
      const d = this.nodes.get(dst);
      if (!d || !this.nodes.has(src)) return;
      const list = param >= 0 ? d.params[param]?.conns : d.ins[inp];
      if (!list) return;
      if (!list.some((e) => e.src === src && e.out === out)) list.push({ src, out });
    }

    /** what: 0 from src (output `out`, or all), 1 to node dst (output / input -1: any), 2 to dst's param. */
    disconnect(src, out, dst, inp, param, what) {
      const keep = (e) => !(e.src === src && (out < 0 || e.out === out));
      for (const n of this.nodes.values()) {
        if (what === 0 || (what === 1 && n.id === dst)) {
          n.ins.forEach((list, k) => { if (what === 0 || inp < 0 || k === inp) n.ins[k] = list.filter(keep); });
        }
        if (what === 0 || (what === 2 && n.id === dst)) {
          n.params.forEach((p, k) => { if (what === 0 || k === param) p.conns = p.conns.filter(keep); });
        }
      }
    }

    param(id, k, op, v, t, tc) {
      const n = this.nodes.get(id);
      const p = n && n.params[k];
      if (p) this.w.hp_op(p.p, op, v, t, tc, this.frame, this.sr);
    }

    fail(n, e) {
      n.dead = true;
      this.errors.push(`${n.type}${n.proc ? '' : ' (constructor)'}: ${e && e.message ? e.message : e}`);
      this.out.push([n.id, { __processorerror: String(e && e.message ? e.message : e) }]);
    }

    // ------------------------------------------------------------------ rendering

    /** Render `quanta` render quanta from the current frame. */
    render(quanta) {
      if (this.dirty) this.reach();
      for (let q = 0; q < quanta; q++) {
        G.currentFrame = this.frame;
        G.currentTime = this.frame / this.sr;
        for (const n of this.nodes.values()) n.done = false;
        if (this.dest) this.pull(this.dest);
        for (const n of this.nodes.values()) if (!n.done) this.pull(n);
        for (const [id, t] of this.taps) {
          const o = this.nodes.get(id)?.outs[0];
          for (let c = 0; c < 2; c++) t[c].push(o && c < o.ch ? o.d[c].slice() : o ? o.d[0].slice() : new Float32Array(BLOCK));
        }
        this.frame += BLOCK;
      }
    }

    /**
     * Mark the nodes whose output can be heard: upstream of the destination or of a processor
     * (through inputs and params). Only those count when a stub gets sound or starts.
     */
    reach() {
      this.dirty = false;
      for (const n of this.nodes.values()) n.live = false;
      const st = [];
      for (const n of this.nodes.values()) if (n === this.dest || n.type === 'worklet') st.push(n);
      while (st.length) {
        const n = st.pop();
        const ups = [];
        for (const l of n.ins) for (const e of l) ups.push(e.src);
        for (const p of n.params) for (const e of p.conns) ups.push(e.src);
        for (const id of ups) {
          const s = this.nodes.get(id);
          if (s && !s.live) { s.live = true; s.via = n.id; st.push(s); }
        }
      }
    }

    /** Where `n` is heard: the nodes down to the destination or a processor (for the report). */
    path(n) {
      let p = '';
      for (let x = n, i = 0; x && x.via !== undefined && i < 30; i++) {
        x = this.nodes.get(x.via);
        if (x) p += ` > ${x.type === 'worklet' ? x.name : x.type}#${x.id}`;
      }
      return p;
    }

    /** Render node `n` for this quantum (once), its inputs first. */
    pull(n) {
      if (n.done || n.busy) return n.outs;
      n.busy = true;
      try {
        this.process(n);
      } finally {
        n.busy = false;
        n.done = true;
      }
      return n.outs;
    }

    /** Input `k` of `n`, summed and mixed (`b`: the bus to fill); null when nothing is connected. */
    input(n, k, b) {
      const conns = n.ins[k];
      if (!conns.length) return null;
      const srcs = [];
      let max = 1;
      for (const e of conns) {
        const s = this.nodes.get(e.src);
        if (!s) continue;
        const o = this.pull(s)[e.out];
        if (!o) continue;
        srcs.push(o);
        if (o.ch > max) max = o.ch;
      }
      const ch = n.mode === 'explicit' ? n.count : n.mode === 'clamped-max' ? Math.min(max, n.count) : max;
      shape(b, ch);
      for (let c = 0; c < ch; c++) b.d[c].fill(0);
      for (const s of srcs) sumInto(b, s, n.speakers);
      return b;
    }

    /** The mono sum of what is connected to param `p` (blink: an explicit mono input), or null. */
    paramInput(p) {
      if (!p.conns.length) return null;
      const x = p.inp;
      x.fill(0);
      const m = { ch: 1, d: [x] };
      for (const e of p.conns) {
        const s = this.nodes.get(e.src);
        const o = s && this.pull(s)[e.out];
        if (o) sumInto(m, o, true);
      }
      return x;
    }

    process(n) {
      n.inBus ??= [];
      for (let k = 0; k < n.ins.length; k++) n.inBus[k] ??= bus(1);
      switch (n.type) {
        case 'gain': return this.gain(n);
        case 'dest': this.input(n, 0, n.inBus[0]); return;
        case 'analyser': return this.analyser(n);
        case 'splitter': {
          const x = this.input(n, 0, n.inBus[0]);
          for (let c = 0; c < n.outs.length; c++) {
            const o = shape(n.outs[c], 1);
            if (x && c < x.ch) o.d[0].set(x.d[c]);
            else o.d[0].fill(0);
          }
          return;
        }
        case 'merger': {
          const o = shape(n.outs[0], n.ins.length);
          for (let k = 0; k < n.ins.length; k++) {
            const x = this.input(n, k, n.inBus[k]);
            if (x) o.d[k].set(x.d[0]);
            else o.d[k].fill(0);
          }
          return;
        }
        case 'worklet': return this.worklet(n);
        default: return this.stub(n);
      }
    }

    gain(n) {
      const x = this.input(n, 0, n.inBus[0]) || shape(n.inBus[0], 1);
      if (!n.ins[0].length) x.d[0].fill(0);
      const o = shape(n.outs[0], x.ch);
      const p = n.params[0];
      const w = this.w;
      const pin = this.paramInput(p);
      const sa = !!pin || w.hp_sa(p.p, this.frame, this.sr) !== 0;
      const v = p.vals;
      if (sa) {
        // the pointer first: a call may grow the memory and detach an older buffer
        const at = w.hp_values(p.p, this.frame, this.sr);
        v.set(new Float32Array(w.memory.buffer, at, BLOCK));
        if (pin) {
          for (let i = 0; i < BLOCK; i++) {
            const y = v[i] + pin[i];
            v[i] = Math.fround(Math.min(p.max, Math.max(p.min, Number.isNaN(y) ? p.def : y)));
          }
        }
        for (let c = 0; c < x.ch; c++) { const a = x.d[c]; const b = o.d[c]; for (let i = 0; i < BLOCK; i++) b[i] = a[i] * v[i]; }
      } else {
        const g = w.hp_value(p.p, this.frame, this.sr);
        for (let c = 0; c < x.ch; c++) {
          const a = x.d[c];
          const b = o.d[c];
          if (g === 0) b.fill(0);
          else for (let i = 0; i < BLOCK; i++) b[i] = a[i] * g;
        }
      }
    }

    analyser(n) {
      const x = this.input(n, 0, n.inBus[0]);
      const o = shape(n.outs[0], x ? x.ch : 1);
      if (!x) { o.d[0].fill(0); }
      else for (let c = 0; c < x.ch; c++) o.d[c].set(x.d[c]);
      // its time-domain window: the input down-mixed to mono (RealtimeAnalyser::WriteInput)
      const a = n.an;
      a.copyWithin(0, BLOCK);
      const t = a.length - BLOCK;
      if (!x) a.fill(0, t);
      else if (x.ch === 1) a.set(x.d[0], t);
      else for (let i = 0; i < BLOCK; i++) a[t + i] = 0.5 * (x.d[0][i] + x.d[1][i]);
    }

    stub(n) {
      if (n.started && n.live && !n.heard) {
        n.heard = true;
        this.unsupported.add(`${n.type} started #${n.id}`);
      }
      for (let k = 0; k < n.ins.length; k++) {
        const x = this.input(n, k, n.inBus[k]);
        if (x && !n.heard && n.live) {
          for (let c = 0; c < x.ch; c++) if (x.d[c].some((s) => s !== 0)) { n.heard = true; this.unsupported.add(`${n.type} #${n.id}` + this.path(n)); break; }
        }
      }
      for (const o of n.outs) { shape(o, 1); o.d[0].fill(0); }
    }

    worklet(n) {
      const inputs = n.inArr;
      for (let k = 0; k < n.ins.length; k++) {
        const x = this.input(n, k, n.inBus[k]);
        const arr = inputs[k];
        arr.length = 0;
        if (x) for (let c = 0; c < x.ch; c++) arr.push(x.d[c]);
      }
      // output channels: as given, else (one input, one output) the input's, else mono
      for (let k = 0; k < n.outs.length; k++) {
        const ch = n.occ ? n.occ[k] : n.ins.length === 1 && n.outs.length === 1 ? Math.max(1, inputs[0].length) : 1;
        const o = shape(n.outs[k], ch);
        for (let c = 0; c < ch; c++) o.d[c].fill(0);
        n.outArr[k] = o.d.slice(0, ch);
      }
      if (n.dead || !n.proc) return;
      try {
        if (n.proc.process(inputs, n.outArr, {}) === false) n.dead = true;
      } catch (e) {
        this.fail(n, e);
        for (const o of n.outs) for (const d of o.d) d.fill(0);
      }
    }

    /** What the processors posted (and the analysers' windows) since the last call. */
    take() {
      const an = [];
      for (const n of this.nodes.values()) if (n.an) an.push([n.id, n.an.slice()]);
      const r = { frame: this.frame, msgs: this.out, an, errors: this.errors, unsupported: [...this.unsupported] };
      const xfer = this.xfer;
      for (const [, a] of an) xfer.push(a.buffer);
      this.out = [];
      this.xfer = [];
      this.errors = [];
      return { r, xfer };
    }
  }

  G.RenderHost = Host;

  // ------------------------------------------------------------------ the Worker
  // { init: { scripts, wasm (Module or bytes), sr } } -> { ready }
  // { ops, quanta } -> { frame, msgs, an, errors, unsupported }
  if (typeof importScripts === 'function' && typeof G.document === 'undefined' && !G.__renderHostNoWorker) {
    let host = null;
    G.onmessage = (e) => {
      const m = e.data;
      try {
        if (m.init) {
          importScripts(...m.init.scripts);
          const mod = m.init.wasm instanceof WebAssembly.Module ? m.init.wasm : new WebAssembly.Module(m.init.wasm);
          host = new Host(new WebAssembly.Instance(mod, {}).exports, m.init.sr);
          G.postMessage({ ready: true });
          return;
        }
        if (m.taps) {
          const out = [];
          for (const [id, t] of host.taps) out.push([id, t.map((qs) => { const a = new Float32Array(qs.length * BLOCK); qs.forEach((q, i) => a.set(q, i * BLOCK)); return a; })]);
          G.postMessage({ taps: out });
          return;
        }
        const t0 = performance.now();
        for (const op of m.ops) host.apply(op);
        host.render(m.quanta);
        const { r, xfer } = host.take();
        r.ms = performance.now() - t0;
        G.postMessage(r, xfer);
      } catch (err) {
        G.postMessage({ fatal: String(err && err.stack ? err.stack : err) });
      }
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
