# Smile & Wave

A Chrome extension that listens to the other side of your video call and re-voices it in calm, polite language, in real time.

It is built for the people who have to take the call: account managers, support and delivery staff dealing with clients who are stressed, demanding or abusive. The client still says what they say. You hear the substance (requests, deadlines, numbers, consequences) without the insults, swearing, sarcasm and shouting.

![Smile & Wave captions on a call](docs/call-overlay.png)

## What it does

- **Captures the call tab's audio** (Google Meet, Zoom, Microsoft Teams and Webex in the browser, or any other web call app).
- **Transcribes it live** with Deepgram Nova-3, labelling different speakers.
- **Rewrites each line with Claude** into calm, courteous language, keeping every request, fact, number, date, name and consequence. If a client threatens legal action, you are still told, just calmly.
- **Speaks the polite version to you** in a gentle voice (Chrome's built-in voices, Deepgram Aura-2 or ElevenLabs), sentence by sentence as it is written. The real call audio stays faintly underneath (adjustable from 0 to 100%).
- **Reads the tone of voice**: loudness, pitch and pace feed a "vocal heat" estimate that is shown to Claude and drives the mood meter. You hear a calm voice whatever the original intonation was.
- **Shows polite captions** in a floating panel on the call page, with a per-line hostility rating and a mood meter, so you know when things are heated even though the words are softened.
- **Keeps the original one click away.** Each caption has an "Original" link, hidden until you click it, for when you need the exact wording.
- **Optionally softens faces**: blurs and desaturates the video tiles always, or only when the mood gets heated.
- **Writes live notes into a shared Google Doc** as the call happens: the polite transcript, plus an AI notes block at the top (summary, decisions, action items, open questions, mood) that keeps itself up to date. Everyone you share it with edits it live in Google Docs, and a colleague's Smile & Wave can write into the same doc.
- **Exports** a plain-text transcript (what was said next to what you heard, e.g. for your manager) and an `.odt` file of the notes and transcript for LibreOffice or Word.

Typical delay: about one to two seconds after the speaker pauses. Long rants are split into chunks so you are never too far behind, and if speech piles up faster than it can be spoken, older lines are shown but not voiced.

## How it works

```
call tab audio ──► offscreen document (Web Audio)
                    ├─► real call audio, turned down ─────────────────────► your headphones
                    └─► 16 kHz PCM + loudness/pitch ─► Deepgram (live STT)
                                                          │ utterances
                                                          ▼
                                     Claude: streamed polite rewrite + hostility rating
                                                          │ sentence by sentence
                                     ┌────────────────────┴───────────────┐
                                     ▼                                    ▼
                          voice (Chrome / Aura-2 / ElevenLabs)   captions overlay on the call page
```

- `chrome.tabCapture` + an offscreen document hold the tab's audio stream. Capturing a tab mutes it, so the extension plays the original back itself, at the volume you choose.
- An AudioWorklet converts the audio to 16 kHz PCM for Deepgram's streaming WebSocket and measures level and pitch every 32 ms.
- Deepgram's pause detection (`speech_final`, `UtteranceEnd`) decides when a line is finished. Short acknowledgements ("yeah", "okay") skip Claude entirely.
- Claude is called through the official Anthropic SDK with streaming, a cached system prompt and the last few lines as context. The reply starts with a hostility rating (`[8] ...`) followed by the rewrite, which goes to the voice one sentence at a time.
- If Claude is unreachable, rate-limited or declines a line, a built-in rule-based softener takes over for that line, so you never get the raw abuse instead.
- With live notes on, finished lines are also batched into the Google Doc every second or so, and every few lines Claude refreshes the AI notes block. Every write sends the revision it was based on (`writeControl.targetRevisionId`), so Google merges it with whatever people are typing instead of overwriting them.

## Install

Chrome or another Chromium browser (Edge, Brave, Arc), version 116 or newer.

1. Download this repository (Code ▸ Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right).
3. Click **Load unpacked** and choose the **`extension`** folder inside the repository.
4. Pin Smile & Wave to the toolbar. The settings page opens on first install.

No build step is needed: the Anthropic SDK is already bundled in `extension/vendor/`.

## Set up your keys

| Service | Needed for | Where to get it |
| --- | --- | --- |
| **Deepgram** (required) | Live transcription of the call | [console.deepgram.com](https://console.deepgram.com/) |
| **Claude** (recommended) | Rewriting. Without it, a basic built-in filter only strips swearing and insults. | [platform.claude.com](https://platform.claude.com/) |
| **ElevenLabs** (optional) | ElevenLabs voices | [elevenlabs.io](https://elevenlabs.io/app/settings/api-keys) |

Paste them into **Settings ▸ Setup** and press **Test**. Then use **Try it**: type something a difficult client might say and press **Rewrite and play**, or **Test with my microphone** and say it out loud. The result shows the hostility rating and how long Claude took.

![Settings](docs/settings.png)

## Use it on a call

1. **Put on headphones.** Otherwise your microphone may pick up the polite voice and the other side will hear it.
2. Join the call in Chrome.
3. Click the Smile & Wave icon and press **Start on this tab** (or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on the call tab).
4. Captions appear on the page; drag the panel by its top bar. The toolbar badge shows **ON**, coloured by mood.
5. **Pause** lets you hear the call as-is (for a colleague you don't need filtered). **Stop**, or closing the tab, ends it.

<img src="docs/popup.png" alt="Popup" width="300">

## Live notes: a shared Google Doc, written as you talk

Turn a call into a Google Doc that fills itself in while people speak, and that everyone you choose can edit at the same time.

```
Call notes · meet.google.com · 1 Dec 2026 10:32
AI notes                 ← rewritten by Claude every few lines: summary, decisions,
                           action items, open questions, mood
Your notes               ← free space for people; Smile & Wave never touches it
Live transcript
10:32  Speaker 1  I've mentioned three times now that the invoice is wrong…
         Original: Are you guys completely incompetent? …   (optional)
10:33  Ty         I'll have it corrected by Friday.          (optional: your microphone)
```

**Use it**
- Popup ▸ **Live notes ▸ Start live doc** during a call, or switch on *Start a live doc every time I press Start* in Settings. The doc is created in your Google Drive; lines from before you started are filled in.
- **Share** it from the popup, one person at a time: *Can edit*, *Can comment* or *Can view*, with or without an email. The × next to a name removes their access. Leave *Include the original wording* off if the doc may go to the client.
- **Two people with Smile & Wave**: share the doc with your colleague, then in their popup choose **Join a doc…** and paste the link. Their lines are labelled with their name (e.g. `Marco · Speaker 1`), and only the doc's owner refreshes the AI notes, so the two never fight over them. One scribe is usually enough: everyone else can simply edit in Google Docs.
- **Add my own voice** (Settings ▸ Live notes) also transcribes your microphone, so the doc has both sides of the conversation. Your words are written as said; they are never rewritten or played back. Click *Allow microphone* once first.
- **LibreOffice**: the popup's **.odt** link downloads the AI notes and transcript as an OpenDocument file. A Google Doc can also be downloaded as `.odt` from Google Docs (File ▸ Download).

**One-time Google setup** (about five minutes, once per team). Google requires every app that writes to Docs to have its own OAuth client:
1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project.
2. Enable the **Google Docs API** and the **Google Drive API**.
3. Set up the consent screen (Google Auth Platform). On Google Workspace choose **Internal**; otherwise **External**, and add your team as test users.
4. Create an OAuth client of type **Web application** and add this **Authorized redirect URI**:
   `https://ogphehlipkpolmfblokopjiandnojggf.chromiumapp.org/`
5. Paste the client ID into **Settings ▸ Live notes** and press **Connect Google**.

The redirect URI is the same for everyone because the extension has a fixed ID (the `key` in `manifest.json`), so colleagues can reuse the same client ID. Smile & Wave asks for two scopes. `documents` lets it edit Google Docs your account can access; that is what allows it to write into a doc a colleague shares with you, and it only ever opens the call docs you start or join. `drive.file` lets it share the docs it created, and gives it no access to your other Drive files.

<img src="docs/live-notes-settings.png" alt="Live notes settings" width="600">

## Settings worth knowing

- **Model.** Claude Opus 5.5 is the default and the most capable at reading sarcasm, subtext and messy speech. **Claude Haiku 5.5 answers fastest and costs a fraction as much**: if the delay feels long, switch to it (Settings ▸ Rewriting ▸ Model). Claude Sonnet 5.5 sits in between. Use **Try it** to compare the delay on your own connection.
- **Tone.** *Light* removes abuse but keeps their directness. *Polite* (default) is courteous and professional. *Gracious* is warm and patient.
- **Phrasing.** *As them* ("I'd like this fixed by Friday") or *as a summary* ("They'd like this fixed by Friday").
- **Language you hear.** Same as the speaker, or have it translated as well as softened.
- **Extra instructions.** Free text added to the instructions, e.g. product names to keep verbatim.
- **Voice.** Chrome's built-in voices are free and need no key. Deepgram Aura-2 uses your Deepgram key. ElevenLabs sounds most natural. *A different voice for each speaker* helps when several people are on the other side.
- **Real call audio underneath.** 0% replaces their voice entirely; the default 10% keeps you aware of who is talking.
- **Pause before a line is sent.** Shorter feels snappier; longer cuts people off less.
- **Your name in the notes.** Labels your own lines (microphone) and your side when you write into a colleague's doc.

## Privacy and consent

- While it is running, the call tab's audio is streamed to **Deepgram** for transcription, and each transcribed line, with a few previous lines as context, is sent to **Anthropic (Claude)** to be rewritten. With a cloud voice, the polite text is sent to Deepgram or ElevenLabs to be spoken. Nothing is sent anywhere else, and nothing runs when you have not pressed Start.
- API keys are stored in Chrome's local extension storage on your computer, readable only by the extension's own pages (not by websites or the in-page overlay). Messages from the in-page overlay are limited to overlay controls, so a web page can never ask the extension for a key, a Google token or a transcript.
- **Live notes** write the transcript and AI notes to a Google Doc in your Drive, shared only with the people you add. The Google access token is held in memory only (never on disk, no refresh token) and expires within an hour; Smile & Wave renews it silently while you are signed in to Google in Chrome. **Disconnect** in Settings revokes it.
- Nothing is written to disk. The transcript lives in Chrome's session memory and is wiped when the browser closes; you can turn it off or clear it in Settings.
- **Transcribing a call may need the consent of everyone on it, depending on where you and they are.** Check what applies to you and your company's policies before using it.

## Costs

You pay each provider directly, per use. As a rough guide for an hour in which the other side talks a lot (around 400 lines), at list prices in late 2026: Claude Opus 5.5 is on the order of a dollar or two, Sonnet 5.5 under a dollar, Haiku 5.5 a few cents. Live AI notes add roughly the same again (one notes refresh every few lines, re-reading the call so far). Google Docs and Drive are free within their usage limits. *Add my own voice* opens a second Deepgram stream. Deepgram streaming bills per minute of audio, and cloud voices per character spoken; see their pricing pages. Chrome's built-in voices are free.

Claude Opus 5.5 and Sonnet 5.5 requests opt in to Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a line that a safety classifier declines is retried on another model instead of failing. If a line is still declined, the built-in softener handles it.

## Limitations

- Works with calls **in the browser**. The Zoom and Teams desktop apps can't be captured by a Chrome extension; join through the browser instead.
- Captures what the tab plays, which is everyone except you. Speaker labels come from Deepgram's diarization of the mixed audio and can occasionally mix people up.
- There is always a short delay, because a line has to be finished before it can be rewritten.
- Faces are softened (blurred and desaturated), not re-rendered with different expressions. Changing facial expressions in real time is on the roadmap below.
- Live notes need the one-time Google setup above. If two people both write the full transcript into the same doc, each line appears twice (each of you hears the other side): usually one scribe is enough.
- The AI notes block is rewritten every few lines, so anything typed inside it is replaced; that is what *Your notes* is for.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Click the Smile & Wave icon while you are on the call tab" | Chrome only lets an extension capture the tab you invoked it on. Switch to the call tab, click the icon, press Start. |
| "Could not connect to Deepgram" | Check the key with **Settings ▸ Setup ▸ Test**, and that your network allows `wss://api.deepgram.com`. |
| Captions say "basic softening" | No Claude key, or Claude failed for that line. The panel shows why. Test the key in Settings. |
| The other side hears the polite voice | Use headphones. |
| You hear nothing | Check **Speak the polite version** is on and the voice works with **Preview voice**. Turn up **Real call audio underneath** to hear the call itself. |
| The delay is too long | Switch the model to Claude Haiku 5.5 and/or shorten **Pause before a line is sent**. |
| Google sign-in fails with `redirect_uri_mismatch` | Add `https://ogphehlipkpolmfblokopjiandnojggf.chromiumapp.org/` (with the trailing slash) to the OAuth client's authorized redirect URIs. |
| "You do not have edit access to that doc" | The doc's owner must share it with your Google account as *Can edit*. |
| "Smile & Wave can only share docs it created" | For a doc you joined, use the Share button in Google Docs itself. |

## Development

```
extension/            the unpacked extension (load this folder)
  background.js       service worker: session lifecycle, message routing, badge, Chrome TTS
  offscreen/          offscreen document that runs the audio pipeline during a call
  content/overlay.js  caption panel injected into the call page (Shadow DOM)
  popup/, options/    toolbar popup and settings page
  lib/                pipeline, Deepgram STT, Claude rewriter, prompt, softener, TTS queue, tone analysis,
                      live notes (google-auth, gdocs, live-doc, notes-composer, mic-scribe) and the .odt writer
  vendor/             bundled @anthropic-ai/sdk (built by `npm run vendor`)
scripts/              SDK bundling and icon rendering
test/unit/            Node unit tests, including the rewriter against a mock streaming server
test/e2e/             Chromium end-to-end test with mocked Deepgram, Anthropic, Google and Meet
test/mocks/           mock Anthropic stream and an in-memory Google Doc model that checks every index
```

```sh
npm install           # dev tooling only: SDK source, esbuild, ws
npm run vendor        # rebuild extension/vendor/anthropic-sdk.mjs after an SDK upgrade
npm test              # unit tests
npm run test:e2e      # end-to-end test in Chromium (needs Playwright with Chromium, and openssl)
```

The end-to-end test loads the real, unmodified extension in Chromium and points `meet.google.com`, the Deepgram, Anthropic and ElevenLabs APIs, and Google's sign-in, Docs and Drive endpoints at a local mock server (host-resolver rules plus a throwaway certificate). It captures a fake meeting tab, streams its audio to the mock Deepgram, checks the Claude requests and the voiced sentences, signs in to Google through `chrome.identity`, follows the live doc as it fills in (transcript, originals, AI notes), shares and unshares it, launches a second browser as a colleague who joins the same doc, then checks the overlay, popup, pause/resume, live settings, both exports, stop, the settings page and the microphone scribe. Set `SHOTS=some/dir` to save screenshots, or `HEADED=1` to watch it.

The `key` in `manifest.json` only fixes the extension ID for unpacked installs. Remove it before uploading to the Chrome Web Store, which assigns its own ID (then register the store ID's redirect URI with Google).

## Roadmap

- Real-time facial expression softening on the incoming video.
- On-device speech-to-text (Whisper or similar on WebGPU) so audio never leaves the computer.
- Per-person rules ("always filter Dana, never filter Sam").
- Live notes without Google: an end-to-end-encrypted room between Smile & Wave instances through a small self-hosted relay (a `bunx`-runnable package), with the shared editor inside the extension, for teams that can't put call notes in Google Drive.
