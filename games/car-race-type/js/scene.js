import * as THREE from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"

export const CARS = [
  { file: "race", name: "Formula" },
  { file: "race-future", name: "Future" },
  { file: "sedan-sports", name: "Sport" },
  { file: "hatchback-sports", name: "Hatch" },
]
export const LANE_COLORS = ["#f5b301", "#38bdf8", "#f472b6", "#a3e635", "#fb923c", "#c084fc", "#2dd4bf", "#f87171", "#facc15", "#60a5fa", "#e879f9", "#4ade80", "#fda4af", "#fcd34d", "#67e8f9", "#a78bfa", "#fdba74", "#86efac", "#f9a8d4", "#93c5fd"]
export const MAX_LANES = 20

const ASSETS = new URL("../assets/", import.meta.url).href
const LANE_W = 3
const TRACK_LEN = 240
const CAR_SCALE = 1.45
const PROP = 9 // racing kit tiles are 1 unit wide, scale them up to our road
const CRASH_TIME = 0.75
const GRANDSTAND_ROT = -Math.PI / 2
const DEBRIS = ["debris-tire", "debris-bumper", "debris-door", "debris-spoiler-a", "debris-plate-a"]

export async function createScene(canvas, onLoadProgress = () => {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" })
  const lowPower = (navigator.hardwareConcurrency || 4) <= 4 || matchMedia("(max-width: 640px)").matches
  renderer.setPixelRatio(Math.min(devicePixelRatio, lowPower ? 1.5 : 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05
  renderer.shadowMap.enabled = !lowPower
  renderer.shadowMap.type = THREE.PCFSoftShadowMap

  const scene = new THREE.Scene()
  scene.fog = new THREE.Fog(0xe8a46a, 90, 330)
  const camera = new THREE.PerspectiveCamera(58, 1, 0.1, 900)

  // Sky dome with a sunset gradient
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(600, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: { top: { value: new THREE.Color(0x1d2550) }, mid: { value: new THREE.Color(0x8a5a9e) }, bottom: { value: new THREE.Color(0xffb36b) } },
      vertexShader: "varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
      fragmentShader:
        "uniform vec3 top; uniform vec3 mid; uniform vec3 bottom; varying vec3 vP; void main(){ float h = vP.y; vec3 c = h > 0.18 ? mix(mid, top, smoothstep(0.18, 0.75, h)) : mix(bottom, mid, smoothstep(-0.05, 0.18, h)); gl_FragColor = vec4(c, 1.0); }",
    }),
  )
  scene.add(sky)

  // Low sun behind the finish line
  const sunDisc = new THREE.Mesh(new THREE.CircleGeometry(22, 48), new THREE.MeshBasicMaterial({ color: 0xffe2a8, fog: false }))
  sunDisc.position.set(-60, 38, 560)
  sunDisc.lookAt(0, 0, 0)
  scene.add(sunDisc)

  scene.add(new THREE.HemisphereLight(0xffe0c4, 0x3a5a2a, 1.1))
  const sun = new THREE.DirectionalLight(0xffd2a0, 2.4)
  sun.position.set(-30, 40, 60)
  sun.castShadow = true
  sun.shadow.mapSize.set(1024, 1024)
  Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20, near: 1, far: 140 })
  sun.shadow.bias = -0.0005
  scene.add(sun, sun.target)

  // Ground and road
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1400, 1400), new THREE.MeshStandardMaterial({ color: 0x4f7a3a, roughness: 1 }))
  ground.rotation.x = -Math.PI / 2
  ground.position.y = -0.02
  ground.receiveShadow = true
  scene.add(ground)


  // Models
  const loader = new GLTFLoader()
  const propNames = ["barrierWall", "grandStandCovered", "grandStand", "treeLarge", "treeSmall", "bannerTowerRed", "bannerTowerGreen", "flagCheckers", "lightPostModern", "tent", "pitsGarage", "billboard"]
  const files = [...CARS.map((c) => c.file), ...DEBRIS, ...propNames]
  let loaded = 0
  const models = {}
  await Promise.all(
    files.map((f) =>
      loader.loadAsync(ASSETS + f + ".glb").then((g) => {
        models[f] = g.scene
        onLoadProgress(++loaded / files.length)
      }),
    ),
  )
  for (const m of Object.values(models)) {
    m.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = false
        o.receiveShadow = true
      }
    })
  }


  // Track: road, barriers and props, rebuilt when the number of lanes changes
  let lanes = 0
  let ROAD_W = 0
  let wallX = 0
  let litLamps = 0
  const laneX = (lane) => (lane - (lanes - 1) / 2) * LANE_W
  const track = new THREE.Group()
  scene.add(track)
  const checkTex = new THREE.CanvasTexture(drawCheckers())
  checkTex.colorSpace = THREE.SRGBColorSpace
  checkTex.magFilter = THREE.NearestFilter
  const lamps = []
  function buildTrack(n) {
    n = Math.max(2, Math.min(MAX_LANES, n))
    if (n === lanes) return
    lanes = n
    ROAD_W = LANE_W * lanes + 2
    wallX = ROAD_W / 2 + 0.2
    track.traverse((o) => {
      if (o.material?.map?.userData?.road) o.material.map.dispose()
    })
    track.clear()
    lamps.length = 0
    const roadLen = TRACK_LEN + 220
    const roadTex = new THREE.CanvasTexture(drawRoad(lanes))
    roadTex.colorSpace = THREE.SRGBColorSpace
    roadTex.userData.road = true
    roadTex.wrapT = THREE.RepeatWrapping
    roadTex.repeat.set(1, roadLen / 24)
    roadTex.anisotropy = renderer.capabilities.getMaxAnisotropy()
    const road = new THREE.Mesh(new THREE.PlaneGeometry(ROAD_W, roadLen), new THREE.MeshStandardMaterial({ map: roadTex, roughness: 0.92 }))
    road.rotation.x = -Math.PI / 2
    road.position.set(0, 0, roadLen / 2 - 60)
    road.receiveShadow = true
    track.add(road)

    const startLine = new THREE.Mesh(new THREE.PlaneGeometry(LANE_W * lanes, 0.6), new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.8 }))
    startLine.rotation.x = -Math.PI / 2
    startLine.position.set(0, 0.012, 2.2)
    track.add(startLine)

    const finishLine = new THREE.Mesh(new THREE.PlaneGeometry(LANE_W * lanes, 2.4), new THREE.MeshStandardMaterial({ map: checkTex, roughness: 0.8 }))
    finishLine.rotation.x = -Math.PI / 2
    finishLine.position.set(0, 0.012, TRACK_LEN)
    track.add(finishLine)
    const prop = (name, x, z, rotY = 0, s = PROP, sy = s) => {
      const m = models[name].clone()
      m.scale.set(s, sy, s)
      m.position.set(x, 0, z)
      m.rotation.y = rotY
      track.add(m)
      return m
    }

    // Barriers along both sides (the wall model is 1 unit long on X)
    const box = new THREE.Box3()
    // Places a prop beside the road: its inner edge sits gap units past the wall, centred on z.
    const place = (name, side, z, { s = PROP, rot = 0, gap = 1 } = {}) => {
      const m = models[name].clone()
      m.scale.setScalar(s)
      m.rotation.y = rot
      m.updateMatrixWorld(true)
      box.setFromObject(m)
      m.position.x = side * (wallX + gap) - (side > 0 ? box.min.x : box.max.x)
      m.position.z = z - (box.min.z + box.max.z) / 2
      track.add(m)
      return m
    }
    for (let z = -60; z < TRACK_LEN + 150; z += PROP) {
      prop("barrierWall", -wallX, z + PROP, Math.PI / 2)
      prop("barrierWall", wallX, z, -Math.PI / 2)
    }

    // Right side: grandstands facing the track
    for (let z = -30; z < TRACK_LEN + 80; z += 14) place(z % 28 === 0 ? "grandStandCovered" : "grandStand", 1, z, { s: 7, rot: GRANDSTAND_ROT, gap: 2.5 })
    // Left side: pit garages, banner towers, light posts
    for (let z = -30; z < TRACK_LEN + 120; z += 10) place("pitsGarage", -1, z, { s: 5, rot: Math.PI / 2, gap: 3 })
    for (let z = 10; z < TRACK_LEN + 60; z += 60) {
      place(z % 120 === 10 ? "bannerTowerRed" : "bannerTowerGreen", -1, z + 30, { s: 5, gap: 0.6 })
      place("lightPostModern", 1, z, { s: 6, gap: 0.6 })
    }
    const rand = mulberry32(7)
    for (let i = 0; i < 140; i++) {
      const side = rand() < 0.5 ? -1 : 1
      const x = side * (ROAD_W / 2 + 22 + rand() * 90)
      const z = -60 + rand() * (TRACK_LEN + 260)
      prop(rand() < 0.6 ? "treeLarge" : "treeSmall", x, z, rand() * 6, 7 + rand() * 6)
    }
    for (let z = 40; z < TRACK_LEN; z += 70) place("billboard", -1, z, { s: 7, rot: Math.PI / 2, gap: 12 })

    // Start gantry with our own light bar
    // built from boxes so the posts stay thin however wide the road is
    const gantryMat = new THREE.MeshStandardMaterial({ color: 0x3a3d45, roughness: 0.55, metalness: 0.3 })
    for (const s of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.5, 8.6, 0.5), gantryMat)
      post.position.set(s * (wallX + 0.5), 4.3, 6.9)
      post.castShadow = true
      track.add(post)
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(2 * wallX + 1.5, 0.7, 0.5), gantryMat)
    beam.position.set(0, 8.4, 6.9)
    beam.castShadow = true
    track.add(beam)
    const lightBar = new THREE.Group()
    lightBar.position.set(0, 7.4, 6.5)
    const lampGeo = new THREE.CircleGeometry(0.42, 24)
    const housing = new THREE.Mesh(new THREE.BoxGeometry(5.2, 1.4, 0.3), new THREE.MeshStandardMaterial({ color: 0x15151a, roughness: 0.6 }))
    lightBar.add(housing)
    for (let i = 0; i < 4; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: 0x2a0b0b, toneMapped: false })
      const lamp = new THREE.Mesh(lampGeo, mat)
      lamp.position.set(-1.8 + i * 1.2, 0, -0.16)
      lamp.rotation.y = Math.PI
      lightBar.add(lamp)
      lamps.push(mat)
    }
    track.add(lightBar)

    // Finish arch: checkered flags and towers
    for (const s of [-1, 1]) {
      prop("bannerTowerRed", s * (wallX + 0.6) - (s > 0 ? 0 : 3.5), TRACK_LEN + 2, 0, 9)
      prop("flagCheckers", s * (ROAD_W / 2 - 0.6), TRACK_LEN - 1, s > 0 ? Math.PI : 0, 5)
    }
    const finishBanner = new THREE.Mesh(new THREE.BoxGeometry(ROAD_W + 1.5, 1.6, 0.25), new THREE.MeshStandardMaterial({ map: checkTex, roughness: 0.7 }))
    finishBanner.position.set(0, 9.5, TRACK_LEN)
    track.add(finishBanner)
    for (const s of [-1, 1]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 10.3, 10), new THREE.MeshStandardMaterial({ color: 0xdddddd }))
      pole.position.set(s * (ROAD_W / 2 + 0.75), 5.15, TRACK_LEN)
      track.add(pole)
    }
    api.setLights(litLamps)
  }

  // Particles: sparks and smoke
  const sparks = makeSparks(320)
  scene.add(sparks.points)
  const smoke = makeSmoke(scene, 24)

  // Debris pool
  const debris = []

  // Racers
  const racers = new Map()
  let focusId = null
  let mode = "lobby"
  let shake = 0
  let orbit = 0
  const camPos = new THREE.Vector3(0, 6, -16)
  const camLook = new THREE.Vector3(0, 1, 10)

  function buildCar(r) {
    const src = models[CARS[r.car]?.file || CARS[0].file]
    const body = src.clone(true)
    if (r.ghost) {
      body.traverse((o) => {
        if (o.isMesh) {
          o.material = o.material.clone()
          o.material.transparent = true
          o.material.opacity = 0.35
          o.material.depthWrite = false
        }
      })
    }
    body.traverse((o) => {
      if (o.isMesh) o.castShadow = !r.ghost
    })
    body.scale.setScalar(CAR_SCALE)
    const wheels = []
    body.traverse((o) => {
      if (o.name && o.name.startsWith("wheel")) wheels.push(o)
    })
    const group = new THREE.Group()
    group.add(body)
    group.add(makeLabel(r.name, LANE_COLORS[r.lane], r.you))
    group.position.set(laneX(r.lane), 0, 0)
    scene.add(group)
    return { ...r, group, body, wheels, z: 0, target: 0, speed: 0, crashT: -1, crashDir: 1, crashed: false, finished: false, coast: 0 }
  }

  function clearRacers() {
    for (const r of racers.values()) scene.remove(r.group)
    racers.clear()
  }

  function spawnDebris(x, z, dir) {
    for (let i = 0; i < 2; i++) {
      const name = DEBRIS[Math.floor(Math.random() * DEBRIS.length)]
      const m = models[name].clone()
      m.scale.setScalar(CAR_SCALE * 0.9)
      m.position.set(x + dir * 0.8, 0.6, z + 0.5)
      scene.add(m)
      debris.push({
        m,
        v: new THREE.Vector3(dir * (2 + Math.random() * 3), 4 + Math.random() * 3, 2 + Math.random() * 4),
        spin: new THREE.Vector3(Math.random() * 10, Math.random() * 10, Math.random() * 10),
        life: 2.2,
      })
    }
  }

  const api = {
    setRacers(list, youId) {
      clearRacers()
      buildTrack(Math.max(list.length, ...list.map((r) => r.lane + 1)))
      for (const r of list) racers.set(r.id, buildCar(r))
      focusId = youId && racers.has(youId) ? youId : list[0]?.id
    },
    setProgress(id, frac, crashed) {
      const r = racers.get(id)
      if (!r) return
      r.target = Math.max(r.target, Math.min(1, frac) * TRACK_LEN)
      if (crashed && !r.crashed && r.crashT < 0) api.crash(id)
      r.crashed = crashed
    },
    crash(id) {
      const r = racers.get(id)
      if (!r || r.crashT >= 0) return
      r.crashT = 0
      r.crashDir = r.lane < (lanes - 1) / 2 ? -1 : 1
      const x = laneX(r.lane) + r.crashDir * 1.4
      sparks.burst(new THREE.Vector3(x, 0.7, r.z + 1), 60, r.crashDir)
      smoke.puff(new THREE.Vector3(laneX(r.lane), 0.6, r.z))
      if (!r.ghost) spawnDebris(laneX(r.lane), r.z, r.crashDir)
      if (id === focusId) shake = 0.6
    },
    finish(id) {
      const r = racers.get(id)
      if (!r || r.finished) return
      r.finished = true
      r.target = TRACK_LEN
      r.coast = Math.max(r.speed, 18)
      for (const c of [0xf5b301, 0x3ddc84, 0xffffff]) sparks.burst(new THREE.Vector3(laneX(r.lane), 2.5, TRACK_LEN), 40, 0, c)
    },
    setLights(n) {
      litLamps = n
      lamps.forEach((m, i) => {
        const green = n >= 4
        const on = green || i < n
        m.color.set(green ? 0x2bff6a : on ? 0xff2a2a : 0x2a0b0b)
      })
    },
    setMode(m) {
      mode = m
      if (m === "lobby") clearRacers()
    },
    get trackLength() {
      return TRACK_LEN
    },
  }
  buildTrack(4)
  api.setLights(0)

  // Preview cars on the grid while in the lobby
  api.showcase = (cars) => {
    clearRacers()
    buildTrack(cars.length)
    cars.forEach((car, lane) => racers.set("show" + lane, buildCar({ id: "show" + lane, lane, car, name: CARS[car].name, you: false })))
    for (const r of racers.values()) r.showLabel = false
  }

  // Loop
  const clock = new THREE.Clock()
  const tmp = new THREE.Vector3()
  function resize() {
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (canvas.width !== Math.floor(w * renderer.getPixelRatio()) || canvas.height !== Math.floor(h * renderer.getPixelRatio())) {
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }
  }

  function frame() {
    const raw = clock.getDelta()
    const dt = Math.min(raw, 0.05)
    resize()
    api.onFrame?.(Math.min(raw, 0.5))

    for (const r of racers.values()) {
      const prevZ = r.z
      if (r.finished && r.z >= TRACK_LEN - 0.5) {
        r.coast = Math.max(0, r.coast - 14 * dt)
        r.z += r.coast * dt
      } else {
        r.z += (r.target - r.z) * Math.min(1, dt * 6)
      }
      const inst = (r.z - prevZ) / Math.max(dt, 1e-4)
      r.speed += (inst - r.speed) * Math.min(1, dt * 5)
      for (const w of r.wheels) w.rotation.x += (r.speed / 0.3 / CAR_SCALE) * dt

      let x = laneX(r.lane)
      let yaw = 0
      let y = 0
      let roll = 0
      if (r.crashT >= 0) {
        r.crashT += dt
        const t = Math.min(1, r.crashT / CRASH_TIME)
        const hit = Math.sin(Math.PI * t)
        x += r.crashDir * 1.25 * hit
        yaw = r.crashDir * 0.55 * Math.sin(Math.PI * t) * (1 - t * 0.4)
        y = Math.abs(Math.sin(t * Math.PI * 3)) * 0.25 * (1 - t)
        roll = -r.crashDir * 0.12 * hit
        if (t >= 1) r.crashT = -1
      } else if (mode === "race") {
        // slight weave at speed so cars feel alive
        yaw = Math.sin(performance.now() / 380 + r.lane) * Math.min(r.speed, 30) * 0.0016
      }
      r.group.position.set(x, y, r.z)
      r.group.children[1].visible = r.showLabel !== false && !(mode === "race" && r.id === focusId)
      r.body.rotation.set(0, yaw, roll)
    }

    // Debris physics
    for (let i = debris.length - 1; i >= 0; i--) {
      const d = debris[i]
      d.life -= dt
      d.v.y -= 18 * dt
      d.m.position.addScaledVector(d.v, dt)
      d.m.rotation.x += d.spin.x * dt
      d.m.rotation.y += d.spin.y * dt
      d.m.rotation.z += d.spin.z * dt
      if (d.m.position.y < 0.15) {
        d.m.position.y = 0.15
        d.v.y *= -0.35
        d.v.x *= 0.6
        d.v.z *= 0.6
        d.spin.multiplyScalar(0.6)
      }
      if (d.life <= 0) {
        scene.remove(d.m)
        debris.splice(i, 1)
      }
    }
    sparks.update(dt)
    smoke.update(dt)

    // Camera
    const focus = racers.get(focusId)
    if (mode === "race" && focus) {
      const fx = focus.group.position.x
      const fz = focus.group.position.z
      tmp.set(fx * 0.55, 5.4, fz - 10)
      camPos.lerp(tmp, Math.min(1, dt * 4))
      camLook.lerp(tmp.set(fx * 0.25, -1.2, fz + 9), Math.min(1, dt * 6))
      const fov = 58 + Math.min(focus.speed, 45) * 0.28
      camera.fov += (fov - camera.fov) * Math.min(1, dt * 3)
      camera.updateProjectionMatrix()
    } else if (mode === "results") {
      orbit += dt * 0.12
      tmp.set(Math.sin(orbit) * 18, 6, TRACK_LEN + 18 + Math.cos(orbit) * 10)
      camPos.lerp(tmp, Math.min(1, dt * 1.5))
      camLook.lerp(tmp.set(0, 1.5, TRACK_LEN + 8), Math.min(1, dt * 2))
    } else {
      orbit += dt * 0.09
      // swing in front of the grid, inside the walls and under the gantry
      tmp.set(Math.sin(orbit) * Math.min(7, wallX - 1), 3 + Math.sin(orbit * 0.7) * 0.6, 10 + Math.cos(orbit) * 5)
      camPos.lerp(tmp, Math.min(1, dt * 2))
      camLook.lerp(tmp.set(0, 0.8, 0), Math.min(1, dt * 2))
      if (Math.abs(camera.fov - 52) > 0.1) {
        camera.fov += (52 - camera.fov) * Math.min(1, dt * 3)
        camera.updateProjectionMatrix()
      }
    }
    camera.position.copy(camPos)
    if (shake > 0) {
      shake = Math.max(0, shake - dt)
      const s = shake * 0.5
      camera.position.x += (Math.random() - 0.5) * s
      camera.position.y += (Math.random() - 0.5) * s
    }
    camera.lookAt(camLook)

    // Keep the shadow box around the camera target
    sun.position.set(camLook.x - 30, 40, camLook.z + 30)
    sun.target.position.set(camLook.x, 0, camLook.z)

    renderer.render(scene, camera)
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  return api
}

function drawRoad(lanes) {
  const ROAD_W = LANE_W * lanes + 2
  const c = document.createElement("canvas")
  c.width = lanes > 5 ? 1024 : 512
  c.height = 1024
  const g = c.getContext("2d")
  g.fillStyle = "#34363b"
  g.fillRect(0, 0, c.width, c.height)
  const rnd = mulberry32(3)
  for (let i = 0; i < c.width * 18; i++) {
    const v = 40 + rnd() * 40
    g.fillStyle = `rgba(${v},${v},${v + 4},${0.25 + rnd() * 0.3})`
    g.fillRect(rnd() * c.width, rnd() * c.height, 1 + rnd() * 2, 1 + rnd() * 2)
  }
  const px = c.width / ROAD_W
  const edge = 1 * px
  g.fillStyle = "#f4f4f4"
  g.fillRect(edge - 6, 0, 6, c.height)
  g.fillRect(c.width - edge, 0, 6, c.height)
  // red and white curbs
  for (let y = 0; y < c.height; y += 64) {
    g.fillStyle = (y / 64) % 2 ? "#d9d9d9" : "#c8302f"
    g.fillRect(0, y, edge - 10, 64)
    g.fillRect(c.width - edge + 10, y, edge - 10, 64)
  }
  g.fillStyle = "rgba(255,255,255,0.85)"
  for (let l = 1; l < lanes; l++) {
    const x = edge + l * LANE_W * px
    for (let y = 0; y < c.height; y += 128) g.fillRect(x - 3, y, 6, 70)
  }
  // tyre marks
  g.strokeStyle = "rgba(10,10,10,0.18)"
  g.lineWidth = 5
  for (let l = 0; l < lanes; l++) {
    const x = edge + (l + 0.5) * LANE_W * px
    for (const o of [-18, 18]) {
      g.beginPath()
      g.moveTo(x + o, 0)
      g.lineTo(x + o + (rnd() - 0.5) * 6, c.height)
      g.stroke()
    }
  }
  return c
}

function drawCheckers() {
  const c = document.createElement("canvas")
  c.width = 256
  c.height = 32
  const g = c.getContext("2d")
  const s = 16
  for (let x = 0; x < c.width; x += s) for (let y = 0; y < c.height; y += s) {
    g.fillStyle = (x / s + y / s) % 2 ? "#111" : "#f5f5f5"
    g.fillRect(x, y, s, s)
  }
  return c
}

function makeLabel(text, color, you) {
  const c = document.createElement("canvas")
  c.width = 512
  c.height = 128
  const g = c.getContext("2d")
  g.font = "600 52px Inter, system-ui, sans-serif"
  const label = you ? `${text} (you)` : text
  const w = Math.min(500, g.measureText(label).width + 90)
  const x = (512 - w) / 2
  g.fillStyle = "rgba(10,10,10,0.72)"
  g.beginPath()
  g.roundRect(x, 24, w, 80, 40)
  g.fill()
  g.fillStyle = color
  g.beginPath()
  g.arc(x + 42, 64, 13, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = "#fff"
  g.textBaseline = "middle"
  g.fillText(label, x + 66, 66, w - 80)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, fog: false }))
  sprite.scale.set(2.4, 0.6, 1)
  sprite.position.set(0, 2.2, 0)
  sprite.renderOrder = 10
  return sprite
}

function makeSparks(max) {
  const geo = new THREE.BufferGeometry()
  const pos = new Float32Array(max * 3)
  const col = new Float32Array(max * 3)
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3))
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3))
  const dot = document.createElement("canvas")
  dot.width = dot.height = 32
  const dg = dot.getContext("2d")
  const grad = dg.createRadialGradient(16, 16, 0, 16, 16, 16)
  grad.addColorStop(0, "rgba(255,255,255,1)")
  grad.addColorStop(0.4, "rgba(255,255,255,0.6)")
  grad.addColorStop(1, "rgba(255,255,255,0)")
  dg.fillStyle = grad
  dg.fillRect(0, 0, 32, 32)
  const mat = new THREE.PointsMaterial({ size: 0.35, map: new THREE.CanvasTexture(dot), vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })
  const points = new THREE.Points(geo, mat)
  points.frustumCulled = false
  const parts = Array.from({ length: max }, () => ({ life: 0, v: new THREE.Vector3(), c: new THREE.Color() }))
  let next = 0
  for (let i = 0; i < max; i++) pos[i * 3 + 1] = -100
  return {
    points,
    burst(at, n, dir, color = 0xffa53a) {
      for (let i = 0; i < n; i++) {
        const p = parts[next]
        const k = next * 3
        next = (next + 1) % max
        p.life = 0.5 + Math.random() * 0.6
        p.v.set((dir || (Math.random() - 0.5) * 2) * (-2 - Math.random() * 6) + (Math.random() - 0.5) * 4, 2 + Math.random() * 7, (Math.random() - 0.3) * 8)
        p.c.set(color).offsetHSL((Math.random() - 0.5) * 0.04, 0, (Math.random() - 0.5) * 0.15)
        pos[k] = at.x
        pos[k + 1] = at.y
        pos[k + 2] = at.z
      }
    },
    update(dt) {
      for (let i = 0; i < max; i++) {
        const p = parts[i]
        const k = i * 3
        if (p.life <= 0) {
          pos[k + 1] = -100
          continue
        }
        p.life -= dt
        p.v.y -= 14 * dt
        pos[k] += p.v.x * dt
        pos[k + 1] = Math.max(0.05, pos[k + 1] + p.v.y * dt)
        pos[k + 2] += p.v.z * dt
        const f = Math.max(0, Math.min(1, p.life * 2))
        col[k] = p.c.r * f
        col[k + 1] = p.c.g * f
        col[k + 2] = p.c.b * f
      }
      geo.attributes.position.needsUpdate = true
      geo.attributes.color.needsUpdate = true
    },
  }
}

function makeSmoke(scene, max) {
  const c = document.createElement("canvas")
  c.width = c.height = 64
  const g = c.getContext("2d")
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32)
  grad.addColorStop(0, "rgba(200,200,200,0.9)")
  grad.addColorStop(1, "rgba(200,200,200,0)")
  g.fillStyle = grad
  g.fillRect(0, 0, 64, 64)
  const tex = new THREE.CanvasTexture(c)
  const pool = Array.from({ length: max }, () => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0 }))
    s.visible = false
    scene.add(s)
    return { s, life: 0, v: new THREE.Vector3() }
  })
  let next = 0
  return {
    puff(at) {
      for (let i = 0; i < 6; i++) {
        const p = pool[next]
        next = (next + 1) % max
        p.life = 1
        p.s.visible = true
        p.s.position.copy(at).add(new THREE.Vector3((Math.random() - 0.5) * 1.5, Math.random() * 0.5, (Math.random() - 0.5) * 1.5))
        p.v.set((Math.random() - 0.5) * 1.2, 1 + Math.random(), (Math.random() - 0.5) * 1.2)
      }
    },
    update(dt) {
      for (const p of pool) {
        if (p.life <= 0) continue
        p.life -= dt * 0.8
        p.s.position.addScaledVector(p.v, dt)
        const k = 1 - p.life
        p.s.scale.setScalar(1 + k * 3)
        p.s.material.opacity = Math.max(0, p.life) * 0.55
        if (p.life <= 0) p.s.visible = false
      }
    },
  }
}

function mulberry32(a) {
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
