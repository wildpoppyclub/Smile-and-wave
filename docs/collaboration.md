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
cleaned with `normalizeMap` like any stored map.

## The host publishes the call

`WorkspacePublisher` runs in the extension's offscreen document and in the
desktop app's main window while a call with live notes is on.

- `buildSnapshot` makes the snapshot: the doc's id, URL and title, the host's
  name, the call's state (live, paused, ended), the AI notes, up to 300 recent
  lines (polite text, speaker, heat; the original wording only with *Include
  the original wording* on), and the map's live state.
- **Only this call's part of the map** goes in (`discussionOnly`): the elements
  this discussion mentioned and its boundary. The rest of the host's map,
  built from other calls, stays private.
- It is capped at 450,000 characters of JSON (`MAX_SNAPSHOT`): the oldest lines
  go first, then the map.
- It is written at most every 6 seconds, and only when it changed. When the
  call stops, one last snapshot (`state: "ended"`, with the final notes) is
  written, so followers see the end.
- Every 60 seconds the host checks that `saw-host` is still there (and makes it
  again if someone deleted it in Google Docs) and gives the workspace doc the
  same sharing as the notes doc (`mirrorSharing`). If the workspace doc is gone
  or the host lost access, it stops and says so.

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
seconds, only to see who is here. Hidden pages read every 30 seconds.

**Presence.** Each person's id is `p` + the first 8 bytes of
SHA-256(`saw-presence:` + their email address), so the shared doc never holds an
address. A person writes their part every 30 seconds while the page is open, and
`left: true` when they close it (best effort: otherwise they drop out after 75
seconds). Someone counts as here for 75 seconds after
their part last *changed*, measured by the reader's clock (`trackPresence`), so
people's clocks don't have to agree. Only people who can edit the workspace doc
can write a part; people who can comment or view follow without showing up.

**Comments** are read from the notes doc every 5 seconds
(`documents.get` with `commentsViewMode`, falling back to the next mode if
Google refuses one). New comments are anchored on the doc's title
(`insertComment`), replies and resolve/reopen are `addCommentReply`. A comment
about a map element starts with a tag such as `[Capability: Credit Check]`
(`elementTag`), which Google Docs shows as part of the text. `commentsAbout`
finds an element's threads by that tag, or by a comment left on the element's
name in Google Docs. Google lets commenters send comment-only batches, and
shows viewers no comments.

**Team notes** (`team-notes.js`). `findTeamNotes` finds the paragraphs between
the *Your notes* heading (and the hint under it) and the next heading. They are
editable in the workspace when they are plain paragraphs; a table or other
layout makes them read-only there. An edit is sent 700 ms after typing pauses,
as the smallest change (`diffText`: one delete and one insert) with
`writeControl.targetRevisionId` set to the revision it was based on, so Google
merges it with whatever others typed meanwhile, as it does for people typing in
the doc. Typing that happens while a save is on its way is replayed on top of
the merged text once it lands (`rebase`), and the caret is moved to match
(`movePos`). If a save fails, it is tried again 5 seconds later, against the
notes as they are then; if the person lost edit access, the notes turn read-only.

## Sharing

`shareWorkspace` shares the notes doc (with the email, if asked) and then makes
the workspace doc's sharing match it, without a second email. `unshareWorkspace`
removes someone from both. Only the notes doc's owner can do either from Smile &
Wave; Google Docs' own Share works too, and the host's minute-by-minute check
copies it to the workspace doc while the call is on. Link sharing and domain
sharing are mirrored like people.

## Limits

- Google allows 60 write requests a minute per person. While a call is on, the
  host writes the snapshot at most 10 times a minute, presence twice, and team
  notes only while typing; followers write presence twice a minute.
- Updates arrive every few seconds, not keystroke by keystroke; there are no
  live cursors.
- Text in the workspace's team notes is plain text: formatting made in Google
  Docs is kept outside the part that changed.

## Code and tests

| File | What it does |
|---|---|
| `extension/lib/workspace-share.js` | the two docs, snapshots, `WorkspacePublisher`, `WorkspaceLink`, comments, sharing |
| `extension/lib/team-notes.js` | finding *Your notes*, the smallest change, rebasing local typing |
| `extension/lib/workspace-page.js` | Google for the workspace page in both apps, and who this person is |
| `extension/map/collab.js`, `collab-view.js` | the workspace's presence, Share, comments, team notes and Follow |
| `extension/map/workspace-source.js` | where the page's call comes from: this computer, or a followed snapshot |

`test/unit/workspace-share.test.mjs` runs hosts and followers against
`test/mocks/fake-docs-client.mjs`: a fake Drive where each doc's sharing decides
what each person may read and write, over the same in-memory Google Doc model
(`test/mocks/gdocs-model.mjs`) as the live notes tests, which applies
`targetRevisionId` the way Google does. It covers publishing, following,
presence and clock skew, comments by each role, sharing, people typing in the
team notes at the same time, and lost access. The extension's end-to-end test
checks the workspace doc made with a real call, the published lines, sharing
mirrored without a second email, and the final snapshot.
