/* AudioWorklet processors. Kept as a plain file (not a blob URL) for iOS Safari. */

// ---------------------------------------------------------------------------
// Recorder: meters input, optionally waits for a threshold (with a pre-roll), streams PCM chunks.
// The state machine is Rust (engine/src/recorder.rs): this host feeds one render quantum,
// drains the events (triggered, chunk, meter, flushed, done) in order and posts them.
class RustRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.wasm = new WebAssembly.Instance(options.processorOptions.module, {}).exports;
    this.rec = this.wasm.recorder_new(sampleRate);
    this.audio = null;
    this.meterCount = 0;
    this.meter = true;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.cmd === 'arm') {
        this.meter = m.meter !== false;
        this.wasm.recorder_arm(this.rec, m.threshold || 0, m.maxFrames ?? NaN, m.fill ? 1 : 0, m.pre || 0, m.at || 0);
      } else if (m.cmd === 'flush') {
        this.wasm.recorder_flush(this.rec);
        this.drain();
        this.port.postMessage({ type: 'flushed' });
      } else if (m.cmd === 'stop') {
        this.wasm.recorder_stop(this.rec);
        this.drain();
        this.port.postMessage({ type: 'done' });
      }
    };
  }
  drain() {
    const w = this.wasm;
    for (let k; (k = w.recorder_next(this.rec)); ) {
      if (k === 1) this.port.postMessage({ type: 'triggered' });
      else if (k === 2) this.port.postMessage({ type: 'done' });
      else {
        // the pointers first: a call may grow the memory, and `buffer` is read before it
        const n = w.recorder_chunk_len();
        const pl = w.recorder_chunk_ptr(0);
        const pr = w.recorder_chunk_ptr(1);
        const l = new Float32Array(w.memory.buffer, pl, n).slice();
        const r = new Float32Array(w.memory.buffer, pr, n).slice();
        this.port.postMessage({ type: 'chunk', l, r }, [l.buffer, r.buffer]);
      }
    }
  }
  process(inputs) {
    const w = this.wasm;
    const inp = inputs[0];
    const none = !inp || inp.length === 0;
    if (none && !w.recorder_fills(this.rec)) return true;
    // the chunks allocate, and the memory may have grown (detaching the views) since last time
    if (!this.audio || this.audio[0].buffer !== w.memory.buffer) {
      const ptrs = [0, 1].map(ch => w.recorder_ptr(this.rec, ch));
      this.audio = ptrs.map(p => new Float32Array(w.memory.buffer, p, 128));
    }
    for (let ch = 0; ch < 2; ch++) {
      const src = none ? null : inp[ch] || inp[0];
      if (src) this.audio[ch].set(src);
      else this.audio[ch].fill(0);
    }
    w.recorder_process(this.rec, currentTime);
    this.drain();
    if (this.meter && ++this.meterCount >= 12) {
      const peak = w.recorder_peak(this.rec);
      this.port.postMessage({ type: 'meter', peak, frames: w.recorder_recorded() });
      this.meterCount = 0;
    }
    return true;
  }
}
registerProcessor('engine-recorder', RustRecorderProcessor);

// ---------------------------------------------------------------------------
// Punch: the time-based punch-in FX on the master bus (beat repeat, reverse, tape stop, gate,
// stutter patterns, scatter, pitch shift, freeze, half speed, spinback, bitcrush). One mode at a
// time; the main thread sends { cmd: 'fx', mode, len, ...params } to start one, { cmd: 'set',
// ...params } to change its parameters while it is held, and mode 'none' to stop it. See
// src/audio/fx/time.ts for the FX that drive it. A message with `at` (audio time, from recorded
// automation) waits and applies at that exact frame; without it, at once (FX played by hand).
// { cmd: 'cancel' } drops the timed punch messages still waiting.
class TimedPunchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // timed messages ({ ..., at: audio time }) wait here, oldest first, until their frame comes
    this.q = [];
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.cmd === 'cancel') {
        // a punch played by hand: drop the timed punch messages still waiting (keep master crush)
        this.q = this.q.filter((x) => x.cmd === 'crush');
        return;
      }
      if (typeof m.at === 'number' && m.at > currentTime) {
        let i = this.q.length;
        while (i > 0 && this.q[i - 1].at > m.at) i--;
        this.q.splice(i, 0, m);
        return;
      }
      this.apply(m);
    };
  }
  /** Frame inside the block starting at `now` where a message timed `at` applies (0 = at once). */
  frameOf(at, now) {
    return Math.max(0, Math.round((at - now) * sampleRate));
  }
}

const punchModes = ['none', 'repeat', 'retrig', 'reverse', 'tape', 'spin', 'half',
  'pitch', 'freeze', 'gate', 'stutter', 'scatter', 'bitsweep', 'crush'];

class RustPunchProcessor extends TimedPunchProcessor {
  constructor(options) {
    super();
    const { module, seed } = options.processorOptions;
    this.wasm = new WebAssembly.Instance(module, {}).exports;
    this.punch = this.wasm.punch_new(sampleRate, seed);
    this.audio = [0, 1].map(ch => new Float32Array(this.wasm.memory.buffer, this.wasm.punch_ptr(this.punch, ch), 128));
    this.mode = 'none';
    this.params = {};
  }

  apply(m) {
    if (m.cmd === 'crush') {
      this.wasm.punch_crush(this.punch, m.bits, m.hold);
      return;
    }
    const start = m.cmd === 'fx';
    if (start) {
      this.mode = m.mode;
      this.params = { ...m };
    } else if (m.cmd === 'set') Object.assign(this.params, m);
    else return;
    const p = this.params;
    const amount = {
      repeat: p.decay ?? 1, retrig: p.rise || 1.06, tape: p.time || 0.7,
      spin: p.time || 0.8, pitch: p.ratio || 1, gate: p.duty ?? 0.5, scatter: p.chaos ?? 0.5,
    }[this.mode] ?? 0;
    const sweep = this.mode === 'bitsweep';
    this.wasm.punch_fx(this.punch, start, Math.max(0, punchModes.indexOf(this.mode)),
      m.len || (start ? 4096 : 0), m.grain || (start ? 0.08 : 0), amount,
      p.mix ?? 1, p.pattern ?? 0, this.mode === 'stutter' ? p.smooth ?? 0.01 : 0.01,
      p.bits ?? (sweep ? 3 : 4), p.hold ?? (sweep ? 8 : 6));
  }

  process(inputs, outputs) {
    for (let ch = 0; ch < 2; ch++) {
      const input = inputs[0][ch] || inputs[0][0];
      if (input) this.audio[ch].set(input);
      else this.audio[ch].fill(0);
    }
    const n = outputs[0][0].length;
    let start = 0;
    while (this.q.length) {
      const next = this.frameOf(this.q[0].at, currentTime);
      if (next >= n) break;
      this.wasm.punch_process(this.punch, start, next);
      this.apply(this.q.shift());
      start = next;
    }
    this.wasm.punch_process(this.punch, start, n);
    for (let ch = 0; ch < outputs[0].length; ch++) outputs[0][ch].set(this.audio[ch]);
    return true;
  }
}
registerProcessor('engine-punch', RustPunchProcessor);


// ---------------------------------------------------------------------------
// Scratch: a record under a hand. The main thread sends where the hand holds the record
// (`target`, in frames) as the knob or a finger moves, a few dozen times a second. The hand is
// not where the last event put it but on its way there: each move is spread over the time the
// events come apart, so a steady hand reads the record at a steady speed (and pitch), backwards
// included, instead of jumping and stopping on every event. Let go and the platter coasts to a
// stop, or the motor pulls it back up to speed. The crossfader cuts the output.
// The platter is Rust (engine/src/scratch.rs): this host takes the messages ({ buf, pos },
// { target }, { hand }, { motor }, { fader }), feeds one render quantum and posts { pos, vel }
// every third.
class RustScratchProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.wasm = new WebAssembly.Instance(options.processorOptions.module, {}).exports;
    this.s = this.wasm.scratch_new(sampleRate);
    this.tick = 0;
    this.loaded = false;
    this.port.onmessage = (e) => {
      const w = this.wasm;
      const m = e.data;
      if (m.buf) {
        // the pointer first: the call may grow the memory, and `buffer` is read after it
        const p = w.scratch_buf(this.s, m.buf.length);
        new Float32Array(w.memory.buffer, p, m.buf.length).set(m.buf);
        w.scratch_load(this.s, m.pos || 0);
        this.loaded = true;
      }
      if (m.target !== undefined) w.scratch_move(this.s, m.target, currentFrame);
      if (m.hand !== undefined) w.scratch_hand(this.s, m.hand ? 1 : 0);
      if (m.motor !== undefined) w.scratch_motor(this.s, m.motor ? 1 : 0);
      if (m.fader !== undefined) w.scratch_fader(this.s, m.fader);
    };
  }
  process(_in, outputs) {
    if (!this.loaded) return true;
    const w = this.wasm;
    const out = outputs[0];
    w.scratch_process(this.s);
    for (let ch = 0; ch < out.length; ch++) {
      const p = w.scratch_out_ptr(this.s, ch);
      out[ch].set(new Float32Array(w.memory.buffer, p, out[ch].length));
    }
    if (++this.tick % 3 === 0) this.port.postMessage({ pos: w.scratch_pos(this.s), vel: w.scratch_vel(this.s) });
    return true;
  }
}
registerProcessor('engine-scratch', RustScratchProcessor);

/* A punch FX module's node graph in Rust (engine/src/graph.rs), built and automated by
 * src/audio/wasmGraph.ts: `{ ops }` messages, each op [code, ...args] (codes in OPS there).
 * Input 0 is the master (the module's input), input 1 the live input; output 0 the module's
 * output. `{ ping }` is answered with `{ pong }` once every op before it has been applied. */
class GraphProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.w = new WebAssembly.Instance(options.processorOptions.module, {}).exports;
    this.g = this.w.graph_new(sampleRate);
    this.port.onmessage = (ev) => {
      const m = ev.data;
      if (m.ops) for (const op of m.ops) this.op(op);
      if (m.ping !== undefined) this.port.postMessage({ pong: m.ping });
    };
  }

  /** Copy `a` (numbers) into the module's memory: [ptr, n] (free with `free_f32`). */
  copy(a) {
    const n = a.length;
    const p = this.w.alloc_f32(Math.max(1, n));
    new Float32Array(this.w.memory.buffer, p, n).set(a);
    return [p, n];
  }

  op(o) {
    const w = this.w;
    const g = this.g;
    switch (o[0]) {
      case 0: w.graph_node(g, o[1], o[2], o[3]); break;
      case 1: w.graph_release(g, o[1]); break;
      case 2: w.graph_attr(g, o[1], o[2], o[3], o[4]); break;
      case 3: w.graph_connect(g, o[1], o[2], o[3], o[4], o[5]); break;
      case 4: w.graph_disconnect(g, o[1], o[2], o[3], o[4], o[5], o[6]); break;
      case 5: w.graph_param(g, o[1], o[2], o[3], o[4], o[5], o[6]); break;
      case 6: w.graph_biquad_type(g, o[1], o[2]); break;
      case 7: w.graph_osc_wave(g, o[1], o[2]); break;
      case 8: {
        const [re, n] = this.copy(o[2]);
        const [im] = this.copy(o[3]);
        w.graph_wave(g, o[1], re, im, Math.min(n, o[3].length), o[4]);
        w.free_f32(re, Math.max(1, n));
        w.free_f32(im, Math.max(1, o[3].length));
        break;
      }
      case 9: w.graph_start(g, o[1], o[2]); break;
      case 10: w.graph_stop(g, o[1], o[2]); break;
      case 11: {
        if (!o[2] || !o[2].length) { w.graph_curve(g, o[1], 0, 0); break; }
        const [p, n] = this.copy(o[2]);
        w.graph_curve(g, o[1], p, n);
        w.free_f32(p, n);
        break;
      }
      case 12: {
        const [l, n] = this.copy(o[2]);
        let r = 0;
        if (o[3]) r = this.copy(o[3])[0];
        w.graph_buffer(g, o[1], l, r, n);
        w.free_f32(l, Math.max(1, n));
        if (r) w.free_f32(r, Math.max(1, n));
        break;
      }
      case 13: w.graph_source(g, o[1], o[2], o[3]); break;
      case 14:
        w.graph_vocoder(g, o[1], o[2].length, o[3], o[4], o[5], o[6]);
        o[2].forEach((f, i) => w.graph_vocoder_band(g, o[1], i, f));
        break;
      case 15: w.graph_vocoder_set(g, o[1], o[2], o[3]); break;
      case 16: w.graph_ext(g, o[1], o[2]); break;
      case 17: w.graph_out(g, o[1]); break;
      case 18: w.graph_clear(g); break;
    }
  }

  process(inputs, outputs) {
    const w = this.w;
    const g = this.g;
    const chans = [0, 0];
    for (let k = 0; k < 2; k++) {
      const inp = inputs[k] || [];
      chans[k] = Math.min(2, inp.length);
      for (let c = 0; c < chans[k]; c++) {
        // the pointer first: a call may grow the memory and detach an older `buffer`
        const p = w.graph_in_ptr(g, k, c);
        new Float32Array(w.memory.buffer, p, 128).set(inp[c]);
      }
    }
    w.graph_process(g, currentFrame, chans[0], chans[1]);
    const out = outputs[0];
    for (let c = 0; c < out.length; c++) {
      const p = w.graph_out_ptr(g, c);
      out[c].set(new Float32Array(w.memory.buffer, p, 128));
    }
    return true;
  }
}
registerProcessor('engine-graph', GraphProcessor);
