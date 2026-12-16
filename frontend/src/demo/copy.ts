// Every motivating sentence, "why this question" line and rating tooltip in the demo, in one place. Each rests on
// a source checked against its full text (Bouwbesluit articles re-read 2026-12-16; the project's kick-off); nothing
// here is general knowledge. Wording rules: "passes through", "lies inside", "no modelled opening", "recorded fire
// rating"; no verdicts, and no word on why an element or opening is there (planned, intended, missing): the models
// don't record it.
import type { EmbeddedRuleId, RuleId } from './api'
import type { Rating } from './tab'

/** Bouwbesluit 2012, art. 1.16(2), in English (checked against the official text 2026-12-16). */
const PENETRATION = 'After a cable, pipe or other penetration is installed or changed in or through a separation that ' +
  'must resist fire or smoke spread, that resistance must be checked'
const KICKOFF = 'The project’s BIM kick-off set the workflow: when a pipe clashes with a wall, the installer models an opening and the lead structural engineer approves it via BCF.'

export const buildingSentence =
  'Sixty5, a 105-apartment building in Eindhoven (built 2018–2020). Its contractor published the design models for ' +
  'projects, assignments and theses.'

/** The credit line for the models (checked against the dataset's README and the IFC headers). */
export const creditLine = 'Sixty5 (Bouwveld S1, Strijp-S, Eindhoven). Design models © original authors (Diederendirrix, ' +
  'Adviesbureau Tielemans, Homij), provided by Stam + De Koning via buildingSMART Community Sample Test Files (SDK - S1), ' +
  'CC BY 4.0. Copies from IFC-Bench.'

export type Citation = { label: string; href?: string }

export const sources = {
  kickoff: { label: 'BIM kick-off Blok S1, 23-05-2018 (in the 2022 buildingSMART release of the dataset)' },
  bb116: { label: 'Bouwbesluit 2012, art. 1.16(2)', href: 'https://wetten.overheid.nl/BWBR0030461/2017-07-01' },
  bb2012: { label: 'Bouwbesluit 2012', href: 'https://wetten.overheid.nl/BWBR0030461/2017-07-01' },
} satisfies Record<string, Citation>

/** Where Bouwbesluit 2012 (version 2017-07-01, dwellings) asks for each value; quotes checked 2026-12-16. */
const ratingMeaning: Record<Rating, string> = {
  120: 'no structural collapse from a fire in another fire compartment, when a habitable floor lies more than 13 m ' +
    'up (art. 2.10(2), table 2.10.1)',
  60: 'against fire spread between fire compartments; a compartment holds at most one dwelling (art. 2.84(1), 2.83(5))',
  30: 'between a fire compartment and the enclosed space of the extra-protected escape route (art. 2.84(2)); from a ' +
    'protected sub-compartment to another space in its fire compartment (art. 2.94(2))',
  20: 'judged on flame-tightness only: from a sub-compartment to another space in its fire compartment (art. 2.94(1)); ' +
    'between successive enclosed spaces of a protected escape route (art. 2.107(1))',
}

export function ratingTooltip(rating: Rating) {
  return `Value recorded in the model. In Bouwbesluit 2012, ${rating} min: ${ratingMeaning[rating]}. ` +
    'These requirements hold between spaces; the model doesn’t say which one an element serves.'
}

export const penetrationRule = PENETRATION

/** The project's opening workflow, as its BIM kick-off (23-05-2018) set it out. */
export const kickoffWorkflow = KICKOFF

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
    why: KICKOFF + ' ' + PENETRATION + '.',
    citations: [sources.kickoff, sources.bb116],
    footnote: 'Openings as the design models record them: cut out of the element’s shape in both models, and the ' +
      'structural model’s openings checked once more. Penetration sealing had its own contractor in this project, ' +
      'so a passage without a modelled opening doesn’t mean it went unsealed. Fire dampers (the 137 ventilation ' +
      'elements named “Fire Damper”) are left out; 26 of them pass through a 30-min wall.',
  },
  'openings-use': {
    title: 'Openings in rated structure: used and unused',
    why: 'Openings of the structural model, door and window openings included; the model doesn’t record what an ' +
      'opening is for.',
    citations: [sources.kickoff],
    footnote: 'An opening counts as used when a service’s surface crosses the opening’s surface. A service lying ' +
      'entirely inside an opening doesn’t cross it; in this model every such opening is also crossed by another service.',
  },
  'embedded-in-rated': {
    title: 'Services inside rated elements',
    why: 'A containment join on the same loaded models: which services lie entirely inside a rated element. The ' +
      'models don’t record why a service is there.',
    citations: [],
    footnote: 'A service lies inside an element when all three of its sample points lie inside the element’s closed ' +
      'surface. Elements whose surface is not closed and consistently wound cannot contain anything; they are skipped ' +
      'and counted next to the result.',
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
  return `Which ${serviceWords(services)}${services.includes('ventilation') ? ' (fire dampers left out)' : ''} pass through ` +
    `${where}${on} with a recorded fire rating of ${minRating} min or more, where no opening is modelled?`
}
