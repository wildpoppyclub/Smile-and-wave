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
> • Soften my voice for others (Google Meet): what you say is rewritten and spoken into the call in place of your microphone. Switch it off and the others hear your real voice again.
> • Live notes: AI notes and the transcript written into a Google Doc as you talk, shared with whom you choose.
> • Enterprise map: value streams, capabilities and the organization being discussed, sketched live.
> • Transcript export as .txt or .odt.
>
> Bring your own keys: Deepgram for speech (required), Claude for the rewriting (recommended), and optionally ElevenLabs voices. Keys and history stay in your browser. Smile & Wave has no server and no tracking.
>
> Wear headphones. Tell the people on the call that you use it: recording or transcribing calls may need everyone's consent where you live.

**Screenshots** (1280×800): `docs/store/screenshot-1-captions.png` … `screenshot-4-notes.png`
**Small promo tile** (440×280): `docs/store/promo-small-440x280.png`
**Icon** (128×128): in the package (`icons/icon128.png`)

**Homepage:** https://github.com/wildpoppyclub/Smile-and-wave
**Support:** https://github.com/wildpoppyclub/Smile-and-wave/issues

## Privacy practices

**Single purpose:**
> Makes video calls calmer: it transcribes a call tab the user starts it on, rewrites heated lines politely and voices them to the user, and keeps notes of the call.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `tabCapture` | Captures the audio of the call tab the user starts Smile & Wave on, to transcribe it. Only after the user clicks Start (or the shortcut) on that tab. |
| `activeTab` | Lets the user start Smile & Wave on the tab they are on, with the toolbar button or the keyboard shortcut. |
| `offscreen` | Runs the audio pipeline (capture, transcription, playback of the polite voice) in an offscreen document, since a service worker cannot play or process audio. |
| `scripting` | Adds the caption panel to a call tab that was already open when the extension was installed or started on a call site not listed in content scripts. |
| `storage` | Keeps the user's settings, API keys, transcript and notes on their computer. |
| `tts` | Speaks the polite version with Chrome's built-in voices, when the user picks those. |
| `identity` | Google sign-in, only when the user connects Google for live notes in a Google Doc. |
| Host `api.deepgram.com` | Speech-to-text and optional voices, with the user's own Deepgram key. |
| Host `api.anthropic.com` | Polite rewriting, AI notes and the map, with the user's own Claude key. |
| Host `api.elevenlabs.io` | Optional voices, with the user's own ElevenLabs key. |
| Hosts `docs.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com` | Creating and updating the user's live-notes Google Doc, its comments and sharing, after the user connects Google. |
| Content scripts on Meet, Zoom, Teams, Webex | Show the caption panel on the call page. On Google Meet two more scripts let *Soften my voice for others* (off by default) replace the microphone track Meet asks for with the polite voice; with the setting off they leave Meet's microphone untouched. |

**Remote code:** No. All code is in the package (the Anthropic SDK is bundled in `vendor/`).

**Data usage** — collected/handled: *Personal communications* (call audio and its transcript), *Authentication information* (the user's API keys and Google sign-in, stored locally), *Website content* (none beyond the call tab's audio). Certify:
- not sold to third parties, outside the approved use cases;
- not used or transferred for purposes unrelated to the single purpose;
- not used or transferred to determine creditworthiness or for lending.

**Privacy policy URL:** https://github.com/wildpoppyclub/Smile-and-wave/blob/ccr-f101b33a-estixi/docs/privacy.md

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
