import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, Discipline, Floor, Point } from '../ifcModel'
import { disciplines, labels, layerColors, sectionBias } from '../ifcModel'
import { IfcLoader, megabytes } from '../IfcLoader'
import type { LoadStep } from '../IfcLoader'
import type { LoadedChunk, Marker, Outline, Ray, Surface } from './sceneCore'
import {
  applyHighlights, chunkBytes, clearGroup, createCameraRig, elementGeometry, filledBox, installPointer, loadChunk, markerDots,
  outlineBoxes, rayLines, setMaterialOpacity, surfaceMaterial, surfaceObjects, toBox, updateDepthRange,
} from './sceneCore'

export type { Marker, Outline, Ray, Surface } from './sceneCore'
export type LayerStyle = { visible: boolean; opacity: number }
/** Elements drawn in one colour. Later entries win when an element appears twice. */
export type Highlight = { key: string; color: string; opacity?: number; elements: [Discipline, number][] }
/** One element split out of its chunk and drawn on its own, translated by `vector` (Move & recheck). */
export type MovedElement = { discipline: Discipline; id: number; vector: Point; color: string }

/** What a tab wants the shared scene to show. */
export type SceneView = {
  layers: Record<Discipline, LayerStyle>
  highlights: Highlight[]
  markers: Marker[]
  outlines: Outline[]
  rays: Ray[]
  /** Per-discipline translation, applied as a group transform: nothing is rebuilt. */
  offsets: Partial<Record<Discipline, Point>>
  /** The marker drawn emphasised; the others dim while one is active. */
  activeKey: string
  /** Fly to this box whenever `at` changes. */
  focus: { box: [Point, Point]; at: number } | null
  floor: number | null
  /** Hidden in its chunk and drawn again as its own mesh, moved. */
  moved?: MovedElement | null
  /** Extra surfaces drawn over the building, e.g. a host's skins and openings from the fire meshes. */
  surfaces?: Surface[]
}

type Props = SceneView & {
  bundleId: string
  chunks: Chunk[]
  floors: Floor[]
  /** Completed steps of the page-level load, shown above the geometry step. */
  dataSteps: LoadStep[]
  /** Fit the whole building whenever this changes. */
  reset: number
  onPick: (key: string) => void
  onBackground: () => void
}

type Loading = { since: number; parts: Partial<Record<Discipline, { done: number; total: number }>>; stage: 'geometry' | 'view' }

const background = 0x111d27
const loadOrder: Discipline[] = ['structure', 'architecture', 'ventilation', 'plumbing', 'electrical']
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

export function DemoScene(props: Props) {
  const { bundleId, chunks } = props
  const target = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const tools = useRef<{ update: () => void; focus: () => void; fitAll: () => void } | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState<Loading | null>({ since: 0, parts: {}, stage: 'geometry' })

  useEffect(() => {
    const host = target.current
    if (!host) return
    const abort = new AbortController()
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, reversedDepthBuffer: true })
    } catch {
      setError('WebGL 2 is unavailable, so the 3D view cannot be shown. The result lists still work.')
      setLoading(null)
      return
    }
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
    const groups = Object.fromEntries(disciplines.map(discipline => [discipline, new THREE.Group()])) as Record<Discipline, THREE.Group>
    for (const group of Object.values(groups)) scene.add(group)
    const overlay = new THREE.Group()
    scene.add(overlay)
    const surfaceGroup = new THREE.Group()
    scene.add(surfaceGroup)
    const surfaceChunks = new Map<string, LoadedChunk | 'loading' | 'failed'>()
    const surfaceBase = new THREE.MeshBasicMaterial()
    const materials = Object.fromEntries(disciplines.map(discipline =>
      [discipline, surfaceMaterial(new THREE.Color(layerColors[discipline]).getHex())])) as Record<Discipline, THREE.MeshLambertMaterial>
    let highlightMaterials: THREE.MeshLambertMaterial[] = []
    // The moved element: its range is drawn with a hidden material in its chunk, and its own mesh in `movedGroup`.
    const hiddenMaterial = surfaceMaterial(0xffffff)
    setMaterialOpacity(hiddenMaterial, 0)
    const movedMaterial = surfaceMaterial(0xffffff)
    const movedGroup = new THREE.Group()
    scene.add(movedGroup)
    let movedKey = ''
    const loaded: LoadedChunk[] = []
    const sceneBounds = new THREE.Box3()
    const viewBounds = new THREE.Box3()
    const projected = new THREE.Vector3()
    let pickable: { key: string; point: THREE.Vector3 }[] = []
    let disposed = false
    let frame = 0
    let geometryReady = false
    // The HUD column covers the canvas's left edge: the view's centre moves into the free part right of it, so a
    // focused pair lands in view instead of under the panels. Picking projects through the same camera.
    let inset = 0
    const rig = createCameraRig(camera, controls, () => disposed,
      () => Math.max(host.clientWidth - inset, 1) / Math.max(host.clientHeight, 1))

    const invalidate = () => {
      if (disposed || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        updateDepthRange(camera, viewBounds)
        renderer.render(scene, camera)
      })
    }

    const update = () => {
      const view = current.current
      for (const discipline of disciplines) {
        const style = view.layers[discipline]
        setMaterialOpacity(materials[discipline], style.visible ? style.opacity : 0)
        const offset = view.offsets[discipline] ?? [0, 0, 0]
        groups[discipline].position.set(...offset)
      }
      // Highlights: one material per entry; each chunk draws its highlighted ranges with them.
      for (const material of highlightMaterials) material.dispose()
      highlightMaterials = view.highlights.map(entry => {
        const material = surfaceMaterial(new THREE.Color(entry.color).getHex())
        setMaterialOpacity(material, entry.opacity ?? 1)
        return material
      })
      const highlighted = new Map<string, number>()
      view.highlights.forEach((entry, index) => {
        for (const [discipline, id] of entry.elements) highlighted.set(discipline + ':' + id, index + 1)
      })
      const moved = view.moved ?? null
      const nextMovedKey = moved ? moved.discipline + ':' + moved.id : ''
      if (moved) highlighted.set(nextMovedKey, highlightMaterials.length + 1)
      if (nextMovedKey !== movedKey) {
        clearGroup(movedGroup, false)
        movedKey = nextMovedKey
        const chunk = moved && loaded.find(item => item.descriptor.discipline === moved.discipline
          && item.descriptor.ranges.some(range => range.id === moved.id))
        if (moved && chunk) movedGroup.add(new THREE.Mesh(elementGeometry(chunk, moved.id), movedMaterial))
      }
      if (moved) {
        movedGroup.position.set(...moved.vector)
        movedMaterial.color.set(moved.color)
      }

      const section = view.floor === null ? undefined : view.floors[view.floor]?.bounds
      const zMin = section ? section[0] - sectionBias : -Infinity
      const zMax = section ? section[1] - sectionBias : Infinity
      const wasClipped = renderer.clippingPlanes.length > 0
      renderer.clippingPlanes = section ? [
        new THREE.Plane(new THREE.Vector3(0, 0, 1), -zMin),
        new THREE.Plane(new THREE.Vector3(0, 0, -1), zMax),
      ] : []
      if (wasClipped !== Boolean(section)) for (const material of Object.values(materials)) material.needsUpdate = true

      viewBounds.makeEmpty()
      for (const item of loaded) {
        const discipline = item.descriptor.discipline as Discipline
        const style = view.layers[discipline]
        const lit = applyHighlights(item, materials[discipline], [...highlightMaterials, hiddenMaterial],
          id => highlighted.get(discipline + ':' + id) ?? 0)
        const bounds = item.mesh.geometry.boundingBox!
        const inSection = bounds.max.z >= zMin && bounds.min.z <= zMax
        item.mesh.visible = inSection && (lit || (style.visible && style.opacity > 0))
        if (inSection) viewBounds.union(bounds)
      }
      viewBounds.min.z = Math.max(zMin, viewBounds.min.z)
      viewBounds.max.z = Math.min(zMax, viewBounds.max.z)

      clearGroup(surfaceGroup)
      for (const surface of view.surfaces ?? []) {
        const item = surfaceChunks.get(surface.url)
        if (!item) {
          surfaceChunks.set(surface.url, 'loading')
          loadChunk(surface.url, surface.chunk, surfaceBase, abort.signal).then(chunk => {
            if (disposed) { chunk.mesh.geometry.dispose(); return }
            surfaceChunks.set(surface.url, chunk)
            update()
          }).catch(() => { if (!disposed) surfaceChunks.set(surface.url, 'failed') })
        } else if (item !== 'loading' && item !== 'failed') surfaceGroup.add(...surfaceObjects(item, surface))
      }

      clearGroup(overlay)
      const inView = (z: number) => z >= zMin - 0.05 && z <= zMax + 0.05
      const outlines = view.outlines.filter(item => item.box[1][2] >= zMin && item.box[0][2] <= zMax)
      for (const level of new Set(outlines.map(item => item.opacity ?? 0.6))) {
        overlay.add(outlineBoxes(outlines.filter(item => (item.opacity ?? 0.6) === level), level))
      }
      for (const item of outlines) if (item.fill) overlay.add(filledBox(item))
      for (const level of new Set(view.rays.map(item => item.opacity ?? 1))) {
        overlay.add(rayLines(view.rays.filter(item => (item.opacity ?? 1) === level), level))
      }
      const markers = view.markers.filter(item => inView(item.position[2]))
      const active = markers.filter(item => item.key === view.activeKey)
      const rest = markers.filter(item => item.key !== view.activeKey)
      const pixelRatio = renderer.getPixelRatio()
      if (rest.length) overlay.add(markerDots(rest, pixelRatio, view.activeKey ? 0.45 : 1))
      if (active.length) {
        const dots = markerDots(active, pixelRatio, 1, 16)
        dots.renderOrder = 4
        overlay.add(dots)
      }
      pickable = markers.map(item => ({ key: item.key, point: new THREE.Vector3(...item.position) }))
      invalidate()
    }

    const focus = () => {
      const box = current.current.focus?.box
      if (box) rig.fitBox(toBox(box))
    }
    const fitAll = () => rig.fitBox(viewBounds.isEmpty() ? sceneBounds : viewBounds.clone())

    const resize = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = host
      if (!clientWidth || !clientHeight) return
      renderer.setSize(clientWidth, clientHeight)
      camera.aspect = clientWidth / clientHeight
      const hud = host.closest('.demo-stage')?.querySelector('.demo-hud-column')
      inset = hud ? Math.min(Math.max(hud.getBoundingClientRect().right - host.getBoundingClientRect().left, 0), clientWidth / 2) : 0
      camera.setViewOffset(clientWidth, clientHeight, -inset / 2, 0, clientWidth, clientHeight)
      camera.updateProjectionMatrix()
      invalidate()
    })
    resize.observe(host)
    controls.addEventListener('change', invalidate)
    controls.addEventListener('start', rig.stop)
    const removePointer = installPointer(renderer.domElement, controls, event => {
      const rect = renderer.domElement.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      const direction = camera.getWorldDirection(new THREE.Vector3())
      let closest: string | undefined
      let closestDistance = 14 ** 2
      for (const { key, point } of pickable) {
        if (projected.copy(point).sub(camera.position).dot(direction) <= 0) continue
        projected.copy(point).project(camera)
        const distance = ((projected.x + 1) / 2 * rect.width - x) ** 2 + ((1 - projected.y) / 2 * rect.height - y) ** 2
        if (distance < closestDistance) { closest = key; closestDistance = distance }
      }
      if (closest !== undefined) current.current.onPick(closest)
      else current.current.onBackground()
    })

    // All five disciplines load up front, fabric first, six requests at a time.
    const queue = [...chunks].sort((a, b) => loadOrder.indexOf(a.discipline) - loadOrder.indexOf(b.discipline))
    const parts: Loading['parts'] = {}
    for (const chunk of queue) (parts[chunk.discipline] ??= { done: 0, total: 0 }).total += chunkBytes(chunk)
    const since = performance.now()
    setLoading({ since, parts: { ...parts }, stage: 'geometry' })
    setError('')
    let workers = 0
    const load = async () => {
      workers++
      while (!disposed && queue.length) {
        const chunk = queue.shift()!
        try {
          const item = await loadChunk('/api/ifc/' + bundleId + '/mesh/' + chunk.file, chunk, materials[chunk.discipline], abort.signal)
          if (disposed) { item.mesh.geometry.dispose(); return }
          loaded.push(item)
          groups[chunk.discipline].add(item.mesh)
          sceneBounds.union(item.mesh.geometry.boundingBox!)
        } catch (error) {
          if (!disposed) setError((error as Error).message)
        }
        parts[chunk.discipline]!.done += chunkBytes(chunk)
        if (!disposed) setLoading({ since, parts: { ...parts }, stage: 'geometry' })
      }
      if (--workers || disposed) return
      setLoading({ since, parts: { ...parts }, stage: 'view' })
      await nextFrame()
      if (disposed) return
      geometryReady = true
      setLoading(null)
      update()
      if (current.current.focus) focus()
      else fitAll()
    }
    for (let i = 0; i < Math.min(6, queue.length); i++) void load()

    tools.current = { update: () => { if (geometryReady) update() }, focus: () => { if (geometryReady) focus() }, fitAll }
    return () => {
      disposed = true
      abort.abort()
      tools.current = null
      cancelAnimationFrame(frame)
      rig.stop()
      resize.disconnect()
      removePointer()
      controls.dispose()
      clearGroup(overlay)
      clearGroup(movedGroup, false)
      clearGroup(surfaceGroup)
      for (const item of surfaceChunks.values()) if (typeof item === 'object') item.mesh.geometry.dispose()
      surfaceBase.dispose()
      for (const item of loaded) item.mesh.geometry.dispose()
      for (const material of [...Object.values(materials), ...highlightMaterials, hiddenMaterial, movedMaterial]) material.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [bundleId, chunks])

  const { layers, highlights, markers, outlines, rays, offsets, activeKey, floor, focus, reset, moved, surfaces } = props
  useEffect(() => { tools.current?.update() }, [layers, highlights, markers, outlines, rays, offsets, activeKey, floor, moved, surfaces])
  useEffect(() => { tools.current?.focus() }, [focus?.at])
  useEffect(() => { if (reset) tools.current?.fitAll() }, [reset])

  return <div className="demo-scene">
    <div ref={target} className="demo-canvas" aria-label="Sixty5 3D building view" />
    {loading && !error && <IfcLoader {...loaderProps(loading, props.dataSteps)} />}
    {error && <p className="demo-scene-error" role="alert">{error}</p>}
  </div>
}

function loaderProps(loading: Loading, dataSteps: LoadStep[]) {
  const parts = loadOrder.flatMap(discipline => {
    const part = loading.parts[discipline]
    return part ? [{ label: labels[discipline], color: layerColors[discipline], ...part }] : []
  })
  const done = parts.reduce((sum, part) => sum + part.done, 0)
  const total = parts.reduce((sum, part) => sum + part.total, 0)
  return {
    title: 'Loading the Sixty5 building', since: loading.since,
    steps: [...dataSteps, {
      label: 'Geometry', state: loading.stage === 'view' ? 'done' : 'active',
      detail: total ? megabytes(done) + ' / ' + megabytes(total) : undefined, parts,
    }, { label: 'Preparing the 3D view', state: loading.stage === 'view' ? 'active' : 'waiting' }] as LoadStep[],
  }
}
