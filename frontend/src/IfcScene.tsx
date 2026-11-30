import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, Discipline, Element, Floor, Selection } from './IfcPilot'
import { countDirections, directionColors, findDirectionalContacts } from './ifcCrossing'
import type { Contact, Direction, DirectionCounts } from './ifcCrossing'

type ChunkMesh = THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>
type LoadedChunk = { descriptor: Chunk; mesh: ChunkMesh }
type ElementSource = { mesh: LoadedChunk['mesh']; range: Chunk['ranges'][number] }
export type Presentation = 'plain' | 'combined' | Direction | 'candidates' | 'refined'
type Props = {
  bundleId: string
  chunks: Chunk[]
  floorMin: number
  floorMax: number
  floors?: Floor[]
  floor: number | null
  opacity: Record<Discipline, number>
  onContactFloors: (floors: number[], active: number | null) => void
  selection: Selection
  presentation: Presentation
  directionPairs: [Element, Element][]
  onDirectionCounts: (counts: Record<string, DirectionCounts>) => void
  visible: Record<Discipline, boolean>
  reset: number
  onPick: (discipline: Discipline, id: number) => void
}

const palette = { structure: 0x889ab1, ventilation: 0x38b9ad, electrical: 0x8f93f5 }
const selectedPalette = { structure: 0xffac4b, ventilation: 0xfff07e, electrical: 0xdac5ff }

function crossingMarkers(points: THREE.Vector3[]) {
  const geometry = new THREE.BufferGeometry().setFromPoints(points)
  const markers = new THREE.Points(geometry, new THREE.PointsMaterial({
    color: 0x49f6bc, size: 7, sizeAttenuation: false, depthTest: false, depthWrite: false,
    transparent: true,
  }))
  markers.renderOrder = 3
  return markers
}

function directionMarkers(contacts: Contact[], direction: Direction | undefined, pixelRatio: number) {
  const geometry = new THREE.BufferGeometry().setFromPoints(contacts.map(({ point }) => point))
  geometry.setAttribute('direction', new THREE.Float32BufferAttribute(contacts.map(contact =>
    direction === 'forward' ? 1 : direction === 'reverse' ? 2 :
      Number(Boolean(contact.forward)) + 2 * Number(Boolean(contact.reverse))), 1))
  const markers = new THREE.Points(geometry, new THREE.ShaderMaterial({
    uniforms: {
      size: { value: 6 * pixelRatio },
      forward: { value: new THREE.Color(directionColors.forward) },
      reverse: { value: new THREE.Color(directionColors.reverse) },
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
      varying float pass;
      void main() {
        float radius = length(gl_PointCoord - 0.5);
        if (radius > 0.5) discard;
        bool blue = pass < 1.5 || (pass > 2.5 && gl_PointCoord.x < 0.5);
        float alpha = 1.0 - smoothstep(0.43, 0.5, radius);
        gl_FragColor = vec4(blue ? forward : reverse, alpha);
        #include <colorspace_fragment>
      }`,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  }))
  markers.renderOrder = 4
  return markers
}

function directionEdgeLines(contacts: Contact[], direction: Direction) {
  const edges = new Set(contacts.flatMap(contact => [...(contact[direction] ?? [])]))
  const geometry = new THREE.BufferGeometry().setFromPoints([...edges].flat())
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
    color: directionColors[direction], depthTest: false, depthWrite: false, transparent: true,
  }))
  lines.renderOrder = 3
  return lines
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

// Storey bounds coincide exactly with slab faces (up to float32 rounding of the mesh). Shifting every
// section down by a few millimetres makes clipping, contact filtering and floor assignment agree: a slab top
// face at the storey elevation belongs to that storey, faces on the next storey's elevation do not.
const sectionBias = 0.005

function inSection(z: number, bounds: [number, number]) {
  return z >= bounds[0] - sectionBias && z < bounds[1] - sectionBias
}

function box(element: Element) {
  return new THREE.Box3(new THREE.Vector3(...element.bounds[0]), new THREE.Vector3(...element.bounds[1]))
}

function elementAt(ranges: Chunk['ranges'], face: number) {
  let low = 0
  let high = ranges.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const range = ranges[middle]
    if (face < range.first) high = middle
    else if (face >= range.first + range.count) low = middle + 1
    else return range.id
  }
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
  const { bundleId, chunks, visible, selection, reset, floor, opacity } = props
  const target = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const previousSelection = useRef(selection)
  const previousFloor = useRef(floor)
  const sceneTools = useRef<{ update: (fit: boolean, findFloor?: boolean) => void; measureDirections: () => void }>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('Loading geometry…')
  const [crossingHint, setCrossingHint] = useState('')

  useEffect(() => {
    const host = target.current
    if (!host) return
    const abort = new AbortController()
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, reversedDepthBuffer: true })
    } catch {
      setError('WebGL 2 is unavailable. The pair list is still available.')
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setClearColor(0x111d27)
    host.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100)
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, renderer.domElement)
    scene.add(new THREE.AmbientLight(0xffffff, 1.2))
    const light = new THREE.DirectionalLight(0xffffff, 2)
    light.position.set(0.5, -1, 2)
    scene.add(light)
    const overlay = new THREE.Group()
    scene.add(overlay)
    const loaded: LoadedChunk[] = []
    const materials = {
      structure: new THREE.MeshLambertMaterial({ color: palette.structure }),
      ventilation: new THREE.MeshLambertMaterial({ color: palette.ventilation }),
      electrical: new THREE.MeshLambertMaterial({ color: palette.electrical }),
    }
    const highlights = {
      structure: new THREE.MeshBasicMaterial(),
      ventilation: new THREE.MeshBasicMaterial(),
      electrical: new THREE.MeshBasicMaterial(),
    }
    const highlightedChunks = new Map<ChunkMesh, THREE.Material>()
    const sceneBounds = new THREE.Box3()
    const viewBounds = new THREE.Box3()
    const depthCenter = new THREE.Vector3()
    const depthHalfSize = new THREE.Vector3()
    const viewDirection = new THREE.Vector3()
    const elementChunks = new Map<string, ElementSource>()
    const contactCache = new Map<string, Contact[]>()
    const reportedCounts = new Set<string>()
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
    const measureDirections = () => {
      window.clearTimeout(directionTimer)
      if (!loadMs) return
      const queue = current.current.directionPairs.filter(([a, b]) => !reportedCounts.has(a.id + ':' + b.id))
      const measure = () => {
        const counts: Record<string, DirectionCounts> = {}
        const started = performance.now()
        while (queue.length && performance.now() - started < 5) {
          const [a, b] = queue.shift()!
          const key = a.id + ':' + b.id
          let contacts = contactCache.get('ventilation:' + key)
          if (!contacts) {
            const left = elementChunks.get('structure:' + a.id)
            const right = elementChunks.get('ventilation:' + b.id)
            if (!left || !right) continue
            const first = elementGeometry(left)
            const second = elementGeometry(right)
            contacts = findDirectionalContacts(first, second, box(a).intersect(box(b)))
            first.dispose()
            second.dispose()
            contactCache.set('ventilation:' + key, contacts)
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
    const invalidate = () => {
      if (disposed || frame) return
      frame = requestAnimationFrame(timestamp => {
        frame = 0
        updateDepthRange()
        renderer.render(scene, camera)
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
        const ordered = [...orbitIntervals].sort((a, b) => a - b)
        const orbitInterval = ordered.length >= 4 ? ordered[Math.floor(ordered.length / 2)] : 0
        const info = renderer.info.render
        setStatus(info.triangles.toLocaleString() + ' triangles · ' + info.calls + ' draw calls' +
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
      controls.target.copy(center)
      camera.position.copy(center).add(new THREE.Vector3(1, -1.3, 0.9).normalize().multiplyScalar(radius / Math.sin(halfFov) * 1.15))
      controls.update()
    }
    const update = (fit: boolean, findFloor = false) => {
      const next = current.current
      if (findFloor && next.selection.started !== undefined) inspectStart = next.selection.started
      const pairSelected = next.selection.elements.length === 2
      const boxesOnly = next.presentation === 'candidates' && pairSelected
      const refinement = next.presentation === 'refined'
      const crossingSelected = pairSelected && !next.selection.rejected && !boxesOnly
      const showDirections = next.presentation === 'combined' || next.presentation === 'forward' || next.presentation === 'reverse'
      const direction = next.presentation === 'forward' || next.presentation === 'reverse' ? next.presentation : undefined
      const contextOpacity = boxesOnly ? 0.08 : crossingSelected || (refinement && pairSelected) ? 0.22 : 1
      for (const discipline of Object.keys(materials) as Discipline[]) {
        setMaterialOpacity(materials[discipline], next.opacity[discipline] * contextOpacity)
      }
      clearOverlay(overlay)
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
        if (next.visible[discipline] && (boxesOnly || next.selection.rejected)) {
          const helper = new THREE.Box3Helper(box(element), boxesOnly || refinement ? 0xffb24c : selectedPalette[discipline])
          if (refinement && next.selection.rejected && !Array.isArray(helper.material)) {
            helper.material.transparent = true
            helper.material.opacity = 0.45
          }
          overlay.add(helper)
        }
        const source = elementChunks.get(discipline + ':' + element.id)
        if (source && !boxesOnly) {
          selectedSources.push(source)
          const highlight = highlights[discipline]
          highlight.color.setHex(showDirections || refinement ? palette[discipline] : selectedPalette[discipline])
          setMaterialOpacity(highlight, next.opacity[discipline])
          highlightRange(source, materials[discipline], highlight)
          highlightedChunks.set(source.mesh, materials[discipline])
        }
      }
      let contacts: Contact[] = []
      let activeFloor = next.floor
      const showMarkers = next.selection.elements.every(([discipline]) => next.visible[discipline])
      if (crossingSelected && selectedSources.length === 2 && overlapBounds) {
        const [[, first], [discipline, second]] = next.selection.elements
        const key = discipline + ':' + first.id + ':' + second.id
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
        if (findFloor && next.floors) {
          const affected = next.floors.flatMap((storey, index) =>
            contacts.some(({ point }) => inSection(point.z, storey.bounds)) ? [index] : [])
          if (affected.length) {
            activeFloor = activeFloor !== null && affected.includes(activeFloor) ? activeFloor : affected[0]
            next.onContactFloors(affected, activeFloor)
          } else {
            activeFloor = null
            next.onContactFloors([], null)
          }
        }
      }
      if (boxesOnly && findFloor && next.floors && overlapBounds && !overlapBounds.isEmpty()) {
        const z = overlapBounds.getCenter(new THREE.Vector3()).z
        const sectionIndex = next.floors.findIndex(storey => inSection(z, storey.bounds))
        activeFloor = sectionIndex < 0 ? null : sectionIndex
        next.onContactFloors([], activeFloor)
      }
      const section = next.floors
        ? activeFloor === null ? undefined : next.floors[activeFloor]?.bounds
        : [next.floorMin, next.floorMax]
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
        overlay.add(showDirections ? directionMarkers(markers, direction, renderer.getPixelRatio()) : crossingMarkers(visiblePoints))
        if (direction) overlay.add(directionEdgeLines(markers, direction))
      }
      setCrossingHint(crossingSelected && showMarkers && selectedSources.length === 2
        ? markers.length ? direction ? 'Lines show the source mesh edges that contributed to these contacts.'
          : showDirections ? '' : 'Green markers show where the surfaces meet.'
          : direction ? 'This direction has no contact in the current view.' : 'No crossing points could be located in this view.'
        : '')
      if (fit) {
        const contacts = new THREE.Box3().setFromPoints(visiblePoints)
        const middle = contacts.getCenter(new THREE.Vector3())
        const anchor = visiblePoints.reduce<THREE.Vector3 | undefined>((nearest, point) =>
          !nearest || point.distanceToSquared(middle) < nearest.distanceToSquared(middle) ? point : nearest, undefined)
        const focused = anchor ? contacts.expandByScalar(0.18) : crossingSelected && !refinement ? selectionBounds : overlapBounds && !overlapBounds.isEmpty()
          ? overlapBounds.expandByScalar(0.5) : selectionBounds
        focused.min.z = Math.max(zMin, focused.min.z)
        focused.max.z = Math.min(zMax, focused.max.z)
        if (next.selection.fit && !focused.isEmpty()) fitBox(focused, anchor)
        else fitBox(viewBounds.isEmpty() ? sceneBounds : viewBounds)
      }
      invalidate()
    }
    sceneTools.current = { update, measureDirections }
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
    controls.addEventListener('start', () => { orbiting = true; lastOrbitFrame = 0; orbitIntervals.length = 0 })
    controls.addEventListener('end', () => { orbiting = false })
    const ray = new THREE.Raycaster()
    const pointerDown = new THREE.Vector2()
    const start = (event: PointerEvent) => { pointerDown.set(event.clientX, event.clientY) }
    const pick = (event: PointerEvent) => {
      if (event.button !== 0 || pointerDown.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5) return
      const rect = renderer.domElement.getBoundingClientRect()
      ray.setFromCamera(new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
        1 - (event.clientY - rect.top) / rect.height * 2), camera)
      const candidates = loaded.filter(item => item.mesh.visible)
      const hits = ray.intersectObjects(candidates.map(item => item.mesh), false)
      const hit = hits.find(intersection => intersection.point.z >= zMin && intersection.point.z <= zMax)
      const batch = candidates.find(item => item.mesh === hit?.object)
      if (!batch || hit?.faceIndex == null || current.current.presentation === 'candidates') return
      const id = elementAt(batch.descriptor.ranges, hit.faceIndex)
      if (id !== undefined) current.current.onPick(batch.descriptor.discipline, id)
    }
    renderer.domElement.addEventListener('pointerdown', start)
    renderer.domElement.addEventListener('pointerup', pick)
    const disposeChunk = (item: LoadedChunk) => {
      item.mesh.geometry.dispose()
    }
    let cursor = 0
    let completed = 0
    setError('')
    setStatus('Loading geometry…')
    async function load() {
      while (!disposed && cursor < chunks.length) {
        const chunk = chunks[cursor++]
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
        if (!disposed) setStatus('Loading geometry · ' + ++completed + ' / ' + chunks.length + ' chunks')
      }
    }
    Promise.all(Array.from({ length: Math.min(6, chunks.length) }, load)).then(() => {
      if (!disposed) {
        loadMs = performance.now() - started
        update(true, true)
        measureDirections()
      }
    })
    return () => {
      disposed = true
      abort.abort()
      window.clearTimeout(directionTimer)
      sceneTools.current = null
      cancelAnimationFrame(frame)
      resize.disconnect()
      controls.dispose()
      renderer.domElement.removeEventListener('pointerdown', start)
      renderer.domElement.removeEventListener('pointerup', pick)
      clearOverlay(overlay)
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
  }, [visible, selection, floor, opacity, props.presentation])
  useEffect(() => { sceneTools.current?.measureDirections() }, [props.directionPairs])
  useEffect(() => { sceneTools.current?.update(true) }, [reset])

  return <>
    <div ref={target} className="ifc-canvas" aria-label="Sixty5 3D floor view" />
    <p className="ifc-render-status">{error || status}</p>
    {crossingHint && <p aria-live="polite">{crossingHint}</p>}
  </>
}
