// Fetch helpers the contract's `demoApi` doesn't cover: a download with progress for the large manifest, and
// readable messages when the backend can't be reached. Errors are the contract's ApiError.
import { ApiError } from './api'

export const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

const unreachable = 'Cannot reach the demo backend. Start it with scripts/t3-dev.ps1 backend, then reload.'

/** A readable message for any failure of a demo request. */
export function describeError(error: unknown) {
  if (error instanceof ApiError) return error.message || 'The demo backend answered HTTP ' + error.status + '.'
  if (error instanceof TypeError) return unreachable
  return (error as Error)?.message ?? String(error)
}

/** The GPU is held by another request; the same request can be retried. */
export const isBusy = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code !== 'stale_bundle'

export type Download = { stage: 'connect' | 'download' | 'parse' | 'done'; received: number; total: number }

/** Download a large JSON document, reporting bytes as they arrive, then parse it once a frame has shown the parse step. */
export async function getWithProgress<T>(url: string, signal: AbortSignal, onProgress: (load: Download) => void): Promise<T> {
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, body?.detail ?? response.statusText, body?.code ?? null)
  }
  const total = Number(response.headers.get('Content-Length')) || 0
  const reader = response.body.getReader()
  const parts: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  onProgress({ stage: 'download', received, total })
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    received += value.byteLength
    onProgress({ stage: 'download', received, total })
  }
  onProgress({ stage: 'parse', received, total: received })
  await nextFrame()
  const result = JSON.parse(await new Blob(parts).text()) as T
  onProgress({ stage: 'done', received, total: received })
  return result
}
