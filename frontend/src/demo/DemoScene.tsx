import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, Discipline, Floor, Point } from '../ifcModel'
import { disciplines, labels, layerColors, sectionBias } from '../ifcModel'
import { IfcLoader, megabytes } from '../IfcLoader'
import { sceneBackground } from '../theme'
import { Icon } from '../icons'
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
  /** Where the camera goes, flown to whenever `at` changes: a selection's close-up (null again returns to the pose
   *  before), or with `view` a framing the visitor asked for (Focus on move). A selection made over a framing returns to
   *  it as the visitor left it when the same framing (same `at`) comes back; null then returns to the pose before the
   *  framing, even after an orbit: a framing is a mode, not a place the visitor chose. */
  focus: { box: [Point, Point]; at: number; view?: boolean } | null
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
  /** The tab just entered (changes on a switch): the overview, or the close-up of a selection the tab kept. */
  entry?: string
  /** The entered tab places the camera itself (entry then does nothing). */
  entryOwned?: boolean
  onPick: (key: string) => void
  onBackground: () => void
  /** What the view shows, in words, for screen readers. */
  label?: string
  /** Whether the view can be used: its tools (Fit, the key) wait for `ready` and go away on `failed`. */
  onState?: (state: SceneState) => void
}
export type SceneState = 'loading' | 'ready' | 'failed'
type Failure = { title: string; text: string; detail: string; retry: boolean }

type Loading = { since: number; parts: Partial<Record<Discipline, { done: number; total: number }>>; stage: 'geometry' | 'view' }

const loadOrder: Discipline[] = ['structure', 'architecture', 'ventilation', 'plumbing', 'electrical']
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

export function DemoScene(props: Props) {
  const { bundleId, chunks } = props
  const target = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const tools = useRef<{ update: () => void; focus: () => void; fitAll: () => void; enter: () => void } | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [loading, setLoading] = useState<Loading | null>({ since: 0, parts: {}, stage: 'geometry' })
  const [attempt, setAttempt] = useState(0)
  const report = (state: SceneState) => current.current.onState?.(state)

  useEffect(() => {
    const host = target.current
    if (!host) return
    const abort = new AbortController()
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, reversedDepthBuffer: true })
    } catch (error) {
      setFailure({ title: '3D view unavailable', text: 'This browser cannot draw WebGL 2. You can still browse results.',
        detail: (error as Error)?.message || 'WebGL 2 context could not be created.', retry: false })
      setLoading(null)
      report('failed')
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setClearColor(sceneBackground)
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
    // Nothing covers the canvas, but its top corners hold the scene tools and its foot the key: a fit keeps 24 px
    // clear at the sides and top and 76 px at the foot (24 on a short canvas), with an 8% margin on the width. The
    // view offset moves the centre into that area; picking projects through the same camera.
    const safe = () => {
      const width = Math.max(host.clientWidth, 1)
      const height = Math.max(host.clientHeight, 1)
      const bottom = height < 420 ? 24 : 76
      return { width, height, bottom, area: { width: Math.max(width - 48, 1) / width * 0.92, height: Math.max(height - 24 - bottom, 1) / height } }
    }
    const rig = createCameraRig(camera, controls, () => disposed, () => safe().area)

    // The view before a selection flew in: closing the selection flies back to it, unless the user has moved the
    // camera since (then the view stays where they put it). It is only ever a fitted view: the overview is placed
    // before a selection made during loading flies in, and a new floor scope drops the pose of the old one.
    let savedPose: { position: THREE.Vector3; target: THREE.Vector3; fit: THREE.Box3 | null } | null = null
    /** The floor changed while a focus held the view: when that focus goes, frame the new scope. */
    let scopeOnRelease = false
    let userMoved = false
    /** The framing (focus.view) in force, by its `at`, and the pose to return to when a selection made over it closes. */
    let heldView: number | null = null
    let viewReturn: { position: THREE.Vector3; target: THREE.Vector3; fit: THREE.Box3 | null } | null = null
    // The box the view was last fitted to automatically; when the canvas changes size (a dock opens or closes) the
    // view is fitted to it again, unless the person has moved the camera since.
    let lastFit: THREE.Box3 | null = null
    const fitTo = (box: THREE.Box3, instant = false, toward?: THREE.Vector3) => {
      lastFit = box.clone()
      rig.fitBox(box, instant, toward)
    }
    let shownFloor: number | null | undefined
    // What a fit frames: the whole loaded view, or on one floor the geometry inside that floor's height range (its
    // chunks' boxes would give the whole building's footprint). Computed once per floor from the vertices.
    const fitBounds = new THREE.Box3()
    const sectionCache = new Map<string, THREE.Box3>()
    const sectionBounds = (zMin: number, zMax: number) => {
      const key = zMin + ':' + zMax
      const cached = sectionCache.get(key)
      if (cached) return cached
      const box = new THREE.Box3()
      for (const item of loaded) {
        const bounds = item.mesh.geometry.boundingBox!
        if (bounds.max.z < zMin || bounds.min.z > zMax) continue
        const position = item.mesh.geometry.getAttribute('position').array as Float32Array
        for (let i = 0; i < position.length; i += 3) {
          const z = position[i + 2]
          if (z < zMin || z > zMax) continue
          const x = position[i], y = position[i + 1]
          if (x < box.min.x) box.min.x = x
          if (x > box.max.x) box.max.x = x
          if (y < box.min.y) box.min.y = y
          if (y > box.max.y) box.max.y = y
          if (z < box.min.z) box.min.z = z
          if (z > box.max.z) box.max.z = z
        }
      }
      sectionCache.set(key, box)
      return box
    }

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
      const exact = section && geometryReady ? sectionBounds(zMin, zMax) : null
      fitBounds.copy(exact && !exact.isEmpty() ? exact : viewBounds.isEmpty() ? sceneBounds : viewBounds)
      // A new floor scope frames that scope (All floors: the whole building), unless a selection holds the view.
      if (geometryReady && view.floor !== shownFloor) {
        shownFloor = view.floor
        savedPose = null
        viewReturn = null
        scopeOnRelease = Boolean(view.focus?.box)
        if (!view.focus?.box) fitTo(fitBounds)
      }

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

    const pose = () => ({ position: camera.position.clone(), target: controls.target.clone(), fit: userMoved ? null : lastFit })
    const restore = (pose: NonNullable<typeof savedPose>) => {
      const offset = pose.position.clone().sub(pose.target)
      // An automatic fit is framed again for the canvas as it is now (it may have changed size meanwhile); a pose
      // the user set is restored as it was.
      if (pose.fit) fitTo(pose.fit, false, offset.normalize())
      else { lastFit = null; rig.fly(pose.target, offset.clone().normalize(), offset.length()) }
    }
    const focus = () => {
      const wanted = current.current.focus
      if (wanted?.box) {
        if (wanted.view && wanted.at === heldView && viewReturn) {
          // Back from a selection to the framing it was made over, as the visitor left it (orbited, zoomed).
          const back = viewReturn
          viewReturn = null
          if (!userMoved) restore(back)
          userMoved = false
          return
        }
        // The pose to return to when the focus goes: the one before the first close-up or framing.
        if (!savedPose && !scopeOnRelease) savedPose = pose()
        if (wanted.view) { heldView = wanted.at; viewReturn = null }
        else if (heldView !== null && !viewReturn) viewReturn = pose()
        userMoved = false
        fitTo(toBox(wanted.box))
        return
      }
      const framed = heldView !== null
      heldView = null
      viewReturn = null
      if (scopeOnRelease) {
        // The scope changed under the focus: frame it even after an orbit (from the direction the camera has now), or
        // the view could be left on nothing.
        scopeOnRelease = false
        userMoved = false
        fitTo(fitBounds.isEmpty() ? sceneBounds : fitBounds)
      } else if (savedPose) {
        const back = savedPose
        savedPose = null
        // A selection's close-up stays where the visitor moved it; a released framing always goes back.
        if (!userMoved || framed) restore(back)
        else lastFit = null
        userMoved = false
      }
    }
    const fitAll = () => {
      savedPose = null
      scopeOnRelease = false
      heldView = null
      viewReturn = null
      userMoved = false
      fitTo(fitBounds.isEmpty() ? sceneBounds : fitBounds)
    }
    // A tab entered: its overview, or (it kept a selection) the overview placed at once, to return to, and the
    // selection's close-up.
    const enter = () => {
      if (!current.current.focus?.box) { fitAll(); return }
      savedPose = null
      scopeOnRelease = false
      heldView = null
      viewReturn = null
      userMoved = false
      fitTo(fitBounds.isEmpty() ? sceneBounds : fitBounds, true)
      focus()
    }

    let refit = 0
    const resize = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = host
      if (!clientWidth || !clientHeight) return
      renderer.setSize(clientWidth, clientHeight)
      camera.aspect = clientWidth / clientHeight
      camera.setViewOffset(clientWidth, clientHeight, 0, (safe().bottom - 24) / 2, clientWidth, clientHeight)
      camera.updateProjectionMatrix()
      invalidate()
      // Once the size has settled, an automatic fit is recomputed for the final width and height.
      window.clearTimeout(refit)
      refit = window.setTimeout(() => { if (geometryReady && lastFit && !userMoved && !disposed) fitTo(lastFit, true) }, 120)
    })
    resize.observe(host)
    controls.addEventListener('change', invalidate)
    controls.addEventListener('start', rig.stop)
    controls.addEventListener('start', () => { userMoved = true; lastFit = null })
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
    setFailure(null)
    report('loading')
    let workers = 0
    // One missing chunk would leave a building with holes in it: the view stops and says so, the lists stay.
    let failed = false
    const load = async () => {
      workers++
      while (!disposed && !failed && queue.length) {
        const chunk = queue.shift()!
        try {
          const item = await loadChunk('/api/ifc/' + bundleId + '/mesh/' + chunk.file, chunk, materials[chunk.discipline], abort.signal)
          if (disposed) { item.mesh.geometry.dispose(); return }
          loaded.push(item)
          groups[chunk.discipline].add(item.mesh)
          sceneBounds.union(item.mesh.geometry.boundingBox!)
        } catch (error) {
          if (disposed || failed) return
          failed = true
          setFailure({ title: 'Building view unavailable', text: 'You can still browse results.', retry: true,
            detail: `${labels[chunk.discipline]} geometry (${chunk.file}) did not load: ${(error as Error).message}` })
          setLoading(null)
          report('failed')
          return
        }
        parts[chunk.discipline]!.done += chunkBytes(chunk)
        if (!disposed) setLoading({ since, parts: { ...parts }, stage: 'geometry' })
      }
      if (--workers || disposed || failed) return
      setLoading({ since, parts: { ...parts }, stage: 'view' })
      await nextFrame()
      if (disposed) return
      geometryReady = true
      setLoading(null)
      report('ready')
      shownFloor = current.current.floor
      update()
      // The overview first (placed at once), so a selection made while loading has a valid pose to return to.
      fitAll()
      if (current.current.focus?.box) focus()
    }
    for (let i = 0; i < Math.min(6, queue.length); i++) void load()

    tools.current = { update: () => { if (geometryReady) update() }, focus: () => { if (geometryReady) focus() }, fitAll,
      enter: () => { if (geometryReady) enter() } }
    return () => {
      disposed = true
      abort.abort()
      tools.current = null
      cancelAnimationFrame(frame)
      window.clearTimeout(refit)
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
  }, [bundleId, chunks, attempt])

  const { layers, highlights, markers, outlines, rays, offsets, activeKey, floor, focus, reset, moved, surfaces, entry } = props
  useEffect(() => { tools.current?.update() }, [layers, highlights, markers, outlines, rays, offsets, activeKey, floor, moved, surfaces])
  // Before the focus effect: on a tab switch the entry decides the pose; the focus that comes with it is the same.
  const enteredOnce = useRef(false)
  useEffect(() => {
    if (!enteredOnce.current) { enteredOnce.current = true; return }
    if (entry && !props.entryOwned) tools.current?.enter()
  }, [entry])
  useEffect(() => { tools.current?.focus() }, [focus?.at])
  useEffect(() => { if (reset) tools.current?.fitAll() }, [reset])

  return <div className="demo-scene" data-failed={failure ? true : undefined}>
    <div ref={target} className="demo-canvas" role="img" aria-label={props.label ?? 'Sixty5 3D building view'}
      data-ready={(!loading && !failure) || undefined} hidden={failure !== null} />
    {loading && !failure && <IfcLoader {...loaderProps(loading, props.dataSteps)} />}
    {failure && <div className="demo-scene-failed" role="alert">
      <Icon name="cube" size={28} />
      <p className="demo-scene-failed-title">{failure.title}</p>
      <p>{failure.text}</p>
      {failure.retry && <button type="button" className="pe-btn" data-variant="primary" onClick={() => setAttempt(value => value + 1)}>
        <Icon name="replay" />Retry view</button>}
      <details><summary>Details</summary><p className="demo-scene-failed-detail">{failure.detail}</p></details>
    </div>}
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
