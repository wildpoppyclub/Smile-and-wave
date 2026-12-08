# Publishing the extension in the Chrome Web Store

Everything the Chrome Web Store asks for, ready to paste. The package is
`Smile-and-Wave-chrome-<version>.zip`: on each draft release, or
`npm run pack:chrome` (it lands in `dist-store/`). It is the extension without
the manifest's `key`, which the store refuses.

## One-time: first submission (by hand)

1. Sign up as a developer at <https://chrome.google.com/webstore/devconsole>
   with the Google account that should own the listing (one-off fee, identity
   check).
2. **Add new item** ▸ upload the zip.
3. Fill in the tabs below, then **Submit for review**. Choose **Unlisted** under
   *Distribution* to let only people with the link install it.
4. Note the item's **ID** (32 letters, on the item's page). Live notes need it:
   in Google Cloud Console ▸ your OAuth client (type *Web application*), add
   `https://<ID>.chromiumapp.org/` to *Authorized redirect URIs*. Until the
   OAuth consent screen is published to *Production*, only its test users can
   connect Google.

Later versions can go up by themselves: see [Automatic uploads](#automatic-uploads).

## Store listing

**Name** (from the manifest): Smile & Wave: Polite Call Filter

**Summary** (from the manifest): Listens to your video calls and re-voices what the other side says in calm, polite language, in real time.

**Category:** Communication · **Language:** English

**Description:**

> Smile & Wave takes the heat out of difficult calls.
>
> Start it on the tab of your Google Meet, Zoom, Teams or Webex call. It transcribes what is said, has Claude rewrite rude or heated lines in calm, polite words that keep the meaning, and speaks them to you over the call, with captions on the page and a mood meter. Pause it any time to hear the call as it is.
>
> Everything else it does works from the same transcript of your call:
>
> • Soften my voice for others (Google Meet, off by default): what you say is rewritten politely and spoken into the call by a computer voice, in place of your microphone. Switch it off and the others hear your real voice again.
> • Soften faces on video (off by default): blurs the video tiles on the call page while the mood is heated.
> • Live notes (off by default): AI notes and the transcript written into a Google Doc in your own Drive as you talk, shared with whom you choose.
> • Enterprise map (off by default): the value streams, capabilities and organizations discussed on the call, sketched live as a diagram of your notes.
> • Transcript export as .txt or .odt.
>
> Bring your own keys: Deepgram for speech (required), Claude for the rewriting (recommended), and optionally ElevenLabs voices. While a session runs, the call audio (and your microphone, if you turn that on) is streamed to Deepgram, and the transcribed text is sent to Anthropic, with your keys. Keys, transcripts and notes are stored only in your browser, and in your Google Doc if you turn on live notes. Smile & Wave has no server, no analytics and no tracking.
>
> Wear headphones. Tell the people on the call that you use it, and that they may hear a computer voice if you soften your own: recording or transcribing calls may need everyone's consent where you live.

**Screenshots** (1280×800): `docs/store/screenshot-1-captions.png` … `screenshot-4-notes.png`
**Small promo tile** (440×280): `docs/store/promo-small-440x280.png`
**Icon** (128×128): in the package (`icons/icon128.png`)

**Homepage:** https://github.com/wildpoppyclub/Smile-and-wave
**Support:** https://github.com/wildpoppyclub/Smile-and-wave/issues

## Privacy practices

**Single purpose:**
> A calm-call companion for browser video calls: it transcribes the call tab the user starts it on, and turns that transcript into calmer speech, captions and notes. Every feature works from that one transcript: heated lines from the others are rewritten politely and voiced to the user; optionally the user's own words are rewritten and voiced to the others (Google Meet); the notes are kept as a Google Doc, a text export or a diagram (the enterprise map) of what was discussed.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `tabCapture` | Captures the audio of the call tab the user starts Smile & Wave on, to transcribe it. Only after the user clicks Start (or the shortcut) on that tab. |
| `activeTab` | Lets the user start Smile & Wave on the tab they are on, with the toolbar button or the keyboard shortcut. |
| `offscreen` | Runs the audio pipeline (capture, transcription, playback of the polite voice) in an offscreen document, since a service worker cannot play or process audio. |
| `scripting` | Injects the packaged caption panel (`content/overlay.js`, nothing else) into the tab the user starts Smile & Wave on, when that tab was already open before the extension was installed or is a call site not listed in the content scripts. Only on the user's Start. |
| `storage` | Keeps the user's settings, API keys, transcript and notes on their computer. |
| `tts` | Speaks the polite version with Chrome's built-in voices, when the user picks those. |
| `identity` | Google sign-in (`chrome.identity.launchWebAuthFlow`), only when the user presses *Connect Google* for live notes in a Google Doc. |
| Host `api.deepgram.com` | Speech-to-text and optional voices, with the user's own Deepgram key. |
| Host `api.anthropic.com` | Polite rewriting, AI notes and the map, with the user's own Claude key. |
| Host `api.elevenlabs.io` | Optional voices, with the user's own ElevenLabs key. |
| Hosts `docs.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com` | Creating and updating the user's live-notes Google Doc, its comments and sharing, after the user connects Google. |
| Content scripts on Meet, Zoom, Teams, Webex | Show the caption panel on the call page (it stays hidden until the user starts a session on that tab). On Google Meet two more scripts serve *Soften my voice for others* (off by default): `voice-main.js` runs in the page and wraps Meet's microphone request (`getUserMedia`). With the setting off it hands Meet the real microphone unchanged; with it on, Meet's microphone track is replaced by one that carries the user's own microphone or, while softening is active, the polite computer voice. It holds no keys, makes no network requests and talks only to the extension's own content script (`voice.js`) in the same tab. |

**Remote code:** No, I am not using remote code. All JavaScript is in the package; no `eval`, `new Function` or imports from URLs. The Anthropic SDK is bundled, unmodified, in `vendor/anthropic-sdk.mjs` (version and license in the file header and `vendor/LICENSE-anthropic-sdk.txt`). Calls to Deepgram, Anthropic, ElevenLabs and Google send and receive data only, never code.

**Data usage**: tick these, and nothing else:
- *Personally identifiable information*: the Google account's email address (from sign-in, shown in Settings), the name the user types for the notes, and names spoken on the call.
- *Authentication information*: the user's API keys (stored locally, sent only to their own service) and the Google access token (kept in memory for the session).
- *Personal communications*: the call tab's audio, the user's microphone when they turn it on, and the transcript, rewrites and notes made from them.

Leave *Website content*, *Web history*, *User activity*, *Location*, *Health* and *Financial* unticked: the extension does not read the call page's text, the user's browsing or their clicks. Then certify all three:
- I do not sell or transfer user data to third parties, outside of the approved use cases (Deepgram, Anthropic, ElevenLabs and Google receive data only to provide the feature the user turned on, with the user's own keys and account);
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose;
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:** https://github.com/wildpoppyclub/Smile-and-wave/blob/HEAD/docs/privacy.md (`HEAD` follows the default branch, so the link survives a branch rename)

## Test instructions (for the reviewer)

The extension does nothing without the user's own Deepgram key, so a reviewer who cannot start it may reject it as not working. Under **Test instructions** in the dashboard, give a Deepgram key (and optionally a Claude key) made for review, with a small spending limit, and revoke it after approval:

> 1. Open Settings (right-click the toolbar icon ▸ Options) and paste the Deepgram key (and the Claude key) under *API keys*.
> 2. Open any tab that plays speech (for example a YouTube talk, or a Google Meet test call at meet.google.com) and wear headphones.
> 3. Click the Smile & Wave icon and press **Start**. Captions appear on the page and the polite version is spoken. Without a Claude key a basic on-device filter is used instead.
> Live notes need a Google OAuth client and are optional; the rest works without them.

## Automatic uploads

The *Desktop builds* workflow uploads each new version to the store and submits
it for review, once these repository secrets exist (Settings ▸ Secrets and
variables ▸ Actions):

| Secret | What |
|---|---|
| `CWS_ITEM_ID` | The item's ID from the dashboard |
| `CWS_PUBLISHER_ID` | Your publisher ID (Developer Dashboard ▸ Account) |
| `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET` | An OAuth client in Google Cloud with the Chrome Web Store API enabled |
| `CWS_REFRESH_TOKEN` | A refresh token for that client and the publisher's account, scope `https://www.googleapis.com/auth/chromewebstore` |

Without them it skips the upload and only adds the zip to the draft release.
A version already in the store is skipped; bump the version to ship an update.
