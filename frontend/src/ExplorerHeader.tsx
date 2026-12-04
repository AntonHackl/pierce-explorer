const pages = [
  ['/', 'Cube workloads'],
  ['/experiments/ifc', 'IFC pilot'],
  ['/experiments/shared-bvh', 'Shared BVH experiment'],
  ['/experiments/memory', 'Memory experiment'],
  ['/experiments/scale', 'Scale experiment'],
] as const

export function ExplorerHeader() {
  return <header>
    <a className="brand" href="/">pierce<span> / explorer</span></a>
    <nav className="experiment-links" aria-label="Experiments">
      {pages.map(([path, label]) => <a key={path} href={path}
        aria-current={window.location.pathname === path ? 'page' : undefined}>{label}</a>)}
    </nav>
  </header>
}
