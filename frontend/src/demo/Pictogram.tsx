// Small drawings of the three Fire check questions, so the audience sees the difference instead of reading it:
// a service passing through a rated wall, a service lying inside one, and an opening no service uses.
import type { CardId } from './copy'
import { findingColor, ratingColors } from './palette'

const wall = ratingColors[60]

export function Pictogram({ rule, size = 44 }: { rule: CardId; size?: number }) {
  const height = Math.round(size * 0.64)
  return <svg className="demo-pictogram" viewBox="0 0 44 28" width={size} height={height} aria-hidden="true">
    {rule === 'through-rated-no-opening' && <>
      <rect x="17" y="1" width="10" height="26" rx="1" fill={wall} />
      <rect x="2" y="11" width="40" height="6" rx="3" fill={findingColor} />
    </>}
    {rule === 'embedded-in-rated' && <>
      <rect x="11" y="1" width="22" height="26" rx="1" fill={wall} opacity=".45" />
      <rect x="19" y="4" width="6" height="20" rx="3" fill={findingColor} />
      <rect x="11" y="1" width="22" height="26" rx="1" fill="none" stroke={wall} strokeWidth="1.5" />
    </>}
    {rule === 'openings-use' && <>
      <rect x="17" y="1" width="10" height="26" rx="1" fill={wall} />
      <rect x="17" y="9" width="10" height="10" fill="#111d27" stroke={findingColor} strokeWidth="1.5" strokeDasharray="2 1.5" />
    </>}
  </svg>
}
