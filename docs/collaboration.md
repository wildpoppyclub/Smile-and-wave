# Working on a call together: how the shared workspace works

The workspace (`extension/map/`) shows one call in one window: its AI notes,
transcript, comments and team notes next to the enterprise map. Sharing a call
lets other people open the same workspace, follow the call as it happens, see
who else has it open, comment and type notes together. This document describes
how that works. For how to use it, see the README's
[The workspace](../README.md#the-workspace-the-whole-call-in-one-window-shared-like-a-google-doc).

There is no Smile & Wave server. Everything goes through the Google Docs and
Drive APIs that live notes already use, with the same Google sign-in:

| | Scopes | Can host (share its calls) | Can follow (open someone else's) |
|---|---|---|---|
| Chrome extension | `documents`, `drive.file` | yes | yes |
| Desktop app | `drive.file` | yes | no: it may only open docs it made |

## Two docs per call

**The call notes doc** is the live notes doc people already read and edit.

- Its own Google Docs **comment threads** are the workspace's comments.
- Its **Your notes** section is the workspace's team notes.
- A **named range over its title**, `saw-workspace:<workspace doc id>`, points
  to the second doc. A named range survives edits around it and is invisible
  in Google Docs.

**The workspace doc** (*<notes title> · Smile & Wave workspace*) is made with it
by the host's Smile & Wave (`createWorkspace`). It is a few lines of small grey
text. Each part of it is a **named range holding one line of JSON**, written
only by its owner:

| Named range | Written by | Holds |
|---|---|---|
| `saw-host` | the host | the snapshot of the call (`kind: "saw-workspace"`) |
| `saw-here-<person id>` | each person with edit access who has the workspace open | `{ name, role, at, left? }` (`kind: "saw-here"`) |

A part is created once, by appending a paragraph and naming its range
(`appendRegionRequests`, sent with the revision it was read at). After that it
is rewritten with `replaceNamedRangeContent`, by name. So writers never read,
change and write back each other's parts, and never clash. JSON is written on
one line, with U+2028 and U+2029 escaped (`encodeRegion`), because a Google Doc
would turn those into paragraph breaks.

Everything read from either doc was written by people with access to it. The
page treats it as data: text is shown as text, never as markup, and the map is
cleaned with `normalizeMap` like any stored map. A snapshot is read through
`cleanSnapshot`, which keeps only the fields the page uses and caps them as the
host does (300 lines of at most 4,000 characters each, 60,000 characters of
notes, short names and titles). Bidi controls (U+202A to U+202E, U+2066 to
U+2069) are taken out of everything shown, so a name can't be made to read
backwards. Editors of the workspace doc are trusted as much as editors of the
notes doc, who could change the notes as much.

## The host publishes the call

`WorkspacePublisher` runs in the extension's offscreen document and in the
desktop app's main window while a call with live notes is on.

- `buildSnapshot` makes the snapshot: the doc's id, URL and title, the host's
  name, the call's state (live, paused, ended), the AI notes, up to 300 recent
  lines (polite text, speaker, heat; the original wording only with *Include
  the original wording* on), and the map's live state.
- **Only this call's part of the map** goes in (`discussionShare`): the
  elements this discussion mentioned and its boundary, each with only what this
  discussion said about it. Every element field records which discussion last
  set it (`by`, in `enterprise-map.js`); a field another call set (a
  description, a concern, a parent, the units or stakeholders it links to) goes
  out empty, and the element's first and last seen times are kept within this
  call. The rest of the host's map, built from other calls, stays private.
- It is capped at 450,000 characters of JSON (`MAX_SNAPSHOT`): the oldest lines
  go first, then the map.
- It is written at most every 6 seconds when it changed, and once a minute
  even when it didn't (a heartbeat, so followers can tell the host is still
  there). When the call stops, one last snapshot (`state: "ended"`, with the
  final notes) is written, so followers see the end.
- Every 60 seconds the host checks that `saw-host` is still there (and makes it
  again if someone deleted it in Google Docs) and gives the workspace doc the
  same sharing as the notes doc (`mirrorSharing`). If the workspace doc is gone
  or the host lost access, it stops and says so.
- After an error it waits longer each time (5, 10, 20 seconds and so on, up to
  five minutes). Its trouble goes to the host: the extension's call page shows
  it once, and the workspace page puts a dot on **Share** (`callView.doc.trouble`)
  and says why in the Share dialog until a write gets through again.

Turning off *Let the people I share the notes with follow the call*
(`liveNotesWorkspace`) skips the workspace doc altogether.

## Following, presence, comments and team notes

`WorkspaceLink` is what the workspace page runs for one call, as the host
(`role: "host"`) or as a follower (`role: "guest"`). `pageGoogle()`
(`workspace-page.js`) gives it a Docs client that asks the extension's
background (or the desktop app's main process) for short-lived access tokens;
the page never sees a refresh token.

**Following.** `locateWorkspace(link)` takes the link to either doc and finds
the other one. A follower reads the workspace doc every 5 seconds while the page
is on screen; the host's own page, which has the call locally, reads it every 15
seconds, only to see who is here. Hidden pages read every 30 seconds. Once the
snapshot says the call ended, the workspace doc is read every 30 seconds (only
who is here still changes) and the notes doc every 10, slowing to once a minute
while nothing in it changes. Each read job runs on its own timer
(`WorkspaceLink.loop`) and backs off after errors (`backoff`, up to five
minutes). A follower whose snapshot hasn't changed for 150 seconds during a
live or paused call is told the host's Smile & Wave has gone quiet (`hostQuiet`
in `collab-view.js`); the heartbeat above makes that mean something.

**Following from a browser.** A follower can also use the web build of the
page (`dist-web/join/`, built by `scripts/build-web.mjs` and published on
GitHub Pages), opened with the doc's id or link after `#`. It runs the same
`WorkspaceLink`, but `pageGoogle()` gets its access tokens from Google Identity
Services in the browser (`window.sawWeb.google`, `web/web-shim.js`) instead of
from an extension or app. Those tokens are short-lived and there is no refresh
token: when one runs out, the page asks Google for another, and shows its
sign-in dialog again if the browser blocks that.

**Lost access.** When a doc that was readable answers 403 or 404 (the host
stopped sharing, or deleted it), the link says so once, clears what it showed of
the call, and stops reading (`lose`). The host keeps the notes doc when only the
workspace doc went. When the page comes back on screen at least 30 seconds
later, it looks once more.

**Presence.** Each person's id is `p` + the first 8 bytes of
SHA-256(`saw-presence:` + their email address), so the shared doc never holds an
address. A person writes their part every 30 seconds while the page is open, and
`left: true` when they close it (best effort: otherwise they drop out after 75
seconds). Someone counts as here for 75 seconds after
their part last *changed*, measured by the reader's clock (`trackPresence`), so
people's clocks don't have to agree. Only people who can edit the workspace doc
can write a part; people who can comment or view follow without showing up.

**Comments** are read from the notes doc every 5 seconds, with
`commentsViewMode: COMMENTS_VIEW_MODE_INCLUDED` (which needs
`suggestionsViewMode: SUGGESTIONS_INLINE`). Google answers that with 403 to
people who may not see comments, such as viewers; the doc is then read with
`DEFAULT_FOR_CURRENT_ACCESS`, and the page says they can only view it
(`commentsWhy`). An API that takes neither mode gets a read without comments. New comments are anchored on the doc's title
(`insertComment`), replies and resolve/reopen are `addCommentReply`. A comment
about a map element starts with a tag such as `[Capability: Credit Check]`
(`elementTag`), which Google Docs shows as part of the text. `commentsAbout`
finds an element's threads by that tag, or by a comment left on the element's
name in Google Docs. Google lets commenters send comment-only batches, and
shows viewers no comments.

**Team notes** (`team-notes.js`). `findTeamNotes` finds the paragraphs between
the *Your notes* heading (and the hint under it) and the next heading. They are
editable in the workspace when they are plain paragraphs; a table or other
layout makes them read-only there.

- **What is sent.** An edit is sent 700 ms after typing pauses, and at most one
  save every 4 seconds (`notesWriteMs`). It is sent as every stretch that
  changed (`diffRegions`, a Myers diff on code points, so a character is never
  split in two), one delete and insert per stretch, the last first so earlier
  indexes hold. `writeControl.targetRevisionId` is the revision it was based on,
  so Google merges it with whatever others typed meanwhile, as it does for
  people typing in the doc. Sending only what changed matters: one stretch from
  the first change to the last would overwrite what someone else typed in
  between.
- **Typing meanwhile.** Typing that happens while a save is on its way is
  replayed on top of the merged text once it lands, stretch by stretch
  (`rebase`), and the caret is moved to match (`posMap`).
- **Errors.** If a save fails, it is tried again later (5 seconds, then longer
  each time, up to a minute), against the notes as they are then. If its answer
  never came, it may have landed: the next read counts it as landed when the doc
  is closer to what was sent than to what was there before (`diffSize`), so it
  isn't typed twice. The error clears once nothing is left to save, and the
  notes then say *Saved*. If the person lost edit access, the notes turn
  read-only.
- **Closing the page.** On `pagehide` the page calls `leave()`: what was typed
  and the person's `left` mark go out as `keepalive` requests
  (`GoogleDocsClient.sendNow`, with the last access token), which the browser
  finishes after the page is gone. While a save is still on its way it can't
  be followed up that way (`unsaved()`), so in Chrome the tab asks before
  closing; Electron would keep the window open without asking, so the desktop
  app only sends.

## Sharing

`shareWorkspace` shares the notes doc (with the email, if asked) and then makes
the workspace doc's sharing match it, without a second email. Someone who
already has the notes gets the new role (`updatePermission`), not a second
invitation. `unshareWorkspace` removes someone from both. Only the notes doc's
owner can do either from Smile & Wave. Google Docs' own Share works too: the
workspace doc is brought in step (people added, changed and removed) by the
publisher's minute-by-minute check while the call is on, by the host's
workspace page every minute while it is open, and each time the host opens the
Share dialog (`workspaceShares`). Link sharing and domain sharing are mirrored
like people. A call without a workspace doc is shared as its notes doc only, and
the dialog and the invitation say it can't be followed.

A call with a workspace doc also gets a **Join in the browser** link
(`joinLink` in `extension/lib/join-link.js`): the join page's address, `#`, and
the call notes doc's id, e.g.
`https://wildpoppyclub.github.io/Smile-and-wave/join/#<docId>`. Anyone it is
shared with can follow the call there in any browser, on a phone too, with
nothing installed. The Share dialog shows it with a Copy button, and the
invitation email Drive sends carries it (the note stays well under the 1,000
characters `share()` sends). The page's address is the `joinBaseUrl` setting
(https only, ending in `/`; anything else falls back to the default).

## Limits

- Google allows 60 write requests a minute per person, across all their docs.
  While a call is on, the host's live notes append at most 20 times a minute
  and rewrite the AI notes block at most 6 times; the snapshot is written at
  most 10 times a minute (and at least once); presence twice; team notes at
  most 15 times, only while typing. Followers write presence twice a minute,
  plus their own team notes and comments.
- A comment can be up to 2,000 bytes of UTF-8 (Google's limit is 2,048). A
  longer one is refused with how much to cut (`commentContent`), never cut
  short.
- Updates arrive every few seconds, not keystroke by keystroke; there are no
  live cursors.
- Text in the workspace's team notes is plain text: formatting made in Google
  Docs is kept outside the part that changed.

## Code and tests

| File | What it does |
|---|---|
| `extension/lib/workspace-share.js` | the two docs, snapshots, `WorkspacePublisher`, `WorkspaceLink`, comments, sharing |
| `extension/lib/team-notes.js` | finding *Your notes*, the stretches that changed, rebasing local typing |
| `extension/lib/workspace-page.js` | Google for the workspace page in both apps, and who this person is |
| `extension/lib/join-link.js` | the "Join in the browser" link and its base URL |
| `extension/map/collab.js`, `collab-view.js` | the workspace's presence, Share, comments, team notes and Follow |
| `extension/map/workspace-source.js` | where the page's call comes from: this computer, or a followed snapshot |

`test/unit/workspace-share.test.mjs` runs hosts and followers against
`test/mocks/fake-docs-client.mjs`: a fake Drive where each doc's sharing decides
what each person may read and write, over the same in-memory Google Doc model
(`test/mocks/gdocs-model.mjs`) as the live notes tests, which applies
`targetRevisionId` the way Google does. It covers publishing, following,
presence and clock skew, comments by each role, sharing, people typing in the
team notes at the same time, and lost access. It also keeps fixed what the
audit of 1.6.0 found: what another call said about an element never reaching
this call's followers, edits in two places at once, a save whose answer was
lost, the team notes' write rate, slower reading after the call, lost access,
sharing mirrored both ways, closing the page, snapshot caps, and element names
with brackets. `test/map/preview.mjs` drives the workspace page itself in
Chromium against a fake link (`test/map/fake-collab.mjs`). The extension's end-to-end test
checks the workspace doc made with a real call, the published lines, sharing
mirrored without a second email, and the final snapshot.
