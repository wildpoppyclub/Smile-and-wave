// Finds which part of meet/deployment.json Google refuses: tries the
// deployment, then smaller versions of it, each under a throwaway id
// (deleted again when Google takes it), and says which ones Google takes.
//   node scripts/probe-meet-addon.mjs [--project <number>]
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API, projectNumber } from './deploy-meet-addon.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--project');
const config = JSON.parse(await readFile(path.join(ROOT, 'web', 'config.json'), 'utf8'));
const project = projectNumber({ flag: i > 0 ? process.argv[i + 1] : '', config });
const full = JSON.parse(await readFile(path.join(ROOT, 'meet', 'deployment.json'), 'utf8'));
const token = spawnSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).stdout.trim();
const clone = (o) => JSON.parse(JSON.stringify(o));
const web = full.addOns.meet.web;
const common = full.addOns.common;

const variants = {
  'as it is': clone(full),
  'no supportsCollaboration': (() => { const d = clone(full); delete d.addOns.meet.supportsCollaboration; return d; })(),
  'no Meet logos': (() => { const d = clone(full); delete d.addOns.meet.web.logoUrl; delete d.addOns.meet.web.darkModeLogoUrl; return d; })(),
  'no supportsScreenSharing': (() => { const d = clone(full); delete d.addOns.meet.web.supportsScreenSharing; return d; })(),
  'minimal': { addOns: { common, meet: { web: { sidePanelUrl: web.sidePanelUrl, addOnOrigins: web.addOnOrigins } } } },
  'minimal, old names': { addOns: { common, meet: { web: { sidePanelUri: web.sidePanelUrl, hostOrigins: web.addOnOrigins } } } },
  'minimal + openState': { addOns: { common, meet: { web: { sidePanelUrl: web.sidePanelUrl, addOnOrigins: web.addOnOrigins, openState: 'SIDE_PANEL_ONLY' } } } },
  'minimal, no common': { addOns: { meet: { web: { sidePanelUrl: web.sidePanelUrl, addOnOrigins: web.addOnOrigins } } } },
};

const headers = { Authorization: `Bearer ${token}`, 'x-goog-user-project': project, 'Content-Type': 'application/json' };
let n = 0;
let shown = false;
for (const [label, body] of Object.entries(variants)) {
  const id = `saw_probe_${Date.now().toString(36)}_${n++}`;
  const r = await fetch(`${API}/projects/${project}/deployments?deploymentId=${id}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  console.log(`${r.ok ? 'OK    ' : `HTTP ${r.status}`}  ${label}`);
  if (!r.ok && !shown) { console.log(text.split('\n').map((l) => `        ${l}`).join('\n')); shown = true; }
  if (r.ok) await fetch(`${API}/projects/${project}/deployments/${id}`, { method: 'DELETE', headers });
}
