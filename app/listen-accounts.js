// Which copy of the app takes smileandwave:// links, and the Google accounts a call is also
// shared with so that the Google Meet add-on can open your calls when it is signed in as another
// of your accounts.
//
// A Start listening link names the account the add-on is signed in as (extension/lib/listen-link.js).
// Any web page can open such a link, so an account only gets onto the list when the person
// chooses Share in a question that the main process raises itself. Pages can read the list and
// take an account off it; nothing a page can call adds one. The list belongs to the Google
// account the app is connected as.
//
// No Electron in here: main.js hands in the store, the question and the connected account (as
// google-signin.js is handed its parts), so the rules are tested with plain Node.

import { cleanAccount } from '../extension/lib/listen-link.js';

export const MAX_ACCOUNTS = 10;
/** How many different addresses are asked about in one run of the app: a page can't keep the question coming. */
export const MAX_ASKED = 5;

/**
 * Whether this copy takes smileandwave:// links: only the installed app. Never a copy run from
 * source, a test profile (SAW_USER_DATA) or a run that says no (SAW_NO_LINK=1): each of those
 * would point the link, for the whole computer, at itself.
 */
export function claimsLink({ packaged = false, env = {} } = {}) {
  return Boolean(packaged) && !env?.SAW_USER_DATA && env?.SAW_NO_LINK !== '1';
}

/** The connected account's address as Google gave it, in lower case ('' when there is none). It never comes from a link. */
function googleAddress(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return s.length <= 254 && /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+$/.test(s) ? s : '';
}

/**
 * A stored list made safe: { owner, accounts }. Only clean addresses in lower case are kept, each
 * once, never the owner's own, and the newest ten. A list with no owner belongs to nobody and is
 * dropped.
 */
export function cleanMeetStore(value) {
  const owner = googleAddress(value?.owner);
  const accounts = [];
  if (owner && Array.isArray(value?.accounts)) {
    for (const v of value.accounts) {
      const a = cleanAccount(v);
      if (a && a !== owner && !accounts.includes(a)) accounts.push(a);
    }
  }
  return { owner, accounts: accounts.slice(-MAX_ACCOUNTS) };
}

/**
 * The question, as dialog.showMessageBox takes it. The address is on a line of its own, so a
 * look-alike is easier to spot. It says a link asked, not Google Meet: the app can't know who
 * made the link. Share is never the default: Enter and Esc both mean Don't share.
 */
export function shareQuestion({ as, owner }) {
  return {
    type: 'question',
    title: 'Smile & Wave',
    message: `Share your calls with ${as}?`,
    detail: [
      as,
      '',
      `A Start listening link asked Smile & Wave to share your calls with this account. Smile & Wave writes your calls into Google Docs as ${owner}.`,
      '',
      `Share gives ${as} edit access to the call that is on and to every call from now on, so it can open them in Google Meet. No email is sent.`,
      '',
      'Only choose Share if this account is yours. You can stop it later in Smile & Wave, under Google Meet add-on.',
    ].join('\n'),
    buttons: ['Share', "Don't share"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/**
 * Tests answer the question without a dialog: SAW_MEET_CONFIRM lists the addresses answered Share
 * (comma-separated; every other one is answered Don't share). Honoured only in a test profile
 * (SAW_USER_DATA): left in a real environment it would approve whatever a link names. Returns
 * null when the person must be asked.
 */
export function confirmSeam(env = {}) {
  if (!env?.SAW_USER_DATA || typeof env.SAW_MEET_CONFIRM !== 'string') return null;
  const yes = env.SAW_MEET_CONFIRM.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return (as) => yes.includes(as);
}

export class MeetAccounts {
  /**
   * @param {object} o
   * @param {() => object|null} o.load the stored { owner, accounts }
   * @param {(value: {owner: string, accounts: string[]}) => Promise<void>|void} o.save
   * @param {(question: {as: string, owner: string}) => Promise<boolean>|boolean} o.confirm ask the person: true only for Share
   * @param {() => string} o.owner the Google address the app is connected as, '' while it is not
   * @param {(accounts: string[]) => void} [o.onChange] the list changed
   */
  constructor({ load, save, confirm, owner, onChange = () => {}, maxAsked = MAX_ASKED }) {
    this.load = load;
    this.save = save;
    this.confirm = confirm;
    this.owner = owner;
    this.onChange = onChange;
    this.maxAsked = maxAsked;
    this.asking = ''; // the account the question on screen is about
    this.asked = new Set(); // every address asked about in this run of the app
  }

  /** The Google address the app is connected as, in lower case ('' while it is not connected). */
  connected() {
    return googleAddress(this.owner());
  }

  /** The stored list as it counts now: another Google account's list counts as empty. */
  store() {
    const stored = cleanMeetStore(this.load());
    const me = this.connected();
    return me && stored.owner !== me ? { owner: me, accounts: [] } : stored;
  }

  /** The approved accounts (never the connected one). */
  accounts() {
    return [...this.store().accounts];
  }

  /**
   * What the account a link names is to this app:
   *   none          no account, or not an address
   *   own           the account the app is connected as: it owns the calls, nothing to share
   *   approved      on the list
   *   disconnected  not on the list, and Google is not connected: nothing is asked
   *   ask           not on the list: the person is asked
   */
  kind(as) {
    const account = cleanAccount(as);
    if (!account) return 'none';
    const me = this.connected();
    if (account === me) return 'own';
    if (this.store().accounts.includes(account)) return 'approved';
    return me ? 'ask' : 'disconnected';
  }

  /** A link is trusted when its account is the connected one or an approved one. */
  trusts(as) {
    const kind = this.kind(as);
    return kind === 'own' || kind === 'approved';
  }

  /**
   * Why an account that needs the question is not asked about now, so the main window can say so
   * (a page that pressed Start listening expects the question): 'open', a question about another
   * account is open; 'many', enough different addresses were asked about in this run. '' when it
   * is asked, its question is already open, or it needs none. A reason, never the address.
   */
  unasked(as) {
    const account = cleanAccount(as);
    if (this.kind(account) !== 'ask') return '';
    if (this.asking) return this.asking === account ? '' : 'open';
    return !this.asked.has(account) && this.asked.size >= this.maxAsked ? 'many' : '';
  }

  /**
   * Put the question for this account on screen, if it may be asked now. Returns a promise of the
   * answer (true: Share was chosen and the account is on the list), or null when nothing is
   * asked: the account needs no question; the same question is already open (this request is
   * answered with it); or it is not asked about now (see unasked()).
   */
  ask(as) {
    const account = cleanAccount(as);
    if (this.kind(account) !== 'ask' || this.asking || this.unasked(account)) return null;
    this.asked.add(account);
    this.asking = account;
    return this.answer(account, this.connected()).finally(() => {
      this.asking = '';
    });
  }

  async answer(account, owner) {
    let share = false;
    try {
      share = (await this.confirm({ as: account, owner })) === true;
    } catch {
      share = false; // a question that could not be shown is not a yes
    }
    // The question named the account the calls are written as: the answer only counts while that one is still connected.
    if (!share || this.connected() !== owner) return false;
    const accounts = [...this.store().accounts.filter((a) => a !== account), account].slice(-MAX_ACCOUNTS);
    try {
      await this.save({ owner, accounts });
    } catch {
      return false;
    }
    this.onChange([...accounts]);
    return true;
  }

  /** Take an account off the list: new calls are no longer shared with it. Returns the list as it is then. */
  async forget(email) {
    const account = cleanAccount(email);
    const { owner, accounts } = this.store();
    if (!account || !accounts.includes(account)) return [...accounts];
    const left = accounts.filter((a) => a !== account);
    await this.save({ owner, accounts: left });
    this.onChange([...left]);
    return left;
  }

  /**
   * Google was connected or disconnected. When a different Google account connects, the list is
   * cleared: its accounts were approved for the other one's calls. Disconnecting keeps it (nothing
   * is shared while disconnected). Returns whether it was cleared.
   */
  async ownerChanged() {
    const me = this.connected();
    const stored = cleanMeetStore(this.load());
    if (!me || !stored.owner || stored.owner === me) return false;
    await this.save({ owner: me, accounts: [] });
    if (stored.accounts.length) this.onChange([]);
    return true;
  }
}
