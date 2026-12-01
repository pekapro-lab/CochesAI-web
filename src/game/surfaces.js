// @ts-expect-error -- 'three' no trae declaraciones de tipos en este proyecto
import * as THREE from 'three'
import { gravelTexture } from './Scenery.js'

/**
 * Superficies de CochesAI.
 * El coche no sabe de "lluvia": solo multiplica el frictionSlip de cada rueda.
 *
 * Para añadir nieve o barro:
 *   1. Nuevo preset en SURFACE_PRESETS (grip, drag, digIn, understeer).
 *   2. Un caso en classifySurface().
 *   3. Si quieres verlo, un ribbon en addSurfaceDecals().
 *
 * grip 1 = el agarre de siempre. Más bajo = se va antes.
 * drag = fuerza que frena (la grava se clava). digIn recorta el motor atrás.
 * understeer recorta el volante al frenar (el mojado se va de morro).
 * handbrakeRearScale 1 deja el freno de mano como estaba; bájalo para soltar más el culo.
 */
export const SURFACE_SYSTEM = {
  // v2.7: se recuerda (botón S / tecla G); por defecto encendido como en la 2.6 web
  enabled: (() => { try { return localStorage.getItem('cochesai-superficies') !== 'no' } catch { return true } })(),
  handbrakeRearScale: 1,
}

export const SURFACE_PRESETS = {
  dry: { id: 'dry', name: 'Asfalto seco', mu: 0.94, grip: 1, drag: 0, digIn: 0, understeer: 0 },
  // v2.7: más suaves que en la 2.6 web (0,6 y 0,5; aquí 0,86 y 0,72): con la curva Pacejka de la 2.7 el mojado ya avisa
  // antes de soltar, y la grava frena y clava sin dejar el coche sin dirección
  wet: { id: 'wet', name: 'Asfalto mojado', mu: 0.78, grip: 0.86, drag: 0, digIn: 0.04, understeer: 0.25 },
  gravel: { id: 'gravel', name: 'Grava', mu: 0.66, grip: 0.72, drag: 560, digIn: 0.3, understeer: 0.12 },
}

const DRY_OFF = { ...SURFACE_PRESETS.dry, name: 'Seco · uniforme' }
const WET_S = [0.62, 0.78]
const GRAVEL_S = [0.4, 0.55]
const GRAVEL_IN = 0.6 // v2.7: franja de grava en el 40 % exterior de ese lado (en la 2.6 web ocupaba el 64 %)

/** @typedef {{ x: number, z: number, y?: number }} XZ */

/** @param {number} s @param {number} lateral @param {number} half */
export function classifySurface(s, lateral, half) {
  if (!SURFACE_SYSTEM.enabled) return DRY_OFF
  const a = Math.abs(lateral)
  if (a > half + 0.15) return SURFACE_PRESETS.gravel
  if (s >= WET_S[0] && s < WET_S[1] && a < half * 0.98) return SURFACE_PRESETS.wet
  if (s >= GRAVEL_S[0] && s < GRAVEL_S[1] && lateral > half * GRAVEL_IN && lateral < half) return SURFACE_PRESETS.gravel
  return SURFACE_PRESETS.dry
}

/** @param {XZ[]} path */
function buildSegments(path) {
  const n = path.length
  const seg = []
  let total = 0
  for (let i = 0; i < n; i++) {
    const a = path[i]
    const b = path[(i + 1) % n]
    const len = Math.hypot(b.x - a.x, b.z - a.z) || 0.001
    seg.push({ len, s0: total })
    total += len
  }
  return { seg, total, n }
}

/** Consulta por rueda. +lateral es el lado derecho de la marcha (el mismo del ribbon de grava).
 *  v2.7: la física va a 120 Hz y consulta 4 ruedas × 6 coches; recorrer todo el trazado en cada
 *  consulta era demasiado para el móvil. `hint` ({ k }) guarda el último tramo y se busca en una
 *  ventana alrededor (búsqueda completa solo si el coche se ha alejado: recolocado, salida...). */
/** @param {any} world @param {XZ[]} path @param {number} roadWidth */
export function attachSurfaceQuery(world, path, roadWidth) {
  const half = (roadWidth || 12) / 2
  const { seg, total, n } = buildSegments(path)
  /** @param {number} k @param {number} x @param {number} z @param {{ best: number, k: number, s: number, lateral: number }} out */
  const test = (k, x, z, out) => {
    const a = path[k], b = path[(k + 1) % n]
    const abx = b.x - a.x, abz = b.z - a.z, ab2 = abx * abx + abz * abz || 1
    const t = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / ab2))
    const dx = x - (a.x + abx * t), dz = z - (a.z + abz * t), d2 = dx * dx + dz * dz
    if (d2 < out.best) {
      const inv = 1 / Math.sqrt(ab2)
      out.best = d2; out.k = k
      out.lateral = dx * (-abz * inv) + dz * (abx * inv)
      out.s = seg[k].s0 / total + (seg[k].len / total) * t
      if (out.s >= 1) out.s -= 1
    }
  }
  const out = { best: Infinity, k: 0, s: 0, lateral: 0 }
  /** @param {number} x @param {number} z @param {{ k: number | null }} [hint] */
  world.surfaceAt = (x, z, hint) => {
    out.best = Infinity
    if (hint && hint.k != null) for (let j = -14; j <= 14; j++) test((hint.k + j + n) % n, x, z, out)
    if (!hint || hint.k == null || out.best > (half + 10) ** 2) { out.best = Infinity; for (let k = 0; k < n; k++) test(k, x, z, out) }
    if (hint) hint.k = out.k
    return classifySurface(out.s, out.lateral, half)
  }
  world.surfaceMeta = { half, wet: WET_S, gravel: GRAVEL_S }
}

/** @param {number[]} dst @param {XZ} a @param {XZ} b @param {XZ} c @param {XZ} d @param {number} yA @param {number} yB */
function pushQuad(dst, a, b, c, d, yA, yB) {
  const ya = yA + 0.07
  const yb = yB + 0.07
  dst.push(a.x, ya, a.z, b.x, ya, b.z, c.x, yb, c.z)
  dst.push(a.x, ya, a.z, c.x, yb, c.z, d.x, yb, d.z)
}

/** @param {number[]} positions @param {any} material */
function ribbonMesh(positions, material) {
  if (positions.length < 9) return null
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.computeVertexNormals()
  const mesh = new THREE.Mesh(geo, material)
  mesh.receiveShadow = true
  mesh.userData.road = true
  return mesh
}

/** Manchas visibles: lluvia a lo ancho, grava en el interior de un tramo, arcén ya existente.
 * @param {any} group @param {XZ[]} path @param {number} roadWidth @param {boolean} isDay */
export function addSurfaceDecals(group, path, roadWidth, isDay) {
  const half = (roadWidth || 12) / 2
  const { seg, total, n } = buildSegments(path)
  /** @type {number[]} */
  const wet = []
  /** @type {number[]} */
  const gravel = []
  for (let i = 0; i < n; i++) {
    const a = path[i]
    const b = path[(i + 1) % n]
    const abx = b.x - a.x
    const abz = b.z - a.z
    const len = Math.hypot(abx, abz) || 1
    const fx = abx / len
    const fz = abz / len
    const rx = -fz
    const rz = fx
    const s = seg[i].s0 / total
    /** @param {XZ} p @param {number} lat */
    const at = (p, lat) => ({ x: p.x + rx * lat, z: p.z + rz * lat })
    if (s >= WET_S[0] && s < WET_S[1]) {
      pushQuad(wet, at(a, -half * 0.96), at(a, half * 0.96), at(b, half * 0.96), at(b, -half * 0.96), a.y || 0, b.y || 0)
    }
    if (s >= GRAVEL_S[0] && s < GRAVEL_S[1]) {
      const inner = half * GRAVEL_IN
      const outer = half * 0.96
      pushQuad(gravel, at(a, inner), at(a, outer), at(b, outer), at(b, inner), a.y || 0, b.y || 0)
    }
  }
  const wetMat = new THREE.MeshStandardMaterial({
    color: isDay ? 0x6a7c8c : 0x142433,
    roughness: 0.16,
    metalness: 0.55,
    transparent: true,
    opacity: isDay ? 0.28 : 0.55,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
  const gravMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: gravelTexture(isDay),
    roughness: 1,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  const wetMesh = ribbonMesh(wet, wetMat)
  const gravMesh = ribbonMesh(gravel, gravMat)
  if (wetMesh) group.add(wetMesh)
  if (gravMesh) group.add(gravMesh)
}
