import { useEffect, useState } from 'react'
import type { DemoState } from './api'
import { demoApi } from './api'
import { describeError } from './client'

/** Where live mode stands: 'off' until the user asks for live answers, then the backend's warm-up state. */
export type LiveGate = {
  state: 'off' | DemoState['state']
  error: string
  /** Seconds since the user switched to live and the GPU was not ready yet. */
  waitedS: number
}

const pollMs = 700
const off: LiveGate = { state: 'off', error: '', waitedS: 0 }

/** Calls POST /prepare when `wanted` turns on and polls GET /state until the demo's cells are resident and the GPU is
 *  warm. "cold" after a prepare means another run held the GPU; prepare again on the next poll (it is idempotent
 *  while warming or ready). */
export function useLiveGate(wanted: boolean): LiveGate {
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
