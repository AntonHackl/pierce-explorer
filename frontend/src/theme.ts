// Pierce Explorer's data colours, one place for every page (DESIGN.md §2). The UI tokens live in theme.css; these are
// the colours that also reach three.js and SVG, so they are plain strings. Each set has a local meaning: a system's
// colour never doubles as a phase or a discipline in the same graphic.
//
// Dark marks sit on the dark workspace (#111D27 scene, #131E2A panels). `paper` holds the same channels for marks
// drawn on white (Figure view and print).

/** Disciplines: meshes, layer toggles, matrix headings and memory rows (unchanged from the IFC pilot's search). */
export { layerColors as disciplineColors } from './ifcModel'
import { signalColors } from './ifcModel'

/** Pierce and the three baselines, always in this order: bars, tiles, legends and table columns. */
export const systemColors = { pierce: '#58adff', face: '#ff854d', tdbase: '#31cfb1', touch: '#f2c04d' } as const
export type SystemKey = keyof typeof systemColors
export const systemOrder: SystemKey[] = ['pierce', 'face', 'tdbase', 'touch']

/** Recorded fire ratings in ascending buckets: one blue ramp, lightest = highest rating. */
export const ratingColors = { 20: '#347dcc', 30: '#4798ec', 60: '#78b8f8', 120: '#c0deff' } as const

/** Fire check: a finding (a service passing through or lying inside), the selected one, and modelled openings. */
export const findingColors = { finding: '#ff8848', selected: '#ffb78d', opening: '#38d6b8' } as const

/** Move & recheck: pairs against 0 m, and the rest of the building in one-element mode. */
export const changeColors = { gained: '#ff8848', lost: '#38d6b8', unchanged: '#69b5ff', context: '#8a9aaa' } as const

/** The IFC pilot's lenses. */
export const lensPalette = { confirmed: signalColors.crossing, candidate: signalColors.candidate, dropped: '#9dadbf', pending: signalColors.pending } as const

/** The two directions of a join: side A (the host) and side B (the service). */
export const rayColors = { a: '#338ced', b: '#e24d8b' } as const

/** GPU memory components. */
export const memoryColors = { surfaces: '#dbe5ea', edges: '#9fb1bb', bvh: '#71899b' } as const

/** The same channels on white. */
export const paper = {
  disciplines: { structure: '#695c62', architecture: '#884e38', ventilation: '#32723d', plumbing: '#185ca3', electrical: '#796000' },
  systems: { pierce: '#145fad', face: '#b34714', tdbase: '#007666', touch: '#876000' },
  ratings: { 20: '#103967', 30: '#19558b', 60: '#2875aa', 120: '#629bc3' },
  findings: { finding: '#c95016', selected: '#9c3610', opening: '#007666' },
  changes: { gained: '#c95016', lost: '#007666', unchanged: '#186baf', context: '#536477' },
} as const

/** The renderer's clear colour: the --scene token. */
export const sceneBackground = 0x111d27
