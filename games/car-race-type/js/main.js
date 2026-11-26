import { createScene, CARS, LANE_COLORS, MAX_LANES } from "./scene.js"
import { Typer } from "./typing.js"
import { connect } from "./net.js"
import { createAudio } from "./audio.js"
import { randomText } from "./words.js"

const WORD_CHOICES = [25, 50, 100, 150, 200]
const COUNTDOWN_MS = 3500
// how long a bot takes to back out of a typo
const BOT_RECOVER_MS = 450
const BOT_NAMES = ["Rookie bot", "Turbo bot", "Pro bot", "Drift bot", "Nitro bot", "Ace bot", "Rocket bot", "Blaze bot", "Viper bot", "Comet bot", "Storm bot", "Flash bot", "Bolt bot", "Shadow bot", "Spark bot", "Jet bot", "Fury bot", "Racer bot", "Zoom bot"]
// Same limit as the server: 30s plus about 25 WPM worth of time.
const raceLimitMs = (words) => 30000 + words * 2400

const $ = (id) => document.getElementById(id)
const app = $("app")

// localStorage that never throws (private mode, blocked storage)
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem("typerace." + k)
      return v == null ? d : JSON.parse(v)
    } catch {
      return d
    }
  },
  set(k, v) {
    try {
      localStorage.setItem("typerace." + k, JSON.stringify(v))
    } catch {}
  },
}

const prefs = {
  name: store.get("name", ""),
  car: store.get("car", 0),
  muted: store.get("muted", false),
  racers: Math.min(MAX_LANES, Math.max(1, store.get("racers", 4))),
  words: WORD_CHOICES.includes(store.get("words", 50)) ? store.get("words", 50) : 50,
}
const audio = createAudio(prefs.muted)
let scene = null
let net = null
let room = null // { code, you, host, state, players }
let race = null // current race state
let screen = "lobby"

// ---------- UI helpers ----------
function show(name) {
  screen = name
  app.dataset.screen = name
  $("lobby").hidden = name !== "lobby"
  $("room").hidden = name !== "room"
  $("typer").hidden = name !== "race"
  $("results").hidden = name !== "results"
  if (name !== "race") $("standings").replaceChildren()
}

function renderCars(el, selected, onPick) {
  el.replaceChildren(
    ...CARS.map((c, i) => {
      const b = document.createElement("button")
      b.type = "button"
      b.className = "car-opt"
      b.setAttribute("role", "radio")
      b.setAttribute("aria-checked", String(i === selected))
      b.setAttribute("aria-label", c.name)
      b.innerHTML = `<img src="assets/thumbs/${c.file}.png" alt="" width="80" height="80" /><span>${c.name}</span>`
      b.onclick = () => onPick(i)
      return b
    }),
  )
}

function renderStats() {
  const s = store.get("stats", { races: 0, wins: 0, best: 0 })
  $("stats").innerHTML = s.races
    ? `<div><dt>Best WPM</dt><dd>${Math.round(s.best)}</dd></div><div><dt>Races</dt><dd>${s.races}</dd></div><div><dt>Wins</dt><dd>${s.wins}</dd></div>`
    : ""
}

function pickCar(i) {
  prefs.car = i
  store.set("car", i)
  renderCars($("cars"), i, pickCar)
  renderCars($("room-cars"), i, pickCar)
  if (net && room) net.send({ t: "car", car: i })
  if (screen === "lobby" && scene) scene.showcase(showcaseCars())
}

function showcaseCars() {
  const others = [0, 1, 2, 3].filter((c) => c !== prefs.car)
  return [others[0], prefs.car, others[1], others[2]]
}

// Returns the trimmed name, or null after showing an error when it is empty.
function requireName() {
  const n = $("name").value.trim().slice(0, 16)
  prefs.name = n
  store.set("name", n)
  if (!n) {
    $("lobby-error").textContent = "Enter your name to race."
    $("name").focus()
    return null
  }
  $("lobby-error").textContent = ""
  return n
}

function renderSettings(selectEl, segEl, { size, words, min = 1, disabled = false, onChange }) {
  selectEl.replaceChildren(
    ...Array.from({ length: MAX_LANES - min + 1 }, (_, k) => {
      const o = document.createElement("option")
      o.value = String(k + min)
      o.textContent = String(k + min)
      return o
    }),
  )
  selectEl.value = String(Math.max(min, size))
  selectEl.disabled = disabled
  selectEl.onchange = () => onChange({ size: Number(selectEl.value), words })
  segEl.replaceChildren(
    ...WORD_CHOICES.map((w) => {
      const b = document.createElement("button")
      b.type = "button"
      b.textContent = String(w)
      b.setAttribute("role", "radio")
      b.setAttribute("aria-checked", String(w === words))
      b.disabled = disabled
      b.onclick = () => onChange({ size: Number(selectEl.value), words: w })
      return b
    }),
  )
}

function renderLobbySettings() {
  renderSettings($("racers"), $("words-pick"), {
    size: prefs.racers,
    words: prefs.words,
    onChange: ({ size, words }) => {
      prefs.racers = size
      prefs.words = words
      store.set("racers", size)
      store.set("words", words)
      renderLobbySettings()
    },
  })
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
}

// ---------- Typing ----------
const typer = new Typer({
  root: $("typer"),
  wordsEl: $("words"),
  inputEl: $("type-input"),
  onCorrect: (i) => {
    if (!race) return
    $("type-hint").textContent = ""
    scene.setProgress(race.youId, i / race.text.length, false)
    race.dirty = true
  },
  onWrong: () => {
    if (!race) return
    race.crashes++
    $("crashes").textContent = race.crashes
    $("type-hint").textContent = "Press Backspace to fix it"
    scene.crash(race.youId)
    audio.crash()
    race.dirty = true
    if (race.mode === "multi") sendProgress(true)
  },
  onFixed: () => {
    if (!race) return
    $("type-hint").textContent = ""
    race.dirty = true
    if (race.mode === "multi") sendProgress(true)
  },
  onDone: () => finishYou(),
})

function sendProgress(force) {
  if (!race || race.mode !== "multi") return
  const now = performance.now()
  if (!force && (!race.dirty || now - race.lastSent < 100)) return
  race.lastSent = now
  race.dirty = false
  net.send({ t: "progress", i: typer.i, errs: typer.errors, crashed: typer.blocked })
}

// ---------- Race flow (shared by solo and multiplayer) ----------
function beginRace({ mode, text, startLocal, racers, youId, words }) {
  race = {
    mode,
    words,
    text,
    startLocal,
    youId,
    racers: new Map(racers.map((r) => [r.id, { ...r, progress: 0, finished: false, timeMs: 0, crashes: 0, errs: 0 }])),
    crashes: 0,
    lastSent: 0,
    dirty: false,
    started: false,
    youDone: false,
    lights: 0,
    ghostSamples: [],
    lastSample: 0,
  }
  $("crashes").textContent = "0"
  $("wpm").textContent = "0"
  $("acc").textContent = "100"
  $("timer").textContent = "0.0s"
  $("type-hint").textContent = "Get ready. Start typing when the lights go green."
  typer.load(text)
  typer.enable(false)
  scene.setRacers(racers, youId)
  scene.setMode("race")
  scene.setLights(0)
  show("race")
  typer.focus()
  audio.unlock()
  audio.engineStart()
}

function countdownTick() {
  if (!race) return
  const now = Date.now()
  const left = race.startLocal - now
  const lights = left <= 0 ? 4 : left <= 1000 ? 3 : left <= 2000 ? 2 : left <= 3000 ? 1 : 0
  if (lights !== race.lights) {
    race.lights = lights
    scene.setLights(lights)
    const el = $("countdown")
    if (lights > 0) {
      el.textContent = lights === 4 ? "GO" : String(4 - lights)
      el.className = "countdown tick" + (lights === 4 ? " go" : "")
      void el.offsetWidth
      audio.beep(lights === 4)
    }
    if (lights === 4) {
      race.started = true
      typer.enable(true)
      $("type-hint").textContent = "Type!"
      setTimeout(() => {
        if ($("countdown").textContent === "GO") $("countdown").textContent = ""
      }, 900)
    }
  }
}

function finishYou() {
  if (!race || race.youDone) return
  race.youDone = true
  const r = race.racers.get(race.youId)
  r.finished = true
  r.progress = 1
  r.timeMs = Date.now() - race.startLocal
  scene.finish(race.youId)
  audio.finish()
  $("type-hint").textContent = "Finished!"
  if (race.mode === "multi") net.send({ t: "finish", i: typer.i, errs: typer.errors })
  else setTimeout(() => endSolo(), 1400)
}

function youWpm(ms) {
  const mins = Math.max(ms, 1) / 60000
  return typer.i / 5 / mins
}

let last = 0
function onFrame(dt) {
  if (!race) return
  countdownTick()
  const now = Date.now()
  const elapsed = race.started ? now - race.startLocal : 0
  const you = race.racers.get(race.youId)

  if (race.started && !race.youDone) {
    $("timer").textContent = (elapsed / 1000).toFixed(1) + "s"
    $("wpm").textContent = Math.round(youWpm(elapsed))
    $("acc").textContent = Math.round(typer.accuracy)
    you.progress = typer.i / race.text.length
    if (now - race.lastSample >= 100) {
      race.lastSample = now
      race.ghostSamples.push(Math.round(you.progress * 1000))
    }
  }

  if (race.mode === "solo" && race.started) {
    for (const r of race.racers.values()) {
      if (r.bot) stepBot(r, dt, elapsed)
      if (r.ghost) stepGhost(r, elapsed)
    }
    if (elapsed > raceLimitMs(race.words) && !race.ended) endSolo()
  }

  audio.engineSpeed(race.started && !race.youDone ? Math.min(45, youWpm(elapsed) * 0.45) : race.youDone ? 0 : 2)

  if (now - last > 200) {
    last = now
    renderStandings(elapsed)
  }
}

function stepBot(r, dt, elapsed) {
  if (r.finished) return
  if (r.stall > 0) {
    r.stall -= dt
    if (r.stall <= 0) scene.setProgress(r.id, r.progress, false)
    return
  }
  // speed wobbles a little around the target WPM
  const cps = ((r.wpm * 5) / 60) * (0.85 + 0.3 * (0.5 + 0.5 * Math.sin(elapsed / 900 + r.seed)))
  r.chars = (r.chars || 0) + cps * dt
  if (Math.random() < dt * r.crashRate) {
    r.stall = BOT_RECOVER_MS / 1000
    r.crashes++
    r.errs++
    scene.crash(r.id)
  }
  r.progress = Math.min(1, r.chars / race.text.length)
  scene.setProgress(r.id, r.progress, false)
  if (r.progress >= 1) {
    r.finished = true
    r.timeMs = elapsed
    scene.finish(r.id)
  }
}

function stepGhost(r, elapsed) {
  if (r.finished) return
  const idx = Math.floor(elapsed / 100)
  const s = r.samples
  const p = idx >= s.length ? 1 : s[idx] / 1000
  r.progress = p
  scene.setProgress(r.id, p, false)
  if (idx >= s.length && !r.finished) {
    r.finished = true
    r.timeMs = r.ghostTime
    scene.finish(r.id)
  }
}

function renderStandings(elapsed) {
  let list = [...race.racers.values()].sort((a, b) => (b.finished && a.finished ? a.timeMs - b.timeMs : b.progress - a.progress))
  const places = new Map(list.map((r, i) => [r.id, i + 1]))
  const maxRows = innerWidth < 640 ? 4 : 10
  if (list.length > maxRows) {
    const top = list.slice(0, maxRows - 1)
    const you = list.find((r) => r.id === race.youId)
    list = top.includes(you) ? list.slice(0, maxRows) : [...top, you]
  }
  $("standings").innerHTML = list
    .map((r, i) => {
      const ms = r.finished ? r.timeMs : elapsed
      const wpm = ms > 500 ? Math.round((r.progress * race.text.length) / 5 / (ms / 60000)) : 0
      return `<div class="st${r.id === race.youId ? " you" : ""}"><b>${places.get(r.id)}</b><span class="name">${escapeHtml(r.name)}</span><span class="w">${wpm}</span><span class="bar"><i style="width:${(r.progress * 100).toFixed(1)}%;background:${LANE_COLORS[r.lane]}"></i></span></div>`
    })
    .join("")
}

function showResults(rows, title, note) {
  race.ended = true
  typer.enable(false)
  audio.engineStop()
  scene.setMode("results")
  $("board").innerHTML = rows
    .map(
      (r) =>
        `<tr class="${r.you ? "you" : ""}"><td class="medal">${r.place}</td><td>${escapeHtml(r.name)}${r.you ? " (you)" : ""}</td><td>${Math.round(r.wpm)}</td><td>${Math.round(r.acc)}%</td><td>${r.errs}</td><td>${r.finished ? (r.timeMs / 1000).toFixed(1) + "s" : Math.round(r.progress) + "%"}</td></tr>`,
    )
    .join("")
  $("result-title").textContent = title
  $("result-note").textContent = note || ""
  const mine = rows.find((r) => r.you)
  if (mine) {
    const s = store.get("stats", { races: 0, wins: 0, best: 0 })
    s.races++
    if (mine.place === 1) s.wins++
    if (mine.finished) s.best = Math.max(s.best, mine.wpm)
    store.set("stats", s)
    const hist = store.get("history", [])
    hist.unshift({ at: Date.now(), mode: race.mode, place: mine.place, of: rows.length, wpm: Math.round(mine.wpm), acc: Math.round(mine.acc) })
    store.set("history", hist.slice(0, 20))
  }
  setTimeout(() => show("results"), 900)
}

// ---------- Solo ----------
function startSolo() {
  if (!scene) return
  const name = requireName()
  if (!name) return
  const n = prefs.racers
  const youLane = Math.floor((n - 1) / 2)
  const racers = [{ id: "you", lane: youLane, car: prefs.car, name, you: true }]
  const otherLanes = Array.from({ length: n }, (_, i) => i).filter((l) => l !== youLane)
  // Bots spread from about 28 to 85 WPM, slowest first
  const bots = otherLanes.map((_, i) => {
    const wpm = otherLanes.length === 1 ? 50 : 28 + (57 * i) / (otherLanes.length - 1)
    return { id: "bot" + i, name: BOT_NAMES[i], wpm, car: (prefs.car + i + 1) % CARS.length, bot: true, seed: i * 2.1, crashRate: 0.1 + Math.random() * 0.08 }
  })
  const ghost = store.get(`ghost.${prefs.words}`, null)
  if (bots.length && ghost?.samples?.length) bots[0] = { id: "ghost", name: `Your best (${Math.round(ghost.wpm)} wpm)`, car: prefs.car, ghost: true, samples: ghost.samples, ghostTime: ghost.timeMs }
  bots.forEach((b, i) => racers.push({ ...b, lane: otherLanes[i], you: false }))
  room = null
  $("again").disabled = false
  $("again").textContent = "Race again"
  beginRace({ mode: "solo", text: randomText(prefs.words), startLocal: Date.now() + COUNTDOWN_MS, racers, youId: "you", words: prefs.words })
}

function endSolo() {
  if (!race || race.ended) return
  const elapsed = Date.now() - race.startLocal
  const len = race.text.length
  const rows = [...race.racers.values()].map((r) => {
    const ms = r.finished ? r.timeMs : elapsed
    const chars = r.you ? typer.i : r.progress * len
    const errs = r.you ? typer.errors : r.errs || 0
    return {
      name: r.name,
      you: !!r.you,
      finished: r.finished,
      timeMs: ms,
      progress: r.progress * 100,
      wpm: chars / 5 / (Math.max(ms, 1) / 60000),
      acc: r.you ? typer.accuracy : r.ghost ? 100 : (chars / (chars + errs)) * 100 || 100,
      errs,
    }
  })
  rows.sort((a, b) => (a.finished !== b.finished ? (a.finished ? -1 : 1) : a.finished ? a.timeMs - b.timeMs : b.progress - a.progress))
  rows.forEach((r, i) => (r.place = i + 1))
  const mine = rows.find((r) => r.you)
  let note = ""
  const ghostKey = `ghost.${race.words}`
  const ghost = store.get(ghostKey, null)
  if (mine.finished && (!ghost || mine.timeMs < ghost.timeMs)) {
    store.set(ghostKey, { timeMs: mine.timeMs, wpm: mine.wpm, samples: race.ghostSamples.concat(1000) })
    note = "New personal best. Your ghost car will race you next time."
  }
  showResults(rows, mine.place === 1 ? "You won!" : `You finished #${mine.place}`, note)
}

// ---------- Multiplayer ----------
function ensureNet() {
  if (net && net.open !== false) return net
  net = connect({
    room: onRoom,
    countdown: onCountdown,
    tick: (m) => {
      if (!race) return
      for (const [id, i, crashed] of m.p) {
        if (id === race.youId) continue
        const r = race.racers.get(id)
        if (!r) continue
        r.progress = i / race.text.length
        scene.setProgress(id, r.progress, !!crashed)
      }
    },
    finished: (m) => {
      if (!race) return
      const r = race.racers.get(m.id)
      if (r) {
        r.finished = true
        r.timeMs = m.timeMs
        r.progress = 1
        scene.finish(m.id)
      }
      if (m.id === race.youId) $("type-hint").textContent = `Finished #${m.place}. Waiting for the others…`
    },
    results: (m) => {
      if (!race) return
      const rows = m.rows.map((r) => ({ ...r, you: r.id === room?.you }))
      const mine = rows.find((r) => r.you)
      showResults(rows, mine?.place === 1 ? "You won!" : mine ? `You finished #${mine.place}` : "Race over")
    },
    error: (m) => {
      const target = screen === "room" ? "room-error" : "lobby-error"
      $(target).textContent = m.msg
    },
    disconnect: () => {
      net = null
      if (screen !== "lobby") {
        leaveToLobby()
        $("lobby-error").textContent = "Lost connection to the race server."
      }
    },
  })
  return net
}

function onRoom(m) {
  room = m
  history.replaceState(null, "", `?room=${m.code}`)
  if (m.state === "countdown" || m.state === "racing") return
  if (screen === "lobby" || (screen === "room" && m.state === "lobby")) show("room")
  $("room-code").textContent = m.code
  $("room-error").textContent = ""
  const isHost = m.host === m.you
  $("roster").innerHTML = m.players
    .map(
      (p) =>
        `<li><span class="dot" style="background:${LANE_COLORS[p.lane]}"></span>${escapeHtml(p.name)}<span class="tag">${CARS[p.car]?.name || ""}${p.id === m.host ? " · host" : ""}${p.id === m.you ? " · you" : ""}</span></li>`,
    )
    .join("")
  renderSettings($("room-racers"), $("room-words"), {
    size: m.size,
    words: m.words,
    min: Math.max(2, m.players.length),
    disabled: !isHost,
    onChange: ({ size, words }) => net?.send({ t: "settings", size, words }),
  })
  $("room-count").textContent = `${m.players.length} of ${m.size} racers joined · ${m.words} words`
  $("start").hidden = !isHost
  $("wait-hint").textContent = isHost ? (m.players.length < 2 ? "Share the code with friends, or start alone." : "Everyone in? Start the race.") : "Waiting for the host to start…"
  $("again").disabled = !isHost
  $("again").textContent = isHost ? "Rematch" : "Waiting for host…"
}

function onCountdown(m) {
  const racers = room.players.map((p) => ({ id: p.id, lane: p.lane, car: p.car, name: p.name, you: p.id === room.you }))
  beginRace({ mode: "multi", text: m.text, startLocal: net.serverToLocal(m.startAt), racers, youId: room.you, words: room.words })
}

function leaveToLobby() {
  if (net) {
    net.close()
    net = null
  }
  room = null
  race = null
  audio.engineStop()
  history.replaceState(null, "", location.pathname)
  scene?.setMode("lobby")
  scene?.setLights(0)
  scene?.showcase(showcaseCars())
  $("countdown").textContent = ""
  show("lobby")
  renderStats()
}

// Progress goes out on a timer so it keeps flowing even when frames are throttled.
setInterval(() => sendProgress(false), 100)

// ---------- Wire up ----------
$("name").value = prefs.name
renderCars($("cars"), prefs.car, pickCar)
renderCars($("room-cars"), prefs.car, pickCar)
renderLobbySettings()
renderStats()
$("mute").classList.toggle("muted", prefs.muted)
$("mute").onclick = () => {
  prefs.muted = !prefs.muted
  store.set("muted", prefs.muted)
  audio.setMuted(prefs.muted)
  $("mute").classList.toggle("muted", prefs.muted)
}

$("solo").onclick = () => {
  audio.unlock()
  startSolo()
}
$("create").onclick = () => {
  if (!scene) return
  audio.unlock()
  const name = requireName()
  if (!name) return
  ensureNet().send({ t: "create", name, car: prefs.car, size: Math.max(2, prefs.racers), words: prefs.words })
}
$("join-form").onsubmit = (e) => {
  e.preventDefault()
  if (!scene) return
  audio.unlock()
  const code = $("code").value.trim().toUpperCase()
  if (code.length !== 5) {
    $("lobby-error").textContent = "Room codes have 5 characters."
    return
  }
  const name = requireName()
  if (!name) return
  ensureNet().send({ t: "join", code, name, car: prefs.car })
}
$("code").addEventListener("input", (e) => (e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "")))
$("start").onclick = () => net?.send({ t: "start" })
$("leave").onclick = leaveToLobby
$("back").onclick = leaveToLobby
$("again").onclick = () => {
  if (room && net) net.send({ t: "start" })
  else startSolo()
}
$("room-code").onclick = async () => {
  const link = `${location.origin}${location.pathname}?room=${room?.code}`
  try {
    await navigator.clipboard.writeText(link)
    $("copy-hint").textContent = "Invite link copied. Send it to your friends."
  } catch {
    $("copy-hint").textContent = link
  }
}
document.addEventListener("keydown", (e) => {
  if (screen === "race" && document.activeElement !== $("type-input") && e.key.length === 1) {
    typer.focus()
  }
  if (screen === "results" && e.key === "Enter" && !$("again").disabled) $("again").click()
})

// ---------- Boot ----------
;(async () => {
  try {
    scene = await createScene($("scene"), (p) => ($("loading").textContent = `Loading the track… ${Math.round(p * 100)}%`))
  } catch (err) {
    console.error(err)
    $("loading").textContent = "Your browser could not start 3D graphics (WebGL)."
    return
  }
  scene.onFrame = onFrame
  scene.showcase(showcaseCars())
  $("loading").classList.add("done")
  show("lobby")
  const code = new URLSearchParams(location.search).get("room")
  if (code) {
    $("code").value = code.toUpperCase().slice(0, 5)
    if (prefs.name) $("join-form").requestSubmit()
    else {
      $("lobby-error").textContent = "Enter your name, then press Join."
      $("name").focus()
    }
  }
})()
