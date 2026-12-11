import type { ReactNode } from 'react'
import type { Discipline } from '../ifcModel'
import type { LayerStyle, SceneView } from './DemoScene'
import type { Explanation } from './Explain'
import type { RequestQueue } from './requestQueue'
import type { Building, DemoManifest, FireManifest } from './types.local'

export type DemoData = { manifest: DemoManifest; fire: FireManifest; building: Building; queue: RequestQueue }

export type DrawerKind = 'results' | 'explain'

/** What a building tab hands the shell: its scene, its HUD, and its drawer contents. */
export type TabOutput = {
  scene: Omit<SceneView, 'floor'>
  hud: ReactNode
  results: ReactNode
  resultsTitle: string
  explanation: Explanation | null
  onPick: (key: string) => void
  onBackground: () => void
  step: (delta: number) => void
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
