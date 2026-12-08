# Smile & Wave: privacy policy

*Applies to the Smile & Wave Chrome extension and desktop app. Last updated 8 December 2026.*

Smile & Wave has no server of its own. It does not collect, receive, sell or
share your data, and it has no analytics, ads or tracking. What it does with
your data happens on your computer, or between your computer and the services
**you** connect with **your own** keys and account, as described below.

## What it handles, and where it goes

| Data | Why | Where it goes |
|---|---|---|
| **Call audio** of the tab you start it on | To transcribe what is said | Streamed to **Deepgram** (`api.deepgram.com`) with your Deepgram key, while a session runs. Not stored by Smile & Wave. |
| **Your microphone**, only if you turn on *Add my own voice* or *Soften my voice for others* | To transcribe what you say (and, for the second, speak it politely into Google Meet in place of your microphone) | Streamed to **Deepgram** with your key, while a session runs. |
| **Transcribed text** | To rewrite it politely, and for AI notes and the enterprise map | Sent to **Anthropic** (`api.anthropic.com`) with your Claude key. Without a key it is softened on your computer instead. |
| **Polite text to be spoken** | To voice it | Spoken by Chrome's built-in voices on your computer, or sent to **Deepgram** or **ElevenLabs** (`api.elevenlabs.io`) with your key, if you choose those voices. |
| **Your API keys and settings** | To use the services above | Stored in your browser's extension storage (`chrome.storage.local`) on this computer. Sent only to the service each key belongs to. |
| **Your name, if you type one** for the notes | To label your own lines in the notes | Stored in extension storage; written into the notes and sent to Anthropic with the transcript. |
| **Your Google account** (only if you connect Google for live notes) | To write live notes into a Google Doc, and to share it with people you choose | Google sign-in through Chrome. Smile & Wave asks for: your email address (to show which account is connected), **Google Docs** (see, edit and create Google Docs; it uses this only on the notes documents it creates, or that a colleague shares with you through Smile & Wave), and **Google Drive, only the files Smile & Wave creates** (to share them). It talks only to Google's APIs with them. The access token is kept in memory (`chrome.storage.session`) and is gone when the browser closes; no refresh token is stored. |
| **Transcripts, notes and the enterprise map** | So you can see and export them | Stored in your browser's extension storage on this computer until you clear them (*Clear transcript* in Settings ▸ Privacy) or remove the extension. Live notes go only into the Google Doc in your Google Drive, where you control them like any other document. |
| **Video on the call page** | Only for *Soften faces on video* | Blurred on the page by your browser. Never captured, stored or sent anywhere. |

When you share live notes, the people you share them with can read the
transcript, the AI notes and the enterprise map of that call, in the Google
Doc and in their own copy of Smile & Wave.

Each of those services handles what it receives under its own terms and
privacy policy (Deepgram, Anthropic, ElevenLabs, Google), and keeps it as
long as those terms say. Smile & Wave never sends your data anywhere else,
and nobody behind Smile & Wave receives or reads it.

## Google user data

Smile & Wave's use and transfer to any other app of information received from
Google APIs will adhere to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements. Its use of all user data also complies
with the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq),
including its Limited Use requirements.

Google data is used only to create and update the live-notes documents you ask
for, read their comments and shared notes for the workspace, and share them
with the people you name. Content read from your Google Docs is not sent to
Anthropic, Deepgram, ElevenLabs or anyone else, is not used to train AI models,
is not used for advertising, and is not read by people.

## Your choices

- Nothing runs until you press **Start** on a tab; **Stop** ends it.
- Live notes, your microphone and *Soften my voice for others* are each off
  until you turn them on.
- **Disconnect** in Settings revokes the Google sign-in. *Clear transcript*
  in Settings ▸ Privacy deletes the stored transcript; removing the extension
  deletes everything it stored in your browser. Documents already written to
  your Google Drive stay there until you delete them.
- To have a service delete what it received, use that service's own account
  settings or contact it (Deepgram, Anthropic, ElevenLabs, Google).

## Consent

Recording or transcribing a call may need the consent of everyone on it where
you live. Tell the people on the call that you use Smile & Wave.

## Contact

Questions about this policy: open an issue at
https://github.com/wildpoppyclub/Smile-and-wave/issues.
