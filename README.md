<img src="extension/icons/icon128.png" alt="" width="72">

# Smile & Wave

A Chrome extension and a desktop app that listen to the other side of your call and re-voice it in calm, polite language, in real time.

It is built for the people who have to take the call: account managers, support and delivery staff dealing with clients who are stressed, demanding or abusive. The client still says what they say. You hear the substance (requests, deadlines, numbers, consequences) without the insults, swearing, sarcasm and shouting.

![Smile & Wave captions on a call](docs/call-overlay.png)

There are two ways to run it, with the same engine and the same settings:

- **[Chrome extension](#install-the-chrome-extension)** for calls in the browser: Google Meet, or Zoom, Teams and Webex on the web.
- **[Desktop app](#desktop-app-zoom-teams-and-any-other-call-app)** for Windows (a one-click installer), macOS and Linux: any call app on your computer, including the Zoom and Teams apps.

## What it does

- **Hears the call**: the call tab's audio in Chrome (Google Meet, Zoom, Microsoft Teams and Webex in the browser, or any other web call app), or, with the desktop app, any call app on your computer through a virtual audio cable.
- **Transcribes it live** with Deepgram Nova-3, labelling different speakers.
- **Rewrites each line with Claude** into calm, courteous language, keeping every request, fact, number, date, name and consequence. If a client threatens legal action, you are still told, just calmly.
- **Speaks the polite version to you** in a mellow voice, sentence by sentence as it is written: ElevenLabs (the most natural), Deepgram Aura-2 or Chrome's built-in voices. You hear only the polite voice: the real call audio is off unless you turn it up.
- **Reads the tone of voice**: loudness, pitch and pace feed a "vocal heat" estimate that is shown to Claude and drives the mood meter. You hear a calm voice whatever the original intonation was.
- **Shows polite captions** in a floating panel on the call page (in the desktop app, a small window that stays above your call), with a per-line hostility rating and a mood meter, so you know when things are heated even though the words are softened.
- **Keeps the original one click away.** Each caption has an "Original" link, hidden until you click it, for when you need the exact wording.
- **Optionally softens faces** (Chrome extension): blurs and desaturates the video tiles always, or only when the mood gets heated.
- **Writes live notes into a shared Google Doc** (Chrome extension) as the call happens: the polite transcript, plus an AI notes block at the top (summary, decisions, action items, open questions, mood) that keeps itself up to date. Everyone you share it with edits it live in Google Docs, and a colleague's Smile & Wave can write into the same doc.
- **Exports** a plain-text transcript (what was said next to what you heard, e.g. for your manager) and an `.odt` file of the notes and transcript for LibreOffice or Word.

It doesn't wait for the speaker to stop: each sentence is rewritten as soon as it is finished, by the fastest Claude model with thinking off, and the voice starts with the first sentence of the rewrite. If speech piles up faster than it can be spoken, older lines are shown but not voiced.

## How it works

```
call tab audio ──► offscreen document (Web Audio)
                    ├─► real call audio (off unless you turn it up) ──────► your headphones
                    └─► 16 kHz PCM + loudness/pitch ─► Deepgram (live STT)
                                                          │ utterances
                                                          ▼
                                     Claude: streamed polite rewrite + hostility rating
                                                          │ sentence by sentence
                                     ┌────────────────────┴───────────────┐
                                     ▼                                    ▼
                          voice (Chrome / Aura-2 / ElevenLabs)   captions overlay on the call page
```

- `chrome.tabCapture` + an offscreen document hold the tab's audio stream. Capturing a tab mutes it, so you hear only the polite voice, plus the original at the volume you choose (off by default).
- An AudioWorklet converts the audio to 16 kHz PCM for Deepgram's streaming WebSocket and measures level and pitch every 32 ms.
- A line goes to Claude as soon as a sentence is finished, or at a pause (Deepgram's `speech_final` and `UtteranceEnd`), whichever comes first. Short acknowledgements ("yeah", "okay") skip Claude entirely.
- Claude is called through the official Anthropic SDK with streaming, a cached system prompt and the last few lines as context. The default model, Claude Haiku 5.5, runs with thinking off so the reply starts straight away, and the connections to Claude and the voice service are kept warm during a call. The reply starts with a hostility rating (`[8] ...`) followed by the rewrite, which goes to the voice one sentence at a time.
- If Claude is unreachable, rate-limited or declines a line, a built-in rule-based softener takes over for that line, so you never get the raw abuse instead.
- The desktop app is an [Electron](https://www.electronjs.org/) shell around the same code. It runs the extension's pipeline, settings page and caption panel unchanged, but reads the call from an audio input (the virtual cable) instead of a tab, and plays the result to the output you choose.
- With live notes on, finished lines are also batched into the Google Doc every second or so, and every few lines Claude refreshes the AI notes block. Every write sends the revision it was based on (`writeControl.targetRevisionId`), so Google merges it with whatever people are typing instead of overwriting them.

## Install the Chrome extension

Chrome or another Chromium browser (Edge, Brave, Arc), version 116 or newer.

1. Download this repository (Code ▸ Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right).
3. Click **Load unpacked** and choose the **`extension`** folder inside the repository.
4. Pin Smile & Wave to the toolbar. The settings page opens on first install.

No build step is needed: the Anthropic SDK is already bundled in `extension/vendor/`. For the Zoom or Teams apps, use the [desktop app](#desktop-app-zoom-teams-and-any-other-call-app) instead.

## Set up your keys

| Service | Needed for | Where to get it |
| --- | --- | --- |
| **Deepgram** (required) | Live transcription of the call | [console.deepgram.com](https://console.deepgram.com/) |
| **Claude** (recommended) | Rewriting. Without it, a basic built-in filter only strips swearing and insults. | [platform.claude.com](https://platform.claude.com/) |
| **ElevenLabs** (optional) | The most natural, mellow voices | [elevenlabs.io](https://elevenlabs.io/app/settings/api-keys) |

Paste them into **Settings ▸ API keys** and press **Test**. (In the desktop app, paste them into the setup checklist in the main window; the sliders icon opens this same settings page.) Saving an ElevenLabs key switches the voice to ElevenLabs and picks the calmest voice in your ElevenLabs account. Then use **Try it**: type something a difficult client might say and press **Rewrite and play**, or **Test with my microphone** and say it out loud. The result shows the hostility rating and how long Claude took.

![Settings](docs/settings.png)

## Use it on a call (Chrome)

1. **Put on headphones.** Otherwise your microphone may pick up the polite voice and the other side will hear it.
2. Join the call in Chrome.
3. Click the Smile & Wave icon and press **Start on this tab** (or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on the call tab).
4. Captions appear on the page; drag the panel by its top bar. The toolbar badge shows **ON**, coloured by mood.
5. **Pause** lets you hear the call as-is (for a colleague you don't need filtered). **Stop**, or closing the tab, ends it.

<img src="docs/popup.png" alt="Popup" width="300">

## Desktop app: Zoom, Teams and any other call app

The Chrome extension can only hear calls inside Chrome. The desktop app hears any call app on your computer: the Zoom and Teams apps, Slack huddles, FaceTime, WhatsApp, a softphone. It runs the same engine with the same settings, and shows the polite captions in a small window that stays above your call.

![The captions window floating above a call](docs/app-captions.png)

<img src="docs/app-main.png" alt="The desktop app's main window" width="320">

### Install it

**Windows:** GitHub builds the installer on every push. Open the repository's **Actions** tab ▸ the latest **Windows installer** run ▸ **Artifacts** ▸ **Smile-and-Wave-Setup** (a zip with the .exe inside; you need to be signed in to GitHub with access to the repository). Then run `Smile-and-Wave-Setup-1.3.0.exe`. It installs in a few seconds for your Windows account, with no administrator prompt, adds Smile & Wave to the Start menu and the desktop, and opens it. Everything the app needs is inside the installer (the engine, its fonts and icons, and the VB-CABLE virtual audio cable), so there is nothing else to download: no Node.js, no browser, no driver. To update, run the new installer over the old version: your keys and settings stay where they are, so there is nothing to enter again. The installer isn't signed with a paid code-signing certificate, so Windows SmartScreen may say *Windows protected your PC*: click **More info** ▸ **Run anyway**. Uninstall it from Settings ▸ Apps like any other app; your keys and settings are kept in `%APPDATA%\Smile & Wave` in case you reinstall.

**Build the installer yourself** on Windows, macOS or Linux, with [Node.js](https://nodejs.org/) (the LTS version):

```sh
git clone https://github.com/wildpoppyclub/Smile-and-wave.git
cd Smile-and-wave
npm install                  # downloads Electron (about 100 MB) the first time
npm run app:dist -- --win    # makes dist-app/Smile-and-Wave-Setup-1.3.0.exe
```

`npm run app:dist` on its own builds for the computer you're on: a `.dmg` on a Mac (Intel and Apple Silicon), an `.AppImage` on Linux. A Mac asks you to confirm an app from an unidentified developer once, in System Settings ▸ Privacy & Security ▸ **Open Anyway**, and to allow microphone access, because macOS counts the virtual cable as a microphone. `npm run app` runs it from source instead.

**The first time it opens**, a short checklist at the top of the main window sets it up:

1. **Transcription key** (required): paste your Deepgram key.
2. **Rewriting key** (recommended): paste your Claude key.
3. **Virtual audio cable**: on Windows, Smile & Wave installs VB-CABLE by itself (see below). On a Mac or Linux it links to the free download for your system. Ticked once the app finds the cable.

You can hide the checklist once the Deepgram key is in. ElevenLabs and everything else are in the settings page (the sliders icon).

### Connect your call app (once)

Smile & Wave listens to a free virtual audio cable. The call app plays the other side into the cable instead of your headphones, so the raw call never reaches your ears; Smile & Wave hears it there and plays the calm version to your headphones. Your microphone is not touched, so the other side hears you normally.

| | Install | In the call app, set the **speaker** to | In Smile & Wave, **Listen to** |
| --- | --- | --- | --- |
| macOS | [BlackHole 2ch](https://existential.audio/blackhole/) | BlackHole 2ch | BlackHole 2ch |
| Windows | [VB-CABLE](https://vb-audio.com/Cable/), installed by Smile & Wave | CABLE Input (VB-Audio Virtual Cable) | CABLE Output |
| Linux | `pactl load-module module-null-sink sink_name=virtual_cable sink_properties=device.description=Virtual_Cable` | Virtual_Cable | Monitor of Virtual_Cable |

**On Windows, Smile & Wave installs the cable for you.** The app carries VB-Audio's official VB-CABLE package (driver pack 46, unchanged). The first time a new version opens and finds no cable, it checks vb-audio.com for a newer package (it downloads one only if there is one, and runs it only if Windows confirms VB-Audio's signature; otherwise it uses its own copy), then runs VB-Audio's setup silently. Windows asks for permission: click **Yes**, and **Install** if it asks about VB-Audio's device software. The CABLE devices usually appear within seconds; if not, the checklist asks you to restart your PC. If you said no, press **Install VB-CABLE** in the checklist. When a newer VB-CABLE comes out, the main window offers to update it. Installing a cable can make it your default speaker or microphone; if that happens, the main window tells you and opens Sound settings so you can pick your headphones and real microphone again.

VB-CABLE is made by VB-Audio Software. The origin of VB-CABLE: [www.vb-cable.com](https://vb-cable.com/). VB-CABLE is donationware, all participations are welcome: [shop.vb-audio.com](https://shop.vb-audio.com/). It is distributed with Smile & Wave as is, under VB-Audio's [licensing terms](https://vb-audio.com/Services/licensing.htm); companies deploying it on many computers should check those terms, as VB-Audio sells licences for that.

On a Mac or Linux the cable is a separate, free, one-time install (see the table).

Set **Play to** to your headphones. Smile & Wave picks the cable and your headphones by itself when it finds them, and the waveform in the main window moves when call audio comes in. The speaker setting is under Settings ▸ Audio in Zoom and Settings ▸ Devices in Teams. For an app without its own speaker setting, such as FaceTime, set your computer's sound output to the cable; Smile & Wave still plays to your headphones (other sounds from your computer will go through it too). **Connect Zoom or Teams** in the app shows these steps for your system. Until a cable is set up, **Listen to** can be your microphone, to try it with your own voice; your voice is never played back to you.

### Use it

1. **Put on headphones.**
2. Press **Start listening**, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> from any app (<kbd>Option</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on a Mac). The captions window appears; drag it by its top bar.
3. **Pause** (in either window, or from the tray icon) lets you hear the call as-is. **Stop** ends it.
4. After the call, save the transcript as **.txt** or **.odt** from the bottom of the main window.

Closing the main window keeps Smile & Wave running in the menu bar (Mac) or system tray (Windows, Linux), so a call carries on. Open the app again to bring the window back, and choose **Quit** from the tray icon to exit. Live notes (Google Docs) and face softening are only in the Chrome extension for now.

## Live notes: a shared Google Doc, written as you talk

Turn a call into a Google Doc that fills itself in while people speak, and that everyone you choose can edit at the same time. (Chrome extension only, for now.)

```
Call notes · meet.google.com · 1 Dec 2026 10:32
AI notes                 ← rewritten by Claude every few lines: summary, decisions,
                           action items, open questions, mood
Your notes               ← free space for people; Smile & Wave never touches it
Live transcript
10:32  Speaker 1  I've mentioned three times now that the invoice is wrong…
         Original: Are you guys completely incompetent? …   (optional)
10:33  Sam        I'll have it corrected by Friday.          (optional: your microphone)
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

- **Model.** **Claude Haiku 5.5** (the default) answers fastest and costs a fraction as much, with thinking off. Claude Sonnet 5.5 is a little slower and a little sharper. Claude Opus 5.5 is the best at reading sarcasm, subtext and messy speech, but it thinks before every line, so replies take longer. Use **Try it** to compare the delay on your own connection. (Updating from 1.2 moves Opus to Haiku once; pick Opus again in Settings ▸ Rewriting ▸ Model if you want it.)
- **Tone.** *Light* removes abuse but keeps their directness. *Polite* (default) is courteous and professional. *Gracious* is warm and patient.
- **Phrasing.** *As them* ("I'd like this fixed by Friday") or *as a summary* ("They'd like this fixed by Friday").
- **Language you hear.** Same as the speaker, or have it translated as well as softened.
- **Extra instructions.** Free text added to the instructions, e.g. product names to keep verbatim.
- **Voice.** *Mellow* (default) speaks a little slower and lower, with softened highs and evened-out loudness, so it is easy to listen to for a whole call; *Natural* and *Bright* are livelier. ElevenLabs sounds the most natural: calm, soft and warm voices are listed first, and you can pick any voice in your account. Deepgram Aura-2 uses your Deepgram key. Chrome's built-in voices are free and need no key. *A different voice for each speaker* helps when several people are on the other side.
- **Real call audio underneath.** Off by default: you hear only the polite voice. Turn it up to keep the real call faintly underneath, so you know who is talking.
- **Pause before a line is sent.** Shorter feels snappier; longer cuts people off less.
- **Your name in the notes.** Labels your own lines (microphone) and your side when you write into a colleague's doc.

## Privacy and consent

- While it is running, the call's audio (the tab, or in the desktop app the input you chose) is streamed to **Deepgram** for transcription, and each transcribed line, with a few previous lines as context, is sent to **Anthropic (Claude)** to be rewritten. With a cloud voice, the polite text is sent to Deepgram or ElevenLabs to be spoken. Nothing is sent anywhere else, and nothing runs when you have not pressed Start.
- API keys are stored in Chrome's local extension storage on your computer, readable only by the extension's own pages (not by websites or the in-page overlay). Messages from the in-page overlay are limited to overlay controls, so a web page can never ask the extension for a key, a Google token or a transcript. The desktop app keeps keys in its own settings file, encrypted with your system keychain (on Linux, when a keyring is available).
- **Live notes** write the transcript and AI notes to a Google Doc in your Drive, shared only with the people you add. The Google access token is held in memory only (never on disk, no refresh token) and expires within an hour; Smile & Wave renews it silently while you are signed in to Google in Chrome. **Disconnect** in Settings revokes it.
- Nothing is written to disk. The transcript lives in Chrome's session memory and is wiped when the browser closes (in the desktop app, in memory until you quit); you can turn it off or clear it in Settings. Files are only written when you export them.
- **Transcribing a call may need the consent of everyone on it, depending on where you and they are.** Check what applies to you and your company's policies before using it.

## Costs

You pay each provider directly, per use. As a rough guide for an hour in which the other side talks a lot (around 400 lines), at list prices in late 2026: Claude Haiku 5.5 (the default) a few cents, Sonnet 5.5 under a dollar, Opus 5.5 on the order of a dollar or two. Live AI notes add roughly the same again (one notes refresh every few lines, re-reading the call so far). Google Docs and Drive are free within their usage limits. *Add my own voice* opens a second Deepgram stream. Deepgram streaming bills per minute of audio, and cloud voices per character spoken; see their pricing pages. Chrome's built-in voices are free.

Claude Opus 5.5 and Sonnet 5.5 requests opt in to Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a line that a safety classifier declines is retried on another model instead of failing. If a line is still declined, the built-in softener handles it.

## Limitations

- The Chrome extension works with calls **in the browser**; it can't hear the Zoom or Teams apps. The desktop app can, through a virtual audio cable.
- Hears what the call plays, which is everyone except you. Speaker labels come from Deepgram's diarization of the mixed audio and can occasionally mix people up.
- There is always a short delay, because a sentence has to be finished before it can be rewritten.
- Faces are softened (blurred and desaturated), not re-rendered with different expressions. Changing facial expressions in real time is on the roadmap below.
- Live notes need the one-time Google setup above. If two people both write the full transcript into the same doc, each line appears twice (each of you hears the other side): usually one scribe is enough.
- The AI notes block is rewritten every few lines, so anything typed inside it is replaced; that is what *Your notes* is for.
- The desktop app has no live notes or face softening yet, and its installers are not signed with paid developer certificates (see [Install it](#install-it)). It needs a virtual audio cable: installed for you on Windows, a separate free install on a Mac or Linux.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Click the Smile & Wave icon while you are on the call tab" | Chrome only lets an extension capture the tab you invoked it on. Switch to the call tab, click the icon, press Start. |
| "Could not connect to Deepgram" | Check the key with **Settings ▸ API keys ▸ Test**, and that your network allows `wss://api.deepgram.com`. |
| Captions say "basic softening" | No Claude key, or Claude failed for that line. The panel shows why. Test the key in Settings. |
| The other side hears the polite voice | Use headphones. |
| You hear nothing | Check **Speak the polite version** is on and the voice works with **Preview voice**. Turn up **Real call audio underneath** to hear the call itself. |
| The delay is too long | Check the model is Claude Haiku 5.5 (Settings ▸ Rewriting ▸ Model) and shorten **Pause before a line is sent**. |
| Google sign-in fails with `redirect_uri_mismatch` | Add `https://ogphehlipkpolmfblokopjiandnojggf.chromiumapp.org/` (with the trailing slash) to the OAuth client's authorized redirect URIs. |
| Desktop app: the waveform stays flat during a call | The call app isn't playing into the cable. Set its speaker to the cable (see [Connect your call app](#connect-your-call-app-once)). |
| Desktop app: you hear the original call at full volume | The call app's speaker is your headphones, or a multi-output device. Set it to the cable only. |
| Desktop app on Windows: "Windows protected your PC" | The installer isn't code-signed yet. Click **More info** ▸ **Run anyway**. |
| Desktop app on Windows: VB-CABLE isn't there | Press **Install VB-CABLE** in the checklist and click **Yes** (and **Install**) when Windows asks. If the CABLE devices still don't show, restart your PC. |
| Desktop app on Windows: no sound at all after installing VB-CABLE | Windows made the cable your default speaker. Click **Open Sound settings** in the main window's warning and choose your headphones or speakers. |
| Desktop app on a Mac: "Could not open BlackHole 2ch" | Allow the microphone for Smile & Wave in System Settings ▸ Privacy & Security ▸ Microphone. |
| "You do not have edit access to that doc" | The doc's owner must share it with your Google account as *Can edit*. |
| "Smile & Wave can only share docs it created" | For a doc you joined, use the Share button in Google Docs itself. |

## Development

```
extension/            the unpacked extension (load this folder)
  background.js       service worker: session lifecycle, message routing, badge, Chrome TTS
  offscreen/          offscreen document that runs the audio pipeline during a call
  content/overlay.js  caption panel injected into the call page (Shadow DOM)
  popup/, options/    toolbar popup and settings page
  ui/                 shared design system: colour tokens and components (base.css), range fill (controls.js),
                      Geist and Geist Mono fonts (SIL Open Font License, licence included)
  lib/                pipeline, Deepgram STT, Claude rewriter, prompt, softener, TTS queue, tone analysis,
                      live notes (google-auth, gdocs, live-doc, notes-composer, mic-scribe) and the .odt writer
  vendor/             bundled @anthropic-ai/sdk (built by `npm run vendor`)
app/                  the desktop app (Electron), reusing extension/ as it is
  main.js             windows, tray, global shortcut, encrypted settings store, API bridge
  cable.js            VB-CABLE install on Windows: the bundled package, or a newer one from vb-audio.com
  vendor/vbcable/     VB-Audio's official VB-CABLE package, unchanged (see its README)
  preload.cjs         the small chrome.* stand-in that the extension's pages need
  renderer/           main window (setup checklist, devices, engine, exports) and the floating captions window
  assets/             tray icons
  build/              installer icons (icon.ico, icon.png), made by `npm run icons`
scripts/              SDK bundling, icon rendering and the desktop installer build
test/unit/            Node unit tests, including the rewriter against a mock streaming server
test/e2e/             Chromium end-to-end test with mocked Deepgram, Anthropic, Google and Meet
test/app/             desktop app end-to-end test, against the same mocks
test/mocks/           mock Anthropic stream and an in-memory Google Doc model that checks every index
```

```sh
npm install           # dev tooling: SDK source, esbuild, ws, Electron, electron-builder
npm run vendor        # rebuild extension/vendor/anthropic-sdk.mjs after an SDK upgrade
npm test              # unit tests
npm run test:e2e      # extension end-to-end test in Chromium (needs Playwright with Chromium, and openssl)
npm run app           # run the desktop app from source
npm run test:app      # desktop app end-to-end test (Playwright and openssl; on Linux, under xvfb-run -a)
npm run app:dist      # build the desktop installer for this computer into dist-app/
npm run app:dist -- --win   # build the Windows installer (.exe) from any OS, no Wine needed
npm run icons         # redraw every icon (extension, app, tray, Windows .ico) from scripts/make-icons.mjs
```

The end-to-end test loads the real, unmodified extension in Chromium and points `meet.google.com`, the Deepgram, Anthropic and ElevenLabs APIs, and Google's sign-in, Docs and Drive endpoints at a local mock server (host-resolver rules plus a throwaway certificate). It captures a fake meeting tab, streams its audio to the mock Deepgram, checks the Claude requests and the voiced sentences, signs in to Google through `chrome.identity`, follows the live doc as it fills in (transcript, originals, AI notes), shares and unshares it, launches a second browser as a colleague who joins the same doc, then checks the overlay, popup, pause/resume, live settings, both exports, stop, the settings page and the microphone scribe. Set `SHOTS=some/dir` to save screenshots, or `HEADED=1` to watch it.

The desktop app test launches the real app with a fake audio input fed from a generated sound file (standing in for the virtual cable), points the Deepgram, Anthropic and ElevenLabs APIs at the same mock server, and checks the captions window, the Claude and mellow ElevenLabs requests, pause and resume from both windows, settings shared live with the settings window, stop and both exports. It then reopens the app on the same user data, as after an update, and checks that every key is kept and that VB-CABLE installs by itself on the first open and not again after that (with `SAW_CABLE_FAKE=1`, which stands in for vb-audio.com and PowerShell). `SAW_APP_BIN=dist-app/linux-unpacked/smile-and-wave npm run test:app` runs it against a packaged build (`npm run app:dist -- --dir` makes one). Mac builds are ad-hoc signed (`"identity": "-"` in the `mac` build settings) so that Apple Silicon Macs run them; signing with a Developer ID instead needs the usual Electron set-up (hardened runtime with the audio-input entitlement, and notarization). Linux builds are named "Smile and Wave", because AppImage doesn't allow "&" in app names. The Windows installer is a per-user, one-click NSIS installer; off Windows, the build reads the uninstaller straight out of a special build of the installer (electron-builder's own route on recent macOS) instead of running it under Wine. With `SHOTS=dir`, the app test also saves screenshots; whole-window shots are cut from a grab of the display (ImageMagick's `import`), so they include the window buttons that the system draws over the title bar.

The interface uses the [Geist](https://vercel.com/font) and Geist Mono typefaces, bundled under the SIL Open Font License 1.1 (`extension/ui/fonts/OFL-Geist.txt`).

The `key` in `manifest.json` only fixes the extension ID for unpacked installs. Remove it before uploading to the Chrome Web Store, which assigns its own ID (then register the store ID's redirect URI with Google).

## Roadmap

- Real-time facial expression softening on the incoming video.
- On-device speech-to-text (Whisper or similar on WebGPU) so audio never leaves the computer.
- Per-person rules ("always filter Dana, never filter Sam").
- Live notes and face softening in the desktop app, and signed installers with automatic updates.
- Live notes without Google: an end-to-end-encrypted room between Smile & Wave instances through a small self-hosted relay (a `bunx`-runnable package), with the shared editor inside the extension, for teams that can't put call notes in Google Drive.
