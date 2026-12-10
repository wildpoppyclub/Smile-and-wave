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
| Browser join page, Google Meet add-on | `documents`, `drive.metadata.readonly` | no | yes |

The web pages ask for both scopes at sign-in (`WEB_SCOPES` in
`web/web-shim.js`). `documents` reads and writes the two docs of a call, the
person's own or one shared with them; `drive.metadata.readonly` is used only by
the Google Meet add-on's side panel, to find the call that is on: the desktop
app's Meet pointer and the workspace docs, by their names (see
[The Google Meet add-on](#the-google-meet-add-on-finding-the-call-and-starting-the-app)).
The desktop app's `drive.file` covers the pointer too: it is a doc the app made.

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
| `saw-here-<person id>` | each person with edit access who has the workspace open | `{ name, role, at, asks?, left? }` (`kind: "saw-here"`) |

A part is created once, by appending a paragraph and naming its range
(`appendRegionRequests`, sent with the revision it was read at). After that it
is rewritten with `replaceNamedRangeContent`, by name. So writers never read,
change and write back each other's parts, and never clash. JSON is written on
one line, with U+2028 and U+2029 escaped (`encodeRegion`), because a Google Doc
would turn those into paragraph breaks.

A new workspace doc names its call notes doc from the start: `createWorkspace`
writes `saw-host` as `{ v: 1, kind: "saw-workspace", at: 0, doc: { id, url, title } }`
(`workspaceTemplateRequests`). `at: 0` means the host has shared nothing yet,
so whether a call has started is judged by `at > 0`, never by the notes doc's
id being there. With it, `locateWorkspace` finds the call from the workspace
doc's link before the first snapshot is written. (Before 1.6.14 the part held
only `{ v, kind, at: 0 }` until the first snapshot.) The doc's name always ends
with *Smile & Wave workspace*: the Google Meet add-on finds calls by it.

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
  or the host lost access to it (its own read or write answers 403 or 404), it
  stops and says so. A sharing mirror that fails is not that: Drive also
  answers 403 when it is asked too often, which says nothing about the
  workspace doc. The mirror is tried again at the next check, a minute later,
  and the call goes on being published meanwhile. (Before 1.6.14 a 403 or 404
  from the mirror stopped the publishing for the rest of the call.)
- After an error it waits longer each time: 4, 8, 16 and 32 seconds, then a
  minute, and it tries again at its next 6-second turn after that. Its trouble
  goes to the host: the extension's call page shows it once, and the workspace
  page puts a dot on **Share** (`callView.doc.trouble`) and says why in the
  Share dialog until a write gets through again.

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
is on screen; the host's own page, which has the call locally, reads it every 6
seconds (`hostMs`), only to see who is here and what the followers ask the map
(the `asks` in their parts). Hidden pages read every 30 seconds. Once the
snapshot says the call ended, the workspace doc is read every 30 seconds (only
who is here still changes; every 2 minutes while the page is hidden) and the
notes doc every 10, slowing to once a minute while nothing in it changes. Each read job runs on its own timer
(`WorkspaceLink.loop`) and backs off after errors (`backoff`, up to five
minutes). A follower whose snapshot hasn't changed for 150 seconds during a
live or paused call is told the host's Smile & Wave has gone quiet (`hostQuiet`
in `collab-view.js`); the heartbeat above makes that mean something.

**A call that hasn't started yet.** A link can lead to a workspace doc with no
call behind it yet: the doc is made in one request and filled in by the next,
and Smile & Wave before 1.6.14 named the call notes only in its first
snapshot. `WorkspaceLink.start()` tells such a doc (it has the host's part with
no notes doc named, or no parts yet and a name ending *Smile & Wave workspace*)
from a doc with nothing to follow. It stays `connecting` and looks again,
waiting 5, 10 and 20 seconds between looks, and a last time at the one-minute
mark (`SHARE_TIMING.startingMs`). Then it settles on `missing`, says *Nothing
has been shared here yet: the host's Smile & Wave hasn't started this call.
Open the link again once the call is on.*, and stops looking. A doc with no
workspace at all is `missing` at once, as before. While it is still looking,
hiding the page doesn't cancel the next look, and showing it again looks at
once (`finding`, `startAgain`); the same now holds for the retry after a
network error at the start. A workspace doc made by 1.6.14 or later is found
straight away (see *Two docs per call*): its follower is `live` with a snapshot
whose `at` is 0, and reads *Waiting for … to share the call…* until the first
snapshot arrives.

**A call nothing is mapping.** The snapshot already says whether the host's map
is running: a call that is live or paused, whose map state is missing, `ended`
or another discussion's, has no map (`mapOffView` in `collab-view.js`, the same
test as the Ask bar's; no field was added for it). The title bar then reads
*Listening · map off* (a paused call keeps *Paused*), and the five map views
that would say "nothing yet" say so instead. A follower is told the host's map
is off, and that the notes and the transcript still update (only the
transcript, when the snapshot's `call.notes` says the host's AI notes are
off). The host's own page says why (the map is switched off, it has no Claude
key, or it isn't running) with a link to the right Settings section, from its
own `enterpriseMap` setting and whether a Claude key is saved. On the host's
own page nothing is said in the call's first 10 seconds (`MAP_START_MS`): there
the map's state can arrive a moment after the call's.

**Following from a browser.** A follower can also use the web build of the
page (`dist-web/join/`, built by `scripts/build-web.mjs` and published on
GitHub Pages), opened with the doc's id or link after `#`. It runs the same
`WorkspaceLink`, but `pageGoogle()` gets its access tokens from Google Identity
Services in the browser (`window.sawWeb.google`, `web/web-shim.js`) instead of
from an extension or app. Those tokens are short-lived and there is no refresh
token: when one runs out, the page asks Google for another, and shows its
sign-in dialog again if the browser blocks that.

On the join page a token lives in memory only. The Google Meet add-on's pages
(the ones built with a `saw-meet-frame` meta tag) also keep it for the browser
tab, because Meet makes the side panel's page anew each time the panel is
opened: `sessionStorage["sawWebSession"] = { v: 1, client, token, exp, email, name }`,
never `localStorage`, and nothing that renews itself. A page takes it up at
load unless it runs out within a minute or was made for another client ID, and
clears it otherwise. **Switch account** clears it before the reload. Google is
not asked to revoke the token: Google's revoke ends everything the account
granted this OAuth app (every scope, and by Google's rules for clients of one
Cloud project possibly the desktop app's sign-in too, in the middle of a call),
not this one token, which runs out by itself within the hour. A page drops the
kept copy when Google refuses its token (a 401, or no Google Drive at sign-in),
but only while that copy is still the page's own token (`kept.drop`): the
other frame of the tab may have kept a newer sign-in since, and dropping that
would send it back to the sign-in dialog. A sign-in that comes without the
Docs scope or without an address clears it outright. A token within a minute
of running out is not used again, and the next one takes its place.
The side panel and the main stage of one Meet tab share it: a `storage`
listener reloads a frame when the other one signed out or signed in as someone
else. Where storage is blocked, the token stays in memory. Any page of this
origin running in that tab could read the kept token; the Start listening
window (below) removes the copy a browser may hand it.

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

## The Google Meet add-on: finding the call and starting the app

The add-on (`web/meet-addon.js`, on top of the join page) runs in Meet's side
panel and on its main stage. For how to use it, see the README's
[Google Meet add-on](../README.md#google-meet-add-on).

**Which call is on.** After sign-in the side panel asks `sawWeb.findCalls()`
(`web/web-shim.js`) every 8 seconds, for as long as it is open:

1. First, the calls named by the desktop app's Meet pointers that this account
   can read (see *The Meet pointer* below), each counted as changed just now,
   by Google's clock, and read and judged in steps 3 and 4 like a doc the
   search found. A call a pointer says has ended is `ended`, with no read.
2. A Drive search by name (`drive.metadata.readonly`): Google Docs whose name
   contains *Smile & Wave workspace*, not in the trash, the 10 most recently
   changed. Only names that end with it count, and a doc a pointer named
   counts once. The search finds the calls no pointer names: one someone else
   shares with this account, or one from a desktop app before 1.6.15. Drive
   lists a doc made or shared a moment ago only a minute or two later (seen
   in a real call: about 1.5 to 2 minutes), so such a call opens that late.
3. Drive's dates say which docs changed lately, not which call is on: everyone
   who has a call open keeps writing "I'm here" into its doc after it ended,
   and a doc made a moment ago has no call in it yet. So each doc that changed
   in the last 4 minutes (`LIVE_MS`) is read (`readWorkspace`), and its state
   is the host's own word: `starting` (no snapshot yet, `at` still 0, or no
   notes doc named), `live`, `paused` or `ended`. "Changed in the last 4
   minutes" is by Google's clock: the search's own `Date` header (the page's
   clock if it can't be read) against the docs' `modifiedTime`, so a computer
   whose clock is off still finds the call. A doc that can't be read just now
   is `unread`: not live this time round, and no sign that its call ended.
4. A call is live when its state is `live` or `paused` and the host's
   heartbeat keeps coming. The heartbeat is the snapshot's `at`, written at
   least once a minute. Seen for the first time it counts from its own time
   (never from the future); after that, from when this page saw it move
   (`hostAlive`). Four minutes without it and the call is no longer on. So a
   host whose clock is off neither flickers nor stays on after it stopped.

The newest live call opens by itself, unless one of the live calls is open
already. The call that is on wins over one opened by link or remembered for the
meeting. With no live call the panel shows **Start listening** and says which
case it is: *Smile & Wave is starting this call…*; for a minute after a press,
*Starting Smile & Wave on your computer… If the small window asks, choose Open
Smile & Wave.*; *That call has ended. Press Start listening for this one.*
(only for a call the search or a pointer lists); or *No call is on for <address>
yet.* From the end of a press's first minute until five minutes after it,
while this browser knows no Meet pointer for the account (`findCalls()`
returns how many it knows, as `pointers`), the last two give way to *Waiting
for your call. The first time, Google can take a minute or two to show Smile &
Wave’s calls to <address>.* Without a pointer, the call the press brings is
found by the search alone, a minute or two late, so they wouldn't be true yet.
But while the bar shows a call as on, a look that finds no live call
and can't read that call's doc (`unread`: the call open in the panel, or one
that was live at the last look that found one) leaves the bar and its line as
they are. It looks again after 2.5 seconds, then every 8, for at most 4
minutes after the call was last seen on (`UNREAD_MS`, as long as `LIVE_MS`).
So a moment's trouble at Google doesn't end the call in the panel.
For 60 seconds after a press, and for at most 60 seconds while a call is
starting, it looks every 2.5 seconds. Twelve seconds after a press that
brought no call it adds a hint: look at the app (the first time, it asks
whether to share), it needs 1.6.14 or later, or get the desktop app. The part
about the question is left out when the Start listening window said that the
address couldn't go into the link (below). A search that fails is said once
and tried again after 5 seconds, doubling to a minute: the panel never stops
looking. A 401 is retried once with a new token. A refused Drive scope (the
box left unticked at sign-in) drops the kept sign-in, if it is still this
page's own (see above), and opens the paste-a-link dialog, once, while no call
is open. Such a search is tried again every minute.

**The Meet pointer.** Every call is two new docs, and Drive's search lists a
doc made or shared a moment ago only a minute or two later, so a call found by
the search alone opened that late, after every press of Start listening. So the
desktop app (1.6.15 and later) keeps one more Google Doc for each Google
account it is connected as, *Smile & Wave · Google Meet calls*
(`extension/lib/meet-pointer.js`), and writes into it which call is on. The
side panel finds that doc once, by its name, and from then on reads it by id,
which is never late: the call it names opens at the panel's next look.

The doc holds a short note in small grey italics (what it is for, and to leave
it as it is) and one part, the named range `saw-meet-pointer`, with one line of
JSON written with `encodeRegion`, as in the workspace doc:
`{ v: 1, kind: "saw-meet-pointer", at, owner, call }`. `owner` is the app's
Google address, and `call` is `null` or
`{ workspaceId, notesId, title, startedAt, state }`, with `state` `live`,
`paused` or `ended`. It holds nothing the call's own docs don't say.
`writePointerRequests` replaces the part where it was; a part someone deleted
is written again at the end, and two parts become one. Only the owner can write
the doc, and what is read from it is cleaned (`cleanPointer`): the ids must be
doc ids, the title loses control and bidi characters and is cut at 200
characters, and a state that isn't one of the three counts as `live`.

In the desktop app (`app/renderer/app.js`), the pointer's id is kept for each
connected address in the settings file's `local` part, as `meetPointers`
(`{ <address in lower case>: <doc id> }`, the last 10 accounts). Another
account connecting gets its own pointer, and an account connected again uses
its own again, which its readers' panels already know. The app makes the
pointer (`createPointer`, only once the main process says it is connected as
that account) when Google is connected and accounts are approved: at the start,
when the list changes, and when Google connects. At the latest it makes it with
a call's docs, when the call has a workspace doc, whether or not accounts are
approved: the owner's own panel reads it too. It shares the pointer
(`sharePointer`: a `reader` permission through `addPermission`, no email, never
the owner) with every approved account when it is made, at the start, when the
list changes, when Google connects, and once per call. Then it takes off the
reader shares of anyone who is neither approved nor the owner: an account taken
off the list (**Stop sharing**, or a list cleared when another Google account
connected) would otherwise go on learning which calls come next. A refusal for
one account is logged, and the others still get it.

The app writes the pointer (`writePointer`) when the call's first share run is
done: once the publisher's first snapshot got through and `shareWithMeet` gave
the call to every approved account (at once when none is approved). So the
pointer never sends a panel to docs its account can't open yet, unless Google
refused that account the call. Then it writes it again when the call is paused
or resumed (only when that changes) and when it stops (`ended`). Each write
says the call's state when it runs, and a later call takes the pointer over.
Only calls with a workspace doc are named: the add-on follows a call through
it. Pointer jobs run one at a time (`pointerChain`, like `shareChain`), each
given 60 seconds. A job that fails only goes to the console: the pointer makes
Meet quicker, and it never stops or delays a call. A write that Google answers
with 404 or 403 (the doc was deleted, or is no longer this account's to write)
makes a new pointer, shares it and writes it; a share answered with 404 makes a
new one, once. Quitting the app during a call writes no `ended`, as the
snapshot doesn't either: the panel goes by the host's heartbeat. A pointer in
Drive's trash still reads and writes by id, so the app and the panels that
know it carry on; a panel that doesn't know it yet can't find it, because the
search leaves the trash out.

In the side panel (`pointedCalls` in `web/web-shim.js`), the ids are kept for
each signed-in address in the browser's local storage, as `sawMeetPointers`
(`{ <address in lower case>: [up to 5 ids, newest first] }`, 10 addresses at
most; in memory where storage is off). While the panel knows none for the
account, each look also asks Drive for pointers (`POINTER_QUERY`: that exact
name, not in the trash, `files(id,name)`, the 5 most recently changed) and
keeps what it finds. With one known, it still asks once each time the panel
opens and every 10 minutes (`POINTERS_AGAIN_MS`): a pointer that still reads
but is no longer written (the app's settings reset, or another account
connected to it) would otherwise hide a new one. Each look reads every known
pointer by id (`fetchPointer`, a Docs API GET with the page's token). A 403 or
404 forgets that id (deleted, or no longer shared with this account); a read
that fails for a moment (429, 5xx, offline) uses what that pointer said last.
The panel never writes or shares a pointer. A doc that someone else shares
under the same name is read the same way, and the call it names is judged by
its own snapshot, like any call shared with the account.

**Start listening never navigates the add-on's frame.** Meet lets that frame
show only https pages of the add-on's own origins. A link to a custom scheme in
it replaces the whole panel with the browser's "This content is blocked" page,
which is what the 1.6.13 button did. So `#meetListen` is a button whose click
calls `window.open` at once (no `await` before it) on a page of our own,
`web/listen.html`, in a small window, with the panel's Google address and the
meeting's code in the fragment:

    …/web/listen.html#as=<address>&m=<meeting code>

Never in a query string: a query reaches the web host's logs, a fragment
doesn't. `meet-addon.js` doesn't know the app's link at all. When `window.open`
hands nothing back, the panel shows a plain link to the same page
(`rel="opener"`) and carries on as started, because under some pages' opener
policy the window opens and no handle comes back.

The Start listening window (`web/listen.js`) is a static page with a strict
policy of its own (`default-src 'none'`, scripts and styles from this site
only, nothing inline), and it does nothing inside a frame but offer a tab of
its own. As written, `listen.html` holds no link to the app and shows only its
title and *Opening Smile & Wave from this page needs JavaScript.*, which is
true whether or not its script runs: in a frame sandboxed without scripts
there is nothing to click that opens the app. The script gives the button its
link and shows the rest, in a window of its own. It cleans the two values and
builds the link with `buildListenLink`. An address `cleanAccount` refuses (one
with an apostrophe, say) is left out of the link, and the window says
*Smile & Wave can’t be told this Google account’s address, so it won’t ask to
share your calls with it.*, without repeating the address.

The panel vouches for the window it opens. Right before `window.open`, and
when its plain link is clicked, it sets `window.sawListenAsk = { href, at }`
on its own window: the window's exact address, and the time. Only a page of
this site can read or write that. The window hands the link to the browser by
itself only when its opener is a page of this site that carries a mark for the
window's own address, less than 30 seconds old (`askedByPanel`, read in the
same `try` as the origin check). It deletes that mark, so one press makes one
window that asks, and it asks once, after its `load` event, and not on a
reload. A same-origin opener is not enough by itself: an opener is a window,
not a page, and whoever opened this window can send their own window to any
page of this site before sending this one here. Opened any other way it shows
its **Open Smile & Wave** button and waits for a click: a browser told to
always allow this site to open Smile & Wave would otherwise start the app for
any page that sent someone here. Its line about the account is then a warning,
*This link asks Smile & Wave to share your calls with <address>. Go on only if
that is your own Google account.*, and it doesn't say that it closes by
itself. It has no `message` listener and keeps nothing. Every 2 seconds it
posts `{ type: 'saw-listen-here', account }` to a same-origin opener, so a
panel that holds no handle to it can take one from the message. `account` says
whether the window had an address it could put into the link; when it is
`false`, the panel's hint leaves out the question. The panel closes the window
once a search finds a live call.

**The link.** `smileandwave://listen?as=<address>&m=<meeting code>`, both parts
optional, built and read only by `extension/lib/listen-link.js`.

- `cleanAccount` keeps a plain ASCII address, in lower case (letters, digits
  and `. _ + -` before the `@`, a dotted host name after it, 254 characters at
  most), and `cleanMeeting` a short code of letters, digits, `-` and `_`.
  Anything else becomes `''`.
- `parseListenLink(link)` has two answers for a link that isn't right, and the
  difference matters. A string that is not exactly a listen link (another
  scheme or host, a path, a port, a user name, a `#`, a space or control
  character, over 512 characters) is `null`: not ours, left alone. A listen
  link whose details are in any way odd (an unknown key, a key twice, an empty
  value, an address or code that isn't clean) is
  `{ as: '', m: '', dropped: true }`: the app still takes it as a link with
  no account (it starts listening if no call is on), keeps none of the details
  (never half a link), and says that the account details could not be read.
- `listenLinkFromArgv(argv)` reads it from a command line (Windows and Linux;
  macOS sends `open-url`). Only arguments that begin with the scheme count, and
  more than one of them drops the details.
- `m` is a label nobody checked: nothing is decided by it.

**In the desktop app.** Only the installed app registers the scheme
(`claimsLink` in `app/listen-accounts.js`: packaged, with neither
`SAW_USER_DATA` nor `SAW_NO_LINK=1` set), again on every start. On Windows `--`
goes between the program and the link, so nothing inside a link can be read as
a switch. `listenNow(link)` in `app/main.js` takes a link the operating system
delivered:

- It numbers the request and sends the main window
  `{ type: 'listen', id, as, m, trusted, dropped }`, again after 1.5 and 4
  seconds with the same id; the window takes each id once. `trusted` means `as`
  is the connected Google account or an approved one, and the window is told
  `as` only then. `unasked` is added when the account needs the question but
  isn't asked about now (below): `'open'` or `'many'`, never the address.
- With no call on, a link starts one whoever sent it, without waiting for any
  answer. A paused call is resumed only by a trusted link: any other leaves it
  paused, and the window says to press Resume. The window never starts from a
  link while **Listen to** is a microphone (that is the test that rewrites
  your own words). A hidden main window comes up without taking the keyboard.
  Setup open over it steps aside (`uncoverForLink`) when a Deepgram key and
  the cable are there, without being saved as closed: closing it is the
  person's choice. (Since 1.6.15 setup comes back by itself at a start only for
  what listening needs, the Deepgram key or the cable, never for an optional
  step.) Then the window says what the link did.
- Only for a trusted link does the window turn on live notes,
  `liveNotesWorkspace` and `enterpriseMap` (saved), make the call's doc and, if
  that has none, its workspace doc (`ensureWorkspace`), and share.
- When `as` is a clean address, Google is connected, and `as` is neither the
  connected account nor approved, the main process asks at once, in a system
  dialog (`shareQuestion`): *Share your calls with <address>?*, with **Share**
  and **Don't share**, the second being the default. No page can raise or
  answer it, and no IPC channel adds an account (`meet:accounts` reads the
  list, `meet:forget` shortens it). One question at a time: a link for the same
  account while it is open is answered with it, and brings the main window,
  with the question, to the front (`showControl`; never for another account).
  A link for another account meanwhile is not asked about (`unasked: 'open'`),
  and at most 5 different addresses are asked about in one run of the app
  (`MAX_ASKED`; a sixth is `unasked: 'many'`). For either, the window adds a
  sentence to its notice that says it didn't ask and what to do, without the
  address, and keeps the notice 60 seconds instead of 20. It doesn't bring
  itself forward for that: a page could keep doing so. A refusal isn't
  remembered. On **Share** the account is stored and a trusted `listen`
  command follows, marked `answered: true`. It turns the three settings on
  and shares the call that is on, live or paused, but never starts or resumes
  a call: with no call on it does nothing, and a paused call stays paused.
- The list is `meet: { owner, accounts }` in the settings file
  (`smile-and-wave.json`), beside `google`: at most 10 addresses, the newest
  kept, never the owner's own. It belongs to the connected Google account: a
  different account connecting clears it, and **Disconnect** keeps it (nothing
  is shared while disconnected). The Meet pointers' ids are in the same file
  (see *The Meet pointer* above).

Every call's two docs are shared with every approved account (`shareWithMeet`
in `app/renderer/app.js`, through `shareWithAccount`, see *Sharing*): when the
publisher's first snapshot gets through (every call, however it was started),
when the list changes during a call, and after a trusted link. When that first
run is done, the Meet pointer names the call (see *The Meet pointer* above).
Once per call and account, and one run at a time (`shareChain`): two runs at
once would write permissions to the same doc together, and Drive keeps only
the last of changes made together. Each account's share is given 60 seconds:
Google's client has no timeout of its own, and one request that never answered
would otherwise hold up every later share. One that runs out counts as a refusal (*Google did
not answer in time.*). A refusal from Google doesn't stop the call. It is said
in a notice that names the account, and the main window comes forward with it.
The *Google Meet add-on* row then shows Google's message under that account,
and the row's dot turns grey, until a later try gets through, the call ends, or
the account is taken off the list (`meetRefused`). It is tried again only when
a new trusted link asks. A call whose doc has no workspace doc is not shared
this way. While live notes are off, the row says *Not shared while live notes
are off:*; while following is off and the call that is on (if any) has no
workspace doc, *Not shared while following is off in Settings:*; while a call
is on whose workspace doc couldn't be made, *This call isn't shared: press
Start listening in Meet to share it with:* (a trusted press makes it and
shares). Each has a grey dot, like *Not shared while Google is not
connected:*. Turning following on during a call makes that call's workspace
doc (`ensureWorkspace` from the storage listener). No workspace doc is made
while following is off: it stays the person's own choice. Long addresses in the row wrap
rather than being cut short, so a look-alike can be told apart.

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

`shareWithAccount(client, { notesId, workspaceId }, email)` is the share the
desktop app makes by itself for the accounts approved for the Google Meet
add-on (above). It never sends an email: it adds a `writer` permission on the
notes doc with `addPermission` (`sendNotificationEmail=false`), then mirrors
the workspace doc. The notes doc always goes first, because the mirror takes
off the workspace doc whoever the notes doc lacks. It resolves to `'owner'`
(the address owns the notes: nothing is written), `'had'` (the address already
has the notes, with whatever role: the notes doc is left as it is and the
workspace doc is mirrored) or `'shared'`, and rejects with Google's own error.
If the mirror fails after the notes doc was shared, calling it again answers
`'had'` and finishes the workspace doc, which is why the desktop app counts an
account as done only when the call resolved.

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
  most 15 times, only while typing. The desktop app's Meet pointer is written
  once when the call is shared and once at each pause, resume and stop.
  Followers write presence twice a minute, plus their own team notes and
  comments.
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
| `extension/lib/workspace-page.js` | Google for the workspace page in both apps and on the web pages, and who this person is |
| `extension/lib/join-link.js` | the "Join in the browser" link and its base URL |
| `extension/lib/listen-link.js` | the `smileandwave://listen` link: building it, and reading it from a link or a command line |
| `extension/lib/meet-pointer.js` | the Meet pointer: making the doc, writing which call is on, sharing it read-only, reading and cleaning it |
| `extension/map/collab.js`, `collab-view.js` | the workspace's presence, Share, comments, team notes and Follow, and what a call nothing is mapping says |
| `extension/map/workspace-source.js` | where the page's call comes from: this computer, or a followed snapshot |
| `web/web-shim.js` | what the web pages need in place of the extension: Google sign-in in the page, the sign-in kept for a Meet tab, `findCalls` and the Meet pointers it reads |
| `web/meet-addon.js` | the Google Meet side panel and main stage: finding the call, **Start listening**, the map on the main stage |
| `web/listen.html`, `web/listen.js` | the Start listening window |
| `app/listen-accounts.js` | which copy of the desktop app takes the link, and the Google accounts calls are also shared with |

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

What 1.6.14 added is covered too. `test/unit/workspace-share.test.mjs`: the
template naming its notes doc, a follower who opens a workspace doc before its
call has started (it keeps looking, is in once the host publishes, gives up
after a while, and goes on looking when the page was hidden and shown again),
a refused sharing mirror not ending the call for followers, and
`shareWithAccount` (no email, the notes doc first, one permission each when it
overlaps the host's own check). The fake Drive records whether a share sent an
email (`notified`), so "no email" is checked, not assumed.
`test/unit/collab-view.test.mjs` pins what a call nothing is mapping says.
`test/unit/listen-link.test.mjs` covers the link (odd details, hostile command
lines) and `test/unit/listen-accounts.test.mjs` which copy registers it, who is
asked, why an account isn't (never by its address) and what Share and Stop
sharing do. `test/unit/app-markup.test.mjs` pins what a link may start or
resume in the main window and what the *Google Meet add-on* row says.
`test/web/meet.mjs` (part of `npm run test:web`) runs the side panel inside a
stand-in for Google Meet's page: Start listening opens the window and leaves
the frame alone, the window asks for the app once and only for the panel's own
press (not for another site, even one that first sent its own window to a page
of this site), the sign-in is kept for the tab (Switch account sends Google no
revoke request, and a refusal in one frame doesn't drop a newer sign-in the
other kept), and which call counts as on (also when a read of the call's doc fails,
or the computer's clock is five minutes fast). The desktop app's end-to-end
test (`test/app/run-app-e2e.mjs`) hands the app Start listening links as the
system would, to a second copy and to an app that isn't running, and checks who
is asked, what is turned on, and that both docs go to an approved account with
no email once the first snapshot is in.

What 1.6.15 added. `test/unit/meet-pointer.test.mjs` runs the Meet pointer
against the same fake Drive: a new pointer holds the note and an empty part;
a call, its pause and its end are written into one part; a deleted part is
written again and two parts become one; an approved account reads it with no
email sent and can't write it; odd values are cleaned.
`test/unit/app-markup.test.mjs` pins how the desktop app makes a pointer for
each Google account, shares it with the approved accounts only, writes it once
the call is shared and then paused, live and ended, one write at a time, and
makes it again when it is gone. `test/web/meet.mjs` runs the side panel
against a Drive search that lists a new doc two minutes late, as Google's does
(`drive.searchLagMs` in the fake Drive of `test/web/run-web.mjs`): the first
time, the panel says it is waiting while Drive has listed nothing, and five
minutes after the press the usual line comes back; once Drive lists the
pointer, its id is kept and the call opens; after a Stop and a Start the next
call opens within two looks, although the search never listed it; a call the
pointer says has ended is said to have ended; the panel only reads the
pointer; and a pointer Google says is gone is forgotten and looked for again.
