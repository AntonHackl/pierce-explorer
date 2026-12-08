import { useEffect, useState } from 'react'
import type { Crossing } from './ifcModel'
import type { BaselineCell, TouchWork } from './IfcCompare'

/** How long TOUCH's measured query time takes on screen; Pierce runs on the same slowed clock. */
export const raceSeconds = 8

/**
 * One race of TOUCH against Pierce on a matrix cell, shown side by side. The end times and TOUCH's switch from
 * finding to checking candidates are the recorded medians. Within a phase the pacing is illustrative: TOUCH's
 * small boxes light up in its own box order, each candidate appears when the box holding its partner lights up,
 * and candidates are checked in that same order.
 */
export type RaceSpec = {
  key: string
  started: number
  /** Screen milliseconds per measured millisecond. */
  speed: number
  findMs: number; checkMs: number; pierceMs: number
  /** TOUCH's small boxes in its own order, [min x, y, z, max x, y, z] each. */
  leaves: Float32Array
  /** TOUCH's candidates in sweep order: centre (3 floats each), the box that reveals each one, whether it crosses. */
  candidates: Float32Array; candidateLeaf: Int32Array; crosses: Uint8Array
  /** Centres of Pierce's crossings (3 floats each). */
  crossings: Float32Array
}

/** What the close-up shows of one element: TOUCH's boxes on the left, Pierce's rays on the right. */
export type CloseUpCounts = { boxes: number; rays?: number }

export function makeRace(cell: BaselineCell, work: TouchWork, candidates: Crossing[], crossings: Crossing[]): RaceSpec {
  const treeIsA = work.treeSide === work.a
  const ordered = candidates.map(crossing => ({ crossing, leaf: work.tree.leafOf[crossing.pair[treeIsA ? 0 : 1]] }))
    .sort((x, y) => x.leaf - y.leaf)
  const total = cell.touch.filterMs + cell.touch.refineMs
  return {
    key: cell.a + '-' + cell.b + ':' + performance.now(),
    started: performance.now(),
    speed: raceSeconds * 1000 / total,
    findMs: cell.touch.filterMs, checkMs: cell.touch.refineMs, pierceMs: cell.pierce.medianMs,
    leaves: Float32Array.from(work.tree.leaves.flat()),
    candidates: Float32Array.from(ordered.flatMap(({ crossing }) => crossing.center)),
    candidateLeaf: Int32Array.from(ordered, ({ leaf }) => leaf),
    crosses: Uint8Array.from(ordered, ({ crossing }) => crossing.confirmed ? 1 : 0),
    crossings: Float32Array.from(crossings.flatMap(crossing => crossing.center)),
  }
}

/** Where both systems are at `now`, in measured milliseconds and phase fractions. */
export function raceClock(spec: RaceSpec, now: number) {
  const elapsed = Math.max(0, (now - spec.started) / spec.speed)
  const total = spec.findMs + spec.checkMs
  return {
    touchMs: Math.min(elapsed, total),
    pierceMs: Math.min(elapsed, spec.pierceMs),
    found: Math.min(1, elapsed / spec.findMs),
    checked: Math.min(1, Math.max(0, (elapsed - spec.findMs) / spec.checkMs)),
    pierceDone: elapsed >= spec.pierceMs,
    done: elapsed >= total,
  }
}

const clockText = (value: number) => (value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString('en-US')) + ' ms'

/** Clocks and bars over the split view; the only words are the two names. */
export function RaceHud({ spec, closeUp, onClose }: { spec: RaceSpec; closeUp: CloseUpCounts | null; onClose: () => void }) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    let frame = 0
    const tick = () => {
      const at = performance.now()
      setNow(at)
      if (!raceClock(spec, at).done) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [spec])
  const clock = raceClock(spec, now)
  const total = spec.findMs + spec.checkMs
  const share = (value: number) => 100 * value / total + '%'
  return <div className="ifc-race">
    <section data-side="touch">
      <header><span>TOUCH</span><small>CPU</small>{clock.done && <b aria-label="done">✓</b>}</header>
      <strong>{clockText(clock.touchMs)}</strong>
      <div className="ifc-race-bar" aria-hidden="true">
        <i data-phase="find" style={{ width: share(Math.min(clock.touchMs, spec.findMs)) }} />
        <i data-phase="check" style={{ width: share(Math.max(0, clock.touchMs - spec.findMs)) }} />
      </div>
      {closeUp && <p className="ifc-race-count"><strong>{closeUp.boxes.toLocaleString('en-US')}</strong> boxes</p>}
    </section>
    <section data-side="pierce">
      <header><span>Pierce</span><small>GPU</small>{clock.pierceDone && <b aria-label="done">✓</b>}</header>
      <strong>{clockText(clock.pierceMs)}</strong>
      <div className="ifc-race-bar" aria-hidden="true"><i data-phase="pierce" style={{ width: share(clock.pierceMs) }} /></div>
      {closeUp?.rays !== undefined && <p className="ifc-race-count"><strong>{closeUp.rays.toLocaleString('en-US')}</strong> rays</p>}
    </section>
    <p className="ifc-race-speed">{Math.round(spec.speed).toLocaleString('en-US')}× slower than real time</p>
    <button className="ifc-race-close" onClick={onClose} aria-label="End the race" title="End the race (Esc)">×</button>
  </div>
}
