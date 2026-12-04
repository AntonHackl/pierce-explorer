import { useEffect, useState } from 'react'

export type StepState = 'done' | 'active' | 'waiting'
export type LoadPart = { label: string; color: string; done: number; total: number }
export type LoadStep = {
  label: string
  state: StepState
  /** Short status text shown right of the label, e.g. "7.2 / 18.4 MB". */
  detail?: string
  /** 0–1 for a determinate bar; omitted on an active step means "working, size unknown". */
  progress?: number
  parts?: LoadPart[]
}

export const megabytes = (bytes: number) => (bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0) + ' MB'

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 100)
    return () => window.clearInterval(timer)
  }, [])
  return <span className="ifc-loader-time">{(Math.max(0, now - since) / 1000).toFixed(1)} s</span>
}

function Bar({ progress }: { progress?: number }) {
  return <div className={'ifc-loader-bar' + (progress === undefined ? ' is-busy' : '')}>
    {progress !== undefined && <i style={{ width: Math.min(100, progress * 100) + '%' }} />}
  </div>
}

/** Stepped progress panel for the IFC pilot: what is loading now, what is done and what comes next. */
export function IfcLoader({ title, steps, since }: { title: string; steps: LoadStep[]; since: number }) {
  return <section className="ifc-loader" role="status" aria-live="polite" aria-label={title}>
    <header><span className="ifc-loader-spinner" aria-hidden="true" /><strong>{title}</strong><Elapsed since={since} /></header>
    <ol>
      {steps.map(step => <li key={step.label} data-state={step.state}>
        <span className="ifc-loader-mark" aria-hidden="true" />
        <div>
          <p><span>{step.label}</span>{step.detail && <small>{step.detail}</small>}</p>
          {step.state === 'active' && !step.parts && <Bar progress={step.progress} />}
          {step.state === 'active' && step.parts && <ul>
            {step.parts.map(part => <li key={part.label}>
              <span><i style={{ background: part.color }} />{part.label}</span>
              <Bar progress={part.total ? part.done / part.total : 0} />
              <small>{Math.round(100 * (part.total ? part.done / part.total : 0))}%</small>
            </li>)}
          </ul>}
        </div>
      </li>)}
    </ol>
  </section>
}
