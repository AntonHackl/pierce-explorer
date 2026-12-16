export const scenarios = [
  ['ask', 'Fire check'],
  ['what-if', 'Move & recheck'],
  ['paper-scale', 'At scale'],
] as const
export type Scenario = typeof scenarios[number][0]

/** Each demo tab's purpose in one line, shown next to the brand. */
const taglines: Record<Scenario, string> = {
  ask: 'Where do pipes, ducts and conduits pass through fire-rated elements?',
  'what-if': 'A trade moves its elements. What changes?',
  'paper-scale': 'The paper’s vessels × nuclei join at three block sizes.',
}

const earlierPages = [
  ['/experiments/ifc', 'IFC pilot'],
  ['/experiments/scale', 'Scale experiment'],
] as const

type Props = {
  /** The demo's active scenario. Outside the demo, the tabs are plain links into it. */
  scenario?: Scenario
  /** Inside the demo, switching tabs keeps the page (and the loaded building) alive. */
  onScenario?: (scenario: Scenario) => void
}

export function ExplorerHeader({ scenario, onScenario }: Props = {}) {
  return <header>
    <a className="brand" href="/demo/ask">pierce<span> / explorer</span></a>
    {scenario && <p className="explorer-tagline">{taglines[scenario]}</p>}
    <nav className="experiment-links" aria-label="Demo">
      {scenarios.map(([id, label]) => <a key={id} href={'/demo/' + id}
        aria-current={scenario === id ? 'page' : undefined}
        onClick={event => {
          if (!onScenario || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          onScenario(id)
        }}>{label}</a>)}
      <span className="earlier-pages" aria-label="Earlier pages">
        <small>Earlier pages</small>
        {earlierPages.map(([path, label]) => <a key={path} href={path}
          aria-current={window.location.pathname === path ? 'page' : undefined}>{label}</a>)}
      </span>
    </nav>
  </header>
}
