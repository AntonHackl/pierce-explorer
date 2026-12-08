import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, Discipline, Element, Floor, OverviewItem, Selection } from './ifcModel'
import { directionColor, disciplines, inSection, labels, layerColors, sectionBias, signalColors } from './ifcModel'
import { IfcLoader, megabytes } from './IfcLoader'
import { findColor } from './IfcCompare'
import type { TouchScan } from './IfcCompare'
import { raceClock } from './IfcRace'
import type { RaceSpec } from './IfcRace'
import type { LoadStep } from './IfcLoader'
import { countDirections, findDirectionalContacts } from './ifcCrossing'
import type { Contact, Direction, DirectionCounts } from './ifcCrossing'

type ChunkMesh = THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>
type LoadedChunk = { descriptor: Chunk; mesh: ChunkMesh }
type ElementSource = { mesh: LoadedChunk['mesh']; range: Chunk['ranges'][number] }
export type Presentation = 'plain' | 'combined' | Direction | 'candidates'
type PartProgress = { done: number; total: number }
/** Geometry loading: bytes per discipline, then a short step that builds the view once everything has arrived. */
type Loading = { initial: boolean; since: number; stage: 'geometry' | 'view'; parts: Partial<Record<Discipline, PartProgress>> }
const chunkBytes = (chunk: Chunk) => (chunk.vertices + chunk.triangles) * 12
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

type Props = {
  bundleId: string
  /** Completed steps of the page-level load, shown above the geometry steps. */
  dataSteps: LoadStep[]
  chunks: Chunk[]
  floors: Floor[]
  floor: number | null
  opacity: Record<Discipline, number>
  visible: Record<Discipline, boolean>
  selection: Selection
  presentation: Presentation
  /** The matrix cell whose pairs the Directions lens measures, and those pairs. */
  directionCell: [Discipline, Discipline]
  directionPairs: [Element, Element][]
  /** Disciplines whose geometry should be loaded; others stay unloaded until requested. */
  loadDisciplines: Discipline[]
  overview: OverviewItem[]
  /** Splits the view: TOUCH's race on the left, Pierce's on the right, same camera. Normal dots are hidden meanwhile. */
  race: RaceSpec | null
  /** Overlay drawn over the split view (clocks). */
  raceHud: ReactNode
  /** During the race: one element whose edges are drawn on Pierce's side as the rays it traces, with the hits of its crossings. */
  closeUp: { element: [Discipline, Element]; pairs: [[Discipline, Element], [Discipline, Element]][] } | null
  /** Unique edges of the close-up element, i.e. the rays Pierce traces for it; null when there is none. */
  onCloseUpRays: (rays: number | null) => void
  /** Leaf boxes drawn as outlines: the ones a TOUCH probe element was compared with. */
  scan: TouchScan | null
  /** Clicking an element of this discipline (when no dot is near) reports its id through onElementPick. */
  pickDiscipline: Discipline | null
  onElementPick: (id: number) => void
  activeKey: string
  reset: number
  restore: number
  card: ReactNode
  showStats: boolean
  onContactFloors: (floors: number[]) => void
  onDirectionCounts: (counts: Record<string, DirectionCounts | null>) => void
  onDirectionAvailability: (available: boolean) => void
  onContacts: (count: number | null) => void
  onBackgroundClick: () => void
  onOverviewPick: (key: string) => void
}

const background = 0x111d27
const hex = (color: string) => new THREE.Color(color).getHex()
/** A lighter version of a colour: selected elements and direction edges keep their discipline's hue. */
const tint = (color: number, amount: number) => new THREE.Color(color).lerp(new THREE.Color(0xffffff), amount).getHex()
const palette = Object.fromEntries(disciplines.map(discipline => [discipline, hex(layerColors[discipline])])) as Record<Discipline, number>
const selectedPalette = Object.fromEntries(disciplines.map(discipline => [discipline, tint(palette[discipline], 0.45)])) as Record<Discipline, number>
const crossingColor = hex(signalColors.crossing)
const candidateColor = hex(signalColors.candidate)
/** Pierce's rays in the race close-up: a light tint of the crossing colour. */
const rayColor = tint(hex(signalColors.crossing), 0.55)
/** Direction marks are drawn on their own discipline's mesh, so they use a much lighter tint of it. */
const edgeColor = (cell: [Discipline, Discipline], direction: Direction) => tint(hex(directionColor(cell, direction)), 0.6)

function crossingMarkers(points: THREE.Vector3[]) {
  const geometry = new THREE.BufferGeometry().setFromPoints(points)
  const markers = new THREE.Points(geometry, new THREE.PointsMaterial({
    color: crossingColor, size: 7, sizeAttenuation: false, depthTest: false, depthWrite: false,
    transparent: true,
  }))
  markers.renderOrder = 3
  return markers
}

function directionMarkers(contacts: Contact[], direction: Direction | undefined, cell: [Discipline, Discipline], pixelRatio: number) {
  const geometry = new THREE.BufferGeometry().setFromPoints(contacts.map(({ point }) => point))
  geometry.setAttribute('direction', new THREE.Float32BufferAttribute(contacts.map(contact =>
    direction === 'forward' ? 1 : direction === 'reverse' ? 2 :
      Number(Boolean(contact.forward)) + 2 * Number(Boolean(contact.reverse))), 1))
  const markers = new THREE.Points(geometry, new THREE.ShaderMaterial({
    uniforms: {
      size: { value: 8 * pixelRatio },
      forward: { value: new THREE.Color(edgeColor(cell, 'forward')) },
      reverse: { value: new THREE.Color(edgeColor(cell, 'reverse')) },
      ring: { value: new THREE.Color(background) },
    },
    vertexShader: `
      attribute float direction;
      uniform float size;
      varying float pass;
      void main() {
        pass = direction;
        gl_PointSize = size;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 forward;
      uniform vec3 reverse;
      uniform vec3 ring;
      varying float pass;
      void main() {
        float radius = length(gl_PointCoord - 0.5);
        if (radius > 0.5) discard;
        bool first = pass < 1.5 || (pass > 2.5 && gl_PointCoord.x < 0.5);
        float alpha = 1.0 - smoothstep(0.43, 0.5, radius);
        // A dark ring separates the dot from the mesh it sits on, which has the same hue.
        vec3 fill = first ? forward : reverse;
        gl_FragColor = vec4(radius > 0.34 ? ring : fill, alpha);
        #include <colorspace_fragment>
      }`,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  }))
  markers.renderOrder = 4
  return markers
}

function directionEdgeLines(contacts: Contact[], direction: Direction, cell: [Discipline, Discipline]) {
  const edges = new Set(contacts.flatMap(contact => [...(contact[direction] ?? [])]))
  const geometry = new THREE.BufferGeometry().setFromPoints([...edges].flat())
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
    color: edgeColor(cell, direction), depthTest: false, depthWrite: false, transparent: true,
  }))
  lines.renderOrder = 3
  return lines
}

/** One dot per crossing, drawn through the building so the whole result set is visible at once. Split dots show two colours. */
function overviewDots(items: OverviewItem[], pixelRatio: number, dim: number) {
  const geometry = new THREE.BufferGeometry()
  const color = new THREE.Color()
  const positions = new Float32Array(items.length * 3)
  const tints = new Float32Array(items.length * 3)
  const splits = new Float32Array(items.length * 3)
  const alphas = new Float32Array(items.length)
  const scales = new Float32Array(items.length)
  items.forEach((item, index) => {
    positions.set(item.position, index * 3)
    color.set(item.color).toArray(tints, index * 3)
    color.set(item.split ?? item.color).toArray(splits, index * 3)
    alphas[index] = item.faded ? 0.4 : 1
    scales[index] = item.scale ?? 1
  })
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('tint', new THREE.BufferAttribute(tints, 3))
  geometry.setAttribute('split', new THREE.BufferAttribute(splits, 3))
  geometry.setAttribute('alpha', new THREE.BufferAttribute(alphas, 1))
  geometry.setAttribute('scale', new THREE.BufferAttribute(scales, 1))
  const dots = new THREE.Points(geometry, new THREE.ShaderMaterial({
    uniforms: {
      size: { value: 10 * pixelRatio }, dim: { value: dim },
    },
    vertexShader: `
      attribute vec3 tint;
      attribute vec3 split;
      attribute float alpha;
      attribute float scale;
      uniform float size;
      uniform float dim;
      varying vec3 left;
      varying vec3 right;
      varying float opacity;
      void main() {
        left = tint;
        right = split;
        opacity = alpha * dim;
        gl_PointSize = size * scale;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec3 left;
      varying vec3 right;
      varying float opacity;
      void main() {
        float radius = length(gl_PointCoord - 0.5);
        if (radius > 0.5) discard;
        vec3 color = gl_PointCoord.x < 0.5 ? left : right;
        color = mix(color, vec3(0.004, 0.012, 0.02), smoothstep(0.3, 0.36, radius) * 0.9);
        gl_FragColor = vec4(color, (1.0 - smoothstep(0.44, 0.5, radius)) * opacity);
        #include <colorspace_fragment>
      }`,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  }))
  dots.renderOrder = 2
  return dots
}

const boxEdges = [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]]

function overviewBoxes(items: OverviewItem[], opacity: number) {
  const points: THREE.Vector3[] = []
  const colors: number[] = []
  const color = new THREE.Color()
  for (const item of items) {
    if (!item.box) continue
    const [low, high] = item.box
    const corners = Array.from({ length: 8 }, (_, i) =>
      new THREE.Vector3(i & 1 ? high[0] : low[0], i & 2 ? high[1] : low[1], i & 4 ? high[2] : low[2]))
    color.set(item.color)
    for (const [a, b] of boxEdges) {
      points.push(corners[a], corners[b])
      colors.push(color.r, color.g, color.b, color.r, color.g, color.b)
    }
  }
  const geometry = new THREE.BufferGeometry().setFromPoints(points)
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
    vertexColors: true, transparent: true, opacity, depthTest: false, depthWrite: false,
  }))
  lines.renderOrder = 1
  return lines
}

const axes = ['x', 'y', 'z'] as const

/**
 * The region two bounding boxes share: translucent faces plus bright edges. Each face lies on a face of
 * one of the two boxes and takes that box's colour; faces both boxes share stay orange.
 */
function overlapVolume(overlap: THREE.Box3, first: THREE.Box3, second: THREE.Box3, firstColor: number, secondColor: number) {
  const corner = (i: number) => new THREE.Vector3(
    i & 1 ? overlap.max.x : overlap.min.x, i & 2 ? overlap.max.y : overlap.min.y, i & 4 ? overlap.max.z : overlap.min.z)
  const positions: number[] = []
  const colors: number[] = []
  const color = new THREE.Color()
  for (let k = 0; k < 3; k++) {
    const axis = axes[k]
    const [u, v] = [1 << ((k + 1) % 3), 1 << ((k + 2) % 3)]
    for (const side of [0, 1]) {
      const from = side
        ? Math.sign(second.max[axis] - first.max[axis])
        : Math.sign(first.min[axis] - second.min[axis])
      color.setHex(from > 0 ? firstColor : from < 0 ? secondColor : candidateColor)
      const base = side << k
      const quad = [base, base | u, base | u | v, base | v].map(corner)
      for (const index of [0, 1, 2, 0, 2, 3]) {
        positions.push(quad[index].x, quad[index].y, quad[index].z)
        colors.push(color.r, color.g, color.b)
      }
    }
  }
  const faces = new THREE.BufferGeometry()
  faces.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  faces.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  const fill = new THREE.Mesh(faces, new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false,
  }))
  fill.renderOrder = 2
  const points = boxEdges.flatMap(([a, b]) => [corner(a), corner(b)])
  const edges = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({
    color: candidateColor, transparent: true, depthTest: false, depthWrite: false,
  }))
  edges.renderOrder = 3
  return [fill, edges]
}

/** Outline of a whole bounding box, faded so the overlap stays the focus. */
function faintBox(bounds: THREE.Box3, color: number) {
  const helper = new THREE.Box3Helper(bounds, color)
  const material = helper.material as THREE.LineBasicMaterial
  material.transparent = true
  material.opacity = 0.4
  return helper
}

function elementGeometry({ mesh, range }: ElementSource) {
  const indices = mesh.geometry.index!.array
  const positions = mesh.geometry.getAttribute('position').array
  const selected = new Float32Array(range.count * 9)
  for (let i = 0; i < range.count * 3; i++) {
    const offset = indices[range.first * 3 + i] * 3
    selected.set(positions.subarray(offset, offset + 3), i * 3)
  }
  return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(selected, 3))
}

function highlightRange({ mesh, range }: ElementSource, base: THREE.Material, highlight: THREE.Material) {
  const geometry = mesh.geometry
  const start = range.first * 3
  const count = range.count * 3
  const end = start + count
  const indexCount = geometry.index!.count
  // Groups preserve the original triangle indices for picking and draw each triangle once.
  if (start > 0) geometry.addGroup(0, start, 0)
  geometry.addGroup(start, count, 1)
  if (end < indexCount) geometry.addGroup(end, indexCount - end, 0)
  mesh.material = [base, highlight]
}

function setMaterialOpacity(material: THREE.Material, opacity: number) {
  const transparent = opacity < 1
  if (material.transparent !== transparent) material.needsUpdate = true
  material.transparent = transparent
  material.opacity = opacity
  material.depthWrite = !transparent
}

function box(element: Element) {
  return new THREE.Box3(new THREE.Vector3(...element.bounds[0]), new THREE.Vector3(...element.bounds[1]))
}

async function loadChunk(bundleId: string, descriptor: Chunk, material: THREE.MeshLambertMaterial, signal: AbortSignal): Promise<LoadedChunk> {
  const response = await fetch('/api/ifc/' + bundleId + '/mesh/' + descriptor.file, { signal })
  if (!response.ok) throw new Error('Unable to load scene geometry.')
  const buffer = await response.arrayBuffer()
  const positionBytes = descriptor.vertices * 12
  if (buffer.byteLength !== positionBytes + descriptor.triangles * 12) throw new Error('Invalid scene buffer size.')
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, 0, descriptor.vertices * 3), 3))
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, positionBytes), 1))
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return { descriptor, mesh: new THREE.Mesh(geometry, material) }
}

/** Line-segment vertices outlining boxes [min x, y, z, max x, y, z]: 24 vertices per box. */
function boxLinePositions(boxes: Float32Array) {
  const positions = new Float32Array(boxes.length / 6 * boxEdges.length * 6)
  let offset = 0
  for (let base = 0; base < boxes.length; base += 6) {
    for (const edge of boxEdges) {
      for (const corner of edge) {
        positions[offset++] = boxes[base + (corner & 1 ? 3 : 0)]
        positions[offset++] = boxes[base + 1 + (corner & 2 ? 3 : 0)]
        positions[offset++] = boxes[base + 2 + (corner & 4 ? 3 : 0)]
      }
    }
  }
  return positions
}

/** Outlines of many boxes as one line object. */
function boxLines(boxes: Float32Array, color: number, opacity: number) {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(boxLinePositions(boxes), 3))
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }))
  lines.renderOrder = 2
  return lines
}

/** Each distinct triangle edge of a (non-indexed) element mesh once, as line-segment vertices. */
function uniqueEdges(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute('position').array
  const seen = new Set<string>()
  const segments: number[] = []
  const key = (i: number) => position[i] + ',' + position[i + 1] + ',' + position[i + 2]
  for (let triangle = 0; triangle < position.length; triangle += 9) {
    for (let side = 0; side < 3; side++) {
      const from = triangle + side * 3
      const to = triangle + (side + 1) % 3 * 3
      const a = key(from)
      const b = key(to)
      if (a === b) continue
      const id = a < b ? a + '|' + b : b + '|' + a
      if (seen.has(id)) continue
      seen.add(id)
      segments.push(position[from], position[from + 1], position[from + 2], position[to], position[to + 1], position[to + 2])
    }
  }
  return Float32Array.from(segments)
}

/** The element whose triangle range holds `triangle`; ranges are sorted by their first triangle. */
function rangeAt(ranges: Chunk['ranges'], triangle: number) {
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const range = ranges[middle]
    if (triangle < range.first) high = middle - 1
    else if (triangle >= range.first + range.count) low = middle + 1
    else return range
  }
  return undefined
}

function clearOverlay(overlay: THREE.Group) {
  for (const child of [...overlay.children]) {
    if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Points) {
      child.geometry.dispose()
      child.material.dispose()
    }
    child.removeFromParent()
  }
}

export function IfcScene(props: Props) {
  const { bundleId, chunks, visible, selection, reset, restore, floor, opacity, overview, activeKey, card, showStats } = props
  const target = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const previousSelection = useRef(selection)
  const previousFloor = useRef(floor)
  const sceneTools = useRef<{
    update: (fit: boolean, findFloor?: boolean) => void; measureDirections: () => void; restore: () => void
    request: (wanted: Discipline[]) => void; race: (spec: RaceSpec | null) => void
  }>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState<Loading | null>({ initial: true, since: 0, stage: 'geometry', parts: {} })
  const [stats, setStats] = useState('')

  useEffect(() => {
    const host = target.current
    if (!host) return
    const abort = new AbortController()
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, reversedDepthBuffer: true })
    } catch {
      setError('WebGL 2 is unavailable. Use the crossing list to browse results.')
      setLoading(null)
      current.current.onDirectionAvailability(false)
      return
    }
    current.current.onDirectionAvailability(true)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setClearColor(background)
    host.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100)
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = false
    scene.add(new THREE.AmbientLight(0xffffff, 1.2))
    const light = new THREE.DirectionalLight(0xffffff, 2)
    light.position.set(0.5, -1, 2)
    scene.add(light)
    const overlay = new THREE.Group()
    const overviewGroup = new THREE.Group()
    scene.add(overlay, overviewGroup)
    const loaded: LoadedChunk[] = []
    const materials = Object.fromEntries(disciplines.map(discipline =>
      [discipline, new THREE.MeshLambertMaterial({ color: palette[discipline] })])) as Record<Discipline, THREE.MeshLambertMaterial>
    const highlights = Object.fromEntries(disciplines.map(discipline =>
      [discipline, new THREE.MeshBasicMaterial()])) as Record<Discipline, THREE.MeshBasicMaterial>
    // The race draws TOUCH into raceLeft and Pierce into raceRight; each half of the canvas renders one of them.
    const raceLeft = new THREE.Group()
    const raceRight = new THREE.Group()
    const raceLeftAnimation = new THREE.Group()
    const raceRightAnimation = new THREE.Group()
    const raceLeftCloseUp = new THREE.Group()
    const raceRightCloseUp = new THREE.Group()
    raceLeft.add(raceLeftAnimation, raceLeftCloseUp)
    raceRight.add(raceRightAnimation, raceRightCloseUp)
    raceLeft.visible = raceRight.visible = false
    scene.add(raceLeft, raceRight)
    let race: {
      spec: RaceSpec; trail: THREE.LineSegments; front: THREE.LineSegments
      found: THREE.Points; confirmed: THREE.Points; pierce: THREE.Points; confirmedBefore: Int32Array
    } | null = null
    let raceFrame = 0
    // The two halves split the canvas area left free by the control panel and the floor rail, so neither view hides
    // under them. Kept in CSS pixels; the overlay reads the divider from --race-divider.
    let raceLayout = { height: 1, views: [[0, 1], [1, 1]] as [number, number][] }
    const measureRace = () => {
      const width = host.clientWidth
      const height = host.clientHeight
      const bounds = host.getBoundingClientRect()
      const stage = host.closest('.ifc-stage')
      const edge = (selector: string) => stage?.querySelector(selector)?.getBoundingClientRect()
      const column = edge('.ifc-hud-column')
      const rail = edge('.ifc-rail')
      let left = column ? Math.max(0, column.right - bounds.left + 12) : 0
      let right = rail ? Math.max(0, bounds.right - rail.left + 12) : 0
      if (width - left - right < width * 0.4) left = right = 0
      const half = Math.floor((width - left - right) / 2)
      raceLayout = { height, views: [[left, half], [left + half, width - right - left - half]] }
      root.current?.style.setProperty('--race-divider', left + half + 'px')
      root.current?.style.setProperty('--race-left', left + 'px')
      root.current?.style.setProperty('--race-right', right + 'px')
      camera.aspect = Math.max(half, 1) / Math.max(height, 1)
      camera.updateProjectionMatrix()
    }
    // Disciplines whose chunks have all been loaded; requested ones are queued or loading.
    const ready = new Set<Discipline>()
    const requested = new Set<Discipline>()
    const highlightedChunks = new Map<ChunkMesh, THREE.Material>()
    const sceneBounds = new THREE.Box3()
    const viewBounds = new THREE.Box3()
    const depthCenter = new THREE.Vector3()
    const depthHalfSize = new THREE.Vector3()
    const viewDirection = new THREE.Vector3()
    const projected = new THREE.Vector3()
    const raycaster = new THREE.Raycaster()
    const elementChunks = new Map<string, ElementSource>()
    const contactCache = new Map<string, Contact[]>()
    const reportedCounts = new Set<string>()
    let pickable: { key: string; point: THREE.Vector3 }[] = []
    let anchorPoint: THREE.Vector3 | null = null
    // Points outlining the inspected crossing on screen; the card is placed beside them, never over them.
    let focusOutline: THREE.Vector3[] = []
    let activePoints: THREE.Vector3[] = []
    let directionTimer: number | undefined
    const started = performance.now()
    let loadMs = 0
    let inspectStart: number | undefined
    let highlightMs = 0
    let orbiting = false
    let lastOrbitFrame = 0
    const orbitIntervals: number[] = []
    let zMin = -Infinity
    let zMax = Infinity
    let frame = 0
    let disposed = false
    let placed = false
    let flight = 0
    let savedView: { target: THREE.Vector3; position: THREE.Vector3 } | null = null
    const measureDirections = () => {
      window.clearTimeout(directionTimer)
      if (!loadMs) return
      const [da, db] = current.current.directionCell
      // Wait until both sides' geometry is loaded; each finished batch measures again.
      if (!ready.has(da) || !ready.has(db)) return
      const prefix = da + '-' + db + ':'
      const queue = current.current.directionPairs.filter(([a, b]) => !reportedCounts.has(prefix + a.id + ':' + b.id))
      const measure = () => {
        const counts: Record<string, DirectionCounts | null> = {}
        const started = performance.now()
        while (queue.length && performance.now() - started < 5) {
          const [a, b] = queue.shift()!
          const key = prefix + a.id + ':' + b.id
          let contacts = contactCache.get(key)
          if (!contacts) {
            const left = elementChunks.get(da + ':' + a.id)
            const right = elementChunks.get(db + ':' + b.id)
            if (!left || !right) {
              counts[key] = null
              reportedCounts.add(key)
              continue
            }
            const first = elementGeometry(left)
            const second = elementGeometry(right)
            contacts = findDirectionalContacts(first, second, box(a).intersect(box(b)))
            first.dispose()
            second.dispose()
            contactCache.set(key, contacts)
          }
          counts[key] = countDirections(contacts)
          reportedCounts.add(key)
        }
        if (Object.keys(counts).length) current.current.onDirectionCounts(counts)
        if (queue.length) directionTimer = window.setTimeout(measure, 0)
      }
      if (queue.length) directionTimer = window.setTimeout(measure, 0)
    }
    const updateDepthRange = () => {
      if (viewBounds.isEmpty()) return
      camera.getWorldDirection(viewDirection)
      const centerDepth = viewBounds.getCenter(depthCenter).sub(camera.position).dot(viewDirection)
      viewBounds.getSize(depthHalfSize).multiplyScalar(0.5)
      const extent = Math.abs(viewDirection.x) * depthHalfSize.x +
        Math.abs(viewDirection.y) * depthHalfSize.y + Math.abs(viewDirection.z) * depthHalfSize.z
      const near = Math.max(0.01, (centerDepth - extent) * 0.8)
      const far = Math.max(near + 1, centerDepth + extent + 1)
      if (camera.near !== near || camera.far !== far) {
        camera.near = near
        camera.far = far
        camera.updateProjectionMatrix()
      }
    }
    const placeAnchor = () => {
      const element = anchor.current
      if (!element) return
      if (!anchorPoint) {
        element.style.visibility = 'hidden'
        return
      }
      camera.getWorldDirection(viewDirection)
      const width = host.clientWidth
      const height = host.clientHeight
      let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
      for (const point of focusOutline) {
        if (projected.copy(point).sub(camera.position).dot(viewDirection) <= 0) continue
        projected.copy(point).project(camera)
        const x = (projected.x + 1) / 2 * width
        const y = (1 - projected.y) / 2 * height
        left = Math.min(left, x); right = Math.max(right, x)
        top = Math.min(top, y); bottom = Math.max(bottom, y)
      }
      if (left > right) return
      const card = element.firstElementChild as HTMLElement | null
      const cardWidth = card?.offsetWidth ?? 280
      const cardHeight = card?.offsetHeight ?? 120
      const gap = 18
      const margin = 12
      // Prefer the side with room for the whole card; otherwise take the roomier side.
      const roomRight = width - margin - (right + gap)
      const roomLeft = left - gap - margin
      const onRight = roomRight >= cardWidth || (roomLeft < cardWidth && roomRight >= roomLeft)
      const x = onRight ? Math.min(right + gap, width - margin - cardWidth) : Math.max(left - gap - cardWidth, margin)
      const y = Math.min(Math.max((top + bottom) / 2 - cardHeight / 2, margin), height - margin - cardHeight)
      element.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
      element.style.visibility = 'visible'
    }
    const invalidate = () => {
      if (disposed || frame) return
      frame = requestAnimationFrame(timestamp => {
        frame = 0
        updateDepthRange()
        if (race) {
          const { height, views } = raceLayout
          renderer.setScissorTest(false)
          renderer.clear()
          renderer.setScissorTest(true)
          views.forEach(([x, width], index) => {
            raceLeft.visible = index === 0
            raceRight.visible = index === 1
            renderer.setViewport(x, 0, width, height)
            renderer.setScissor(x, 0, width, height)
            renderer.render(scene, camera)
          })
          renderer.setScissorTest(false)
          renderer.setViewport(0, 0, host.clientWidth, host.clientHeight)
        } else {
          renderer.render(scene, camera)
        }
        placeAnchor()
        if (!loadMs) return
        if (inspectStart !== undefined) {
          highlightMs = performance.now() - inspectStart
          inspectStart = undefined
        }
        if (orbiting) {
          if (lastOrbitFrame) {
            orbitIntervals.push(timestamp - lastOrbitFrame)
            if (orbitIntervals.length > 24) orbitIntervals.shift()
          }
          lastOrbitFrame = timestamp
        }
        if (!current.current.showStats) return
        const ordered = [...orbitIntervals].sort((a, b) => a - b)
        const orbitInterval = ordered.length >= 4 ? ordered[Math.floor(ordered.length / 2)] : 0
        const info = renderer.info.render
        setStats(info.triangles.toLocaleString() + ' triangles · ' + info.calls + ' draw calls' +
          ' · geometry ready in ' + (loadMs / 1000).toFixed(2) + ' s' +
          (highlightMs ? ' · highlight ' + Math.round(highlightMs) + ' ms' : '') +
          (orbitInterval ? ' · orbit ' + Math.round(1000 / orbitInterval) + ' fps' : ''))
      })
    }
    const fitBox = (bounds: THREE.Box3, anchor?: THREE.Vector3) => {
      if (bounds.isEmpty()) return
      const center = anchor ?? bounds.getCenter(new THREE.Vector3())
      const radius = Math.max(Math.hypot(
        Math.max(center.x - bounds.min.x, bounds.max.x - center.x),
        Math.max(center.y - bounds.min.y, bounds.max.y - center.y),
        Math.max(center.z - bounds.min.z, bounds.max.z - center.z),
      ), 0.2)
      const vertical = THREE.MathUtils.degToRad(camera.fov) / 2
      const halfFov = Math.min(vertical, Math.atan(Math.tan(vertical) * camera.aspect))
      const distance = radius / Math.sin(halfFov) * 1.15
      if (!placed) {
        // The first view uses a fixed overview angle; afterwards the camera keeps the direction the user chose.
        placed = true
        controls.target.copy(center)
        camera.position.copy(center).add(new THREE.Vector3(1, -1.3, 0.9).normalize().multiplyScalar(distance))
        controls.update()
        return
      }
      const direction = camera.position.clone().sub(controls.target).normalize()
      fly(center, direction, distance)
    }
    /** Glide the orbit target to `center`, ending `distance` away along `direction`. */
    const fly = (center: THREE.Vector3, direction: THREE.Vector3, distance: number) => {
      cancelAnimationFrame(flight)
      flight = 0
      const fromTarget = controls.target.clone()
      const fromOffset = camera.position.clone().sub(fromTarget)
      const fromDistance = Math.max(fromOffset.length(), 1e-6)
      const fromDirection = fromOffset.divideScalar(fromDistance)
      const along = new THREE.Vector3()
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const duration = reduced ? 0 : 550
      const started = performance.now()
      const step = (now: number) => {
        const t = duration ? Math.min(1, (now - started) / duration) : 1
        const eased = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
        controls.target.lerpVectors(fromTarget, center, eased)
        // Interpolate the distance geometrically so large zooms feel even.
        const current = fromDistance * (distance / fromDistance) ** eased
        along.lerpVectors(fromDirection, direction, eased).normalize()
        camera.position.copy(controls.target).addScaledVector(along, current)
        controls.update()
        flight = t < 1 && !disposed ? requestAnimationFrame(step) : 0
      }
      if (duration) flight = requestAnimationFrame(step)
      else step(started)
    }
    const update = (fit: boolean, findFloor = false) => {
      const next = current.current
      if (findFloor && next.selection.started !== undefined) inspectStart = next.selection.started
      const pairSelected = next.selection.elements.length === 2
      const boxesOnly = next.presentation === 'candidates' && pairSelected
      const crossingSelected = pairSelected && !next.selection.rejected && !boxesOnly
      const showDirections = next.presentation === 'combined' || next.presentation === 'forward' || next.presentation === 'reverse'
      const direction = next.presentation === 'forward' || next.presentation === 'reverse' ? next.presentation : undefined
      const contextOpacity = boxesOnly ? 0.08 : crossingSelected ? 0.22 : 1
      for (const discipline of Object.keys(materials) as Discipline[]) {
        setMaterialOpacity(materials[discipline], next.opacity[discipline] * contextOpacity)
      }
      const baseMaterial = (discipline: Discipline) => materials[discipline]
      clearOverlay(overlay)
      clearOverlay(overviewGroup)
      clearOverlay(raceLeftCloseUp)
      clearOverlay(raceRightCloseUp)
      for (const [mesh, base] of highlightedChunks) {
        mesh.geometry.clearGroups()
        mesh.material = base
      }
      highlightedChunks.clear()
      for (const item of loaded) item.mesh.material = baseMaterial(item.descriptor.discipline)
      const selectionBounds = new THREE.Box3()
      let overlapBounds: THREE.Box3 | undefined
      const selectedSources: ElementSource[] = []
      for (const [discipline, element] of next.selection.elements) {
        const elementBounds = box(element)
        selectionBounds.union(elementBounds)
        overlapBounds = overlapBounds ? overlapBounds.intersect(elementBounds) : elementBounds.clone()
        if (next.visible[discipline] && boxesOnly) {
          overlay.add(faintBox(box(element), palette[discipline]))
        } else if (next.visible[discipline] && (next.selection.rejected || next.selection.outline)) {
          overlay.add(new THREE.Box3Helper(box(element), selectedPalette[discipline]))
        }
        const source = elementChunks.get(discipline + ':' + element.id)
        if (source) {
          selectedSources.push(source)
          const highlight = highlights[discipline]
          // The candidate step keeps discipline colours so the meshes stay distinct from the yellow boxes.
          highlight.color.setHex(showDirections || boxesOnly ? palette[discipline] : selectedPalette[discipline])
          setMaterialOpacity(highlight, next.opacity[discipline])
          highlightRange(source, baseMaterial(discipline), highlight)
          highlightedChunks.set(source.mesh, baseMaterial(discipline))
        }
      }
      if (next.scan) {
        // TOUCH's boxes for one element; in the race they belong to TOUCH's half only.
        const target = race ? raceLeftCloseUp : overlay
        if (next.scan.scanned.length) target.add(boxLines(next.scan.scanned, hex(findColor), race ? 0.35 : 0.22))
        if (next.scan.hits.length) target.add(boxLines(next.scan.hits, candidateColor, 0.95))
      }
      let closeUpRays: number | null = null
      if (race && next.closeUp) {
        // Pierce's half: the element's own edges, each traced as a ray, and where its crossings were hit.
        const [discipline, element] = next.closeUp.element
        const source = elementChunks.get(discipline + ':' + element.id)
        if (source) {
          const geometry = elementGeometry(source)
          const edges = uniqueEdges(geometry)
          geometry.dispose()
          closeUpRays = edges.length / 6
          const lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(edges, 3)),
            new THREE.LineBasicMaterial({ color: rayColor, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }))
          lines.renderOrder = 3
          raceRightCloseUp.add(lines)
          const points: THREE.Vector3[] = []
          for (const [[firstDiscipline, first], [secondDiscipline, second]] of next.closeUp.pairs) {
            const key = firstDiscipline + '-' + secondDiscipline + ':' + first.id + ':' + second.id
            let found = contactCache.get(key)
            const left = elementChunks.get(firstDiscipline + ':' + first.id)
            const right = elementChunks.get(secondDiscipline + ':' + second.id)
            if (!found && left && right) {
              const firstMesh = elementGeometry(left)
              const secondMesh = elementGeometry(right)
              found = findDirectionalContacts(firstMesh, secondMesh, box(first).intersect(box(second)))
              firstMesh.dispose()
              secondMesh.dispose()
              contactCache.set(key, found)
            }
            for (const contact of found ?? []) points.push(contact.point)
          }
          if (points.length) raceRightCloseUp.add(crossingMarkers(points))
        }
      }
      next.onCloseUpRays(closeUpRays)
      if (boxesOnly && overlapBounds && !overlapBounds.isEmpty() &&
        next.selection.elements.every(([discipline]) => next.visible[discipline])) {
        const [[firstDiscipline, first], [secondDiscipline, second]] = next.selection.elements
        overlay.add(...overlapVolume(overlapBounds, box(first), box(second), palette[firstDiscipline], palette[secondDiscipline]))
      }
      let contacts: Contact[] = []
      const activeFloor = next.floor
      const showMarkers = next.selection.elements.every(([discipline]) => next.visible[discipline])
      if (crossingSelected && selectedSources.length === 2 && overlapBounds) {
        const [[firstDiscipline, first], [secondDiscipline, second]] = next.selection.elements
        const key = firstDiscipline + '-' + secondDiscipline + ':' + first.id + ':' + second.id
        const cached = contactCache.get(key)
        if (cached) {
          contacts = cached
        } else {
          const firstMesh = elementGeometry(selectedSources[0])
          const secondMesh = elementGeometry(selectedSources[1])
          contacts = findDirectionalContacts(firstMesh, secondMesh, overlapBounds)
          firstMesh.dispose()
          secondMesh.dispose()
          contactCache.set(key, contacts)
        }
        if (findFloor) next.onContactFloors(next.floors.flatMap((storey, index) =>
          contacts.some(({ point }) => inSection(point.z, storey.bounds)) ? [index] : []))
      }
      if (!next.selection.elements.length) savedView = null
      const section = activeFloor === null ? undefined : next.floors[activeFloor]?.bounds
      zMin = section ? section[0] - sectionBias : -Infinity
      zMax = section ? section[1] - sectionBias : Infinity
      const wasClipped = renderer.clippingPlanes.length > 0
      renderer.clippingPlanes = section ? [
        new THREE.Plane(new THREE.Vector3(0, 0, 1), -zMin),
        new THREE.Plane(new THREE.Vector3(0, 0, -1), zMax),
      ] : []
      if (wasClipped !== Boolean(section)) {
        for (const material of Object.values(materials)) material.needsUpdate = true
        for (const material of Object.values(highlights)) material.needsUpdate = true
      }
      viewBounds.makeEmpty()
      for (const { descriptor, mesh } of loaded) {
        const bounds = mesh.geometry.boundingBox!
        const overlapsSection = bounds.max.z >= zMin && bounds.min.z <= zMax
        mesh.visible = overlapsSection && next.visible[descriptor.discipline] && next.opacity[descriptor.discipline] > 0
        if (overlapsSection) viewBounds.union(bounds)
      }
      viewBounds.min.z = Math.max(zMin, viewBounds.min.z)
      viewBounds.max.z = Math.min(zMax, viewBounds.max.z)
      const visibleContacts = contacts.filter(({ point }) => point.z >= zMin && point.z <= zMax)
      const markers = direction ? visibleContacts.filter(contact => contact[direction]) : visibleContacts
      const visiblePoints = visibleContacts.map(({ point }) => point)
      if (markers.length && showMarkers) {
        const cell = next.selection.elements.map(([discipline]) => discipline) as [Discipline, Discipline]
        overlay.add(showDirections ? directionMarkers(markers, direction, cell, renderer.getPixelRatio()) : crossingMarkers(visiblePoints))
        // "Both" draws each side's piercing edges in that side's colour.
        if (showDirections) for (const side of direction ? [direction] : ['forward', 'reverse'] as const) {
          overlay.add(directionEdgeLines(markers, side, cell))
        }
      }
      next.onContacts(crossingSelected && showMarkers && selectedSources.length === 2 ? markers.length : null)

      const items = race ? [] : next.overview.filter(item => item.key !== next.activeKey &&
        item.position[2] >= zMin - 0.05 && item.position[2] <= zMax + 0.05)
      const dim = pairSelected || next.selection.elements.length ? 0.35 : 1
      if (items.length) overviewGroup.add(overviewDots(items, renderer.getPixelRatio(), dim))
      const boxed = items.filter(item => item.box)
      if (boxed.length) {
        const strong = boxed.filter(item => !item.faded)
        const faded = boxed.filter(item => item.faded)
        if (strong.length) overviewGroup.add(overviewBoxes(strong, 0.5 * dim))
        if (faded.length) overviewGroup.add(overviewBoxes(faded, 0.18 * dim))
      }
      pickable = items.map(item => ({ key: item.key, point: new THREE.Vector3(...item.position) }))

      const contactBox = new THREE.Box3().setFromPoints(visiblePoints)
      const hasContacts = visiblePoints.length > 0
      anchorPoint = null
      focusOutline = []
      if (next.selection.elements.length) {
        const focus = hasContacts ? contactBox.clone() : overlapBounds && !overlapBounds.isEmpty() ? overlapBounds.clone() : selectionBounds.clone()
        focus.min.z = Math.max(zMin, focus.min.z)
        focus.max.z = Math.min(zMax, focus.max.z)
        if (!focus.isEmpty()) {
          anchorPoint = focus.getCenter(new THREE.Vector3())
          focusOutline = Array.from({ length: 8 }, (_, i) => new THREE.Vector3(
            i & 1 ? focus.max.x : focus.min.x, i & 2 ? focus.max.y : focus.min.y, i & 4 ? focus.max.z : focus.min.z))
        }
      }
      activePoints = race ? [] : [...(markers.length && showMarkers ? markers.map(({ point }) => point) : []), ...(anchorPoint ? [anchorPoint] : [])]
      if (fit) {
        const focused = hasContacts ? contactBox.expandByScalar(0.18) : crossingSelected ? selectionBounds : overlapBounds && !overlapBounds.isEmpty()
          ? overlapBounds.expandByScalar(0.5) : selectionBounds
        focused.min.z = Math.max(zMin, focused.min.z)
        focused.max.z = Math.min(zMax, focused.max.z)
        if (next.selection.fit && !focused.isEmpty()) {
          // Remember the view before the first zoom so "Zoom out" can return to it.
          savedView ??= { target: controls.target.clone(), position: camera.position.clone() }
          fitBox(focused)
        }
        else fitBox(viewBounds.isEmpty() ? sceneBounds : viewBounds)
      }
      invalidate()
    }
    const restore = () => {
      if (!savedView) return
      const offset = savedView.position.clone().sub(savedView.target)
      const distance = offset.length()
      fly(savedView.target, offset.divideScalar(distance), distance)
      savedView = null
    }
    const resize = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = host
      if (!clientWidth || !clientHeight) return
      renderer.setSize(clientWidth, clientHeight)
      if (race) measureRace()
      else {
        camera.aspect = clientWidth / clientHeight
        camera.updateProjectionMatrix()
      }
      invalidate()
    })
    resize.observe(host)
    controls.addEventListener('change', invalidate)
    controls.addEventListener('start', () => { cancelAnimationFrame(flight); flight = 0; orbiting = true; lastOrbitFrame = 0; orbitIntervals.length = 0 })
    controls.addEventListener('end', () => { orbiting = false })
    // The most recently pressed mouse button drives the camera: right-drag pans, pressing left on top rotates, and
    // releasing left while right is still held pans again. Browsers report a second button only as a pointermove
    // with a new `buttons` mask, which OrbitControls ignores, so restart its drag with the button now on top.
    const buttonCodes: [number, number][] = [[1, 0], [2, 2], [4, 1]]
    const restartDrag = (controls as unknown as { _onMouseDown(event: Pick<MouseEvent,
      'button' | 'clientX' | 'clientY' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): void })._onMouseDown.bind(controls)
    let held: number[] = []
    let heldMask = 0
    const pointerDown = new THREE.Vector2()
    const start = (event: PointerEvent) => {
      pointerDown.set(event.clientX, event.clientY)
      if (event.pointerType !== 'mouse') return
      held = [event.button]
      heldMask = event.buttons
    }
    const chord = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || !held.length || event.buttons === heldMask || !event.buttons) return
      const top = held.at(-1)
      for (const [bit, button] of buttonCodes) {
        if (heldMask & bit && !(event.buttons & bit)) held = held.filter(item => item !== button)
        if (!(heldMask & bit) && event.buttons & bit) held.push(button)
      }
      heldMask = event.buttons
      const next = held.at(-1)
      if (next === undefined || next === top) return
      const { clientX, clientY, ctrlKey, metaKey, shiftKey } = event
      restartDrag({ button: next, clientX, clientY, ctrlKey, metaKey, shiftKey })
    }
    const finish = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && !event.buttons) { held = []; heldMask = 0 }
    }
    const screenDistance = (point: THREE.Vector3, rect: DOMRect, x: number, y: number) => {
      if (projected.copy(point).sub(camera.position).dot(viewDirection) <= 0) return Infinity
      projected.copy(point).project(camera)
      return ((projected.x + 1) / 2 * rect.width - x) ** 2 + ((1 - projected.y) / 2 * rect.height - y) ** 2
    }
    // Clicks only act on crossings: near the inspected crossing keeps it, near another dot selects that one,
    // and anywhere else (a slab, empty space) clears the selection. Clicking geometry never jumps to a crossing.
    const pick = (event: PointerEvent) => {
      if (event.button !== 0 || pointerDown.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5) return
      const rect = renderer.domElement.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      camera.getWorldDirection(viewDirection)
      if (!race) {
        if (activePoints.some(point => screenDistance(point, rect, x, y) < 24 ** 2)) return
        let closest: string | undefined
        let closestDistance = 14 ** 2
        for (const { key, point } of pickable) {
          const distance = screenDistance(point, rect, x, y)
          if (distance < closestDistance) {
            closest = key
            closestDistance = distance
          }
        }
        if (closest !== undefined) return current.current.onOverviewPick(closest)
      }
      // While racing, each half is its own view of the same camera.
      const view = race ? raceLayout.views.find(([left, width]) => x >= left && x < left + width) : [0, rect.width]
      if (!view) return
      const discipline = current.current.pickDiscipline
      if (discipline && current.current.visible[discipline]) {
        raycaster.setFromCamera(new THREE.Vector2((x - view[0]) / view[1] * 2 - 1, 1 - y / rect.height * 2), camera)
        const meshes = loaded.filter(item => item.descriptor.discipline === discipline && item.mesh.visible)
        // Raycasting ignores the floor section's clipping planes, so hits outside the section are skipped.
        const hit = raycaster.intersectObjects(meshes.map(item => item.mesh), false)
          .find(entry => entry.point.z >= zMin && entry.point.z <= zMax && entry.faceIndex != null)
        const chunk = hit && meshes.find(item => item.mesh === hit.object)
        const range = chunk && rangeAt(chunk.descriptor.ranges, hit.faceIndex!)
        if (range) return current.current.onElementPick(range.id)
      }
      current.current.onBackgroundClick()
    }
    renderer.domElement.addEventListener('pointerdown', start)
    renderer.domElement.addEventListener('pointerup', pick)
    // On the canvas, so it runs before OrbitControls' own pointermove listener on the document.
    renderer.domElement.addEventListener('pointermove', chord)
    renderer.domElement.ownerDocument.addEventListener('pointerup', finish)
    const disposeChunk = (item: LoadedChunk) => {
      item.mesh.geometry.dispose()
    }
    // Chunks load in batches: the first covers the disciplines shown at start, later ones follow on request.
    const queue: Chunk[] = []
    let progress: Loading['parts'] = {}
    let workers = 0
    const show = (stage: Loading['stage'] = 'geometry') =>
      setLoading(previous => ({ initial: !loadMs, since: previous?.since ?? performance.now(), stage, parts: { ...progress } }))
    setError('')
    async function load() {
      workers++
      while (!disposed && queue.length) {
        const chunk = queue.shift()!
        try {
          const item = await loadChunk(bundleId, chunk, materials[chunk.discipline], abort.signal)
          if (disposed) { disposeChunk(item); return }
          loaded.push(item)
          scene.add(item.mesh)
          sceneBounds.union(item.mesh.geometry.boundingBox!)
          for (const range of chunk.ranges) elementChunks.set(chunk.discipline + ':' + range.id, { mesh: item.mesh, range })
        } catch (error) {
          if (!disposed) setError((error as Error).message)
        }
        progress[chunk.discipline]!.done += chunkBytes(chunk)
        if (!disposed) show()
      }
      if (--workers || disposed) return
      // The last worker of a batch marks its disciplines ready and refreshes the view, after a frame shows that step.
      for (const discipline of requested) ready.add(discipline)
      show('view')
      await nextFrame()
      if (disposed || workers) return
      setLoading(null)
      const first = !loadMs
      if (first) loadMs = performance.now() - started
      update(first, first)
      measureDirections()
    }
    const request = (wanted: Discipline[]) => {
      const fresh = wanted.filter(discipline => !requested.has(discipline))
      if (!fresh.length) return
      for (const discipline of fresh) requested.add(discipline)
      const batch = chunks.filter(chunk => fresh.includes(chunk.discipline))
      // A batch that starts while another is loading joins it; one that starts idle after the first load restarts the timer.
      const restart = !workers && loadMs > 0
      if (!workers) progress = {}
      for (const chunk of batch) {
        const part = progress[chunk.discipline] ??= { done: 0, total: 0 }
        part.total += chunkBytes(chunk)
      }
      queue.push(...batch)
      if (batch.length) setLoading(previous => ({
        initial: !loadMs, since: restart || !previous ? performance.now() : previous.since, stage: 'geometry', parts: { ...progress },
      }))
      const spawn = Math.min(6, queue.length) - workers
      for (let i = 0; i < spawn; i++) void load()
      if (!workers) {
        for (const discipline of fresh) ready.add(discipline)
        setLoading(null)
      }
    }
    // Draws as much of the race as has happened by `now`; returns whether TOUCH has finished.
    const advanceRace = (now: number) => {
      if (!race) return true
      const { spec, trail, front, found, confirmed, pierce, confirmedBefore } = race
      const clock = raceClock(spec, now)
      const leafCount = spec.leaves.length / 6
      const lit = Math.floor(leafCount * clock.found)
      const span = Math.max(1, Math.ceil(leafCount * 0.04))
      trail.geometry.setDrawRange(0, lit * 24)
      front.geometry.setDrawRange(Math.max(0, lit - span) * 24, clock.found < 1 ? Math.min(span, lit) * 24 : 0)
      ;(trail.material as THREE.LineBasicMaterial).opacity = 0.22 * (1 - 0.6 * clock.checked)
      let low = 0
      let high = spec.candidateLeaf.length
      while (low < high) {
        const middle = (low + high) >> 1
        if (spec.candidateLeaf[middle] < lit) low = middle + 1
        else high = middle
      }
      const resolved = Math.floor(spec.crosses.length * clock.checked)
      found.geometry.setDrawRange(resolved, Math.max(0, low - resolved))
      confirmed.geometry.setDrawRange(0, confirmedBefore[resolved])
      pierce.geometry.setDrawRange(0, clock.pierceDone ? spec.crossings.length / 3 : 0)
      return clock.done
    }
    const setRace = (spec: RaceSpec | null) => {
      if (race?.spec === spec) return
      cancelAnimationFrame(raceFrame)
      raceFrame = 0
      clearOverlay(raceLeftAnimation)
      clearOverlay(raceRightAnimation)
      race = null
      if (spec) {
        const positions = new THREE.BufferAttribute(boxLinePositions(spec.leaves), 3)
        const sweep = (opacity: number) => {
          const geometry = new THREE.BufferGeometry().setAttribute('position', positions)
          const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
            color: hex(findColor), transparent: true, opacity, depthWrite: false,
          }))
          lines.renderOrder = 2
          return lines
        }
        const dots = (centres: Float32Array, color: string, scale: number) => {
          const items: OverviewItem[] = []
          for (let i = 0; i < centres.length; i += 3) items.push({ key: '', position: [centres[i], centres[i + 1], centres[i + 2]], color, scale })
          return overviewDots(items, renderer.getPixelRatio(), 1)
        }
        const confirmedBefore = new Int32Array(spec.crosses.length + 1)
        spec.crosses.forEach((crosses, index) => { confirmedBefore[index + 1] = confirmedBefore[index] + crosses })
        race = {
          spec, trail: sweep(0.22), front: sweep(0.95),
          found: dots(spec.candidates, signalColors.candidate, 0.7),
          confirmed: dots(spec.candidates.filter((_, index) => spec.crosses[Math.floor(index / 3)]), signalColors.crossing, 1),
          pierce: dots(spec.crossings, signalColors.crossing, 1),
          confirmedBefore,
        }
        raceLeftAnimation.add(race.trail, race.front, race.found, race.confirmed)
        raceRightAnimation.add(race.pierce)
        const tick = () => {
          if (!race) return
          const done = advanceRace(performance.now())
          invalidate()
          raceFrame = done ? 0 : requestAnimationFrame(tick)
        }
        tick()
      }
      const { clientWidth, clientHeight } = host
      if (race) measureRace()
      else if (clientWidth && clientHeight) {
        camera.aspect = clientWidth / clientHeight
        camera.updateProjectionMatrix()
      }
      overviewGroup.visible = !race
      raceLeft.visible = raceRight.visible = false
      update(false)
      if (loadMs) fitBox(viewBounds.isEmpty() ? sceneBounds : viewBounds)
    }
    sceneTools.current = { update, measureDirections, restore, request, race: setRace }
    request(current.current.loadDisciplines)
    return () => {
      disposed = true
      abort.abort()
      window.clearTimeout(directionTimer)
      sceneTools.current = null
      cancelAnimationFrame(frame)
      cancelAnimationFrame(flight)
      resize.disconnect()
      controls.dispose()
      renderer.domElement.removeEventListener('pointerdown', start)
      renderer.domElement.removeEventListener('pointerup', pick)
      renderer.domElement.removeEventListener('pointermove', chord)
      renderer.domElement.ownerDocument.removeEventListener('pointerup', finish)
      clearOverlay(overlay)
      clearOverlay(overviewGroup)
      loaded.forEach(disposeChunk)
      Object.values(materials).forEach(material => material.dispose())
      Object.values(highlights).forEach(material => material.dispose())
      cancelAnimationFrame(raceFrame)
      clearOverlay(raceLeftAnimation)
      clearOverlay(raceRightAnimation)
      clearOverlay(raceLeftCloseUp)
      clearOverlay(raceRightCloseUp)
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [bundleId, chunks])

  useEffect(() => {
    const changed = previousSelection.current !== selection
    sceneTools.current?.update((selection.fit && changed) || previousFloor.current !== floor, changed)
    previousSelection.current = selection
    previousFloor.current = floor
  }, [visible, selection, floor, opacity, props.presentation, overview, props.scan, props.closeUp, activeKey, showStats])
  useEffect(() => { sceneTools.current?.race(props.race) }, [props.race])
  useEffect(() => { sceneTools.current?.measureDirections() }, [props.directionPairs])
  useEffect(() => { sceneTools.current?.request(props.loadDisciplines) }, [props.loadDisciplines])
  useEffect(() => { sceneTools.current?.update(true) }, [reset])
  useEffect(() => { if (restore) sceneTools.current?.restore() }, [restore])

  return <div ref={root} className="ifc-scene">
    <div ref={target} className="ifc-canvas" aria-label="Sixty5 3D building view" />
    <div ref={anchor} className="ifc-anchor" style={{ visibility: 'hidden' }}>{card}</div>
    {loading && !error && <IfcLoader {...loaderProps(loading, props.dataSteps)} />}
    {error && <p className="ifc-scene-error" role="alert">{error}</p>}
    {showStats && stats && <p className="ifc-stats">{stats}</p>}
    {props.race && props.raceHud}
  </div>
}

function loaderProps(loading: Loading, dataSteps: LoadStep[]) {
  const parts = disciplines.flatMap(discipline => {
    const part = loading.parts[discipline]
    return part ? [{ label: labels[discipline], color: layerColors[discipline], ...part }] : []
  })
  const done = parts.reduce((sum, part) => sum + part.done, 0)
  const total = parts.reduce((sum, part) => sum + part.total, 0)
  const geometry: LoadStep = {
    label: loading.initial ? 'Geometry of the shown layers' : 'Geometry', state: loading.stage === 'view' ? 'done' : 'active',
    detail: total ? megabytes(done) + ' / ' + megabytes(total) : undefined, parts,
  }
  if (!loading.initial) {
    const names = parts.map(part => part.label).join(', ')
    return { title: 'Loading ' + (names || 'layer') + ' geometry', since: loading.since, steps: [geometry] }
  }
  return {
    title: 'Loading the Sixty5 building', since: loading.since,
    steps: [...dataSteps, geometry, { label: 'Preparing the 3D view', state: loading.stage === 'view' ? 'active' : 'waiting' } as LoadStep],
  }
}
