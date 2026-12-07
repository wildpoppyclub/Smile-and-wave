// Markdown and JSON exports of the enterprise map. Pure functions.
import { LABELS, EXTERNAL_KINDS, indexMap, boundaryOf } from '../lib/enterprise-map.js';

const arr = (v) => (Array.isArray(v) ? v : []);

// Text from the map is other people's words: keep it on one line and stop it
// from breaking a table or starting Markdown structure.
export function mdText(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().replace(/([\\`*_[\]<>|#])/g, '\\$1');
}

const concernText = (c) => {
  if (!c || !c.level || c.level === 'none') return '';
  const label = LABELS.concern?.[c.level] || c.level;
  return c.note ? `${label}: ${mdText(c.note)}` : label;
};

export function formatDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return `${d.getDate()} ${mon} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The map (or one discussion's boundary of it) as Markdown.
 * With a discussionId, only what is inside the boundary and the context
 * needed to read it is listed; context is marked.
 */
export function mapToMarkdown(map, discussionId = null) {
  const idx = indexMap(map);
  const b = boundaryOf(map, discussionId);
  const disc = discussionId ? b.discussion : null;
  const whole = !disc;
  const inScope = (id) => whole || b.inside.has(id) || b.context.has(id);
  const tag = (x) => {
    const t = [];
    if (x.status === 'inferred') t.push('inferred');
    if (!whole && b.context.has(x.id)) t.push('context');
    return t.length ? ` _(${t.join(', ')})_` : '';
  };
  const name = (id) => mdText(idx.get(id)?.name || id);
  const entName = (id) => mdText(map.enterprises.find((e) => e.id === id)?.name || id || 'Unknown enterprise');
  const ents = map.enterprises.filter((e) => whole || b.enterprises.has(e.id));
  const out = [];
  const p = (s = '') => out.push(s);

  p(`# Enterprise map${disc ? `: ${mdText(disc.title || disc.id)}` : ''}`);
  p();
  p(whole ? `The whole map, built up over ${map.discussions.length} discussion${map.discussions.length === 1 ? '' : 's'}. It is a sketch from conversations, not a complete model.`
    : 'What this discussion covered, with the context needed to read it. A sketch from the conversation, not a complete model.');
  p();

  if (disc) {
    const bd = disc.boundary || {};
    p('## Boundary');
    p();
    if (bd.scope) { p(`> ${mdText(bd.scope)}`); p(); }
    p(`- **Breadth:** ${[...b.enterprises].map(entName).join(', ') || 'Not stated'}`);
    p(`- **Depth:** ${LABELS.depth?.[bd.depth] || mdText(bd.depth) || 'Not stated'}`);
    p(`- **Time:** ${LABELS.horizon?.[bd.horizon] || mdText(bd.horizon) || 'Not stated'}`);
    p('- **Domain:** Business architecture');
    p();
  }

  const streams = map.valueStreams.filter((v) => inScope(v.id) || v.stages.some((s) => inScope(s.id)));
  p('## Value streams');
  p();
  if (!streams.length) { p('_None yet._'); p(); }
  for (const v of streams) {
    p(`### ${mdText(v.name)}${tag(v)}`);
    p();
    const meta = [];
    if (v.enterprise) meta.push(`**Enterprise:** ${entName(v.enterprise)}`);
    if (v.trigger) meta.push(`**Trigger:** ${mdText(v.trigger)}${v.triggerStakeholder ? ` (${name(v.triggerStakeholder)})` : ''}`);
    if (v.valueProposition) meta.push(`**Value:** ${mdText(v.valueProposition)}`);
    for (const m of meta) p(`- ${m}`);
    if (meta.length) p();
    v.stages.filter((s) => whole || inScope(s.id) || inScope(v.id)).forEach((s, i) => {
      p(`${i + 1}. **${mdText(s.name)}**${tag(s)}`);
      if (s.description) p(`   ${mdText(s.description)}`);
      if (s.entrance || s.exit) p(`   - Entrance → exit: ${mdText(s.entrance) || '?'} → ${mdText(s.exit) || '?'}`);
      if (s.valueItem) p(`   - Value item: ${mdText(s.valueItem)}`);
      if (arr(s.capabilities).length) p(`   - Capabilities: ${arr(s.capabilities).map(name).join(', ')}`);
      if (arr(s.stakeholders).length) p(`   - Stakeholders: ${arr(s.stakeholders).map(name).join(', ')}`);
      const c = concernText(s.concern);
      if (c) p(`   - Concern: ${c}`);
    });
    p();
  }

  p('## Business capabilities');
  p();
  const caps = map.capabilities.filter((c) => inScope(c.id));
  if (!caps.length) { p('_None yet._'); p(); }
  const capIds = new Set(caps.map((c) => c.id));
  for (const e of [...ents, { id: '' }]) {
    const mine = caps.filter((c) => (c.enterprise || '') === e.id);
    if (!mine.length) continue;
    p(`### ${e.id ? entName(e.id) : 'Unknown enterprise'}`);
    p();
    const kids = (pid) => mine.filter((c) => (c.parent || '') === pid || (!pid && c.parent && !capIds.has(c.parent)));
    const walk = (c, depth, seen) => {
      if (seen.has(c.id)) return;
      seen.add(c.id);
      const bits = [`L${c.level || '?'}`, LABELS.tier?.[c.tier] || c.tier].filter(Boolean);
      const units = arr(c.orgUnits).map(name);
      let line = `${'  '.repeat(depth)}- **${mdText(c.name)}** (${bits.join(' · ')})${tag(c)}`;
      if (units.length) line += ` — ${units.join(', ')}`;
      const cn = concernText(c.concern);
      if (cn) line += ` — ${cn}`;
      p(line);
      for (const k of mine.filter((x) => x.parent === c.id)) walk(k, depth + 1, seen);
    };
    const seen = new Set();
    for (const t of ['strategic', 'core', 'supporting', undefined]) {
      for (const root of kids('').filter((c) => (t ? c.tier === t : !['strategic', 'core', 'supporting'].includes(c.tier)))) walk(root, 0, seen);
    }
    for (const c of mine) walk(c, 0, seen);
    p();
  }

  p('## Organization');
  p();
  const units = map.orgUnits.filter((u) => inScope(u.id));
  if (!units.length) { p('_None yet._'); p(); }
  for (const e of [...ents, { id: '' }]) {
    const mine = units.filter((u) => (u.enterprise || '') === e.id);
    if (!mine.length) continue;
    p(`### ${e.id ? entName(e.id) : 'Unknown enterprise'}`);
    p();
    const line = (u) => `- **${mdText(u.name)}** (${LABELS.org?.[u.kind] || mdText(u.kind)}${u.parent && idx.get(u.parent) ? `, part of ${name(u.parent)}` : ''})${tag(u)}${u.description ? ` — ${mdText(u.description)}` : ''}`;
    mine.filter((u) => !EXTERNAL_KINDS.has(u.kind)).forEach((u) => p(line(u)));
    const ext = mine.filter((u) => EXTERNAL_KINDS.has(u.kind));
    if (ext.length) { p(); p('Outside parties:'); p(); ext.forEach((u) => p(line(u))); }
    p();
  }

  const rels = map.relationships.filter((r) => whole ? true : (b.inside.has(r.id) || (inScope(r.from) && inScope(r.to))));
  p('### Relationships');
  p();
  if (!rels.length) p('_None yet._');
  for (const r of rels) p(`- ${name(r.from)} → ${LABELS.rel?.[r.kind] || mdText(r.kind)} → ${name(r.to)}${r.label ? ` (${mdText(r.label)})` : ''}${tag(r)}`);
  p();

  // Cross-maps
  const stages = streams.flatMap((v) => v.stages.filter((s) => whole || inScope(s.id) || inScope(v.id)).map((s) => ({ s, v })));
  const stageCaps = caps.filter((c) => stages.some(({ s }) => arr(s.capabilities).includes(c.id)));
  p('## Cross-maps');
  p();
  p('### Value stream stages × capabilities');
  p();
  if (!stages.length || !stageCaps.length) p('_No stage is linked to a capability yet._');
  else {
    p(`| Stage | ${stageCaps.map((c) => mdText(c.name)).join(' | ')} |`);
    p(`|---|${stageCaps.map(() => ':-:').join('|')}|`);
    for (const { s, v } of stages) p(`| ${mdText(v.name)}: ${mdText(s.name)} | ${stageCaps.map((c) => (arr(s.capabilities).includes(c.id) ? '●' : '')).join(' | ')} |`);
  }
  p();
  p('### Capabilities × organization units');
  p();
  const capUnits = units.filter((u) => caps.some((c) => arr(c.orgUnits).includes(u.id)));
  const unitCaps = caps.filter((c) => arr(c.orgUnits).some((u) => capUnits.some((x) => x.id === u)));
  if (!unitCaps.length) p('_No capability is linked to a unit yet._');
  else {
    p(`| Capability | ${capUnits.map((u) => mdText(u.name)).join(' | ')} |`);
    p(`|---|${capUnits.map(() => ':-:').join('|')}|`);
    for (const c of unitCaps) p(`| ${mdText(c.name)} | ${capUnits.map((u) => (arr(c.orgUnits).includes(u.id) ? '●' : '')).join(' | ')} |`);
  }
  p();

  if (disc) {
    p('## Outside the boundary');
    p();
    if (!b.outside.length) p('_Nothing was set aside._');
    for (const o of b.outside) p(`- **${mdText(o.name || idx.get(o.id)?.name || o.id)}**${o.reason ? ` — ${mdText(o.reason)}` : ''}`);
    p();
  }

  const questions = disc ? arr(disc.questions) : map.discussions.flatMap((d) => arr(d.questions));
  p('## Ask next');
  p();
  if (!questions.length) p('_No open questions._');
  for (const q of questions) p(`- ${mdText(q)}`);
  p();

  p('## Discussions');
  p();
  if (!map.discussions.length) p('_None yet._');
  for (const d of [...map.discussions].sort((a, z) => (z.startedAt || 0) - (a.startedAt || 0))) {
    const cur = disc && d.id === disc.id ? ' (this one)' : '';
    p(`- **${mdText(d.title || d.id)}**${cur} — ${formatDate(d.startedAt)}${d.boundary?.scope ? `: ${mdText(d.boundary.scope)}` : ''}`);
  }
  p();
  return out.join('\n');
}

export function mapToJson(map) {
  return `${JSON.stringify(map, null, 2)}\n`;
}

export function exportFilename(map, discussionId, ext) {
  const d = discussionId ? map.discussions.find((x) => x.id === discussionId) : null;
  const when = new Date(d?.startedAt || map.updatedAt || Date.now());
  const ymd = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`;
  return `enterprise-map-${d ? `call-${ymd}` : `whole-${ymd}`}.${ext}`;
}
