import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, DirectionFilter, Discipline, Element, Floor, OverviewItem, Selection } from './ifcModel'
import { directionColor, disciplines, inSection, labels, layerColors, sectionBias, signalColors } from './ifcModel'
import { IfcLoader, megabytes } from './IfcLoader'
import type { LoadStep } from './IfcLoader'
import { countDirections, findDirectionalContacts } from './ifcCrossing'
import type { Contact, Direction, DirectionCounts } from './ifcCrossing'
import type { PairRays } from './ifcPairHits'

type ChunkMesh = THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>
type LoadedChunk = { descriptor: Chunk; mesh: ChunkMesh }
type ElementSource = { mesh: LoadedChunk['mesh']; range: Chunk['ranges'][number] }
export type Presentation = 'plain' | 'combined' | Direction | 'candidates'
/** Pierce's own rays for the inspected pair (a live pair-hits query), shown instead of the browser's contact points. */
export type SceneRays = { rays: PairRays; cell: [Discipline, Discipline]; direction: DirectionFilter }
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
  /** Pierce's rays for the selected pair, if they have arrived. */
  rays?: SceneRays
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

/** Pierce's rays for one pair: rays that hit in their side's colour, misses faint, a dot per hit. */
function pierceRays({ rays, cell, direction }: SceneRays, pixelRatio: number) {
  const sides = (['a', 'b'] as const).filter(side => direction === 'both' || (side === 'a') === (direction === 'forward'))
  const color = new THREE.Color()
  const hitting: number[] = []
  const colors: number[] = []
  const missing: number[] = []
  for (const side of sides) {
    color.setHex(edgeColor(cell, side === 'a' ? 'forward' : 'reverse'))
    for (const [, x0, y0, z0, x1, y1, z1, hits] of rays.rays[side]) {
      if (hits) {
        hitting.push(x0, y0, z0, x1, y1, z1)
        colors.push(color.r, color.g, color.b, color.r, color.g, color.b)
      } else missing.push(x0, y0, z0, x1, y1, z1)
    }
  }
  const objects: THREE.Object3D[] = []
  if (missing.length) {
    const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(missing, 3))
    const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
      color: 0x8a9aa2, transparent: true, opacity: 0.3, depthTest: false, depthWrite: false,
    }))
    lines.renderOrder = 2
    objects.push(lines)
  }
  if (hitting.length) {
    const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(hitting, 3))
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
    const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
      vertexColors: true, transparent: true, depthTest: false, depthWrite: false,
    }))
    lines.renderOrder = 3
    objects.push(lines)
  }
  const hits: Contact[] = rays.hits.flatMap((hit): Contact[] => {
    if (!hit.point || !sides.includes(hit.from)) return []
    const point = new THREE.Vector3(...hit.point)
    return [hit.from === 'a' ? { point, forward: new Set() } : { point, reverse: new Set() }]
  })
  if (hits.length) objects.push(directionMarkers(hits, undefined, cell, pixelRatio))
  return { objects, points: hits.map(hit => hit.point) }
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
  items.forEach((item, index) => {
    positions.set(item.position, index * 3)
    color.set(item.color).toArray(tints, index * 3)
    color.set(item.split ?? item.color).toArray(splits, index * 3)
    alphas[index] = item.faded ? 0.4 : 1
  })
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('tint', new THREE.BufferAttribute(tints, 3))
  geometry.setAttribute('split', new THREE.BufferAttribute(splits, 3))
  geometry.setAttribute('alpha', new THREE.BufferAttribute(alphas, 1))
  const dots = new THREE.Points(geometry, new THREE.ShaderMaterial({
    uniforms: {
      size: { value: 10 * pixelRatio }, dim: { value: dim },
    },
    vertexShader: `
      attribute vec3 tint;
      attribute vec3 split;
      attribute float alpha;
      uniform float size;
      uniform float dim;
      varying vec3 left;
      varying vec3 right;
      varying float opacity;
      void main() {
        left = tint;
        right = split;
        opacity = alpha * dim;
        gl_PointSize = size;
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
  const anchor = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const previousSelection = useRef(selection)
  const previousFloor = useRef(floor)
  const sceneTools = useRef<{
    update: (fit: boolean, findFloor?: boolean) => void; measureDirections: () => void; restore: () => void
    request: (wanted: Discipline[]) => void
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
        renderer.render(scene, camera)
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
      clearOverlay(overlay)
      clearOverlay(overviewGroup)
      for (const [mesh, base] of highlightedChunks) {
        mesh.geometry.clearGroups()
        mesh.material = base
      }
      highlightedChunks.clear()
      const selectionBounds = new THREE.Box3()
      let overlapBounds: THREE.Box3 | undefined
      const selectedSources: ElementSource[] = []
      for (const [discipline, element] of next.selection.elements) {
        const elementBounds = box(element)
        selectionBounds.union(elementBounds)
        overlapBounds = overlapBounds ? overlapBounds.intersect(elementBounds) : elementBounds.clone()
        if (next.visible[discipline] && boxesOnly) {
          overlay.add(faintBox(box(element), palette[discipline]))
        } else if (next.visible[discipline] && next.selection.rejected) {
          overlay.add(new THREE.Box3Helper(box(element), selectedPalette[discipline]))
        }
        const source = elementChunks.get(discipline + ':' + element.id)
        if (source) {
          selectedSources.push(source)
          const highlight = highlights[discipline]
          // The candidate step keeps discipline colours so the meshes stay distinct from the yellow boxes.
          highlight.color.setHex(showDirections || boxesOnly ? palette[discipline] : selectedPalette[discipline])
          setMaterialOpacity(highlight, next.opacity[discipline])
          highlightRange(source, materials[discipline], highlight)
          highlightedChunks.set(source.mesh, materials[discipline])
        }
      }
      if (boxesOnly && overlapBounds && !overlapBounds.isEmpty() &&
        next.selection.elements.every(([discipline]) => next.visible[discipline])) {
        const [[firstDiscipline, first], [secondDiscipline, second]] = next.selection.elements
        overlay.add(...overlapVolume(overlapBounds, box(first), box(second), palette[firstDiscipline], palette[secondDiscipline]))
      }
      let contacts: Contact[] = []
      const activeFloor = next.floor
      const showMarkers = next.selection.elements.every(([discipline]) => next.visible[discipline])
      const rays = pairSelected && showMarkers ? next.rays : undefined
      if (crossingSelected && selectedSources.length === 2 && overlapBounds && !rays) {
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
      let rayPoints: THREE.Vector3[] = []
      if (rays) {
        const drawn = pierceRays(rays, renderer.getPixelRatio())
        overlay.add(...drawn.objects)
        rayPoints = drawn.points.filter(point => point.z >= zMin && point.z <= zMax)
      }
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
      next.onContacts(crossingSelected && showMarkers && selectedSources.length === 2 && !rays ? markers.length : null)

      const items = next.overview.filter(item => item.key !== next.activeKey &&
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

      const focusPoints = rays ? rayPoints : visiblePoints
      const contactBox = new THREE.Box3().setFromPoints(focusPoints)
      const hasContacts = focusPoints.length > 0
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
      activePoints = [...(rays ? rayPoints : markers.length && showMarkers ? markers.map(({ point }) => point) : []),
        ...(anchorPoint ? [anchorPoint] : [])]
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
      camera.aspect = clientWidth / clientHeight
      camera.updateProjectionMatrix()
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
      if (closest !== undefined) current.current.onOverviewPick(closest)
      else current.current.onBackgroundClick()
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
    sceneTools.current = { update, measureDirections, restore, request }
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
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [bundleId, chunks])

  useEffect(() => {
    const changed = previousSelection.current !== selection
    sceneTools.current?.update((selection.fit && changed) || previousFloor.current !== floor, changed)
    previousSelection.current = selection
    previousFloor.current = floor
  }, [visible, selection, floor, opacity, props.presentation, overview, activeKey, showStats, props.rays])
  useEffect(() => { sceneTools.current?.measureDirections() }, [props.directionPairs])
  useEffect(() => { sceneTools.current?.request(props.loadDisciplines) }, [props.loadDisciplines])
  useEffect(() => { sceneTools.current?.update(true) }, [reset])
  useEffect(() => { if (restore) sceneTools.current?.restore() }, [restore])

  return <div className="ifc-scene">
    <div ref={target} className="ifc-canvas" aria-label="Sixty5 3D building view" />
    <div ref={anchor} className="ifc-anchor" style={{ visibility: 'hidden' }}>{card}</div>
    {loading && !error && <IfcLoader {...loaderProps(loading, props.dataSteps)} />}
    {error && <p className="ifc-scene-error" role="alert">{error}</p>}
    {showStats && stats && <p className="ifc-stats">{stats}</p>}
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
