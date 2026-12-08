import test from 'node:test';
import assert from 'node:assert/strict';
import { joinLink, normalizeJoinBase, isDocId, DEFAULT_JOIN_BASE_URL } from '../../extension/lib/join-link.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../../extension/lib/settings.js';
import { shareMessage } from '../../extension/map/collab-view.js';

const ID = '1sAwNotesDocPreview0000000000000000000000ab';

test('the join link is the base, #, and the call notes doc id', () => {
  assert.equal(DEFAULT_JOIN_BASE_URL, 'https://wildpoppyclub.github.io/Smile-and-wave/join/');
  assert.equal(joinLink(ID), `https://wildpoppyclub.github.io/Smile-and-wave/join/#${ID}`);
  assert.equal(joinLink(ID, 'https://example.com/saw/join/'), `https://example.com/saw/join/#${ID}`);
  assert.equal(joinLink(` ${ID} `), `${DEFAULT_JOIN_BASE_URL}#${ID}`, 'spaces around the id are dropped');
});

test('only a Google Doc id makes a join link', () => {
  assert.ok(isDocId(ID));
  assert.ok(isDocId('abc_DEF-123456789012345'));
  for (const bad of ['', null, undefined, 'short', `${ID}#x`, `${ID}/edit`, `https://docs.google.com/document/d/${ID}/edit`, 'a b c d e f g h i j k l m n', '<script>alert(1)</script>xxxxxxxxx', 'x'.repeat(129)]) {
    assert.equal(joinLink(bad), '', `no link for ${JSON.stringify(bad)}`);
    assert.equal(isDocId(bad), false);
  }
});

test('the join base: https only, ends in a slash, the default otherwise', () => {
  assert.equal(normalizeJoinBase('https://example.com/join'), 'https://example.com/join/');
  assert.equal(normalizeJoinBase('  https://example.com/join/  '), 'https://example.com/join/');
  assert.equal(normalizeJoinBase('https://example.com'), 'https://example.com/');
  for (const bad of ['', null, 'http://example.com/join/', 'ftp://example.com/', 'javascript:alert(1)', 'example.com/join/',
    'https://example.com/join/?x=1', 'https://example.com/join/#y', 'https://user:pw@example.com/', 'https://exa mple.com/', `https://example.com/${'a'.repeat(300)}/`]) {
    assert.equal(normalizeJoinBase(bad), DEFAULT_JOIN_BASE_URL, `default for ${JSON.stringify(bad)}`);
  }
  assert.equal(joinLink(ID, 'http://insecure.example.com/'), `${DEFAULT_JOIN_BASE_URL}#${ID}`);
});

test('the joinBaseUrl setting defaults to the join page and is kept tidy', () => {
  assert.equal(DEFAULT_SETTINGS.joinBaseUrl, DEFAULT_JOIN_BASE_URL);
  assert.equal(normalizeSettings({}).joinBaseUrl, DEFAULT_JOIN_BASE_URL);
  assert.equal(normalizeSettings({ joinBaseUrl: '' }).joinBaseUrl, DEFAULT_JOIN_BASE_URL);
  assert.equal(normalizeSettings({ joinBaseUrl: 'http://example.com/join/' }).joinBaseUrl, DEFAULT_JOIN_BASE_URL);
  assert.equal(normalizeSettings({ joinBaseUrl: 'https://example.com/join' }).joinBaseUrl, 'https://example.com/join/');
});

test('the invitation note carries the join link, within Drive’s limit', () => {
  const join = joinLink(ID);
  const note = shareMessage('Sam Lee', { join });
  assert.ok(note.startsWith('Sam Lee shared the live notes for this call with you.'));
  assert.ok(note.includes(`Join in the browser to follow it live, on a phone too, with nothing to install: ${join}`));
  assert.match(note, /Follow a shared call/, 'and how to follow in Smile & Wave');
  const longest = shareMessage('x'.repeat(500), { join: joinLink('a'.repeat(128), `https://example.com/${'p'.repeat(170)}/`) });
  assert.ok(longest.length < 1000, `well inside the 1,000 characters gdocs.js sends (${longest.length})`);
  // No join link for a call that can't be followed, or for anything but an https link.
  assert.equal(shareMessage('Sam Lee', { follow: false, join }), 'Sam Lee shared the live notes for this call with you (Smile & Wave).');
  assert.equal(shareMessage('Sam Lee', { join: 'javascript:alert(1)' }), shareMessage('Sam Lee'));
});
