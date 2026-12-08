// "Soften my voice for others": what you say is rewritten and spoken into the
// call in place of your microphone (Google Meet in Chrome). Shared pieces.

export const VOICE_OUT_PORT = 'saw-voice-out';

/**
 * Settings for the pipeline that softens your own voice. It must make real
 * audio it can send into the call, so Chrome's built-in voices (which only
 * play on your speakers) are replaced by Deepgram's (your Deepgram key), unless
 * ElevenLabs is set up.
 */
export function voiceOutSettings(s) {
  const eleven = s.ttsProvider === 'elevenlabs' && Boolean(s.elevenlabsApiKey);
  return {
    ...s,
    speak: true,
    ttsProvider: eleven ? 'elevenlabs' : 'deepgram',
    voicePerSpeaker: false,
    diarize: false,
    originalVolume: 0,
  };
}

/** Why the softened voice can't start, or '' when it can. */
export function voiceOutProblem(s, pageUrl = '') {
  if (!s?.voiceOut) return 'off';
  if (!s.deepgramApiKey) return 'Add your Deepgram key in Settings: it hears you and speaks for you.';
  if (pageUrl && !/^https:\/\/meet\.google\.com\//.test(pageUrl)) return 'Softening your own voice works in Google Meet only, for now.';
  return '';
}

/** 16-bit PCM (ArrayBuffer) as base64, for extension messages (JSON only). */
export function pcmToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
