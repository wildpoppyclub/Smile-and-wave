// "Ask the map": a bar above the map views where anyone on the call types what
// the live map should do ("add a value stream for onboarding", "merge these
// two capabilities"). The request goes to whoever runs the map: this device's
// own map (the host), or the host's through the shared call (a follower). The
// map's live state carries each request back with how it went.

import { h, plain } from './dom.js';

const STATUS = {
  sending: 'Sending…',
  queued: 'Waiting',
  working: 'Working on it…',
  done: 'Done',
  failed: 'Didn’t work',
};

/**
 * @param {object} o
 * @param {(text: string) => Promise<{ok: boolean, id?: string, who?: string, error?: string}>} o.send
 */
export function createAskBar({ send, always = false }) {
  const $ = (id) => document.getElementById(id);
  const form = $('askForm');
  const input = $('askInput');
  const button = $('askSend');
  const note = $('askNote');
  const list = $('askList');
  const st = { enabled: false, why: '', asks: [], mine: [], error: '', busy: false };

  function paint() {
    input.disabled = !st.enabled;
    button.disabled = !st.enabled || st.busy;
    input.placeholder = st.enabled ? 'Ask the map: “add a value stream for onboarding”' : st.why;
    note.textContent = st.error;
    note.hidden = !st.error;
    // The map's own list, with what this page sent that it doesn't show yet.
    const known = new Set(st.asks.map((a) => a.id));
    st.mine = st.mine.filter((a) => !known.has(a.id));
    const all = [...st.asks, ...st.mine].sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-4);
    list.hidden = !all.length;
    list.replaceChildren(...all.map((a) => h('li', { class: `ask-item is-${a.status}` },
      h('span', { class: 'ask-who' }, plain(a.who || 'Someone')),
      h('span', { class: 'ask-text' }, plain(a.text)),
      h('span', { class: 'ask-status', title: a.note || '' }, STATUS[a.status] || a.status, a.status === 'failed' && a.note ? `: ${a.note}` : a.status === 'done' && a.note ? ` · ${a.note}` : ''))));
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.replace(/\s+/g, ' ').trim();
    if (!text || !st.enabled || st.busy) return;
    st.busy = true;
    st.error = '';
    paint();
    try {
      const r = await send(text);
      if (r?.ok) {
        input.value = '';
        if (r.id) st.mine.push({ id: r.id, who: r.who || 'You', text, at: Date.now(), status: 'sending', note: '' });
      } else {
        st.error = r?.error || 'Couldn’t ask the map. Try again.';
      }
    } catch (err) {
      st.error = `Couldn’t ask the map: ${err?.message || err}`;
    } finally {
      st.busy = false;
      paint();
      if (!st.error) input.focus();
    }
  });

  return {
    /**
     * @param {object} o
     * @param {object|null} o.live      the map's live state (asks: how requests went)
     * @param {object|null} o.callView  the call shown
     * @param {boolean} o.following     someone else's call
     */
    update({ live, callView, following }) {
      const callLive = callView && (callView.state === 'live' || callView.state === 'paused');
      const mapLive = live && live.state && live.state !== 'ended' && (!callView?.discussionId || !live.discussionId || live.discussionId === callView.discussionId);
      // Smile & Wave Map: the map can be asked between calls too (the app answers it then).
      st.enabled = always || Boolean(callLive && mapLive);
      st.why = always ? '' : !callLive
        ? 'Ask the map while a call is live'
        : !mapLive
          ? (following ? 'The host’s enterprise map isn’t on' : 'Turn on the enterprise map to ask it')
          : '';
      st.asks = Array.isArray(live?.asks) ? live.asks : [];
      if (!st.enabled) st.error = '';
      paint();
    },
  };
}
