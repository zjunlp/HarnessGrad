const paths = {
  runs: 'M2.5 13.5h11m-10-2V8m4 3.5V3m4 8.5V6',
  launch: 'm4.5 3 8 5-8 5z',
  trace: 'M4 3.5h4a2 2 0 0 1 0 4H7a2 2 0 0 0 0 4h5M4 2v3m8 5v3',
  version: 'm8 2.5 5.5 3L8 8.5 2.5 5.5zm-5.5 6L8 11.5l5.5-3m-11 3 5.5 3 5.5-3',
  evaluate: 'M6 2.5h4v2H6zM6 3.5H3.5v10h9v-10H10M5.5 9l1.5 1.5 3-3',
  evidence: 'M6.5 2.5H3v11h10V8m-5 0 4-4m-4 0h4v4',
  domain: 'M3 12c2.5 0 5-2 .5-4M4 7h4m-3-2h6m-2 5h4m-2-1v2M12 2v3m-1.5-1.5h3',
  plugins: 'M6 2.5v4m4-4v4M4 6.5h8v1a4 4 0 0 1-4 4v2m-4-6a4 4 0 0 0 4 4',
  editor: 'M6 4 2.5 8 6 12m4-8 3.5 4L10 12',
  personal: 'M3 6V3.5l3 1 2-.5 2 .5 3-1V6m0 0a5 5 0 1 1-10 0m2.5 1.5v.1m5-.1v.1m-3 2h1',
  search: 'M10.7 10.7 14 14M12 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z',
  sun: 'M8 1v1.2M8 13.8V15M1 8h1.2m11.6 0H15M3 3l.9.9m8.2 8.2.9.9m0-10-.9.9m-8.2 8.2-.9.9M11.3 8a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 0 1 6.6 0Z',
  moon: 'M13.7 9.4A6 6 0 0 1 6.6 2.3a6 6 0 1 0 7.1 7.1Z',
  sidebar: 'M2 3.2h12v9.6H2zm4 0v9.6',
  focus: 'M2.5 6V2.5H6m4 0h3.5V6m0 4v3.5H10m-4 0H2.5V10',
  density: 'M2.5 3.5h11m-11 3h11m-11 3h11m-11 3h11',
  keyboard: 'M2 4h12v8H2zm2 2h.1M6 6h.1M8 6h.1m2 0h.1m2 0h.1M4 8h.1M6 8h.1M8 8h.1m2 0h.1m2 0h.1M5 10h6',
  language: 'M2 4h8m-4-2v2M4 5c.5 3 2.3 5.2 5 6.5m0-6C8.2 8 5.9 10.5 2.5 12M9 13.5 12 7l3 6.5m-5.2-1.7h4.4',
}

export type ShellIconName = keyof typeof paths

export function ShellIcon({ name }: { name: ShellIconName }) {
  return <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16"
    fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>
}
