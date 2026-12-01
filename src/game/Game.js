// @ts-nocheck
import * as THREE from 'three'
import { skyEnvironment } from './Reflections.js'
import { SpotLight, Object3D } from 'three'
import * as CANNON from 'cannon-es'
import { Car } from './Car.js'
import { buildTrack } from './TrackBuilder.js'
import { getTrack } from './tracks/index.js'
import { Input } from './Input.js'
import { AudioEngine } from './AudioEngine.js'
import { Environment } from './Environment.js'
import { formatTime } from './format.js'
import { RaceMixin } from './RaceMixin.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { Garage } from './Garage.js'
import { Effects } from './Effects.js'
import { loadCarHdri, setRealCarEnv, showRealCar, updateRealSteer, preloadRealCars } from './RealCar.js'
import { SURFACE_SYSTEM } from './surfaces.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'


// v2.7: física a paso FIJO con acumulador. Cada paso aplica controles y fuerzas una sola vez y el
// render interpola entre los dos últimos pasos (ver Car.savePrev/control/renderPose).
const PHYS_STEP = 1 / 120
const MAX_SUBSTEPS = 6 // 50 ms de simulación por fotograma como mucho (si el equipo no llega, cámara lenta, nunca espiral)
const HOLD = { throttle: 0, brake: 0, steer: 0, handbrake: true }

function bestKey(trackId) {
  return `cochesai-best-${trackId}`
}

export class Game {
  constructor(root, ui) {
    this.root = root
    this.ui = ui
    this.input = new Input()
    this.audio = new AudioEngine()
    this.timeOfDay = localStorage.getItem('cochesai-tod') === 'day' ? 'day' : 'night'
    this.state = 'menu' // menu | countdown | racing | paused | finished
    this.cameraMode = 'chase' // chase (por defecto, detrás del coche) | hood | cockpit
    this.track = null
    this.car = null
    this.world = null
    this.clock = new THREE.Clock(false)
    this.lap = 1
    this.totalLaps = 3
    this.lapStart = 0
    this.bestLap = null
    this.currentLapTime = 0
    this._progress = 0
    this._lastProgress = 0
    this._crossed = false
    this._raf = 0
    this._countdown = 3
    this._countAcc = 0

    this._setupRenderer()
    this._setupSceneBasics()
    this._bindUI()
  }

  _setupRenderer() {
    // iOS/iPadOS (all browsers there are WebKit): smaller pixel ratio + cheaper shadows.
    const ua = navigator.userAgent || ''
    this.isIOS = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
    this.quality = this._storedQuality()
    this._prMax = this._prCap()
    this._pr = this._prMax
    this._perf = { t: 0, frames: 0 }
    this._slowWindows = 0
    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
    })
    this.renderer.setPixelRatio(this._pr)
    this.renderer.setSize(window.innerWidth, window.innerHeight)
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.0
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = this.isIOS ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap
    this.renderer.domElement.className = 'game-canvas'
    this.root.appendChild(this.renderer.domElement)

    this.camera = new THREE.PerspectiveCamera(70, 1, 0.1, 600)
    window.addEventListener('resize', this._onResize)
    window.visualViewport?.addEventListener('resize', this._onResize)
    this._onResize()
  }

  _setupSceneBasics() {
    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0x05070c)
    this.scene.fog = new THREE.FogExp2(0x05070c, 0.012)

    this.hemi = new THREE.HemisphereLight(0x6a7aaa, 0x0a0c10, 0.45)
    this.scene.add(this.hemi)
    this.sun = new THREE.DirectionalLight(0xffc8a0, 0.55)
    this.sun.position.set(-40, 60, 20)
    this.sun.castShadow = this.quality !== 'baja' // (2.6 web ea29bbb) en 'baja' no se crean sombras para apagarlas después
    this.sun.shadow.mapSize.set(1024, 1024)
    this.sun.shadow.camera.near = 1
    this.sun.shadow.camera.far = 200
    this.sun.shadow.camera.left = -60
    this.sun.shadow.camera.right = 60
    this.sun.shadow.camera.top = 60
    this.sun.shadow.camera.bottom = -60
    this.scene.add(this.sun)
    this.scene.add(this.sun.target)

    this.ambient = new THREE.AmbientLight(0x203040, 0.35)
    this.scene.add(this.ambient)

    // Two real lamps. More than that recompiles every material and drops phones.
    this._lampLights = []
    this._lampTargets = []
    for (let i = 0; i < 2; i++) {
      const spot = new SpotLight(0xffc48a, 0, 30, Math.PI / 3.1, 0.45, 1)
      spot.castShadow = false
      const target = new Object3D()
      this.scene.add(spot, target)
      spot.target = target
      this._lampLights.push(spot)
      this._lampTargets.push(target)
    }
    this._lampRank = []

    this.env = new Environment(this.scene)
    // v2: environment reflections for metallic paint / clearcoat (PMREM of a procedural room)
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    this.envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    pmrem.dispose()
    this.scene.environment = this.envMap
    this.scene.environmentIntensity = 0.4
    this.garage = new Garage(this)
    preloadRealCars()
    loadCarHdri(this.renderer).then(() => setRealCarEnv(this.timeOfDay !== 'day')).catch((e) => console.warn('[realista] HDRI', e?.message || e))
    // Wider shadow camera so day shadows look good on track
    const sm = this.quality === 'alta' && !this.isIOS ? 2048 : 1024 // el tamaño sale de la calidad guardada
    this.sun.shadow.mapSize.set(sm, sm)
    this.sun.shadow.camera.left = -90
    this.sun.shadow.camera.right = 90
    this.sun.shadow.camera.top = 90
    this.sun.shadow.camera.bottom = -90
    this.sun.shadow.bias = -0.0002
  }

  _bindUI() {
    this.input.onToggleCamera = () => {
      // persecución → capó → cabina → persecución
      this.cameraMode = this.cameraMode === 'chase' ? 'hood' : this.cameraMode === 'hood' ? 'cockpit' : 'chase'
      this.ui.setCameraLabel(this.cameraMode)
    }
    const flipSurfaces = () => {
      SURFACE_SYSTEM.enabled = !SURFACE_SYSTEM.enabled
      try { localStorage.setItem('cochesai-superficies', SURFACE_SYSTEM.enabled ? 'si' : 'no') } catch { /* modo privado */ }
      this.ui.setSurfaces(SURFACE_SYSTEM.enabled)
      this._aiSurfaceGrip?.(true)
    }
    this.input.onToggleSurfaces = flipSurfaces
    this.ui.onToggleSurfaces = flipSurfaces
    this.ui.setSurfaces(SURFACE_SYSTEM.enabled)
    this.input.onPause = () => {
      if (this.state === 'racing') this.pause()
      else if (this.state === 'paused') this.resume()
    }
    this.input.onMute = () => {
      const muted = this.audio.toggleMute()
      this.ui.setMute(muted)
    }
    this.ui.onToggleMusic = async () => {
      await this.audio.ensure()
      const on = this.audio.music.toggle()
      this.ui.setMusic(on)
      if (on && this.state === 'menu') this.audio.music.playLoop('menu_garaje', 0.6)
    }
    // iOS/Chrome autoplay: create the AudioContext and start the menu loop on the first gesture
    const GESTURES = ['pointerdown', 'touchend', 'click', 'keydown']
    const firstGesture = () => {
      this.audio.ensure().then(() => {
        const ctx = this.audio.ctx
        if (!ctx) return
        if (ctx.state !== 'running') ctx.resume?.().catch(() => {})
        this.audio.music.unlock()
        if (this.state === 'menu') this.audio.music.playLoop('menu_garaje', 1.5)
        if (ctx.state === 'running') for (const ev of GESTURES) document.removeEventListener(ev, firstGesture, true)
      }).catch(() => {})
    }
    for (const ev of GESTURES) document.addEventListener(ev, firstGesture, true)
    this._clearGesture = () => {
      for (const ev of GESTURES) document.removeEventListener(ev, firstGesture, true)
    }
    // UI sounds: menu clicks + garage confirm
    this.ui.el.addEventListener('click', (e) => {
      const b = e.target.closest?.('button')
      if (!b || !this.audio.music.ready) return
      if (b.id === 'gar-close') this.audio.music.ui('ui_confirmar')
      else if (b.id !== 'gar-rev') this.audio.music.ui('ui_click')
    }, true)

    this.ui.onStartTrack = async (trackId, opts) => {
      await this.audio.ensure()
      this.startTrack(trackId, opts)
    }
    this.ui.onGarage = () => this.garage.show()
    this.ui.onResume = () => this.resume()
    this.ui.onExitToMenu = () => this.exitToMenu()
    this.ui.onToggleCamera = () => this.input.onToggleCamera()
    this.ui.setCameraLabel(this.cameraMode)
    this.ui.onToggleMute = () => this.input.onMute()
    this.ui.onPause = () => this.input.onPause()
    this.ui.onRecover = () => this.recoverCar()
    this.ui.onRestartRace = () => this.restartRace()
    this.input.onRecover = () => this.recoverCar()
    this.ui.onTimeOfDay = (mode) => {
      this.timeOfDay = mode === 'day' ? 'day' : 'night'
      localStorage.setItem('cochesai-tod', this.timeOfDay)
      this.ui.setTimeOfDay(this.timeOfDay)
    }
    this.ui.onQuality = (q) => this.setQuality(q)
    this.ui.setQuality(this.quality)
    this.ui.bindTouch(this.input)
    // Background/lock screen: never leave the engine droning
    document.addEventListener('visibilitychange', () => {
      this.audio.setHidden(document.hidden)
      if (document.hidden && this.state === 'racing' && !this.net) this.pause?.()
    })
    this.ui.setTimeOfDay(this.timeOfDay)
  }

  startTrack(trackId, opts = {}) {
    this.cleanupRace()
    this._lastOpts = opts
    const def = getTrack(trackId)
    this.world = new CANNON.World({
      gravity: new CANNON.Vec3(0, -9.82, 0),
    })
    this.world.broadphase = new CANNON.SAPBroadphase(this.world)
    this.world.allowSleep = false
    this.world.defaultContactMaterial.friction = 0.05
    this.world.defaultContactMaterial.restitution = 0.02
    this.world.defaultContactMaterial.contactEquationStiffness = 1e7
    this.world.defaultContactMaterial.contactEquationRelaxation = 3
    this.world.solver.iterations = 12

    const groundMaterial = new CANNON.Material('pekar-ground')
    const barrierMaterial = new CANNON.Material('pekar-barrier')
    const chassisMaterial = new CANNON.Material('pekar-chassis')
    this.world._pekarGroundMat = groundMaterial
    this.world._pekarBarrierMat = barrierMaterial
    // Barriers: almost no friction so the car slides off instead of wedging
    this.world.addContactMaterial(new CANNON.ContactMaterial(chassisMaterial, barrierMaterial, {
      friction: 0.0,
      restitution: 0.0,
      contactEquationStiffness: 5e6,
      contactEquationRelaxation: 4,
    }))
    this.world.addContactMaterial(new CANNON.ContactMaterial(chassisMaterial, groundMaterial, {
      friction: 0.02,
      restitution: 0,
      contactEquationStiffness: 1e7,
      contactEquationRelaxation: 3,
    }))
    this._trackId = trackId
    this._acc = 0
    this._camSnap = 8
    this._stuckTime = 0
    this._airTime = 0
    this._lastMovePos = null
    this._checkpointIndex = 0

    const trackDef = { ...def, timeOfDay: this.timeOfDay }
    this._applyLighting(this.timeOfDay)
    this.track = buildTrack(this.world, this.scene, trackDef)
    this._chassisMat = chassisMaterial
    this.world.addContactMaterial(new CANNON.ContactMaterial(chassisMaterial, chassisMaterial, { friction: 0.05, restitution: 0.15 }))
    this._setupRacers(opts)
    try { this.fx?.dispose(); this.fx = new Effects(this) } catch (e) { console.warn('[realista] efectos', e); this.fx = null }
    this.totalLaps = opts.laps || this.track.laps
    this.lap = 1
    this.bestLap = Number(localStorage.getItem(bestKey(def.id))) || null
    this.currentLapTime = 0
    this._progress = 0
    this._lastProgress = 0
    this._crossed = false

    this.ui.showHud(true)
    this.ui.showMenu(false)
    this.ui.updateHud({
      lap: this.lap,
      totalLaps: this.totalLaps,
      current: 0,
      best: this.bestLap,
      speed: 0,
    })
    this.ui.drawMinimap(this.track.path, null)

    if (this.quality === 'baja') this._applyQualityToCars()
    this.input.bind()
    // Compila shaders y sube texturas YA, antes de la cuenta atrás: si no, el primer fotograma de
    // la carrera congela la página (segundos en móviles lentos o sin GPU) justo encima del «¡YA!»
    // y en red un coche salía 2-3 s tarde. Así el coste cae dentro del margen de carga.
    try { this.renderer.compile(this.scene, this.camera); this._updateCamera?.(); this._render() } catch (e) { console.warn('precompilación', e) }
    this.state = 'countdown'
    this._countdown = 3
    // Net races: everyone's countdown ends at the host's startAt (elapsed 3.8 s = green)
    this._countStartedAt = opts.startAt != null && this.net ? opts.startAt - (this.net.isHost ? 0 : this.net.clockOffset) - 3800 : performance.now()
    this._raceT0 = opts.startAt != null ? opts.startAt : null
    this._countShown = 3
    this.ui.showCountdown('3')
    // Music: fade the menu loop, preload this track's race loop, and schedule the countdown
    // jingle so its "¡YA!" hit (2.4 s into the file) lands with the on-screen "¡YA!" (elapsed 3.0 s);
    // the physical start stays at 3.8 s
    const mu = this.audio.music
    mu.stopShots(); mu.setDuck(1); mu.stopLoop(1.0)
    mu.load('carrera_' + trackId).catch(() => {})
    this._musicCountdown = mu.countdown(this._countStartedAt + 3000)
    if (!this._musicCountdown) this.audio.beep(520, 0.1)
    this.clock.start()
    if (!this._raf) this._loop()
  }

  /** Adaptive resolution: drop the pixel ratio when frames are slow, restore it when fast. */
  _adaptResolution(rawDt) {
    if (this.state !== 'racing' || !(rawDt > 0) || rawDt > 0.5) return
    const p = this._perf
    p.t += rawDt; p.frames++
    if (p.t < 1.5) return
    const avg = p.t / p.frames
    p.t = 0; p.frames = 0
    let pr = this._pr
    const cap = this._prCap()
    if (avg > 1 / 40 && pr > Math.min(0.75, cap)) pr = Math.max(Math.min(0.75, cap), pr - 0.15)
    else if (avg < 1 / 55 && pr < cap) pr = Math.min(cap, pr + 0.1)
    if (pr !== this._pr) {
      this._pr = pr
      this.renderer.setPixelRatio(pr)
      this.renderer.setSize(window.innerWidth, window.innerHeight)
    }
  }

  _bloomWanted() {
    const q = localStorage.getItem('cochesai-bloom')
    if (q === 'no') return false
    if (q === 'si') return true
    return !this.isIOS && this.quality === 'alta'
  }

  _render() {
    this._syncWorldLights()
    if (!this._bloomWanted()) { this.renderer.render(this.scene, this.camera); return }
    if (!this.composer) {
      const size = this.renderer.getDrawingBufferSize(new THREE.Vector2())
      const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType })
      this.composer = new EffectComposer(this.renderer, rt)
      this.composer.addPass(new RenderPass(this.scene, this.camera))
      this.bloomPass = new UnrealBloomPass(new THREE.Vector2(size.x / 2, size.y / 2), 0.3, 0.4, 0.9)
      this.composer.addPass(this.bloomPass)
      this.composer.addPass(new OutputPass())
      this._composerSize = ''
    }
    const w = window.innerWidth, h = window.innerHeight, key = w + 'x' + h + '@' + this.renderer.getPixelRatio()
    if (key !== this._composerSize) { this._composerSize = key; this.composer.setPixelRatio(this.renderer.getPixelRatio()); this.composer.setSize(w, h) }
    const night = this.timeOfDay !== 'day'
    this.bloomPass.strength = night ? (this.cameraMode !== 'chase' ? 0.3 : 0.55) : 0.22
    this.bloomPass.threshold = night ? 0.75 : 0.92
    this.composer.render()
  }

  _applyLighting(mode) {
    setRealCarEnv(mode !== 'day')
    this.env?.apply(mode)
    if (mode === 'day') {
      this.scene.background = new THREE.Color(0x9ec8f0)
      this.scene.fog = new THREE.Fog(0xc8e0f5, 120, 420)
      this.hemi.color.set(0xf0f7ff)
      this.hemi.groundColor.set(0xc2a882)
      this.hemi.intensity = 0.95
      this.sun.intensity = 2.0
      this.sun.color.set(0xfff3d6)
      this.sun.position.set(70, 110, 45)
      this.sun.castShadow = this.quality !== 'baja'
      this.ambient.intensity = 0.55
      this.ambient.color.set(0xffffff)
      this.renderer.toneMappingExposure = 1.15
      this.scene.environment = this._skyEnv('day')
      this.scene.environmentIntensity = 1.0
    } else {
      this.scene.background = new THREE.Color(0x03050a)
      this.scene.fog = new THREE.FogExp2(0x070a16, 0.008)
      this.hemi.color.set(0x4a5a88)
      this.hemi.groundColor.set(0x080a10)
      this.hemi.intensity = 0.75
      this.sun.intensity = 0.55
      this.sun.color.set(0x6688cc)
      this.sun.position.set(-40, 60, 20)
      this.sun.castShadow = false
      this.ambient.intensity = 0.6
      this.ambient.color.set(0x24304e)
      this.renderer.toneMappingExposure = 1.25
      this.scene.environment = this._skyEnv('night')
      this.scene.environmentIntensity = 0.9
    }
  }

  _skyEnv(mode) {
    try { return skyEnvironment(this.renderer, mode, this.quality === 'alta' ? 256 : this.quality === 'media' ? 128 : 64) } catch { return this.envMap }
  }

  _storedQuality() {
    const s = localStorage.getItem('cochesai-quality')
    if (s === 'alta' || s === 'high') return 'alta'
    if (s === 'media') return 'media'
    if (s === 'baja' || s === 'low') return 'baja'
    const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
    return touch ? 'media' : 'alta'
  }

  _prCap() {
    const dpr = Math.min(window.devicePixelRatio || 1, this.isIOS ? 1.25 : 1.5)
    if (this.quality === 'baja') return Math.min(dpr, 0.8)
    if (this.quality === 'media') return Math.min(dpr, 1)
    return dpr
  }

  /** The chosen level stays. It does not drop by itself. */
  setQuality(q) {
    if (q !== 'alta' && q !== 'media' && q !== 'baja') return
    localStorage.setItem('cochesai-quality', q)
    this.quality = q
    this.ui?.setQuality?.(q)
    this._prMax = this._prCap()
    this._pr = this._prMax
    this.renderer.setPixelRatio(this._pr)
    this.renderer.setSize(window.innerWidth, window.innerHeight, false)
    const sm = this.quality === 'alta' && !this.isIOS ? 2048 : 1024
    this.sun.shadow.mapSize.set(sm, sm)
    if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null }
    this.sun.castShadow = this.timeOfDay === 'day' && this.quality !== 'baja'
    this.scene.environment = this._skyEnv(this.timeOfDay)
    this._applyQualityToCars()
  }

  _setQuality(q) { this.setQuality(q === 'low' ? 'baja' : q === 'high' ? 'alta' : q) }

  _applyQualityToCars() {
    const low = this.quality === 'baja'
    for (const r of this.racers || []) r.car?.mesh?.traverse?.((o) => {
      const m = o.material
      if (!m || !m.isMeshPhysicalMaterial) return
      if (m.userData.cc == null) m.userData.cc = m.clearcoat
      const want = low ? 0 : m.userData.cc
      if (m.clearcoat !== want) { m.clearcoat = want; m.needsUpdate = true }
    })
  }

  pause() {
    if (this.state !== 'racing') return
    this.state = 'paused'
    this.audio.silence()
    this.audio.music.setDuck(0.3)
    this.ui.showPause(true)
  }

  resume() {
    if (this.state !== 'paused') return
    this.state = 'racing'
    this.ui.showPause(false)
    this.audio.music.setDuck(1)
    this.clock.start()
  }

  exitToMenu() {
    this.cleanupRace()
    this.state = 'menu'
    this.audio.music.stopShots()
    this.audio.music.setDuck(1)
    this.audio.music.playLoop('menu_garaje', 1.0)
    this.ui.showPause(false)
    this.ui.showCountdown('')
    this.ui.hideCountdown()
    this.ui.showHud(false)
    this.ui.showMenu(true)
    this.ui.refreshBestTimes()
    cancelAnimationFrame(this._raf)
    this._raf = 0
    // keep rendering empty-ish sky? just clear once
    this._render()
  }

  cleanupRace() {
    this.fx?.dispose(); this.fx = null
    this.audio.silence(true)
    this.input.unbind()
    if (this.racers) for (const r of this.racers) if (r !== this.me) r.car.dispose()
    this.racers = null
    this.me = null
    if (this.car) {
      this.car.dispose()
      this.car = null
    }
    if (this.track) {
      this.track.dispose()
      this.track = null
    }
    for (const s of this._lampLights || []) s.intensity = 0
    this.world = null
  }

  /**
   * Avanza la física en pasos fijos de PHYS_STEP. `mode`: 'hold' (parrilla), 'hb' (pausa en red),
   * 'auto' (piloto automático tras la meta) o los controles del jugador.
   */
  _simulate(frameDt, mode) {
    if (!this.world || !this.car) return
    this._acc = Math.min((this._acc || 0) + frameDt, PHYS_STEP * MAX_SUBSTEPS)
    const racers = this.racers || []
    let n = 0
    while (this._acc >= PHYS_STEP) {
      for (const r of racers) if (r.kind !== 'remote') r.car.savePrev()
      if (racers.length > 1) this._softCollisions()
      for (const r of racers) if (r.kind === 'bot') r.car.control(PHYS_STEP, r._ctrl || HOLD)
      const pc = mode === 'hold' || mode === 'hb' ? HOLD : mode === 'auto' ? (this._myCtrl || HOLD) : mode
      this.car.control(PHYS_STEP, pc)
      this.world.step(PHYS_STEP)
      if (mode === 'auto') this._guardPhysics(PHYS_STEP, { throttle: 1, brake: 0, steer: 0 })
      else if (mode !== 'hold' && mode !== 'hb') this._guardPhysics(PHYS_STEP, mode)
      this._acc -= PHYS_STEP
      n++
    }
    this._stepsLast = n
    const alpha = this._acc / PHYS_STEP
    for (const r of racers) if (r.kind !== 'remote') r.car.renderPose(alpha, frameDt)
    for (const r of racers) updateRealSteer(r.car, r.car._steerCurrent || 0) // volante del GLB (solo visual)
    if (window.__COCHES_TRACE__) window.__COCHES_TRACE__.push({ t: performance.now(), dt: frameDt, n, a: +alpha.toFixed(3), x: this.car.renderPos.x, z: this.car.renderPos.z, kmh: this.car.speedKmh })
  }

  _loop = () => {
    if (this._stopped) return
    this._raf = requestAnimationFrame(this._loop)
    const rawDt = this.clock.getDelta()
    const dt = Math.min(rawDt, 0.1)
    this._lastDt = dt
    this._adaptResolution(rawDt)

    if (this.state === 'countdown') {
      // coches quietos en parrilla; la física sigue a paso fijo para que asienten
      this._raceTick(dt, true)
      this._simulate(dt, 'hold')
      this._raceAfterStep(dt)
      this._updateCamera()
      const elapsed = (performance.now() - this._countStartedAt) / 1000
      // 0-1:3, 1-2:2, 2-3:1, 3-3.8:YA, then race
      let show
      if (elapsed < 0) show = 4 // red: aún dentro del margen de carga del anfitrión
      else if (elapsed < 1) show = 3
      else if (elapsed < 2) show = 2
      else if (elapsed < 3) show = 1
      else if (elapsed < 3.8) show = 0
      else show = -1
      if (show !== this._countShown) {
        this._countShown = show
        if (show === 4) {
          this.ui.showCountdown('…')
        } else if (show > 0) {
          this.ui.showCountdown(String(show))
          if (!this._musicCountdown) this.audio.beep(520, 0.1)
        } else if (show === 0) {
          this.ui.showCountdown('¡YA!')
          if (!this._musicCountdown) this.audio.beep(880, 0.18)
        } else {
          this.ui.hideCountdown()
          this.state = 'racing'
          this.lapStart = performance.now()
          if (this._raceT0 == null) this._raceT0 = this.net ? this.net.hostNow() : performance.now()
          this.raceStartedHost = this.net ? this.net.hostNow() : performance.now()
          for (const r of this.racers || []) r.lapStart = this._raceTime()
          this.audio.music.playLoop('carrera_' + this._trackId, 0.8)
        }
      }
      this._render()
      return
    }

    // Net races never pause the simulation (others keep racing)
    if (this.state === 'paused' && this.net && this.world) {
      this._raceTick(dt, false)
      this._simulate(dt, 'hb')
      this._raceAfterStep(dt)
    }
    if (this.state !== 'racing' && this.audio.engineLevel() > 0.001 && !this._silenced) {
      this.audio.silence()
      this._silenced = true
    }
    if (this.state === 'racing') this._silenced = false
    if (this.state === 'paused' || this.state === 'menu') {
      this._render()
      return
    }

    if (this.state === 'racing' || this.state === 'finished') {
      if (this.state === 'finished' && this.world) {
        this._raceTick(dt, false)
        this._simulate(dt, 'auto')
        this._raceAfterStep(dt)
        this.ui.drawMinimap(this.track.path, this.car.getPosition(), this.racers)
      }
      if (this.state === 'racing') {
        const controls = this.input.getControls()
        this._raceTick(dt, false)
        this._simulate(dt, controls)
        this._updateCheckpoint()
        this.audio.setDriving({
          speedKmh: this.car.speedKmh,
          throttle: controls.throttle,
          brake: controls.brake,
          slip: this.car.slip || 0,
          gear: this.car.gear === 'R' ? -1 : (this.car._gearN || 0),
          boost: this.car.boost || 0,
        })
        this._raceAfterStep(dt)
        this.lap = Math.max(1, Math.min(this.totalLaps, this.me.lap))
        this.currentLapTime = (performance.now() - this.lapStart) / 1000
        this.ui.updateHud({
          lap: this.lap,
          totalLaps: this.totalLaps,
          current: this.currentLapTime,
          best: this.bestLap,
          speed: this.car.speedKmh,
          gear: this.car.gear,
          surface: this.car.surfaceLabel,
          surfaceId: this.car.surfaceId,
          compound: this.car.compoundLabel,
          compoundId: this.car.compoundId,
        })
        this.ui.drawMinimap(this.track.path, this.car.getPosition(), this.racers)
      }
      this.fx?.update(dt)
      this._updateCamera()
      this._render()
    }
  }


  _nearestPathIndex(pos) {
    const path = this.track.path
    let bestI = 0
    let bestD = Infinity
    for (let i = 0; i < path.length; i++) {
      const dx = path[i].x - pos.x
      const dz = path[i].z - pos.z
      const d = dx * dx + dz * dz
      if (d < bestD) {
        bestD = d
        bestI = i
      }
    }
    return bestI
  }

  _pathYaw(index) {
    const path = this.track.path
    const a = path[index]
    const b = path[(index + 1) % path.length]
    return Math.atan2(b.x - a.x, b.z - a.z)
  }

  _updateCheckpoint() {
    if (!this.car || !this.track) return
    const pos = this.car.getPosition()
    const idx = this._nearestPathIndex(pos)
    // Only advance checkpoint when roughly on-track and upright
    const p = this.track.path[idx]
    const dx = pos.x - p.x
    const dz = pos.z - p.z
    const dist = Math.hypot(dx, dz)
    if (dist < (this.track.roadWidth || 12) * 0.7 && !this.car.isOverturned() && this.car.speedKmh > 5) {
      this._checkpointIndex = idx
    }
  }

  _placeOnPath(index, y = 0.72) {
    const path = this.track.path
    const i = ((index % path.length) + path.length) % path.length
    const p = path[i]
    const yaw = this._pathYaw(i)
    // Nudge slightly toward the inside of the path so we never respawn intersecting a barrier
    const j = (i + 1) % path.length
    const fx = path[j].x - p.x
    const fz = path[j].z - p.z
    const fl = Math.hypot(fx, fz) || 1
    // side = left of forward; keep on centerline (no side offset)
    this.car.teleport(p.x - (fx / fl) * 0.5, y, p.z - (fz / fl) * 0.5, yaw)
  }

  recoverCar() {
    if (!this.car || !this.track) return
    if (this.state !== 'racing' && this.state !== 'paused' && this.state !== 'countdown') return
    const idx = Number.isFinite(this._checkpointIndex)
      ? this._checkpointIndex
      : this._nearestPathIndex(this.car.getPosition())
    this._placeOnPath(idx, 0.72)
    this._stuckTime = 0
    this._airTime = 0
    this._lastMovePos = null
    this._recoverGrace = 1.0
    const body = this.car.chassisBody
    body.wakeUp()
    const fwd = new CANNON.Vec3()
    body.vectorToWorldFrame(new CANNON.Vec3(0, 0, 1), fwd)
    body.velocity.x = fwd.x * 2
    body.velocity.y = -1.5
    body.velocity.z = fwd.z * 2
  }

  restartRace() {
    if (!this._trackId) return
    if (this.net) return // net races restart from the lobby
    this.ui.showPause(false)
    this.ui.setPauseTitle('Pausa')
    this.ui.hideCountdown()
    this.startTrack(this._trackId)
  }

  _guardPhysics(dt, controls) {
    if (!this.car) return
    // Containment first, even for a flipped car (a high-speed wall hit can flip it outside)
    if (!this.car.hasBadState()) this._containCar(this.car.chassisBody)
    if (this.car.hasBadState() || this.car.isOverturned()) {
      this.recoverCar()
      return
    }
    const pos = this.car.getPosition()
    const body = this.car.chassisBody
    this._containCar(body)
    const wheels = this.car.wheelsOnGround()

    // Soft catch: lift onto the plane WITHOUT wiping yaw or forward speed.
    // Snapping quaternion here used to kill momentum at the first curve.
    if (wheels === 0 && pos.y < 0.45) {
      body.position.y = 0.75
      if (body.velocity.y < 0) body.velocity.y = 0
      body.angularVelocity.x *= 0.5
      body.angularVelocity.z *= 0.5
    }

    const moved = this._lastMovePos
      ? Math.hypot(pos.x - this._lastMovePos.x, pos.z - this._lastMovePos.z)
      : 1
    if (!this._lastMovePos) this._lastMovePos = { x: pos.x, z: pos.z }
    else {
      this._lastMovePos.x = pos.x
      this._lastMovePos.z = pos.z
    }

    if (this._recoverGrace > 0) {
      this._recoverGrace = Math.max(0, this._recoverGrace - dt)
      // During grace, gently push the car onto its wheels
      if (wheels === 0) {
        body.applyForce(new CANNON.Vec3(0, -6300, 0))
      }
      this._stuckTime = 0
      this._airTime = 0
      return
    }

    const reversing = this.car.gear === 'R'
    const tryingDrive = controls.throttle > 0 || Math.abs(controls.steer) > 0.2
    const tryingReverse = controls.brake > 0 && reversing
    const nearlyStill = this.car.speedKmh < 3 && moved < 0.35
    // Death state: throttle held but no wheel contact (not reverse)
    const noTraction = wheels === 0 && controls.throttle > 0 && !reversing

    if (wheels === 0) this._airTime = (this._airTime || 0) + dt
    else this._airTime = 0

    // Mild downforce while airborne so rays reconnect
    if (wheels === 0 && pos.y > 0.55 && body.velocity.y > -2) {
      body.applyForce(new CANNON.Vec3(0, -4900, 0))
    }

    // Stuck while trying to move (forward OR reverse) — auto Recolocar for both
    const stuckTrying = (tryingDrive || tryingReverse) && nearlyStill
    if (stuckTrying || (noTraction && this.car.speedKmh < 8)) {
      this._stuckTime += dt
      if (this._stuckTime > 0.55) {
        const idx = this._nearestPathIndex(pos)
        const center = this.track.path[idx]
        const dx = center.x - pos.x
        const dz = center.z - pos.z
        const len = Math.hypot(dx, dz) || 1
        if (pos.y < 0.55) body.position.y = 0.75
        // Pull toward centerline; don't fight forward/reverse engine force with huge Y pops
        body.applyForce(
          new CANNON.Vec3((dx / len) * 3500 * dt, 2500 * dt, (dz / len) * 3500 * dt),
        )
        body.angularVelocity.x *= 0.7
        body.angularVelocity.z *= 0.7
      }
    } else {
      this._stuckTime = Math.max(0, this._stuckTime - dt * 0.8)
    }

    // Auto-recover for permanent zero (also covers reverse stuck against a wall)
    const limit = noTraction ? 1.4 : 2.8
    if (this._stuckTime >= limit || (this._airTime || 0) > 2.2) {
      this.recoverCar()
    }
  }

  /**
   * Hard safety net for the walled corridor. The walls' inner face sits at half + 1.05 m and
   * the corridor is fully enclosed, so the chassis centre can never legitimately be further
   * than that from the centreline. If a violent hit (low FPS, wall-corner launch) ever pushes
   * it past half + 1.4 m, put it back just inside and drop the outward/upward velocity.
   * Does not touch engine force, top speed or audio.
   */
  _containCar(body) {
    const path = this.track?.path
    if (!path || !Number.isFinite(body.position.x)) return
    const N = path.length
    const half = (this.track.roadWidth || 12) / 2
    const px = body.position.x, pz = body.position.z
    let best = Infinity, cx = 0, cz = 0
    for (let j = 0; j < N; j++) {
      const p = path[j], q = path[(j + 1) % N]
      const ex = q.x - p.x, ez = q.z - p.z, L = ex * ex + ez * ez || 1
      const u = Math.max(0, Math.min(1, ((px - p.x) * ex + (pz - p.z) * ez) / L))
      const x = p.x + ex * u, z = p.z + ez * u
      const d = (px - x) ** 2 + (pz - z) ** 2
      if (d < best) { best = d; cx = x; cz = z }
    }
    const d = Math.sqrt(best)
    const limit = half + 1.4
    if (d <= limit && body.position.y < 2.2) return
    const nx = (px - cx) / (d || 1), nz = (pz - cz) / (d || 1)
    if (d > limit) {
      const back = half + 0.4
      body.position.x = cx + nx * back
      body.position.z = cz + nz * back
      const vOut = body.velocity.x * nx + body.velocity.z * nz
      if (vOut > 0) { body.velocity.x -= nx * vOut; body.velocity.z -= nz * vOut }
    }
    if (body.position.y > 1.2) {
      // Launched off a wall corner: bring it back down onto the road
      body.position.y = Math.min(body.position.y, 1.2)
      if (body.velocity.y > 0) body.velocity.y = 0
    }
  }

  _updateLaps() {
    const path = this.track.path
    const pos = this.car.getPosition()
    let bestI = 0
    let bestD = Infinity
    for (let i = 0; i < path.length; i++) {
      const dx = path[i].x - pos.x
      const dz = path[i].z - pos.z
      const d = dx * dx + dz * dz
      if (d < bestD) {
        bestD = d
        bestI = i
      }
    }
    this._progress = bestI / path.length
    // Detect crossing start: wrap from high progress to low while moving forward
    if (this._lastProgress > 0.82 && this._progress < 0.18) {
      const lapTime = (performance.now() - this.lapStart) / 1000
      if (lapTime > 8) {
        // ignore tiny accidental wraps
        if (!this.bestLap || lapTime < this.bestLap) {
          this.bestLap = lapTime
          localStorage.setItem(bestKey(this.track.id), String(lapTime))
        }
        if (this.lap >= this.totalLaps) {
          this.state = 'finished'
          this.audio.silence()
          this.ui.showCountdown('META')
          this.audio.beep(990, 0.25)
          this.audio.music.stopLoop(0.4); this.audio.music.play('victoria')
          setTimeout(() => {
            this.ui.hideCountdown()
            this.pause()
            this.ui.setPauseTitle('Carrera terminada')
          }, 1400)
        } else {
          this.lap += 1
          this.audio.beep(720, 0.12)
          if (this.lap === this.totalLaps) this.audio.music.play('ultima_vuelta')
        }
        this.lapStart = performance.now()
      }
    }
    this._lastProgress = this._progress
  }

  _updateCamera() {
    if (!this.car) return
    const car = this.car
    const pos = car.renderPos // pose física interpolada (paso fijo + alpha)
    const q = car.renderQuat
    const dt = this._lastDt || 1 / 60
    const kmh = Math.abs(car.speedKmh || 0)
    const sp = Math.min(1, kmh / 195)
    // sensación de velocidad: FOV que se abre con la velocidad (suavizado) y una vibración muy leve a fondo
    this._fovBoost = this._fovBoost || 0
    this._fovBoost += (Math.pow(sp, 1.5) - this._fovBoost) * (1 - Math.exp(-2.5 * dt))
    this._shakeT = (this._shakeT || 0) + dt
    const st = this._shakeT
    const shakeA = Math.pow(Math.max(0, (kmh - 110) / 85), 2) + Math.min(0.6, (car.slip || 0) * 0.8) * Math.min(1, kmh / 60)
    const tall = window.innerHeight > window.innerWidth

    if (this.cameraMode === 'hood') {
      // capó: la misma vista de la 2.6 (encuadre por modelo), con cabeceo/balanceo suavizados por muelles
      // críticamente amortiguados; ahora sobre la pose interpolada y con la inclinación de la carrocería.
      const e = new THREE.Euler().setFromQuaternion(q, 'YXZ')
      const h = this._hood || (this._hood = { pitch: e.x, roll: e.z, y: pos.y, vp: 0, vr: 0, vy: 0 })
      const hdt = Math.min(0.05, Math.max(0.001, dt))
      const spring = (x, v, target, w) => { const a = w * w * (target - x) - 2 * w * v; v += a * hdt; return [x + v * hdt, v] }
      ;[h.pitch, h.vp] = spring(h.pitch, h.vp, e.x * 0.6, 9)
      ;[h.roll, h.vr] = spring(h.roll, h.vr, e.z * 0.4, 9)
      ;[h.y, h.vy] = spring(h.y, h.vy, pos.y, 14)
      if (Math.abs(h.y - pos.y) > 1.5) { h.y = pos.y; h.vy = 0 } // recolocado / teletransporte
      const sq = new THREE.Quaternion().setFromEuler(new THREE.Euler(h.pitch, e.y, h.roll, 'YXZ'))
      if (car.tiltQuat) sq.multiply(car.tiltQuat) // la cámara va pegada a la carrocería: el capó no "baila" en pantalla
      const hc = car.hoodCam
      // en capó se ve el coche por código: mismo capó y mismo encuadre que la 2.7
      showRealCar(car, false)
      const off = hc ? new THREE.Vector3(0, hc.y, hc.z) : new THREE.Vector3(0, 0.9, 1.5)
      const hoodPos = off.applyQuaternion(sq).add(new THREE.Vector3(pos.x, h.y, pos.z))
      this._hideWindshield(true)
      this.camera.position.copy(hoodPos)
      this.camera.quaternion.copy(sq)
      this.camera.rotateX(tall ? 0.08 : 0.03) // un poco hacia abajo; el capó solo asoma abajo
      this.camera.rotateY(Math.PI) // la cámara mira por -Z; el coche avanza por +Z
      if (shakeA > 0) this.camera.rotateZ((Math.sin(st * 31.7) + 0.6 * Math.sin(st * 47.3)) * 0.0011 * shakeA)
      this.camera.fov = (tall ? 60 : 70) + this._fovBoost * (tall ? 5 : 7)
      this.camera.near = 0.05
    } else if (this.cameraMode === 'cockpit') {
      // cabina (portada de la 2.6 web): ojo del piloto en el asiento. Con la carrocería realista se ve su
      // interior y su volante gira; sin ella, el salpicadero y el volante modelados del coche por código.
      const e = new THREE.Euler().setFromQuaternion(q, 'YXZ')
      const h = this._hood || (this._hood = { pitch: e.x, roll: e.z, y: pos.y, vp: 0, vr: 0, vy: 0 })
      const hdt = Math.min(0.05, Math.max(0.001, dt))
      const spring = (x, v, target, w) => { const a = w * w * (target - x) - 2 * w * v; v += a * hdt; return [x + v * hdt, v] }
      ;[h.pitch, h.vp] = spring(h.pitch, h.vp, e.x * 0.75, 10)
      ;[h.roll, h.vr] = spring(h.roll, h.vr, e.z * 0.6, 10)
      ;[h.y, h.vy] = spring(h.y, h.vy, pos.y, 16)
      if (Math.abs(h.y - pos.y) > 1.5) { h.y = pos.y; h.vy = 0 }
      const sq = new THREE.Quaternion().setFromEuler(new THREE.Euler(h.pitch, e.y, h.roll, 'YXZ'))
      if (car.tiltQuat) sq.multiply(car.tiltQuat)
      showRealCar(car, !!car.realModel)
      this._hideWindshield('cockpit')
      const eye = this._cockpitEye(car)
      const cpos = new THREE.Vector3(eye.x, eye.y, eye.z).applyQuaternion(sq).add(new THREE.Vector3(pos.x, h.y, pos.z))
      this.camera.position.copy(cpos)
      this.camera.quaternion.copy(sq)
      this.camera.rotateX(tall ? 0.16 : 0.13) // algo hacia abajo: el volante asoma por encima del velocímetro
      this.camera.rotateY(Math.PI)
      if (shakeA > 0) this.camera.rotateZ((Math.sin(st * 29.1) + 0.6 * Math.sin(st * 43.7)) * 0.0014 * shakeA)
      this.camera.fov = (tall ? 66 : 74) + this._fovBoost * (tall ? 4 : 6)
      this.camera.near = 0.03
    } else {
      this._hood = null
      this.camera.near = 0.1
      // cámara de persecución: solo sigue el giro (yaw) del coche. Antes heredaba también el cabeceo y
      // el balanceo del chasis multiplicados por un brazo de 8 m, y cada bache de suspensión la hacía saltar.
      const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(q).setY(0)
      if (forward.lengthSq() < 1e-6) forward.set(0, 0, 1)
      forward.normalize()
      const dist = (tall ? 6.2 : 8) + sp * (tall ? 0.7 : 1.1)
      const height = (tall ? 2.15 : 3.2) - sp * 0.35
      const chasePos = new THREE.Vector3(pos.x, pos.y, pos.z).addScaledVector(forward, -dist)
      chasePos.y += height
      const look = new THREE.Vector3(pos.x, pos.y + 0.8, pos.z).addScaledVector(forward, 6)
      this._hideWindshield(false)
      showRealCar(car, true)
      const base = this._camBase || (this._camBase = this.camera.position.clone())
      // en la salida (y tras un salto grande) la cámara se coloca ya detrás del coche, sin barrido
      if (this._camSnap > 0 || base.distanceToSquared(chasePos) > 400) {
        base.copy(chasePos)
        if (this._camSnap > 0) this._camSnap--
      } else base.lerp(chasePos, 1 - Math.exp(-7.7 * dt)) // igual a cualquier fps
      this.camera.position.copy(base)
      if (shakeA > 0) {
        const a = 0.011 * shakeA
        this.camera.position.x += (Math.sin(st * 37.1) + 0.6 * Math.sin(st * 53.7)) * a
        this.camera.position.y += (Math.sin(st * 41.3) + 0.5 * Math.sin(st * 67.9)) * a * 0.8
      }
      this.camera.up.set(0, 1, 0)
      this.camera.lookAt(look)
      this.camera.fov = (tall ? 56 : 60) + this._fovBoost * (tall ? 8 : 11)
    }
    this.camera.updateProjectionMatrix()

    // Keep daylight shadows centered on the car
    // v2.7: la cámara de sombras sigue al coche a saltos de un texel (sin esto los bordes de las sombras
    // "nadaban" y temblaban sobre el asfalto al avanzar)
    if (this.timeOfDay === 'day' && this.car) {
      const p = this.car.renderPos || this.car.getPosition()
      const sc = this.sun.shadow.camera
      const texel = (sc.right - sc.left) / (this.sun.shadow.mapSize.x || 2048)
      const snap = Math.max(0.01, texel * 1.7)
      const sx = Math.round(p.x / snap) * snap, sz = Math.round(p.z / snap) * snap
      this.sun.target.position.set(sx, 0, sz)
      this.sun.position.set(sx + 70, 110, sz + 45)
      this.sun.target.updateMatrixWorld()
    }
  }

  /**
   * Move a few real spot lights onto the nearest street lamps and feed the asphalt shader.
   * v2.7: antes se elegían las N farolas más cercanas "a pelo": cuando una salía de la lista, su reflejo
   * en el asfalto y su charco de luz desaparecían de golpe y aparecía otro → la carretera "saltaba" a
   * cada farola. Ahora cada farola elegida lleva un peso que cae a 0 justo cuando la va a sustituir la
   * siguiente (fundido por distancia), y el reflejo se ordena desde un punto delante de la cámara.
   */
  _syncWorldLights() {
    const night = this.timeOfDay !== 'day'
    const heads = this.track?.lampHeads
    const rays = this.track?.roadRays
    const car = this.car
    if (rays) {
      const sunDir = rays.uSunDir.value
      sunDir.copy(this.sun.position).sub(this.sun.target.position)
      if (sunDir.lengthSq() < 1e-4) sunDir.set(0.4, 1, 0.3)
      else sunDir.normalize()
      rays.uNight.value = night ? 1 : 0
    }
    if (!heads?.length || !car) {
      for (const s of this._lampLights) s.intensity = 0
      if (rays) for (const v of rays.uLamps.value) v.set(0, -400, 0, 0)
      return
    }
    const pick = (px, pz, K, out) => {
      // las K+1 más cercanas (selección parcial), distancia real
      const n = heads.length
      out.length = 0
      for (let k = 0; k <= Math.min(K, n - 1); k++) {
        let best = -1, bd = Infinity
        for (let i = 0; i < n; i++) {
          if (out.includes(i)) continue
          const h = heads[i], dx = h.x - px, dz = h.z - pz, d = dx * dx + dz * dz
          if (d < bd) { bd = d; best = i }
        }
        out.push(best)
      }
      const dist = (i) => Math.hypot(heads[i].x - px, heads[i].z - pz)
      const edge = out.length > K ? dist(out[K]) : Infinity
      return out.slice(0, K).map((i) => ({ i, d: dist(i), edge }))
    }
    const fade = (d, edge, band) => (edge === Infinity ? 1 : Math.max(0, Math.min(1, (edge - d) / band)))
    this._lampTmp = this._lampTmp || []
    if (rays) {
      // reflejos: farolas alrededor de un punto 22 m por delante de la cámara (las que se ven en la pista)
      const cam = this.camera
      const fw = this._camFw || (this._camFw = new THREE.Vector3())
      cam.getWorldDirection(fw); fw.y = 0
      if (fw.lengthSq() < 1e-6) fw.set(0, 0, 1)
      fw.normalize()
      const sel = pick(cam.position.x + fw.x * 22, cam.position.z + fw.z * 22, 8, this._lampTmp)
      const arr = rays.uLamps.value
      for (let k = 0; k < arr.length; k++) {
        const e = sel[k]
        if (!e) { arr[k].set(0, -400, 0, 0); continue }
        const h = heads[e.i]
        arr[k].set(h.x, h.y, h.z, fade(e.d, e.edge, 14))
      }
    }
    const p = car.mesh.position
    const sel2 = pick(p.x, p.z, this._lampLights.length, this._lampTmp)
    for (let i = 0; i < this._lampLights.length; i++) {
      const s = this._lampLights[i]
      const e = night && this.quality === 'alta' ? sel2[i] : null
      if (!e) { s.intensity = 0; continue }
      const h = heads[e.i]
      s.intensity = 48 * fade(e.d, e.edge, 9)
      s.position.set(h.x, h.y, h.z)
      const t = this._lampTargets[i]
      t.position.set(h.tx, 0.04, h.tz)
      t.updateMatrixWorld()
    }
    if (night && this.hemi && sel2.length) {
      const near = sel2[0].d
      const k = Math.min(0.5, 16 / (near + 14))
      this._lampBounce = this._lampBounce || new THREE.Color(1.0, 0.62, 0.28)
      this.hemi.groundColor.setRGB(0.031, 0.039, 0.063).lerp(this._lampBounce, k)
    }
  }

  /** Hood cam: the camera sits inside the cabin, so hide our own windscreen (no tinted overlay).
   *  hide: false (persecución) | true (capó, igual que la 2.7) | 'cockpit' (además, el parabrisas del GLB). */
  _hideWindshield(hide) {
    const key = hide === 'cockpit' ? 'cockpit' : !!hide
    if (!this.car || this._wsHidden === key && this._wsCar === this.car) return
    this._wsHidden = key; this._wsCar = this.car
    const car = this.car, codeOff = !!car._realShown // con el GLB visible, las piezas del coche por código siguen ocultas
    // en la cámara capó también se ocultan la barra LED y los faros del morro (tapaban la pista)
    car.mesh.traverse((o) => {
      if (o.userData.windshield || o.userData.hoodHide) o.visible = !key && !(codeOff && o.parent === car.mesh)
    })
    // cabina con carrocería realista: fuera el cristal del parabrisas (no las escobillas)
    car.realModel?.traverse((o) => { if (/Windshield/i.test(o.name) && !/Wiper/i.test(o.name)) o.visible = key !== 'cockpit' })
  }

  /** Ojo del piloto en coordenadas del coche. Con el GLB, detrás de su volante; si no, el del coche por código. */
  _cockpitEye(car) {
    if (car.realModel && car.realSteer && car._realShown) {
      if (car._eyeReal) return car._eyeReal
      car.mesh.updateMatrixWorld(true)
      const wp = car.realSteer.getWorldPosition(new THREE.Vector3())
      const l = car.mesh.worldToLocal(wp)
      // el Car Concept lleva el puesto de conducción centrado: el ojo va justo detrás del volante, a su altura + 47 cm
      car._eyeReal = new THREE.Vector3(l.x, l.y + 0.47, l.z - 0.6)
      return car._eyeReal
    }
    return car.cockpitEye || (car._eyeCode || (car._eyeCode = new THREE.Vector3(0.34, (car.hoodCam?.y || 0.9) + 0.05, (car.hoodCam?.z || 1.5) - 1.9)))
  }

  _onResize = () => {
    const w = Math.max(1, this.root?.clientWidth || window.innerWidth)
    const h = Math.max(1, this.root?.clientHeight || window.innerHeight)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this._prMax = this._prCap()
    this._pr = Math.min(this._pr, this._prMax)
    this.renderer.setPixelRatio(this._pr)
    this.renderer.setSize(w, h, false)
  }

  stop() {
    this._stopped = true
    cancelAnimationFrame(this._raf)
    this._clearGesture?.()
    window.removeEventListener('resize', this._onResize)
    window.visualViewport?.removeEventListener('resize', this._onResize)
    try { this.cleanupRace() } catch { /* menu, nothing on track */ }
    try { this.audio?.silence?.(true) } catch { /* audio not started */ }
    this.renderer?.dispose()
    this.renderer?.domElement?.remove()
    this.ui?.el?.remove()
  }
}


Object.assign(Game.prototype, RaceMixin)
