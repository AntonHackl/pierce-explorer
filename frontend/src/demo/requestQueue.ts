import { useEffect, useState } from 'react'
import { RequestError } from './client'

export type QueueState = {
  /** Label of the request in flight, if any. */
  running: string | null
  /** A request is waiting for the one in flight. */
  queued: boolean
  /** The GPU is held by someone else (HTTP 409); the request retries shortly. */
  waitingForGpu: boolean
}

type Task<T> = { label: string; run: (signal: AbortSignal) => Promise<T> }
type Entry = { task: Task<unknown>; resolve: (value: Outcome<unknown>) => void; reject: (error: unknown) => void; id: number }
/** `superseded` means a newer request was submitted before this one could deliver its result. */
export type Outcome<T> = { superseded: true } | { superseded: false; value: T }

const busyRetries = 20
const busyDelayMs = 500

/**
 * One request in flight at a time, and the latest one wins. The GPU routes take the backend's lock without
 * waiting and answer 409 while it is held, so the queue never sends two at once; a request submitted while
 * another runs replaces any request still waiting, and a finished request whose result is no longer the newest
 * is dropped. A 409 (another client holds the GPU) is retried while the request is still the newest.
 */
export class RequestQueue {
  private current: Entry | null = null
  private waiting: Entry | null = null
  private latest = 0
  private state: QueueState = { running: null, queued: false, waitingForGpu: false }
  private listeners = new Set<(state: QueueState) => void>()
  private abort: AbortController | null = null

  submit<T>(label: string, run: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
    return new Promise<Outcome<T>>((resolve, reject) => {
      const entry: Entry = { task: { label, run }, resolve: resolve as Entry['resolve'], reject, id: ++this.latest }
      this.waiting?.resolve({ superseded: true })
      this.waiting = entry
      this.publish({ queued: Boolean(this.current) })
      if (!this.current) void this.next()
    })
  }

  /** Drop the waiting request and stop retrying the running one. A request the backend already runs completes there. */
  cancel() {
    this.latest++
    this.waiting?.resolve({ superseded: true })
    this.waiting = null
    this.abort?.abort()
  }

  subscribe(listener: (state: QueueState) => void) {
    this.listeners.add(listener)
    listener(this.state)
    return () => { this.listeners.delete(listener) }
  }

  private publish(change: Partial<QueueState>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener(this.state)
  }

  private async next() {
    const entry = this.waiting
    this.waiting = null
    if (!entry) {
      this.current = null
      this.publish({ running: null, queued: false, waitingForGpu: false })
      return
    }
    this.current = entry
    this.abort = new AbortController()
    this.publish({ running: entry.task.label, queued: false, waitingForGpu: false })
    try {
      let value: unknown
      for (let attempt = 0; ; attempt++) {
        try {
          value = await entry.task.run(this.abort.signal)
          break
        } catch (error) {
          const stale = entry.id !== this.latest
          if (!(error instanceof RequestError && error.busy) || stale || attempt >= busyRetries) throw error
          this.publish({ waitingForGpu: true })
          await new Promise(resolve => setTimeout(resolve, busyDelayMs))
          this.publish({ waitingForGpu: false })
        }
      }
      entry.resolve(entry.id === this.latest ? { superseded: false, value } : { superseded: true })
    } catch (error) {
      if (entry.id !== this.latest || (error as Error).name === 'AbortError') entry.resolve({ superseded: true })
      else entry.reject(error)
    } finally {
      this.abort = null
      void this.next()
    }
  }
}

export function useQueueState(queue: RequestQueue) {
  const [state, setState] = useState<QueueState>({ running: null, queued: false, waitingForGpu: false })
  useEffect(() => queue.subscribe(setState), [queue])
  return state
}
