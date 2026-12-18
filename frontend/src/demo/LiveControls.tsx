import { useEffect, useId, useState } from 'react'
import type { DemoData } from './tab'
import type { DemoState, Source } from './api'
import { demoApi } from './api'
import { describeError } from './client'

/** Where live mode stands: 'off' until the user asks for live answers, then the backend's warm-up state. */
export type LiveGate = {
  state: 'off' | DemoState['state']
  error: string
  /** Seconds since the user switched to live and the GPU was not ready yet. */
  waitedS: number
}

/** The recorded/live choice, shared by every tab so the GPU is prepared once. */
export type SourceChoice = {
  /** What a request should ask for now. */
  source: Source
  /** Live answers are wanted and the GPU is ready (or replay is wanted): requests may go out. */
  ready: boolean
  liveWanted: boolean
  replayOnly: boolean
  gate: LiveGate
  setSource: (source: Source) => void
}

const pollMs = 700
const off: LiveGate = { state: 'off', error: '', waitedS: 0 }

/** Calls POST /prepare when `wanted` turns on and polls GET /state until the demo's cells are resident and the GPU is
 *  warm. "cold" after a prepare means another run held the GPU; prepare again on the next poll (it is idempotent
 *  while warming or ready). */
function useLiveGate(wanted: boolean): LiveGate {
  const [gate, setGate] = useState<LiveGate>(off)
  useEffect(() => {
    if (!wanted) { setGate(off); return }
    const controller = new AbortController()
    const started = performance.now()
    let timer = 0
    const waited = () => (performance.now() - started) / 1000
    const step = async (call: 'prepare' | 'state') => {
      try {
        const next = await (call === 'prepare' ? demoApi.prepare(controller.signal) : demoApi.state(controller.signal))
        if (controller.signal.aborted) return
        setGate({ state: next.state, error: next.error ?? '', waitedS: waited() })
        if (next.state === 'warming' || next.state === 'cold')
          timer = window.setTimeout(() => void step(next.state === 'cold' ? 'prepare' : 'state'), pollMs)
      } catch (failure) {
        if (controller.signal.aborted) return
        setGate({ state: 'error', error: describeError(failure), waitedS: waited() })
      }
    }
    setGate({ state: 'warming', error: '', waitedS: 0 })
    void step('prepare')
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [wanted])
  return gate
}

/** Replay serves recorded answers (the verified pair files, and recorded live answers) and needs no GPU; it is the default. */
export function useSourceChoice(data: DemoData): SourceChoice {
  const [chosen, setSource] = useState<Source>('replay')
  // /state answers 'replay' when the backend serves recordings only, even if /building did not say so.
  const [stateSaysReplay, setStateSaysReplay] = useState(false)
  const replayOnly = data.building.forcedSource === 'replay' || stateSaysReplay
  const liveWanted = chosen === 'live' && !replayOnly
  const gate = useLiveGate(liveWanted)
  useEffect(() => {
    if (gate.state === 'replay') { setStateSaysReplay(true); setSource('replay') }
  }, [gate.state])
  return { source: liveWanted ? 'live' : 'replay', ready: !liveWanted || gate.state === 'ready', liveWanted, replayOnly, gate, setSource }
}

/** "Pierce runs: recorded pairs | live on the GPU", with the warm-up notice under it. */
export function SourceToggle({ choice, liveTitle, compact = false }: {
  choice: SourceChoice; liveTitle: string
  /** Two short buttons, "Recorded" and "Live", without the label; the full wording moves into their titles. */
  compact?: boolean
}) {
  const { liveWanted, replayOnly, ready, gate, setSource } = choice
  return <>
    <div className="demo-param" data-compact={compact || undefined}>
      {!compact && <span className="demo-param-label">Pierce runs</span>}
      <div className="demo-segmented" role="group" aria-label="Pierce runs">
        <button type="button" aria-pressed={!liveWanted} onClick={() => setSource('replay')}
          title={(compact ? 'Pierce runs: recorded pairs. ' : '') + 'Serves recorded answers, checked where a check exists. No GPU.'}>{compact ? 'Recorded' : 'Recorded pairs'}</button>
        <button type="button" aria-pressed={liveWanted} onClick={() => setSource('live')} disabled={replayOnly}
          title={replayOnly ? 'This backend answers from recordings only.' : (compact ? 'Pierce runs: live on the GPU. ' : '') + liveTitle + ' Loads the joins onto the GPU first.'}>{compact ? 'Live' : 'Live on the GPU'}</button>
      </div>
    </div>
    {liveWanted && !ready && <LiveNotice gate={gate} onReplay={() => setSource('replay')} />}
  </>
}

/** The left dock's last row: "Source  Recorded | Live GPU", the reason live is unavailable, and the warm-up notice. */
export function SourceSwitch({ choice, liveTitle }: { choice: SourceChoice; liveTitle: string }) {
  const { liveWanted, replayOnly, ready, gate, setSource } = choice
  const id = useId()
  return <div className="demo-source">
    <div className="demo-source-row">
      <span className="demo-source-label" id={id + 'label'}>Source</span>
      <div className="demo-segmented" role="group" aria-labelledby={id + 'label'}>
        <button type="button" aria-pressed={!liveWanted} onClick={() => setSource('replay')}
          title="Recorded answers, checked where a check exists. No GPU.">Recorded</button>
        <button type="button" aria-pressed={liveWanted} onClick={() => setSource('live')} disabled={replayOnly}
          aria-describedby={replayOnly ? id + 'reason' : undefined}
          title={replayOnly ? undefined : liveTitle + ' Loads the joins onto the GPU first.'}>Live GPU</button>
      </div>
    </div>
    {replayOnly && <p className="demo-source-reason" id={id + 'reason'}>Only recordings are available here.</p>}
    {liveWanted && !ready && <LiveNotice gate={gate} onReplay={() => setSource('replay')} />}
  </div>
}

/** Live mode before the GPU is ready: what the backend is doing, and the way back to recorded pairs. */
function LiveNotice({ gate, onReplay }: { gate: LiveGate; onReplay: () => void }) {
  const waited = gate.waitedS >= 1 ? ` · ${Math.round(gate.waitedS)} s` : ''
  if (gate.state === 'error') return <div className="demo-live-notice" role="alert" data-state="error">
    <p className="demo-error">Live mode is unavailable: {gate.error || 'the warm-up failed.'}</p>
    <button type="button" className="demo-ghost demo-small" onClick={onReplay}>Use the recorded pairs</button>
  </div>
  return <div className="demo-live-notice" role="status" data-state={gate.state}>
    <span className="demo-live-spinner" aria-hidden="true" />
    <p>{gate.state === 'cold' ? 'Waiting for the GPU: another run holds it' : 'Warming up: loading the joins onto the GPU and running untimed passes'}
      {waited}. The recorded pairs stay on screen until then.</p>
  </div>
}
