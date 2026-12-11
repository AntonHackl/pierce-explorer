import type { ApiError } from './types.local'

/** An HTTP error from the demo API, with the status and the backend's error code (409 busy, 422 budget). */
export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: ApiError['code']) { super(message) }
  get busy() { return this.status === 409 }
}

export const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

async function check<T>(response: Response, body?: unknown): Promise<T> {
  if (body === undefined) body = await response.json().catch(() => null)
  if (!response.ok) {
    const { detail: raw, code } = (body ?? {}) as { detail?: unknown; code?: ApiError['code'] }
    const detail = typeof raw === 'string' ? raw
      : Array.isArray(raw) ? raw.map((item: { msg?: string }) => item.msg).filter(Boolean).join('; ')
        : typeof (raw as { message?: unknown })?.message === 'string' ? (raw as { message: string }).message : ''
    throw new RequestError(detail || 'The demo backend answered HTTP ' + response.status + '.', response.status, code)
  }
  return body as T
}

async function send(url: string, init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error
    throw new RequestError('Cannot reach the demo backend. Start it with scripts/t3-dev.ps1 backend, then reload.', 0)
  }
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  return check<T>(await send(url, { signal }))
}

export async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return check<T>(await send(url, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}

export type Download = { stage: 'connect' | 'download' | 'parse' | 'done'; received: number; total: number }

/** Download a large JSON document, reporting bytes as they arrive, then parse it once a frame has shown the parse step. */
export async function getWithProgress<T>(url: string, signal: AbortSignal, onProgress: (load: Download) => void): Promise<T> {
  const response = await send(url, { signal })
  if (!response.ok || !response.body) return check<T>(response)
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
  const result = await check<T>(response, JSON.parse(await new Blob(parts).text()))
  onProgress({ stage: 'done', received, total: received })
  return result
}
