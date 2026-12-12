// Smile & Wave Map: what it reads from the installed Smile & Wave, never writing there. The two
// API keys, once, when you click "Use my keys from Smile & Wave"; its map, once (readMainAppMap);
// and your companies' mail domains, for spelling names (readMainAppDomains).
//
// Smile & Wave keeps the keys in its settings file (smile-and-wave.json), encrypted
// with Electron's safeStorage. On Windows that is Chromium's OSCrypt: an AES-256-GCM
// key that Windows protects for your user account (DPAPI), kept in the app's
// "Local State" file, and values stored as "v10" + 12-byte nonce + ciphertext +
// 16-byte tag. This app runs as the same user on the same PC, so Windows unlocks
// that key for it too. Only the two key fields are opened; nothing here logs or
// returns more than it must. Plain Node (no Electron), so it can be tested alone.

import { spawn } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const KEY_FIELDS = ['deepgramApiKey', 'anthropicApiKey'];
// Plain choices that shape the map, copied along with the keys when they are set.
const PLAIN_FIELDS = ['myName', 'sttLanguage', 'sttModel', 'mapModel', 'anthropicBaseUrl', 'deepgramBaseUrl'];

export async function readMainAppSettings(dir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, 'smile-and-wave.json'), 'utf8'));
    const s = raw?.local?.settings;
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

const present = (v) => (typeof v === 'string' ? Boolean(v.trim()) : Boolean(v && typeof v === 'object' && v.enc));

/** Whether the installed app has settings and each key, without opening anything. */
export async function mainAppKeyStatus(dir) {
  const s = await readMainAppSettings(dir);
  return { found: Boolean(s), deepgram: present(s?.deepgramApiKey), anthropic: present(s?.anthropicApiKey) };
}

/** Windows DPAPI for the signed-in user, through PowerShell (no native module needed). */
export function dpapiUnprotect(blob) {
  return new Promise((resolve, reject) => {
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:SAW_DPAPI_BLOB); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))";
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      env: { ...process.env, SAW_DPAPI_BLOB: blob.toString('base64') },
    });
    let out = '';
    ps.stdout.on('data', (d) => {
      out += d;
    });
    ps.on('error', reject);
    ps.on('close', (code) => {
      const b64 = out.trim();
      if (code === 0 && b64) resolve(Buffer.from(b64, 'base64'));
      else reject(new Error('Windows would not unlock Smile & Wave’s key store'));
    });
  });
}

async function cipherKey(dir) {
  const state = JSON.parse(await readFile(path.join(dir, 'Local State'), 'utf8'));
  const wrapped = Buffer.from(String(state?.os_crypt?.encrypted_key || ''), 'base64');
  if (wrapped.subarray(0, 5).toString('latin1') !== 'DPAPI') throw new Error('its key store is in an unknown form');
  const key = await dpapiUnprotect(wrapped.subarray(5));
  if (key.length !== 32) throw new Error('its key store is in an unknown form');
  return key;
}

/** One value sealed by OSCrypt: "v10", a 12-byte nonce, the AES-256-GCM ciphertext and its 16-byte tag. */
export function openSealed(sealed, key) {
  if (sealed.subarray(0, 3).toString('latin1') !== 'v10' || sealed.length < 3 + 12 + 16) throw new Error('a key is in an unknown form');
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(3, 15));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(15, sealed.length - 16)), d.final()]).toString('utf8');
}

/**
 * The settings patch to apply here: { deepgramApiKey?, anthropicApiKey?, ...plain choices }.
 * Throws with a short reason when the keys can't be read.
 */
export async function readMainAppKeys(dir) {
  const s = await readMainAppSettings(dir);
  if (!s) throw new Error('Smile & Wave’s settings were not found on this PC');
  let key = null;
  const patch = {};
  for (const f of KEY_FIELDS) {
    const v = s[f];
    let value = '';
    if (typeof v === 'string') value = v.trim();
    else if (v && typeof v === 'object' && v.enc) {
      key ||= await cipherKey(dir);
      value = openSealed(Buffer.from(String(v.enc), 'base64'), key).trim();
    }
    if (value) patch[f] = value;
  }
  if (!patch.deepgramApiKey && !patch.anthropicApiKey) throw new Error('Smile & Wave has no keys saved');
  for (const f of PLAIN_FIELDS) {
    if (typeof s[f] === 'string' && s[f].trim()) patch[f] = s[f];
  }
  return patch;
}

/**
 * The installed Smile & Wave's enterprise map (it keeps one), as stored there: not
 * encrypted. null when it has none or nothing in it.
 */
export async function readMainAppMap(dir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, 'smile-and-wave.json'), 'utf8'));
    const m = raw?.local?.enterpriseMap;
    if (!m || typeof m !== 'object') return null;
    const any = ['discussions', 'enterprises', 'orgUnits', 'capabilities', 'valueStreams'].some((k) => Array.isArray(m[k]) && m[k].length);
    return any ? m : null;
  } catch {
    return null;
  }
}

// Public mail: an address there says nothing about a company (the list Smile & Wave uses).
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'yahoo.com', 'proton.me', 'protonmail.com',
  'me.com', 'mac.com', 'msn.com', 'aol.com', 'ymail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'naver.com', 'fastmail.com', 'zoho.com', 'hey.com',
  'hotmail.co.uk', 'outlook.co.uk', 'yahoo.co.uk', 'yahoo.co.jp', 'yahoo.fr', 'yahoo.de', 'yahoo.com.au', 'bigpond.com', 'btinternet.com',
]);
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * The companies of the people using the installed Smile & Wave, as mail domains: of the Google
 * account it is signed in to, and of the accounts approved there for Google Meet. Like Smile &
 * Wave, it leaves out a list approved under another sign-in, and still counts the list while no
 * account is signed in. Speech recognition mishears names ("Peek Harbor" for Peak Harbour); the
 * map spells a name that sounds like one of these as the domain does. Only the part after the @
 * leaves this function, never an address. [] when there is none.
 */
export async function readMainAppDomains(dir) {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, 'smile-and-wave.json'), 'utf8'));
    const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    const account = raw?.google?.account;
    const own = present(account?.refreshToken) ? lower(account.email) : ''; // '' while signed out
    const owner = lower(raw?.meet?.owner);
    const approved = owner && (!own || owner === own) && Array.isArray(raw.meet.accounts) ? raw.meet.accounts : [];
    const domains = new Set([own, ...approved].map((address) => lower(address).split('@')[1] || ''));
    return [...domains].filter((d) => DOMAIN.test(d) && !PUBLIC_MAIL.has(d)).slice(0, 10);
  } catch {
    return [];
  }
}
