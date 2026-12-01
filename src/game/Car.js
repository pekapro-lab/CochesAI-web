// @ts-nocheck
import * as THREE from 'three'
import { glowTexture } from './Reflections.js'
import * as CANNON from 'cannon-es'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion(), _va = new THREE.Vector3(), _eT = new THREE.Euler()
// temporales de física (sin crear objetos en cada paso)
const _UP = new CANNON.Vec3(0, 1, 0), _FWD = new CANNON.Vec3(0, 0, 1), _SIDE = new CANNON.Vec3(1, 0, 0), _BACK = new CANNON.Vec3(0, 0, -1)
const _rayV = new CANNON.Vec3(), _rayT = new CANNON.Vec3(), _rayC = new CANNON.Vec3()
const _cUp = new CANNON.Vec3(), _cAx = new CANNON.Vec3(), _cF = new CANNON.Vec3(), _cS = new CANNON.Vec3(), _cT = new CANNON.Vec3(), _cV = new CANNON.Vec3()
import { applyRealCar, realCarsEnabled, forgetRealCar } from './RealCar.js'
import { buildCarMesh, buildWheel as buildWheelV2, defaultConfig, MODEL_BY_ID, SPOILERS } from './CarModels.js'
import { SURFACE_PRESETS, SURFACE_SYSTEM } from './surfaces.js'
import { freshCompound, stepCompound, compoundMods, compoundReadout } from './compound.js'

function canvasTex(w, h, draw, repeat = 1) {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  draw(c.getContext('2d'), w, h)
  const t = new THREE.CanvasTexture(c)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.repeat.set(repeat, repeat)
  t.anisotropy = 4
  return t
}
let _carTex = null
/** Procedural textures (canvas, no assets): metallic-flake paint with a red pinstripe, carbon weave, roughness noise. */
function carTextures() {
  if (_carTex) return _carTex
  let seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  const paint = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = '#0b0c10'; g.fillRect(0, 0, w, h)
    for (let i = 0; i < 2600; i++) {
      const v = 20 + rnd() * 50
      g.fillStyle = `rgba(${v},${v + 4},${v + 12},${0.25 + rnd() * 0.4})`
      g.fillRect(rnd() * w, rnd() * h, 1, 1)
    }
    g.fillStyle = '#b3121b'; g.fillRect(0, h * 0.47, w, h * 0.03)
    g.fillStyle = '#d8d8d8'; g.fillRect(0, h * 0.52, w, h * 0.008)
  })
  paint.colorSpace = THREE.SRGBColorSpace
  const carbon = canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = '#121214'; g.fillRect(0, 0, w, h)
    for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x += 8) {
      const odd = ((x + y) / 8) % 2
      const grd = odd ? g.createLinearGradient(x, y, x + 8, y) : g.createLinearGradient(x, y, x, y + 8)
      grd.addColorStop(0, '#1c1c20'); grd.addColorStop(0.5, '#2e2e34'); grd.addColorStop(1, '#16161a')
      g.fillStyle = grd; g.fillRect(x, y, 8, 8)
    }
  }, 4)
  carbon.colorSpace = THREE.SRGBColorSpace
  const rough = canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = '#5a5a5a'; g.fillRect(0, 0, w, h)
    for (let i = 0; i < 1800; i++) { const v = 60 + rnd() * 90; g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(rnd() * w, rnd() * h, 2, 2) }
  }, 2)
  const tread = canvasTex(64, 256, (g, w, h) => {
    g.fillStyle = '#141414'; g.fillRect(0, 0, w, h)
    g.strokeStyle = '#050505'; g.lineWidth = 5
    for (let y = 0; y < h; y += 16) { g.beginPath(); g.moveTo(0, y); g.lineTo(w / 2, y + 8); g.lineTo(w, y); g.stroke() }
  })
  tread.colorSpace = THREE.SRGBColorSpace
  const rim = canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = '#0d0d0f'; g.fillRect(0, 0, w, h)
    g.translate(w / 2, h / 2)
    g.fillStyle = '#9aa0aa'; g.beginPath(); g.arc(0, 0, 50, 0, Math.PI * 2); g.fill()
    g.fillStyle = '#1a1b1f'
    for (let k = 0; k < 5; k++) { g.rotate((Math.PI * 2) / 5); g.beginPath(); g.moveTo(10, -6); g.lineTo(46, -16); g.lineTo(46, 16); g.lineTo(10, 6); g.fill() }
    g.fillStyle = '#c8ccd4'; g.beginPath(); g.arc(0, 0, 9, 0, Math.PI * 2); g.fill()
    g.strokeStyle = '#d0d4dc'; g.lineWidth = 3; g.beginPath(); g.arc(0, 0, 50, 0, Math.PI * 2); g.stroke()
  })
  rim.colorSpace = THREE.SRGBColorSpace
  _carTex = { paint, carbon, rough, tread, rim }
  return _carTex
}
/** Lower the front of a geometry linearly along z (wedge nose). */
function wedge(geo, len, drop) {
  const p = geo.attributes.position
  for (let i = 0; i < p.count; i++) {
    const z = p.getZ(i), y = p.getY(i)
    if (y > 0) p.setY(i, y - Math.max(0, z / (len / 2)) * drop)
  }
  geo.computeVertexNormals()
}
/** Narrow the top of a geometry (rounded canopy). */
function taperTop(geo, k) {
  const p = geo.attributes.position
  geo.computeBoundingBox()
  const { min, max } = geo.boundingBox
  for (let i = 0; i < p.count; i++) {
    const t = (p.getY(i) - min.y) / (max.y - min.y)
    const s = 1 - (1 - k) * t
    p.setX(i, p.getX(i) * s)
    p.setZ(i, p.getZ(i) * (1 - (1 - k) * 0.6 * t))
  }
  geo.computeVertexNormals()
}
/** Tyre with tread texture + textured 5-spoke rim (visual only). */
function buildWheel(side) {
  const t = carTextures()
  const g = new THREE.Group()
  const tyreGeo = new THREE.CylinderGeometry(0.38, 0.38, 0.28, 24, 1, true)
  tyreGeo.rotateZ(Math.PI / 2)
  const tyre = new THREE.Mesh(tyreGeo, new THREE.MeshStandardMaterial({ map: t.tread, roughness: 0.9, metalness: 0, side: THREE.DoubleSide }))
  tyre.castShadow = true
  g.add(tyre)
  const sideGeo = new THREE.TorusGeometry(0.3, 0.08, 8, 24)
  for (const sx of [-0.12, 0.12]) {
    const wall = new THREE.Mesh(sideGeo, new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.85 }))
    wall.rotation.y = Math.PI / 2
    wall.position.x = sx
    g.add(wall)
  }
  const rimMat = new THREE.MeshStandardMaterial({ map: t.rim, metalness: 0.85, roughness: 0.3 })
  for (const sx of [-0.141, 0.141]) {
    const rim = new THREE.Mesh(new THREE.CircleGeometry(0.29, 24), rimMat)
    rim.rotation.y = sx > 0 ? Math.PI / 2 : -Math.PI / 2
    rim.position.x = sx
    g.add(rim)
  }
  void side
  return g
}

// Slightly smaller than the visual mesh so the chassis does not dig into barriers.
const chassisW = 1.85
const chassisH = 0.42
const chassisL = 4.15

// v2 beta.3: rivals 185 km/h (was 145) so the player (195) only has a 10 km/h edge
export const RIVAL_TOP_SPEED_KMH = 185
const GROUP_GROUND = 1
const GROUP_BARRIER = 2
const GROUP_CHASSIS = 4
const RAY_OPTS = { skipBackfaces: false, collisionFilterGroup: GROUP_CHASSIS, collisionFilterMask: GROUP_GROUND }

export class Car {
  constructor(world, scene, spawn, opts = {}) {
    this.opts = opts
    this.cfg = opts.config || defaultConfig('rayo')
    this.model = MODEL_BY_ID[this.cfg.model] || MODEL_BY_ID.rayo
    this.downforce = (SPOILERS.find((x) => x.id === this.cfg.spoiler) || SPOILERS[0]).down
    this.assist = opts.assist !== false
    this.world = world
    this.scene = scene
    this.scannerPhase = 0
    this.speedKmh = 0
    this._night = true
    this._spawn = { ...spawn }

    const mass = this.model.stats.mass
    // Flat box kept above the ground so wheel rays own the ground contact.
    // Physics box sits high so it does NOT rest on the ground during normal driving
    // (that used to sink the car to y≈0.09 and kill wheel rays). It only acts as a
    // safety net if the car falls through with no wheel contact.
    // Thin high box: only touches the ground plane after a deep fall (body.y ≲ 0.2).
    // Normal ride height (~0.65) keeps the box well clear so wheel rays own traction.
    const chassisShape = new CANNON.Box(new CANNON.Vec3(chassisW / 2, 0.16, chassisL / 2))
    this.chassisBody = new CANNON.Body({ mass })
    this.chassisBody.addShape(chassisShape, new CANNON.Vec3(0, 0.22, 0))
    this.chassisBody.position.set(spawn.x, spawn.y + 0.75, spawn.z)
    this.chassisBody.quaternion.setFromEuler(0, spawn.yaw || 0, 0)
    this.chassisBody.angularDamping = 0.48
    this.chassisBody.linearDamping = 0.045
    this.chassisBody.allowSleep = false
    this.chassisBody.collisionFilterGroup = GROUP_CHASSIS
    this.chassisBody.collisionFilterMask = GROUP_GROUND | GROUP_BARRIER | (opts.collideCars ? GROUP_CHASSIS : 0)
    // Soft CCD-ish: cannon-es uses these when available
    this.chassisBody.ccdSpeedThreshold = 4
    this.chassisBody.ccdIterations = 4
    world.addBody(this.chassisBody)

    this.vehicle = new CANNON.RaycastVehicle({
      chassisBody: this.chassisBody,
      indexRightAxis: 0,
      indexUpAxis: 1,
      indexForwardAxis: 2,
    })

    const wheelOptions = {
      radius: 0.38,
      directionLocal: new CANNON.Vec3(0, -1, 0),
      suspensionStiffness: this.model.stats.susp,
      suspensionRestLength: 0.32,
      frictionSlip: 2.6,
      dampingRelaxation: 2.1,
      dampingCompression: 2.4,
      maxSuspensionForce: 80000,
      rollInfluence: 0.22,
      axleLocal: new CANNON.Vec3(-1, 0, 0),
      chassisConnectionPointLocal: new CANNON.Vec3(0, 0, 0),
      maxSuspensionTravel: 0.3,
      customSlidingRotationalSpeed: -28,
      useCustomSlidingRotationalSpeed: true,
      // Wheel rays only hit the ground plane — never barriers (prevents sudden stop).
      collisionFilterGroup: GROUP_CHASSIS,
      collisionFilterMask: GROUP_GROUND,
    }

    const halfW = 0.82
    const positions = [
      new CANNON.Vec3(halfW, 0.05, 1.35),
      new CANNON.Vec3(-halfW, 0.05, 1.35),
      new CANNON.Vec3(halfW, 0.05, -1.35),
      new CANNON.Vec3(-halfW, 0.05, -1.35),
    ]

    for (let i = 0; i < 4; i++) {
      const opts = { ...wheelOptions, chassisConnectionPointLocal: positions[i] }
      opts.frictionSlip = (i < 2 ? 2.9 : 2.4) * this.model.stats.grip
      this.vehicle.addWheel(opts)
    }
    this.vehicle.addToWorld(world)

    // cannon-es RaycastVehicle.rayTest ignores wheel filter masks — force ground-only hits
    // so barriers never become "instant brakes" when a wheel ray clips a wall.
    const vehicle = this.vehicle
    vehicle.castRay = function castRayGroundOnly(wheel) {
      this.updateWheelTransformWorld(wheel)
      const chassisBody = this.chassisBody
      let depth = -1
      const raylen = wheel.suspensionRestLength + wheel.radius + 1.2
      const rayvector = _rayV // v2.7: sin crear vectores en cada rayo (menos pausas del recolector)
      wheel.directionWorld.scale(raylen, rayvector)
      const source = wheel.chassisConnectionPointWorld
      const target = _rayT
      source.vadd(rayvector, target)
      const raycastResult = wheel.raycastResult
      raycastResult.reset()
      const oldState = chassisBody.collisionResponse
      chassisBody.collisionResponse = false
      this.world.raycastClosest(source, target, RAY_OPTS, raycastResult)
      chassisBody.collisionResponse = oldState
      wheel.raycastResult.groundObject = 0
      if (raycastResult.body) {
        depth = raycastResult.distance
        wheel.raycastResult.hitNormalWorld = raycastResult.hitNormalWorld
        wheel.isInContact = true
        const hitDistance = raycastResult.distance
        wheel.suspensionLength = hitDistance - wheel.radius
        const minSuspensionLength = wheel.suspensionRestLength - wheel.maxSuspensionTravel
        const maxSuspensionLength = wheel.suspensionRestLength + wheel.maxSuspensionTravel
        if (wheel.suspensionLength < minSuspensionLength) wheel.suspensionLength = minSuspensionLength
        if (wheel.suspensionLength > maxSuspensionLength) {
          wheel.suspensionLength = maxSuspensionLength
          // Do NOT reset raycastResult — clearing body/normal kills traction permanently
        }
        const denominator = wheel.raycastResult.hitNormalWorld.dot(wheel.directionWorld)
        const chassis_velocity_at_contactPoint = _rayC
        chassisBody.getVelocityAtWorldPoint(wheel.raycastResult.hitPointWorld, chassis_velocity_at_contactPoint)
        const projVel = wheel.raycastResult.hitNormalWorld.dot(chassis_velocity_at_contactPoint)
        if (denominator >= -0.1) {
          wheel.suspensionRelativeVelocity = 0
          wheel.clippedInvContactDotSuspension = 1 / 0.1
        } else {
          const inv = -1 / denominator
          wheel.suspensionRelativeVelocity = projVel * inv
          wheel.clippedInvContactDotSuspension = inv
        }
      } else {
        // CRITICAL: must clear contact — stale isInContact=true made soft-catch
        // and stuck detection think the car still had traction while it fell.
        wheel.isInContact = false
        wheel.suspensionLength = wheel.suspensionRestLength
        wheel.suspensionRelativeVelocity = 0.0
        wheel.directionWorld.scale(-1, wheel.raycastResult.hitNormalWorld)
        wheel.clippedInvContactDotSuspension = 1.0
      }
      return depth
    }

    const built = buildCarMesh(this.cfg, { seed: opts.seed || 0, lite: !!opts.lite })
    Object.assign(this, { bodyMat: built.bodyMat, hoodMesh: built.hood, hoodCam: built.hoodCam, headLightMeshes: built.headLightMeshes, scannerLeds: built.scannerLeds, scannerGroup: built.scannerGroup, headLightL: built.headLightL, headLightR: built.headLightR, scannerLight: built.scannerLight })
    this.mesh = built.root
    // cabina (portada de la 2.6 web): volante modelado del coche por código y punto de vista del piloto
    this.steerWheel = built.cockpit?.wheel || null
    this.cockpitEye = built.cockpit?.eye || null
    for (const o of this.mesh.children) if (o.isMesh) o.receiveShadow = false
    if (opts.lite) {
      this.mesh.traverse((o) => { o.castShadow = false; o.receiveShadow = false })
      for (const l of [this.headLightL, this.headLightR, this.scannerLight]) if (l) l.visible = false
    }
    scene.add(this.mesh)

    this.wheelMeshes = []
    for (let i = 0; i < 4; i++) {
      const m = buildWheelV2(this.cfg)
      const rt = this.model.dims.rearTyre
      if (rt && i >= 2) m.scale.set(rt, 1.04, 1.04)
      scene.add(m)
      this.wheelMeshes.push(m)
    }
    // v2.7: carrocería realista (Car Concept) encima del coche por código, con sus vinilos y dorsal.
    // Solo visual: la física y la cámara capó siguen usando el coche por código.
    if (realCarsEnabled()) applyRealCar(this, { paint: this.cfg.paint, night: this._night !== false, lod: !!opts.lite, cfg: this.cfg, seed: opts.seed || 0 })

    this.maxSteer = 0.55
    this.maxForce = 3600 * this.model.stats.accel
    this.topSpeedKmh = opts.topSpeedKmh || RIVAL_TOP_SPEED_KMH
    this.highSpeedBoost = opts.highSpeedBoost || 0
    this.brakeForce = 52
    this._steerCurrent = 0
    this.gear = '1'
    this._gearN = 0
    this.boost = 0
    this.signedSpeedKmh = 0
    this._baseSlip = [0, 1, 2, 3].map((i) => this.vehicle.wheelInfos[i].frictionSlip)
    this._prevSpeed = 0
    // superficies (seco / mojado / grava) y compuesto (temperatura y desgaste por rueda), de la 2.6 web
    this._wheelSurf = [SURFACE_PRESETS.dry, SURFACE_PRESETS.dry, SURFACE_PRESETS.dry, SURFACE_PRESETS.dry]
    this._surfHint = [{ k: null }, { k: null }, { k: null }, { k: null }]
    this.surfaceLabel = SURFACE_PRESETS.dry.name
    this.surfaceId = 'dry'
    this.compound = freshCompound()
    this.compoundLabel = 'Goma óptima · 86° · 0%'
    this.compoundId = 'ok'
    this.slip = 0 // 0..1 rear sliding amount (tyre squeal / HUD)
    this.longAcc = 0
    this.latAcc = 0
    this.frontSlip = 0
    this._thr = 0
    this._brk = 0
    this._pv = new CANNON.Vec3()
    this._pp = new THREE.Vector3().copy(this.chassisBody.position)
    this._pq = new THREE.Quaternion().copy(this.chassisBody.quaternion)
    this.renderPos = new THREE.Vector3().copy(this.chassisBody.position)
    this.renderQuat = new THREE.Quaternion().copy(this.chassisBody.quaternion)
    this._tilt = { p: 0, r: 0, vp: 0, vr: 0 }
    this.tiltQuat = new THREE.Quaternion()
  }

  _buildMesh() {
    // Visual only: rounded body + procedural canvas textures. Physics box is unchanged.
    const root = new THREE.Group()
    const visW = 2.05
    const visL = 4.55
    const tex = carTextures()

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: tex.paint,
      roughnessMap: tex.rough,
      metalness: 0.8,
      roughness: 0.35,
    })
    this.bodyMat = bodyMat
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x0b0b0d, roughness: 0.6, metalness: 0.3, map: tex.carbon })
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x1a2534,
      metalness: 0.9,
      roughness: 0.08,
      transparent: true,
      opacity: 0.72,
    })
    const chromeMat = new THREE.MeshStandardMaterial({ color: 0xb8bcc4, metalness: 1, roughness: 0.18 })

    // Lower body: rounded slab with a gentle wedge (nose lower than tail)
    const lowerGeo = new RoundedBoxGeometry(visW, 0.5, visL, 4, 0.2)
    wedge(lowerGeo, visL, 0.08)
    const body = new THREE.Mesh(lowerGeo, bodyMat)
    body.position.y = 0.05
    body.castShadow = true
    root.add(body)

    // Hood bulge
    const hood = new THREE.Mesh(new RoundedBoxGeometry(visW * 0.86, 0.16, 1.7, 3, 0.07), bodyMat)
    hood.position.set(0, 0.28, 1.3)
    hood.rotation.x = 0.04
    hood.castShadow = true
    root.add(hood)
    this.hoodMesh = hood

    // Wheel-arch flares
    for (const x of [-1, 1]) for (const z of [1.38, -1.38]) {
      const flare = new THREE.Mesh(new THREE.SphereGeometry(0.55, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), bodyMat)
      flare.scale.set(0.42, 0.62, 1.05)
      flare.position.set(x * (visW / 2 - 0.08), 0.1, z)
      flare.castShadow = true
      root.add(flare)
    }

    // Cabin: rounded canopy, tapered top
    const cabGeo = new RoundedBoxGeometry(1.72, 0.56, 1.9, 4, 0.24)
    taperTop(cabGeo, 0.82)
    const cabin = new THREE.Mesh(cabGeo, bodyMat)
    cabin.position.set(0, 0.52, -0.25)
    cabin.castShadow = true
    root.add(cabin)

    const windshield = new THREE.Mesh(new RoundedBoxGeometry(1.5, 0.5, 0.06, 2, 0.03), glassMat)
    windshield.position.set(0, 0.6, 0.68)
    windshield.rotation.x = -0.62
    root.add(windshield)
    const rearGlass = new THREE.Mesh(new RoundedBoxGeometry(1.4, 0.42, 0.06, 2, 0.03), glassMat)
    rearGlass.position.set(0, 0.6, -1.2)
    rearGlass.rotation.x = 0.55
    root.add(rearGlass)
    for (const x of [-0.87, 0.87]) {
      const side = new THREE.Mesh(new RoundedBoxGeometry(0.05, 0.34, 1.3, 2, 0.02), glassMat)
      side.position.set(x * 0.98, 0.6, -0.25)
      root.add(side)
    }

    for (const x of [-1.05, 1.05]) {
      const mirror = new THREE.Mesh(new RoundedBoxGeometry(0.2, 0.12, 0.26, 2, 0.05), chromeMat)
      mirror.position.set(x, 0.46, 0.55)
      root.add(mirror)
    }

    // Front & rear bumpers (carbon), side skirts, rear spoiler
    const bumper = new THREE.Mesh(new RoundedBoxGeometry(visW * 0.98, 0.22, 0.32, 3, 0.1), trimMat)
    bumper.position.set(0, -0.06, 2.18)
    root.add(bumper)
    const rearB = new THREE.Mesh(new RoundedBoxGeometry(visW * 0.98, 0.24, 0.3, 3, 0.1), trimMat)
    rearB.position.set(0, -0.04, -2.2)
    root.add(rearB)
    for (const x of [-1, 1]) {
      const skirt = new THREE.Mesh(new RoundedBoxGeometry(0.1, 0.12, 2.0, 2, 0.04), trimMat)
      skirt.position.set(x * (visW / 2 + 0.01), -0.17, 0)
      root.add(skirt)
    }
    const spoiler = new THREE.Mesh(new RoundedBoxGeometry(1.8, 0.06, 0.38, 2, 0.03), trimMat)
    spoiler.position.set(0, 0.62, -2.05)
    root.add(spoiler)
    for (const x of [-0.7, 0.7]) {
      const st = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.32, 0.12), trimMat)
      st.position.set(x, 0.44, -2.05)
      root.add(st)
    }

    const lightMat = new THREE.MeshStandardMaterial({
      color: 0xfff2cc,
      emissive: 0xffe9a8,
      emissiveIntensity: 1.4,
    })
    this.headLightMeshes = []
    for (const x of [-0.68, 0.68]) {
      const hl = new THREE.Mesh(new THREE.CapsuleGeometry(0.07, 0.3, 4, 10), lightMat.clone())
      hl.rotation.z = Math.PI / 2
      hl.position.set(x, 0.14, 2.27)
      root.add(hl)
      this.headLightMeshes.push(hl)
    }

    const tailMat = new THREE.MeshStandardMaterial({
      color: 0xaa0000,
      emissive: 0xff0000,
      emissiveIntensity: 0.6,
    })
    for (const x of [-0.72, 0.72]) {
      const tl = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.36, 4, 10), tailMat)
      tl.rotation.z = Math.PI / 2
      tl.position.set(x, 0.2, -2.3)
      root.add(tl)
    }

    this.scannerGroup = new THREE.Group()
    this.scannerGroup.position.set(0, 0.28, 2.22)
    const barGeo = new THREE.BoxGeometry(0.14, 0.08, 0.06)
    this.scannerLeds = []
    for (let i = 0; i < 11; i++) {
      const mat = new THREE.MeshStandardMaterial({
        color: 0x220000,
        emissive: 0xff0000,
        emissiveIntensity: 0.05,
      })
      const led = new THREE.Mesh(barGeo, mat)
      led.position.x = (i - 5) * 0.16
      this.scannerGroup.add(led)
      this.scannerLeds.push(led)
    }
    const housing = new THREE.Mesh(
      new THREE.BoxGeometry(1.9, 0.1, 0.1),
      new THREE.MeshStandardMaterial({ color: 0x111111, metalness: 0.7, roughness: 0.4 }),
    )
    housing.position.z = -0.02
    this.scannerGroup.add(housing)
    root.add(this.scannerGroup)

    this.headLightL = new THREE.SpotLight(0xfff0d0, 2.2, 55, Math.PI / 4.5, 0.5, 1)
    this.headLightR = new THREE.SpotLight(0xfff0d0, 2.2, 55, Math.PI / 4.5, 0.5, 1)
    this.headLightL.position.set(-0.7, 0.2, 2.35)
    this.headLightR.position.set(0.7, 0.2, 2.35)
    this.headLightL.target.position.set(-0.9, 0, 16)
    this.headLightR.target.position.set(0.9, 0, 16)
    root.add(this.headLightL, this.headLightL.target, this.headLightR, this.headLightR.target)

    this.scannerLight = new THREE.PointLight(0xff1a1a, 1.8, 8, 2)
    this.scannerLight.position.set(0, 0.35, 2.3)
    root.add(this.scannerLight)

    return root
  }

  /** Pose física antes de cada paso fijo: el render interpola entre esta y la actual. */
  savePrev() {
    const b = this.chassisBody
    this._pp.set(b.position.x, b.position.y, b.position.z)
    this._pq.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w)
  }

  /** Volante del coche por código (cabina): gira con la dirección real de las ruedas. */
  _turnWheel(steer = this._steerCurrent) {
    if (this.steerWheel) this.steerWheel.rotation.z = -(steer || 0) * 2.8
  }

  /** Lee el suelo bajo cada rueda (búsqueda con ventana: barato a 120 Hz). */
  _readSurfaces() {
    const q = this.world && this.world.surfaceAt
    let wet = 0, gravel = 0
    for (let i = 0; i < 4; i++) {
      const w = this.vehicle.wheelInfos[i]
      let spec = SURFACE_PRESETS.dry
      if (q) {
        const hit = w.raycastResult && w.raycastResult.hitPointWorld
        const p = w.isInContact && hit ? hit : w.worldTransform.position
        spec = q(p.x, p.z, this._surfHint[i])
      }
      this._wheelSurf[i] = spec
      if (spec.id === 'gravel') gravel++
      else if (spec.id === 'wet') wet++
    }
    const id = !SURFACE_SYSTEM.enabled ? 'dry' : gravel ? 'gravel' : wet ? 'wet' : 'dry'
    const shown = this._wheelSurf.find((x) => x.id === id) || this._wheelSurf[0]
    this.surfaceId = id
    this.surfaceLabel = shown.name
  }

  /**
   * v2.7 · conducción. Se llama UNA vez por paso fijo de física (antes de world.step), así que
   * todas las fuerzas y amortiguaciones valen lo mismo a 30, 60, 120 o 144 fps.
   * Modelo (conceptos de simuladores tipo TORCS/Speed Dreams, código propio):
   *  - dirección progresiva: el ángulo máximo baja con la velocidad y el volante gira a velocidad
   *    limitada; si el coche derrapa se deja contravolantear más.
   *  - neumáticos: ángulo de deriva por rueda y curva tipo Pacejka simplificada (agarre pleno hasta
   *    ~6°, luego cae hacia una "cola" que depende del coche) → derrapes progresivos y recuperables.
   *  - transferencia de pesos: la suspensión ya carga las ruedas (el límite de agarre de cannon es
   *    carga × coeficiente) y se suma un reparto longitudinal/lateral suave según las aceleraciones.
   *  - frenada y acelerador progresivos, freno de mano que suelta el eje trasero y ayuda a rotar.
   */
  control(h, controls) {
    const b = this.chassisBody
    const veh = this.vehicle
    b.wakeUp()
    // Anti-vuelco: mantiene las ruedas en el suelo si el chasis se inclina demasiado
    const up = _cUp
    b.vectorToWorldFrame(_UP, up)
    if (up.y > 0.15) {
      const lean = Math.acos(Math.max(-1, Math.min(1, up.y)))
      if (lean > 0.14) {
        _UP.cross(up, _cAx)
        if (_cAx.lengthSquared() > 1e-8) {
          _cAx.normalize()
          const strength = (lean - 0.08) * 1150
          b.torque.x -= _cAx.x * strength
          b.torque.y -= _cAx.y * strength
          b.torque.z -= _cAx.z * strength
        }
      }
      // antes: ×0,94 por FOTOGRAMA (a 144 Hz el coche iba el doble de rígido que a 60 Hz)
      const damp = Math.exp(-3.2 * h)
      b.angularVelocity.x *= damp
      b.angularVelocity.z *= damp
    }
    const velocity = b.velocity
    const forward = _cF, side = _cS
    b.vectorToWorldFrame(_FWD, forward)
    b.vectorToWorldFrame(_SIDE, side) // +X local = izquierda del coche (dirección positiva = izquierda)
    let speed = velocity.dot(forward)
    if (!Number.isFinite(speed)) speed = 0
    this.speedKmh = Math.abs(speed) * 3.6
    if (!Number.isFinite(this.speedKmh)) this.speedKmh = 0
    this.signedSpeedKmh = speed * 3.6
    if (this.speedKmh > this.topSpeedKmh) {
      velocity.scale(this.topSpeedKmh / this.speedKmh, velocity)
      speed *= this.topSpeedKmh / this.speedKmh
    }
    const vms = Math.abs(speed)
    const lat = velocity.dot(side)

    // Aceleraciones (para reparto de pesos, cabeceo/balanceo visual y sonido)
    const pv = this._pv
    const ax = (velocity.x - pv.x) / h, ay = (velocity.y - pv.y) / h, az = (velocity.z - pv.z) / h
    pv.set(velocity.x, velocity.y, velocity.z)
    const aLong = Math.max(-25, Math.min(25, ax * forward.x + ay * forward.y + az * forward.z))
    const aLat = Math.max(-25, Math.min(25, ax * side.x + ay * side.y + az * side.z))
    const ka = 1 - Math.exp(-h * 9)
    this.longAcc += (aLong - this.longAcc) * ka
    this.latAcc += (aLat - this.latAcc) * ka

    // --- Dirección progresiva
    const kmh = this.speedKmh
    const lock = 0.12 + 0.43 / (1 + Math.pow(kmh / 65, 1.7)) // 0,55 parado · 0,35 a 60 · 0,20 a 150 · 0,18 a 195
    const beta = vms > 4 ? Math.atan2(lat, vms) : 0 // ángulo de deriva del coche
    const input = Math.max(-1, Math.min(1, Number(controls.steer) || 0))
    let maxA = lock
    // contravolante: girar hacia donde va el coche deja más ángulo (hasta alinear las ruedas con la trayectoria)
    if (input !== 0 && Math.sign(input) === Math.sign(beta) && Math.abs(beta) > 0.05) maxA = Math.min(0.55, lock + Math.abs(beta))
    const target = input * maxA
    const rateIn = 0.6 + 2.4 / (1 + kmh / 120) // rad/s del volante: rápido parado, suave a fondo
    const cur = this._steerCurrent
    const back = Math.abs(target) < Math.abs(cur) || Math.sign(target) !== Math.sign(cur)
    const rate = (back ? 1.8 : 1) * rateIn
    this._steerCurrent = cur + Math.max(-rate * h, Math.min(rate * h, target - cur))
    let steerVal = this._steerCurrent
    // superficies: frenar fuerte en mojado empuja el morro hacia fuera (subviraje), sin tocar el volante
    this._readSurfaces()
    const frontUnder = (this._wheelSurf[0].understeer + this._wheelSurf[1].understeer) * 0.5
    const brkNow = Math.max(0, Math.min(1, Number(controls.brake) || 0))
    if (frontUnder > 0.02 && brkNow > 0.15 && speed > 4) steerVal *= Math.max(0.6, 1 - frontUnder * brkNow)
    veh.setSteeringValue(steerVal, 0)
    veh.setSteeringValue(steerVal, 1)
    this._turnWheel(steerVal)

    // --- Pedales progresivos (el teclado es todo o nada)
    const thrIn = Math.max(0, Math.min(1, Number(controls.throttle) || 0))
    const brkIn = Math.max(0, Math.min(1, Number(controls.brake) || 0))
    this._thr += (thrIn - this._thr) * (1 - Math.exp(-h * (thrIn > this._thr ? 9 : 16)))
    this._brk += (brkIn - this._brk) * (1 - Math.exp(-h * (brkIn > this._brk ? 5.5 : 16)))

    for (let i = 0; i < 4; i++) {
      veh.setBrake(0, i)
      veh.applyEngineForce(0, i)
    }

    // Marcha atrás cuando está parado (<~2 km/h hacia delante) o ya va hacia atrás
    const wantReverse = brkIn > 0 && speed < 0.6
    const wantBrake = brkIn > 0 && !wantReverse && speed > 0.3
    this.gear = wantReverse ? 'R' : this.gear
    this.fx = { brake: wantBrake && brkIn > 0.05, reverse: wantReverse, hb: !!controls.handbrake }
    const ratio = wantReverse ? 1 : this._shift(this.speedKmh)
    this._spool(h, thrIn, wantReverse)

    if (thrIn > 0 && !wantReverse) {
      const rpm = Math.min(1, this.speedKmh / Math.max(40, this.topSpeedKmh))
      const hi = Math.max(0, Math.min(1, (this.speedKmh - 100) / 60))
      const curve = (1.18 - 0.42 * rpm) * (1 + (this.highSpeedBoost || 0) * hi) * ratio * (1 + (this.model.sound.turbo || 0) * this.boost * 0.32)
      const dig = (this._wheelSurf[2].digIn + this._wheelSurf[3].digIn) * 0.5 // grava: la tracción se clava
      const force = this.maxForce * curve * (controls.handbrake ? 0.6 : 1) * (1 - dig * 0.85) * this._thr
      veh.applyEngineForce(-force, 2)
      veh.applyEngineForce(-force, 3)
    }

    if (wantReverse) {
      const rev = speed < -7 ? 0 : 5600 // ~25 km/h máximo marcha atrás
      veh.applyEngineForce(rev, 2)
      veh.applyEngineForce(rev, 3)
      this.gear = 'R'
      if (speed > -5) {
        b.vectorToWorldFrame(_BACK, _cT)
        const cur2 = velocity.dot(_cT)
        if (cur2 < 5) {
          const add = Math.min(14, 5 - cur2) * Math.min(1, h * 4)
          velocity.x += _cT.x * add
          velocity.z += _cT.z * add
        }
      }
    } else if (wantBrake) {
      const p = this.brakeForce * Math.max(0.15, this._brk)
      for (let i = 0; i < 4; i++) veh.setBrake(p * (i < 2 ? 1.18 : 0.82), i)
    } else if (thrIn === 0 && this.speedKmh > 10) {
      const eb = 4.2 + (5 - (this._gearN || 0)) * 0.35 // freno motor al soltar
      veh.setBrake(eb, 2)
      veh.setBrake(eb, 3)
    }

    const onGround = this.wheelsOnGround()
    // Ayuda de salida desde parado (que un "Recolocar" nunca deje al jugador clavado)
    if (thrIn > 0 && !wantReverse && this.speedKmh < 12 && onGround >= 1) {
      const boost = (12 - this.speedKmh) * 280
      b.applyForce(_cT.set(forward.x * boost, forward.y * boost, forward.z * boost))
    }

    // --- Neumáticos: ángulo de deriva por rueda + curva tipo Pacejka simplificada
    const drift = this.model.stats.drift
    // freno de mano progresivo (~0,2 s): un toque coloca el coche, mantenerlo lo cruza más
    this._hb = (this._hb || 0) + ((controls.handbrake ? 1 : 0) - (this._hb || 0)) * (1 - Math.exp(-h * (controls.handbrake ? 7 : 12)))
    const tail = Math.max(0.62, Math.min(0.9, 0.8 / Math.sqrt(drift)))
    const PEAK = 0.11
    const wt = Math.max(-0.16, Math.min(0.16, (-this.longAcc / 9.81) * 0.2)) // frenando carga el morro
    const lt = Math.max(-0.12, Math.min(0.12, (this.latAcc / 9.81) * 0.12)) // en curva carga el exterior
    const cs = Math.cos(steerVal), sn = Math.sin(steerVal)
    let rearA = 0, frontA = 0
    const absV = Math.abs(speed), braking = brkNow > 0.2 && speed > 0.3
    for (let i = 0; i < 4; i++) {
      const w = veh.wheelInfos[i]
      const surf = this._wheelSurf[i], rub = this.compound[i]
      const front = i < 2
      // dirección de la rueda (las delanteras giradas por la dirección)
      const fx = front ? forward.x * cs + side.x * sn : forward.x
      const fz = front ? forward.z * cs + side.z * sn : forward.z
      const sx = front ? side.x * cs - forward.x * sn : side.x
      const sz = front ? side.z * cs - forward.z * sn : side.z
      b.getVelocityAtWorldPoint(w.chassisConnectionPointWorld, _cV)
      const vl = _cV.x * fx + _cV.z * fz
      const vs = _cV.x * sx + _cV.z * sz
      const gate = Math.min(1, Math.abs(vl) / 4) // a paso de peatón no hay "deriva"
      const alpha = Math.atan2(Math.abs(vs), Math.abs(vl) + 0.5) * gate
      if (front) frontA = Math.max(frontA, alpha); else rearA = Math.max(rearA, alpha)
      // compuesto: calor y desgaste por rueda; la goma gastada adelanta un poco la cima y baja la cola
      // de la MISMA curva de la 2.7 (no se añade una segunda curva: la sensación de conducción no cambia)
      if (w.isInContact) stepCompound(rub, h, { slipRad: alpha, speed: absV, surfaceId: surf.id, braking, handbrake: !!controls.handbrake, rear: !front })
      const mod = compoundMods(rub)
      const peak = PEAK * mod.peakScale, tl = Math.max(0.55, tail - mod.falloffAdd)
      let g = 1
      if (alpha > peak) { const x = (alpha - peak) / 0.32; g = tl + (1 - tl) * Math.exp(-x * x * 2.4) }
      let f = this._baseSlip[i] * g * (front ? 1 + wt : 1 - wt) * surf.grip * mod.grip
      const leftWheel = i % 2 === 0 // ruedas en +X local = izquierda
      f *= 1 + (leftWheel ? -lt : lt)
      if (!front && this._hb > 0) f *= 1 - this._hb * Math.max(0.3, 1 - Math.abs(beta) / 0.7) * (1 - 0.42 / Math.sqrt(drift)) // muy cruzado, la trasera vuelve a agarrar
      w.frictionSlip = Math.max(0.75, f)
    }
    this.slip += (Math.min(1, rearA / 0.35) - this.slip) * (1 - Math.exp(-h * 8))
    this.frontSlip = frontA
    if (((this._rdN = (this._rdN || 0) + 1) & 15) === 0) { // texto del HUD ~8 veces/s, sin basura en cada paso
      const rubber = compoundReadout(this.compound)
      this.compoundLabel = rubber.text
      this.compoundId = rubber.id
    }
    // grava: resistencia a la rodadura (frena sin quitar la dirección)
    const drag = (this._wheelSurf[0].drag + this._wheelSurf[1].drag + this._wheelSurf[2].drag + this._wheelSurf[3].drag) * 0.25
    if (drag > 0 && onGround >= 2 && vms > 1) {
      const vx = b.velocity, sp = Math.hypot(vx.x, vx.z) || 1
      b.applyForce(_cT.set((-vx.x / sp) * drag, 0, (-vx.z / sp) * drag))
    }

    if (controls.handbrake) {
      veh.setBrake(22, 2)
      veh.setBrake(22, 3)
      // freno de mano + volante: un empujón de giro para entrar derrapando (no si ya gira muy rápido)
      const yaw = b.angularVelocity.dot(up)
      // el empujón se apaga a medida que el coche ya va cruzado (así no hace trompo solo)
      const room = Math.max(0, 1 - Math.abs(beta) / 0.4)
      if (vms > 8 && Math.abs(input) > 0.1 && Math.abs(yaw) < 1.5 && onGround >= 2 && room > 0) {
        const tq = input * 2600 * Math.min(1, vms / 16) * room
        b.torque.x += up.x * tq; b.torque.y += up.y * tq; b.torque.z += up.z * tq
      }
    }
    // Carga aerodinámica (alerón): más agarre a alta velocidad, solo con ruedas en el suelo
    if (onGround >= 2 && vms > 15) {
      const down = (0.6 + this.downforce * 1.4) * vms * vms * 0.63
      b.applyForce(_cT.set(-up.x * down, -up.y * down, -up.z * down))
      for (let i = 0; i < 4; i++) veh.wheelInfos[i].frictionSlip *= 1 + this.downforce * 0.06 * Math.min(1, vms / 40)
    }
    // Ayuda de estabilidad: frena el trompo si el coche se va y el piloto no está contravolanteando
    const counter = input !== 0 && Math.sign(input) === Math.sign(beta)
    if (this.assist && !controls.handbrake && !counter && vms > 8 && this.slip > 0.3) {
      const av = b.angularVelocity
      const k = (1 - Math.exp(-h * 3.2)) * (this.slip - 0.3)
      av.y -= av.y * k
    }
    // contravolante: el coche responde (frena el giro) para poder sostener y recuperar el derrape
    if (this.assist && !controls.handbrake && counter && vms > 8 && this.slip > 0.2) {
      const av = b.angularVelocity
      av.y -= av.y * (1 - Math.exp(-h * 5)) * Math.min(1, Math.abs(input) * 1.5)
    }
    // tope suave de giro en derrape: cruzado sí, trompo a la primera no
    if (this.assist && vms > 8 && onGround >= 2) {
      const av = b.angularVelocity, cap = 1.4
      if (Math.abs(av.y) > cap) av.y -= (av.y - Math.sign(av.y) * cap) * (1 - Math.exp(-h * 6))
    }
  }

  /**
   * Render: interpola entre el paso de física anterior y el actual (alpha = resto del acumulador)
   * y añade el cabeceo/balanceo visual de la carrocería (muelle amortiguado). Una vez por fotograma.
   */
  renderPose(alpha, dt) {
    if (this.remote) return
    const b = this.chassisBody
    const rp = this.renderPos, rq = this.renderQuat
    rp.set(b.position.x, b.position.y, b.position.z)
    rp.lerpVectors(this._pp, rp, alpha)
    _qa.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w)
    rq.slerpQuaternions(this._pq, _qa, alpha)
    // carrocería: frenar hunde el morro, acelerar lo levanta, en curva se inclina hacia fuera
    const t = this._tilt
    const tp = Math.max(-0.05, Math.min(0.045, -this.longAcc * 0.0055))
    const tr = Math.max(-0.055, Math.min(0.055, this.latAcc * 0.0065))
    let left = Math.min(0.1, Math.max(0, dt))
    while (left > 1e-4) {
      const s = Math.min(left, 1 / 120)
      t.vp += (90 * (tp - t.p) - 2 * 0.55 * 9.5 * t.vp) * s; t.p += t.vp * s
      t.vr += (90 * (tr - t.r) - 2 * 0.55 * 9.5 * t.vr) * s; t.r += t.vr * s
      left -= s
    }
    this.tiltQuat.setFromEuler(_eT.set(t.p, 0, t.r, 'YXZ'))
    this.mesh.position.copy(rp)
    this.mesh.quaternion.copy(rq).multiply(this.tiltQuat)
    _qa.invert()
    _qb.copy(rq).multiply(_qa) // rotación física → interpolada
    for (let i = 0; i < this.vehicle.wheelInfos.length; i++) {
      this.vehicle.updateWheelTransform(i)
      const tr2 = this.vehicle.wheelInfos[i].worldTransform
      _va.set(tr2.position.x - b.position.x, tr2.position.y - b.position.y, tr2.position.z - b.position.z).applyQuaternion(_qb)
      this.wheelMeshes[i].position.set(rp.x + _va.x, rp.y + _va.y, rp.z + _va.z)
      this.wheelMeshes[i].quaternion.set(tr2.quaternion.x, tr2.quaternion.y, tr2.quaternion.z, tr2.quaternion.w).premultiply(_qb)
    }

    this.scannerPhase += dt * 3.2
    const sweep = (Math.sin(this.scannerPhase) + 1) / 2
    const center = sweep * 10
    const glowMul = this._night === false ? 0.18 : 1.15
    for (let i = 0; i < this.scannerLeds.length; i++) {
      const d = Math.abs(i - center)
      this.scannerLeds[i].material.emissiveIntensity = Math.max(0.04, 2.4 - d * 1.15) * glowMul
    }
    if (this.scannerLight) {
      this.scannerLight.position.x = (sweep - 0.5) * 1.6
      const base = this._night === false ? 0.25 : 1.4
      this.scannerLight.intensity = base + Math.sin(this.scannerPhase * 2) * 0.2 * glowMul
    }
  }

  /** Compatibilidad: un paso de control + pose sin interpolar (el bucle del juego usa savePrev/control/renderPose). */
  update(dt, controls) {
    this.savePrev()
    this.control(dt, controls)
    this.renderPose(1, dt)
  }

  /** Six ratios. Low gear multiplies torque; the shift points match the engine sound. */
  _shift(kmh) {
    const up = [34, 64, 98, 134, 170]
    const down = [22, 50, 82, 118, 152]
    const ratio = [1.15, 1.06, 1, 0.94, 0.9, 0.86]
    let g = this._gearN || 0
    if (g < 5 && kmh > up[g]) g++
    else if (g > 0 && kmh < down[g - 1]) g--
    this._gearN = g
    this.gear = String(g + 1)
    return ratio[g]
  }

  /** Turbo lag. A bigger turbo number spools slower and hits harder. */
  _spool(dt, throttle, reverse) {
    const turbo = this.model?.sound?.turbo || 0
    if (this.boost == null) this.boost = 0
    if (turbo <= 0 || reverse) {
      this.boost += (0 - this.boost) * Math.min(1, dt * 7)
      return
    }
    const flow = Math.min(1, this.speedKmh / (42 + turbo * 55))
    const target = throttle > 0.18 ? flow * (0.4 + 0.6 * Math.min(1, throttle)) : 0
    const rate = target > this.boost ? 2.6 - turbo * 1.3 : 6 + turbo * 2
    this.boost += (target - this.boost) * Math.min(1, dt * rate)
  }

  /** Place the car at a world pose, zeroing velocities. */
  teleport(x, y, z, yaw) {
    const b = this.chassisBody
    b.velocity.set(0, -1.2, 0)
    b.angularVelocity.set(0, 0, 0)
    b.force.set(0, 0, 0)
    b.torque.set(0, 0, 0)
    b.position.set(x, y, z)
    b.quaternion.setFromEuler(0, yaw || 0, 0)
    b.wakeUp()
    this._steerCurrent = 0
    this.gear = '1'
    this._gearN = 0
    this.boost = 0
    for (let i = 0; i < 4; i++) {
      this.vehicle.setBrake(0, i)
      this.vehicle.applyEngineForce(0, i)
      const w = this.vehicle.wheelInfos[i]
      w.raycastResult.reset()
      w.isInContact = false
      w.suspensionForce = 0
      w.engineForce = 0
      w.brake = 0
    }
    this.mesh.position.copy(b.position)
    this.mesh.quaternion.copy(b.quaternion)
    // sin estela de interpolación ni inclinación heredada tras recolocar
    this._pp.copy(b.position); this._pq.copy(b.quaternion)
    this.renderPos.copy(b.position); this.renderQuat.copy(b.quaternion)
    this._pv.set(b.velocity.x, b.velocity.y, b.velocity.z)
    this.longAcc = 0; this.latAcc = 0; this._thr = 0; this._brk = 0
    Object.assign(this._tilt, { p: 0, r: 0, vp: 0, vr: 0 }); this.tiltQuat.identity()
  }

  /** Remote car: kinematic body driven by network snapshots (still bumps local cars). */
  makeRemote() {
    const b = this.chassisBody
    b.type = CANNON.Body.KINEMATIC
    b.mass = 0
    b.updateMassProperties()
    b.velocity.set(0, 0, 0)
    this.vehicle.removeFromWorld(this.world)
    this.remote = true
  }

  setPose(x, y, z, qx, qy, qz, qw, kmh = 0, steer = 0) {
    const b = this.chassisBody
    b.position.set(x, y, z)
    b.quaternion.set(qx, qy, qz, qw)
    this.speedKmh = kmh
    this.mesh.position.copy(b.position)
    this.mesh.quaternion.copy(b.quaternion)
    this.renderPos.copy(b.position); this.renderQuat.copy(b.quaternion)
    this.vehicle.setSteeringValue(steer, 0)
    this.vehicle.setSteeringValue(steer, 1)
    for (let i = 0; i < 4; i++) {
      this.vehicle.updateWheelTransform(i)
      const t = this.vehicle.wheelInfos[i].worldTransform
      this.wheelMeshes[i].position.copy(t.position)
      this.wheelMeshes[i].quaternion.copy(t.quaternion)
    }
  }

  hasBadState() {
    const p = this.chassisBody.position
    const v = this.chassisBody.velocity
    const a = this.chassisBody.angularVelocity
    const vals = [p.x, p.y, p.z, v.x, v.y, v.z, a.x, a.y, a.z]
    if (vals.some((n) => !Number.isFinite(n))) return true
    // Sunken into the ground plane (the old stuck-at-first-curve failure)
    if (p.y < 0.12 || p.y > 40) return true
    if (v.length() > 120) return true
    return false
  }

  wheelsOnGround() {
    return this.vehicle.numWheelsOnGround || 0
  }

  isOverturned() {
    const up = new CANNON.Vec3()
    this.chassisBody.vectorToWorldFrame(new CANNON.Vec3(0, 1, 0), up)
    return up.y < 0.35
  }

  setTimeOfDay(mode) {
    const night = mode !== 'day'
    this._night = night
    // Stronger night headlights (physically based units: candela, decay 1)
    const spot = night ? 60 : 0.08
    if (this.headLightL) {
      this.headLightL.intensity = spot
      this.headLightR.intensity = spot
      this.headLightL.distance = night ? 95 : 20
      this.headLightR.distance = night ? 95 : 20
    }
    for (const m of this.headLightMeshes) {
      m.material.emissiveIntensity = night ? 2.0 : 0.2
      // cheap additive glow sprite on each headlight (no extra lights)
      if (!m.userData.glow) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture(), color: 0xfff0d0, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0.85 }))
        sp.scale.set(0.55, 0.55, 1); sp.renderOrder = 3; m.add(sp); m.userData.glow = sp
      }
      m.userData.glow.visible = night
    }
    if (this.scannerLight) {
      this.scannerLight.intensity = night ? 2.4 : 0.25
      this.scannerLight.distance = night ? 10 : 4
    }
  }

  getPosition() {
    return this.chassisBody.position
  }

  getQuaternion() {
    return this.chassisBody.quaternion
  }

  getForward(out = new THREE.Vector3()) {
    const q = this.chassisBody.quaternion
    out.set(0, 0, 1).applyQuaternion(q)
    return out
  }

  dispose() {
    this._disposed = true; forgetRealCar(this)
    if (!this.remote) this.vehicle.removeFromWorld(this.world)
    this.world.removeBody(this.chassisBody)
    this.scene.remove(this.mesh)
    for (const w of this.wheelMeshes) this.scene.remove(w)
  }
}
