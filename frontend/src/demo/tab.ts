import type { ReactNode } from 'react'
import type { Discipline } from '../ifcModel'
import type { LayerStyle, SceneView } from './DemoScene'
import type { Explanation } from './Explain'
import type { RequestQueue } from './requestQueue'
import type { BuildingSummary, DemoManifest, FireManifest, Service } from './api'

export type DemoData = { manifest: DemoManifest; fire: FireManifest; building: BuildingSummary; queue: RequestQueue }

export type Rating = 20 | 30 | 60 | 120
export const ratings: Rating[] = [20, 30, 60, 120]
export const serviceDisciplines: Service[] = ['ventilation', 'plumbing', 'electrical']
export type SkinGroup = 'wall' | 'slab' | 'board/cladding'

export type DrawerKind = 'results' | 'explain'

/** What a building tab hands the shell: its scene, its HUD, and its drawer contents. */
export type TabOutput = {
  scene: Omit<SceneView, 'floor'>
  hud: ReactNode
  /** The answer, drawn over the 3D view right of the HUD column (kit.tsx: Answer). */
  answer?: ReactNode
  results: ReactNode
  resultsTitle: string
  explanation: Explanation | null
  onPick: (key: string) => void
  onBackground: () => void
  step: (delta: number) => void
  /** The tab flies the camera itself when it opens (its scene's focus); the shell then does not fit the building. */
  ownsEntryCamera?: boolean
}

export const emptyScene: Omit<SceneView, 'floor' | 'layers'> = {
  highlights: [], markers: [], outlines: [], rays: [], offsets: {}, activeKey: '', focus: null,
}

/** Fabric stays as faint context; services are hidden unless a result highlights them. */
export const contextLayers: Record<Discipline, LayerStyle> = {
  structure: { visible: true, opacity: 0.12 },
  architecture: { visible: true, opacity: 0.06 },
  ventilation: { visible: false, opacity: 1 },
  plumbing: { visible: false, opacity: 1 },
  electrical: { visible: false, opacity: 1 },
}
