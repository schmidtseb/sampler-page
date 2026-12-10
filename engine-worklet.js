/* The Rust audio engine (engine/, built to public/engine.wasm) inside an AudioWorklet.
 * Kept as a plain file (not a blob URL) for iOS Safari, like worklets.js.
 * The main thread fetches the wasm bytes and passes them in processorOptions; the module is
 * compiled here, synchronously, so no Module object has to cross threads.
 * Messages (in order, on the port): see src/audio/wasmEngine.ts. Outputs (stereo lanes, see
 * engine/src/voice.rs LANE_*): bank b's bus at 2b, its pump-key bus at 2b + 1, then the direct
 * bus (game taps), the delay send, the reverb send, then the audio tracks' key-bus lane and the
 * looper's lane (past the master). */

class EngineProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const bytes = options.processorOptions.wasm;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.e = this.w.engine_new(sampleRate);
    // the sequencer (engine/src/seq.rs, phase 4): scheduled ahead each quantum, its records posted
    this.s = this.w.seq_new();
    this.port.onmessage = (ev) => this.onMsg(ev.data);
  }

  f32(ptr, n) {
    // the memory may have grown (and its buffer been replaced) since the last call
    return new Float32Array(this.w.memory.buffer, ptr, n);
  }

  onMsg(m) {
    const w = this.w;
    const e = this.e;
    switch (m.cmd) {
      case 'sample': {
        const n = m.l.length;
        const l = w.alloc_f32(n);
        this.f32(l, n).set(m.l);
        let r = 0;
        if (m.r) {
          r = w.alloc_f32(n);
          this.f32(r, n).set(m.r);
        }
        w.sample_add(e, m.id, l, r, n, m.sr);
        break;
      }
      case 'unsample':
        w.sample_remove(e, m.id);
        break;
      case 'start': {
        const v = m.v;
        const ok = w.voice_start(e, v.id, v.sample, v.lane, v.bank, v.t, v.offset, v.dur, v.realDur, v.rate,
          v.glideFrom, v.glide, v.reverse ? 1 : 0, v.loopStart, v.loopEnd, v.level, v.attack, v.hold, v.tc,
          v.sustain, v.pan, v.dly, v.verb);
        if (!ok) {
          this.port.postMessage({ ended: [v.id, v.t] });
          break;
        }
        if (v.penv) w.voice_penv(e, v.id, v.penv.cents, v.penv.a, v.penv.d);
        const l = v.lfo2;
        if (l) w.voice_lfo2(e, v.id, l.target, l.shape, l.hz, l.phase, l.scale, l.fade);
        const f = v.filter;
        if (f) {
          w.voice_filter(e, v.id, f.kind, f.freq || 0, f.fb || 0, f.out || 0);
          for (const b of f.stages || []) w.voice_filter_stage(e, v.id, b.type, b.freq, b.Q, b.gain, b.amp);
          if (f.env) w.voice_filter_env(e, v.id, v.t, f.env.peak, f.env.a, f.env.h, f.env.tc, f.env.s, f.env.r);
          if (f.lfo) w.voice_filter_lfo(e, v.id, v.t, f.lfo.shape, f.lfo.hz, f.lfo.depth);
        }
        break;
      }
      case 'retune':
        w.voice_retune(e, m.id, m.t, m.rate, m.glide, m.endT, m.stopAt);
        break;
      case 'bend':
        w.set_bend(e, m.cents, m.t);
        break;
      case 'bankLevel':
        w.set_bank_level(e, m.b, m.g, m.t);
        break;
      case 'release':
        w.voice_release(e, m.id, m.t, m.r);
        break;
      case 'stop':
        w.voice_stop(e, m.id, m.t, m.fade);
        break;
      case 'strip':
        w.strip_new(e, m.id, m.lane, m.level, m.pan ? 1 : 0, m.send ? 1 : 0);
        break;
      case 'stripSet':
        w.strip_target(e, m.id, m.which, m.v, m.t, m.tc);
        break;
      case 'player': {
        // loop / track player voice: its gain script (op, value, time, tc) and its stop time
        const ok = w.player_start(e, m.id, m.sample, m.strip, m.t, m.offset, m.dur);
        if (!ok) {
          this.port.postMessage({ ended: [m.id, m.t] });
          break;
        }
        for (const g of m.gain) w.voice_gain(e, m.id, g[0], g[1], g[2], g[3] || 0);
        break;
      }
      case 'gain':
        for (const g of m.gain) w.voice_gain(e, m.id, g[0], g[1], g[2], g[3] || 0);
        break;
      case 'stopAt':
        w.voice_stop_at(e, m.id, m.t);
        break;
      case 'clear':
        w.engine_clear(e);
        break;
      case 'seq':
        w.seq_op(this.s, m.id, m.op, m.a, m.b, m.c, m.d);
        break;
      case 'seqData': {
        const n = m.d.length;
        const p = w.alloc_f64(n);
        new Float64Array(w.memory.buffer, p, n).set(m.d);
        w.seq_data(this.s, p, n);
        w.free_f64(p, n);
        break;
      }
    }
  }

  process(_inputs, outputs) {
    const w = this.w;
    const e = this.e;
    const n = outputs[0][0].length;
    w.seq_tick(this.s, currentFrame / sampleRate);
    const k0 = w.seq_out_len(this.s);
    if (k0) {
      const seq = new Float64Array(w.memory.buffer, w.seq_out_ptr(this.s), k0).slice();
      w.seq_out_clear(this.s);
      this.port.postMessage({ seq }, [seq.buffer]);
    }
    w.process(e, currentFrame, n);
    for (let b = 0; b < outputs.length; b++) {
      const out = outputs[b];
      for (let c = 0; c < 2; c++) if (out[c]) out[c].set(this.f32(w.out_ptr(e, b * 2 + c), n));
    }
    const k = w.ended_len(e);
    if (k) {
      const ended = [];
      for (let i = 0; i < k; i++) ended.push(w.ended_id(e, i), w.ended_t(e, i));
      w.ended_clear(e);
      this.port.postMessage({ ended });
    }
    return true;
  }
}

registerProcessor('engine', EngineProcessor);

/* The master returns (engine/src/returns.rs): input 0 the delay send, input 1 the reverb send;
 * output 0 the delay (after its tone filter, before its level), output 1 the reverb.
 * Messages: `param` (AudioParam automation of the delay time / feedback / tone), `impulse`,
 * `clear` (src/audio/wasmReturns.ts). */
class ReturnsProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const bytes = options.processorOptions.wasm;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.r = this.w.returns_new(sampleRate);
    this.port.onmessage = (ev) => this.onMsg(ev.data);
  }

  f32(ptr, n) {
    return new Float32Array(this.w.memory.buffer, ptr, n);
  }

  onMsg(m) {
    const w = this.w;
    switch (m.cmd) {
      case 'param':
        w.returns_param(this.r, m.id, m.op, m.v, m.t, m.tc);
        break;
      case 'impulse': {
        const n = m.l ? m.l.length : 0;
        let l = 0;
        let r = 0;
        if (n) {
          l = w.alloc_f32(n);
          this.f32(l, n).set(m.l);
          if (m.r) {
            r = w.alloc_f32(n);
            this.f32(r, n).set(m.r);
          }
        }
        w.returns_impulse(this.r, l, r, n, m.sr);
        break;
      }
      case 'clear':
        w.returns_clear(this.r);
        break;
    }
  }

  process(inputs, outputs) {
    const w = this.w;
    const r = this.r;
    for (let k = 0; k < 2; k++) {
      const inp = inputs[k] || [];
      for (let c = 0; c < 2; c++) {
        const dst = this.f32(w.returns_in_ptr(r, k * 2 + c), 128);
        // a mono input feeds both channels; an idle one gives none
        const src = inp[c] || inp[0];
        if (src) dst.set(src);
        else dst.fill(0);
      }
    }
    w.returns_process(r, currentFrame, (inputs[0] || []).length);
    for (let k = 0; k < 2; k++) {
      const out = outputs[k];
      for (let c = 0; c < 2; c++) if (out[c]) out[c].set(this.f32(w.returns_out_ptr(r, k * 2 + c), 128));
    }
    return true;
  }
}

registerProcessor('engine-returns', ReturnsProcessor);

/* The master tail (engine/src/master.rs): compressor, master EQ, width. One stereo input, one
 * stereo output (into Engine.master). Messages: `param` (AudioParams, ids in master.rs), `eqOn`,
 * `clear` (src/audio/wasmMaster.ts). */
class MasterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const bytes = options.processorOptions.wasm;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.m = this.w.master_new(sampleRate);
    this.port.onmessage = (ev) => {
      const m = ev.data;
      if (m.cmd === 'param') this.w.master_param(this.m, m.id, m.op, m.v, m.t, m.tc);
      else if (m.cmd === 'eqOn') this.w.master_eq_on(this.m);
      else if (m.cmd === 'clear') this.w.master_clear(this.m);
    };
  }

  process(inputs, outputs) {
    const w = this.w;
    const inp = inputs[0] || [];
    for (let c = 0; c < 2; c++) {
      const dst = new Float32Array(w.memory.buffer, w.master_in_ptr(this.m, c), 128);
      const src = inp[c] || inp[0];
      if (src) dst.set(src);
      else dst.fill(0);
    }
    w.master_process(this.m, currentFrame);
    const out = outputs[0];
    for (let c = 0; c < 2; c++) if (out[c]) out[c].set(new Float32Array(w.memory.buffer, w.master_out_ptr(this.m, c), 128));
    return true;
  }
}

registerProcessor('engine-master', MasterProcessor);

/** The front of the master chain (engine/src/front.rs): DJ + punch filters, the drive. */
class FrontProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const bytes = options.processorOptions.wasm;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.f = this.w.front_new(sampleRate);
    this.port.onmessage = (ev) => {
      const m = ev.data;
      const w = this.w;
      if (m.cmd === 'param') w.front_param(this.f, m.id, m.op, m.v, m.t, m.tc);
      else if (m.cmd === 'drive') {
        const n = m.curve ? m.curve.length : 0;
        // (the pointer first: making room may grow the memory and detach the old buffer)
        if (n) { const at = w.front_curve_ptr(this.f, n); new Float32Array(w.memory.buffer, at, n).set(m.curve); }
        w.front_drive(this.f, m.gain, n);
      } else if (m.cmd === 'clear') w.front_clear(this.f);
    };
  }

  process(inputs, outputs) {
    const w = this.w;
    const inp = inputs[0] || [];
    for (let c = 0; c < 2; c++) {
      const dst = new Float32Array(w.memory.buffer, w.front_in_ptr(this.f, c), 128);
      const src = inp[c] || inp[0];
      if (src) dst.set(src);
      else dst.fill(0);
    }
    w.front_process(this.f, currentFrame);
    const out = outputs[0];
    for (let c = 0; c < 2; c++) if (out[c]) out[c].set(new Float32Array(w.memory.buffer, w.front_out_ptr(this.f, c), 128));
    return true;
  }
}

registerProcessor('engine-front', FrontProcessor);

// Separate dry and return nodes keep the post-insert sends out of a feedback cycle.
class PumpProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.w = new WebAssembly.Instance(new WebAssembly.Module(options.processorOptions.wasm), {}).exports;
    this.p = this.w.pump_new(sampleRate);
    this.channels = [0, 1, 2].map(ch => new Float32Array(this.w.memory.buffer, this.w.pump_ptr(this.p, ch), 128));
    this.port.onmessage = ({ data: hit }) => {
      if (hit === null) this.done = true;
      else this.w.pump_hit(this.p, hit.t, hit.low, hit.hold, hit.tc, hit.cancel);
    };
  }

  process(inputs, outputs) {
    if (this.done) return false;
    // Scheduling hits can grow the module's memory.
    if (this.channels[0].buffer !== this.w.memory.buffer) {
      this.channels = this.channels.map((_, ch) => new Float32Array(this.w.memory.buffer, this.w.pump_ptr(this.p, ch), 128));
    }
    for (let ch = 0; ch < 2; ch++) {
      const src = inputs[0][ch] || inputs[0][0];
      if (src) this.channels[ch].set(src);
      else this.channels[ch].fill(0);
    }
    this.w.pump_process(this.p, currentFrame);
    for (let ch = 0; ch < 2; ch++) outputs[0][ch].set(this.channels[ch]);
    if (outputs[1]) outputs[1][0].set(this.channels[2]);
    return true;
  }
}
registerProcessor('engine-pump', PumpProcessor);

/* One bank insert slot (engine/src/insert.rs; src/audio/wasmInserts.ts): stereo in; output 0 the
 * slot's sound, outputs 1 / 2 (SEND) the reverb and delay sends. `processorOptions.kind` picks the
 * insert. Messages: `param` (AudioParams, ids in insert.rs), `curve` (shaper curve), `done`.
 * COMP posts its gain reduction a few times a second. */
class InsertProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(o.wasm), {}).exports;
    this.i = this.w.insert_new(o.kind, sampleRate);
    this.comp = o.kind === 1;
    this.n = 0;
    this.port.onmessage = (ev) => {
      const m = ev.data;
      const w = this.w;
      if (m.cmd === 'param') w.insert_param(this.i, m.id, m.op, m.v, m.t, m.tc);
      else if (m.cmd === 'curve') {
        const n = m.curve ? m.curve.length : 0;
        // (the pointer first: making room may grow the memory and detach the old buffer)
        if (n) { const at = w.insert_curve_ptr(this.i, n); new Float32Array(w.memory.buffer, at, n).set(m.curve); }
        w.insert_curve(this.i, n);
      } else if (m.cmd === 'done') this.done = true;
    };
  }

  process(inputs, outputs) {
    if (this.done) return false;
    const w = this.w;
    const inp = inputs[0] || [];
    for (let c = 0; c < 2; c++) {
      const dst = new Float32Array(w.memory.buffer, w.insert_in_ptr(this.i, c), 128);
      const src = inp[c] || inp[0];
      if (src) dst.set(src);
      else dst.fill(0);
    }
    w.insert_process(this.i, currentFrame, inp.length);
    for (let k = 0; k < outputs.length; k++) {
      for (let c = 0; c < 2; c++) {
        const out = outputs[k][c];
        if (out) out.set(new Float32Array(w.memory.buffer, w.insert_out_ptr(this.i, 2 * k + c), 128));
      }
    }
    if (this.comp && ++this.n % 16 === 0) this.port.postMessage({ reduction: w.insert_reduction(this.i) });
    return true;
  }
}

registerProcessor('engine-insert', InsertProcessor);

/* Per-bank glue (engine/src/bank.rs; src/audio/wasmBanks.ts). `processorOptions.kind`: 0 HEAD (an insert
 * chain's head: voices * pump + pump keys), 1 ROUTE (the FX send split: 4 stereo outputs), 2 BYPASS (the
 * path around the punch FX: pump, DJ filter, drive). Inputs: 0 voices, 1 pump keys, 2 the pump's mono
 * control (unplugged: no ducking). Messages: `param` (ids in bank.rs), `drive` (BYPASS), `done`. */
class BankProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(o.wasm), {}).exports;
    this.b = this.w.bank_new(o.kind, sampleRate);
    this.port.onmessage = (ev) => {
      const m = ev.data;
      const w = this.w;
      if (m.cmd === 'param') w.bank_param(this.b, m.id, m.op, m.v, m.t, m.tc);
      else if (m.cmd === 'drive') {
        const n = m.curve ? m.curve.length : 0;
        // (the pointer first: making room may grow the memory and detach the old buffer)
        if (n) { const at = w.bank_curve_ptr(this.b, n); new Float32Array(w.memory.buffer, at, n).set(m.curve); }
        w.bank_drive(this.b, m.gain, n);
      } else if (m.cmd === 'done') this.done = true;
    };
  }

  process(inputs, outputs) {
    if (this.done) return false;
    const w = this.w;
    for (let k = 0; k < 2; k++) {
      const inp = inputs[k] || [];
      for (let c = 0; c < 2; c++) {
        const dst = new Float32Array(w.memory.buffer, w.bank_in_ptr(this.b, 2 * k + c), 128);
        const src = inp[c] || inp[0];
        if (src) dst.set(src);
        else dst.fill(0);
      }
    }
    const ctl = inputs[2] && inputs[2][0];
    const dst = new Float32Array(w.memory.buffer, w.bank_in_ptr(this.b, 4), 128);
    if (ctl) dst.set(ctl);
    else dst.fill(1);
    w.bank_process(this.b, currentFrame);
    for (let k = 0; k < outputs.length; k++) {
      for (let c = 0; c < 2; c++) {
        const out = outputs[k][c];
        if (out) out.set(new Float32Array(w.memory.buffer, w.bank_out_ptr(this.b, 2 * k + c), 128));
      }
    }
    return true;
  }
}

registerProcessor('engine-bank', BankProcessor);

/* The engine's one stereo output (engine/src/out.rs, phase 2j): the returns, their levels, the wet
 * pump, the compressor / EQ / width, the direct bus (game taps) and the master volume, then the
 * looper. Inputs: 0 dry (compIn), 1 delay send, 2 reverb send, 3 direct, 4 past the master.
 * Outputs: 0 the mix (into destination), 1 / 2 the delay / reverb return after their levels (LCD
 * taps). Messages: `param` (ids in out.rs), `impulse`, `eqOn`, `pump`, `clear`
 * (src/audio/wasmOut.ts). */
class OutProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const bytes = options.processorOptions.wasm;
    this.w = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
    this.o = this.w.out_new(sampleRate);
    this.port.onmessage = (ev) => this.onMsg(ev.data);
  }

  f32(ptr, n) {
    // (the pointer first: the memory may have grown, and its buffer been replaced)
    return new Float32Array(this.w.memory.buffer, ptr, n);
  }

  onMsg(m) {
    const w = this.w;
    const o = this.o;
    switch (m.cmd) {
      case 'param':
        w.out_param(o, m.id, m.op, m.v, m.t, m.tc);
        break;
      case 'eqOn':
        w.out_eq_on(o);
        break;
      case 'pump':
        w.out_pump(o, m.t, m.low, m.hold, m.tc, m.cancel);
        break;
      case 'impulse': {
        const n = m.l ? m.l.length : 0;
        let l = 0;
        let r = 0;
        if (n) {
          l = w.alloc_f32(n);
          this.f32(l, n).set(m.l);
          if (m.r) {
            r = w.alloc_f32(n);
            this.f32(r, n).set(m.r);
          }
        }
        w.out_impulse(o, l, r, n, m.sr);
        break;
      }
      case 'clear':
        w.out_clear(o);
        break;
    }
  }

  process(inputs, outputs) {
    const w = this.w;
    const o = this.o;
    for (let k = 0; k < 5; k++) {
      const inp = inputs[k] || [];
      for (let c = 0; c < 2; c++) {
        const ptr = w.out_in_ptr(o, k * 2 + c);
        const dst = this.f32(ptr, 128);
        // a mono input feeds both channels; an idle one gives none
        const src = inp[c] || inp[0];
        if (src) dst.set(src);
        else dst.fill(0);
      }
    }
    w.out_process(o, currentFrame, (inputs[1] || []).length);
    for (let k = 0; k < outputs.length; k++) {
      const out = outputs[k];
      for (let c = 0; c < 2; c++) {
        if (!out[c]) continue;
        const ptr = w.out_out_ptr(o, k * 2 + c);
        out[c].set(this.f32(ptr, 128));
      }
    }
    return true;
  }
}

registerProcessor('engine-out', OutProcessor);
