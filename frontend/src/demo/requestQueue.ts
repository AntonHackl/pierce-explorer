import { useEffect, useState } from 'react'
import { isBusy } from './client'

export type QueueState = {
  /** Label of the request in flight, if any. */
  running: string | null
  /** A request is waiting for the one in flight. */
  queued: boolean
  /** The GPU is held by someone else (HTTP 409); the request retries shortly. */
  waitingForGpu: boolean
}

type Task<T> = { label: string; run: (signal: AbortSignal) => Promise<T> }
type Entry = {
  task: Task<unknown>; resolve: (value: Outcome<unknown>) => void; reject: (error: unknown) => void; id: number
  /** What the request asks, when the caller names it: the same key is the same request. */
  key?: string
  outcome: Promise<Outcome<unknown>>
}

/** `superseded` means a newer request was submitted before this one could deliver its result. */
export type Outcome<T> = { superseded: true } | { superseded: false; value: T }

const busyRetries = 20
const busyDelayMs = 500

/**
 * One request in flight at a time, and per label the latest one wins. The GPU routes take the backend's lock
 * without waiting and answer 409 while it is held, so the queue never sends two at once. Requests with the same
 * label (one kind of question, e.g. "What if: sweep") replace each other while waiting, and a finished request
 * whose result is no longer its label's newest is dropped; requests with different labels all run, in the order
 * they arrived. A 409 (another client holds the GPU) is retried while the request is still its label's newest.
 * Submitting again, under its key, the request already in flight makes that one its label's newest again: the
 * request waiting behind it is dropped, and the answer on its way is the one delivered (never a second copy).
 */
export class RequestQueue {
  private current: Entry | null = null
  /** Waiting requests by label, oldest first. */
  private waiting = new Map<string, Entry>()
  private latest = new Map<string, number>()
  private ids = 0
  private state: QueueState = { running: null, queued: false, waitingForGpu: false }
  private listeners = new Set<(state: QueueState) => void>()
  private abort: AbortController | null = null

  submit<T>(label: string, run: (signal: AbortSignal) => Promise<T>, key?: string): Promise<Outcome<T>> {
    const current = this.current
    if (key !== undefined && current && current.task.label === label && current.key === key && this.abort && !this.abort.signal.aborted) {
      this.waiting.get(label)?.resolve({ superseded: true })
      this.waiting.delete(label)
      this.latest.set(label, current.id)
      this.publish({ queued: this.waiting.size > 0 })
      return current.outcome as Promise<Outcome<T>>
    }
    let settle!: Pick<Entry, 'resolve' | 'reject'>
    const outcome = new Promise<Outcome<T>>((resolve, reject) => { settle = { resolve: resolve as Entry['resolve'], reject } })
    const entry: Entry = { task: { label, run }, ...settle, id: ++this.ids, key, outcome: outcome as Promise<Outcome<unknown>> }
    this.latest.set(label, entry.id)
    this.waiting.get(label)?.resolve({ superseded: true })
    this.waiting.delete(label)
    this.waiting.set(label, entry)
    this.publish({ queued: Boolean(this.current) })
    if (!this.current) void this.next()
    return outcome
  }

  /** Drop the waiting request and stop retrying the running one. A request the backend already runs completes there. */
  cancel() {
    for (const label of this.latest.keys()) this.latest.set(label, ++this.ids)
    for (const entry of this.waiting.values()) entry.resolve({ superseded: true })
    this.waiting.clear()
    this.abort?.abort()
  }

  private isNewest(entry: Entry) {
    return this.latest.get(entry.task.label) === entry.id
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
    const [label, entry] = this.waiting.entries().next().value ?? []
    if (label !== undefined) this.waiting.delete(label)
    if (!entry) {
      this.current = null
      this.publish({ running: null, queued: false, waitingForGpu: false })
      return
    }
    this.current = entry
    this.abort = new AbortController()
    this.publish({ running: entry.task.label, queued: this.waiting.size > 0, waitingForGpu: false })
    try {
      let value: unknown
      for (let attempt = 0; ; attempt++) {
        try {
          value = await entry.task.run(this.abort.signal)
          break
        } catch (error) {
          const stale = !this.isNewest(entry)
          if (!isBusy(error) || stale || attempt >= busyRetries) throw error
          this.publish({ waitingForGpu: true })
          await new Promise(resolve => setTimeout(resolve, busyDelayMs))
          this.publish({ waitingForGpu: false })
        }
      }
      entry.resolve(this.isNewest(entry) ? { superseded: false, value } : { superseded: true })
    } catch (error) {
      if (!this.isNewest(entry) || (error as Error).name === 'AbortError') entry.resolve({ superseded: true })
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
