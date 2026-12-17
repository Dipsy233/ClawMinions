import React from 'react';

const PATHS = {
  rail: 'M3 4h18v16H3zM9 4v16',
  pane: 'M3 4h18v16H3zM15 4v16',
  back: 'M20 12H5m5 5-5-5 5-5',
  eye: 'M2 12Q12-4 22 12 12 28 2 12M15 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0',
  code: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  branch: 'M6 3v12m3 3q9 0 9-8M9 18a3 3 0 1 0-6 0 3 3 0 0 0 6 0M21 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0',
  phone: 'M6 2h12v20H6zM11 19h2',
  desktop: 'M2 4h20v13H2zM12 17v4m-4 0h8',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 0 0 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  moon: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12z',
  menu: 'M3 6h18M3 12h18M3 18h18',
  x: 'M5 5l14 14M19 5 5 19',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  right: 'M9 6l6 6-6 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-1v5l3 2',
  compact: 'M12 2v6m-3-3 3 3 3-3M4 12h16M12 22v-6m-3 3 3-3 3 3',
  sliders: 'M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M2 14h4m4-6h4m4 8h4',
  plus: 'M12 5v14M5 12h14',
  chat: 'M9 18l-5 3v-5a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9ZM8 9h8m-8 4h5',
  group: 'M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM2.5 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 5a3.5 3.5 0 0 1 0 6.5M18 14a5 5 0 0 1 3.5 5v1',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 20a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6',
  chart: 'M4 4v16h16M9 15v-4m5 4V5m5 10V8',
  reply: 'M9 5l-6 6 6 6m-6-6h10c6 0 8 3 8 8',
  more: 'M6 12h.1m5.9 0h.1m5.9 0h.1',
  file: 'M5 4a2 2 0 0 1 2-2h7l5 5v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM13 2v6h6M9 12h6m-6 4h4',
  slash: 'M16 3 8 21',
  terminal: 'M5 6l6 6-6 6M13 18h7',
  sparkles: 'M10 4Q10 13 2 13 10 13 10 22 10 13 18 13 10 13 10 4ZM18 2v7m-3.5-3.5h7',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 14q4 5 8 0M9 9v1m6-1v1',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4l13 8-13 8z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  extensions: 'M3 4h7v7H3zM15 4h6v7h-6zM3 15h7v6H3zM18 15v6m-3-3h6',
  model: 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8m0-5v5h-5',
  external: 'M14 3h7v7m-11 4L21 3m-3 10v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  eyeOff: 'M3 3l18 18M10.58 10.58a2 2 0 1 0 2.84 2.84M9.88 5.09A10.94 10.94 0 0 1 12 5c5 0 9.27 3.11 11 7a11.8 11.8 0 0 1-4.16 4.92M6.61 6.61A11.8 11.8 0 0 0 1 12c1.73 3.89 6 7 11 7 1.61 0 3.15-.33 4.55-.92',
  copy: 'M8 8h11v11H8zM5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1',
  trash: 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6',
  edit: 'M12 20h9M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z',
  download: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  check: 'M5 12l5 5L20 7',
  star: 'M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9L12 3z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm10 2-4.35-4.35',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.6-3 4M12 17.5h.01',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 16v-4M12 8h.01',
  palette: 'M12 22a10 10 0 1 1 10-10c0 2.8-2.2 4.5-4.5 4.5H16a2 2 0 0 0-1.5 3.3A1.4 1.4 0 0 1 12 22ZM7.5 12h.01M9.5 7.5h.01M14.5 7.5h.01M17 11.5h.01',
  volume: 'M11 5 6 9H2v6h4l5 4V5Zm4.5 3.5a5 5 0 0 1 0 7m3-10a9 9 0 0 1 0 13',
  volumeOff: 'M11 5 6 9H2v6h4l5 4V5Zm11 4-6 6m0-6 6 6',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = 'ico' }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
