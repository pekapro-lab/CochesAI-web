// @ts-nocheck
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { liveryTexture, doorTexture, hoodTexture, FINISHES } from './CarModels.js'

// "Car Concept" — Khronos glTF Sample Assets, CC-BY 4.0 (ver CREDITS.md)
const BASE = import.meta.env.BASE_URL || '/'
const _gltfP = {}
const _matCache = new Map() // rivals: one material set per colour
let _hdrTex = null
const _models = new Set()

export const realCarsEnabled = () => localStorage.getItem('cochesai-realista') !== 'no'

function loadGltf(lod) {
  const k = lod ? 'lod' : 'full'
  if (!_gltfP[k]) {
    const l = new GLTFLoader(); l.setMeshoptDecoder(MeshoptDecoder)
    _gltfP[k] = l.loadAsync(BASE + (lod ? 'models/car-concept-lod.glb' : 'models/car-concept.glb')).then((g) => {
      if (lod) { // LOD: sin interior ni limpiaparabrisas (no se ven desde fuera)
        const drop = []; g.scene.traverse((o) => { if (/^Interior|Wiper/.test(o.name) && !/SteeringCylinder/.test(o.name)) drop.push(o) })
        for (const o of drop) o.removeFromParent()
      }
      bakeCarFrame(g.scene)
      return g
    })
  }
  return _gltfP[k]
}

/** Descarga y prepara los dos GLB ya en el menú: así en la parrilla el cambio a la carrocería realista
 *  ocurre antes del primer fotograma y no a mitad de la cuenta atrás (congelones justo en el «¡YA!»). */
export function preloadRealCars() {
  if (!realCarsEnabled()) return
  for (const lod of [false, true]) loadGltf(lod).catch(() => {})
}

const isPaint = (m, meshName) => /color1|paint/i.test(m?.name || '') && !/interior|seat/i.test(meshName || '')

/**
 * Vinilos sobre la carrocería realista. El GLB no trae UVs pensadas para rotular, así que cada vértice de
 * pintura guarda su posición en el "marco del coche" normalizada (x = lado -1..1, y = altura 0..1,
 * z = largo 0 detrás..1 delante) y su normal. El shader proyecta con eso la misma textura de vinilo del
 * coche por código (desde arriba, de lado y de frente) y pega el dorsal en las puertas y el escudo en el capó.
 * Se calcula una vez por GLB (la geometría la comparten todos los coches).
 */
function bakeCarFrame(scene) {
  scene.updateMatrixWorld(true)
  const wn = ['WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR'].map((n) => scene.getObjectByName(n))
  if (wn.some((w) => !w)) return
  const c = wn.map((w) => new THREE.Vector3().setFromMatrixPosition(w.matrixWorld))
  const dir = c[0].clone().add(c[1]).sub(c[2]).sub(c[3]); dir.y = 0
  const R = new THREE.Matrix4().makeRotationY(-Math.atan2(dir.x, dir.z))
  const meshes = [], seen = new Set()
  scene.traverse((o) => {
    if (!o.isMesh || !o.geometry.attributes.normal) return
    if (![].concat(o.material).some((m) => isPaint(m, o.name))) return
    if (seen.has(o.geometry)) o.geometry = o.geometry.clone()
    seen.add(o.geometry); meshes.push(o)
  })
  const box = new THREE.Box3(), v = new THREE.Vector3(), nm = new THREE.Matrix3(), M = new THREE.Matrix4()
  const raw = meshes.map((o) => {
    M.multiplyMatrices(R, o.matrixWorld); nm.getNormalMatrix(M)
    const P = o.geometry.attributes.position, N = o.geometry.attributes.normal
    const pos = new Float32Array(P.count * 3), nor = new Float32Array(P.count * 3)
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(M); box.expandByPoint(v); pos.set([v.x, v.y, v.z], i * 3)
      v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize(); nor.set([v.x, v.y, v.z], i * 3)
    }
    return { o, pos, nor }
  })
  const hw = Math.max(Math.abs(box.min.x), Math.abs(box.max.x)) || 1, hy = box.max.y - box.min.y || 1, lz = box.max.z - box.min.z || 1
  // alerones: altura de la zaga (en el marco girado del GLB) donde se anclan el labio y las alas
  const front = c[0].clone().add(c[1]).multiplyScalar(0.5), rearC = c[2].clone().add(c[3]).multiplyScalar(0.5)
  const u = front.distanceTo(rearC) / 2.7 // unidades del GLB por metro
  const tail = box.min.z, lipZ = tail + 0.14 * u, wingZ = tail + 0.34 * u
  let lipY = box.min.y, wingY = box.min.y
  for (const { pos } of raw) for (let i = 0; i < pos.length; i += 3) {
    if (Math.abs(pos[i]) > 0.6 * u) continue
    const y = pos[i + 1], z = pos[i + 2]
    if (Math.abs(z - lipZ) < 0.1 * u) lipY = Math.max(lipY, y)
    if (Math.abs(z - wingZ) < 0.1 * u) wingY = Math.max(wingY, y)
  }
  scene.userData.carFrame = { yaw: Math.atan2(dir.x, dir.z), u, lipY, lipZ, wingY, wingZ }
  for (const { o, pos, nor } of raw) {
    for (let i = 0; i < pos.length; i += 3) {
      pos[i] /= hw; pos[i + 1] = (pos[i + 1] - box.min.y) / hy; pos[i + 2] = (pos[i + 2] - box.min.z) / lz
    }
    o.geometry.setAttribute('aCar', new THREE.BufferAttribute(pos, 3))
    o.geometry.setAttribute('aCarN', new THREE.BufferAttribute(nor, 3))
  }
}

/** Zonas de rotulación en coordenadas normalizadas del coche (ajustadas al Car Concept). */
// por vinilo: x,y = escala/desplazamiento de U en los laterales; z = V fija arriba/frente (<0 = normal)
const VINYL_MAP = {
  default: new THREE.Vector3(1, 0, -1),
  rayas: new THREE.Vector3(0, 0.1, -1), // rayas racing: capó, techo y morro; laterales lisos
  doble: new THREE.Vector3(0.36, 0, 0.15), // dos franjas en los laterales + franja central arriba
  franja: new THREE.Vector3(1, 0, 0.1), // franja diagonal solo en los laterales
  llamas: new THREE.Vector3(1, 0, 0.05), // llamas desde el morro por los laterales
}
const DOOR = new THREE.Vector4(0.30, 0.64, 0.17, 0.66) // z0, z1, y0, y1 (puerta: dorsal + patrocinador + pegatina)
const HOOD = new THREE.Vector4(0.79, 0.93, 0.26, 0) // z0, z1, medio ancho x

/**
 * Llamas para la carrocería realista. La textura de vinilo del coche por código se estira el doble a lo largo
 * (4,2 m en 512 px frente a 1 m en 256 px) y las llamas salían como rayas. Aquí se dibujan en metros reales
 * (1024 × 256 ≈ 244 px/m en los dos ejes): lenguas que salen del morro, se curvan y acaban en punta,
 * con núcleo claro, cuerpo del color del vinilo y filete oscuro.
 * Lienzo: x = metros desde el morro hacia atrás, fila de arriba = techo (así lo lee el shader de lado).
 */
function realFlameTexture(cfg) {
  const key = `rflame|${cfg.paint}|${cfg.vinylColor}|${cfg.finish}`
  if (_flameCache.has(key)) return _flameCache.get(key)
  const W = 1024, H = 256, c = document.createElement('canvas'); c.width = W; c.height = H
  const g = c.getContext('2d')
  g.drawImage(liveryTexture({ ...cfg, vinyl: 'ninguno' }).image, 0, 0, W, H)
  const PX = W / 4.2, mx = (m) => m * PX, my = (m) => (1 - m) * H // x: metros desde el morro · y: altura 0..1 (arriba = techo)
  const vc = new THREE.Color(cfg.vinylColor || '#ff7a1a')
  const hex = (col) => '#' + col.getHexString()
  const light = hex(new THREE.Color('#fff2a8').lerp(vc, 0.15)), mid = hex(vc.clone().lerp(new THREE.Color('#ffc21a'), 0.45)), body = hex(vc), deep = hex(vc.clone().multiplyScalar(0.6))
  // lengua: eje ondulado (S) que se afila y remata en punta curvada hacia arriba, como las llamas hot rod
  const tongue = (y0, L, t, A, ph, curl, x0 = 0) => {
    const n = 36, up = [], dn = []
    for (let i = 0; i <= n; i++) {
      const f = i / n, x = x0 + f * L
      const cy = y0 + A * Math.sin(ph + f * Math.PI * 1.6) * f + curl * f * f * f
      const w = t * Math.pow(1 - f, 0.75) * (0.55 + 0.45 * Math.min(1, f * 6))
      up.push([mx(x), my(cy + w / 2)]); dn.push([mx(x), my(cy - w / 2)])
    }
    g.beginPath(); g.moveTo(up[0][0], up[0][1])
    for (const q of up) g.lineTo(q[0], q[1])
    for (let i = dn.length - 1; i >= 0; i--) g.lineTo(dn[i][0], dn[i][1])
    g.closePath()
  }
  // [altura 0..1, largo m, grosor, amplitud, fase, curva de la punta]
  const T = [[0.27, 1.5, 0.16, 0.05, 0.4, 0.06], [0.36, 2.2, 0.2, 0.09, 2.2, 0.14], [0.45, 1.75, 0.19, 0.08, 4.0, 0.1], [0.53, 2.55, 0.2, 0.1, 1.2, 0.16], [0.62, 1.6, 0.16, 0.07, 3.1, 0.1], [0.69, 1.1, 0.11, 0.05, 5.0, 0.08]]
  const nose = () => { g.beginPath(); g.moveTo(0, my(0.2)); g.lineTo(mx(0.55), my(0.22)); g.quadraticCurveTo(mx(0.8), my(0.45), mx(0.55), my(0.74)); g.lineTo(0, my(0.76)); g.closePath() }
  g.lineJoin = 'round'
  // filete oscuro, cuerpo del color del vinilo (degradado hacia atrás) y núcleo amarillo-blanco más corto
  g.strokeStyle = 'rgba(12,10,14,0.92)'; g.lineWidth = 8
  nose(); g.stroke(); for (const [y0, L, t, A, ph, cu] of T) { tongue(y0, L, t, A, ph, cu); g.stroke() }
  const gr = g.createLinearGradient(0, 0, mx(2.6), 0); gr.addColorStop(0, mid); gr.addColorStop(0.35, body); gr.addColorStop(1, deep)
  g.fillStyle = gr; nose(); g.fill(); for (const [y0, L, t, A, ph, cu] of T) { tongue(y0, L, t, A, ph, cu); g.fill() }
  const core = g.createLinearGradient(0, 0, mx(1.6), 0); core.addColorStop(0, light); core.addColorStop(1, mid)
  g.fillStyle = core; for (const [y0, L, t, A, ph, cu] of T) { tongue(y0, L * 0.6, t * 0.45, A * 0.8, ph, cu * 0.6) ; g.fill() }
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; tx.anisotropy = 4
  _flameCache.set(key, tx)
  return tx
}
const _flameCache = new Map()

let _carbon = null
const carbonMat = () => _carbon || (_carbon = new THREE.MeshPhysicalMaterial({ name: 'SpoilerCarbon', color: 0x16171b, roughness: 0.32, metalness: 0.25, clearcoat: 1, clearcoatRoughness: 0.05 }))
/** Alerón del garaje anclado a la zaga del GLB (mismas medidas que el del coche por código). */
function addRealSpoiler(src, sp, cf) {
  if (!cf || !sp || sp === 'ninguno') return null
  const { u, lipY, lipZ, wingY, wingZ } = cf
  const g = new THREE.Group(); g.name = 'RealSpoiler'
  const mat = carbonMat()
  const box = (w, h, d, x, y, z, r = 0.02) => { const m = new THREE.Mesh(new RoundedBoxGeometry(w * u, h * u, d * u, 2, r * u), mat); m.position.set(x * u, y, z); m.castShadow = true; g.add(m); return m }
  if (sp === 'labio') {
    const lip = box(1.5, 0.05, 0.2, 0, lipY + 0.025 * u, lipZ); lip.rotation.x = 0.22
  } else {
    const ala = sp === 'ala', hi = (ala ? 0.36 : 0.22) * u
    const wing = box(ala ? 1.86 : 1.7, 0.05, ala ? 0.42 : 0.34, 0, wingY + hi, wingZ, 0.025); wing.rotation.x = 0.1
    for (const x of [-0.52, 0.52]) box(0.05, hi / u + 0.04, 0.13, x, wingY + hi / 2, wingZ + 0.02 * u, 0.01)
    if (ala) for (const x of [-0.94, 0.94]) box(0.025, 0.2, 0.48, x, wingY + hi, wingZ, 0.008)
  }
  const wrap = new THREE.Group(); wrap.rotation.y = cf.yaw // marco girado del GLB → escena del GLB
  wrap.add(g); src.add(wrap)
  return wrap
}

/** Estilo de llanta sobre las llantas del GLB: la forma es la del modelo; cambian acabado y bicolor. */
const RIM_STYLE = {
  radios: { m: 1, r: 0.18, inner: '#2a2c31' },
  malla: { m: 0.85, r: 0.42, dim: 0.72, inner: 'same' },
  disco: { m: 0.25, r: 0.22, inner: 'same' },
  estrella: { m: 1, r: 0.05, env: 2.6, inner: '#0d0e11' },
  turbina: { m: 0.9, r: 0.26, inner: '#c9a24a' },
}
function styleRim(m, cfg) {
  const st = RIM_STYLE[cfg.rims] || RIM_STYLE.radios
  const col = new THREE.Color(cfg.rimColor || '#c8ccd4')
  if (/^rim2$/i.test(m.name)) {
    m.color.copy(col).multiplyScalar(st.dim || 1); m.metalness = st.m; m.roughness = st.r; if (st.env) m.envMapIntensity = st.env
  } else if (/^rim1$/i.test(m.name)) {
    if (st.inner === 'same') m.color.copy(col).multiplyScalar(0.8); else m.color.set(st.inner)
    m.metalness = st.inner === '#c9a24a' ? 1 : st.m; m.roughness = Math.max(0.2, st.r)
  } else if (/^brake$/i.test(m.name)) {
    // pinzas de freno pintadas: del color del vinilo si tiene color, si no rojo racing
    const vc = new THREE.Color(cfg.vinylColor || '#ffffff'), hsl = vc.getHSL({})
    m.color.set(hsl.s > 0.3 && hsl.l > 0.15 && hsl.l < 0.85 ? vc : new THREE.Color('#d81e1e')); m.metalness = 0.2; m.roughness = 0.35
  }
}

function addLivery(m, cfg, seed) {
  const finish = FINISHES.find((f) => f.id === cfg.finish) || FINISHES[0]
  // el acabado elegido manda (antes la pintura del GLB siempre era metalizada)
  if (finish.id === 'mate') { m.roughness = 0.7; m.metalness = 0.05; m.clearcoat = 0; m.envMapIntensity = 0.9 }
  else if (finish.id === 'cromo') { m.roughness = 0.08; m.metalness = 1; m.clearcoat = 0.4; m.envMapIntensity = 2.2 }
  else { m.roughness = Math.min(0.3, finish.roughness); m.metalness = finish.id === 'brillo' ? 0.15 : finish.id === 'perla' ? 0.35 : 0.6; m.clearcoat = 1; m.clearcoatRoughness = Math.min(0.08, finish.ccr); m.envMapIntensity = finish.id === 'brillo' ? 1.1 : finish.id === 'perla' ? 1.3 : 1.5 }
  // negro (y colores muy oscuros) con brillo: sin escamas metálicas y con menos reflejo difuso; si no, el entorno
  // claro del garaje lo dejaba gris plata. El barniz sigue dando el brillo nítido.
  const pc = new THREE.Color(cfg.paint || '#888888'), lum = 0.2126 * pc.r + 0.7152 * pc.g + 0.0722 * pc.b
  if (lum < 0.06 && finish.id !== 'mate' && finish.id !== 'cromo') { m.metalness = 0; m.roughness = 0.16; m.envMapIntensity = 0.4; m.clearcoatRoughness = 0.03 }
  if (!cfg.vinyl && !cfg.number && !cfg.sticker) return m
  m.color.set(0xffffff) // el color va en la textura del vinilo (como en el coche por código)
  const u = {
    uLivery: { value: cfg.vinyl === 'llamas' ? realFlameTexture(cfg) : liveryTexture(cfg) },
    uDoorTex: { value: doorTexture(cfg, seed) },
    uHoodTex: { value: hoodTexture(cfg, seed) },
    uDoor: { value: DOOR }, uHood: { value: HOOD },
    uMap: { value: VINYL_MAP[cfg.vinyl] || VINYL_MAP.default },
  }
  m.userData.livery = u
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u)
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aCar;\nattribute vec3 aCarN;\nvarying vec3 vCar;\nvarying vec3 vCarN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCar = aCar; vCarN = aCarN;')
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uLivery, uDoorTex, uHoodTex;\nuniform vec4 uDoor, uHood;\nuniform vec3 uMap;\nvarying vec3 vCar;\nvarying vec3 vCarN;')
      .replace('#include <map_fragment>', /* glsl */`#include <map_fragment>
      {
        vec3 nC = normalize(vCarN);
        float wTop = smoothstep(0.35, 0.75, nC.y);
        float wFront = (1.0 - wTop) * smoothstep(0.6, 0.9, abs(nC.z));
        float wSide = max(0.0, 1.0 - wTop - wFront);
        float tv = uMap.z >= 0.0 ? uMap.z : 1.0 - vCar.z;
        float fv = uMap.z >= 0.0 ? uMap.z : vCar.y;
        vec3 liv = texture2D(uLivery, vec2(uMap.y + (1.0 - vCar.z) * uMap.x, vCar.y)).rgb * wSide
                 + texture2D(uLivery, vec2(0.5 + 0.5 * vCar.x, tv)).rgb * wTop
                 + texture2D(uLivery, vec2(0.5 + 0.5 * vCar.x, fv)).rgb * wFront;
        // puertas: dorsal y patrocinador, legibles en los dos lados
        vec2 d = vec2((vCar.z - uDoor.x) / (uDoor.y - uDoor.x), (vCar.y - uDoor.z) / (uDoor.w - uDoor.z));
        if (nC.x > 0.0) d.x = 1.0 - d.x;
        if (d.x > 0.0 && d.x < 1.0 && d.y > 0.0 && d.y < 1.0) {
          vec4 dc = texture2D(uDoorTex, d);
          liv = mix(liv, dc.rgb, dc.a * smoothstep(0.55, 0.8, abs(nC.x)));
        }
        // capó: escudo y patrocinador (se leen desde detrás del coche)
        vec2 hd = vec2((uHood.z - vCar.x) / (2.0 * uHood.z), (vCar.z - uHood.x) / (uHood.y - uHood.x));
        if (hd.x > 0.0 && hd.x < 1.0 && hd.y > 0.0 && hd.y < 1.0) {
          vec4 hc = texture2D(uHoodTex, hd);
          liv = mix(liv, hc.rgb, hc.a * wTop);
        }
        diffuseColor.rgb *= liv;
      }`)
  }
  m.customProgramCacheKey = () => 'car-livery-v5'
  return m
}

function fixMat(m0, paint, meshName, shared, cfg, seed) {
  const key = m0.uuid + '|' + (paint || '') + (cfg ? '|' + [cfg.vinyl, cfg.vinylColor, cfg.finish, cfg.number, cfg.sticker, cfg.rimColor, cfg.rims, seed].join('|') : '')
  if (shared && _matCache.has(key)) return _matCache.get(key)
  const m = m0.clone()
  const name = `${m.name || ''} ${meshName || ''}`
  if (m.transmission > 0) { m.transmission = 0; m.transparent = true; m.opacity = 0.4; m.roughness = 0.04; m.metalness = 0.04; m.envMapIntensity = 2.4 }
  if (paint && /color1|paint/i.test(m.name) && !/interior|seat/i.test(meshName)) m.color.set(paint)
  if (/paint|color1|body/i.test(name) && !/interior|seat/i.test(name)) {
    m.roughness = Math.min(m.roughness ?? 0.45, 0.28)
    m.metalness = Math.max(m.metalness ?? 0, 0.55)
    m.envMapIntensity = 1.85
    if (m.isMeshPhysicalMaterial) {
      m.clearcoat = Math.max(m.clearcoat || 0, 0.9)
      m.clearcoatRoughness = Math.min(m.clearcoatRoughness ?? 0.2, 0.07)
    }
  } else if (/glass|window|windshield/i.test(name)) {
    m.roughness = 0.03
    m.metalness = 0.02
    m.envMapIntensity = 2.4
    m.transparent = true
    if (m.opacity > 0.6) m.opacity = 0.42
  } else if (/chrome|metal|rim|wheel/i.test(name) && !/tire|tyre|rubber/i.test(name)) {
    m.metalness = 1
    m.roughness = Math.min(m.roughness ?? 0.3, 0.16)
    m.envMapIntensity = 2.1
  }
  if (cfg && isPaint(m, meshName)) addLivery(m, cfg, seed || 0)
  // llantas (color + estilo) y pinzas de freno
  if (cfg) styleRim(m, cfg)
  if (shared) _matCache.set(key, m)
  return m
}

/** CC0 Poly Haven HDRI → PMREM, used only for the realistic car's reflections (day). */
export async function loadCarHdri(renderer) {
  if (_hdrTex) return _hdrTex
  const hdr = await new HDRLoader().loadAsync(BASE + 'hdri/kloppenheim_06_puresky_1k.hdr')
  hdr.mapping = THREE.EquirectangularReflectionMapping
  const pm = new THREE.PMREMGenerator(renderer)
  _hdrTex = pm.fromEquirectangular(hdr).texture
  pm.dispose(); hdr.dispose()
  return _hdrTex
}

/** Cars follow scene.environment so a live probe can mirror the circuit, not a fixed meadow HDRI. */
export function setRealCarEnv() {
  for (const m of _models) m.traverse((o) => {
    if (!o.isMesh) return
    for (const mat of [].concat(o.material)) {
      if (mat.envMap) { mat.envMap = null; mat.needsUpdate = true }
    }
  })
}

/**
 * Replace the procedural body + wheels of a Car with the GLB model.
 * Physics untouched. Resolves false (and leaves the old car) on any error.
 */
export async function applyRealCar(car, { paint, night, lod = false, cfg = null, seed = 0 } = {}) {
  try {
    const gltf = await loadGltf(lod)
    if (car._disposed || !car.mesh?.parent) return false
    const src = gltf.scene.clone(true)
    src.traverse((o) => {
      if (!o.isMesh) return
      o.receiveShadow = false
      o.material = [].concat(o.material).map((m) => fixMat(m, paint, o.name, lod, cfg, seed))
      // rivales (LOD): solo la carrocería proyecta sombra; ahorra decenas de piezas en el mapa de sombras del móvil
      o.castShadow = !lod || [].concat(o.material).some((m) => isPaint(m, o.name))
      if (o.material.length === 1) o.material = o.material[0]
    })
    const wheelNames = ['WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR']
    const wheels = wheelNames.map((n) => src.getObjectByName(n))
    if (wheels.some((w) => !w)) throw new Error('wheel nodes missing')
    for (const w of wheels) w.quaternion.identity() // drop baked spin/steer pose
    const holder = new THREE.Group() // car frame
    const orient = new THREE.Group(); holder.add(orient); orient.add(src)
    holder.updateMatrixWorld(true)
    const c = wheels.map((w) => new THREE.Vector3().setFromMatrixPosition(w.matrixWorld))
    const front = c[0].clone().add(c[1]).multiplyScalar(0.5), rear = c[2].clone().add(c[3]).multiplyScalar(0.5)
    const dir = front.clone().sub(rear); dir.y = 0
    const wb = dir.length()
    // physics: wheels at z=±1.35 (front +z), radius 0.38
    const yaw = Math.atan2(dir.x, dir.z)
    const s = 2.7 / wb
    orient.rotation.y = -yaw
    orient.scale.setScalar(s)
    holder.updateMatrixWorld(true)
    const mid = new THREE.Vector3(); for (const w of wheels) mid.add(new THREE.Vector3().setFromMatrixPosition(w.matrixWorld)); mid.multiplyScalar(0.25)
    const wi = car.vehicle.wheelInfos[0]
    const axleY = (wi.chassisConnectionPointLocal.y - wi.suspensionRestLength)
    orient.position.set(-mid.x, axleY - mid.y, -mid.z)
    holder.updateMatrixWorld(true)
    if (cfg) addRealSpoiler(src, cfg.spoiler, gltf.scene.userData.carFrame)
    // sombra de contacto (un plano con degradado): asienta el coche en el asfalto también de noche y en calidad baja
    const sh = new THREE.Mesh(_shadowGeo(), _shadowMat())
    sh.rotation.x = -Math.PI / 2; sh.position.y = axleY - wi.radius + 0.03; sh.renderOrder = -1
    holder.add(sh)

    // detach wheels → physics wheel groups (they spin + steer from cannon transforms)
    const inv = new THREE.Matrix4().copy(holder.matrixWorld).invert()
    const physPos = [0, 1, 2, 3].map((i) => car.vehicle.wheelInfos[i].chassisConnectionPointLocal)
    for (const w of wheels) {
      const m = new THREE.Matrix4().multiplyMatrices(inv, w.matrixWorld)
      const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3(); m.decompose(p, q, sc)
      // pick the physics wheel with same side/end
      let best = 0, bd = 1e9
      physPos.forEach((pp, i) => { const d = Math.sign(pp.x) !== Math.sign(p.x) || Math.sign(pp.z) !== Math.sign(p.z) ? 1e6 : 0; if (d < bd) { bd = d; best = i } })
      const g = car.wheelMeshes[best]
      for (const ch of g.children) ch.visible = false
      w.removeFromParent(); w.position.set(0, 0, 0); w.quaternion.copy(q); w.scale.copy(sc)
      g.add(w)
    }
    car._codeParts = car.mesh.children.filter((o) => o.isMesh || o.isGroup).map((o) => [o, o.visible])
    car._realWheels = wheels
    for (const [o] of car._codeParts) o.visible = false
    car.mesh.add(holder)
    car.realModel = holder
    car._realShown = true
    _models.add(holder)
    bindRealCockpit(car)
    if (_hdrTex) setRealCarEnv(!!night)
    return true
  } catch (e) {
    console.warn('[realista] modelo GLB no disponible, uso el coche clásico:', e?.message || e)
    return false
  }
}

let _shG = null, _shM = null
const _shadowGeo = () => _shG || (_shG = new THREE.PlaneGeometry(2.5, 5.0))
function _shadowMat() {
  if (_shM) return _shM
  const c = document.createElement('canvas'); c.width = 64; c.height = 128
  const g = c.getContext('2d'), gr = g.createRadialGradient(32, 64, 2, 32, 64, 31)
  gr.addColorStop(0, 'rgba(0,0,0,0.62)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.38)'); gr.addColorStop(1, 'rgba(0,0,0,0)')
  g.setTransform(1, 0, 0, 2, 0, -64); g.fillStyle = gr; g.fillRect(0, 0, 64, 128)
  _shM = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })
  return _shM
}

export function forgetRealCar(car) { if (car.realModel) _models.delete(car.realModel) }

/**
 * Cámara capó: se ve el coche por código (el mismo capó y encuadre de la 2.7); fuera, la carrocería realista.
 */
export function showRealCar(car, show) {
  if (!car?.realModel || car._realShown === show) return
  car._realShown = show
  car.realModel.visible = show
  for (const [o, vis] of car._codeParts || []) o.visible = show ? false : vis
  for (let i = 0; i < (car.wheelMeshes || []).length; i++) {
    for (const ch of car.wheelMeshes[i].children) ch.visible = (car._realWheels || []).includes(ch) ? show : !show
  }
}

/** Volante del GLB: pivote en su centro para girarlo con la dirección (solo visual). */
function bindRealCockpit(car) {
  const root = car.realModel
  const wheel = root?.getObjectByName('InteriorSteeringWheel01')
  if (!wheel) return
  const parts = []
  root.traverse((o) => { if (/^InteriorSteering(Wheel|Handle|Emblem)/.test(o.name)) parts.push(o) })
  const parent = wheel.parent
  const pivot = new THREE.Group()
  parent.add(pivot)
  root.updateMatrixWorld(true)
  const bb = new THREE.Box3().setFromObject(wheel)
  pivot.position.copy(parent.worldToLocal(bb.getCenter(new THREE.Vector3())))
  pivot.updateMatrixWorld(true)
  for (const p of parts) pivot.attach(p)
  car.realSteer = pivot
  // eje del volante = columna de dirección: hacia el piloto (-Z del coche) y algo inclinada hacia arriba
  const qh = root.getWorldQuaternion(new THREE.Quaternion()), qp = parent.getWorldQuaternion(new THREE.Quaternion())
  car._realSteerAxis = new THREE.Vector3(0, 0.35, -1).normalize().applyQuaternion(qh).applyQuaternion(qp.invert()).normalize()
}

/** Gira el volante del GLB según la dirección actual (llamar una vez por fotograma). */
export function updateRealSteer(car, steer) {
  if (!car?.realSteer || !car._realShown) return
  car.realSteer.quaternion.setFromAxisAngle(car._realSteerAxis, steer * 2.2)
}

/** Garaje: modelo realista completo (con ruedas) apoyado en y=0, batalla 2,7 m, frente hacia +Z. */
export async function buildRealPreview(paint, cfg = null) {
  const gltf = await loadGltf(false)
  const src = gltf.scene.clone(true)
  src.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.material = [].concat(o.material).map((m) => fixMat(m, paint, o.name, false, cfg, 0)); if (o.material.length === 1) o.material = o.material[0] } })
  const wheels = ['WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR'].map((n) => src.getObjectByName(n))
  const holder = new THREE.Group(), orient = new THREE.Group(); holder.add(orient); orient.add(src)
  holder.updateMatrixWorld(true)
  const c = wheels.map((w) => new THREE.Vector3().setFromMatrixPosition(w.matrixWorld))
  const dir = c[0].clone().add(c[1]).sub(c[2]).sub(c[3]).multiplyScalar(0.5); dir.y = 0
  orient.rotation.y = -Math.atan2(dir.x, dir.z); orient.scale.setScalar(2.7 / dir.length())
  holder.updateMatrixWorld(true)
  const box = new THREE.Box3().setFromObject(src), ctr = box.getCenter(new THREE.Vector3())
  orient.position.set(-ctr.x, -box.min.y, -ctr.z)
  if (cfg) addRealSpoiler(src, cfg.spoiler, gltf.scene.userData.carFrame)
  if (_hdrTex) holder.traverse((o) => { if (o.isMesh) for (const m of [].concat(o.material)) m.envMap = _hdrTex })
  return holder
}
