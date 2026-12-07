import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  layoutOrg, outlineAround, pointInPolygon, rectsOverlap, removeOverlaps, convexHull, nodeLabel, nodeSize, hash01,
} from '../../extension/map/map-layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sample = JSON.parse(readFileSync(path.join(ROOT, 'extension', 'map', 'sample-map.json'), 'utf8'));

const EXT = ['customer', 'partner', 'supplier', 'regulator', 'other_external'];

// A map with `n` units spread over three enterprises, with parents and links.
function bigMap(n) {
  const enterprises = ['ent-a', 'ent-b', 'ent-c'].map((id) => ({ id, name: id }));
  const orgUnits = [];
  const relationships = [];
  for (let i = 0; i < n; i++) {
    const ent = enterprises[i % 3].id;
    const external = i % 7 === 0;
    const parent = !external && i > 6 && i % 4 === 0 ? orgUnits.filter((u) => u.enterprise === ent && !EXT.includes(u.kind))[0]?.id || '' : '';
    orgUnits.push({ id: `org-u${String(i).padStart(3, '0')}`, name: `Unit number ${i} ${'x'.repeat(i % 13)}`, enterprise: ent,
      kind: external ? EXT[i % EXT.length] : ['business_unit', 'team', 'role'][i % 3], parent });
    if (i > 2) relationships.push({ id: `rel-${i}`, from: `org-u${String(i).padStart(3, '0')}`, to: `org-u${String((i * 7) % i).padStart(3, '0')}`, kind: 'serves' });
  }
  return { enterprises, orgUnits, relationships };
}

function overlaps(nodes) {
  const bad = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) if (rectsOverlap(nodes[i], nodes[j])) bad.push(`${nodes[i].id} × ${nodes[j].id}`);
  }
  return bad;
}

const corners = (r) => [
  { x: r.x - r.w / 2, y: r.y - r.h / 2 }, { x: r.x + r.w / 2, y: r.y - r.h / 2 },
  { x: r.x + r.w / 2, y: r.y + r.h / 2 }, { x: r.x - r.w / 2, y: r.y + r.h / 2 },
];

test('every unit is placed, with finite coordinates', () => {
  const { nodes } = layoutOrg(sample);
  assert.equal(nodes.length, sample.orgUnits.length);
  for (const n of nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), n.id);
});

test('no two units overlap after layout', () => {
  assert.deepEqual(overlaps(layoutOrg(sample).nodes), []);
  assert.deepEqual(overlaps(layoutOrg(bigMap(120)).nodes), []);
});

test('the same input gives the same output', () => {
  assert.deepEqual(layoutOrg(sample), layoutOrg(structuredClone(sample)));
  const big = bigMap(80);
  assert.deepEqual(layoutOrg(big), layoutOrg(structuredClone(big)));
});

test('unit order in the map does not change the layout', () => {
  const shuffled = structuredClone(sample);
  shuffled.orgUnits.reverse();
  shuffled.relationships.reverse();
  assert.deepEqual(layoutOrg(sample).nodes, layoutOrg(shuffled).nodes);
});

test('existing units barely move when one is added', () => {
  const first = layoutOrg(sample);
  const prev = new Map(first.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  const grown = structuredClone(sample);
  grown.orgUnits.push({ id: 'org-customer-service', name: 'Customer Service', enterprise: 'ent-northline', kind: 'team', parent: 'org-operations' });
  grown.relationships.push({ id: 'rel-cs', from: 'org-customer-service', to: 'org-shippers', kind: 'serves' });
  const second = layoutOrg(grown, { prev });
  for (const n of first.nodes) {
    const m = second.nodes.find((x) => x.id === n.id);
    assert.ok(Math.hypot(m.x - n.x, m.y - n.y) <= 2, `${n.id} moved ${Math.hypot(m.x - n.x, m.y - n.y).toFixed(1)}`);
  }
  const added = second.nodes.find((x) => x.id === 'org-customer-service');
  assert.ok(added, 'new unit placed');
  assert.deepEqual(overlaps(second.nodes), []);
  // Near its parent, not somewhere far away.
  const parent = second.nodes.find((x) => x.id === 'org-operations');
  assert.ok(Math.hypot(added.x - parent.x, added.y - parent.y) < 400);
});

test('a new enterprise is placed beside the existing ones', () => {
  const first = layoutOrg(sample);
  const prev = new Map(first.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  const grown = structuredClone(sample);
  grown.enterprises.push({ id: 'ent-new', name: 'New Co' });
  for (let i = 0; i < 4; i++) grown.orgUnits.push({ id: `org-new-${i}`, name: `New unit ${i}`, enterprise: 'ent-new', kind: 'team', parent: '' });
  const second = layoutOrg(grown, { prev });
  for (const n of first.nodes) {
    const m = second.nodes.find((x) => x.id === n.id);
    assert.ok(Math.hypot(m.x - n.x, m.y - n.y) <= 2, n.id);
  }
  assert.deepEqual(overlaps(second.nodes), []);
});

test('outside parties sit outside their enterprise outline', () => {
  const { nodes, clusters } = layoutOrg(sample);
  for (const c of clusters) {
    if (!c.hull) continue;
    for (const n of nodes.filter((x) => x.enterprise === c.id && EXT.includes(sample.orgUnits.find((u) => u.id === x.id).kind))) {
      assert.ok(!pointInPolygon({ x: n.x, y: n.y }, c.hull.points), `${n.id} inside ${c.id}`);
    }
  }
});

test('the boundary outline contains every inside unit', () => {
  const { nodes } = layoutOrg(sample);
  for (const d of sample.discussions) {
    const inside = nodes.filter((n) => d.boundary.inside.includes(n.id));
    if (!inside.length) continue;
    const o = outlineAround(inside, 16, 18);
    assert.match(o.path, /^M[-\d.]+,[-\d.]+Q/);
    assert.ok(o.path.endsWith('Z'));
    for (const n of inside) for (const p of corners(n)) assert.ok(pointInPolygon(p, o.points), `${d.id}: ${n.id} corner outside`);
  }
});

test('outlines contain their rectangles for one, two and many', () => {
  const sets = [
    [{ id: 'a', x: 0, y: 0, w: 100, h: 34 }],
    [{ id: 'a', x: 0, y: 0, w: 100, h: 34 }, { id: 'b', x: 300, y: 120, w: 140, h: 34 }],
    Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, x: Math.cos(i) * 300 * hash01(`x${i}`), y: Math.sin(i) * 200 * hash01(`y${i}`), w: 80 + (i % 5) * 20, h: 34 })),
  ];
  for (const rects of sets) {
    const o = outlineAround(rects, 12, 16);
    for (const r of rects) for (const p of corners(r)) assert.ok(pointInPolygon(p, o.points));
  }
  assert.equal(outlineAround([], 10, 10), null);
});

test('convex hull of a square and its centre is the square', () => {
  const hull = convexHull([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 5, y: 5 }]);
  assert.equal(hull.length, 4);
});

test('removeOverlaps moves free rectangles, not fixed ones', () => {
  const rects = [{ id: 'a', x: 0, y: 0, w: 100, h: 30, fixed: true }, { id: 'b', x: 10, y: 5, w: 100, h: 30 }];
  removeOverlaps(rects, 10);
  assert.equal(rects[0].x, 0);
  assert.equal(rects[0].y, 0);
  assert.ok(!rectsOverlap(rects[0], rects[1], 9.9));
});

test('labels are cut to fit and sizes stay in range', () => {
  assert.equal(nodeLabel('Short'), 'Short');
  assert.ok(nodeLabel('A very long organization unit name that keeps going').endsWith('…'));
  assert.ok(nodeLabel('A very long organization unit name that keeps going').length <= 26);
  assert.equal(nodeLabel('   '), 'Unnamed');
  const { w } = nodeSize('x'.repeat(200));
  assert.ok(w <= 210);
});

test('about 300 units lay out quickly and without overlaps', () => {
  const big = bigMap(300);
  const t = performance.now();
  const { nodes } = layoutOrg(big);
  const ms = performance.now() - t;
  assert.equal(nodes.length, 300);
  assert.deepEqual(overlaps(nodes), []);
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
  // Re-layout with every position known is cheap and moves nothing.
  const prev = new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  const t2 = performance.now();
  const again = layoutOrg(big, { prev });
  assert.ok(performance.now() - t2 < 1000);
  for (const n of nodes) {
    const m = again.nodes.find((x) => x.id === n.id);
    assert.ok(Math.hypot(m.x - n.x, m.y - n.y) <= 2);
  }
});
