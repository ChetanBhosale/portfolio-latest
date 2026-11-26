// Tiny synth for engine, countdown, crash and finish sounds. No audio files needed.
export function createAudio(muted) {
  let ctx = null
  let master = null
  let engine = null
  const state = { muted }

  function ensure() {
    if (ctx) return true
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return false
    ctx = new AC()
    master = ctx.createGain()
    master.gain.value = muted ? 0 : 0.5
    master.connect(ctx.destination)
    return true
  }

  function tone(freq, dur, type = "square", vol = 0.2, when = 0) {
    if (!ensure()) return
    const t = ctx.currentTime + when
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    o.type = type
    o.frequency.value = freq
    g.gain.setValueAtTime(vol, t)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    o.connect(g).connect(master)
    o.start(t)
    o.stop(t + dur + 0.05)
  }

  return {
    unlock() {
      if (ensure() && ctx.state === "suspended") ctx.resume()
    },
    setMuted(m) {
      state.muted = m
      if (master) master.gain.value = m ? 0 : 0.5
    },
    beep(go = false) {
      tone(go ? 880 : 440, go ? 0.5 : 0.18, "square", 0.15)
    },
    crash() {
      if (!ensure()) return
      const t = ctx.currentTime
      const len = 0.45
      const buf = ctx.createBuffer(1, ctx.sampleRate * len, ctx.sampleRate)
      const d = buf.getChannelData(0)
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 2)
      const src = ctx.createBufferSource()
      src.buffer = buf
      const f = ctx.createBiquadFilter()
      f.type = "bandpass"
      f.frequency.value = 1400
      f.Q.value = 0.7
      const g = ctx.createGain()
      g.gain.value = 0.5
      src.connect(f).connect(g).connect(master)
      src.start(t)
      tone(70, 0.3, "sine", 0.5)
    },
    finish() {
      ;[523, 659, 784, 1047].forEach((f, i) => tone(f, 0.25, "triangle", 0.18, i * 0.09))
    },
    engineStart() {
      if (!ensure() || engine) return
      const o = ctx.createOscillator()
      const o2 = ctx.createOscillator()
      const f = ctx.createBiquadFilter()
      const g = ctx.createGain()
      o.type = "sawtooth"
      o2.type = "square"
      o.frequency.value = 55
      o2.frequency.value = 27.5
      f.type = "lowpass"
      f.frequency.value = 420
      g.gain.value = 0.0001
      o.connect(f)
      o2.connect(f)
      f.connect(g).connect(master)
      o.start()
      o2.start()
      engine = { o, o2, f, g }
      g.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.4)
    },
    engineSpeed(speed) {
      if (!engine) return
      const t = ctx.currentTime
      const hz = 55 + Math.min(speed, 50) * 4.2
      engine.o.frequency.setTargetAtTime(hz, t, 0.1)
      engine.o2.frequency.setTargetAtTime(hz / 2, t, 0.1)
      engine.f.frequency.setTargetAtTime(380 + speed * 20, t, 0.1)
    },
    engineStop() {
      if (!engine) return
      const e = engine
      engine = null
      e.g.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.15)
      setTimeout(() => {
        e.o.stop()
        e.o2.stop()
      }, 600)
    },
  }
}
