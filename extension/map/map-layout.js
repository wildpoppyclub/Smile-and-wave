// Organization map layout and boundary outline. Pure functions, no DOM.
//
// layoutOrg(map, { prev }) places every organization unit as a rectangle:
// each enterprise is a cluster with its own units inside and its outside
// parties (customers, partners, suppliers, regulators) on a ring around it.
// Units that already have a position in `prev` keep it; only new units are
// placed (near what they are linked to) and moved apart. The result is the
// same for the same input (no randomness).

const EXTERNAL = new Set(['customer', 'partner', 'supplier', 'regulator', 'other_external']);

export const NODE_H = 34;
export const MAX_LABEL = 26;
const GAP = 14; // minimum free space between two units

export function nodeLabel(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim() || 'Unnamed';
  return s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1).trimEnd()}…` : s;
}

export function nodeSize(name) {
  const w = Math.round(nodeLabel(name).length * 6.7 + 40);
  return { w: Math.max(84, Math.min(210, w)), h: NODE_H };
}

// Small stable hash of a string → [0, 1).
export function hash01(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100000) / 100000;
}

export function rectsOverlap(a, b, gap = 0) {
  return Math.abs(a.x - b.x) * 2 < a.w + b.w + gap * 2 && Math.abs(a.y - b.y) * 2 < a.h + b.h + gap * 2;
}

// Push rectangles apart until none overlap (with `gap`). Rectangles with
// `fixed: true` only move when two fixed ones overlap. Mutates and returns rects.
export function removeOverlaps(rects, gap = GAP, maxPasses = 300) {
  const order = [...rects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    for (let i = 0; i < order.length; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const a = order[i]; const b = order[j];
        if (!rectsOverlap(a, b, gap)) continue;
        const dx = b.x - a.x; const dy = b.y - a.y;
        const ox = (a.w + b.w) / 2 + gap - Math.abs(dx);
        const oy = (a.h + b.h) / 2 + gap - Math.abs(dy);
        let wa = a.fixed && !b.fixed ? 0 : !a.fixed && b.fixed ? 1 : 0.5;
        const wb = 1 - wa;
        // Separate along the axis that needs the smaller move.
        if (ox < oy) {
          const s = dx > 0 || (dx === 0 && a.id < b.id) ? 1 : -1;
          a.x -= s * (ox + 0.5) * wa; b.x += s * (ox + 0.5) * wb;
        } else {
          const s = dy > 0 || (dy === 0 && a.id < b.id) ? 1 : -1;
          a.y -= s * (oy + 0.5) * wa; b.y += s * (oy + 0.5) * wb;
        }
        moved = true;
      }
    }
    if (!moved) break;
  }
  return rects;
}

/**
 * @param map  the enterprise map (orgUnits, relationships, enterprises)
 * @param opts.prev  Map or object id → { x, y } of earlier positions
 * @returns {{ nodes: Array<{id,x,y,w,h,enterprise,external}>, clusters: Array<{id,x,y,r}>, bounds }}
 */
export function layoutOrg(map, { prev = null, iterations = 260 } = {}) {
  const prevPos = prev instanceof Map ? prev : new Map(Object.entries(prev || {}));
  const units = [...(map.orgUnits || [])].filter((u) => u && u.id).sort((a, b) => (a.id < b.id ? -1 : 1));
  const ids = new Set(units.map((u) => u.id));
  const entOrder = [];
  for (const e of map.enterprises || []) if (e?.id && !entOrder.includes(e.id)) entOrder.push(e.id);
  for (const u of units) if (!entOrder.includes(u.enterprise || '')) entOrder.push(u.enterprise || '');

  const nodes = units.map((u) => {
    const { w, h } = nodeSize(u.name);
    const p = prevPos.get(u.id);
    return { id: u.id, enterprise: u.enterprise || '', external: EXTERNAL.has(u.kind), parent: ids.has(u.parent) ? u.parent : '',
      w, h, x: p ? p.x : NaN, y: p ? p.y : NaN, fixed: !!p };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // Links: relationships and parent → child.
  const links = [];
  for (const r of map.relationships || []) {
    if (r && byId.has(r.from) && byId.has(r.to) && r.from !== r.to) links.push([byId.get(r.from), byId.get(r.to)]);
  }
  for (const n of nodes) if (n.parent) links.push([byId.get(n.parent), n]);
  // Same result whatever order the map lists relationships in.
  links.sort((p, q) => (p[0].id + '\u0000' + p[1].id < q[0].id + '\u0000' + q[1].id ? -1 : p[0].id + '\u0000' + p[1].id > q[0].id + '\u0000' + q[1].id ? 1 : 0));
  const neighbours = new Map(nodes.map((n) => [n.id, []]));
  for (const [a, b] of links) { neighbours.get(a.id).push(b); neighbours.get(b.id).push(a); }

  // Clusters: a centre and radius per enterprise. An enterprise whose units
  // already have positions keeps its centre where they are.
  const clusters = [];
  let cursorX = 0;
  for (const ent of entOrder) {
    const members = nodes.filter((n) => n.enterprise === ent);
    if (!members.length) continue;
    const internal = members.filter((n) => !n.external);
    const area = internal.reduce((sum, n) => sum + (n.w + GAP * 2) * (n.h + GAP * 3), 0) || 6000;
    const r = 36 + Math.sqrt((area * 1.5) / Math.PI);
    const placed = internal.filter((n) => n.fixed);
    let cx; let cy = 0;
    if (placed.length) {
      cx = placed.reduce((s, n) => s + n.x, 0) / placed.length;
      cy = placed.reduce((s, n) => s + n.y, 0) / placed.length;
    } else {
      const anyPlaced = clusters.length ? Math.max(...clusters.map((c) => c.x + c.r + c.ring)) : null;
      const fromPrev = [...prevPos.values()];
      const right = fromPrev.length ? Math.max(...fromPrev.map((p) => p.x)) + 200 : -Infinity;
      cx = Math.max(anyPlaced == null ? 0 : anyPlaced, right, cursorX) + r + 60;
    }
    const c = { id: ent, x: cx, y: cy, r, ring: 90 };
    clusters.push(c);
    cursorX = cx + r + c.ring;
  }
  const clusterOf = new Map(clusters.map((c) => [c.id, c]));

  // Starting positions for new units, in a stable order (parents first).
  const depth = (n) => { let d = 0; let p = n.parent; while (p && d < 10) { d++; p = byId.get(p)?.parent; } return d; };
  const fresh = nodes.filter((n) => !n.fixed).sort((a, b) => depth(a) - depth(b) || (a.id < b.id ? -1 : 1));
  const counters = new Map();
  for (const n of fresh) {
    const c = clusterOf.get(n.enterprise);
    const k = counters.get(n.enterprise) || 0;
    counters.set(n.enterprise, k + 1);
    const anchor = (n.parent && byId.get(n.parent)) || neighbours.get(n.id).find((m) => Number.isFinite(m.x));
    const ang = hash01(n.id) * Math.PI * 2;
    if (anchor && Number.isFinite(anchor.x) && !n.external) {
      n.x = anchor.x + Math.cos(ang) * 110; n.y = anchor.y + Math.sin(ang) * 80;
    } else if (n.external) {
      const base = anchor && Number.isFinite(anchor.x) ? Math.atan2(anchor.y - c.y, anchor.x - c.x) : ang;
      const rr = c.r + c.ring * 0.75;
      n.x = c.x + Math.cos(base) * rr; n.y = c.y + Math.sin(base) * rr;
    } else {
      const a = k * 2.39996 + hash01(n.enterprise) * 6.283; // golden angle spiral
      const rr = 34 * Math.sqrt(k + 0.5);
      n.x = c.x + Math.cos(a) * rr * 1.4; n.y = c.y + Math.sin(a) * rr;
    }
  }

  // Force layout for the new units only (fixed ones attract and repel).
  if (fresh.length) {
    const freshIds = new Set(fresh.map((n) => n.id));
    const L = 125;
    let temp = 60;
    const steps = nodes.length - fresh.length > fresh.length ? Math.min(iterations, 120) : iterations;
    for (let it = 0; it < steps; it++) {
      const disp = new Map(fresh.map((n) => [n.id, { x: 0, y: 0 }]));
      for (const n of fresh) {
        const d = disp.get(n.id);
        for (const m of nodes) {
          if (m === n) continue;
          let dx = n.x - m.x; let dy = n.y - m.y;
          let dist = Math.hypot(dx, dy);
          if (dist < 0.01) { dx = hash01(n.id + m.id) - 0.5; dy = hash01(m.id + n.id) - 0.5; dist = 0.5; }
          const reach = (n.w + m.w) / 2 + 24;
          if (dist > reach * 3) continue;
          const f = (reach * reach) / dist / 8;
          d.x += (dx / dist) * f; d.y += (dy / dist) * f;
        }
        const c = clusterOf.get(n.enterprise);
        const cdx = n.x - c.x; const cdy = n.y - c.y;
        const cd = Math.hypot(cdx, cdy) || 1;
        if (n.external) {
          const target = c.r + c.ring * 0.6; // sit on a ring around the cluster
          const f = (target - cd) * 0.35;
          d.x += (cdx / cd) * f; d.y += (cdy / cd) * f;
        } else if (cd > c.r * 0.75) {
          const f = (c.r * 0.75 - cd) * 0.4;
          d.x += (cdx / cd) * f; d.y += (cdy / cd) * f;
        }
      }
      for (const [a, b] of links) {
        if (!freshIds.has(a.id) && !freshIds.has(b.id)) continue;
        const dx = b.x - a.x; const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const f = ((dist - L) / dist) * 0.3 * (a.enterprise === b.enterprise ? 1 : 0.35);
        if (freshIds.has(a.id)) { const d = disp.get(a.id); d.x += dx * f; d.y += dy * f; }
        if (freshIds.has(b.id)) { const d = disp.get(b.id); d.x -= dx * f; d.y -= dy * f; }
      }
      for (const n of fresh) {
        const d = disp.get(n.id);
        const len = Math.hypot(d.x, d.y);
        if (len > 0) { const s = Math.min(len, temp) / len; n.x += d.x * s; n.y += d.y * s; }
      }
      temp = Math.max(2, temp * 0.975);
    }
  }

  removeOverlaps(nodes, GAP);
  keepPartiesOutside(nodes, clusters);
  removeOverlaps(nodes, GAP);
  for (const n of nodes) { n.x = Math.round(n.x * 10) / 10; n.y = Math.round(n.y * 10) / 10; }

  // Clusters are redrawn around where their units ended up.
  for (const c of clusters) {
    const internal = nodes.filter((n) => n.enterprise === c.id && !n.external);
    if (internal.length) {
      c.x = internal.reduce((s, n) => s + n.x, 0) / internal.length;
      c.y = internal.reduce((s, n) => s + n.y, 0) / internal.length;
      c.r = Math.max(60, ...internal.map((n) => Math.hypot(n.x - c.x, n.y - c.y) + n.w / 2 + 18));
    }
    c.hull = internal.length ? outlineAround(internal, 26, 22) : null;
  }

  return { nodes: nodes.map(({ fixed, parent, ...n }) => n), clusters, bounds: boundsOf(nodes) };
}

// Outside parties that ended up inside their enterprise's outline move
// straight out from its centre until they are clear of it. Placed ones stay.
function keepPartiesOutside(nodes, clusters) {
  for (const c of clusters) {
    const internal = nodes.filter((n) => n.enterprise === c.id && !n.external);
    if (!internal.length) continue;
    const o = outlineAround(internal, 26, 0);
    const cx = internal.reduce((sum, n) => sum + n.x, 0) / internal.length;
    const cy = internal.reduce((sum, n) => sum + n.y, 0) / internal.length;
    for (const n of nodes) {
      if (n.fixed || !n.external || n.enterprise !== c.id) continue;
      let dx = n.x - cx; let dy = n.y - cy;
      let d = Math.hypot(dx, dy);
      if (d < 1) { const a = hash01(n.id) * Math.PI * 2; dx = Math.cos(a); dy = Math.sin(a); d = 1; }
      const ux = dx / d; const uy = dy / d;
      const corners = () => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => ({ x: n.x + (sx * n.w) / 2, y: n.y + (sy * n.h) / 2 }));
      for (let k = 0; k < 80 && corners().some((p) => pointInPolygon(p, o.points)); k++) { n.x += ux * 12; n.y += uy * 12; }
    }
  }
}

export function boundsOf(rects, pad = 0) {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x - (r.w || 0) / 2); y0 = Math.min(y0, r.y - (r.h || 0) / 2);
    x1 = Math.max(x1, r.x + (r.w || 0) / 2); y1 = Math.max(y1, r.y + (r.h || 0) / 2);
  }
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

// Andrew's monotone chain. Returns the hull counter-clockwise (in y-down
// screen space, clockwise on screen), without repeating the first point.
export function convexHull(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

export function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Padded convex hull around rectangles {x, y, w, h} (centre based), with
 * rounded corners. Returns { points, path } where `points` is the polygon
 * (it contains every rectangle) and `path` an SVG path with the corners
 * rounded off by at most `radius`.
 */
export function outlineAround(rects, pad = 18, radius = 16) {
  if (!rects.length) return null;
  const samples = [];
  const SIDES = 12;
  for (const r of rects) {
    for (const [cx, cy] of [[r.x - r.w / 2, r.y - r.h / 2], [r.x + r.w / 2, r.y - r.h / 2], [r.x + r.w / 2, r.y + r.h / 2], [r.x - r.w / 2, r.y + r.h / 2]]) {
      for (let k = 0; k < SIDES; k++) {
        const a = (k / SIDES) * Math.PI * 2;
        samples.push({ x: cx + Math.cos(a) * pad, y: cy + Math.sin(a) * pad });
      }
    }
  }
  const hull = convexHull(samples);
  return { points: hull, path: roundedPath(hull, radius) };
}

function roundedPath(poly, radius) {
  const n = poly.length;
  if (n < 3) return '';
  const f = (v) => Math.round(v * 10) / 10;
  const parts = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i - 1 + n) % n]; const cur = poly[i]; const next = poly[(i + 1) % n];
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y) || 1;
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y) || 1;
    const r1 = Math.min(radius, d1 / 2); const r2 = Math.min(radius, d2 / 2);
    const a = { x: cur.x + ((prev.x - cur.x) / d1) * r1, y: cur.y + ((prev.y - cur.y) / d1) * r1 };
    const b = { x: cur.x + ((next.x - cur.x) / d2) * r2, y: cur.y + ((next.y - cur.y) / d2) * r2 };
    parts.push(`${i === 0 ? 'M' : 'L'}${f(a.x)},${f(a.y)}Q${f(cur.x)},${f(cur.y)} ${f(b.x)},${f(b.y)}`);
  }
  return `${parts.join('')}Z`;
}

// Where a line from the centre of rect `a` towards point `p` leaves the rect.
export function edgeAnchor(a, p, pad = 3) {
  const dx = p.x - a.x; const dy = p.y - a.y;
  if (!dx && !dy) return { x: a.x, y: a.y };
  const sx = (a.w / 2 + pad) / Math.abs(dx || 1e-9);
  const sy = (a.h / 2 + pad) / Math.abs(dy || 1e-9);
  const s = Math.min(sx, sy);
  return { x: a.x + dx * s, y: a.y + dy * s };
}
