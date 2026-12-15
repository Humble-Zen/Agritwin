// Contour "plates": a field outline drawn like a topographic map, tinted by soil moisture.
import { colorAt } from './twin/analytics.js';

const parse = (farm) => {
  const f = typeof farm.boundary === 'string' ? JSON.parse(farm.boundary) : farm.boundary;
  return f.geometry.coordinates[0];
};

/** Fit a lng/lat ring into the box [x0,y0,x1,y1] keeping its shape. */
function fit(ring, box) {
  const lngs = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  const [lx0, lx1, ly0, ly1] = [Math.min(...lngs), Math.max(...lngs), Math.min(...lats), Math.max(...lats)];
  const k = Math.cos((((ly0 + ly1) / 2) * Math.PI) / 180);
  const w = (lx1 - lx0) * k || 1e-9;
  const h = ly1 - ly0 || 1e-9;
  const [bx0, by0, bx1, by1] = box;
  const s = Math.min((bx1 - bx0) / w, (by1 - by0) / h);
  const ox = bx0 + (bx1 - bx0 - w * s) / 2;
  const oy = by0 + (by1 - by0 - h * s) / 2;
  return ring.map(([x, y]) => [ox + (x - lx0) * k * s, oy + (ly1 - y) * s]);
}

const centroid = (pts) => {
  const n = pts.length - 1 || 1;
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) { x += pts[i][0]; y += pts[i][1]; }
  return [x / n, y / n];
};
const scaled = (pts, [cx, cy], k) => pts.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);
const path = (pts) => 'M' + pts.map((p) => p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('L') + 'Z';

/** SVG plate for a farm card. `moisture` (number|null) picks the fill colour from the moisture ramp. */
export function plateSvg(farm, { moisture = null, rings = 4 } = {}) {
  try {
    const W = 400, H = 200;
    const pts = fit(parseRing(farm), [28, 22, W - 28, H - 56]);
    const c = centroid(pts);
    const col = Number.isFinite(moisture) ? colorAt('moisture', moisture) : '#3a7f86';
    const lines = Array.from({ length: rings }, (_, i) => `<path d="${path(scaled(pts, c, 1 - (i + 1) * 0.17))}" fill="none" stroke="#fff" stroke-opacity="${(0.42 - i * 0.07).toFixed(2)}" stroke-width="1.2" stroke-linejoin="round"/>`).join('');
    const gid = 'g' + Math.random().toString(36).slice(2, 8);
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${col}" stop-opacity="0.98"/><stop offset="1" stop-color="${col}" stop-opacity="0.62"/></linearGradient></defs>
      <path d="${path(scaled(pts, c, 1.28))}" fill="none" stroke="#fff" stroke-opacity="0.1" stroke-width="1"/>
      <path d="${path(scaled(pts, c, 1.55))}" fill="none" stroke="#fff" stroke-opacity="0.06" stroke-width="1"/>
      <path d="${path(pts)}" fill="url(#${gid})" stroke="#fff" stroke-opacity="0.9" stroke-width="2" stroke-linejoin="round"/>${lines}</svg>`;
  } catch {
    return '';
  }
}
const parseRing = parse;

/** Big decorative contours for the sign-in hero. */
export function heroContours() {
  const base = [[0.08, 0.52], [0.18, 0.26], [0.42, 0.14], [0.66, 0.2], [0.9, 0.12], [0.96, 0.4], [0.84, 0.62], [0.9, 0.86], [0.6, 0.94], [0.34, 0.84], [0.16, 0.8], [0.08, 0.52]];
  const W = 900, H = 900;
  const pts = base.map(([x, y]) => [x * W, y * H]);
  const c = centroid(pts);
  const ring = (k, cls = 'ring-line') => `<path class="${cls}" d="${path(scaled(pts, c, k))}" stroke-linejoin="round"/>`;
  return `<svg class="contours" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="heroramp" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stop-color="#a1551c"/><stop offset="0.28" stop-color="#e0a526"/><stop offset="0.5" stop-color="#8fc93a"/><stop offset="0.74" stop-color="#2fb36d"/><stop offset="1" stop-color="#1c8fd6"/>
      </linearGradient>
    </defs>
    <g transform="translate(300 40) scale(0.86)">
    <path class="fill" d="${path(scaled(pts, c, 1))}" fill="url(#heroramp)" fill-opacity="0.5"/>
    ${[1, 0.86, 0.72, 0.58, 0.44, 0.3, 0.16].map((k) => ring(k)).join('')}
    </g>
  </svg>`;
}
