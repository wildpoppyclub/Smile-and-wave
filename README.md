<img src="extension/icons/icon128.png" alt="" width="72">

# Smile & Wave

A Chrome extension and a desktop app that listen to the other side of your call and re-voice it in calm, polite language, in real time.

It is built for the people who have to take the call: account managers, support and delivery staff dealing with clients who are stressed, demanding or abusive. The client still says what they say. You hear the substance (requests, deadlines, numbers, consequences) without the insults, swearing, sarcasm and shouting.

![Smile & Wave captions on a call](docs/call-overlay.png)

There are two ways to run it, with the same engine and the same settings:

- **[Chrome extension](#install-the-chrome-extension)** for calls in the browser: Google Meet, or Zoom, Teams and Webex on the web.
- **[Desktop app](#desktop-app-zoom-teams-and-any-other-call-app)** for Windows (a one-click installer that keeps itself up to date), macOS and Linux: any call app on your computer, including the Zoom and Teams apps.

**Contents:** [What it does](#what-it-does) · [How it works](#how-it-works) · [Install the Chrome extension](#install-the-chrome-extension) · [Set up your keys](#set-up-your-keys) · [Use it on a call](#use-it-on-a-call-chrome) · [Desktop app](#desktop-app-zoom-teams-and-any-other-call-app) · [Live notes](#live-notes-a-google-doc-written-as-you-talk) · [Enterprise map](#enterprise-map-value-streams-capabilities-and-the-organization-sketched-live) · [Workspace](#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc) · [Join from a browser](#join-from-a-browser-guests-phones) · [Google Meet add-on](#google-meet-add-on) · [Settings](#settings-worth-knowing) · [Privacy](#privacy-and-consent) · [Costs](#costs) · [Limitations](#limitations) · [Troubleshooting](#troubleshooting) · [Development](#development) · [License](#license)

## What it does

- **Hears the call**: the call tab's audio in Chrome (Google Meet, Zoom, Microsoft Teams and Webex in the browser, or any other web call app), or, with the desktop app, any call app on your computer through a virtual audio cable.
- **Transcribes it live** with Deepgram Nova-3, labelling different speakers.
- **Rewrites each line with Claude** into calm, courteous language, keeping every request, fact, number, date, name and consequence. If a client threatens legal action, you are still told, just calmly.
- **Speaks the polite version to you** in a mellow voice, sentence by sentence as it is written: ElevenLabs (the most natural), Deepgram Aura-2 or Chrome's built-in voices. You hear only the polite voice: the real call audio is off unless you turn it up.
- **Reads the tone of voice**: loudness, pitch and pace feed a "vocal heat" estimate that is shown to Claude and drives the mood meter. You hear a calm voice whatever the original intonation was.
- **Shows polite captions** in a floating panel on the call page (in the desktop app, a small window that stays above your call), with a per-line hostility rating and a mood meter, so you know when things are heated even though the words are softened.
- **Keeps the original one click away.** Each caption has an "Original" link, hidden until you click it, for when you need the exact wording.
- **Optionally softens faces** (Chrome extension): blurs and desaturates the video tiles always, or only when the mood gets heated.
- **Transcribes your side too.** The desktop app also writes down what you say, from your real microphone, as *You*: word for word, never rewritten and never played back. (In the Chrome extension: Settings ▸ Live notes ▸ *Add my own voice*.)
- **Writes live notes into a Google Doc** as the call happens, in the desktop app and the Chrome extension: the transcript of both sides, plus an AI notes block at the top (summary, decisions, action items, open questions, mood) that keeps itself up to date. Everyone you share it with edits it live in Google Docs, and with the Chrome extension a colleague's Smile & Wave can write into the same doc.
- **Sketches the enterprise map** while people talk: Claude draws the business being discussed as value streams, business capabilities and an organization map, marks what each call covered, and adds to the same map call after call. See [Enterprise map](#enterprise-map-value-streams-capabilities-and-the-organization-sketched-live).
- **Puts the whole call in one window**, the workspace: AI notes, transcript and the enterprise map side by side, with the Google Doc one click away. Share a call and colleagues follow it live in their own workspace, see who else is there, comment (on the call or on anything on the map) and type notes together, like in a Google Doc. See [The workspace](#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc).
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
- The desktop app is an [Electron](https://www.electronjs.org/) shell around the same code. It runs the extension's pipeline, settings page and caption panel unchanged, but reads the call from an audio input (the virtual cable) instead of a tab, and plays the result to the output you choose. Your own microphone is a second, separate Deepgram stream that only feeds the transcript and the notes.
- With live notes on, finished lines are also batched into the Google Doc, at most one write every 3 seconds, and every few lines Claude refreshes the AI notes block (written at most every 10 seconds). Google allows each person 60 writes a minute across all their docs, so this leaves room for the team notes and the workspace. Every write sends the revision it was based on (`writeControl.targetRevisionId`), so Google merges it with whatever people are typing instead of overwriting them.

## Install the Chrome extension

Chrome or another Chromium browser (Edge, Brave, Arc), version 116 or newer.

Once it is in the Chrome Web Store, install it from there with one click; until then (and for development) load it unpacked. Publishing it: [docs/chrome-web-store.md](docs/chrome-web-store.md). Privacy policy: [docs/privacy.md](docs/privacy.md).

1. Download this repository (Code ▸ Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right).
3. Click **Load unpacked** and choose the **`extension`** folder inside the repository.
4. Pin Smile & Wave to the toolbar. The settings page opens on first install.

No build step is needed: the Anthropic SDK is already bundled in `extension/vendor/`. For the Zoom or Teams apps, use the [desktop app](#desktop-app-zoom-teams-and-any-other-call-app) instead.

**Already have the desktop app?** The extension is inside it, and adding it is optional. Click **Chrome extension** at the bottom of the app's main window: it puts the extension folder in a fixed place (`%APPDATA%\Smile & Wave\Chrome extension` on Windows), copies the folder's path and opens `chrome://extensions` in Chrome. Switch on **Developer mode**, then click **Show folder** in the app and drag the selected *Chrome extension* folder onto Chrome's extensions page (or click **Load unpacked**, paste the path into the *Folder* box and press *Select Folder*). Chrome doesn't let apps add extensions by themselves, except from the Chrome Web Store.

## Set up your keys

| Service | Needed for | Where to get it |
| --- | --- | --- |
| **Deepgram** (required) | Live transcription of the call | [console.deepgram.com](https://console.deepgram.com/) |
| **Claude** (recommended) | Rewriting. Without it, a basic built-in filter only strips swearing and insults. | [platform.claude.com](https://platform.claude.com/) |
| **ElevenLabs** (optional) | The most natural, mellow voices | [elevenlabs.io](https://elevenlabs.io/app/settings/api-keys) |

Paste them into **Settings ▸ API keys** and press **Test**. (In the desktop app, paste them into setup, which opens the first time; the sliders icon opens this same settings page. The desktop app keeps them through updates, so you enter them once.) Saving an ElevenLabs key switches the voice to ElevenLabs and picks the calmest voice in your ElevenLabs account. Then use **Try it**: type something a difficult client might say and press **Rewrite and play**, or **Test with my microphone** and say it out loud. The result shows the hostility rating and how long Claude took.

![Settings](docs/settings.png)

## Use it on a call (Chrome)

1. **Put on headphones.** Otherwise your microphone may pick up the polite voice and the other side will hear it.
2. Join the call in Chrome.
3. Click the Smile & Wave icon and press **Start on this tab** (or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on the call tab).
4. Captions appear on the page; drag the panel by its top bar. The toolbar badge shows **ON**, coloured by mood.
5. **Pause** lets you hear the call as-is (for a colleague you don't need filtered). **Stop**, or closing the tab, ends it.

### Soften your own voice for the others (Google Meet)

Turn on **Soften my voice for others** in the popup (or Settings ▸ Live notes) *before you join* the Meet call. Then, while Smile & Wave runs on the call tab, the others no longer hear your microphone: they hear what you said, rewritten politely by Claude and spoken by Smile & Wave's voice (Deepgram Aura with your Deepgram key, or ElevenLabs if you set it up; Chrome's built-in voices can't be sent into a call). Your lines also go into the live notes, the transcript and the map, as you said them in the map and as they were heard in the notes.

- It works in Google Meet in Chrome. Meet's own microphone picker, mute button and noise cancellation keep working; while you're muted nothing is transcribed or spoken.
- Turned on after you joined: switch the microphone off and on in Meet (⋮ ▸ Settings ▸ Audio), or rejoin, so Meet picks it up. Turning it off, pausing, or stopping Smile & Wave gives Meet your real voice back at once.
- The others hear you about a second or two late (transcribe, rewrite, speak), and while the other side's polite voice is playing, what you say is held back, so headphones are still best.
- Allow the microphone once: Settings ▸ Live notes ▸ *Allow microphone*.

<img src="docs/popup.png" alt="Popup" width="300">

## Desktop app: Zoom, Teams and any other call app

The Chrome extension can only hear calls inside Chrome. The desktop app hears any call app on your computer: the Zoom and Teams apps, Slack huddles, FaceTime, WhatsApp, a softphone. It runs the same engine with the same settings, and shows the polite captions in a small window that stays above your call.

![The captions window floating above a call](docs/app-captions.png)

<img src="docs/app-main.png" alt="The desktop app's main window" width="320">

### Install it

**Windows:** download `Smile-and-Wave-Setup.exe` from the [latest release](https://github.com/wildpoppyclub/Smile-and-wave/releases/latest) and run it; `Smile-and-Wave-Setup-<version>.exe` beside it is the same installer. (GitHub also builds the installer on every push: the repository's **Actions** tab ▸ the latest **Desktop builds** run ▸ **Artifacts** ▸ **Smile-and-Wave-Setup**, a zip with the .exe inside. While the repository is private, you need to be signed in to GitHub with access to it for either.) It installs in a few seconds for your Windows account, with no administrator prompt, adds Smile & Wave to the Start menu and the desktop, and opens it. Everything the app needs is inside the installer (the engine, its fonts and icons, the Chrome extension and the VB-CABLE virtual audio cable), so there is nothing else to download: no Node.js, no browser, no driver. From 1.4.0 on it [updates itself](#updates), and your keys and settings stay where they are, so there is nothing to enter again. (From 1.3.0 or earlier, run the new installer over it once; your keys stay then too.) The installer isn't signed with a paid code-signing certificate, so Windows SmartScreen may say *Windows protected your PC*: click **More info** ▸ **Run anyway**. Uninstall it from Settings ▸ Apps like any other app; your keys and settings are kept in `%APPDATA%\Smile & Wave` in case you reinstall.

**Build the installer yourself** on Windows, macOS or Linux, with [Node.js](https://nodejs.org/) (the LTS version):

```sh
git clone https://github.com/wildpoppyclub/Smile-and-wave.git
cd Smile-and-wave
npm install                  # downloads Electron (about 100 MB) the first time
npm run app:dist -- --win    # makes dist-app/Smile-and-Wave-Setup-<version>.exe (the version in package.json)
```

`npm run app:dist` on its own builds for the computer you're on: a `.dmg` on a Mac (Intel and Apple Silicon), an `.AppImage` on Linux. A Mac asks you to confirm an app from an unidentified developer once, in System Settings ▸ Privacy & Security ▸ **Open Anyway**, and to allow microphone access, because macOS counts the virtual cable as a microphone. `npm run app` runs it from source instead.

**The first time it opens**, setup walks you through these steps, one screen at a time:

1. **Your keys**: paste your Deepgram key (required) and your Claude key (recommended).
2. **Call sound**: the virtual audio cable (on Windows, Smile & Wave installs VB-CABLE by itself, see below; on a Mac or Linux it links to the free download for your system), your call app's speaker, a test sound, and where you hear the polite voice.
3. **Chrome extension** (optional): the [extension](#install-the-chrome-extension) does the same for Google Meet and other calls in Chrome, with no cable.

You can close setup once the Deepgram key is in, and **Setup** at the top of the main window goes through it again. When the app starts, setup opens by itself only if something listening needs is missing: the Deepgram key, or the cable when the cable is how the app hears your calls (you set your call app's speaker to it, or left setup at the cable step) and **Listen to** isn't a microphone you chose. On Windows, its cable screen also opens when Smile & Wave installs VB-CABLE by itself (see below), and at each start while a VB-CABLE it installed is missing. It never comes back for an optional step. When you start a call yourself and Chrome is on this computer without the extension, the Chrome extension steps open once, unless setup has shown them already or you finished it. They are never offered again, whether you went through them, skipped them or closed them. ElevenLabs and everything else are in the settings page (the sliders icon).

### Connect Zoom, Teams and Google (one button)

The **Connect** section of the main window shows what is connected, with one button for whatever isn't yet: **Connect Zoom, Teams & Google**. It

1. installs the virtual audio cable if it's missing (on Windows, see below),
2. opens Google in your browser, so you sign in once for [live notes](#live-notes-a-google-doc-written-as-you-talk), and
3. shows the one setting to change in your call app: its **speaker** goes to the cable.

That last step is yours, once: Zoom, Teams and other call apps don't let another app change their audio settings. Smile & Wave notices when call audio arrives through the cable and ticks *Zoom & Teams* by itself (or press **Done, the speaker is set**). **How**, next to *Zoom & Teams*, shows the steps for your system again.

Smile & Wave listens to a free virtual audio cable. The call app plays the other side into the cable instead of your headphones, so the raw call never reaches your ears; Smile & Wave hears it there and plays the calm version to your headphones.

| | Install | In the call app, set the **speaker** to | In Smile & Wave, **Listen to** |
| --- | --- | --- | --- |
| macOS | [BlackHole 2ch](https://existential.audio/blackhole/) | BlackHole 2ch | BlackHole 2ch |
| Windows | [VB-CABLE](https://vb-audio.com/Cable/), installed by Smile & Wave | CABLE Input (VB-Audio Virtual Cable) | CABLE Output |
| Linux | `pactl load-module module-null-sink sink_name=virtual_cable sink_properties=device.description=Virtual_Cable` | Virtual_Cable | Monitor of Virtual_Cable |

**On Windows, Smile & Wave installs the cable for you.** The app carries VB-Audio's official VB-CABLE package (driver pack 46, unchanged). The first time a new version opens and finds no cable, it checks vb-audio.com for a newer package (it downloads one only if there is one, and runs it only if Windows confirms VB-Audio's signature; otherwise it uses its own copy), then runs VB-Audio's setup silently. Windows asks for permission: click **Yes**, and **Install** if it asks about VB-Audio's device software. The CABLE devices usually appear within seconds; if not, setup asks you to restart your PC. If you said no, press **Install VB-CABLE** in setup (**Setup** at the top of the main window). When a newer VB-CABLE comes out, the main window offers to update it. Installing a cable can make it your default speaker or microphone; if that happens, the main window tells you and opens Sound settings so you can pick your headphones and real microphone again.

VB-CABLE is made by VB-Audio Software. The origin of VB-CABLE: [www.vb-cable.com](https://vb-cable.com/). VB-CABLE is donationware, all participations are welcome: [shop.vb-audio.com](https://shop.vb-audio.com/). It is distributed with Smile & Wave as is, under VB-Audio's [licensing terms](https://vb-audio.com/Services/licensing.htm); companies deploying it on many computers should check those terms, as VB-Audio sells licences for that.

On a Mac or Linux the cable is a separate, free, one-time install (see the table).

**Leave the call app's microphone alone.** In Zoom or Teams, the **Microphone** stays your real microphone (your headset or laptop mic). Don't set it to *CABLE Output*: that is the call's own sound, not you, so the other side would stop hearing you. Smile & Wave hears you by itself: **Audio ▸ Your microphone** in the main window (on by default) writes down what you say as *You*, and its meter moves when you talk. Your words go into the transcript and the notes as you said them; they are never rewritten and never played back to you. Switch it off if you only want the other side.

Set **Play to** to your headphones. Smile & Wave picks the cable, your microphone and your headphones by itself when it finds them, and the waveform in the main window moves when call audio comes in. The speaker setting is under Settings ▸ Audio in Zoom and Settings ▸ Devices in Teams. For an app without its own speaker setting, such as FaceTime, set your computer's sound output to the cable; Smile & Wave still plays to your headphones (other sounds from your computer will go through it too). Until a cable is set up, **Listen to** can be your microphone, to try it with your own voice; your voice is never played back to you.

### Use it

1. **Put on headphones.**
2. Press **Start listening**, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> from any app (<kbd>Option</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on a Mac). In a Google Meet call, **Start listening** in the [Google Meet add-on](#google-meet-add-on) starts it too. The captions window appears; drag it by its top bar.
3. **Pause** (in either window, or from the tray icon) lets you hear the call as-is. **Stop** ends it.
4. With Google connected, the call is written into a new Google Doc as it happens; **Open doc** in the main window opens it.
5. After the call, save the transcript as **.txt** or **.odt** from the bottom of the main window.

Closing the main window keeps Smile & Wave running in the menu bar (Mac) or system tray (Windows, Linux), so a call carries on. Open the app again to bring the window back, and choose **Quit** from the tray icon to exit. Face softening is only in the Chrome extension for now.

### Updates

On Windows, Smile & Wave 1.4.0 and later update themselves. The app checks for a new version 15 seconds after it opens, then every half hour, and when its main window comes to the front after ten minutes without a check. It downloads a new version in the background, and shows **Restart to update** at the top of the main window when it's ready (greyed out during a call; quitting from the tray icon installs it too). It restarts on the new version in a few seconds. Your keys, settings and Google sign-in stay: they live in `%APPDATA%\Smile & Wave`, which updates and uninstalls never touch. Click the version number at the bottom of the main window to check now.

New versions come from this repository's [releases](https://github.com/wildpoppyclub/Smile-and-wave/releases). GitHub Actions publishes one each time the version in `package.json` goes up on the default branch. **The app can only see them while the repository is public**; with a private repository, clicking the version number says *the releases on GitHub aren't public*, and you install new versions by hand, by running the new installer over the old one (keys and settings stay then too). Repository ▸ **Settings** ▸ **General** ▸ *Danger Zone* ▸ **Change visibility** makes it public.

On a Mac or Linux, download the new build and replace the old one; your settings stay.

## Live notes: a Google Doc, written as you talk

Turn a call into a Google Doc that fills itself in while people speak, and that everyone you choose can edit at the same time. It works in the desktop app and in the Chrome extension.

```
Call notes · meet.google.com · 1 Dec 2026 10:32
AI notes                 ← rewritten by Claude every few lines: summary, decisions,
                           action items, open questions, mood
Your notes               ← free space for people; Smile & Wave never touches it
Live transcript
10:32  Speaker 1  I've mentioned three times now that the invoice is wrong…
         Original: Are you guys completely incompetent? …   (optional)
10:33  Sam        I'll have it corrected by Friday.          (your microphone)
```

### In the desktop app

1. Press **Connect Zoom, Teams & Google** (or **Connect** next to *Google Docs*) and sign in to Google in your browser. Once: the app stays signed in, through updates too.
2. Press **Start listening**. A new doc, *Call notes · date and time*, is made in your Google Drive and fills in as people talk: the other side's lines, your own words as *You* (or your name, from Settings), and the AI notes at the top. Anything said before the doc was ready is filled in.
3. **Open doc** in the main window opens it in your browser. Share it with the Share button in Google Docs. When you press Stop, the main window says *Saved in Google Docs*.

*Write each call into a Google Doc* (under *Google Docs* in the Connect section) turns it off without signing out. **Start listening** in the [Google Meet add-on](#google-meet-add-on) turns it on again when the add-on is signed in as the Google account connected here, or as one you approved: the add-on shows a call from its Google Docs. The live notes settings in Settings ▸ Live notes (AI notes, the original wording, your name) apply here too. The desktop app asks Google only for your email address (to show which account is connected) and `drive.file`, which lets it create docs and edit the docs it created, and nothing else in your Drive. Besides each call's docs, it makes one doc of its own there, *Smile & Wave · Google Meet calls*, which tells the [Google Meet add-on](#google-meet-add-on) which call is on. **Disconnect** signs out and revokes that permission.

**Your other Google accounts.** The [Google Meet add-on](#google-meet-add-on) may be signed in as another Google account of yours than the one connected here. When its **Start listening** comes from such an account, Smile & Wave asks whether to share your calls with it (the [Google Meet add-on](#google-meet-add-on) section says when it doesn't). The accounts you chose **Share** for are listed under *Google Meet add-on* in the Connect section, each with **Stop sharing**.

The first time, Connect may ask for a Google client instead: the build you have doesn't have one built in yet. See [Google sign-in (one-time setup)](#google-sign-in-one-time-setup).

### In the Chrome extension

**Use it**
- Popup ▸ **Live notes ▸ Start live doc** during a call, or switch on *Start a live doc every time I press Start* in Settings. The doc is created in your Google Drive; lines from before you started are filled in.
- **Share** it from the popup, one person at a time: *Can edit*, *Can comment* or *Can view*, with or without an email. The × next to a name removes their access. Leave *Include the original wording* off if the doc may go to the client.
- **Two people with Smile & Wave**: share the doc with your colleague, then in their popup choose **Join a doc…** and paste the link. Their lines are labelled with their name (e.g. `Marco · Speaker 1`), and only the doc's owner refreshes the AI notes, so the two never fight over them. One scribe is usually enough: everyone else can simply edit in Google Docs.
- **Add my own voice** (Settings ▸ Live notes) also transcribes your microphone, so the doc has both sides of the conversation. Your words are written as said; they are never rewritten or played back. Click *Allow microphone* once first.
- **LibreOffice**: the popup's **.odt** link downloads the AI notes and transcript as an OpenDocument file. A Google Doc can also be downloaded as `.odt` from Google Docs (File ▸ Download).

**One-time Google setup for the extension** (about five minutes, once per team). Google requires every app that writes to Docs to have its own OAuth client:
1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project (or use the desktop app's, below).
2. Enable the **Google Docs API** and the **Google Drive API**.
3. Set up the consent screen (Google Auth Platform). On Google Workspace choose **Internal**; otherwise **External**, and add your team as test users.
4. Create an OAuth client of type **Web application** and add this **Authorized redirect URI**:
   `https://ogphehlipkpolmfblokopjiandnojggf.chromiumapp.org/`
5. Paste the client ID into **Settings ▸ Live notes** and press **Connect Google**.

The redirect URI is the same for everyone because the extension has a fixed ID (the `key` in `manifest.json`), so colleagues can reuse the same client ID. Smile & Wave asks for two scopes. `documents` lets it edit Google Docs your account can access; that is what allows it to write into a doc a colleague shares with you, and it only ever opens the call docs you start or join. `drive.file` lets it share the docs it created, and gives it no access to your other Drive files.

<img src="docs/live-notes-settings.png" alt="Live notes settings" width="600">

### Google sign-in (one-time setup)

For the desktop app's **Connect Google**. Google requires every app that signs people in to have its own OAuth client. Whoever builds or hands out Smile & Wave sets it up once (free, about five minutes); after that, everyone just presses Connect.

1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project, e.g. *Smile and Wave*.
2. Enable the [Google Docs API](https://console.cloud.google.com/apis/library/docs.googleapis.com) and the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) for it.
3. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) and press **Get started**: app name *Smile & Wave*, your email as the support and contact address, audience **External** (or **Internal** if only people in your Google Workspace will use it). Leave out the logo: a logo needs Google's brand verification.
4. Under [Audience](https://console.cloud.google.com/auth/audience), press **Publish app**, so it is *In production*. While an app is in *Testing*, only the test users you list can sign in, and Google signs them out after 7 days. Smile & Wave asks only for your email address and `drive.file`, which Google classes as non-sensitive, so the app doesn't need Google's verification.
5. Under [Clients](https://console.cloud.google.com/auth/clients), press **Create client**, choose **Desktop app**, give it a name and press **Create**. Copy the **Client ID** and **Client secret** (or download the JSON).
6. Build it in: on GitHub, this repository's **Settings** ▸ **Secrets and variables** ▸ **Actions** ▸ **New repository secret**, add `SAW_GOOGLE_CLIENT_ID` and `SAW_GOOGLE_CLIENT_SECRET`. From the next build on, Connect Google works in every copy, and installed copies get it with their next update. Or skip the secrets and paste the two into the app: when a build has no client, **Connect** asks for one the first time.

A desktop app can't keep a client secret secret (every copy of the app carries it), and Google treats it that way: the sign-in is protected with PKCE instead, happens in your own browser, and hands its one-time code back to the app on `127.0.0.1`. The app keeps the sign-in (a refresh token) encrypted in its settings file, out of reach of its own pages.

## Enterprise map: value streams, capabilities and the organization, sketched live

When a call is about how a business works (a client explaining their operation, a workshop, a discovery call), Smile & Wave can sketch that business while people talk. Every so often Claude reads the new lines and adds what it heard to a map: what the business delivers, what it has to be able to do, and who does it. It starts within seconds of the first words about the business. You don't have to say anything special. Turn it off when the call isn't about a business.

It uses the business architecture terms of the TOGAF Standard, in plain words:

- **Value streams**: how the business delivers something of value to someone, as a row of stages from what starts it (a shipper signs a contract) to what they get (they can book freight).
- **Business capabilities**: what the business must be able to do, such as *Customer Onboarding*, in up to three levels of detail and three tiers: strategic, core and supporting. When people raise a problem with one (*onboarding takes six weeks*), it is marked as a concern, low to high, like a heat map.
- **Organization map**: the business units, teams and roles, and the outside parties (customers, partners, suppliers, regulators), with who serves, supplies, oversees or hands work to whom. It is a network, not an org chart.
- **Cross-maps**: which capabilities each value stream stage relies on, and which units carry out each capability.

What people say, in any words, or plainly imply is marked *stated*. What Claude adds only so the sketch hangs together (a parent capability nobody named, say) is marked *inferred* and drawn dashed, so you can tell the two apart.

**Each call is a discussion with a boundary; the map grows across calls.** The boundary says what the call was really about: a one-line scope, the elements inside it, what was only touched on or parked (and why), which enterprises it covered, how deep it went (capability level 1, 2 or 3), whether it was about today or the future, and the questions worth asking next. The map itself is shared by every call, so ten discovery calls add up to one picture of the enterprise, with each call's boundary drawn inside it. The map is never complete; each boundary says what that discussion covered.

**A first sketch from a few words.** A description of the business, even one sentence, is enough for a first sketch: the enterprise, the value streams it delivers to its customers (named from the customer's side), its main capabilities, and the units and outside parties named. Claude is asked never to invent stages, numbers or people: a value stream gets the stages people describe, and none until they do. From the first lines about a business, the boundary keeps two to four questions to ask next, the most important gap first (who the customer is, what starts the value stream, its stages, where the boundary lies), and swaps each for the next one as the call answers it. Talk about the meeting itself or its tools (*can you hear me?*, screen sharing, Smile & Wave, *open the workspace*) isn't about the business: nothing is mapped from it, and it never sets what the call is about.

**Names spelled right.** Speech recognition mishears names. The desktop app tells Claude the email domains of the organizations that use it: the domain of the Google account it is connected as and of the accounts approved for the [Google Meet add-on](#google-meet-add-on), never public mail such as gmail.com. The map and the AI notes then spell a name that sounds like one of those organizations the way its domain does (with peakharbour.com, *Peek Harbor* is written *Peak Harbour*), and correct a name already on the map that was misheard that way. The Chrome extension doesn't do this yet.

**In the workspace.** The map is drawn in the [workspace](#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc), next to the call's notes and transcript: popup ▸ **Workspace** (or Settings ▸ Enterprise map ▸ **Open the workspace**), or **Open workspace** in the desktop app's main window or tray menu. It follows the live call and updates as Claude works, and you can pick any earlier discussion or switch between *Inside the boundary* and *Whole map*. Its tabs:

- **Value streams**: one band per stream, stages as chevrons in order, with their entry and exit, the value each stage adds, and the capabilities and people involved.
- **Capabilities**: each enterprise's capabilities in strategic, core and supporting bands, level 2 inside level 1, level 3 inside level 2, coloured by concern.
- **Organization**: the network of units and outside parties. Drag to pan, scroll to zoom; the call's boundary is a dashed outline.
- **Cross-maps**: stage × capability and capability × unit grids.
- **Boundary**: the scope, what is inside and outside, the questions to ask next, and every discussion so far (delete one there if it shouldn't be on the map).

Select anything to see its details and which calls mentioned it.

In a window 640 px wide or less (the [Google Meet add-on](#google-meet-add-on)'s side panel, a phone), one pane shows at a time, picked at the bottom, and the boundary and the details are the **Details** pane. So the call's scope (one line: tap it for the rest) and up to three questions to ask next sit at the top of the map instead, where they stay in view while it fills in. A new question, or a changed scope, is lit up for a few seconds.

**Export** the map, or one discussion, as **Markdown** (to paste into a document or wiki) or **JSON** (the whole data, to keep or to load into other tools).

**In the call's Google Doc.** With live notes on, the doc gets an *Enterprise map* section under the AI notes: the scope, the value streams, capabilities and units inside the boundary, and the questions to ask next. It is kept up to date during the call, and the last update is written before the doc is finished.

**Turn it on or off** in Settings ▸ Enterprise map ▸ *Sketch the enterprise map while listening*, or in the desktop app with the *Map the business as people talk* switch in the main window (on by default; it needs a Claude key). Only the switch itself turns it on or off: the line under its title opens the workspace (or Settings, while the Claude key is missing). It applies straight away, even in the middle of a call. When the map stops during a call, the desktop app says that the call is no longer mapped. **Start listening** in the [Google Meet add-on](#google-meet-add-on) turns the map on in the desktop app if it was off, when the add-on is signed in as the Google account the app is connected as, or as one you approved. While Smile & Wave is listening to a call that nothing is mapping, the workspace's title bar reads *Listening · map off*, and a map view with nothing in it yet says why. People following the call are told that the host's map is off.

**Speed and cost.** While people talk, the map sends Claude a request about every 8 to 15 seconds, with the new lines and the map so far. Claude replies with only what changed, and the map fills in element by element while the reply is still streaming in. It uses Claude Sonnet 5.5 by default, roughly $2 to $5 for an hour of steady talk; **Claude Haiku 5.5** is about a twentieth of that, quicker still and good enough for a rough sketch, and **Claude Opus 5.5** is the most thorough, the slowest and the most expensive (Settings ▸ Enterprise map ▸ *Model for the map*). It doesn't change which model rewrites the call.

**Privacy.** The map stays on your computer: in Chrome's extension storage, or the desktop app's own store. Each update sends Claude the call's new lines (what was really said, both sides when your microphone is on) and the map so far, so it can build on what is already there; in the desktop app, also the email domains named above (only the part after the @). Nothing goes anywhere else unless you export it or put it in a Google Doc.

### Ask the map

While a call is live, anyone in its workspace can tell the map what to do in the **Ask the map** bar above the views: “add a value stream for onboarding”, “merge these two capabilities”, “remove the pets part”, “focus on how we sell to funds”. The request goes to Claude straight away with the newest lines of the call, and the map changes within seconds. Under the bar, each request shows who asked and how it went (Waiting, Working on it…, Done, or why it didn't work).

People following the call (in the extension or from the browser join link) ask the host's map: their request travels through the shared call, so the host's workspace has to be open, and they need edit access to the call (Share ▸ *Can edit*). Requests change only the map; what people say on the call is never taken as an instruction.

## The workspace: the whole call in one window, shared like a Google Doc

The workspace keeps everything about a call in one window: the AI notes and the live transcript, the enterprise map next to them, and the call's Google Doc one click away. You don't have to switch between the doc, the captions and the map. Share the call, and the people you share it with can open the same workspace, follow the call as it happens, see who else is there, comment and type notes together, as they would in a Google Doc.

**Open it** from the popup ▸ **Workspace**, or Settings ▸ Enterprise map ▸ **Open the workspace**. In the desktop app, press **Open workspace** in the main window, or choose **Workspace** in the tray menu.

- **Notes**: the AI notes (summary, decisions, action items, open questions and mood), kept up to date during the call. Under them are the **Team notes**, which are the *Your notes* section of the call's Google Doc. Type in the workspace or in the doc: everyone's edits are merged, the same way Google Docs merges people typing.
- **Transcript**: the lines as they come in, with the original wording a click away when you keep it.
- **Comments**: the comments of the call's Google Doc. You can add a comment, reply, resolve or reopen, either here or in Google Docs; both show the same threads. Select something on the map to comment on it in the panel on the right. The comment says what it is about (in Google Docs it starts with *[Capability: Claim Settlement]*), and **Show it on the map** takes anyone back to it. A comment left in Google Docs on an element's name counts too.
- **The map** updates as Claude works: the call's discussion, or the whole map.

**Share a call.** Press **Share** at the top of the workspace (or **Share** in the popup) and add people by email as *Can edit*, *Can comment* or *Can view*. You can email them a note with the link, or press **Copy link** and send it yourself. Smile & Wave shares two docs with them: the call's notes and a small second doc (*… · Smile & Wave workspace*) that carries the live call to their workspace. The two always have the same people, and only one email goes out. Only the doc's owner can share from Smile & Wave; anyone else uses Share in Google Docs. Sharing again with someone who already has the call changes their access instead of inviting them twice. If you share or unshare the notes in Google Docs, the workspace doc follows: within a minute while your workspace is open, and whenever you open **Share**. If people following the call stop getting updates (Google refuses the writes, or the workspace doc was deleted), the **Share** button gets a dot and **Share** says why. For a call that can't be followed (see *Turn it off* below), **Share** says so, and the people you add get the Google Doc only.

**Follow a call.** Your colleague needs the Chrome extension, with Google connected (Settings ▸ Live notes) and access to the doc. They open the workspace, choose **Follow a shared call** and paste the link to the call's Google Doc. Their workspace then shows your call a few seconds behind: the AI notes, the transcript and this call's part of your enterprise map, with the comments and team notes. If your Smile & Wave stops sending mid-call (your computer went to sleep, say), their banner says how long it has been. If you stop sharing the call with them, their workspace says so and stops asking Google. **Stop following** takes them back to their own calls.

**See who's here.** The circles at the top of the workspace show who has the call open, you included; hover for names. The host has a star. Only people who can edit the doc show up: anyone else can follow and read the call, but showing up means writing to the shared doc.

**What each person can do:**

| | Can edit | Can comment | Can view |
|---|---|---|---|
| Follow the call | yes | yes | yes |
| Show up as here | yes | no | no |
| See and add comments, reply, resolve | yes | yes | no |
| Type in the team notes | yes | read only | read only |

Google Docs doesn't show comments to people who can only view; their workspace says so.

**Turn it off** with Settings ▸ Live notes ▸ *Let the people I share the notes with follow the call*. It is on by default. With it off, no workspace doc is made, and the people you share a call with get the Google Doc only. In the desktop app, **Start listening** in the [Google Meet add-on](#google-meet-add-on) turns it on again when the add-on is signed in as the Google account the app is connected as, or as one you approved: the add-on follows a call through its workspace doc.

**How it works.** It all runs through Google Docs, with no Smile & Wave server in between. While a call is on, the host's Smile & Wave writes the call (the transcript lines, the AI notes and this call's part of the map) into the workspace doc at most every 6 seconds when something changed, and once a minute anyway so followers can tell it is still there. Everyone following reads it every 5 seconds, and every 30 seconds when their workspace is hidden. Each person who can edit writes a small "I'm here" note into the same doc every 30 seconds. Comments and team notes are read from the call's doc every 5 seconds. After the call, the workspace doc is read every 30 seconds and the call's doc every 10, slowing to once a minute while nothing changes; after an error each try waits longer, up to five minutes. An edit to the team notes is sent as just the stretches that changed, at most one save every 4 seconds, made against the revision it was based on, so Google merges it with what others typed meanwhile. What you typed is sent as the workspace closes too, and in Chrome the tab asks before closing while a save is still on its way. The technical details are in [docs/collaboration.md](docs/collaboration.md).

## Join from a browser (guests, phones)

A guest doesn't need the extension or the app to follow your call. Send them a join link, `https://wildpoppyclub.github.io/Smile-and-wave/join/#` followed by the call's Google Doc link (or just its id). It opens the workspace in their browser.

- **Open the link** and press **Sign in with Google**, with the Google account you shared the call with.
- **Follow the call** as in the workspace: the live AI notes, the transcript and the map, a few seconds behind.
- **Comment and type team notes** if you gave them *Can edit* (comments need *Can comment*), the same as the [table above](#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc).

Nothing is installed, and it works on phones and tablets too. The part after `#` never reaches a server: the page talks to Google Docs directly, as the extension does, and Google signs the guest in inside the page.

**One-time setup (the owner).** Whoever runs this repository does this once (free):

1. On GitHub, this repository's **Settings** ▸ **Pages** ▸ **Source**: **GitHub Actions**. The *Join page* workflow then publishes the page whenever it changes (or run it by hand: Actions ▸ *Join page* ▸ **Run workflow**).
2. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), **APIs & Services** ▸ **Credentials** ▸ **Create credentials** ▸ **OAuth client ID** ▸ **Web application**. Under **Authorized JavaScript origins** add `https://wildpoppyclub.github.io` (no path, no trailing slash). No redirect URI is needed. Copy the **Client ID**. You can use the same project as the [desktop app's sign-in](#google-sign-in-one-time-setup).
3. On GitHub, **Settings** ▸ **Secrets and variables** ▸ **Actions** ▸ **Variables** ▸ **New repository variable**: `SAW_WEB_CLIENT_ID` = that client ID. It is a variable, not a secret: the ID is visible in the page anyway. Run the workflow again to build it in.
4. Check that the [Google Docs API](https://console.cloud.google.com/apis/library/docs.googleapis.com) and the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) are enabled in the same project. The [Google Meet add-on](#google-meet-add-on), built on this page, finds the call that is on with a Google Drive search.
5. While the app is in *Testing* (Google Auth Platform ▸ **Audience**), only the test users listed there can sign in: add each guest's Google address under **Test users** (up to 100). Or press **Publish app** to put it *In production*. Besides the person's address and name, the page asks at sign-in to edit Google Docs (`documents`), which Google counts as a sensitive scope, and to see information about their Google Drive files (`drive.metadata.readonly`, used by the Google Meet add-on), which Google counts as a restricted scope (`WEB_SCOPES` in `web/web-shim.js`). So Google then verifies the app before strangers can sign in, and that can take weeks.

## Google Meet add-on

Inside a Google Meet call, people can open Smile & Wave from **Meeting tools** (the nine dots, bottom right) ▸ **Add-ons** ▸ **Smile & Wave**. It is the [join page](#join-from-a-browser-guests-phones) in Meet's side panel.

**Get it (wildpoppy.ai accounts):** install it once from its [Google Workspace Marketplace listing](https://workspace.google.com/marketplace/app/smile_wave/15879350240), published privately to wildpoppy.ai; a Workspace admin can install it for the whole domain. The desktop app (*Connect* ▸ *Google Meet add-on* ▸ *Get it*) and the workspace's **Share** dialog link to it. People outside wildpoppy.ai, clients and guests included, can't get it until there is a public listing: they use the **Join in the browser** link.

The add-on follows a call; it doesn't hear one. The desktop app (or the Chrome extension) on your computer hears the call, softens it and builds the map. The add-on finds that call by itself and shows it, and its **Start listening** button starts the desktop app for you. Nobody pastes a link.

**Before the first call:**

- Install the [desktop app](#install-it), finish its setup, and connect Google in it (see [Live notes](#in-the-desktop-app)): the add-on shows a call from its Google Docs. The app must have been opened once since it was installed, which the Windows installer does for you. After that it need not be open. Smile & Wave doesn't start with Windows; **Start listening** opens it when it is needed.
- In Meet, set the **speaker** to the virtual cable (⋮ ▸ Settings ▸ Audio ▸ Speaker), as in any other call app: see [Connect Zoom, Teams and Google](#connect-zoom-teams-and-google-one-button). The desktop app hears the other people only through the cable. The Chrome extension needs no cable for a Meet call in Chrome, but **Start listening** in the add-on starts the desktop app, not the extension.
- Pop-ups must be allowed for meet.google.com: Google's sign-in window and the small Start listening window are both opened from the side panel. If the sign-in window is blocked, the link in the sign-in dialog opens the join page in a new tab. If the Start listening window is blocked, the panel says so, with a link that opens it in a new tab.

**In the call:**

1. Open the add-on and press **Sign in with Google**. The sign-in is kept in that browser tab for up to an hour, so closing the side panel and opening it again doesn't ask a second time. Closing the tab forgets it, and **Switch account** forgets it at once.
2. If Smile & Wave is already listening, the call opens by itself: the newest call that is on, yours or one shared with you. If none is on, the panel says *No call is on for you@example.com yet.* Press **Start listening**.
3. A small Smile & Wave window opens and asks your browser to open the desktop app. If your browser asks whether to open Smile & Wave, allow it. If nothing happens, press **Open Smile & Wave** in the small window; it also links to where to get the desktop app.
4. The desktop app starts listening (the link opens the app first if it wasn't running), and its main window says that a Start listening link started the call. The panel keeps looking and opens the call once the app has started it, usually within seconds (see below). The small window then closes by itself; if it stays open, close it.

**How the add-on finds your call.** The desktop app (1.6.15 or later) keeps one Google Doc, *Smile & Wave · Google Meet calls*, in the Google Drive of the account it is connected as, and writes into it which call is on: once the call's docs are ready and shared with the accounts you approved (below), and again when you pause, resume or stop. It shares that doc with those accounts as *Can view*, with no email. The add-on finds the doc once, by its name, keeps its id in your browser, and from then on reads it at every look, so a new call opens within seconds. Finding the doc goes through Google Drive's search, which lists a doc made or shared a moment ago only a minute or two later. So the first call after the app made the doc, or shared it with a newly approved account, takes that long to open, and the panel says *Waiting for your call. The first time, Google can take a minute or two to show Smile & Wave’s calls to you@example.com.* A call the doc doesn't name (one someone else shares with you, or one from a desktop app before 1.6.15) is found by that search alone, so each new one takes that long. Please leave the doc as it is: deleting it loses nothing, but new calls may then take a minute or two to open again.

**If the add-on and the desktop app use different Google accounts.** The add-on can only open calls that the Google account you signed in to it with can read. When that isn't the account the desktop app is connected as, the desktop app asks, in a system dialog of its own: *Share your calls with you@work.example?* Pressing **Start listening** again under that account while the question is open brings the app's main window, with the question, to the front.

- **Share** gives that account edit access to both Google Docs of the call that is on (the notes and the workspace doc) and of every call after it, with no email sent, and lets it view *Smile & Wave · Google Meet calls* (above). For the call that is on, it also switches on what **Start listening** switches on for an account you approved (below). The panel can then open the call, and the app doesn't ask about that account again. Choose **Share** only if the account is yours. Choosing it never starts or resumes a call by itself: a call you stopped meanwhile stays stopped, and a paused call stays paused.
- **Don't share** shares nothing, and the call carries on as it is. The next **Start listening** under that account asks again.
- **To stop**, open the app's main window. Under **Connect**, the *Google Meet add-on* row lists the accounts, each written out in full (a long one wraps), with **Stop sharing**. New calls are then no longer shared with that account, and it can no longer view *Smile & Wave · Google Meet calls*. Calls already shared stay shared: change that with **Share** in the workspace, or in Google Docs.
- **If Google refuses** to share a call with one of the accounts (your organization doesn't let files be shared outside it, say), the app's main window comes forward and says why. The row then shows Google's reason under that account, until a later try gets through or the call ends.

The app asks one question at a time, and no more than five different accounts are asked about until you quit and reopen it. When it doesn't ask, its main window says so, without naming the account, and what to do: answer the question that is open first (**Share** only if that account is yours), or quit and reopen Smile & Wave, then press **Start listening** in Meet again.

If the small window says *Smile & Wave can’t be told this Google account’s address, so it won’t ask to share your calls with it.*, the address can't go into the link (it has an apostrophe, say), so the desktop app isn't asked about it. Press **Switch account** in the side panel and sign in as the account the desktop app is connected as, or share the call with this account from the workspace's **Share**.

The question and the sharing need Smile & Wave 1.6.14 or later. An older copy doesn't ask and shares with nobody, so under another account the call never shows in the panel. Open the app and press **Restart to update** when it shows (see [Updates](#updates)).

**What Start listening switches on.** The add-on shows a call from its two Google Docs. So when the add-on is signed in as the account the desktop app is connected as, or as one you approved, **Start listening** also turns these on if they were off, and they stay on: *Write each call into a Google Doc*, *Let the people I share the notes with follow the call* (Settings ▸ Live notes) and the enterprise map. The main window says what it turned on. A call you start in the app with either of the first two off isn't shared with the accounts you approved: it lacks one or both docs. The *Google Meet add-on* row says so: *Not shared while live notes are off:*, or *Not shared while following is off in Settings:* (between calls, or while the call that is on has no workspace doc). Turning following on during a call makes that call's workspace doc and shares it. If the workspace doc of the call that is on couldn't be made, the row says *This call isn't shared: press Start listening in Meet to share it with:*. Under any other account, **Start listening** only starts the app listening, with your settings as they are.

A Start listening link never starts the microphone test. If **Listen to** in the app is a microphone and not the cable, nothing is started: the main window comes forward and says what to choose. If the call is paused, a link from the account the app is connected as, or from one you approved, resumes it. Any other link leaves it paused, and the main window says to press **Resume**. If setup is open in the main window, it steps aside to show what the link did, as long as the Deepgram key and the cable are in place.

**In the side panel:**

- The call's live AI notes, transcript, comments, team notes and the enterprise map, in the phone layout (pick a pane at the bottom), with the call's scope and the questions to ask next at the top of the map.
- With no call open, the title bar says *No call open*, as on the join page: these pages follow a call and never listen themselves.
- With a call open, **Show the map to everyone** puts the map on the main stage for everyone in the meeting (Meet asks the others to join the activity). Each person signs in with their own Google account, and sees what the call's doc is shared with them for.
- When the call ends, the panel says so and shows **Start listening** again, for the next one.
- **Open by link** takes the link to a call's Google Doc instead, for a call that didn't open by itself, and remembers it for this meeting in this browser. The panel finds calls by their names in your Google Drive, so if Google Drive wasn't allowed at sign-in it asks for the link itself, once; **Switch account**, with every box left ticked, puts that right. A call that is on for your account still takes over from one opened by link.

Sign-in uses Google's sign-in window, opened from the side panel, as Google recommends for Meet add-ons. **Start listening** opens a small window too, because Meet lets the side panel show only pages of the add-on's own site: the panel can't hand a link to the desktop app itself. (In 1.6.13 the button was such a link, and Meet blocked the panel.) The small window is a page of the same site in a window of its own. It hands your browser the link `smileandwave://listen`, with the Google address the add-on is signed in as and the meeting's code. It does that by itself only when the side panel has just opened it, for a press of **Start listening** there. Opened any other way (a link someone sent you, a window another site opened), it waits for you to press **Open Smile & Wave**, and names the Google account, if any, that the link asks Smile & Wave to share your calls with. What that link can and can't do is under [Privacy and consent](#privacy-and-consent).

The pages are `meet/side-panel.html` and `meet/main-stage.html`, with `web/listen.html` (the Start listening window), on the same GitHub Pages site, built by `npm run build:web` (the two Meet pages load Google's Meet add-ons SDK 1.2.0 from `www.gstatic.com`). Tests: `npm run test:web`, with Meet's SDK and Meet's own page replaced by stand-ins (see [Development](#development)).

**Where it lives:** Google Cloud project `smile-and-wave-wp-11230` (number `15879350240`), owned inside the wildpoppy.ai Workspace organization; deployment `smile_and_wave_meet`. `web/config.json` carries that number as `"meetProjectNumber"`: the pages pass it to Meet, and if it doesn't match the project that owns the deployment, the panel hangs on "Loading". A project owned by a personal @gmail.com account doesn't work: Workspace users get "Add-ons owned by users outside of your organization may not be installed", and personal accounts see an empty Add-ons tab.

**One-time setup (the owner)**, after the [join page setup](#join-from-a-browser-guests-phones), in a Cloud project inside your Workspace organization:

1. Enable the [Google Workspace Add-ons API](https://console.cloud.google.com/apis/library/gsuiteaddons.googleapis.com) and the [Google Workspace Marketplace SDK](https://console.cloud.google.com/apis/library/appsmarket-component.googleapis.com) (the SDK, not the *Marketplace API*).
2. Create the deployment and install it for yourself (it shows in your own meetings while it is unpublished): with [gcloud](https://cloud.google.com/sdk/docs/install) signed in as a project owner (`gcloud auth login`), run `npm run deploy:meet -- --project 15879350240` (or set `GOOGLE_OAUTH_ACCESS_TOKEN` instead of using gcloud; `-- --dry-run` prints the requests; `-- --project <number>` for another project). It sends `meet/deployment.json` to the Google Workspace Add-ons API: create (or replace) `projects/<number>/deployments/smile_and_wave_meet`, then `:install`.
3. In the console, **Google Workspace Marketplace SDK** ▸ **App configuration**: under **App integration** pick **Google Workspace add-on** ▸ **Deploy using cloud deployment resource** and choose `smile_and_wave_meet`. Fill in the app's name, logo and developer links. To let others install it, publish it (privately to your domain, or publicly after Google's review) from **Store listing**.
4. Meet add-ons that call Google APIs list their scopes in **App configuration** ▸ **OAuth scopes** too: add the ones the pages ask for at sign-in (`WEB_SCOPES` in `web/web-shim.js`), the same as the OAuth consent screen: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/documents` and `https://www.googleapis.com/auth/drive.metadata.readonly` (the side panel finds the call that is on, and the desktop app's *Smile & Wave · Google Meet calls* doc, by their names in the person's Drive).

The Google Cloud project number can be changed with `SAW_MEET_PROJECT_NUMBER` (build and deploy) or `"meetProjectNumber"` in `web/config.json`.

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
- **Enterprise map.** Sketches the business being discussed while you listen; Sonnet 5.5 by default, Haiku 5.5 for a cheaper sketch. See [Enterprise map](#enterprise-map-value-streams-capabilities-and-the-organization-sketched-live).

## Privacy and consent

- While it is running, the call's audio (the tab, or in the desktop app the input you chose, plus your microphone when *Your microphone* is on) is streamed to **Deepgram** for transcription, and each transcribed line, with a few previous lines as context, is sent to **Anthropic (Claude)** to be rewritten. With a cloud voice, the polite text is sent to Deepgram or ElevenLabs to be spoken. Nothing is sent anywhere else. Nothing runs until it is started: by you, with Start or its shortcut, or, in the desktop app, by a Start listening link (see *Starting from Google Meet* below).
- API keys are stored in Chrome's local extension storage on your computer, readable only by the extension's own pages (not by websites or the in-page overlay). Messages from the in-page overlay are limited to overlay controls, so a web page can never ask the extension for a key, a Google token or a transcript. The desktop app keeps keys in its own settings file, encrypted with your system keychain (on Linux, when a keyring is available).
- **Live notes** write the transcript and AI notes to a Google Doc in your Drive, shared only with the people you add and, in the desktop app, with the other Google accounts of yours that you approved (see *Starting from Google Meet* below). In the Chrome extension, the Google access token is held in memory only (never on disk, no refresh token) and expires within an hour; Smile & Wave renews it silently while you are signed in to Google in Chrome. **Disconnect** in Settings revokes it. The desktop app keeps its Google sign-in (a refresh token, so you sign in once) encrypted in its settings file, where its pages can't read it, and can only open the docs it created. **Disconnect** in its Connect section revokes it. The browser join page and the Google Meet add-on get a short-lived access token from Google in the page, with no refresh token. The join page holds it in memory only. The add-on's pages also keep it in the browser tab's session storage, for up to an hour, so opening the side panel again doesn't ask you to sign in again. **Switch account** removes it at once, and it ends with the tab. While it is there, any page of the same site (`wildpoppyclub.github.io`) running in that tab could read it.
- **Sharing a call** (the [workspace](#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc)) also writes a second Google Doc in your Drive, shared with exactly the people who have the call's notes. It holds what they could read in the notes anyway: the call's lines (the original wording only if *Include the original wording* is on), the AI notes, and only this call's part of your enterprise map: the elements this call talked about, with only what this call said about them. Descriptions, concerns and links that came from your other calls stay out, and so does everything else on your map. Everyone who has the workspace open and can edit leaves a small note in it with their name, a random-looking ID (not their email address) and the time. Turn it off with Settings ▸ Live notes ▸ *Let the people I share the notes with follow the call*.
- **Starting from Google Meet** (desktop app). **Start listening** in the [Google Meet add-on](#google-meet-add-on) opens a `smileandwave://listen` link. It carries at most the Google address the add-on is signed in as and the meeting's code, nothing else. Any web page can open such a link, and the app starts listening whoever opened it: your browser asking before it opens Smile & Wave is all that stands in between. The app's main window comes up and says what the link did, and a link never starts the microphone test. A link that names the Google account the app is connected as, or one you approved, also turns on live notes, the shared workspace and the enterprise map if they were off, and only such a link resumes a paused call. Any other link switches nothing on, and nothing is shared with the account it names. When a link names an account that isn't the app's own and isn't approved, and Google is connected, the app asks you, in a system dialog that no web page can raise or answer. It asks one question at a time, and no more than five different accounts are asked about each time it runs; when it doesn't ask, its main window says so, without naming the account. Only if you choose **Share** does that account get the call that is on and every later call (edit access to both docs, no email), and its address is then kept in the app's settings file on this computer. Choosing **Share** never starts or resumes a call. **Stop sharing** in the main window takes it off the list; calls already shared stay shared until you change that with **Share** in the workspace, or in Google Docs.
- **Which call is on** (desktop app 1.6.15 or later). The app writes which of your calls is on into one Google Doc in your Drive, *Smile & Wave · Google Meet calls*: the ids of the call's two docs, its title, when it started, whether it is on, paused or ended, and the Google address the app is connected as. It shares that doc as *Can view*, with no email, with the accounts you approved for the Google Meet add-on and with no one else, and **Stop sharing** takes an account off it. The add-on keeps the doc's id in the browser's local storage and only reads it. Deleting the doc loses nothing; new calls may then take a minute or two to open in Meet.
- The **enterprise map** is kept on your computer (Chrome's extension storage, or the desktop app's own store) until you delete it. Building it sends Claude the call's lines and the map so far, nothing else, except in the desktop app: there the map's and the AI notes' requests also carry the email domains of the Google accounts it uses (the one it is connected as and the ones you approved for the Google Meet add-on), only the part after the @ and never public mail such as gmail.com, so that Claude spells those organizations' names right.
- The transcript isn't written to disk. It lives in Chrome's session memory and is wiped when the browser closes (in the desktop app, in memory until you quit); you can turn it off or clear it in Settings. Files are only written when you export them.
- **Transcribing a call may need the consent of everyone on it, depending on where you and they are.** Check what applies to you and your company's policies before using it.

## Costs

You pay each provider directly, per use. As a rough guide for an hour in which the other side talks a lot (around 400 lines), at list prices in late 2026: Claude Haiku 5.5 (the default) a few cents, Sonnet 5.5 under a dollar, Opus 5.5 on the order of a dollar or two. Live AI notes add roughly the same again (one notes refresh every few lines, re-reading the call so far). The enterprise map sends a short request about every 8 to 15 seconds while people talk: roughly $2 to $5 an hour on Claude Sonnet 5.5 (the default), about a twentieth of that on Claude Haiku 5.5. Google Docs and Drive are free within their usage limits. Transcribing your own voice (*Your microphone* in the desktop app, *Add my own voice* in the extension) opens a second Deepgram stream. Deepgram streaming bills per minute of audio, and cloud voices per character spoken; see their pricing pages. Chrome's built-in voices are free.

Claude Opus 5.5 and Sonnet 5.5 requests opt in to Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a line that a safety classifier declines is retried on another model instead of failing. If a line is still declined, the built-in softener handles it.

## Limitations

- The Chrome extension works with calls **in the browser**; it can't hear the Zoom or Teams apps. The desktop app can, through a virtual audio cable.
- Hears what the call plays, which is everyone except you; your own words come from your microphone, separately. Speaker labels come from Deepgram's diarization of the mixed audio and can occasionally mix people up.
- There is always a short delay, because a sentence has to be finished before it can be rewritten.
- Faces are softened (blurred and desaturated), not re-rendered with different expressions. Changing facial expressions in real time is on the roadmap below.
- Live notes need the one-time Google setup above. If two people both write the full transcript into the same doc, each line appears twice (each of you hears the other side): usually one scribe is enough.
- The AI notes block is rewritten every few lines, so anything typed inside it is replaced; that is what *Your notes* is for.
- The workspace is shared through Google Docs, so it updates every few seconds rather than keystroke by keystroke, and there are no live cursors. People who can only comment or view don't show up as here. Team notes with a table or other layout can only be edited in the Google Doc.
- Anyone who can edit the call's doc can also edit its workspace doc, so they could change what the people following see. Give edit access to people you would let edit the notes. Smile & Wave caps and cleans what it reads from the workspace doc, and only ever shows it as text.
- A comment can be up to 2,000 bytes: about 2,000 characters of plain English, fewer with accents or emoji. A longer one is refused with how much to cut, never cut short.
- The desktop app has no face softening yet. Its live notes go into a new doc for each call, which you can share from its workspace (or from Google Docs), and which it shares by itself with the Google accounts you approved for the [Google Meet add-on](#google-meet-add-on). Joining a colleague's doc and following someone else's call are Chrome extension features: the desktop app can only open the Google Docs it made. Its installers are not signed with paid developer certificates (see [Install it](#install-it)), and only the Windows app updates itself. It needs a virtual audio cable: installed for you on Windows, a separate free install on a Mac or Linux.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Chrome: "Manifest file is missing or unreadable" for `…\Smile & Wave` | That is the app's own folder. Pick the **Chrome extension** folder inside it, or drag that folder onto `chrome://extensions`. |
| The others still hear your real voice with *Soften my voice for others* on | Meet took the microphone before the setting was on. Switch the microphone off and on in Meet's settings, or rejoin. The extension also needs the microphone allowed (Settings ▸ Live notes ▸ *Allow microphone*) and a Deepgram key. |
| Desktop app: "No sound from the other side yet" | Nothing has come through the cable since the call started: nobody on the other side has spoken yet, or the call app's speaker isn't set to the cable. If they are talking, set the speaker to **CABLE Input** in Zoom, Teams or Meet (Google Meet: ⋮ ▸ Settings ▸ Audio ▸ Speaker). What you say is still written down while *Your microphone* is on. For Google Meet in Chrome, the Chrome extension needs no cable. |
| Google Meet add-on: **Start listening** opens no window | The browser blocked the small Start listening window. Allow pop-ups for meet.google.com and press **Start listening** again, or use the panel's link to open it in a new tab. |
| Google Meet add-on: the small window opens, but Smile & Wave doesn't start | Press **Open Smile & Wave** in the small window, and allow it if your browser asks. If still nothing happens, the desktop app isn't installed on this computer, hasn't been opened since it was installed, or is older than 1.6.13: get the latest from the small window's link, open it once, then press the button again. |
| Google Meet add-on: *No call is on for …* while the desktop app is listening | The call isn't in Google Docs that the add-on's account can read. Press **Start listening** in the add-on anyway. The app carries on with the call. If the add-on is signed in as another Google account than the app is connected as, the app asks whether to share your calls with it (Smile & Wave 1.6.14 or later; in an older copy, open the app and press **Restart to update**). If it doesn't ask, the app's main window or the small Start listening window says why. For its own account or one you approved, it turns on the live notes and the shared workspace if they were off, so that the panel can open the call. If the app says to connect Google, do that, then press **Start listening** again. Or press **Switch account** in the side panel and sign in as the account the app is connected as. |
| Google Meet add-on: *Waiting for your call. The first time, Google can take a minute or two to show Smile & Wave’s calls to …* | The add-on doesn't know the desktop app's *Smile & Wave · Google Meet calls* doc for this account yet: the app has only just made it, or shared it with this account, and Google Drive's search lists a new doc a minute or two late. The call opens by itself once it does, and from then on new calls open within seconds. A desktop app before 1.6.15 has no such doc, so every new call waits that long: open the app and press **Restart to update**. If the panel still finds no call five minutes after the press, it says *No call is on for …* again: see above. |
| Desktop app: "Not started from the link" | A Start listening link never starts the microphone test. Set **Audio ▸ Listen to** to the virtual cable (see [Connect Zoom, Teams and Google](#connect-zoom-teams-and-google-one-button)), then press **Start listening**. |
| "Click the Smile & Wave icon while you are on the call tab" | Chrome only lets an extension capture the tab you invoked it on. Switch to the call tab, click the icon, press Start. |
| "Could not connect to Deepgram" | Check the key with **Settings ▸ API keys ▸ Test**, and that your network allows `wss://api.deepgram.com`. |
| Captions say "basic softening" | No Claude key, or Claude failed for that line. The panel shows why. Test the key in Settings. |
| The other side hears the polite voice | Use headphones. |
| You hear nothing | Check **Speak the polite version** is on and the voice works with **Preview voice**. Turn up **Real call audio underneath** to hear the call itself. |
| The delay is too long | Check the model is Claude Haiku 5.5 (Settings ▸ Rewriting ▸ Model) and shorten **Pause before a line is sent**. |
| Google sign-in fails with `redirect_uri_mismatch` | Add `https://ogphehlipkpolmfblokopjiandnojggf.chromiumapp.org/` (with the trailing slash) to the OAuth client's authorized redirect URIs. |
| Desktop app: the waveform stays flat during a call | The call app isn't playing into the cable. Set its speaker to the cable (see [Connect Zoom, Teams and Google](#connect-zoom-teams-and-google-one-button)). |
| Desktop app: what you say isn't in the transcript | Check **Audio ▸ Your microphone** is on and set to your real microphone, and that its meter moves when you talk. It's only used while **Listen to** is a virtual cable. |
| Desktop app: the other side can't hear you | The call app's **Microphone** is set to *CABLE Output*. Set it back to your real microphone; only its **speaker** goes to the cable. |
| Desktop app: Connect asks for a Google client | This build has no Google sign-in built in. Do the [one-time setup](#google-sign-in-one-time-setup), then add the secrets (or paste the client into the app). |
| Google says *Access blocked* or *access_denied* when you connect | The Google app is in *Testing* and your account isn't a test user. Press **Publish app** under Google Auth Platform ▸ Audience, or add yourself as a test user. |
| Desktop app: Google asks you to connect again after a week | The Google app is still in *Testing*, where Google ends sign-ins after 7 days. Publish it (Audience ▸ **Publish app**). |
| Desktop app: "Couldn't check for updates: the releases on GitHub aren't public" | Make the repository public (see [Updates](#updates)), or run new installers by hand. |
| Desktop app: you hear the original call at full volume | The call app's speaker is your headphones, or a multi-output device. Set it to the cable only. |
| Desktop app: the **Chrome extension** link doesn't open Chrome | Chrome isn't installed in the usual place. Open `chrome://extensions` yourself and **Load unpacked** the folder it shows (its path is already copied). |
| Desktop app on Windows: "Windows protected your PC" | The installer isn't code-signed yet. Click **More info** ▸ **Run anyway**. |
| Desktop app on Windows: VB-CABLE isn't there | Press **Install VB-CABLE** in setup (**Setup** at the top of the main window) and click **Yes** (and **Install**) when Windows asks. If the CABLE devices still don't show, restart your PC. |
| Desktop app on Windows: no sound at all after installing VB-CABLE | Windows made the cable your default speaker. Click **Open Sound settings** in the main window's warning and choose your headphones or speakers. |
| Desktop app on a Mac: "Could not open BlackHole 2ch" | Allow the microphone for Smile & Wave in System Settings ▸ Privacy & Security ▸ Microphone. |
| "You do not have edit access to that doc" | The doc's owner must share it with your Google account as *Can edit*. |
| "Smile & Wave can only share docs it created" | For a doc you joined, use the Share button in Google Docs itself. |
| *Follow a shared call* keeps waiting for the host | The host's Smile & Wave shares the call only while it is running, with live notes on and *Let the people I share the notes with follow the call* on (Settings ▸ Live notes). Check you pasted the link to the call's notes, and that it was shared with the Google account connected in your Smile & Wave. |
| Someone on the call isn't in the circles at the top | Only people who can edit the doc show up. People who can comment or view still follow the call. |
| The comments say to ask for comment access | Google Docs doesn't show comments to people who can only view. The host can share it with you again as *Can comment*. |
| A guest sees *Access blocked: … has not completed the Google verification process* on the join page | The Google app is in *Testing* and their address isn't a test user. Add it under Google Auth Platform ▸ Audience ▸ **Test users**, or publish the app (see [Join from a browser](#join-from-a-browser-guests-phones)). |
| The enterprise map stays empty | Check Settings ▸ Enterprise map is on and you have a Claude key: when nothing is mapping the call, the workspace's title bar reads *Listening · map off* and the empty view says why. Claude starts within seconds of the first line, and sketches only what the call says about how a business works: talk about the meeting or about Smile & Wave (*can you hear me?*, *open the workspace*) is never mapped. |
| The popup says *Problem* next to Enterprise map | Claude couldn't update the map (the line says why, e.g. a bad key or a rate limit). It tries again with the next lines; the map so far is kept. |
| The map has things nobody said | Claude adds what the call plainly implies, not only what it says: a business that says what it does for its customers gets a value stream named from their side, say. What nobody said or implied but the sketch needs (a parent capability, say) is *inferred*, drawn dashed. Delete a whole discussion on the Boundary tab if it shouldn't be on the map. |
| The map or the AI notes spell a company's name wrong | Speech recognition misheard it. The desktop app spells a name that sounds like the organization of one of its Google accounts (the one it is connected as, or one approved for the Google Meet add-on) the way that account's email domain does. It can't help with an account on public mail such as gmail.com, and the Chrome extension doesn't do it yet. |
| The map costs more than expected | Pick Claude Haiku 5.5 under Settings ▸ Enterprise map, or turn the map off for calls that aren't about a business. |

## Development

```
extension/            the unpacked extension (load this folder)
  background.js       service worker: session lifecycle, message routing, badge, Chrome TTS
  offscreen/          offscreen document that runs the audio pipeline during a call
  content/overlay.js  caption panel injected into the call page (Shadow DOM)
  popup/, options/    toolbar popup and settings page
  map/                the workspace: the call's notes, transcript and comments next to the enterprise map
                      (a tab in Chrome, its own window in the desktop app)
  ui/                 shared design system: colour tokens and components (base.css), range fill (controls.js),
                      Geist and Geist Mono fonts (SIL Open Font License, licence included)
  lib/                pipeline, Deepgram STT, Claude rewriter, prompt, softener, TTS queue, tone analysis,
                      live notes (google-auth, gdocs, live-doc, notes-composer, mic-scribe), the .odt writer
                      the enterprise map (enterprise-map, enterprise-mapper, map-session) and the shared workspace
                      (workspace-share, workspace-page, team-notes), the Start listening link (listen-link),
                      the Google Meet pointer (meet-pointer)
  vendor/             bundled @anthropic-ai/sdk (built by `npm run vendor`)
app/                  the desktop app (Electron), reusing extension/ as it is
  main.js             windows, tray, global shortcut, encrypted settings store, API bridge, updates (electron-updater),
                      Start listening links
  google-signin.js    "Connect Google": sign-in in the browser with PKCE through a loopback address, refresh tokens
  listen-accounts.js  which copy of the app takes Start listening links, and the Google accounts calls are also shared with
  cable.js            VB-CABLE install on Windows: the bundled package, or a newer one from vb-audio.com
  vendor/vbcable/     VB-Audio's official VB-CABLE package, unchanged (see its README)
  preload.cjs         the small chrome.* stand-in that the extension's pages need
  renderer/           main window (setup, Connect, devices, your microphone, live doc, exports) and the floating captions window
  assets/             tray icons
  build/              installer icons (icon.ico, icon.png), made by `npm run icons`
web/                  the browser join page and the Google Meet add-on (side panel, main stage, the Start listening
                      window), built into dist-web/ by `npm run build:web` and published on GitHub Pages
meet/                 the Google Meet add-on's deployment, sent to Google by `npm run deploy:meet`
scripts/              SDK bundling, icon rendering, the desktop installer build and the web build
test/unit/            Node unit tests, including the rewriter against a mock streaming server
test/e2e/             Chromium end-to-end test with mocked Deepgram, Anthropic, Google and Meet
test/app/             desktop app end-to-end test, against the same mocks
test/web/             join page and Google Meet add-on tests in Chromium, against stand-ins for Google and for Meet
test/mocks/           mock Anthropic stream and an in-memory Google Doc model that checks every index
```

```sh
npm install           # dev tooling: SDK source, esbuild, ws, Electron, electron-builder
npm run vendor        # rebuild extension/vendor/anthropic-sdk.mjs after an SDK upgrade
npm test              # unit tests
npm run test:e2e      # extension end-to-end test in Chromium (needs Playwright with Chromium, and openssl)
npm run app           # run the desktop app from source (it never takes the smileandwave:// link)
npm run test:app      # desktop app end-to-end test (Playwright and openssl; on Linux, under xvfb-run -a)
npm run build:web     # build the join page and the Google Meet add-on's pages into dist-web/
npm run test:web      # join page and Google Meet add-on tests in Chromium (needs Playwright with Chromium)
npm run app:dist      # build the desktop installer for this computer into dist-app/
npm run app:dist -- --win   # build the Windows installer (.exe) from any OS, no Wine needed
npm run icons         # redraw every icon (extension, app, tray, Windows .ico) from scripts/make-icons.mjs
```

**Releasing an update:** raise `version` in `package.json` (and `extension/manifest.json`, to keep them together) and push to the default branch. The *Desktop builds* workflow builds the Windows installer, the Mac disk image and the Linux AppImage, and publishes a release `v<version>` with all three, `latest.yml` (which installed Windows copies read), and fixed-name copies (`Smile-and-Wave-Setup.exe`, `Smile-and-Wave-mac.dmg`, `Smile-and-Wave-linux.AppImage`). Installed copies update to the latest *published* release (a draft is invisible to them), and `releases/latest/download/<name>` gives its files. Pushing without a version change builds all three but makes nothing new. The builds are also attached to each run for a day only, since anyone signed in to GitHub can download a public repository's run artifacts. `SAW_GOOGLE_CLIENT_ID` and `SAW_GOOGLE_CLIENT_SECRET`, when set as repository secrets, are written into `app/google-client.json` for the build (the file is git-ignored); locally, the same environment variables work with `npm run app`.

The end-to-end test loads the real, unmodified extension in Chromium and points `meet.google.com`, the Deepgram, Anthropic and ElevenLabs APIs, and Google's sign-in, Docs and Drive endpoints at a local mock server (host-resolver rules plus a throwaway certificate). It captures a fake meeting tab, streams its audio to the mock Deepgram, checks the Claude requests and the voiced sentences, signs in to Google through `chrome.identity`, follows the live doc as it fills in (transcript, originals, AI notes) and the shared workspace doc made with it, shares and unshares both, comments on the call and on a map element and types team notes in the workspace, launches a second browser as a colleague who joins the same doc and then follows the call in their own workspace (the live lines and map, both people shown as here, the comments, team notes typed together), then checks the overlay, popup, pause/resume, live settings, both exports, stop, the settings page and the microphone scribe. Set `SHOTS=some/dir` to save screenshots, or `HEADED=1` to watch it.

The desktop app test launches the real app with a fake audio input fed from a generated sound file (standing in for the virtual cable), points the Deepgram, Anthropic and ElevenLabs APIs at the same mock server, and checks the captions window, the Claude and mellow ElevenLabs requests, pause and resume from both windows, settings shared live with the settings window, stop and both exports. It then reopens the app on the same user data, as after an update, and checks that every key is kept and that VB-CABLE installs by itself on the first open and not again after that (with `SAW_CABLE_FAKE=1`, which stands in for vb-audio.com and PowerShell). A last run treats a second fake input as the cable (`SAW_TEST_CABLE_LABEL`) and checks the Connect section: the call side ticks itself when call audio arrives, **Connect Google** signs in through the mock Google (PKCE, the loopback redirect, a refresh token stored encrypted and outside the pages' storage; `SAW_FAKE_BROWSER=1` follows the browser steps without a browser), both Deepgram streams run, the live doc fills in with both sides and AI notes and the shared workspace doc carries the call, the update banner waits for the call to end (`SAW_UPDATE_FAKE=ready:9.9.9`), the Chrome extension folder and link work, and **Disconnect** revokes the sign-in. That run also checks that only the switches turn live notes and the map on or off, and it hands the app Start listening links the way the system does: as an argument to a second copy, which passes the link to the running app and exits, and once to an app that isn't running. A link starts one call on the cable and brings a hidden main window up; the repeats of a request, and links that aren't Start listening links, start nothing. An account nobody approved is asked about (`SAW_MEET_CONFIRM` answers the question in a test profile, so no system dialog shows) and, when the answer is Don't share, has nothing turned on, nothing shared and its address kept nowhere. An account answered Share has the three settings turned on and gets both docs of the call, as an editor and with no email, once the workspace doc holds its first snapshot; later calls go to it without a question, after a restart too. A link whose details can't be read shares with nobody new, **Stop sharing** makes the account's next link ask again, and after **Disconnect** the list is kept and nothing is asked. `SAW_APP_BIN=dist-app/linux-unpacked/smile-and-wave npm run test:app` runs it against a packaged build (`npm run app:dist -- --dir` makes one). Mac builds are ad-hoc signed (`"identity": "-"` in the `mac` build settings) so that Apple Silicon Macs run them; signing with a Developer ID instead needs the usual Electron set-up (hardened runtime with the audio-input entitlement, and notarization). Linux builds are named "Smile and Wave", because AppImage doesn't allow "&" in app names. The Windows installer is a per-user, one-click NSIS installer; off Windows, the build reads the uninstaller straight out of a special build of the installer (electron-builder's own route on recent macOS) instead of running it under Wine. With `SHOTS=dir`, the app test also saves screenshots; whole-window shots are cut from a grab of the display (ImageMagick's `import`), so they include the window buttons that the system draws over the title bar.

Only the installed app takes `smileandwave://` links (the ones **Start listening** in the Google Meet add-on opens), and it tells the system so again each time it starts (`claimsLink` in `app/listen-accounts.js`). A copy run from source never does, nor does a test profile (`SAW_USER_DATA`) or a run with `SAW_NO_LINK=1`; the desktop app test sets both, and checks that the app says it doesn't take them. (In 1.6.13 a run from source, or a test run, pointed the link at its own copy of Electron. The installed app points it back the next time it starts.) Unit tests cover the rules: `test/unit/listen-link.test.mjs` (the link's format, odd links and hostile command lines), `test/unit/listen-accounts.test.mjs` (which copy registers the link, who is asked, why an account isn't, and what Share and Stop sharing do) and `test/unit/app-markup.test.mjs` (the main window's rows and switches, what a link may start or resume, that no page can add an account, when setup opens by itself and the Chrome extension is offered, how the Google Meet pointer is made, shared and written, and what the map and the AI notes are told about who uses the app). `test/unit/meet-pointer.test.mjs` covers the pointer doc itself (made, written, shared read-only with no email, cleaned when read), and `test/unit/map-prompts.test.mjs` what the map and the AI notes are told and how soon the map's first update goes.

The web tests (`npm run test:web`) build the site with `scripts/build-web.mjs` and open it in Chromium, with Google replaced at the network edge: sign-in, the Docs API over the same in-memory doc model as the unit tests, and the Drive search. `test/web/run-web.mjs` follows a host's call on the join page, at desktop and phone width. `test/web/meet.mjs` runs the Google Meet add-on with Meet's SDK replaced by a stand-in, inside a second local server that stands in for Google Meet: a page of another origin that frames the side panel with Meet's sandbox and frame policy. It checks that the panel is worded for Meet from its first render, that **Start listening** pressed inside that frame opens the Start listening window and leaves the frame where it is (a link to a custom scheme, which is what the button was in 1.6.13, is kept as a control and gets the frame blocked), that the window asks for the app once and only for the panel's own press (not when another site opens it, even after sending its own window to a page of this site first, and not in a frame), that the sign-in is kept for the tab and dropped when it should be (**Switch account** sends Google no revoke request), and which call counts as on (a doc with nothing in it yet, an ended call, a host that stopped writing, a read of the call's doc that fails, a computer clock five minutes fast, a search that fails). It also runs the panel against a Drive search that lists a new doc two minutes late, as Google's does (the fake Drive's `searchLagMs`): the first time, the panel says it is waiting; once it knows the desktop app's Meet pointer, the next call opens at its next look, although the search never listed it. At phone width (360 px in the panel, 390 px on the join page), the scope and the questions to ask next sit above the map's tabs with nothing scrolling sideways, and with no call open the title bar says *No call open*. No test hands a real `smileandwave:` link to the browser: a seam in the window takes the link instead.

The *Tests* workflow (`.github/workflows/tests.yml`) runs `npm test`, `npm run test:web` and `npm run test:app` (under `xvfb-run -a`) on GitHub's Linux runners, on every push that touches the code or the tests, on any branch, and by hand (Actions ▸ *Tests* ▸ **Run workflow**). It publishes nothing and doesn't hold back a release: *Desktop builds* and *Join page* are separate workflows. The extension's end-to-end test (`npm run test:e2e`) isn't part of it.

The interface uses the [Geist](https://vercel.com/font) and Geist Mono typefaces, bundled under the SIL Open Font License 1.1 (`extension/ui/fonts/OFL-Geist.txt`).

The `key` in `manifest.json` only fixes the extension ID for unpacked installs. Remove it before uploading to the Chrome Web Store, which assigns its own ID (then register the store ID's redirect URI with Google).

## Roadmap

- Real-time facial expression softening on the incoming video.
- On-device speech-to-text (Whisper or similar on WebGPU) so audio never leaves the computer.
- Per-person rules ("always filter Dana, never filter Sam").
- Face softening in the desktop app, sharing and joining docs from it, and signed installers (with updates on a Mac too).
- Live notes without Google: an end-to-end-encrypted room between Smile & Wave instances through a small self-hosted relay (a `bunx`-runnable package), with the shared editor inside the extension, for teams that can't put call notes in Google Drive.

## License

Smile & Wave is free for personal, hobby and other noncommercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). Commercial use, including using it in a business or building it into a paid product, needs the copyright holder's permission. Bundled third-party software, such as VB-CABLE, keeps its own license.
