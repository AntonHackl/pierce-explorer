import type { ReactNode } from 'react'
import type { IconName } from '../icons'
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

/** The right-hand dock's views (DESIGN §3): results, methods (Explain), GPU memory and the model notes. The selected
 *  item's inspector is shown there too whenever nothing else is open. */
export type DrawerKind = 'results' | 'explain' | 'memory' | 'notes'
/** Explain's sections, in order; a link can open one directly. */
export type ExplainSection = 'timing' | 'check' | 'steps' | 'joins' | 'query'
export type OpenDrawer = (kind: DrawerKind, section?: ExplainSection) => void

/** One entry of the key at the bottom of the 3D view. */
export type LegendItem = { key: string; label: string; color: string; shape?: 'dot' | 'square' | 'outline' | 'line' }
/** A row at the foot of the left dock (e.g. "Query steps · 4 steps ›"). */
export type DockLink = { key: string; icon: IconName; label: string; value?: ReactNode; onOpen: () => void; disabled?: boolean }

/** Findings per floor for the floor rail: `counts[i]` on floor i, the whole building's `total` (a finding outside
 *  the storeys counts only there), what is counted, and how a finding's floor is decided. */
export type FloorCounts = { counts: number[]; total: number; what: string; by: string; unit?: string
  /** `what` for a count of one, e.g. "passage". */
  one?: string
  /** The counts are the previous answer's, kept while a new one loads (shown faded). */
  stale?: boolean }

/** What a building tab hands the shell: its scene, the left dock, the answer strip and the docks' contents. */
export type TabOutput = {
  scene: Omit<SceneView, 'floor'>
  /** The page intro: eyebrow, h1 and question (kit: PageIntro). Top of the left dock, or above the answer on a phone. */
  intro: ReactNode
  /** The left dock's controls under the intro. */
  hud: ReactNode
  /** Rows at the foot of the left dock, above GPU memory (which the shell adds). */
  links?: DockLink[]
  /** The recorded/live switch, last in the left dock. */
  source?: ReactNode
  /** The answer strip above the 3D view (kit.tsx: AnswerStrip). */
  answer?: ReactNode
  /** The key at the bottom of the 3D view: what each colour means right now. */
  legend?: LegendItem[]
  /** The selected item, in the right dock: "Passage 368 of 375" and its details; null when nothing is selected. */
  inspector?: {
    key: string; title: string; body: ReactNode; onClose: () => void
    /** Changes on every explicit activation (a row, Inspect example, a pick), also of the item already selected: the
     *  dock then shows the inspector again. */
    opened?: number
  } | null
  /** Model notes & sources: the page's caveats, definitions and citations. */
  notes?: ReactNode
  /** Stands in the floor rail's unit line when there is nothing to count, e.g. "Choose a service to see counts". */
  floorsNote?: string
  /** What the shown answer covers, e.g. "Floor 17": repeated under a phone sheet's heading, which hides the view. */
  scope?: string
  /** A lit plan step that changes what the view shows, named over the view with its way back. */
  sceneNote?: { text: string; onClear: () => void } | null
  results: ReactNode
  /** Above the results, outside their scroll: why they are a previous answer (updating, or the update failed). */
  resultsNote?: ReactNode
  resultsTitle: string
  /** The results' short name for the dock's view switch and the phone's panel bar, e.g. "Pairs" for "Crossing pairs". */
  resultsLabel?: string
  /** The phone's name for the left dock's panel, e.g. "Move"; default "Filters". */
  controlsLabel?: string
  /** The tab's own buttons over the 3D view, beside Fit view (e.g. Focus on move). */
  sceneTools?: ReactNode
  explanation: Explanation | null
  onPick: (key: string) => void
  onBackground: () => void
  step: (delta: number) => void
  /** The inspector's Previous/Next, when the tab's own step moves something else (Move & recheck steps the offset). */
  stepItem?: (delta: number) => void
  /** The floor rail's bars; null while unknown. */
  floorCounts?: FloorCounts | null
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
