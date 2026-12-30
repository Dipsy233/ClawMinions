// Hand-drawn marks at the scale they appear in the study.
const art = (() => {
  const paths = {
    chat: 'M21 11.5a8 8 0 0 1-8 8h-2a8 8 0 0 1-3.6-.9L3 20l1.3-4.4A8 8 0 0 1 11 3.5h2a8 8 0 0 1 8 8ZM8 10h8m-8 4h5',
    group: 'M3 18v-1a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm7-6a3 3 0 0 1 0 6m1 3a4 4 0 0 1 4 4v1',
    history: 'M3 5v5h5M3.5 10A8.5 8.5 0 1 1 5 17M12 7.5v5l3 2',
    menu: 'M4 6h16M4 12h16M4 18h16', side: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16',
    search: 'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0Zm-2 5 6 6',
    down: 'm6 9 6 6 6-6', right: 'm9 6 6 6-6 6', back: 'm15 6-6 6 6 6', arrow: 'M4 12h16m-6-6 6 6-6 6',
    send: 'M12 20V4m-7 7 7-7 7 7', close: 'm6 6 12 12M6 18 18 6', check: 'm5 12 5 5 9-10',
    folder: 'M3 6q0-2 2-2h5l2 3h7q2 0 2 2v8q0 2-2 2H5q-2 0-2-2Z',
    file: 'M6 3h8l5 5v13H5V3ZM14 3v6h5m-10 4h6m-6 4h4',
    terminal: 'm4 6 6 6-6 6m9 0h7',
    preview: 'M2 12Q12-3 22 12 12 27 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
    trace: 'M2 12h5l3-8 4 16 3-8h5', code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 5l-4 14',
    tree: 'M9 3h6v5H9ZM12 8v4M6 16v-4h12v4M3 16h6v5H3Zm12 0h6v5h-6Z',
    panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM15 4v16',
    external: 'M6 18 18 6m-11 0h11v11',
    stats: 'M5 19v-7m7 7V4m7 15V8',
    at: 'M16 8v6a2 2 0 0 0 4 0 8.4 8.4 0 1 0-3 5M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
    slash: 'M15 4 9 20', play: 'M6 3v18l14-9Z',
    stop: 'M6 5h12q1 0 1 1v12q0 1-1 1H6q-1 0-1-1V6q0-1 1-1Z',
    reply: 'M20 18v-2q0-6-7-6H4m6-6-6 6 6 6',
    paper: 'm8 12 7-7a3.5 3.5 0 0 1 5 5L10 20a5 5 0 0 1-7-7l9-9m5 3-9 9a1.5 1.5 0 0 1-2-2l2-2',
    edit: 'M13 4H5q-2 0-2 2v13q0 2 2 2h13q2 0 2-2v-8M18 2l4 4-10 10-5 1 1-5Z',
    more: 'M5 12h.1M12 12h.1M19 12h.1',
  };
  function icon(name, n = 18) {
    return `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === 'more' ? 3.5 : 1.75}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  }
  const mark = `<svg viewBox="0 0 40 28" width="30" aria-hidden="true" fill="currentColor"><path d="M1 26 16 1l4 7-11 18ZM14 26 25 7l14 19h-9l-5-7-3 7Z"/></svg>`;
  // Vector versions of the project's kaomoji; unchanged silhouettes at 18–40 px.
  const expressions = [
    '<circle cx="10.5" cy="20" r="4.3"/><circle cx="29.5" cy="20" r="4.3"/><path d="M16 21q4 8 8 0"/><path d="M11 18h.2m19 0h.2" stroke="#fff"/>',
    '<path d="M6 19q4-7 8 0m12 0q4-7 8 0M15 22q5 8 10 0"/>',
    '<circle cx="11" cy="19.5" r="4" fill="none"/><circle cx="29" cy="19.5" r="4" fill="none"/><path d="m12 17 1-1m17 1 1-1M17 25h6"/>',
    '<path d="M8 20h.7m22.6 0h.7" stroke-width="5"/><path d="M20 23q-1 4-5 2m5-2q1 4 5 2"/><path d="M17.7 20h4.6L20 23Z"/>',
  ];
  function avatar(i, size = 34) {
    return `<svg class="face" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 40 40">
      <rect width="40" height="40" rx="13" fill="${['#ffd35a','#c0a5f9','#8dc9ff','#79e0b5'][i]}"/>
      <g stroke="#18191b" fill="#18191b" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">${expressions[i]}</g>
    </svg>`;
  }
  const brandMark = '<img class="brandMark" src="../src/assets/brand-mark.svg" alt="" width="32" height="32">';
  return {icon, brandMark, avatar, mark};
})();
