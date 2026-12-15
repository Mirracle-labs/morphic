// Trace the hero contour field at t = 0 into src/data/hero-contours.json, the still frame the server
// renders before HeroContours starts its shader. Run: pnpm --filter @morphic/web contours:build
// hash/noise/fbm and the band maths mirror the GLSL in src/components/HeroContours.tsx: change both.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../src/data/hero-contours.json', import.meta.url));

// Width over height. Wider screens scale the still up until the shader takes over.
const ASPECT = 2;
const UNITS = 1000; // viewBox height
const CELL = 8; // sampling step, in viewBox units
const TOLERANCE = 0.7; // how far a simplified line may stray from the traced one

function hash(x, y) {
  let n = Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801);
  n = Math.imul(n ^ (n >>> 15), 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  n = (n ^ (n >>> 16)) >>> 0;
  return [(n & 0xffff) / 32767.5 - 1, (n >>> 16) / 32767.5 - 1];
}

function noise(x, y) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const corner = (cx, cy) => {
    const [gx, gy] = hash(ix + cx, iy + cy);
    return gx * (fx - cx) + gy * (fy - cy);
  };
  const mix = (a, b, t) => a + (b - a) * t;
  return mix(mix(corner(0, 0), corner(1, 0), ux), mix(corner(0, 1), corner(1, 1), ux), uy);
}

function fbm(x, y) {
  let v = 0;
  let a = 0.5;
  for (let i = 0; i < 3; i++) {
    v += a * noise(x, y);
    [x, y] = [1.6 * x - 1.2 * y, 1.2 * x + 1.6 * y];
    a *= 0.5;
  }
  return v;
}

/** Field value in band units: a contour line sits on every integer. SVG y points down, GL y up. */
function bands(px, py) {
  const qx = (px / UNITS) * 1.5;
  const qy = (1 - py / UNITS) * 1.5;
  return (fbm(qx, qy) + 0.4 * fbm(qx * 2.1, qy * 2.1)) * 16;
}

const cols = Math.ceil((UNITS * ASPECT) / CELL) + 1;
const rows = Math.ceil(UNITS / CELL) + 1;
const grid = Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => bands(c * CELL, r * CELL)));

/** Marching squares for one level, as segments between keyed cell edges. */
function segments(level) {
  const out = [];
  const up = (r, c) => grid[r][c] > level;
  const cut = (r0, c0, r1, c1) => {
    const a = grid[r0][c0];
    const t = (level - a) / (grid[r1][c1] - a);
    return { key: `${r0},${c0},${r1},${c1}`, x: (c0 + (c1 - c0) * t) * CELL, y: (r0 + (r1 - r0) * t) * CELL };
  };
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const pts = [];
      if (up(r, c) !== up(r, c + 1)) pts.push(cut(r, c, r, c + 1));
      if (up(r, c + 1) !== up(r + 1, c + 1)) pts.push(cut(r, c + 1, r + 1, c + 1));
      if (up(r + 1, c) !== up(r + 1, c + 1)) pts.push(cut(r + 1, c, r + 1, c + 1));
      if (up(r, c) !== up(r + 1, c)) pts.push(cut(r, c, r + 1, c));
      for (let i = 0; i + 1 < pts.length; i += 2) out.push([pts[i], pts[i + 1]]);
    }
  }
  return out;
}

/** Chain segments that share an edge into polylines. */
function chain(segs) {
  const byKey = new Map();
  segs.forEach((seg, i) => seg.forEach((p) => byKey.set(p.key, [...(byKey.get(p.key) ?? []), i])));
  const used = new Set();
  const grow = (line) => {
    for (;;) {
      const end = line.at(-1);
      const next = byKey.get(end.key).find((i) => !used.has(i));
      if (next === undefined) return line;
      used.add(next);
      const [a, b] = segs[next];
      line.push(a.key === end.key ? b : a);
    }
  };
  const lines = [];
  segs.forEach((seg, i) => {
    if (used.has(i)) return;
    used.add(i);
    lines.push(grow(grow([...seg]).reverse()));
  });
  return lines;
}

/** Ramer-Douglas-Peucker. */
function simplify(pts) {
  if (pts.length < 3) return pts;
  const a = pts[0];
  const b = pts.at(-1);
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  let far = 0;
  let at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const d = len < 1e-6 ? Math.hypot(p.x - a.x, p.y - a.y) : Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / len;
    if (d > far) [far, at] = [d, i];
  }
  if (far <= TOLERANCE) return [a, b];
  return [...simplify(pts.slice(0, at + 1)).slice(0, -1), ...simplify(pts.slice(at))];
}

/** Integer relative path, which gzips far better than absolute coordinates. */
function toPath(pts) {
  let x = Math.round(pts[0].x);
  let y = Math.round(pts[0].y);
  let d = `M${x} ${y}l`;
  let drawn = false;
  for (const p of pts.slice(1)) {
    const dx = Math.round(p.x) - x;
    const dy = Math.round(p.y) - y;
    if (!dx && !dy) continue;
    d += `${drawn && dx >= 0 ? ' ' : ''}${dx}${dy < 0 ? '' : ' '}${dy}`;
    drawn = true;
    x += dx;
    y += dy;
  }
  return drawn ? d : '';
}

const flat = grid.flat();
const levels = [];
for (let l = Math.ceil(Math.min(...flat)); l <= Math.max(...flat); l++) levels.push(l);

const pathFor = (keep) => levels.filter(keep).flatMap((l) => chain(segments(l)).map(simplify).map(toPath)).join('');
const isIndexLine = (l) => l % 5 === 0;

const data = {
  width: UNITS * ASPECT,
  height: UNITS,
  minor: pathFor((l) => !isIndexLine(l)),
  major: pathFor(isIndexLine),
};
await writeFile(OUT, `${JSON.stringify(data, null, 2)}\n`);
console.log(`${OUT}: ${levels.length} levels, ${data.minor.length + data.major.length} bytes of path`);
