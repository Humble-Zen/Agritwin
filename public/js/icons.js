// Inline SVG icons (24x24 grid, 1.8 stroke). Usage: ic('drop') or ic('drop', 16).
const P = {
  farm: '<path d="M3 17 8 6l5 6 3-4 5 9z"/><path d="M3 21h18"/>',
  bell: '<path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  drop: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.500 6-11 6-11z"/>',
  rain: '<path d="M7 15a4 4 0 0 1-.5-7.900A5.500 5.500 0 0 1 17 8a3.500 3.500 0 0 1 0 7z"/><path d="M8 18.500v2M12 18.500v2M16 18.500v2"/>',
  orbit: '<path d="M20 12a8 8 0 1 1-2.400-5.700"/><path d="M20 4v4h-4"/>',
  target: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.500"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  camera: '<path d="M4 8h3l2-2.500h6L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.500"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="1.500"/><path d="M12 4v16M4 12h16"/>',
  pin: '<path d="M12 21s7-6 7-11a7 7 0 0 0-14 0c0 5 7 11 7 11z"/><circle cx="12" cy="10" r="2.500"/>',
  tag: '<path d="M4 4h8l8 8-8 8-8-8z"/><circle cx="8.500" cy="8.500" r="1"/>',
  chart: '<path d="M4 20V4"/><path d="M4 20h16"/><path d="m8 15 4-5 3 3 4-6"/>',
  sprout: '<path d="M12 21v-9"/><path d="M12 12c0-4 3-6 7-6 0 4-3 6-7 6z"/><path d="M12 15c0-3-2.500-5-6-5 0 3 2.500 5 6 5z"/>',
  play: '<path d="M7 4.500v15l12-7.500z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5"/><path d="M5 20h14"/>',
  trash: '<path d="M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".6" fill="currentColor"/>',
  battery: '<rect x="3" y="8" width="16" height="9" rx="2"/><path d="M21 11v3"/>',
  check: '<path d="m5 12.500 4.500 4.500L19 7"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  pencil: '<path d="M4 20l1-4L16 5l3 3L8 19z"/>',
  signal: '<path d="M5 12a10 10 0 0 1 14 0M8 15a6 6 0 0 1 8 0"/><circle cx="12" cy="18.500" r="1" fill="currentColor"/>',
  signalOff: '<path d="M3 3l18 18"/><path d="M8 15a6 6 0 0 1 4-1.500M5 12a10 10 0 0 1 4-2.300M15 9.800A10 10 0 0 1 19 12"/><circle cx="12" cy="18.500" r="1" fill="currentColor"/>',
  thermo: '<path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z"/>',
  wave: '<path d="M3 9c3 0 3-2 6-2s3 2 6 2 3-2 6-2M3 15c3 0 3-2 6-2s3 2 6 2 3-2 6-2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.500M12 19.500V22M2 12h2.500M19.500 12H22M5 5l1.800 1.800M17.200 17.200 19 19M19 5l-1.800 1.800M6.800 17.200 5 19"/>',
  alert: '<path d="M12 3 2.500 20h19z"/><path d="M12 10v4.500"/><circle cx="12" cy="17.500" r=".6" fill="currentColor"/>',
  module: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M10 7h4M12 15v3"/>',
  logout: '<path d="M10 4H5v16h5M15 8l4 4-4 4M9 12h10"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.500 3 14.500 0 18M12 3c-3 3.500-3 14.500 0 18"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  leaf: '<path d="M5 19c0-9 5-14 15-14 0 10-5 15-14 15"/><path d="M5 19 13 11"/>',
};

export function ic(name, size = 18, cls = '') {
  const body = P[name];
  if (!body) return '';
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}
