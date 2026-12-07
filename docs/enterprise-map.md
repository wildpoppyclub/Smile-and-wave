# Enterprise map: design notes for contributors

While people talk, Smile & Wave sketches the business architecture of the
enterprise (or enterprises) they are discussing, using the business
architecture concepts of the TOGAF Standard:

- **Value streams**: the end-to-end stages that deliver a result of value to a
  stakeholder, from a trigger to the value received.
- **Business capabilities**: what an enterprise is able to do, in levels
  (level 1 broad areas, level 2 and 3 detail) and tiers (strategic, core,
  supporting). Concerns raised in the call are a heat map.
- **Organization map**: the business units, teams, roles and outside parties
  (customers, partners, suppliers, regulators) and how they work together. It
  is a network, not an org chart.
- **Cross-maps**: capabilities enable value stream stages, organization units
  carry out capabilities and take part in stages.

Every call is a **discussion** with its own **boundary**: a scope statement, the
elements the conversation is really about (inside), what it only touched or
parked (outside, with a reason), its breadth (enterprises), depth (capability
level), time (current or target state) and the questions to ask next. The map
itself keeps growing across calls, so the boundaries of many discussions add up
to a picture of the whole enterprise. The map is never complete; each boundary
says what the discussion covered.

All descriptions in this repository, the prompt included, are written in our
own words. Do not copy text from The Open Group's publications into the code,
prompts or docs.

## Who owns which files

| Area | Files |
|---|---|
| Model, Claude step, live session (desktop session) | `extension/lib/enterprise-map.js`, `extension/lib/enterprise-mapper.js`, `extension/lib/map-session.js`, `extension/lib/live-doc.js`, `extension/lib/gdocs.js`, `extension/lib/settings.js`, `test/unit/enterprise-map.test.mjs`, `test/e2e/mock-server.mjs` |
| Desktop app wiring (desktop session) | `app/**`, `test/app/**`, `package.json`, `package-lock.json`, `extension/manifest.json` (version) |
| Map window (map session) | `extension/map/**`, `test/unit/map-layout.test.mjs`, `test/map/**` |
| Chrome extension wiring, settings page, README (extension session) | `extension/offscreen/**`, `extension/background.js`, `extension/popup/**`, `extension/options/**`, `README.md`, `test/e2e/run-e2e.mjs` |

## Storage

- `chrome.storage.local["enterpriseMap"]`: the map (shape below). In the
  desktop app this is the app's own store (same API through the chrome bridge).
- `chrome.storage.session["enterpriseMapLive"]`: what the live call is doing:

```json
{
  "discussionId": "d-1796652300000",
  "state": "listening",
  "message": "",
  "at": 1796652360000,
  "lastChanges": { "added": ["cap-credit-assessment"], "touched": ["vs-onboard-shipper"], "removed": [], "at": 1796652360000 }
}
```

`state` is one of `listening` (waiting for enough new lines), `updating` (Claude
is working), `updated`, `error` (see `message`), `ended`. Pages re-render on
`chrome.storage.onChanged` for either key.

## The map

```json
{
  "version": 1,
  "createdAt": 1796652300000,
  "updatedAt": 1796652360000,
  "enterprises": [
    { "id": "ent-acme", "name": "Acme Logistics", "description": "Freight forwarder; the speakers' company",
      "discussions": ["d-1796652300000"], "firstSeen": 1796652300000, "lastSeen": 1796652360000 }
  ],
  "orgUnits": [
    { "id": "org-sales", "name": "Sales", "enterprise": "ent-acme", "kind": "business_unit", "parent": "",
      "description": "", "status": "stated", "discussions": ["d-1796652300000"], "firstSeen": 0, "lastSeen": 0 },
    { "id": "org-shippers", "name": "Shippers", "enterprise": "ent-acme", "kind": "customer", "parent": "",
      "description": "Companies that book freight", "status": "stated", "discussions": [], "firstSeen": 0, "lastSeen": 0 }
  ],
  "relationships": [
    { "id": "rel-org-sales--serves--org-shippers", "from": "org-sales", "to": "org-shippers", "kind": "serves",
      "label": "manages the accounts", "discussions": [], "firstSeen": 0, "lastSeen": 0 }
  ],
  "capabilities": [
    { "id": "cap-customer-management", "name": "Customer Management", "enterprise": "ent-acme", "level": 1,
      "parent": "", "tier": "core", "description": "", "orgUnits": ["org-sales"],
      "concern": { "level": "none", "note": "" }, "status": "inferred", "discussions": [], "firstSeen": 0, "lastSeen": 0 },
    { "id": "cap-customer-onboarding", "name": "Customer Onboarding", "enterprise": "ent-acme", "level": 2,
      "parent": "cap-customer-management", "tier": "core", "description": "", "orgUnits": ["org-sales"],
      "concern": { "level": "high", "note": "Takes about six weeks" }, "status": "stated", "discussions": [], "firstSeen": 0, "lastSeen": 0 }
  ],
  "valueStreams": [
    { "id": "vs-onboard-shipper", "name": "Onboard Shipper", "enterprise": "ent-acme",
      "trigger": "A shipper signs a contract", "triggerStakeholder": "org-shippers",
      "valueProposition": "The shipper can book freight", "status": "stated",
      "discussions": [], "firstSeen": 0, "lastSeen": 0,
      "stages": [
        { "id": "stg-collect-details", "name": "Collect Details", "description": "",
          "entrance": "Contract signed", "exit": "Profile complete", "valueItem": "Verified shipper profile",
          "stakeholders": ["org-sales", "org-shippers"], "capabilities": ["cap-customer-onboarding"],
          "concern": { "level": "high", "note": "Takes about six weeks" }, "status": "stated",
          "discussions": [], "firstSeen": 0, "lastSeen": 0 }
      ] }
  ],
  "discussions": [
    { "id": "d-1796652300000", "title": "Call · 7 Dec 2026, 14:05", "host": "CABLE Output",
      "startedAt": 1796652300000, "endedAt": 0, "updatedAt": 1796652360000, "updates": 3, "lines": 42,
      "boundary": {
        "scope": "Onboarding new shippers at Acme, from signed contract to first booking.",
        "enterprises": ["ent-acme"],
        "inside": ["vs-onboard-shipper", "cap-customer-onboarding", "org-sales"],
        "outside": [ { "id": "", "name": "Pricing", "reason": "Parked for next week" } ],
        "depth": "level_2",
        "horizon": "current"
      },
      "questions": ["Who approves credit limits for new shippers?"] }
  ]
}
```

Values:

- `orgUnits[].kind`: `business_unit`, `team`, `role` (inside the enterprise) or
  `customer`, `partner`, `supplier`, `regulator`, `other_external` (outside parties).
- `relationships[].kind`: `serves`, `supplies`, `partners_with`, `regulates`,
  `oversees`, `reports_to`, `hands_off_to`, `collaborates_with`. All directed
  (from → to) except `partners_with` and `collaborates_with`.
- `capabilities[].level`: 1, 2 or 3, always one more than the parent's. `tier`:
  `strategic`, `core` or `supporting`; children carry their level 1 root's tier.
  A capability without a parent can have level 2 or 3 (its parent is unknown).
- `concern.level` (capabilities and stages): `none`, `low`, `medium`, `high`.
  This is the heat map. `note` says why, in neutral words.
- `status`: `stated` (said in a call) or `inferred` (added by Claude to make the
  sketch hang together). Draw inferred elements dashed or lighter.
- `boundary.depth`: `level_1`, `level_2`, `level_3`. `boundary.horizon`:
  `current`, `target`, `both`, `unclear`. Domain is always business architecture.
- Every element carries `discussions` (the calls that mentioned it),
  `firstSeen` and `lastSeen` (ms timestamps).
- Ids are lowercase with a type prefix: `ent-`, `org-`, `cap-`, `vs-`, `stg-`,
  `rel-`, discussions `d-<start ms>`. Stage ids are unique across the map.
- Text in the map comes from a model reading other people's words: render it
  with `textContent` or DOM APIs, never `innerHTML`.

## What a boundary covers

What a call says or changes goes inside its boundary, except elements Claude
inferred to make the sketch hang together (they show as context). Claude can
also list elements from earlier calls as inside, and puts what the call only
touched or parked outside with a reason. Outside entries stay until Claude
lists them as inside again. When a call says an element is wrong, it is
deleted only if no other call mentions it; otherwise this call drops its
mention and lists it as outside, with the reason.

`boundaryOf(map, discussionId)` returns
`{ discussion, inside: Set, context: Set, enterprises: Set, outside: [] }`:

- `inside`: the boundary's `inside` ids that still exist, minus the `outside`
  ids. A value stream inside brings all its stages inside.
- `context`: what is needed to draw the inside elements but isn't inside: the
  value stream of an inside stage, ancestors of inside capabilities and units,
  trigger stakeholders, the units and capabilities a stage or capability points
  at (and their ancestors). Draw context faded.
- `enterprises`: the boundary's enterprises plus those of inside and context elements.
- `boundaryOf(map, null)` is the whole map: `inside` is `null`, meaning everything.

## Module APIs

`extension/lib/enterprise-map.js` (pure data, no I/O):

| Export | What |
|---|---|
| `MAP_KEY`, `MAP_LIVE_KEY`, `MAP_VERSION` | `'enterpriseMap'`, `'enterpriseMapLive'`, `1` |
| `ORG_KINDS`, `EXTERNAL_KINDS` (Set), `REL_KINDS`, `TIERS`, `CONCERNS`, `DEPTHS`, `HORIZONS` | the values above |
| `LABELS` | display names: `LABELS.org[kind]`, `LABELS.rel[kind]`, `LABELS.tier[tier]`, `LABELS.depth[depth]`, `LABELS.horizon[h]`, `LABELS.concern[level]` |
| `emptyMap()`, `normalizeMap(raw)` | a new map; a stored value made safe to use (empty map if missing or broken) |
| `indexMap(map)` | `{ byId: Map(id → { type, item, stream }), get(id), type(id), streamOf(stageId) }`; types: `enterprise`, `orgUnit`, `capability`, `valueStream`, `stage`, `relationship` |
| `boundaryOf(map, discussionId \| null)` | see above |
| `mapStats(map, discussionId \| null)` | `{ enterprises, valueStreams, stages, capabilities, orgUnits, relationships }` counts inside the boundary (or the whole map) |
| `statsLine(stats)` | `"2 value streams · 9 capabilities · 6 units"`, or `"Nothing mapped yet"` |
| `applyUpdate(map, update, { discussionId, at })` | merges one Claude reply; returns `{ map, changes: { added, touched, removed } }` |
| `startDiscussion(map, { id, title, host, startedAt })`, `endDiscussion(map, id, at)` | new map with the discussion record added or closed |
| `removeDiscussion(map, id)` | new map without that discussion; elements no other discussion mentions are removed too |
| `docText(map, discussionId)` | plain text of the discussion's map for the call's Google Doc |

`extension/lib/enterprise-mapper.js`: `new EnterpriseMapper({ apiKey, baseURL, model })`,
`await mapper.update({ userContent, signal, onPartial })` → `{ update, refusal, error }`; and
`buildMapUserMessage(...)`, `MAP_SYSTEM_PROMPT`, `MAP_REPLY_SHAPE`, `parseMapReply(text)`,
`partialMapReply(text)`.

A reply is one JSON object in the shape above (the keys of `MAP_REPLY_SHAPE`),
described in the prompt rather than enforced as a strict schema: a schema for
the whole sketch is too large for the API's constrained decoding ("compiled
grammar is too large"). Every key is optional and a reply carries only what
changed (an element's id and name plus the fields that change), so replies are
short and quick; `applyUpdate` keeps whatever a reply leaves out. `{}` means
nothing new. `parseMapReply` tolerates a code fence or stray text around the
object. Thinking is off where the model allows it (`MODEL_PROFILES`), as for
the rewriter.

Replies stream. `partialMapReply(text)` reads a reply that is still coming in
and returns `{ update, items }`: every top-level value that is complete and the
complete items of the list being written (an element shows once all of it has
arrived; `questions` only once the whole list has). `onPartial(update)` is
called each time `items` grows.

`extension/lib/map-session.js`, used by the desktop app and the extension's offscreen document:

```js
const session = new MapSession({
  mapper: new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel }),
  store: {
    load: async () => map,          // the stored map (normalizeMap'd)
    save: async (map) => {},        // store it under MAP_KEY
    live: (state) => {},            // store it under MAP_LIVE_KEY (session area)
  },
  discussion: { id: `d-${Date.now()}`, title: 'Call · 7 Dec 2026, 14:05', host: 'meet.google.com' },
  emit: (event) => {},              // { kind: 'map', state, message, stats, discussionId, at }
});
await session.start();
session.addLine({ at, speaker, text });  // each final line of the call, both sides, original wording
session.docText();                       // current text for the Google Doc ('' when nothing yet)
await session.finish();                  // last update, marks the discussion ended
session.stop();                          // abandon without a last update
```

It sends Claude the new lines once three have come in (at most about every
8 s, and a line waits at most 15 s while people talk), one request at a time.

While a reply streams in, the session saves the map with what has arrived so
far, at most every 300 ms (`partialGapMs`), and reports `updating` with the
elements added so far in `lastChanges`, so the map window fills in element by
element. Each part is merged from the map as it was before the reply, so the
whole reply lands exactly as one update; if the map window changes the map
meanwhile (deleting a call), the session stops showing parts and merges the
whole reply into the changed map. `docText()` and the Google Doc only change
with whole replies. Elements that streamed in before a reply broke off (cut
off, network) stay on the map.

`LiveDoc` (`extension/lib/live-doc.js`) gets `liveDoc.setAppendix(text)`: the
text is written under the AI notes in the call's Google Doc and kept up to date.

Settings (`extension/lib/settings.js`): `enterpriseMap` (boolean, default
`true`: sketch the map while listening; needs a Claude key) and `mapModel`
(default `'claude-sonnet-5-5'`, one of `MODELS` in `constants.js`). Both apply
straight away (in `LIVE_KEYS`).

## The map window

`extension/map/map.html` (+ `map.css`, `map.js`) is one page for both the
desktop app (its own window, `app://smile/extension/map/map.html`) and the
Chrome extension (a tab, `chrome.runtime.getURL('map/map.html')`). It reads the
two storage keys and re-renders when they change, keeping scroll, selection and
the organization map's positions.

- Header: title, live badge (state, "updated 20 s ago"), discussion picker
  (newest first; follows the live call unless another one is picked), a toggle
  between "Inside the boundary" and "Whole map", and Markdown / JSON export.
- Tabs: Value streams, Capabilities, Organization, Cross-maps, Boundary.
- Side panel: the boundary (scope statement, breadth, depth, time), Ask next
  (questions), and details of the selected element (description, status,
  concern, discussions that mention it, what it maps to).
- Value streams: one band per stream, trigger and stakeholder → value; stages
  as chevrons in order with entrance, exit, value item, enabling capabilities
  and stakeholders; heat colours; dashed when inferred; a trailing "not
  discussed yet" placeholder where the stream looks unfinished.
- Capabilities: per enterprise, three tier bands (strategic, core,
  supporting), level 1 boxes with level 2 boxes inside and level 3 chips inside
  those; heat colours; inside the boundary emphasised, context faded.
- Organization: SVG network; each enterprise a soft cluster with its units
  inside and outside parties around it; directed edges with labels; the
  discussion's boundary drawn as a dashed outline around the inside units;
  pan, zoom and fit; positions stay put when the map updates.
- Cross-maps: a value stream stage × capability matrix and a capability ×
  organization unit matrix.
- Boundary: the scope statement; breadth, depth, time and domain; what is
  inside, grouped; what is outside and why; Ask next; every discussion with
  its date, scope and counts, and a way to delete one.
- Saving: `window.sawApp?.saveFile(filename, text)` in the desktop app (it
  returns `{ ok, path }`), otherwise a download link.
- In the desktop app `html.saw-app` is set and the window has no title bar:
  keep a 40 px drag strip at the top (`-webkit-app-region: drag`) and leave room
  for the window buttons (`env(titlebar-area-x)`, `env(titlebar-area-width)`;
  macOS traffic lights sit on the left). See `app/renderer/app.css`.
- No external scripts, fonts or libraries. Light and dark themes from
  `extension/ui/base.css`. Works from about 720 px wide.

## Chrome extension wiring

The offscreen document has only `chrome.runtime`, so its `MapSession` store
goes through the service worker: messages `{ target: 'background', type:
'map-load' }` → `{ ok, map }`, `'map-save'` with `{ map }`, and `'map-live'`
with `{ state }`; the service worker reads and writes the two storage keys. The
popup opens the map page in a tab.
