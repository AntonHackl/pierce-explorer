// Line icons on a 24-unit grid with 1.8 strokes (DESIGN.md §2). Decorative unless given a label.

const paths = {
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  chevronLeft: 'M15 6l-6 6 6 6',
  keyboard: 'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 16h8',
  figure: 'M3 8V3h5m8 0h5v5M3 16v5h5m8 0h5v-5M7 8h10v8H7z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.5v.1',
  list: 'M9 5h12M9 12h12M9 19h12M4 5h.1M4 12h.1M4 19h.1',
  steps: 'M9 5h12M9 12h9M9 19h6M3 5h1M3 12h1M3 19h1',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  chip: 'M5 5h14v14H5zM9 9h6v6H9zM2 9h3M2 15h3M19 9h3m-3 6h3M9 2v3m6-3v3M9 19v3m6-3v3',
  cube: 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  fit: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9z',
  close: 'M6 6l12 12M18 6L6 18',
  play: 'M7 4v16l13-8z',
  replay: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5',
  menu: 'M4 6h16M4 12h16M4 18h16',
  check: 'M5 12.5l4.5 4.5L19 7',
  arrowRight: 'M5 12h14M13 6l6 6-6 6',
  alert: 'M12 3l10 18H2zM12 10v5M12 18v.1',
  log: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M11 8v6M8 11h6',
  zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6',
  target: 'M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 1.5v4.5M12 18v4.5M1.5 12H6M18 12h4.5M12 12h.1',
} as const

export type IconName = keyof typeof paths

export function Icon({ name, size = 17, label, className }: { name: IconName; size?: number; label?: string; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}
    focusable="false">
    <path d={paths[name]} />
  </svg>
}

/** Pierce's mark: two planes and the ray that pierces them. */
export function BrandMark() {
  return <svg className="pe-brand-mark" width="30" height="32" viewBox="0 0 30 32" fill="none" aria-hidden="true" focusable="false">
    <path d="M2 12 14 5l13 7-12 7z" fill="#c3b4ff" />
    <path d="m2 19 13 7 12-7" stroke="#907cca" strokeWidth="2.5" />
    <path d="M15 1v29" stroke="#f4f3ff" strokeWidth="2.5" />
    <circle cx="15" cy="12" r="3" fill="#16172a" />
  </svg>
}
