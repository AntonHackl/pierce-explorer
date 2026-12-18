// Scene building blocks for the demo, copied from IfcScene.tsx (which stays unchanged for /experiments/ifc):
// chunk loading (IfcScene.tsx:299-312), the depth range (445-459), fit and fly (523-570) and the pointer fix
// (734-795). New here: double-sided materials, highlights over many ranges per chunk, and box outlines.
import * as THREE from 'three'
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Chunk, Point } from '../ifcModel'

export type SceneChunk = Omit<Chunk, 'discipline'> & { discipline: string }
export type LoadedChunk = { descriptor: SceneChunk; mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]> }
export const chunkBytes = (chunk: SceneChunk) => (chunk.vertices + chunk.triangles) * 12

/** fetch with a few retries: with many chunks in flight the browser sometimes drops a connection
 *  (ERR_CONNECTION_REFUSED, ERR_NO_BUFFER_SPACE), which used to blank the whole scene. */
async function fetchRetrying(url: string, signal: AbortSignal, attempts = 4): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { signal })
    } catch (failure) {
      if (signal.aborted || attempt >= attempts) throw failure
      await new Promise(resolve => setTimeout(resolve, 250 * attempt))
    }
  }
}

export async function loadChunk(url: string, descriptor: SceneChunk, material: THREE.Material, signal: AbortSignal): Promise<LoadedChunk> {
  const response = await fetchRetrying(url, signal)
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

/** Open meshes would show holes with back-face culling, so every surface material is double-sided. */
export function surfaceMaterial(color: number) {
  return new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide })
}

export function setMaterialOpacity(material: THREE.Material, opacity: number) {
  const transparent = opacity < 1
  if (material.transparent !== transparent) material.needsUpdate = true
  material.transparent = transparent
  material.opacity = opacity
  material.depthWrite = !transparent
  material.visible = opacity > 0
}

/**
 * Draw selected element ranges of a chunk with other materials. `materialOf` maps a range's element id to a
 * material index (0 = the chunk's base material). Adjacent ranges with the same material merge into one group.
 */
export function applyHighlights(item: LoadedChunk, base: THREE.Material, extra: THREE.Material[], materialOf: (id: number) => number) {
  const geometry = item.mesh.geometry
  geometry.clearGroups()
  const runs: [number, number, number][] = []
  let any = false
  for (const range of item.descriptor.ranges) {
    const index = materialOf(range.id)
    if (index) any = true
    const last = runs.at(-1)
    if (last && last[2] === index && last[0] + last[1] === range.first * 3) last[1] += range.count * 3
    else runs.push([range.first * 3, range.count * 3, index])
  }
  if (!any) {
    item.mesh.material = base
    return false
  }
  for (const [start, count, index] of runs) geometry.addGroup(start, count, index)
  item.mesh.material = [base, ...extra]
  return true
}

/** Removes and disposes a group's children; `materials` false keeps their (shared) materials. */
/** One element's triangles from a loaded chunk, as a geometry of its own (its vertices copied, so disposing it
 *  never touches the chunk's buffers). */
export function elementGeometry(item: LoadedChunk, id: number) {
  const source = item.mesh.geometry
  const positions = source.getAttribute('position') as THREE.BufferAttribute
  const index = source.getIndex()!
  const remap = new Map<number, number>()
  const vertices: number[] = []
  const triangles: number[] = []
  for (const range of item.descriptor.ranges) {
    if (range.id !== id) continue
    for (let i = range.first * 3; i < (range.first + range.count) * 3; i++) {
      const vertex = index.getX(i)
      let next = remap.get(vertex)
      if (next === undefined) {
        next = remap.size
        remap.set(vertex, next)
        vertices.push(positions.getX(vertex), positions.getY(vertex), positions.getZ(vertex))
      }
      triangles.push(next)
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
  geometry.setIndex(triangles)
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  return geometry
}

export function clearGroup(group: THREE.Object3D, materials = true) {
  for (const child of [...group.children]) {
    if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Points) {
      child.geometry.dispose()
      const material = child.material as THREE.Material | THREE.Material[]
      if (materials) for (const item of Array.isArray(material) ? material : [material]) item.dispose()
    }
    child.removeFromParent()
  }
}

export const toBox = (bounds: [Point, Point]) => new THREE.Box3(new THREE.Vector3(...bounds[0]), new THREE.Vector3(...bounds[1]))

const boxEdges = [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]]

/** A box drawn as its edges; with `fill`, also as translucent faces of that opacity (e.g. two boxes' overlap). */
export type Outline = { key: string; box: [Point, Point]; color: string; opacity?: number; fill?: number }

/** The translucent faces of an outline with `fill`, drawn over the meshes like the edges. */
export function filledBox(item: Outline) {
  const [low, high] = item.box
  const size = [0, 1, 2].map(axis => Math.max(high[axis] - low[axis], 0.002))
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), new THREE.MeshBasicMaterial({
    color: item.color, transparent: true, opacity: item.fill ?? 0.3, side: THREE.DoubleSide, depthTest: false, depthWrite: false,
  }))
  mesh.position.set((low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2)
  mesh.renderOrder = 1
  return mesh
}

/** Box outlines in one draw call per opacity level; drawn over the meshes so they stay readable. */
export function outlineBoxes(items: Outline[], opacity: number) {
  const points: THREE.Vector3[] = []
  const colors: number[] = []
  const color = new THREE.Color()
  for (const item of items) {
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

export type Marker = { key: string; position: Point; color: string; split?: string; faded?: boolean }

/** One dot per marker, drawn through the building so the whole result set is visible. Split dots show two colours. */
export function markerDots(items: Marker[], pixelRatio: number, dim: number, size = 10) {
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
    uniforms: { size: { value: size * pixelRatio }, dim: { value: dim } },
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
  dots.renderOrder = 3
  return dots
}

/** A line segment; rays of one `opacity` (default 1) share a draw call. */
export type Ray = { from: Point; to: Point; color: string; opacity?: number }

export function rayLines(rays: Ray[], opacity = 1) {
  const points: THREE.Vector3[] = []
  const colors: number[] = []
  const color = new THREE.Color()
  for (const ray of rays) {
    points.push(new THREE.Vector3(...ray.from), new THREE.Vector3(...ray.to))
    color.set(ray.color)
    colors.push(color.r, color.g, color.b, color.r, color.g, color.b)
  }
  const geometry = new THREE.BufferGeometry().setFromPoints(points)
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
    vertexColors: true, transparent: true, opacity, depthTest: false, depthWrite: false,
  }))
  lines.renderOrder = 2
  return lines
}

/** Keep near and far tight around what is visible; the reversed depth buffer then has precision to spare. */
export function updateDepthRange(camera: THREE.PerspectiveCamera, viewBounds: THREE.Box3) {
  if (viewBounds.isEmpty()) return
  const viewDirection = camera.getWorldDirection(new THREE.Vector3())
  const centerDepth = viewBounds.getCenter(new THREE.Vector3()).sub(camera.position).dot(viewDirection)
  const halfSize = viewBounds.getSize(new THREE.Vector3()).multiplyScalar(0.5)
  const extent = Math.abs(viewDirection.x) * halfSize.x + Math.abs(viewDirection.y) * halfSize.y + Math.abs(viewDirection.z) * halfSize.z
  const near = Math.max(0.01, (centerDepth - extent) * 0.8)
  const far = Math.max(near + 1, centerDepth + extent + 1)
  if (camera.near !== near || camera.far !== far) {
    camera.near = near
    camera.far = far
    camera.updateProjectionMatrix()
  }
}

/** Fit a box into view; the first call places the camera at a fixed overview angle, later ones fly there.
 *  `freeAspect`: the aspect of the part of the canvas the HUD leaves free (the camera's view offset centres there). */
/** `fitArea`: the share of the canvas's width and height a fitted box may fill (the rest is kept clear for the scene's
 *  tools and key); the view's centre is moved into that area with the camera's view offset. */
export function createCameraRig(camera: THREE.PerspectiveCamera, controls: OrbitControls, isDisposed: () => boolean,
  fitArea: () => { width: number; height: number } = () => ({ width: 1, height: 1 })) {
  let placed = false
  let flight = 0
  const fly = (center: THREE.Vector3, direction: THREE.Vector3, distance: number) => {
    cancelAnimationFrame(flight)
    flight = 0
    const fromTarget = controls.target.clone()
    const fromOffset = camera.position.clone().sub(fromTarget)
    const fromDistance = Math.max(fromOffset.length(), 1e-6)
    const fromDirection = fromOffset.divideScalar(fromDistance)
    const along = new THREE.Vector3()
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const duration = reduced ? 0 : 320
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
      flight = t < 1 && !isDisposed() ? requestAnimationFrame(step) : 0
    }
    if (duration) flight = requestAnimationFrame(step)
    else step(started)
  }
  // The distance at which the box's eight corners, seen along `direction`, all project inside the free area: the
  // model's projected extent fills the area, not its bounding sphere (a long, flat building would look small).
  const fitDistance = (bounds: THREE.Box3, center: THREE.Vector3, direction: THREE.Vector3) => {
    const tanY = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)
    const tanX = tanY * camera.aspect
    const area = fitArea()
    const forward = direction.clone().negate()
    const right = new THREE.Vector3().crossVectors(forward, camera.up)
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0)
    right.normalize()
    const up = new THREE.Vector3().crossVectors(right, forward).normalize()
    const corner = new THREE.Vector3()
    let distance = 0
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z).sub(center)
      const toward = corner.dot(direction)
      distance = Math.max(distance, toward + Math.abs(corner.dot(right)) / (tanX * area.width),
        toward + Math.abs(corner.dot(up)) / (tanY * area.height), toward + 0.3)
    }
    return Math.max(distance * 1.02, 0.5)
  }
  /** `instant`: place the camera without a flight (a refit after the canvas changed size). */
  /** Frames the box from the current direction, or from `toward` (a unit vector from the target to the camera). */
  const fitBox = (bounds: THREE.Box3, instant = false, toward?: THREE.Vector3) => {
    if (bounds.isEmpty()) return
    const center = bounds.getCenter(new THREE.Vector3())
    if (instant && placed) {
      cancelAnimationFrame(flight)
      flight = 0
      const direction = camera.position.clone().sub(controls.target).normalize()
      controls.target.copy(center)
      camera.position.copy(center).addScaledVector(direction, fitDistance(bounds, center, direction))
      controls.update()
      return
    }
    if (!placed) {
      placed = true
      const direction = new THREE.Vector3(1, -1.3, 0.9).normalize()
      controls.target.copy(center)
      camera.position.copy(center).addScaledVector(direction, fitDistance(bounds, center, direction))
      controls.update()
      return
    }
    const direction = toward?.clone() ?? camera.position.clone().sub(controls.target).normalize()
    fly(center, direction, fitDistance(bounds, center, direction))
  }
  return { fitBox, fly, stop: () => { cancelAnimationFrame(flight); flight = 0 } }
}

/**
 * The most recently pressed mouse button drives the camera: right-drag pans, pressing left on top rotates, and
 * releasing left while right is still held pans again. Browsers report a second button only as a pointermove
 * with a new `buttons` mask, which OrbitControls ignores, so restart its drag with the button now on top.
 * Calls `onClick` for a left click that did not drag: the pointer never went more than 5 px from where it was pressed,
 * so a drag that comes back to its start (an orbit) picks nothing. It answers the click itself, not the pointerup before
 * it: a touch's click is hit-tested after pointerup, so whatever the pick opens under the finger (a sheet's Next) would
 * take it too.
 */
export function installPointer(canvas: HTMLCanvasElement, controls: OrbitControls, onClick: (event: MouseEvent) => void) {
  const buttonCodes: [number, number][] = [[1, 0], [2, 2], [4, 1]]
  const restartDrag = (controls as unknown as { _onMouseDown(event: Pick<MouseEvent,
    'button' | 'clientX' | 'clientY' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): void })._onMouseDown.bind(controls)
  let held: number[] = []
  let heldMask = 0
  const pointerDown = new THREE.Vector2()
  let dragged = false
  const away = (event: { clientX: number; clientY: number }) => pointerDown.distanceTo(new THREE.Vector2(event.clientX, event.clientY)) > 5
  const start = (event: PointerEvent) => {
    pointerDown.set(event.clientX, event.clientY)
    dragged = false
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
  const move = (event: PointerEvent) => { if (!dragged && event.buttons && away(event)) dragged = true }
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || dragged || away(event)) return
    onClick(event)
  }
  canvas.addEventListener('pointerdown', start)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('click', click)
  // On the canvas, so it runs before OrbitControls' own pointermove listener on the document.
  canvas.addEventListener('pointermove', chord)
  canvas.ownerDocument.addEventListener('pointerup', finish)
  return () => {
    canvas.removeEventListener('pointerdown', start)
    canvas.removeEventListener('pointermove', move)
    canvas.removeEventListener('click', click)
    canvas.removeEventListener('pointermove', chord)
    canvas.ownerDocument.removeEventListener('pointerup', finish)
  }
}

/** Some elements of a loaded chunk drawn over the building (the fire meshes: skins and openings), by element id.
 *  The chunk loads from `url` once and is cached by the scene. */
export type Surface = { key: string; url: string; chunk: SceneChunk; ids: number[]; color: string; opacity?: number; edges?: boolean }

/** The surface's elements as their own small mesh (vertices compacted), translucent, with optional feature edges. */
export function surfaceObjects(item: LoadedChunk, surface: Surface): THREE.Object3D[] {
  const wanted = new Set(surface.ids)
  const source = item.mesh.geometry
  const positions = source.getAttribute('position') as THREE.BufferAttribute
  const index = source.getIndex()!
  const remap = new Map<number, number>()
  const vertices: number[] = []
  const triangles: number[] = []
  for (const range of item.descriptor.ranges) {
    if (!wanted.has(range.id)) continue
    for (let i = range.first * 3; i < (range.first + range.count) * 3; i++) {
      const vertex = index.getX(i)
      let next = remap.get(vertex)
      if (next === undefined) {
        next = remap.size
        remap.set(vertex, next)
        vertices.push(positions.getX(vertex), positions.getY(vertex), positions.getZ(vertex))
      }
      triangles.push(next)
    }
  }
  if (!triangles.length) return []
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
  geometry.setIndex(triangles)
  geometry.computeVertexNormals()
  const color = new THREE.Color(surface.color).getHex()
  const material = surfaceMaterial(color)
  setMaterialOpacity(material, surface.opacity ?? 0.5)
  const mesh = new THREE.Mesh(geometry, material)
  mesh.renderOrder = 1
  if (!surface.edges) return [mesh]
  const lines = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 25),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }))
  lines.renderOrder = 1
  return [mesh, lines]
}
