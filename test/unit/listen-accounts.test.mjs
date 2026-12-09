import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { claimsLink, cleanMeetStore, confirmSeam, MAX_ACCOUNTS, MAX_ASKED, MeetAccounts, shareQuestion } from '../../app/listen-accounts.js';

const SAM = 'sam@example.com'; // the Google account the app is connected as
const TY = 'ty@volt.example'; // the account the Meet add-on is signed in as

/**
 * The main process's side, faked: a store, the connected account, and a question that stays
 * open (like a dialog on screen) until the test answers it.
 */
function make({ owner = SAM, stored = null, maxAsked } = {}) {
  const t = { owner, stored, saves: [], questions: [], changes: [], open: [] };
  t.meet = new MeetAccounts({
    load: () => t.stored,
    save: async (value) => {
      t.stored = JSON.parse(JSON.stringify(value)); // as the settings file keeps it
      t.saves.push(t.stored);
    },
    owner: () => t.owner,
    confirm: (question) => {
      t.questions.push(question);
      return new Promise((resolve) => t.open.push(resolve));
    },
    onChange: (list) => t.changes.push(list),
    ...(maxAsked ? { maxAsked } : {}),
  });
  /** Choose Share (true) or Don't share (false) in the question on screen. */
  t.choose = (share) => t.open.shift()(share);
  /** A link names this account: asked if it may be, answered at once. */
  t.link = async (as, share) => {
    const answer = t.meet.ask(as);
    if (!answer) return null;
    t.choose(share);
    return answer;
  };
  return t;
}

test('only the installed app takes smileandwave:// links', () => {
  assert.equal(claimsLink({ packaged: true, env: {} }), true);
  assert.equal(claimsLink({ packaged: false, env: {} }), false, 'a copy run from source (electron ., Playwright)');
  assert.equal(claimsLink({ packaged: true, env: { SAW_USER_DATA: 'C:\\tmp\\profile' } }), false, 'a test profile, even of a packaged build');
  assert.equal(claimsLink({ packaged: true, env: { SAW_NO_LINK: '1' } }), false, 'a run that says no');
  assert.equal(claimsLink({ packaged: false, env: { SAW_NO_LINK: '0' } }), false);
  assert.equal(claimsLink({ packaged: true, env: { SAW_NO_LINK: '0', SAW_USER_DATA: '' } }), true, 'only "1" and a named profile say no');
  assert.equal(claimsLink({ packaged: true }), true);
  assert.equal(claimsLink({ packaged: true, env: null }), true);
  assert.equal(claimsLink({ env: {} }), false);
  assert.equal(claimsLink(), false);
  for (const v of [claimsLink({ packaged: 1, env: {} }), claimsLink({ packaged: 0, env: {} })]) assert.equal(typeof v, 'boolean');
});

test('main.js registers the link once, behind that rule, with "--" before the link on Windows', () => {
  const src = readFileSync(new URL('../../app/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(src.split('setAsDefaultProtocolClient(').length - 1, 1, 'exactly one call');
  assert.equal(src.includes('removeAsDefaultProtocolClient'), false, 'a development run never touches the entry, not even to remove it');
  assert.match(src, /import \{[^}]*\bclaimsLink\b[^}]*\} from '\.\/listen-accounts\.js';/);
  assert.match(src, /import \{[^}]*\bLISTEN_SCHEME\b[^}]*\} from '\.\.\/extension\/lib\/listen-link\.js';/);
  assert.doesNotMatch(src, /(const|let|var)\s+LISTEN_SCHEME\b/, 'the scheme is the shared one');
  // The one call, directly behind the rule (no else, nothing in between).
  const call = /\n( *)if \(claimsLink\(\{ packaged: app\.isPackaged, env: process\.env \}\)\) \{\n\1 {2}app\.setAsDefaultProtocolClient\(([^\n]*)\);\n\1\}\n(?! *else)/.exec(src);
  assert.ok(call, 'the call sits in `if (claimsLink({ packaged: app.isPackaged, env: process.env })) { … }` with no else');
  // Windows: the program, then "--", so the registry value is "<exe>" -- "%1" and nothing inside a
  // link can be read as a switch. Elsewhere: the scheme alone.
  assert.equal(call[2], "LISTEN_SCHEME, ...(process.platform === 'win32' ? [process.execPath, ['--']] : [])");
  assert.equal(src.includes('process.argv[1]'), false, 'no script path is ever registered');
  // What the app reports is the same rule.
  assert.match(src, /\blink: claimsLink\(\{ packaged: app\.isPackaged, env: process\.env \}\),/);
});

test('main.js raises the question itself, in front, and tells a page the account only when it is trusted', () => {
  const src = readFileSync(new URL('../../app/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const ask = /\nasync function askToShare\(\{ as, owner \}\) \{\n([\s\S]*?)\n\}\n/.exec(src);
  assert.ok(ask, 'askToShare');
  const body = ask[1];
  // Only a test profile's answer stands in for the person, and only through confirmSeam.
  assert.match(body, /const answer = confirmSeam\(process\.env\);\n\s*if \(answer\) return answer\(as\);/);
  assert.equal(src.includes('process.env.SAW_MEET_CONFIRM'), false, 'the environment is not read for an answer anywhere else');
  assert.match(body, /if \(process\.env\.SAW_USER_DATA\) \(globalThis\.__sawMeetAsked \|\|= \[\]\)\.push\(\{ as, owner \}\);/);
  // The window comes forward before the question, and only the first button (Share) is a yes.
  const show = body.indexOf('showControl();');
  const box = body.indexOf('dialog.showMessageBox(controlWin, shareQuestion({ as, owner }))');
  assert.ok(show > 0 && box > show, 'showControl() comes before the question, which is the one from listen-accounts.js');
  assert.match(body, /return r\.response === 0;/);
  assert.equal(src.split('showMessageBox(').length - 1, 1, 'one place raises a question');
  // The list is only ever what the settings file held or what the rules saved.
  assert.deepEqual(src.match(/\bmeetStore = [^;]+;/g), ["meetStore = { owner: '', accounts: [] };", 'meetStore = cleanMeetStore(raw.meet);', 'meetStore = value;']);
  assert.match(src, /JSON\.stringify\(\{ version: 1, local: copy, google, meet: meetStore \}, null, 2\)/, 'kept beside google, outside the pages\' storage');
  // A link's account goes to the page only when it is the connected or an approved one; the question is asked in the same breath.
  const now = /\nfunction listenNow\(link\) \{\n([\s\S]*?)\n\}\n/.exec(src);
  assert.ok(now, 'listenNow');
  assert.match(now[1], /const trusted = meet\.trusts\(as\);/);
  // When the account needs the question and it is not asked now, the window is told why: a word, never the address.
  assert.match(now[1], /const unasked = meet\.unasked\(as\);\n\s*sendListen\(\{ as: trusted \? as : '', m, trusted, dropped: Boolean\(link\.dropped\), \.\.\.\(unasked \? \{ unasked \} : \{\}\) \}\);/);
  assert.ok(now[1].indexOf('meet.unasked(as)') < now[1].indexOf('meet.ask(as)'), 'the reason is read before asking changes it');
  assert.deepEqual(now[1].match(/sendListen\(\{ as[,:][^\n]*/g), [
    "sendListen({ as: trusted ? as : '', m, trusted, dropped: Boolean(link.dropped), ...(unasked ? { unasked } : {}) });",
    'sendListen({ as, m, trusted: true, dropped: false, answered: true });',
  ], 'the address goes to the page only when trusted: first as the link says, then after Share');
  // The same account's question, already open (perhaps behind the call), comes forward; nothing else does.
  assert.match(now[1], /\n\s*if \(as && meet\.asking === as\) showControl\(\);\n\s*meet\.ask\(as\)\?\.then\(/, 'directly before the question is asked');
  assert.equal(now[1].split('showControl()').length - 1, 1, 'and nowhere else in listenNow');
  // The answer can come after the call was stopped or paused: the follow-up says it is an answer, so the window only shares.
  assert.match(now[1], /meet\.ask\(as\)\?\.then\(\(share\) => \{[\s\S]*?if \(share\) sendListen\(\{ as, m, trusted: true, dropped: false, answered: true \}\);/);
  assert.equal(now[1].includes('await'), false, 'nothing is waited for before the question is raised');
  // Google changing hands goes through the rules too.
  assert.match(src, /googleStore\.account = account;\n[^\n]*\n\s*await meet\.ownerChanged\(\)/);
});

test('a stored list is cleaned, tied to its owner and capped', () => {
  const empty = { owner: '', accounts: [] };
  for (const bad of [undefined, null, 0, 'ty@volt.example', [], [TY], { accounts: [TY] }, { owner: '', accounts: [TY] }, { owner: 'not an address', accounts: [TY] }, { owner: 7, accounts: [TY] }]) {
    assert.deepEqual(cleanMeetStore(bad), empty, JSON.stringify(bad));
  }
  assert.deepEqual(cleanMeetStore({ owner: SAM, accounts: 'ty@volt.example' }), { owner: SAM, accounts: [] }, 'not a list');
  assert.deepEqual(cleanMeetStore({ owner: SAM }), { owner: SAM, accounts: [] });
  assert.deepEqual(
    cleanMeetStore({ owner: ' Sam@Example.com ', accounts: [TY, 7, null, {}, ['a@b.co'], '', 'nobody', 'a b@c.co', 'evil" --inspect@x.co', 'Ty@Volt.Example', ' kim@example.com ', 'SAM@example.com', 'kim@example.com'] }),
    { owner: SAM, accounts: [TY, 'kim@example.com'] },
    'only addresses, in lower case, each once, never the owner',
  );
  const many = Array.from({ length: 500 }, (_, i) => `a${i}@example.com`);
  const capped = cleanMeetStore({ owner: SAM, accounts: many });
  assert.equal(capped.accounts.length, MAX_ACCOUNTS);
  assert.equal(MAX_ACCOUNTS, 10);
  assert.deepEqual(capped.accounts, many.slice(-10), 'the newest are kept');
  // The owner is the address Google gave, not a link's: it may hold what a link may not.
  assert.equal(cleanMeetStore({ owner: "O'Brien@Example.com", accounts: [TY] }).owner, "o'brien@example.com");
  assert.equal(cleanMeetStore({ owner: 'two\nlines@example.com', accounts: [TY] }).owner, '');
});

test('what a link\'s account is: none, own, approved, ask, disconnected', () => {
  const t = make({ stored: { owner: SAM, accounts: [TY] } });
  for (const none of ['', undefined, null, 7, 'ty', 'ty@volt', 'a b@c.co', 'ty@volt.example,kim@example.com']) assert.equal(t.meet.kind(none), 'none', JSON.stringify(none));
  assert.equal(t.meet.kind(SAM), 'own');
  assert.equal(t.meet.kind('SAM@Example.COM'), 'own', 'the connected account in another letter case');
  assert.equal(t.meet.kind(TY), 'approved');
  assert.equal(t.meet.kind('Ty@Volt.Example'), 'approved', 'an approved account in another letter case');
  assert.equal(t.meet.kind('kim@example.com'), 'ask');
  assert.deepEqual([SAM, TY, 'kim@example.com', ''].map((a) => t.meet.trusts(a)), [true, true, false, false], 'trusted: the connected account or an approved one');
  // None of these needs the question, so there is no reason to give for not asking it.
  assert.deepEqual(['', 'ty', SAM, TY, 'kim@example.com'].map((a) => t.meet.unasked(a)), ['', '', '', '', '']);
  t.owner = ''; // Google is disconnected
  assert.equal(t.meet.kind('kim@example.com'), 'disconnected', 'nothing is asked while Google is not connected');
  assert.equal(t.meet.kind(SAM), 'disconnected', 'nobody is connected, so no account is the connected one');
  assert.equal(t.meet.kind(TY), 'approved', 'the list is kept across Disconnect');
  assert.equal(t.meet.ask('kim@example.com'), null);
  assert.equal(t.meet.ask(SAM), null);
  assert.equal(t.meet.unasked('kim@example.com'), '', 'the window says to connect Google instead');
  assert.equal(t.questions.length, 0);
});

test('Share adds the account, once, and it is never asked about again', async () => {
  const t = make();
  assert.deepEqual(t.meet.accounts(), []);
  const answer = t.meet.ask(TY);
  assert.ok(answer instanceof Promise, 'asked at once');
  assert.deepEqual(t.questions, [{ as: TY, owner: SAM }], 'the question names the account and who the calls are written as');
  assert.deepEqual(t.saves, [], 'nothing is kept before the answer');
  t.choose(true);
  assert.equal(await answer, true);
  assert.deepEqual(t.stored, { owner: SAM, accounts: [TY] }, 'kept beside its owner');
  assert.deepEqual(t.changes, [[TY]], 'and announced');
  assert.deepEqual(t.meet.accounts(), [TY]);
  assert.equal(t.meet.kind(TY), 'approved');
  // The same address again, also in another letter case: no question.
  assert.equal(t.meet.ask(TY), null);
  assert.equal(t.meet.ask('TY@Volt.Example'), null);
  assert.equal(t.questions.length, 1);
  assert.equal(t.saves.length, 1);
  // It survives the settings file: a new run of the app reads the same list.
  const next = make({ stored: JSON.parse(JSON.stringify(t.stored)) });
  assert.deepEqual(next.meet.accounts(), [TY]);
  assert.equal(next.meet.ask(TY), null);
});

test('an address in another letter case is the same account', async () => {
  const t = make();
  assert.equal(await t.link('Ty@Volt.Example', true), true);
  assert.deepEqual(t.questions, [{ as: TY, owner: SAM }], 'asked about in lower case');
  assert.deepEqual(t.stored.accounts, [TY]);
  assert.equal(await t.link('TY@VOLT.EXAMPLE', true), null);
  assert.deepEqual(t.stored.accounts, [TY], 'listed once');
});

test('the connected account is never asked about and never listed', async () => {
  const t = make({ owner: 'Sam@Example.com' });
  for (const own of [SAM, 'Sam@Example.com', 'SAM@EXAMPLE.COM']) {
    assert.equal(t.meet.kind(own), 'own');
    assert.equal(t.meet.ask(own), null);
  }
  assert.equal(t.questions.length, 0);
  assert.deepEqual(t.saves, []);
  // Even a settings file that lists it (edited by hand) does not.
  t.stored = { owner: SAM, accounts: [SAM, TY, 'Sam@Example.com'] };
  assert.deepEqual(t.meet.accounts(), [TY]);
  // An approved account that becomes the connected one: its old owner's list goes (see below), and it is not in the new one.
  await t.link('kim@example.com', true);
  t.owner = 'kim@example.com';
  assert.equal(t.meet.kind('kim@example.com'), 'own');
  assert.deepEqual(t.meet.accounts(), []);
});

test('no address, or one that is not an address, asks nothing', () => {
  const t = make();
  for (const bad of ['', undefined, null, 42, {}, 'ty', 'ty@', '@volt.example', 'ty@volt', 'ty @volt.example', 'ty@volt.example\r\nBcc: x@evil.co', '<ty@volt.example>', "o'brien@volt.example"]) {
    assert.equal(t.meet.kind(bad), 'none', JSON.stringify(bad));
    assert.equal(t.meet.trusts(bad), false);
    assert.equal(t.meet.ask(bad), null);
  }
  assert.equal(t.questions.length, 0);
  assert.deepEqual(t.saves, []);
});

test('Don\'t share adds nothing, and a later link asks again', async () => {
  const t = make();
  assert.equal(await t.link(TY, false), false);
  assert.deepEqual(t.saves, []);
  assert.deepEqual(t.changes, []);
  assert.deepEqual(t.meet.accounts(), []);
  assert.equal(t.meet.kind(TY), 'ask');
  assert.equal(await t.link(TY, false), false, 'asked again');
  assert.equal(t.questions.length, 2);
  assert.equal(await t.link(TY, true), true, 'and may be shared then');
  assert.equal(t.questions.length, 3);
  assert.deepEqual(t.meet.accounts(), [TY]);
});

test('only Share counts as a yes', async () => {
  for (const reply of [undefined, null, 0, 1, 'yes', 'Share', {}, { response: 0 }]) {
    const t = make();
    assert.equal(await t.link(TY, reply), false, JSON.stringify(reply));
    assert.deepEqual(t.saves, []);
  }
  // A question that could not be shown is not a yes either.
  const store = { saves: 0 };
  const broken = new MeetAccounts({ load: () => null, save: () => { store.saves += 1; }, owner: () => SAM, confirm: () => { throw new Error('no window'); } });
  assert.equal(await broken.ask(TY), false);
  const rejected = new MeetAccounts({ load: () => null, save: () => { store.saves += 1; }, owner: () => SAM, confirm: () => Promise.reject(new Error('closed')) });
  assert.equal(await rejected.ask(TY), false);
  assert.equal(store.saves, 0);
  assert.equal(await rejected.ask(TY), false, 'and the next link can ask again');
});

test('two links for one account while the question is open ask once', async () => {
  const t = make();
  assert.equal(t.meet.asking, '');
  const first = t.meet.ask(TY);
  // main.js brings this question forward when the same account's link comes again (asking is that account).
  assert.equal(t.meet.asking, TY);
  assert.equal(t.meet.unasked(TY), '', 'its question is on screen: nothing to explain');
  assert.equal(t.meet.ask(TY), null, 'merged into the open question');
  assert.equal(t.meet.ask('Ty@Volt.Example'), null);
  assert.equal(t.questions.length, 1);
  t.choose(true);
  assert.equal(await first, true);
  assert.equal(t.meet.asking, '', 'nothing is on screen once it is answered');
  assert.deepEqual(t.stored.accounts, [TY]);
  assert.equal(t.saves.length, 1);
  assert.equal(t.open.length, 0, 'no second question waits behind it');
  assert.equal(t.meet.ask(TY), null, 'and it is approved now');
});

test('a link for another account while a question is open is not asked about', async () => {
  const t = make();
  const first = t.meet.ask(TY);
  assert.equal(t.meet.unasked('kim@example.com'), 'open', 'the window says another question is open');
  assert.equal(t.meet.ask('kim@example.com'), null);
  assert.equal(t.meet.asking, TY, 'the open question is still the first one');
  assert.equal(t.questions.length, 1, 'one question at a time');
  t.choose(false);
  assert.equal(await first, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(t.questions.length, 1, 'nor when the first one closes: it was not kept waiting');
  assert.equal(t.meet.kind('kim@example.com'), 'ask');
  assert.equal(t.meet.unasked('kim@example.com'), '', 'with nothing open it is asked');
  // A new link for it, once nothing is open, asks.
  assert.equal(await t.link('kim@example.com', true), true);
  assert.deepEqual(t.questions.map((q) => q.as), [TY, 'kim@example.com']);
  assert.deepEqual(t.meet.accounts(), ['kim@example.com']);
});

test('at most five different addresses are asked about in one run of the app', async () => {
  assert.equal(MAX_ASKED, 5);
  const t = make();
  for (let i = 1; i <= 5; i++) assert.equal(await t.link(`page${i}@evil.example`, false), false);
  assert.equal(t.questions.length, 5);
  assert.equal(t.meet.unasked('page6@evil.example'), 'many', 'the window says why');
  assert.equal(t.meet.unasked(TY), 'many');
  assert.equal(t.meet.ask('page6@evil.example'), null, 'a sixth address is not asked about');
  assert.equal(t.meet.ask(TY), null, 'whoever it is');
  assert.equal(t.meet.kind(TY), 'ask', 'it still is not approved');
  assert.equal(t.questions.length, 5);
  assert.equal(t.meet.unasked('page3@evil.example'), '', 'one asked about before is asked again');
  // One already asked about can be asked about again (a person who chose Don't share by mistake).
  assert.equal(await t.link('page3@evil.example', true), true);
  assert.equal(t.questions.length, 6);
  assert.deepEqual(t.meet.accounts(), ['page3@evil.example']);
  // The next run of the app starts counting again.
  const next = make({ stored: t.stored });
  assert.equal(await next.link(TY, true), true);
  assert.deepEqual(next.meet.accounts(), ['page3@evil.example', TY]);
});

test('why an account is not asked about is one word, never the address', async () => {
  const t = make({ maxAsked: 2 });
  const words = new Set();
  const look = () => { for (const a of [TY, 'kim@example.com', 'page9@evil.example', SAM, '', 'not an address']) words.add(t.meet.unasked(a)); };
  look(); // nothing open
  const open = t.meet.ask(TY);
  look(); // a question open
  t.choose(false);
  await open;
  await t.link('kim@example.com', false);
  look(); // as many asked as may be
  assert.deepEqual([...words].sort(), ['', 'many', 'open']);
  assert.equal(t.meet.ask('page9@evil.example'), null);
  assert.deepEqual(t.questions.map((q) => q.as), [TY, 'kim@example.com'], 'unasked() itself asks nothing and counts nothing');
});

test('a corrupt settings file never yields an account', async () => {
  for (const stored of ['garbage', 42, [], { owner: SAM, accounts: { 0: TY } }, { owner: SAM, accounts: [[TY], { email: TY }, 'x'] }, { owner: null, accounts: [TY] }]) {
    const t = make({ stored });
    assert.deepEqual(t.meet.accounts(), [], JSON.stringify(stored));
    assert.equal(t.meet.kind(TY), 'ask', 'so the person is asked');
  }
  // 500 entries: the newest ten count, and approving one more keeps ten.
  const many = Array.from({ length: 500 }, (_, i) => `a${i}@example.com`);
  const t = make({ stored: { owner: SAM, accounts: many } });
  assert.deepEqual(t.meet.accounts(), many.slice(-10));
  assert.equal(await t.link(TY, true), true);
  assert.deepEqual(t.stored.accounts, [...many.slice(-9), TY]);
  assert.equal(t.stored.accounts.length, MAX_ACCOUNTS);
});

test('a different Google account connecting clears the list; Disconnect keeps it', async () => {
  const t = make();
  await t.link(TY, true);
  t.saves.length = 0;
  t.changes.length = 0;
  // Disconnect: kept, for when the same account connects again.
  t.owner = '';
  assert.equal(await t.meet.ownerChanged(), false);
  assert.deepEqual(t.saves, []);
  assert.deepEqual(t.meet.accounts(), [TY]);
  assert.deepEqual(t.stored, { owner: SAM, accounts: [TY] });
  // The same account again, in another letter case: still there.
  t.owner = 'Sam@Example.com';
  assert.equal(await t.meet.ownerChanged(), false);
  assert.deepEqual(t.meet.accounts(), [TY]);
  assert.equal(t.meet.kind(TY), 'approved');
  assert.deepEqual(t.changes, []);
  // Another Google account: its calls were never approved for anyone.
  t.owner = 'work@corp.example';
  assert.deepEqual(t.meet.accounts(), [], 'not counted even before the store is rewritten');
  assert.equal(t.meet.kind(TY), 'ask');
  assert.equal(await t.meet.ownerChanged(), true);
  assert.deepEqual(t.stored, { owner: 'work@corp.example', accounts: [] });
  assert.deepEqual(t.changes, [[]]);
  // Back to the first account: the list does not come back.
  t.owner = SAM;
  assert.equal(await t.meet.ownerChanged(), true);
  assert.deepEqual(t.meet.accounts(), []);
  assert.equal(t.meet.kind(TY), 'ask');
  assert.deepEqual(t.changes, [[]], 'nothing to announce: it was empty already');
});

test('an answer only counts while the account the question named is still connected', async () => {
  const t = make();
  const answer = t.meet.ask(TY);
  t.owner = 'work@corp.example'; // Google's account changed while the question was open
  t.choose(true);
  assert.equal(await answer, false);
  assert.deepEqual(t.saves, []);
  const gone = make();
  const second = gone.meet.ask(TY);
  gone.owner = ''; // disconnected meanwhile
  gone.choose(true);
  assert.equal(await second, false);
  assert.deepEqual(gone.saves, []);
});

test('an account is not approved when it could not be saved', async () => {
  const changes = [];
  const meet = new MeetAccounts({
    load: () => null,
    save: async () => { throw new Error('disk full'); },
    owner: () => SAM,
    confirm: async () => true,
    onChange: (list) => changes.push(list),
  });
  assert.equal(await meet.ask(TY), false);
  assert.deepEqual(changes, []);
  assert.deepEqual(meet.accounts(), []);
});

test('Stop sharing takes an account off the list', async () => {
  const t = make({ stored: { owner: SAM, accounts: [TY, 'kim@example.com'] } });
  assert.deepEqual(await t.meet.forget('nobody@example.com'), [TY, 'kim@example.com']);
  assert.deepEqual(await t.meet.forget(''), [TY, 'kim@example.com']);
  assert.deepEqual(await t.meet.forget(undefined), [TY, 'kim@example.com']);
  assert.deepEqual(t.saves, [], 'nothing changed: nothing written');
  assert.deepEqual(await t.meet.forget('TY@Volt.Example'), ['kim@example.com'], 'in any letter case');
  assert.deepEqual(t.stored, { owner: SAM, accounts: ['kim@example.com'] });
  assert.deepEqual(t.changes, [['kim@example.com']]);
  assert.equal(t.meet.kind(TY), 'ask', 'a later link for it asks again');
  assert.equal(t.meet.trusts(TY), false);
  // While disconnected the list can still be read and shortened.
  t.owner = '';
  assert.deepEqual(await t.meet.forget('kim@example.com'), []);
  assert.deepEqual(t.stored, { owner: SAM, accounts: [] });
  assert.deepEqual(t.changes, [['kim@example.com'], []]);
});

test('the list holds ten accounts: one more replaces the oldest', async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `mine${i}@example.com`);
  const t = make({ stored: { owner: SAM, accounts: ten } });
  assert.equal(await t.link(TY, true), true);
  assert.deepEqual(t.stored.accounts, [...ten.slice(1), TY]);
  assert.equal(t.meet.kind('mine0@example.com'), 'ask');
});

test('the question says what is known, and Share is never the default', () => {
  const q = shareQuestion({ as: TY, owner: SAM });
  assert.equal(q.message, `Share your calls with ${TY}?`);
  assert.deepEqual(q.buttons, ['Share', "Don't share"]);
  assert.equal(q.defaultId, 1, 'Enter means Don\'t share');
  assert.equal(q.cancelId, 1, 'Esc and closing the box mean Don\'t share');
  assert.equal(q.noLink, true);
  const lines = q.detail.split('\n');
  assert.equal(lines[0], TY, 'the address on a line of its own');
  assert.match(q.detail, /A Start listening link asked/);
  assert.doesNotMatch(q.detail, /Meet asked|Google asked|Google Meet wants/i, 'the app cannot know who made the link');
  assert.ok(q.detail.includes(`writes your calls into Google Docs as ${SAM}`));
  assert.ok(q.detail.includes(`Share gives ${TY} edit access to the call that is on and to every call from now on, so it can open them in Google Meet.`));
  assert.match(q.detail, /No email is sent\./);
  assert.match(q.detail, /Only choose Share if this account is yours\./);
  assert.match(q.detail, /in Smile & Wave, under Google Meet add-on\./);
  assert.doesNotMatch(`${q.message}${q.detail}`, /\u2014/, 'no em dashes in words people read');
});

test('the test answer to the question is only honoured in a test profile', () => {
  assert.equal(confirmSeam({}), null);
  assert.equal(confirmSeam(), null);
  assert.equal(confirmSeam({ SAW_MEET_CONFIRM: TY }), null, 'left in a real environment it must do nothing');
  assert.equal(confirmSeam({ SAW_MEET_CONFIRM: TY, SAW_USER_DATA: '' }), null);
  assert.equal(confirmSeam({ SAW_USER_DATA: '/tmp/profile' }), null, 'a test profile with no answer set still asks');
  const answer = confirmSeam({ SAW_USER_DATA: '/tmp/profile', SAW_MEET_CONFIRM: ` ${TY}, Kim@Example.com ,` });
  assert.equal(answer(TY), true);
  assert.equal(answer('kim@example.com'), true);
  assert.equal(answer('other@example.com'), false, 'anything else: Don\'t share');
  assert.equal(answer(''), false);
  const none = confirmSeam({ SAW_USER_DATA: '/tmp/profile', SAW_MEET_CONFIRM: '' });
  assert.equal(none(TY), false, 'an empty list answers Don\'t share to everyone, without a dialog');
});
