import test from 'node:test';
import assert from 'node:assert/strict';
import { LISTEN_LINK, LISTEN_SCHEME, buildListenLink, cleanAccount, cleanMeeting, listenLinkFromArgv, parseListenLink } from '../../extension/lib/listen-link.js';
import { LISTEN_LINK as OLD_LISTEN_LINK } from '../../extension/lib/join-link.js';

const BS = String.fromCharCode(92);
const ok = (s, as = '', m = '') => assert.deepEqual(parseListenLink(s), { as, m, dropped: false }, s);
const bare = (s) => assert.deepEqual(parseListenLink(s), { as: '', m: '', dropped: true }, s);
const no = (s) => assert.equal(parseListenLink(s), null, JSON.stringify(s));

test('a listen link, with and without its details', () => {
  assert.equal(LISTEN_SCHEME, 'smileandwave');
  assert.equal(LISTEN_LINK, 'smileandwave://listen');
  assert.equal(OLD_LISTEN_LINK, LISTEN_LINK, 'pages a browser still has cached import it from join-link.js');
  ok('smileandwave://listen');
  ok('smileandwave://listen/');
  ok('smileandwave://listen?');
  ok('SMILEANDWAVE://LISTEN');
  ok('smileandwave://listen?as=ty%40voltcapital.asia&m=abc-defg-hij', 'ty@voltcapital.asia', 'abc-defg-hij');
  ok('smileandwave://listen/?as=ty%40voltcapital.asia&m=abc-defg-hij', 'ty@voltcapital.asia', 'abc-defg-hij');
  ok('SmileAndWave://Listen/?as=Ty%40VoltCapital.Asia&m=ABC-DEFG-HIJ', 'ty@voltcapital.asia', 'abc-defg-hij');
  ok('smileandwave://listen?as=ty@voltcapital.asia', 'ty@voltcapital.asia');
  ok('smileandwave://listen?as=a%2Bb%40x.co', 'a+b@x.co');
  ok('smileandwave://listen?m=abc-defg-hij', '', 'abc-defg-hij');
  ok('smileandwave://listen?m=abc-defg-hij&as=first.last%40mail.example.com', 'first.last@mail.example.com', 'abc-defg-hij');
  ok(`smileandwave://listen?as=${'a'.repeat(64)}%40b.co`, `${'a'.repeat(64)}@b.co`);
  ok('smileandwave://listen?as=x%40xn--p1ai.xn--p1ai', 'x@xn--p1ai.xn--p1ai');
});

test('a listen link with anything odd in its details keeps none of them', () => {
  bare('smileandwave://listen?as=a%40b.co&as=c%40evil.co');
  bare('smileandwave://listen?as=a+b%40x.co'); // "+" is a space
  bare('smileandwave://listen?as=%20a%40b.co');
  bare('smileandwave://listen?as=%00a%40b.co');
  bare('smileandwave://listen?as=a%40b.co%0d%0a');
  bare('smileandwave://listen?as=a%40b.co%0d%0aBcc:evil%40x.co');
  bare('smileandwave://listen?as=%E2%80%AEmoc.live%40x.co'); // a direction override
  bare('smileandwave://listen?as=t%D1%83%40voltcapital.asia'); // a Cyrillic letter
  bare('smileandwave://listen?as=a%40b.co&m=abc-defg-hij&role=owner');
  bare('smileandwave://listen?AS=a%40b.co');
  bare('smileandwave://listen?as=a%40b.co;m=x');
  bare('smileandwave://listen?as=a%40b.co&m=');
  bare('smileandwave://listen?as=');
  bare('smileandwave://listen?as=a%40b');
  bare('smileandwave://listen?as=a%40localhost');
  bare('smileandwave://listen?as=a%40127.0.0.1');
  bare('smileandwave://listen?as=a%40b..co');
  bare('smileandwave://listen?as=.a%40b.co');
  bare('smileandwave://listen?as=a..b%40b.co');
  bare('smileandwave://listen?as=%40b.co');
  bare('smileandwave://listen?as=a%40');
  bare('smileandwave://listen?as=a%40b.co%2Cc%40evil.co');
  bare('smileandwave://listen?as=a%40b.co%40evil.co');
  bare('smileandwave://listen?as=%22a%22%40b.co');
  bare('smileandwave://listen?as=Ty%20%3Cty%40b.co%3E');
  bare('smileandwave://listen?as=a%40-b.co');
  bare('smileandwave://listen?as=a%40b.c0m.1');
  bare('smileandwave://listen?as=x%2540example.com'); // encoded twice
  bare('smileandwave://listen?as=x%40example.com%22%20--inspect=0');
  bare(`smileandwave://listen?as=${'a'.repeat(65)}%40b.co`);
  bare('smileandwave://listen?m=has%20space');
  bare('smileandwave://listen?m=../../x');
  bare('smileandwave://listen?m=spaces/meetTest123');
  bare(`smileandwave://listen?m=${'m'.repeat(65)}`);
  for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) bare(`smileandwave://listen?${key}=1`);
});

test('anything else is not a listen link', () => {
  for (const v of [undefined, null, 0, 42, {}, [], ['smileandwave://listen']]) no(v);
  no('');
  no('listen');
  no('smileandwave:');
  no('smileandwave://');
  no('smileandwave://stop');
  no('smileandwave://listener');
  no('smileandwave://listen-now');
  no('smileandwave://listen.evil.com/x');
  no('smileandwave://listen:8080/');
  no('smileandwave://user:pw@listen/');
  no('smileandwave://user@listen/');
  no('smileandwave://listen@evil/');
  no('smileandwave://listen#frag');
  no('smileandwave://listen#');
  no('smileandwave://listen#as=x%40example.com');
  no('smileandwave://listen/extra');
  no('smileandwave://listen//');
  no('smileandwave://listen%2e');
  no('smileandwave:listen');
  no('smileandwave:/listen');
  no('smileandwave:///listen');
  no(`smileandwave://listen${BS}x`);
  no(`smileandwave://listen${BS}?as=a%40b.co`);
  no('smileandwave://listen\t?as=a%40b.co');
  no('smileandwave://lis\nten');
  no(' smileandwave://listen');
  no('smileandwave://listen ');
  no('"smileandwave://listen"');
  no("'smileandwave://listen'");
  no('smileandwave://listen" --inspect "x');
  no('smileandwave://listen?as=x@example.com --inspect-brk=9229');
  no('https://listen/');
  no('https://example.com/?u=smileandwave://listen');
  no('smileandwavex://listen');
  no('smileandwaves://listen');
  no('xsmileandwave://listen');
  no('--inspect=0');
  no('--url=smileandwave://listen');
  no('--smileandwave://listen');
  no('-smileandwave://listen');
  no('smileandwave://listen?as=t\u0443@voltcapital.asia'); // a raw Cyrillic letter
  no(`smileandwave://listen?as=${'a'.repeat(600)}`);
});

test('the link is picked out of a command line, and nothing else on it is read', () => {
  const exe = 'C:\\Users\\me\\AppData\\Local\\Programs\\smile-and-wave\\Smile & Wave.exe';
  const link = 'smileandwave://listen?as=ty%40voltcapital.asia&m=abc-defg-hij';
  const want = { as: 'ty@voltcapital.asia', m: 'abc-defg-hij', dropped: false };
  assert.deepEqual(listenLinkFromArgv([exe, '--', link]), want, 'a first copy, registered with --');
  assert.deepEqual(listenLinkFromArgv([exe, link]), want, 'a first copy, as 1.6.13 registered it');
  assert.deepEqual(listenLinkFromArgv([exe, '--original-process-start-time=13370000000000000', '--', link]), want, 'handed over by a second copy');
  assert.deepEqual(listenLinkFromArgv([exe, '--inspect=0', '--remote-debugging-port=0', 'C:\\repo', link, '--original-process-start-time=1']), want, 'among a test run’s switches');
  assert.deepEqual(listenLinkFromArgv([exe, '--allow-file-access-from-files', link, '--inspect=0.0.0.0:9229']), want, 'a switch after it is not read');
  assert.deepEqual(listenLinkFromArgv([exe, '--as=evil@example.com', '--', 'smileandwave://listen']), { as: '', m: '', dropped: false }, 'a switch never supplies the details');
  assert.deepEqual(listenLinkFromArgv([exe, '--', 'smileandwave://listen?as=a%40b.co', '--gpu-launcher=calc']), { as: 'a@b.co', m: '', dropped: false });
  assert.deepEqual(listenLinkFromArgv([exe, 7, null, link]), want, 'entries that are not text are skipped');
  assert.equal(listenLinkFromArgv([exe]), null);
  assert.equal(listenLinkFromArgv([exe, '--updated']), null);
  assert.equal(listenLinkFromArgv([exe, '--', 'smileandwave://listen.evil.com/']), null);
  assert.equal(listenLinkFromArgv([exe, `--url=${link}`]), null, 'a link inside a switch is not one');
  assert.equal(listenLinkFromArgv(undefined), null);
  assert.equal(listenLinkFromArgv(link), null, 'a command line is a list');
  assert.deepEqual(listenLinkFromArgv([exe, '--', 'smileandwave://listen?as=a%40b.co', 'smileandwave://listen?as=c%40evil.co']), { as: '', m: '', dropped: true }, 'two links: no details');
  assert.deepEqual(listenLinkFromArgv([exe, '--', 'smileandwave://listen?as=a%40b.co', 'smileandwave://nonsense']), { as: '', m: '', dropped: true }, 'a split link: no details');
});

test('the link is built from cleaned values only', () => {
  assert.equal(buildListenLink(), LISTEN_LINK);
  assert.equal(buildListenLink({}), LISTEN_LINK);
  assert.equal(buildListenLink({ as: 'Ty@VoltCapital.asia', m: 'ABC-defg-hij' }), 'smileandwave://listen?as=ty%40voltcapital.asia&m=abc-defg-hij');
  assert.equal(buildListenLink({ as: ' ty@voltcapital.asia ' }), 'smileandwave://listen?as=ty%40voltcapital.asia', 'spaces around an address are dropped when building');
  assert.equal(buildListenLink({ as: 'a+b@x.co' }), 'smileandwave://listen?as=a%2Bb%40x.co');
  assert.equal(buildListenLink({ m: 'abc-defg-hij' }), 'smileandwave://listen?m=abc-defg-hij');
  assert.equal(buildListenLink({ as: 'evil" --inspect', m: '../x' }), LISTEN_LINK);
  assert.equal(buildListenLink({ as: 'not an address', m: 'spaces/meetTest123' }), LISTEN_LINK);
  assert.equal(buildListenLink({ as: 'a@b.co" --inspect=0', m: 'abc-defg-hij&as=evil@x.com' }), LISTEN_LINK);
  assert.equal(buildListenLink({ as: 42, m: {} }), LISTEN_LINK);
  for (const as of ['ty@voltcapital.asia', 'ty+meet@voltcapital.asia', 'first.last@sub.example.co.uk', 'a_b-c@x-y.io', 'wildpoppyclub@gmail.com']) {
    assert.deepEqual(parseListenLink(buildListenLink({ as, m: 'abc-defg-hij' })), { as, m: 'abc-defg-hij', dropped: false }, as);
  }
});

test('addresses and meeting codes', () => {
  assert.equal(cleanAccount('wildpoppyclub@gmail.com'), 'wildpoppyclub@gmail.com');
  assert.equal(cleanAccount('Ty@WildPoppy.AI'), 'ty@wildpoppy.ai');
  assert.equal(cleanAccount("o'brien@x.co"), '', 'an apostrophe is not accepted: that call is shared by hand');
  for (const bad of ['', null, undefined, 7, 'a', 'a@b', 'a b@c.co', '<a@b.co>', 'a@b.co,c@d.co', `${'a'.repeat(250)}@b.co`]) {
    assert.equal(cleanAccount(bad), '', JSON.stringify(bad));
  }
  assert.equal(cleanAccount(' a@b.co\n'), 'a@b.co', 'space around an address is dropped (a link must carry it exactly, see above)');
  assert.equal(cleanMeeting('abc-defg-hij'), 'abc-defg-hij');
  assert.equal(cleanMeeting('ABC-DEFG-HIJ'), 'abc-defg-hij');
  assert.equal(cleanMeeting('team_standup'), 'team_standup');
  for (const bad of ['', null, 9, '-abc', 'a b', 'spaces/x', 'a'.repeat(65)]) assert.equal(cleanMeeting(bad), '', JSON.stringify(bad));
});

test('1.6.13 still takes the new link (it starts listening and ignores the details)', () => {
  const old = /^smileandwave:\/\/listen(?![\w-])/i; // app/main.js in 1.6.13
  assert.ok(old.test(buildListenLink({ as: 'ty@voltcapital.asia', m: 'abc-defg-hij' })));
  assert.ok(old.test(LISTEN_LINK));
  assert.deepEqual(parseListenLink(OLD_LISTEN_LINK), { as: '', m: '', dropped: false }, 'and the new app takes the old page’s plain link');
});
