// Direct chrome.tts helpers for extension pages that have the API (options page).
// The offscreen document cannot use chrome.tts; it goes through the service worker.

export function speakWithChrome(text, voice = {}) {
  return new Promise((resolve) => {
    const opts = {
      enqueue: true,
      rate: Math.min(2, Math.max(0.5, voice.rate ?? 1)),
      pitch: Math.min(1.5, Math.max(0.5, voice.pitch ?? 1)),
      onEvent: (ev) => {
        if (['end', 'interrupted', 'cancelled', 'error'].includes(ev.type)) resolve(ev.type);
      },
    };
    if (voice.voiceName) opts.voiceName = voice.voiceName;
    if (voice.lang) opts.lang = voice.lang;
    try {
      chrome.tts.speak(text, opts, () => {
        if (chrome.runtime.lastError) resolve('error');
      });
    } catch {
      resolve('error');
    }
    setTimeout(() => resolve('timeout'), 6000 + text.length * 130);
  });
}

export function stopChromeSpeech() {
  try {
    chrome.tts.stop();
  } catch {
    /* ignore */
  }
}

export async function listChromeVoices() {
  try {
    const voices = await chrome.tts.getVoices();
    return (voices || []).filter((v) => v.voiceName);
  } catch {
    return [];
  }
}
