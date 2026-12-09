import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { API, checkManifest, deploy, forProject, plan, projectNumber } from '../../scripts/deploy-meet-addon.mjs';

const deployment = JSON.parse(await readFile(new URL('../../meet/deployment.json', import.meta.url), 'utf8'));

test('meet/deployment.json is a Meet add-on deployment on the GitHub Pages site', () => {
  assert.deepEqual(checkManifest(deployment), []);
  const web = deployment.addOns.meet.web;
  assert.equal(web.sidePanelUrl, 'https://wildpoppyclub.github.io/Smile-and-wave/meet/side-panel.html');
  assert.deepEqual(web.addOnOrigins, ['https://wildpoppyclub.github.io']);
  assert.equal(deployment.addOns.meet.supportsCollaboration, true);
  assert.ok(web.logoUrl && web.darkModeLogoUrl && deployment.addOns.common.logoUrl);
  assert.ok(!('sidePanelUri' in web) && !('mainStageUri' in web), 'no deprecated fields');
  assert.ok(!('name' in deployment), 'the script names it');
});

test('checkManifest catches a side panel outside addOnOrigins and plain http', () => {
  const bad = structuredClone(deployment);
  bad.addOns.meet.web.addOnOrigins = ['https://example.com'];
  bad.addOns.meet.web.logoUrl = 'http://example.com/x.png';
  const errs = checkManifest(bad);
  assert.ok(errs.some((e) => /must be in addOnOrigins/.test(e)));
  assert.ok(errs.some((e) => /logoUrl must be https/.test(e)));
});

test('the project number comes from the flag, the environment, the config, then the client ID', () => {
  const config = { clientId: '1021267606448-abc.apps.googleusercontent.com' };
  assert.equal(projectNumber({ env: {}, config }), '1021267606448');
  assert.equal(projectNumber({ env: { SAW_MEET_PROJECT_NUMBER: '42424242' }, config }), '42424242');
  assert.equal(projectNumber({ flag: '7777777', env: { SAW_MEET_PROJECT_NUMBER: '42424242' }, config }), '7777777');
});

function fakeApi(existing) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const ok = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    if (init.method === 'GET') return existing ? ok(200, { name: 'x', etag: 'e1' }) : ok(404, { error: { status: 'NOT_FOUND', message: 'nope' } });
    return ok(200, {});
  };
  return { calls, fetch };
}

test('deploy creates a new deployment, then installs it', async () => {
  const api = fakeApi(false);
  const r = await deploy({ project: '1021267606448', id: 'smile_and_wave_meet', deployment, token: 'tok', fetch: api.fetch });
  assert.deepEqual(api.calls.map((c) => `${c.method} ${c.url}`), [
    `GET ${API}/projects/1021267606448/deployments/smile_and_wave_meet`,
    `POST ${API}/projects/1021267606448/deployments?deploymentId=smile_and_wave_meet`,
    `POST ${API}/projects/1021267606448/deployments/smile_and_wave_meet:install`,
  ]);
  assert.equal(api.calls[1].body.name, undefined, 'create sends no name: Google refuses one');
  assert.deepEqual(api.calls[1].body.addOns, forProject(deployment, '1021267606448').addOns);
  assert.equal(api.calls[1].body.addOns.meet.web.sidePanelUrl, `${deployment.addOns.meet.web.sidePanelUrl}?sawProject=1021267606448`, 'the side panel URL names its project');
  assert.equal(api.calls[2].body, undefined, 'install has an empty body');
  assert.ok(api.calls.every((c) => c.headers.Authorization === 'Bearer tok' && c.headers['x-goog-user-project'] === '1021267606448'));
  assert.equal(r.created, true);
});

test('deploy replaces an existing deployment with its etag; --no-install skips the install', async () => {
  const api = fakeApi(true);
  const r = await deploy({ project: '1021267606448', id: 'smile_and_wave_meet', deployment, token: 'tok', install: false, fetch: api.fetch });
  assert.deepEqual(api.calls.map((c) => c.method), ['GET', 'PUT']);
  assert.equal(api.calls[1].url, `${API}/projects/1021267606448/deployments/smile_and_wave_meet`);
  assert.equal(api.calls[1].body.etag, 'e1');
  assert.equal(r.created, false);
  assert.deepEqual(plan({ project: '1', id: 'd', deployment, exists: true }).map((s) => s.what), ['replaceDeployment', 'install']);
});

test('deploy refuses a project that is not a number, and reports API errors', async () => {
  await assert.rejects(deploy({ project: 'my-project', deployment, token: 't', fetch: fakeApi(false).fetch }), /digits/);
  const fetch = async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'Google Workspace add-ons API has not been used' } }) });
  await assert.rejects(deploy({ project: '123456', deployment, token: 't', fetch }), /HTTP 403 PERMISSION_DENIED/);
});
