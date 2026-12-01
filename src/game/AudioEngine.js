// @ts-nocheck
/**
 * CochesAI v2 engine sound — 100 % WebAudio synthesis, no samples.
 * Each car model has a profile (cylinders, idle/redline, roughness, sub, turbo, pops…),
 * so a V8 burbles, a V12 shrieks and the turbo 4-cylinder whistles and pops.
 */
import { Music } from './Music.js'

const DEFAULT_PROFILE = { cyl: 6, idle: 900, redline: 7600, tone: 1, sub: 0.35, rough: 0.25, noise: 0.15, turbo: 0.35, pops: 0.3, bright: 1, lope: 0 }

export class AudioEngine {
  constructor() {
    this.ctx = null
    this.muted = localStorage.getItem('peka-r-muted') === '1'
    this._started = false
    this._engine = null
    this.profile = { ...DEFAULT_PROFILE }
    this._gearIdx = 0
    this._lastThrottle = 0
    this._popCooldown = 0
    this.music = new Music(this)
  }

  async ensure() {
    if (this._started) return
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return
    this.ctx = new AC()
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {})
    this._buildEngine()
    this._started = true
    this._applyMute()
    this.music.init()
  }

  setProfile(p) {
    this.profile = { ...DEFAULT_PROFILE, ...(p || {}) }
    if (!this._engine) return
    const e = this._engine, t = this.ctx.currentTime
    e.sub.g.gain.setTargetAtTime(this.profile.sub, t, 0.05)
    e.third.g.gain.setTargetAtTime(0.1 * this.profile.bright, t, 0.05)
    e.high.g.gain.setTargetAtTime(0.05 * Math.max(0, this.profile.bright - 0.8), t, 0.05)
    this._rpm = this.profile.idle
  }

  _noiseBuffer(sec, color = 0.86) {
    const ctx = this.ctx, len = Math.floor(ctx.sampleRate * sec)
    const buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0)
    let last = 0
    for (let i = 0; i < len; i++) { last = last * color + (Math.random() * 2 - 1) * (1 - color); d[i] = last * (1 / (1 - color)) * 0.5 }
    return buf
  }

  _buildEngine() {
    const ctx = this.ctx
    const mk = (type, f, g) => {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = f
      const gn = ctx.createGain(); gn.gain.value = g
      o.connect(gn); o.start()
      return { o, g: gn }
    }
    const mix = ctx.createGain()
    const fund = mk('sawtooth', 40, 0.5)
    const sub = mk('square', 20, this.profile.sub)
    const harm = mk('sawtooth', 80, 0.2); harm.o.detune.value = 9
    const third = mk('triangle', 120, 0.1)
    const high = mk('sawtooth', 240, 0.02); high.o.detune.value = -7
    for (const v of [fund, sub, harm, third, high]) v.g.connect(mix)

    // exhaust/intake noise
    this._noise = this._noiseBuffer(2, 0.86)
    const noise = ctx.createBufferSource(); noise.buffer = this._noise; noise.loop = true
    const nbp = ctx.createBiquadFilter(); nbp.type = 'bandpass'; nbp.frequency.value = 160; nbp.Q.value = 0.9
    const ngain = ctx.createGain(); ngain.gain.value = 0.15
    noise.connect(nbp); nbp.connect(ngain); ngain.connect(mix); noise.start()

    // firing pulses (roughness) + crank-order lope (V8 burble)
    const pulse = ctx.createGain(); pulse.gain.value = 0.7
    const lfo = ctx.createOscillator(); lfo.type = 'square'; lfo.frequency.value = 20
    const lfoDepth = ctx.createGain(); lfoDepth.gain.value = 0.28
    lfo.connect(lfoDepth); lfoDepth.connect(pulse.gain); lfo.start()
    const lope = ctx.createOscillator(); lope.type = 'sine'; lope.frequency.value = 7
    const lopeDepth = ctx.createGain(); lopeDepth.gain.value = 0
    lope.connect(lopeDepth); lopeDepth.connect(pulse.gain); lope.start()
    mix.connect(pulse)

    const shaper = ctx.createWaveShaper()
    const curve = new Float32Array(1024)
    for (let i = 0; i < 1024; i++) { const x = (i / 1023) * 2 - 1; curve[i] = Math.tanh(x * 2.6) }
    shaper.curve = curve; shaper.oversample = 'none'

    const filter = ctx.createBiquadFilter(); filter.type = 'lowpass'; filter.frequency.value = 380; filter.Q.value = 1.6
    const body = ctx.createBiquadFilter(); body.type = 'peaking'; body.frequency.value = 110; body.Q.value = 1.1; body.gain.value = 6
    const gain = ctx.createGain(); gain.gain.value = 0.0001
    const master = ctx.createGain(); master.gain.value = 0.2
    // limiter so phone speakers never clip
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -10; comp.knee.value = 8; comp.ratio.value = 8; comp.attack.value = 0.004; comp.release.value = 0.2
    pulse.connect(shaper); shaper.connect(filter); filter.connect(body); body.connect(gain)
    gain.connect(master); master.connect(comp); comp.connect(ctx.destination)

    // turbo whistle
    const turbo = mk('sine', 2600, 0)
    const tbp = ctx.createBiquadFilter(); tbp.type = 'bandpass'; tbp.frequency.value = 3000; tbp.Q.value = 6
    turbo.g.disconnect(); turbo.o.disconnect(); turbo.o.connect(tbp); tbp.connect(turbo.g); turbo.g.connect(master)
    const whoosh = ctx.createBufferSource(); whoosh.buffer = this._noise; whoosh.loop = true
    const wbp = ctx.createBiquadFilter(); wbp.type = 'bandpass'; wbp.frequency.value = 800; wbp.Q.value = 0.6
    const wg = ctx.createGain(); wg.gain.value = 0
    whoosh.connect(wbp); wbp.connect(wg); wg.connect(master); whoosh.start()

    // tyre squeal (sliding)
    const sq = ctx.createBufferSource(); sq.buffer = this._noiseBuffer(1.5, 0.3); sq.loop = true
    const sqbp = ctx.createBiquadFilter(); sqbp.type = 'bandpass'; sqbp.frequency.value = 1100; sqbp.Q.value = 9
    const sqg = ctx.createGain(); sqg.gain.value = 0
    sq.connect(sqbp); sqbp.connect(sqg); sqg.connect(master); sq.start()

    this._engine = { fund, sub, harm, third, high, nbp, ngain, lfo, lfoDepth, lope, lopeDepth, filter, gain, master, turbo, sqg, sqbp, body, whoosh: wg, whooshBp: wbp }
    this._rpm = this.profile.idle
    this.setProfile(this.profile)
  }

  /** RPM from the real gear. Throttle loads the engine; a lift lets it fall. */
  _rpmFor(speedKmh, throttle, gearN) {
    const p = this.profile
    const edges = [0, 34, 64, 98, 134, 170, 999]
    let g = gearN
    if (g == null || g < 0) {
      g = 0
      while (g < 5 && speedKmh > edges[g + 1]) g++
    }
    g = Math.max(0, Math.min(5, g | 0))
    const prev = this._gearIdx
    this._gearChanged = g !== prev
    this._gearIdx = g
    if (g > prev) this._rpm *= 0.76
    else if (g < prev) this._rpm = Math.min(p.redline, this._rpm * 1.14)
    const lo = edges[g], hi = Math.min(edges[g + 1], 215)
    const t = Math.max(0, Math.min(1, (speedKmh - lo) / (hi - lo)))
    const span = p.redline - p.idle
    const load = Math.max(0, Math.min(1, throttle))
    const cruise = p.idle + span * (0.26 + t * 0.4)
    const pulled = p.idle + span * (0.58 + t * 0.4)
    const lifted = p.idle + span * (0.08 + t * 0.2)
    const goal = load > 0.12 ? cruise + (pulled - cruise) * load : lifted
    return Math.max(p.idle * 0.85, Math.min(p.redline, goal))
  }

  _pop(t) {
    // exhaust crackle: short low-passed noise burst
    const ctx = this.ctx, e = this._engine
    const src = ctx.createBufferSource(); src.buffer = this._noise
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 700 + Math.random() * 900
    const g = ctx.createGain(); g.gain.value = 0
    src.connect(lp); lp.connect(g); g.connect(e.master)
    const a = 0.25 + Math.random() * 0.35
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(a, t + 0.004); g.gain.exponentialRampToValueAtTime(0.001, t + 0.05 + Math.random() * 0.05)
    src.start(t, Math.random() * 1.5); src.stop(t + 0.14)
  }

  _blowoff(t, amount) {
    const ctx = this.ctx, e = this._engine
    const src = ctx.createBufferSource(); src.buffer = this._noise
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1400; bp.Q.value = 0.8
    const g = ctx.createGain(); g.gain.value = 0
    src.connect(bp); bp.connect(g); g.connect(e.master)
    const a = 0.12 + amount * 0.22
    g.gain.setValueAtTime(0, t)
    g.gain.linearRampToValueAtTime(a, t + 0.02)
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.22)
    src.start(t, Math.random()); src.stop(t + 0.26)
  }

  setDriving({ speedKmh, throttle, brake, slip = 0, gear = null, boost = null }) {
    if (!this._engine || this.muted) return
    const e = this._engine, p = this.profile
    const reverse = gear === -1
    this._gearChanged = false
    const target = reverse ? p.idle * 1.15 : this._rpmFor(speedKmh, throttle, gear)
    this._rpm += (target - this._rpm) * (this._gearChanged ? 0.72 : 0.2)
    const rn = Math.max(0, Math.min(1, (this._rpm - p.idle) / (p.redline - p.idle)))
    this._popCooldown = Math.max(0, this._popCooldown - 1)
    if (!reverse && this._popCooldown <= 0 && this._lastThrottle > 0.55 && throttle < 0.15 && rn > 0.4 && p.pops > 0) {
      const n = Math.min(3, Math.round(1 + p.pops * 2))
      const t0 = this.ctx.currentTime
      for (let i = 0; i < n; i++) this._pop(t0 + 0.02 + i * 0.055)
      this._popCooldown = 10
    }
    this._lastThrottle = throttle
    let spool = boost
    if (spool == null) {
      const want = p.turbo > 0 && throttle > 0.2 ? throttle : 0
      this._demoBoost = (this._demoBoost || 0) + (want - (this._demoBoost || 0)) * 0.22
      spool = this._demoBoost
    }
    spool = Math.max(0, Math.min(1, spool))
    if (p.turbo > 0.15 && this._boost > 0.4 && spool < this._boost - 0.12 && throttle < 0.22) this._blowoff(this.ctx.currentTime, this._boost)
    this._boost = spool
    const now = performance.now()
    if (!this._gearChanged && now < (this._nextAudio || 0)) return
    this._nextAudio = now + 32
    const t = this.ctx.currentTime
    const f = (this._rpm / 60) * (p.cyl / 2) * 0.5 * p.tone
    e.fund.o.frequency.setTargetAtTime(f, t, 0.04)
    e.sub.o.frequency.setTargetAtTime(f * 0.5, t, 0.04)
    e.harm.o.frequency.setTargetAtTime(f * 2, t, 0.04)
    e.third.o.frequency.setTargetAtTime(f * 3, t, 0.05)
    e.high.o.frequency.setTargetAtTime(f * 4, t, 0.05)
    e.lfo.frequency.setTargetAtTime(Math.max(8, f * 0.5), t, 0.04)
    e.lfoDepth.gain.setTargetAtTime(p.rough * (0.45 + throttle * 0.7), t, 0.08)
    e.lope.frequency.setTargetAtTime(Math.max(4, this._rpm / 120), t, 0.06)
    e.lopeDepth.gain.setTargetAtTime(p.lope * (1 - rn * 0.75), t, 0.08)
    e.nbp.frequency.setTargetAtTime(140 + f * 2.2, t, 0.08)
    e.ngain.gain.setTargetAtTime(p.noise * (0.35 + throttle * 0.9), t, 0.08)
    e.filter.frequency.setTargetAtTime(Math.min(4200, (240 + f * 2.4 + throttle * 900) * p.bright), t, 0.07)
    e.filter.Q.setTargetAtTime(throttle > 0.4 ? 0.9 : 1.5, t, 0.1)
    e.body.frequency.setTargetAtTime(80 + p.cyl * 8, t, 0.2)
    let vol = 0.045 + Math.min(speedKmh / 180, 1) * 0.07 + throttle * 0.09
    if (reverse) vol *= 0.7
    if (this._gearChanged) { e.gain.gain.cancelScheduledValues(t); e.gain.gain.setValueAtTime(Math.max(0.02, vol * 0.4), t) }
    e.gain.gain.setTargetAtTime(vol, t, this._gearChanged ? 0.07 : 0.05)
    const whistle = p.turbo * spool * spool
    e.turbo.o.frequency.setTargetAtTime(1100 + spool * 5400, t, 0.12)
    e.turbo.g.gain.setTargetAtTime(whistle * 0.09, t, 0.1)
    e.whooshBp.frequency.setTargetAtTime(420 + spool * 1600, t, 0.12)
    e.whoosh.gain.setTargetAtTime(p.turbo * spool * 0.07, t, 0.1)
    const sq = Math.max(0, slip - 0.25) * Math.min(1, speedKmh / 50)
    e.sqg.gain.setTargetAtTime(sq * 0.1, t, 0.05)
    e.sqbp.frequency.setTargetAtTime(850 + sq * 400, t, 0.1)
  }

  /** Garage preview: blip the throttle of the current profile. */
  async revPreview() {
    await this.ensure()
    if (!this._engine || this.muted) return
    const steps = [0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]
    let i = 0, sp = 0
    clearInterval(this._revTimer)
    this._revTimer = setInterval(() => {
      const th = steps[i] ?? 0
      sp = th ? Math.min(30, sp + 6) : Math.max(0, sp - 5)
      this.setDriving({ speedKmh: sp, throttle: th, brake: 0, gear: 0 })
      if (++i > steps.length + 4) { clearInterval(this._revTimer); this.silence() }
    }, 90)
  }

  silence(fast = false) {
    if (!this._engine) return
    const t = this.ctx.currentTime, e = this._engine
    for (const g of [e.gain.gain, e.turbo.g.gain, e.sqg.gain, e.whoosh.gain]) {
      g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.setTargetAtTime(0.0001, t, fast ? 0.02 : 0.12)
    }
    this._rpm = this.profile.idle
    this._lastThrottle = 0
  }

  engineLevel() { return this._engine ? this._engine.gain.gain.value : 0 }

  setHidden(hidden) {
    if (!this.ctx) return
    if (hidden) { this.silence(true); this.ctx.suspend?.().catch(() => {}) } else this.ctx.resume?.().catch(() => {})
  }

  beep(freq = 660, dur = 0.12) {
    if (!this.ctx || this.muted) return
    const o = this.ctx.createOscillator(), g = this.ctx.createGain()
    o.type = 'triangle'; o.frequency.value = freq
    o.connect(g); g.connect(this.ctx.destination)
    const t = this.ctx.currentTime
    g.gain.setValueAtTime(0.12, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur)
    o.start(t); o.stop(t + dur + 0.02)
  }

  toggleMute() {
    this.muted = !this.muted
    localStorage.setItem('peka-r-muted', this.muted ? '1' : '0')
    this._applyMute()
    return this.muted
  }

  _applyMute() {
    this.music?.apply()
    if (!this._engine) return
    this._engine.master.gain.setTargetAtTime(this.muted ? 0 : 0.2, this.ctx.currentTime, 0.05)
  }
}
