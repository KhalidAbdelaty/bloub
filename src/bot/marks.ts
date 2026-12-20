import { clamp, createRng, easings, loopNoise, r2 } from './math'
import type { Silhouette } from './shape'

/**
 * Segment absolu canonique d'un symbole vectoriel, centre sur l'origine et
 * exprime en unites de rayon de boule (`R = 1`).
 *
 * Toutes les commandes du SVG source (`m`, `l`, `h`, `v`, `c`, `s`, `z`) sont
 * ramenees a ces quatre formes au chargement, une seule fois : la boucle de
 * rendu n'a plus ensuite qu'a appliquer la transformation de `Silhouette` et
 * l'animation propre du symbole sans attribut `transform` dans le `<mask>`.
 */
type Segment =
  | { kind: 'M'; x: number; y: number }
  | { kind: 'L'; x: number; y: number }
  | { kind: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { kind: 'Z' }

interface LayerTransform {
  dx: number
  dy: number
  rot: number
  sx: number
  sy: number
}

const IDENTITY: LayerTransform = { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }

export type MarkMotion = 'grok-build' | 'grok'

export interface VectorMark {
  readonly motion: MarkMotion
  readonly layers: readonly (readonly Segment[])[]
}

const TOKEN = /[MmLlHhVvCcSsZz]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g

/**
 * Analyse un chemin SVG standard en segments absolus `M`/`L`/`C`/`Z`.
 * Gere les commandes relatives, les parametres implicites apres `M`/`m`, et la
 * symetrie des tangentes pour `S`/`s`.
 */
function parsePath(d: string): Segment[] {
  const tokens = d.match(TOKEN) ?? []
  const out: Segment[] = []
  let i = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let prevX2 = 0
  let prevY2 = 0
  let prevCubic = false

  const next = () => Number(tokens[i++]!)
  const isCmd = (tok: string) => /^[A-Za-z]$/.test(tok)

  while (i < tokens.length) {
    if (isCmd(tokens[i]!)) {
      cmd = tokens[i++]!
      if (cmd === 'Z' || cmd === 'z') {
        out.push({ kind: 'Z' })
        cx = sx
        cy = sy
        prevCubic = false
        continue
      }
    }

    switch (cmd) {
      case 'M':
      case 'm': {
        const rel = cmd === 'm'
        cx = (rel ? cx : 0) + next()
        cy = (rel ? cy : 0) + next()
        sx = cx
        sy = cy
        out.push({ kind: 'M', x: cx, y: cy })
        // les paires suivantes apres un M/m sont des L/l implicites (spec SVG)
        cmd = rel ? 'l' : 'L'
        prevCubic = false
        break
      }
      case 'L':
      case 'l': {
        const rel = cmd === 'l'
        cx = (rel ? cx : 0) + next()
        cy = (rel ? cy : 0) + next()
        out.push({ kind: 'L', x: cx, y: cy })
        prevCubic = false
        break
      }
      case 'H':
      case 'h': {
        cx = (cmd === 'h' ? cx : 0) + next()
        out.push({ kind: 'L', x: cx, y: cy })
        prevCubic = false
        break
      }
      case 'V':
      case 'v': {
        cy = (cmd === 'v' ? cy : 0) + next()
        out.push({ kind: 'L', x: cx, y: cy })
        prevCubic = false
        break
      }
      case 'C':
      case 'c': {
        const rel = cmd === 'c'
        const ox = rel ? cx : 0
        const oy = rel ? cy : 0
        const x1 = ox + next()
        const y1 = oy + next()
        const x2 = ox + next()
        const y2 = oy + next()
        const x = ox + next()
        const y = oy + next()
        out.push({ kind: 'C', x1, y1, x2, y2, x, y })
        prevX2 = x2
        prevY2 = y2
        cx = x
        cy = y
        prevCubic = true
        break
      }
      case 'S':
      case 's': {
        const rel = cmd === 's'
        const ox = rel ? cx : 0
        const oy = rel ? cy : 0
        const x1 = prevCubic ? 2 * cx - prevX2 : cx
        const y1 = prevCubic ? 2 * cy - prevY2 : cy
        const x2 = ox + next()
        const y2 = oy + next()
        const x = ox + next()
        const y = oy + next()
        out.push({ kind: 'C', x1, y1, x2, y2, x, y })
        prevX2 = x2
        prevY2 = y2
        cx = x
        cy = y
        prevCubic = true
        break
      }
      default:
        throw new Error(`commande SVG non geree : ${cmd}`)
    }
  }
  return out
}

/** Evalue une cubique de Bezier en `t` pour mesurer l'emprise visuelle exacte. */
function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

/**
 * Normalise un ensemble de calques SVG dans un repere commun, centre en (0, 0)
 * et inscrit dans un rayon maximal `radius` (en unites de rayon de boule).
 */
export function buildMark(
  layerPaths: readonly string[],
  radius: number,
  motion: MarkMotion
): VectorMark {
  const rawLayers = layerPaths.map(parsePath)
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity

  const expand = (x: number, y: number) => {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }

  for (const raw of rawLayers) {
    let px = 0
    let py = 0
    for (const seg of raw) {
      switch (seg.kind) {
        case 'M':
        case 'L':
          expand(seg.x, seg.y)
          px = seg.x
          py = seg.y
          break
        case 'C':
          for (let k = 1; k <= 16; k++) {
            const t = k / 16
            expand(
              cubic(px, seg.x1, seg.x2, seg.x, t),
              cubic(py, seg.y1, seg.y2, seg.y, t)
            )
          }
          px = seg.x
          py = seg.y
          break
        case 'Z':
          break
        default: {
          const _exhaustive: never = seg
          throw new Error(`segment inattendu : ${String(_exhaustive)}`)
        }
      }
    }
  }

  const mx = (minX + maxX) / 2
  const my = (minY + maxY) / 2
  const half = Math.max(maxX - minX, maxY - minY) / 2 || 1
  const k = radius / half

  const layers = rawLayers.map((raw) =>
    raw.map((seg): Segment => {
      switch (seg.kind) {
        case 'M':
          return { kind: 'M', x: (seg.x - mx) * k, y: (seg.y - my) * k }
        case 'L':
          return { kind: 'L', x: (seg.x - mx) * k, y: (seg.y - my) * k }
        case 'C':
          return {
            kind: 'C',
            x1: (seg.x1 - mx) * k,
            y1: (seg.y1 - my) * k,
            x2: (seg.x2 - mx) * k,
            y2: (seg.y2 - my) * k,
            x: (seg.x - mx) * k,
            y: (seg.y - my) * k
          }
        case 'Z':
          return seg
        default: {
          const _exhaustive: never = seg
          return _exhaustive
        }
      }
    })
  )

  return { motion, layers }
}

/* --------------------------------------------------- calendriers organiques */

/**
 * Calendriers deterministes de micro-gestes (clic du curseur dans le cube,
 * pulsation orbitale du symbole Grok) : meme principe que `BLINKS` dans
 * `face.ts`, sans horloge ni etat, pour garder `sample(t)` pure et rejouable.
 *
 * Premier geste apres `t = 1.6` s pour que les vignettes figees a `t = 1`
 * montrent la silhouette canonique au repos.
 */
function buildSchedule(seed: number, first: number, minGap: number, span: number, doubleProb: number, doubleGap: number): number[] {
  const rng = createRng(seed)
  const out: number[] = []
  let t = first
  while (t < 900) {
    out.push(t)
    t += minGap + rng() * span
    if (doubleProb > 0 && rng() < doubleProb) {
      out.push(t)
      t += doubleGap
    }
  }
  return out
}

const CLICK_SCHEDULE = buildSchedule(0x6b0c, 1.85, 2.2, 2.5, 0.22, 0.29)
const PULSE_SCHEDULE = buildSchedule(0x904c, 2.1, 2.6, 2.6, 0, 0)

/**
 * Enveloppe asymetrique d'un geste organique : attaque vive (34 % de la duree)
 * suivie d'un relachement exponentiel doux (`easeOutQuint`), sans rebond artificiel.
 */
function gestureEnvelope(t: number, schedule: readonly number[], duration: number): number {
  const wrapped = ((t % 900) + 900) % 900
  let peak = 0
  for (let i = 0; i < schedule.length; i++) {
    const start = schedule[i]!
    if (wrapped < start) break
    const k = (wrapped - start) / duration
    if (k >= 0 && k <= 1) {
      const env =
        k < 0.34
          ? easings.easeInOutCubic(k / 0.34)
          : 1 - easings.easeOutQuint((k - 0.34) / 0.66)
      if (env > peak) peak = env
    }
  }
  return peak
}

/**
 * Calcule la transformation propre a chaque calque du symbole a l'instant `t`.
 *
 * - `grok-build` (C1 enrichi) : le curseur interieur derive librement sur des
 *   periodes premieres entre elles, avec de rares micro-clics organiques (parfois
 *   en double-clic) auxquels le cube exterieur repond par un leger recul tactile.
 * - `grok` (G1 enrichi) : balancement orbital apesanteur a deux harmoniques et
 *   pulsations gravitationnelles ponctuelles le long de l'axe diagonal a 45 deg.
 */
function layerTransforms(motion: MarkMotion, t: number): readonly LayerTransform[] {
  switch (motion) {
    case 'grok-build': {
      // Micro-clic du curseur (0.36 s) et reponse tactile legerement differee du cube
      const click = gestureEnvelope(t, CLICK_SCHEDULE, 0.36)
      const recoil = gestureEnvelope(t - 0.04, CLICK_SCHEDULE, 0.42)

      // Derive organique a periodes incommensurables : ne boucle jamais a l'oeil
      const floatX = loopNoise(t, 7.1, 0.4) * 0.028 + loopNoise(t, 2.9, 1.8) * 0.011
      const floatY = loopNoise(t, 5.7, 1.1) * 0.024 + loopNoise(t, 3.1, 2.6) * 0.009
      const aimRot = (loopNoise(t, 8.9, 0.7) * 2.8 + loopNoise(t, 3.7, 2.3) * 0.9) * (Math.PI / 180)

      // Cube exterieur : respiration douce + discret recul vers le bas sur le clic
      const outer: LayerTransform = {
        dx: -recoil * 0.006,
        dy: recoil * 0.013,
        rot: (loopNoise(t, 11.3, 1.9) * 1.1 - recoil * 0.9) * (Math.PI / 180),
        sx: 1 + recoil * 0.012,
        sy: 1 - recoil * 0.014
      }

      // Curseur interieur : garde une marge propre dans l'hexagone (echelle 0.955)
      // pour que ses pointes ne morde jamais le bord sombre
      const scale = 0.955 - click * 0.085
      const inner: LayerTransform = {
        dx: floatX - click * 0.022,
        dy: floatY + click * 0.034,
        rot: aimRot - click * (3.6 * (Math.PI / 180)),
        sx: scale,
        sy: scale
      }
      return [outer, inner]
    }

    case 'grok': {
      // Balancement orbital a deux harmoniques non multiples
      const sway =
        (loopNoise(t, 9.7, 0.3) * 5.6 + loopNoise(t, 3.9, 1.7) * 1.9) * (Math.PI / 180)
      // Pulsation gravitationnelle asymetrique le long de la diagonale 45 deg
      const pulse = gestureEnvelope(t, PULSE_SCHEDULE, 0.76)
      const anticipation = gestureEnvelope(t + 0.16, PULSE_SCHEDULE, 0.34) * 0.35

      // Axe diagonal de la coupe (+0.707, -0.707)
      const sep = loopNoise(t, 6.3, 2.1) * 0.02 + pulse * 0.068 - anticipation * 0.014
      const diagX = sep * Math.SQRT1_2
      const diagY = -sep * Math.SQRT1_2

      const globalRot = sway + (pulse * 3.8 - anticipation * 2.2) * (Math.PI / 180)
      const breath = 1 + loopNoise(t, 5.3, 0.9) * 0.016 + pulse * 0.028 - anticipation * 0.012

      const halfA: LayerTransform = {
        dx: diagX,
        dy: diagY,
        rot: globalRot,
        sx: breath,
        sy: breath
      }
      const halfB: LayerTransform = {
        dx: -diagX,
        dy: -diagY,
        rot: globalRot,
        sx: breath,
        sy: breath
      }
      return [halfA, halfB]
    }

    default: {
      const _exhaustive: never = motion
      throw new Error(`animation de symbole inconnue : ${String(_exhaustive)}`)
    }
  }
}

/**
 * Projette un symbole vectoriel dans le repere ecran selon la meme pose que
 * `toPoints` (rotation, squash, translation, echelle), composee avec l'animation
 * interne propre du symbole a l'instant `now`.
 */
export function markPath(
  mark: VectorMark,
  sil: Silhouette,
  scale: number,
  now = 0,
  alive = true
): string {
  const cr = Math.cos(sil.rot)
  const sr = Math.sin(sil.rot)
  const transforms = alive ? layerTransforms(mark.motion, now) : []

  let out = ''
  for (let idx = 0; idx < mark.layers.length; idx++) {
    const segs = mark.layers[idx]!
    const lt = transforms[idx] ?? IDENTITY
    const lcr = Math.cos(lt.rot)
    const lsr = Math.sin(lt.rot)

    const project = (x: number, y: number): [number, number] => {
      // 1. Animation propre du calque (echelle, rotation, decalage)
      const lx = x * lt.sx
      const ly = y * lt.sy
      const ax = lx * lcr - ly * lsr + lt.dx
      const ay = lx * lsr + ly * lcr + lt.dy
      // 2. Pose globale de la silhouette (`toPoints`)
      const rx = ax * cr - ay * sr
      const ry = ax * sr + ay * cr
      return [
        r2((rx * sil.sx + sil.cx) * scale),
        r2((ry * sil.sy + sil.cy) * scale)
      ]
    }

    for (const seg of segs) {
      switch (seg.kind) {
        case 'M': {
          const [px, py] = project(seg.x, seg.y)
          out += `M${px} ${py}`
          break
        }
        case 'L': {
          const [px, py] = project(seg.x, seg.y)
          out += `L${px} ${py}`
          break
        }
        case 'C': {
          const [x1, y1] = project(seg.x1, seg.y1)
          const [x2, y2] = project(seg.x2, seg.y2)
          const [px, py] = project(seg.x, seg.y)
          out += `C${x1} ${y1} ${x2} ${y2} ${px} ${py}`
          break
        }
        case 'Z':
          out += 'Z'
          break
        default: {
          const _exhaustive: never = seg
          throw new Error(`segment inattendu : ${String(_exhaustive)}`)
        }
      }
    }
  }
  return out
}

/**
 * Cube isometrique Grok Build (rebrand officiel nov. 2026) : deux calques
 * separes (hexagone exterieur + curseur directionnel evide) pour animer le
 * curseur a l'interieur du cube.
 */
const GROK_BUILD_OUTER_D =
  'M563.463 439.971L487.344 396.057C484.899 394.646 481.883 394.646 479.439 396.057' +
  'L403.323 439.971C401.269 441.156 400 443.349 400 445.723V534.276' +
  'C400 536.647 401.269 538.843 403.323 540.029L479.443 583.943' +
  'C481.887 585.353 484.903 585.353 487.347 583.943L563.466 540.029' +
  'C565.521 538.843 566.79 536.651 566.79 534.276V445.723' +
  'C566.79 443.352 565.521 441.156 563.466 439.971H563.463Z'

const GROK_BUILD_CURSOR_D =
  'M558.681 449.273L485.199 576.451C484.703 577.308 483.391 576.958 483.391 575.966' +
  'V492.691C483.391 491.027 482.501 489.488 481.058 488.652L408.887 447.016' +
  'C408.03 446.52 408.38 445.209 409.373 445.209H556.337' +
  'C558.424 445.209 559.728 447.47 558.685 449.276H558.681V449.273Z'

/**
 * Symbole orbital Grok (kit officiel xAI / SpaceXSI) : deux moities d'anneau
 * et de trait diagonal separes pour respirer le long de la coupe a 45 deg.
 */
const GROK_HALF_A_D =
  'M395.479 633.828 735.91 381.105c16.689-12.39 40.544-7.557 48.496 11.687' +
  ' 41.854 101.493 23.155 223.461-60.118 307.204s-199.137 102.108-305.041 60.281' +
  'l-115.691 53.866c165.934 114.059 367.431 85.852 493.345-40.861' +
  ' 99.875-100.439 130.807-237.345 101.884-360.806l.262.263' +
  'C857.105 231.37 909.358 158.874 1016.4 10.633c2.53-3.515 5.07-7.03 7.6-10.633' +
  'L883.144 141.651v-.439L395.392 633.916Z'

const GROK_HALF_B_D =
  'M325.226 695.251c-119.098-114.411-98.564-291.475 3.059-393.583' +
  ' 75.146-75.571 198.264-106.414 305.741-61.072l115.428-53.602' +
  'c-20.797-15.114-47.447-31.371-78.03-42.794' +
  '-138.234-57.206-303.731-28.735-416.101 84.182' +
  '-108.089 108.699-142.079 275.833-83.71 418.451' +
  ' 43.603 106.59-27.874 181.985-99.874 258.083' +
  'C46.224 931.893 20.622 958.87 0 987.429l325.139-292.09Z'

export const GROK_BUILD_MARK = buildMark(
  [GROK_BUILD_OUTER_D, GROK_BUILD_CURSOR_D],
  1.04,
  'grok-build'
)
export const GROK_MARK = buildMark([GROK_HALF_A_D, GROK_HALF_B_D], 1.06, 'grok')

/** Amplitude douce pour l'export SVG anime quand le symbole n'a pas d'yeux. */
export function markCssFrames(
  motion: MarkMotion,
  count: number,
  step: number
): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const t = i * step
    const driftX = r2(loopNoise(t, 7.9, 1.9) * 0.6)
    const driftY = r2(loopNoise(t, 5.3, 0.3) * 0.7)
    const breath = 1 + Math.sin((t / 3.4) * Math.PI * 2) * 0.012
    const rot =
      motion === 'grok'
        ? r2(loopNoise(t, 9.7, 0.3) * 5.6 + loopNoise(t, 3.9, 1.7) * 1.9)
        : r2(loopNoise(t, 11.3, 1.9) * 1.8)
    const sc =
      motion === 'grok'
        ? clamp(breath + gestureEnvelope(t, PULSE_SCHEDULE, 0.76) * 0.035, 0.9, 1.1)
        : clamp(breath - gestureEnvelope(t, CLICK_SCHEDULE, 0.36) * 0.025, 0.9, 1.1)
    out.push(`translate(${driftX}px,${driftY}px) rotate(${rot}deg) scale(${r2(sc)})`)
  }
  return out
}
