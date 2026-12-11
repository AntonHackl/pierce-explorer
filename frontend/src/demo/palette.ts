// Demo colours on the dark scene (#111d27), checked with the dataviz skill's validator:
// - recorded ratings: an ordinal single-hue ramp (blue), lightest = highest rating; passes --ordinal --mode dark.
// - findings (a service passing through, an unused opening) orange and used openings aqua: slots 1–3 of the
//   reference categorical palette (blue, orange, aqua), which pass all-pairs in dark mode.
// The discipline colours and signal colours of ifcModel.ts stay as they are.
import type { Rating } from './types.local'

export const ratingColors: Record<Rating, string> = { 20: '#1b64be', 30: '#2f86e6', 60: '#6aabf1', 120: '#b6d5f8' }
export const findingColor = '#e76624'
export const findingSelected = '#ffb08a'
export const usedColor = '#00a888'

export function ratingColor(rating: number) {
  return rating >= 120 ? ratingColors[120] : rating >= 60 ? ratingColors[60] : rating >= 30 ? ratingColors[30] : ratingColors[20]
}
