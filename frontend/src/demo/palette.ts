// Demo colours on the dark scene (#111d27), checked with the dataviz skill's validator:
// - recorded ratings: an ordinal single-hue ramp (blue), lightest = highest rating; passes --ordinal --mode dark.
// - findings (a service passing through, an unused opening) orange and used openings aqua: slots 1–3 of the
//   reference categorical palette (blue, orange, aqua), which pass all-pairs in dark mode.
// - the two directions of a join (Fire check, how a passage is found): A's edges blue, B's edges magenta, slots 1 and 5 of the reference
//   palette; they pass all-pairs in dark mode on #111d27 (CVD ΔE 15.8, normal 28.5). The discipline colours fail as a
//   categorical set (structure and architecture ΔE 8.5), so a direction is never shown in its discipline's colour.
// The discipline colours and signal colours of ifcModel.ts stay as they are. The values live in theme.ts (one palette
// for every page).
import type { Rating } from './tab'
import { findingColors, ratingColors as themeRatings, rayColors } from '../theme'

export const ratingColors: Record<Rating, string> = themeRatings
export const findingColor = findingColors.finding
export const findingSelected = findingColors.selected
export const usedColor = findingColors.opening

export function ratingColor(rating: number) {
  return rating >= 120 ? ratingColors[120] : rating >= 60 ? ratingColors[60] : rating >= 30 ? ratingColors[30] : ratingColors[20]
}

export const directionColors = rayColors
