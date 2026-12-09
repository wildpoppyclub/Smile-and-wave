// Registers the Google Meet add-on with Google: creates or updates its
// deployment (meet/deployment.json) through the Google Workspace Add-ons API,
// then installs it for you, so it shows in Meet's Activities panel in your own
// meetings while it is unpublished.
//
//   node scripts/deploy-meet-addon.mjs [--project <number>] [--id <deployment id>]
//                                      [--manifest <file>] [--no-install] [--dry-run]
//
//   --project     the Google Cloud project number (default: SAW_MEET_PROJECT_NUMBER,
//                 else "meetProjectNumber" in web/config.json, else the number the
//                 OAuth client ID in web/config.json starts with: 1021267606448).
//                 It must be the number the pages pass to createAddonSession,
//                 i.e. the one scripts/build-web.mjs built in.
//   --id          the deployment id (default: smile_and_wave_meet)
//   --manifest    the deployment (default: meet/deployment.json)
//   --no-install  create or update it only
//   --dry-run     print the requests, send nothing
//
// Access token: GOOGLE_OAUTH_ACCESS_TOKEN, else `gcloud auth print-access-token`
// (the account needs the cloud-platform scope and gsuiteaddons.deployments.*
// on the project). The project also needs the Google Workspace Add-ons API and
// the Google Workspace Marketplace SDK enabled: see README ▸ Google Meet add-on.
//
// The requests (https://developers.google.com/workspace/add-ons/reference/rest/v1/projects.deployments):
//   GET  https://gsuiteaddons.googleapis.com/v1/projects/{project}/deployments/{id}
//   POST https://gsuiteaddons.googleapis.com/v1/projects/{project}/deployments?deploymentId={id}   (when it isn't there: create)
//   PUT  https://gsuiteaddons.googleapis.com/v1/projects/{project}/deployments/{id}                 (when it is: replaceDeployment, with its etag)
//   POST https://gsuiteaddons.googleapis.com/v1/projects/{project}/deployments/{id}:install        (unless --no-install)

import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const API = 'https://gsuiteaddons.googleapis.com/v1';
export const DEFAULT_ID = 'smile_and_wave_meet';

/** What is wrong with a Meet deployment, as sentences (none: it looks right). */
export function checkManifest(dep) {
  const errors = [];
  const web = dep?.addOns?.meet?.web;
  if (!dep?.addOns?.common?.name) errors.push('addOns.common.name is missing.');
  if (!dep?.addOns?.common?.logoUrl) errors.push('addOns.common.logoUrl is missing.');
  if (!web) return [...errors, 'addOns.meet.web is missing.'];
  const origins = Array.isArray(web.addOnOrigins) ? web.addOnOrigins : [];
  if (!origins.length) errors.push('addOns.meet.web.addOnOrigins is empty.');
  for (const o of origins) {
    if (!/^https:\/\/[^/]+$/.test(String(o))) errors.push(`addOnOrigins: ${o} must be an https origin with no path.`);
  }
  for (const key of ['sidePanelUrl', 'logoUrl', 'darkModeLogoUrl']) {
    const v = web[key];
    if (!v) { if (key === 'sidePanelUrl') errors.push('addOns.meet.web.sidePanelUrl is missing.'); continue; }
    let u;
    try { u = new URL(v); } catch { errors.push(`addOns.meet.web.${key} isn't a URL.`); continue; }
    if (u.protocol !== 'https:') errors.push(`addOns.meet.web.${key} must be https.`);
  }
  try {
    const side = new URL(web.sidePanelUrl).origin;
    if (web.sidePanelUrl && !origins.includes(side)) errors.push(`sidePanelUrl's origin ${side} must be in addOnOrigins.`);
  } catch { /* said above */ }
  return errors;
}

/** The project number: flag, environment, web/config.json, or the OAuth client ID's prefix. */
export function projectNumber({ flag = '', env = process.env, config = {} } = {}) {
  const n = String(flag || env.SAW_MEET_PROJECT_NUMBER || config.meetProjectNumber || '').trim()
    || String(config.clientId || '').trim().match(/^(\d{6,})-/)?.[1] || '';
  return n;
}

/**
 * The deployment with its project number in the side panel's URL
 * (?sawProject=<number>), so one set of pages serves every organization's
 * private add-on: the page passes that number to Meet.
 */
export function forProject(deployment, project) {
  const d = JSON.parse(JSON.stringify(deployment));
  const web = d?.addOns?.meet?.web;
  if (web?.sidePanelUrl && /^\d+$/.test(String(project || ''))) {
    const u = new URL(web.sidePanelUrl);
    u.searchParams.set('sawProject', String(project));
    web.sidePanelUrl = u.href;
  }
  return d;
}

/** The requests deploy() sends, for a deployment that does or doesn't exist yet. */
export function plan({ project, id, deployment, exists, etag = '', install = true }) {
  const name = `projects/${project}/deployments/${id}`;
  // Google refuses a create whose body names the deployment (INVALID_ARGUMENT): the id goes in the URL only.
  const body = exists ? { ...deployment, name, ...(etag ? { etag } : {}) } : { ...deployment };
  const steps = exists
    ? [{ what: 'replaceDeployment', method: 'PUT', url: `${API}/${name}`, body }]
    : [{ what: 'create', method: 'POST', url: `${API}/projects/${project}/deployments?deploymentId=${encodeURIComponent(id)}`, body }];
  if (install) steps.push({ what: 'install', method: 'POST', url: `${API}/${name}:install` });
  return steps;
}

async function call(fetchFn, token, project, { method, url, body }) {
  const res = await fetchFn(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      // gcloud's user credentials bill API calls to a project: this one.
      'x-goog-user-project': project,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, ok: res.ok, json };
}

const apiError = (what, r) => {
  const details = (r.json?.error?.details || [])
    .flatMap((d) => [...(d.fieldViolations || []).map((v) => `${v.field || ''}: ${v.description || ''}`), ...(d.violations || []).map((v) => `${v.subject || v.type || ''}: ${v.description || ''}`), d.reason ? `${d.reason}${d.metadata ? ` ${JSON.stringify(d.metadata)}` : ''}` : ''])
    .filter(Boolean);
  return new Error(`${what}: HTTP ${r.status} ${r.json?.error?.status || ''} ${r.json?.error?.message || r.json?.raw || ''}`.trim() + (details.length ? `\n  ${details.join('\n  ')}` : ''));
};

/** Create or replace the deployment, then install it. Returns what was done. */
export async function deploy({ project, id = DEFAULT_ID, deployment, token, install = true, fetch: fetchFn = globalThis.fetch, log = () => {} }) {
  if (!/^\d+$/.test(String(project || ''))) throw new Error(`The project number must be digits (got “${project || ''}”).`);
  deployment = forProject(deployment, project);
  const problems = checkManifest(deployment);
  if (problems.length) throw new Error(`The deployment isn't right:\n  ${problems.join('\n  ')}`);
  const name = `projects/${project}/deployments/${id}`;
  const got = await call(fetchFn, token, project, { method: 'GET', url: `${API}/${name}` });
  if (!got.ok && got.status !== 404) throw apiError(`Reading ${name}`, got);
  const exists = got.ok;
  const done = [];
  for (const step of plan({ project, id, deployment, exists, etag: got.json?.etag || '', install })) {
    log(`${step.method} ${step.url}`);
    const r = await call(fetchFn, token, project, step);
    if (!r.ok) throw apiError(step.what, r);
    done.push(step.what);
  }
  return { name, created: !exists, done };
}

function accessToken() {
  const env = String(process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (env) return env;
  const r = spawnSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' });
  const t = String(r.stdout || '').trim();
  if (r.status !== 0 || !t) {
    throw new Error('No access token: set GOOGLE_OAUTH_ACCESS_TOKEN, or sign in with `gcloud auth login` so `gcloud auth print-access-token` works.');
  }
  return t;
}

function args(argv) {
  const o = { install: true, dryRun: false, id: DEFAULT_ID, manifest: path.join(ROOT, 'meet', 'deployment.json'), project: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-install') o.install = false;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--project') o.project = argv[++i] || '';
    else if (a === '--id') o.id = argv[++i] || '';
    else if (a === '--manifest') o.manifest = path.resolve(argv[++i] || '');
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

async function main() {
  const o = args(process.argv.slice(2));
  let config = {};
  try { config = JSON.parse(await readFile(path.join(ROOT, 'web', 'config.json'), 'utf8')) || {}; } catch { /* none */ }
  const project = projectNumber({ flag: o.project, config });
  const deployment = JSON.parse(await readFile(o.manifest, 'utf8'));
  if (o.dryRun) {
    const problems = checkManifest(deployment);
    if (problems.length) throw new Error(problems.join('\n'));
    console.log(`Project ${project}, deployment ${o.id} (GET ${API}/projects/${project}/deployments/${o.id} decides create or replace):`);
    for (const exists of [false, true]) {
      console.log(exists ? '\nIf it exists:' : '\nIf it doesn’t exist yet:');
      for (const s of plan({ project, id: o.id, deployment, exists, etag: exists ? '<etag>' : '', install: o.install })) console.log(`  ${s.method} ${s.url}`);
    }
    console.log(`\nBody:\n${JSON.stringify({ ...deployment, name: `projects/${project}/deployments/${o.id}` }, null, 2)}`);
    return;
  }
  const r = await deploy({ project, id: o.id, deployment, token: accessToken(), install: o.install, log: (l) => console.log(l) });
  console.log(`\n${r.created ? 'Created' : 'Updated'} ${r.name}${r.done.includes('install') ? ', and installed it for your account' : ''}.`);
  console.log('Start a meeting at https://meet.google.com: Smile & Wave is in the Activities panel (Meeting tools ▸ Activities / Add-ons).');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
}
