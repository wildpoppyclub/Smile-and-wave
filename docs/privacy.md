# Smile & Wave: privacy policy

*Applies to the Smile & Wave Chrome extension, desktop app, browser join page and Google Meet add-on. Last updated 10 December 2026.*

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
| **The email domains of your Google accounts** (desktop app only; never public mail such as gmail.com) | So that the enterprise map and the AI notes spell your organization's name right when speech recognition mishears it | Sent to **Anthropic** with each map and AI notes request: the part after the @ of the Google account the desktop app is connected as and of the accounts you approved for the Google Meet add-on (below), at most 10, never a whole address. |
| **Polite text to be spoken** | To voice it | Spoken by Chrome's built-in voices on your computer, or sent to **Deepgram** or **ElevenLabs** (`api.elevenlabs.io`) with your key, if you choose those voices. |
| **Your API keys and settings** | To use the services above | Stored in your browser's extension storage (`chrome.storage.local`) on this computer. Sent only to the service each key belongs to. |
| **Your name, if you type one** for the notes | To label your own lines in the notes | Stored in extension storage; written into the notes and sent to Anthropic with the transcript. |
| **Your Google account** (only if you connect Google for live notes) | To write live notes into a Google Doc, and to share it with people you choose | Google sign-in through Chrome. Smile & Wave asks for: your email address (to show which account is connected), **Google Docs** (see, edit and create Google Docs; it uses this only on the notes documents it creates, or that a colleague shares with you through Smile & Wave), and **Google Drive, only the files Smile & Wave creates** (to share them). It talks only to Google's APIs with them. The access token is kept in memory (`chrome.storage.session`) and is gone when the browser closes; no refresh token is stored. |
| **Your Google account on the browser join page and in the Google Meet add-on** | To show you a call you own or that was shared with you, and to add your comments and notes to it | Google sign-in in the page. It asks for: your email address and name; **Google Docs** (see, edit and create Google Docs; it uses this only on Smile & Wave's documents: to read the call you open and to write your comments, team notes, what you ask the map and that you are here, and, in the Google Meet add-on, to read which of the calls it found is on and the desktop app's "Smile & Wave · Google Meet calls" document, below); and **information about your Google Drive files** (used only by the Google Meet add-on, to find those calls: it asks Google for the documents named "… Smile & Wave workspace" and gets their names and dates, and for the documents named "Smile & Wave · Google Meet calls" and gets their names). It talks only to Google's APIs with them. The pages are static files on GitHub Pages, and the part of their address after `#` (which call to open) is not sent to it. The access token lasts up to an hour and there is no refresh token. The join page holds it in memory only. The Google Meet add-on's pages also keep it, with your address and name, in the session storage of that browser tab, so that opening the side panel again does not ask again. It is removed by **Switch account** and when Google refuses it. A minute before it runs out it is no longer used: a new one takes its place, or the next page of the add-on to open removes it. It ends when the tab is closed (a tab your browser restores or duplicates may still carry it until it runs out). While it is kept, any page of the same site (`wildpoppyclub.github.io`) running in that tab could read it. Both pages remember the address you last signed in with, in the browser's local storage, so that Google can offer that account again; **Switch account** forgets it. The add-on also remembers there which call was opened in which meeting (the newest 20), and, for each address it found one for, the ids of the "Smile & Wave · Google Meet calls" documents (up to 5 for each of the last 10 addresses). |
| **A Start listening link** (from the Google Meet add-on to the desktop app) | To start the desktop app listening from inside a Google Meet call | **Start listening** in the add-on opens a small Smile & Wave window, a page of the same site. The Google address the add-on is signed in as and the meeting's code are passed to it after the `#` of its address, the part that is not sent to any server. The window turns them into a link, `smileandwave://listen`, and hands that to your browser, on this computer: it sends nothing to any server of ours (there is none) or to anyone else. An address the link can't carry (one with an apostrophe, say) is left out, and the window says so. The window hands the link over by itself only when the add-on's side panel has just opened it, for a press of **Start listening** there; opened any other way, it hands the link over only when you press **Open Smile & Wave**. It keeps nothing, and deletes the copy of the add-on's kept sign-in that a browser may hand a new window. Your browser asks before it opens the desktop app with the link, unless you have told it to always allow that. The link starts the desktop app listening, whoever opened it: any web page can open such a link, and your browser's question is all that stands in between. A paused call is resumed only by a link that names the Google account the app is connected as, or one you approved. The app shows its main window and says what the link did, and it never starts the microphone test from a link. |
| **Your other Google accounts** (desktop app, only those you approve) | So that a call can open in the Google Meet add-on when it is signed in as another Google account of yours | When a Start listening link names a Google account that is not the one the app is connected as, and that you have not approved yet, the app asks you in a system dialog, which no web page can raise or answer. It asks only while Google is connected and one question at a time, and no more than five different accounts are asked about each time the app runs; when it doesn't ask, its main window says why, without naming the account. Only if you choose **Share** is the address kept, in the app's settings file on this computer, and the notes and workspace documents of the call that is on and of each later call that has both are shared with that account through Google Drive, with edit access and without an email, and that account can read the "Smile & Wave · Google Meet calls" document (below). Choosing **Share** never starts or resumes a call. **Stop sharing** (main window ▸ Connect ▸ Google Meet add-on) takes the address off the list: new calls are no longer shared with it, and it can no longer read that document. Calls already shared stay shared until you change that with **Share** in the workspace, or in Google Docs. A link that names an account you have not approved switches nothing on, and nothing is shared with that account. A link that names the account the app is connected as, or one you approved, also turns on live notes, the shared workspace and the enterprise map if they were off. |
| **Which call is on** (desktop app 1.6.15 or later, with Google connected) | So that the Google Meet add-on can open a new call within seconds | The desktop app keeps one Google Doc in your Google Drive, "Smile & Wave · Google Meet calls", made the first time a call can be followed or an account is approved, and writes into it which of your calls is on: the ids of the call's notes and workspace documents, its title, when it started and whether it is on, paused or ended, with the address of the Google account the app is connected as. It holds nothing the call's own documents don't say. The app shares it read-only, without an email, with the Google accounts of yours that you approved (above), and with no one else; an account you stop sharing with can no longer read it. Its id is kept in the app's settings file on this computer. The Google Meet add-on only reads it. Deleting it loses nothing; new calls may then take a minute or two to open in the add-on. |
| **Transcripts, notes and the enterprise map** | So you can see and export them | Stored in your browser's extension storage on this computer until you clear them (*Clear transcript* in Settings ▸ Privacy) or remove the extension. Live notes go only into the Google Doc in your Google Drive, where you control them like any other document. |
| **Video on the call page** | Only for *Soften faces on video* | Blurred on the page by your browser. Never captured, stored or sent anywhere. |

When you share live notes, the people you share them with can read the
transcript, the AI notes and the enterprise map of that call, in the Google
Doc and in their own copy of Smile & Wave. A Google account of yours that you
approved in the desktop app (above) gets each call in the same way, with edit
access.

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
for, read their comments and shared notes for the workspace, say which call is
on (the desktop app, in the "Smile & Wave · Google Meet calls" document) and
find it (in the Google Meet add-on, from that document and from the names and
dates of the documents named "… Smile & Wave workspace" and what the host's
Smile & Wave wrote in them), share the documents with the people you name and
with the Google accounts of your own that you approved, and, in the desktop
app, send Anthropic the domain of the connected account's email address with
each map and AI notes request (see the table above). Content read from your
Google Docs is not sent to Anthropic, Deepgram, ElevenLabs or anyone else, is
not used to train AI models, is not used for advertising, and is not read by
people.

## Your choices

- Nothing runs until it is started: with **Start** on a tab in the extension,
  with **Start listening** in the desktop app, or by a Start listening link,
  which **Start listening** in the Google Meet add-on opens and which your
  browser asks about before it opens the desktop app. **Stop** ends it.
- Live notes, your microphone and *Soften my voice for others* are each off
  until you turn them on.
- In the desktop app, a Start listening link that names the Google account the
  app is connected as, or one you approved, turns live notes, the shared
  workspace and the enterprise map on if they were off, and only such a link
  resumes a paused call. A link that names any other account turns nothing on.
- **Stop sharing** in the desktop app's main window (Connect ▸ Google Meet
  add-on) stops new calls being shared with a Google account you approved, and
  takes it off the "Smile & Wave · Google Meet calls" document. Calls already
  shared stay shared until you change that with **Share** in the workspace, or
  in Google Docs.
- **Disconnect** in Settings revokes the Google sign-in. On the join page and
  in the Google Meet add-on, **Switch account** forgets the sign-in, and so
  does closing the tab. Google isn't asked to end it there: its access token
  runs out by itself within the hour. *Clear transcript*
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
