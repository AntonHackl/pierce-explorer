// Every motivating sentence, "why this question" line and rating tooltip in the demo, in one place. Each comes
// from the plan's "Motivation and sources" (checked 2026-12-10); nothing here is general knowledge. Keep the
// wording rules: "passes through", "lies inside", "no modelled opening", "unused opening", "recorded fire rating";
// no verdicts.
import type { EmbeddedRuleId, RuleId } from './api'
import type { Rating } from './tab'

export const buildingSentence =
  'Sixty5, a 105-apartment building in Eindhoven (built 2018–2020), whose project team published its design models.'

export type Citation = { label: string; href?: string }

export const sources = {
  kickoff: { label: 'BIM kick-off Blok S1, 23-05-2018 (ships with the dataset)' },
  bb116: { label: 'Bouwbesluit 2012, art. 1.16(2)', href: 'https://wetten.overheid.nl/BWBR0030461/2017-07-01' },
  bb2012: { label: 'Bouwbesluit 2012', href: 'https://wetten.overheid.nl/BWBR0030461/2017-07-01' },
} satisfies Record<string, Citation>

/** What Bouwbesluit 2012 says for each recorded rating (the plan's table, articles of BB2012). */
const ratingMeaning: Record<Rating, string> = {
  120: 'no collapse when a floor lies more than 13 m up (art. 2.10)',
  60: 'between fire compartments, one dwelling each (art. 2.84(1), 2.83(5))',
  30: 'dwelling to corridor, and protected sub-compartment (art. 2.84(2), 2.94(2))',
  20: 'flame-tightness only, along the escape route (art. 2.94(1), 2.107(1))',
}

export function ratingTooltip(rating: Rating) {
  return `Value recorded in the model. In Bouwbesluit 2012, ${rating} min: ${ratingMeaning[rating]}. ` +
    'The model doesn’t say which requirement a wall serves.'
}

/** The Ask tab's rule cards: R1 and R3 (demoApi.rule) and R2 (demoApi.embedded). */
export type CardId = RuleId | EmbeddedRuleId

export type RuleCopy = {
  title: string
  why: string
  citations: Citation[]
  footnote?: string
}

export const ruleCopy: Record<CardId, RuleCopy> = {
  'through-rated-no-opening': {
    title: 'Services through rated elements, no modelled opening',
    why: 'In this project, when a pipe clashed with a wall, the installer modelled an opening and the lead structural ' +
      'engineer approved it. After a cable or pipe is made in or through a separation with a fire-resistance ' +
      'requirement, that resistance must be checked.',
    citations: [sources.kickoff, sources.bb116],
    footnote: 'Openings as the design model records them. Penetration seals were detailed separately by a sealing subcontractor.',
  },
  'openings-use': {
    title: 'Openings in rated structure: used and unused',
    why: 'The other half of the project’s opening workflow: the installer requests the opening, the lead structural ' +
      'engineer approves it.',
    citations: [sources.kickoff],
    footnote: 'An opening counts as used when a service’s surface crosses the opening’s surface. A service lying ' +
      'entirely inside an opening doesn’t cross it; in this model every such opening is also crossed by another service.',
  },
  'embedded-in-rated': {
    title: 'Services inside rated elements',
    why: 'After a cable, pipe or other penetration is made in or through (“in of door”) a separation with a ' +
      'fire-resistance requirement, that resistance must be checked. The first card finds services that pass through; ' +
      'this one finds services that lie inside.',
    citations: [sources.bb116],
    footnote: 'A service lies inside an element when all three of its sample points lie inside the element’s closed ' +
      'surface. Elements that are open surfaces cannot contain anything; they are skipped and counted next to the result.',
  },
}

const groupWords: Record<string, string> = {
  wall: 'walls', slab: 'slabs', 'board/cladding': 'boards and cladding', column: 'columns', beam: 'beams', door: 'doors',
  window: 'windows',
}

const joinWords = (words: string[]) => words.length < 2 ? words.join('') : words.slice(0, -1).join(', ') + ' and ' + words.at(-1)

export function serviceWords(services: string[]) {
  return services.length === 3 ? 'services' : joinWords(services.map(service => service + ' services'))
}

export function ruleQuestion(rule: CardId, minRating: Rating, services: string[], groups: string[] | null, floor: string | null = null) {
  const on = floor ? ' on ' + floor : ''
  if (rule === 'openings-use') {
    return `Which openings${on} in structure with a recorded fire rating of ${minRating} min or more does no ${
      services.length === 3 ? 'service' : joinWords(services) + ' service'} cross?`
  }
  if (rule === 'embedded-in-rated') {
    const what = groups?.length ? joinWords(groups.map(group => groupWords[group] ?? group)) : 'elements'
    return `Which ${serviceWords(services)} lie inside ${what}${on} with a recorded fire rating of ${minRating} min or more?`
  }
  const where = groups?.length ? joinWords(groups.map(group => groupWords[group] ?? group)) : 'walls, slabs and other plates'
  return `Which ${serviceWords(services)} pass through ${where}${on} with a recorded fire rating of ${minRating} min or more, ` +
    'where no opening is modelled?'
}
