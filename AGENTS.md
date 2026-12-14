# AGENTS.md

## What Offline Autofill is

Offline Autofill is a browser extension that fills web forms from a profile stored only on the user's device: identity, contact details, addresses, education, and employment history, plus documents (resume, cover letter, transcript, photo) it attaches to a form's upload fields.
Field recognition runs deterministic rules first and consults an on-device model (the browser's built-in model on Chrome, or a local server: oMLX, Ollama, LM Studio, llama.cpp server, other localhost endpoints) only for fields the rules cannot place.
The model sees field labels, never profile values or documents.
No profile data, no document, no page content, and no telemetry ever leaves the device.

Naming: "Offline Autofill" in prose and UI, `offline-autofill` everywhere else (repo, packages, filenames).
Never mix forms.

## Layout

```
packages/
  core/            # pure logic, no browser APIs
    src/
      profile/     # the key vocabulary (keys.ts), saved answers (answers.ts), and the stored Profile shape (schema.ts)
      documents/   # the document kind vocabulary (kinds.ts) and the stored document shape (store.ts)
      forms/       # field and upload collection from a Document, stable refs, blocked-field rules, value reading (values.ts), the review's outline (highlight.ts)
      mapping/     # heuristics, the model prompts + response parsers, orchestration (resolve.ts, uploads.ts), per-site memory (remembered.ts)
      fill/        # plan (mappings + profile -> values, uploads + documents -> attachments) and execute (write into the DOM)
      capture/     # what the user typed by hand and asked to keep: candidates and where each goes
      summary/     # what the form is: page context + rules outline, and the model prompt + parser
      vault/       # encryption at rest: the passphrase-wrapped data key and the sealed record envelope (WebCrypto only)
      transfer/    # backup and import: the backup file (backup.ts), JSON Resume and vCard readers, detection, and the reviewed merge (merge.ts)
  extension/
    platform/      # the only files that differ per browser, behind the Platform interface (storage, messaging, frames, the built-in model)
    background/    # settings, stored profile and documents (through the vault), engine clients, scan/fill orchestration
    content/       # thin: collects fields and uploads and applies approved writes via core
    panel/         # fill view, profile editor, documents, settings, the unlock view (sidepanel on Chrome, popup on Firefox)
  shared/          # protocol types only (type-only import of core)
manifests/         # base.json + chrome.json / firefox.json overlays, merged at build
fixtures/          # static HTML forms core is unit-tested against
demo/              # the Acme Corp demo application page, sample documents, and a sample profile (see demo/README.md)
evals/             # eval suites, labelled forms, recorded model replies, and baselines (see Evals)
scripts/           # esbuild build (scripts/build.mjs <chrome|firefox>), pack, icon rendering
```

## Commands

```sh
pnpm install
pnpm build            # dist/chrome + dist/firefox
pnpm build:chrome     # or build:firefox
pnpm test
pnpm typecheck
pnpm eval                              # model-free eval suites
pnpm eval -t ollama/gemma4:26b         # plus the model suites on a local model
pnpm eval --replay --fail-on-regression  # model suites from recordings, as CI runs them
```

Load `dist/chrome` via chrome://extensions (Load unpacked) and `dist/firefox` via about:debugging (Load Temporary Add-on).

## Releasing

- Bump `version` in `manifests/base.json` and the three `packages/*/package.json` files in its own small PR, merge it, then create a GitHub Release on that commit with a matching tag (`v0.1.0`) and release notes.
  The Publish workflow (`.github/workflows/publish.yml`) runs typecheck, tests, and the build first and checks the release tag against the manifest; only when that verify job passes does it pack `dist/chrome` and publish it to the Chrome Web Store with `wdzeng/chrome-extension`.
  Feature PRs do not bump the version; merging to `main` never publishes.
- Running the workflow by hand defaults to upload-only, which stages a draft in the developer dashboard without publishing.
- Store credentials live only as GitHub Actions secrets (`PUBLISHER_ID`, `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN`); never commit them.
- Firefox is not yet listed; `pnpm build:firefox` produces the loadable `dist/firefox`.

## The pipeline

1. `collectFields(document)` describes every fillable control: label, aria, placeholder, nearby prose, section heading, options, visibility, editability.
2. `resolveMappings(fields, mapper?)` drops blocked and invisible fields, maps what it can with `mapByHeuristics`, and hands only the leftovers to the `FieldMapper` (the local model).
3. `planFill(fields, mappings, profile)` is the first and only point where profile values appear. It matches select options, shapes dates, and produces a reviewable plan.
4. The panel shows the plan; the user unticks what they do not want; `applyAssignments` writes the rest through the platform's own value setters and fires the events a keystroke would.
   In review the user may change a value or pick another entry of a repeating section, for this fill only: `planFill` gives each assignment its `editor` (the field's own options, several lines, or the input's type) and the other `entries` that fill the field, shaped like the planned one; the fill writes what the row holds, and nothing is remembered or stored from it.
   Hovering a row outlines its control on the page, and focusing or clicking one also scrolls to it (`forms/highlight.ts`, through `highlight-field`, routed to the ref's frame): the outline is the extension's own element, carries only the ref's position, and never touches the control.
   Comboboxes (react-select and kin, flagged `combobox` by the collector) are filled by opening them, typing, and choosing the matching option; a bare write would leave search text and no selection.
   Every write is read back with case and punctuation folded, so a widget that reformats a phone number is still a fill.
   A failed pick retreats (search text cleared, focus released) and sends Escape only while the list is still open: react-select answers Escape on a closed widget by opening it.

A page is the set of its frames: application forms are routinely embedded from another site (Greenhouse, Lever, Workday) in a cross-origin iframe on a company careers page.
The content script is declared for every frame (`all_frames`), the background lists a tab's frames through the platform (`listFrames`, backed by `webNavigation.getAllFrames`) and asks each one, and the answers are joined top frame first: fields and uploads concatenated, form contexts merged by `mergeFormContexts`.
A field from a subframe carries its frame in its ref, `<frameId>@<selector>` (`background/frame-refs.ts`); the top frame's refs stay bare, and a fill request is routed back to its frame by that prefix.
Core knows nothing about frames: it collects and writes one document at a time, and refs are opaque strings everywhere else (panel, plan, outcome, candidates, the mapping prompt's id table).
A frame that has no content script (a tab open since before the extension loaded) gets the inject-and-retry per frame; a cross-origin frame refuses that, since `activeTab` covers only the top page and same-origin frames, and is skipped; the page is unsupported only when no frame answers.

Uploads run the same pipeline beside the fields: `collectUploads(document)` describes every file input (label, name, accept, section) without making it a field; `resolveUploads(uploads, mapper?)` blocks sensitive ones, maps labels to document kinds by rules (`documents/kinds.ts`), and hands the rest to the `UploadMapper` (the same local model, choosing from the kind vocabulary only); `planFill` with `options.attach` pairs each mapped upload with the newest stored document of that kind the field accepts, offering the others as choices; `applyAssignments` hands the file to the input through a `DataTransfer` and fires `input` and `change`.
The panel reviews attachments as rows like any other, and the fill counts files apart from fields.

What the user confirmed is remembered per site (`mapping/remembered.ts`), so a repeat visit needs neither their hands nor the model.
Each field of a "Not recognized" list carries the keys it may take (`assignableKeys`: profile keys with a value that `keyFitsField` allows, never a built-in key for a third-party field; `assignableKinds` for uploads); the panel's picker sends `assign-field`, and the background checks the choice against the field again, plans that one field, and remembers it.
The scan carries the page's order as refs (`order`: fields, then uploads, top frame first), so an assigned row takes its place in the review rather than the end.
After a fill, the background remembers the model's mappings whose fields were written; the rules' own mappings are never remembered, so a fix to the rules takes effect.
An entry is the frame's hostname, the field's signature (type, name, id, label, section; generated ids dropped; an ordinal tells identical fields apart), and the key: never a value and never a ref.
On a scan, `recallMappings` matches them to the page, and `resolveMappings` / `resolveUploads` apply them in order: the user's choices beat the rules, the rules, the model's kept mappings for what the rules left, then the model; each is checked against the field as any mapping is.
The background keeps each tab's last scan in memory (signatures, how each item was mapped, the rows the plan offered) for the assignment and the fill, and an assignment reads the page again; a worker restart loses it and the panel asks for a new scan.
Settings lists the sites and forgets one or all (`list-site-mappings`, `clear-site-mappings`).

Beside the fill pipeline, the form summary (`summary/`) tells the user what the form is.
`collectFormContext(document)` reads the title, visible headings, paragraph text, button labels, and file-input labels; `outlineForm` reduces the eligible fields and that context to facts the rules can vouch for (counts, sections, required, uploads, blocked kinds); `buildSummaryPrompt` + `parseSummaryResponse` ask the model for a purpose, steps, and notes as schema-constrained JSON.
The panel requests it with every scan (setting `summary`, default on) and shows the outline alone when no model is configured.

The capture path runs the fill pipeline backwards, on request only.
"Save answers" in the panel asks the background, which asks the content script for `collect-answers`: the page's fields and the values of the eligible ones that hold one, from a single pass (`collectAnswers`, `forms/values.ts`), so the fields the values are judged and named by are the fields of that instant.
The background runs `proposeAnswers` (`capture/candidates.ts`): the built-in heuristics and what the fill actually wrote (the panel sends the filled refs and their displayed values) decide which fields are new and where each would go (a new saved answer, an update to one asking the same question, or an empty built-in key the rules recognized).
The panel lists the candidates ticked; `applyAnswers` saves the ticked ones into the stored profile under the profile lock and reports what changed.
Saved answers are then keys: `answer.<id>`, described by their question, matched by the heuristics on whole-label equality (and sentence-length containment as a guess) before the patterns run, and offered to the model beside the built-in keys.
"Save answers" needs no scan: a new user can fill a form by hand and start a profile from it.
With a scan on screen, the answers must come from the page that was scanned (its plan says which values were the extension's own); a read from another tab drops the scan and asks again.

Backup and import (`transfer/`) move the profile between browsers and start one from a file, on request only and never through a model.
`export-profile` reads the profile (and the documents, only when the user ticks them) through the Vault and returns a file the panel saves with a Blob and an `<a download>`: plain JSON (`buildBackup`), or, with "Protect with a passphrase" (on by default while encryption is on), sealed whole by `sealBackup` with AES-GCM under a key PBKDF2-SHA256 derives from the export passphrase (`vault/crypto.ts`, the format and version as additional authenticated data).
A sealed document that cannot be opened is left out and counted like a missing one, and a storage failure during the export's reads answers `storage`, never nothing.
An export larger than an import would accept (`MAX_BACKUP_BYTES`, 60 MB in UTF-8 bytes, under the browser's message limit) is refused, never written; a document whose bytes cannot be read or would be refused on import is left out, and the answer counts it (`leftOut`).
`read-import` detects the file (`detectImport`: a backup, plain or protected, a JSON Resume, or a vCard, first card only), reads it into the profile's own shape (`normalizeProfile`; months `YYYY-MM`, the birth date `YYYY-MM-DD`, a date with no month dropped rather than invented), and answers `proposeImport`'s items: a single field to add or change (both shown), a repeating entry to add unless one already covers it, a saved answer by its question, a document unless one with the same name, size, and bytes is stored.
A repeating entry that is the same entry as a stored one is never added again: it is a "fill in" item that adds only the fields the stored entry lacks, never overwrites one it holds, and notes the fields whose values differ.
Sameness is told by identity sets, most telling first (`sharedIdentity`): an address by street and postal code, else street and city; a school by institution, degree, and start, else institution and degree, else institution and field; a job by employer, title, and start, else employer and title only when neither has a start (two stints in one role stay two).
The first set both entries hold decides, equal or not; a later set counts only when one side lacks a field of an earlier one.
Among stored entries, the one matched through the earliest set is the match (`matchStored`), and a fallback set (any after the section's first) never guesses: it counts only when exactly one stored entry matches through it and none through an earlier set; otherwise the file's entry is new.
A later entry of the file is compared with each stored entry as the items proposed so far would leave it, so a BSc filled into a stored "Westmere, Mathematics" makes an MSc in the same field a new entry; one that is still the same entry adds only what the first item lacks, so two items never fill one entry.
At apply, a fill-in fills the entry its match and values together decide on through the set the match names (or an earlier set that says it is the same entry), and is skipped when none (or more than one, through a fallback set) does; an entry item fills in an entry saved elsewhere since the review only when the section's first set matches, and is otherwise added.
A value over the import's caps (`transfer/limits.ts`: 1,000 characters on one line, 10,000 for prose and answers) is left out whole, never cut short, and the review lists it under "Left out"; a file that holds nothing the profile keeps is answered `empty`, so the panel says so rather than that the profile already holds it all.
A JSON Resume country code that names no country (`ZZ`, an unassigned code) is dropped, never stored as "Unknown Region".
The background holds nothing between the two steps; the panel shows the review and sends back what the user ticked.
`apply-import` runs `applyImport` under the profile lock, applying an item only while what it was proposed against still holds (a field still holds the value shown, an entry is still missing), so repeating entries are added and never overwrite (an answer deleted since the review stays deleted); then it stores the ticked documents under the document lock through the intent and orphan protocol, with new ids.
Once the profile is written the answer is `ok` whatever the documents do: a failure among them is its `error`, and a lock landing between the two is `lockedAfterProfile`, which the panel meets as a lock, its unlock reading the merged profile back.
A file's document ids mean nothing: documents are told apart by name, size, and bytes.

Profile saves from more than one panel never drop each other's work.
The editor's `save-profile` carries `base`, the profile the editor started from, and the background, under the profile lock, lays only the editor's changes onto the profile as stored now (`mergeProfileEdits`, `profile/edits.ts`): identity and contact field by field, each repeating section whole, saved answers by id.
A field, a repeating section, or an answer changed on both sides is a conflict: nothing is written, and the answer carries the stored profile and the parts; the panel shows the stored profile with the user's edits on it, still unsaved, so a second save keeps the user's version, and "Load saved profile" drops the edits for the profile as stored at that moment, read again.
Two answers with the same question are a conflict too, and the one the user added or changed stays; an answer the editor merely still holds is never counted as the user's.
A save without `base` writes the whole profile, as before.
Every open panel also watches the profile and the documents index (`Platform.onStorageChanged`): a clean editor reloads at once, a dirty one keeps its edits and says the profile changed elsewhere (`profile-sync.ts`), and the documents list is read again unless a description is being typed.

## Invariants

- `packages/core` is pure logic. Standard DOM types (`Document`, `Element`) are fine; `chrome.*` / `browser.*` and network calls never.
  This keeps core testable against static HTML fixtures without a browser.
- Browser-specific code lives only in `packages/extension/platform/`, behind the `Platform` interface.
  The build aliases `@platform` to the right implementation per target.
  That includes the extension version (`Platform.version`), the browser store's reviews URL when listed (`Platform.storeReviewUrl`: Chrome Web Store on Chrome, `undefined` on Firefox until listed), and the browser's built-in model: Chrome's Prompt API (`LanguageModel`, typed in `platform/language-model.d.ts`) is wrapped by `platform/built-in-model.ts` as `Platform.builtInModel`, and Firefox has none.
  The engine client (`background/engines/built-in.ts`) and the panel's download button reach the model only through that seam.
  The seam looks the `LanguageModel` global up only when the model is used: Chrome logs a warning when it is touched in a browser without the model's service, so a worker on another engine never touches it.
- The model maps fields to keys and uploads to document kinds; it never sees a profile value or a document.
  Nothing before `planFill` may carry one, and no prompt may ever include one: not a file, not its name, not the user's description of it.
  The summary prompt carries page text (title, headings, paragraphs, buttons) and field labels, types, sections, and required flags; still never a value, never a field ref.
  A saved answer's question is a key description and may be in the mapping prompt; its answer is a value and may not.
  The mapping layer receives answers only as `AnswerSpec` (key, question, shape), a type that cannot carry the answer.
- Page values enter the extension only on the user's request.
  The collector reports `hasValue`, never the value; `collectAnswers` runs only for the `collect-answers` message the background sends when the user clicks "Save answers", reads only fields the scan would offer, judges them in the same pass it reads them, and its result travels on its own type (`ReadValue`, `AnswerCandidate`) that no prompt builder accepts.
  A combobox widget's choice is what it displays beside its input (`comboboxDisplayedValue`), not the input's value, which react-select clears after a pick; the collector, the value reader, and the executor's readback all judge it that way.
  Nothing is stored until the user ticks and saves; the candidate rule (`capture/candidates.ts`) is rules-only, never the model.
- All inference is local. No code path may send page content, profile data, prompts, or metadata to a remote host.
  Engine endpoints are localhost only; adding a permission or host beyond that needs explicit justification.
  The browser's built-in model (Gemini Nano on Chrome) runs inside the browser and needs no permission and no endpoint; the one network activity is Chrome's own download of the model, which the extension never starts silently: the panel offers it, the user clicks, and the background uses only a model that is already there.
  `webNavigation` is there only to list the frames of the tab being scanned or filled; the platform returns frame ids and drops the URLs, the same discipline `ActiveTab` keeps, and nothing in the background ever holds a page URL.
  The one exception is a frame's hostname, which the content script reports with `collect-fields` (`location.hostname`, never a path, query, or full URL) as the key of the site's remembered fields; it is stored only there and never reaches a prompt.
- Zero telemetry. No analytics, no error reporting services, no update pings beyond what browser stores do themselves.
  The one-time store review footer (`lib/review-prompt.ts`, `panel/review-view.ts`) keeps only `{ firstSeenAt, successes, dismissed }` in extension-local storage in the clear (`REVIEW_PROMPT_KEY`, outside `PROTECTED_KEYS`), caps `successes` at 3 so lifetime usage is never counted, stops writing once dismissed or at the cap, serializes updates in the background (`reviewWrites`), never writes on unlisted builds, and opens the store or GitHub Issues only when the user clicks a standard `<a target="_blank" rel="noopener noreferrer">` link.
- Deterministic first, model second. The extension must work fully with no model configured; the model only reduces the "not recognized" list.
  Heuristics match short labels only: a label shaped like a question (a "?" or more than eight words) is a custom screening question and belongs to the model, whatever keywords or input type it carries; only an explicit `autocomplete` token, or a saved answer whose question is that whole label, outranks that.
  A textarea takes only prose keys (and the street address) and any saved answer; a single-line input never takes a multi-line answer; those rules filter model answers too.
  The "Country" inside a phone group (a fieldset whose legend or a heading reads phone, mobile, telephone) is the dialing code, which the phone widget derives from the number typed; it never takes the address country (`keyFitsField`), from the rules or the model.
  A fieldset legend names only the fields inside its fieldset; the nearest preceding heading (h1 to h6) names the rest.
- File inputs are never fields.
  They are collected apart (`forms/uploads.ts`), mapped to document kinds, never to profile keys, and receive only stored documents the user reviewed; document content never feeds a text field.
  Visibility is not required of a file input (application systems hide the real control behind a styled button); disabled ones are skipped.
  An upload whose label reads as an identity document, card, or bank paper is blocked like the matching fields.
- An import is reviewed before anything is written: `read-import` only proposes, and `apply-import` stores only the items the user ticked, re-checked against the stored profile under its lock.
  An imported file never reaches a model or a prompt, and the parsers (`transfer/`) are rules-only and hand-written.
  An export passphrase is never stored, logged, or put in an error, like the vault's; it travels only in the panel's message to the background, which uses it for that one file.
  A wrong one is told only by the decryption failing.
  The iteration count comes from the file, so only counts near the vault's (`SEALED_ITERATIONS`, 100,000 to 1,200,000) are opened; any other is damage, refused before any key work.
  Export and import are protected requests: while locked they answer `{ locked: true }`, and the panel refuses both while the editor holds unsaved changes.
- Blocked fields are never filled and never offered to the model: passwords, one-time codes, payment cards, bank accounts, government identifiers (`forms/sensitivity.ts`).
  Signals only escalate; page markup cannot launder a sensitive field into a harmless one.
  The summary prompt names only the kinds of blocked fields ("a password"), never the fields, and the outline's blocked list is rules-only so a page cannot talk the summary out of it.
- Hidden, off-screen, disabled, and read-only fields are never filled.
  The content script supplies the live visibility check, at scan time and again right before each write; core's default is markup-only and stricter environments are always allowed.
- Nothing is written without review. The panel shows every value before it is filled, and the fill writes only what the user left ticked.
- Engines implement the `FieldMapper` and `FormSummarizer` contracts defined in core; the extension owns the concrete clients (two HTTP clients and the built-in model's) and constrains their output with the JSON schema core builds.
  The built-in model is the default where the browser has one (`defaultSettings` in `lib/settings.ts`), so a fresh install has a model without installing anything; a saved engine choice is never overridden.
  It needs no model name: `modelSelected` is the one rule for whether a scan may consult a model.
  Its context is small, so the built-in engine splits a mapping that does not fit and retries a summary without the page text; `QuotaExceededError` is the signal.
  Model output is display-only for the summary and key-only for mapping; nothing a model says is ever written to a page.
- An API key for an OpenAI-compatible server (oMLX requires one) is a credential: it lives in `Settings.apiKey` in extension-local storage, goes out only as the bearer token to the configured localhost endpoint, never into a prompt, and is never logged or shown unmasked (the client masks it in server error text).
  `acceptsApiKey` decides which engines take one; normalization drops it for the others, and switching engines in the form clears it.
- Encryption at rest is opt-in, and while it is on no protected record is ever written in the clear.
  Protected records are the profile (saved answers included), the document index, each document's bytes, and the remembered sites; every read and write of them goes through the background's Vault (`background/vault.ts`), never `getSetting` / `setSetting` directly.
  Settings (the API key included), the document orphan list (ids only), the vault record, the migration marker, the erase count, the review-prompt record (`REVIEW_PROMPT_KEY`), and the panel's UI preferences stay in the clear, so a locked extension still knows its engine and Settings works while locked.
  Each record is sealed on its own (AES-GCM, a fresh 12-byte IV per write, its storage key as additional authenticated data) under a random data key; the data key is wrapped by a key PBKDF2-SHA256 derives from the passphrase (600,000 iterations, a 16-byte salt), and a wrong passphrase is told only by the unwrap failing.
  The passphrase is never stored, logged, or put in an error; it travels only in the panel's message to the background.
  The unlocked data key lives only in `storage.session` (memory, trusted contexts, cleared when the browser closes), with its last use; each protected read or write checks it against `Settings.autoLockMinutes` (one of 5, 15, 60, or 0 for never; anything else normalizes to 15, never to 0) and locks first when it has passed, and session access runs one at a time so a lock is never undone by a read already under way.
  The lock is lazy and there is no `alarms` permission: with the panel closed, the key stays in session memory past the idle time until the next use, which locks first, or until the browser closes; the docs say so and never promise more.
  An open panel locks on time: every vault answer carries `locksAt` (from the last use, null when it cannot lock on time), and the panel asks `vault-status` just after it (and when it becomes visible again); the status check runs the expiry without counting as a use.
  On a lock the panel drops the plan, the documents, and the remembered sites it showed, and the profile unless the editor holds unsaved edits; those stay hidden behind the unlock view until an unlock brings them back or an erase drops them.
  Every open panel follows changes made elsewhere (another window, the background's lazy lock, a migration finishing): `Platform.onStorageChanged` reports which of the vault record, the marker, the erase count, the session key, and the settings changed (never a value), and the panel asks `vault-status`.
  A state change the panel did not make reloads the protected data; an erase, told from a turn-off by `VaultStatus.erasures` going up, also drops unsaved profile edits in every panel, so none can save erased data back in the clear.
  An answer to a protected request sent before a lock or an erase is dropped, never painted (`answerApplies`).
  The auto-lock changes only through `set-auto-lock`; `save-settings` keeps the stored value, so a panel holding an old copy cannot undo it.
  While locked, every request that reads or writes a protected record answers `{ locked: true }` before doing anything else: nothing is planned, filled, saved, or listed.
  Turning encryption on or off, changing the passphrase, and erasing run under the profile, document, and site locks together, so no save interleaves with them; reads accept a plain record and a sealed one alike.
  A marker in the clear names a migration while it runs; one that fails is tried once more, then answered `unfinished` with the marker kept, and one a restart cut short keeps it too: every protected request and status check finishes it first (`settle`), whenever the key is at hand.
  There is no recovery: a forgotten passphrase leaves only "erase", which removes every protected record and the vault and keeps the settings (and the erase count).
- Manifest changes go in `manifests/base.json` unless genuinely browser-specific.

## Profile

- The key vocabulary lives in `packages/core/src/profile/keys.ts`.
  Adding a key means adding it there with a plain-words description (the model reads it) and, if it needs new matching, a pattern in `mapping/heuristics.ts` plus a fixture assertion.
- Sections: identity and contact (single), address, education, employment (repeating).
  Financial data, government identifiers, and credentials are deliberately not part of the profile; adding such a tier requires encryption at rest and per-fill confirmation first.
- Saved answers (`profile/answers.ts`) live in the profile as a list beside the sections: an id, a question, an answer, and whether it is multi-line.
  They are a user-defined vocabulary, not a section: the question describes the key `answer.<id>`, and the answer is the value.
  One answer per question, reused across sites; the editor shows them as the "Saved answers" section after Employment.
  A candidate whose label the rules map to a built-in key is saved into that key, never as an answer that duplicates one.
- The profile is stored in extension storage (`storage.local`): plain JSON while encryption is off, a sealed envelope per record while it is on (see the encryption invariant).
  Encryption is opt-in, offered once a profile exists; the README and privacy policy say plainly what is and is not encrypted, that there is no recovery, and that data stored before encryption was turned on may linger in the browser's storage files until they are compacted.
- Documents live beside the profile, not inside it: a metadata index under `documents` and each file's bytes, base64, under `document:<id>`, so listing never reads a byte.
  The kind vocabulary is `documents/kinds.ts`; adding a kind means a label, a plain-words description (the model reads it), and a pattern for labels and file names, plus a test.
  Identity documents are deliberately not a kind, for the reason government identifiers are not in the profile.
  Documents are capped at 10 MB each; the `unlimitedStorage` permission exists for them.
  No model summary of a document: the model would need extracted text (PDF extraction is a large dependency) and could only ever show the result, never fill from it; the user's own description covers the need.

## Testing

- Vitest: `pnpm test` (or `pnpm test:watch`). Tests are colocated as `*.test.ts` next to the code they cover.
- Core is tested against `fixtures/*.html` parsed with linkedom - no browser required.
  New collection, mapping, or fill behavior needs a fixture (or an addition to one) plus a test asserting the expected result.
  `fixtures/ats-application.html` is a trimmed real ATS form (react-select comboboxes, hidden file inputs, sentence-length questions); keep it representative when touching comboboxes or heuristics.
- Fixtures taken from real sites are anonymized: name them for the kind of form (`ats-application`, `checkout`, `bank-signup`), not the vendor; strip vendor and company names, branding, and tracking ids; keep only the markup that matters (control types, aria, labels, wrappers) and note the pattern it captures in a leading comment.
  The repo is public and fixtures are not an endorsement or a claim about anyone's site.
- `background/service.test.ts` drives the whole scan-plan-fill round trip, and the read-answers/save-answers round trip, through a fake Platform whose tab is a fixture; extend it when the protocol changes.
  The fake has session storage and a clock (`clock.now`), and the background runs with few PBKDF2 iterations; the "encryption at rest" block asserts on the raw fake storage that no value, document name, document byte, remembered site, or passphrase is stored while encryption is on.
  A migration started while a save's write is held (`migrateDuringSave`) proves the locks hold: without them the migration writes the old record back; failing writes (`failWrites`) cover the retry and the unfinished migration finished at the next use.
  Ciphertext is random base64 and now and then holds a short word, so a search for a secret skips sealed values or quotes the word as JSON holds it.
  The "backup and import" block covers the export (plain, protected, too large, a weak passphrase), the round trip into another harness through review, JSON Resume and vCard proposals, the error codes, duplicate and damaged documents, a document store that fails or throws after the profile merged, a lock landing between the profile and the documents, documents left out of an export (missing, damaged, or sealed and unopenable), a storage failure during the export's reads, imports racing other profile writes, the same job, school, and address filled in rather than added twice, an empty file and over-long values, and an import into an encrypted store; no engine is called in any of it.
  The "profile saves from more than one panel" block covers a save over an import made in another panel, two panels saving different fields, a conflict on a repeating section, and a locked save.
  `core/src/transfer/` is tested against the authored samples in `fixtures/transfer/` (a JSON Resume, vCard 3.0 and 4.0, a plain and a protected backup; see its README), never a real person's file.
  The protected sample and the tests seal with 1,000 iterations, so they open with `FIXTURE_ITERATIONS`, and the background with `vaultIterations` widens its range to match.
  `background/vault.test.ts` covers the Vault alone (auto-lock, `status` and `locksAt`, the lock-versus-read race, half-migrated stores, resuming without counting a use), and `core/src/vault/crypto.test.ts` the crypto.
  The fake tab can have subframes (`frames`, a fixture per frame id) and frames that never answer (`deadFrames`); the "frames" block covers a form embedded in a frame, a page split across frames, and a dead frame.
  `fixtures/screening-questions.html` is the capture fixture; `answered.test-util.ts` fills it in the way a person would (live values, not attributes).
- `demo/index.html` is the designed demo page, not a fixture: it is tested once, by `demo-page.test.ts`, which says which field the rules must map to which key, what stays for the model, and what is refused.
  Change the page and that test together; never point a behavior test at it.
  The PDFs in `demo/documents/` are rendered from `demo/documents/src/` by `scripts/render-demo-documents.sh`.
- Behavior changes require new or updated tests.
- Exercise per-browser code through the `Platform` interface; don't mock `chrome.*` / `browser.*` inline.
- Panel logic that decides what to show lives in pure modules (`plan-view.ts`, `answers-view.ts`, `panel-state.ts`, `profile-form.ts`, `documents-view.ts`, `status-view.ts`, `summary-view.ts`, `sites-view.ts`, `vault-view.ts`, `transfer-view.ts`, `profile-sync.ts`, `review-view.ts`) with tests; `main.ts` only renders and wires.
  `vault-view.ts` decides which view shows while locked (the unlock view in place of Fill, Profile, and Documents; Settings stays reachable), the Encryption section for each state, how the panel follows a vault change (`vaultEffects`) and whether an answer still applies (`answerApplies`), the passphrase checks and which field an error belongs beside, where focus goes after each request, when to ask for the status again, and the auto-lock choices.
  `transfer-view.ts` decides the export form (protection's default, the warning when unprotected, the passphrase checks), where an import error shows (the passphrase form, beside the field, or the status line), and the import review's groups, rows (a change's two lines, a fill-in's note), and texts.
  `profile-sync.ts` decides what the editor does when the stored profile changes elsewhere, and what a save that met a conflict says.
  `panel-state.ts` decides which operation may start (one at a time; no answer read or save, export, or import while the profile editor has unsaved changes) and when action buttons are disabled.

## Evals

The evals are built on [`offline-evals`](https://github.com/dkobia/offline-evals) and measure the mapping and summary quality that tests cannot: tests say the code does what it says, evals say how often what it says is right.

```
evals/
  suites/          # mapping.eval.ts (rules-mapping, field-mapping), uploads.eval.ts (upload-rules, upload-mapping), summary.eval.ts (form-summary)
  lib/             # forms.ts (loading, labels, grading), form-cases.ts (the labelled forms), engine.ts (the extension's engine client for a target)
  fixtures/forms/  # authored eval forms: German, French, Spanish, unusual English labels, repeating sections, injection (and its control), uploads
  recordings/      # recorded model replies per suite and target, committed
  baselines/       # last accepted scores per suite and target, committed
  results/         # run output (report.md, results.json), ignored
```

- Suites run the real pipeline: `collectFields` -> `resolveMappings` with the extension's own engine client (`createEngineClient` with the runner's fetch), so an eval sends exactly the requests a scan sends.
- `lib/form-cases.ts` labels every eligible field of every form with the key a correct mapping gives it: `"section.field"` (entry 0), `"section.field@n"`, `null` for "leave it", or a list where more than one answer is defensible, and only there.
  A field without a label, or a label naming no field, fails the case: a form that drifts fails loudly.
  The existing `fixtures/` forms and `demo/index.html` are labelled too; change a form and its labels together.
- The model suites grade the model's part apart from the rules': precision (when the model picks a key, is it right), recall (of the fields left to it that have a key), abstention (of the fields left to it that no key fits).
  Precision matters most: a wrong key puts someone's data in the wrong box; a missing one leaves a field for the user.
- `rules-mapping` and `upload-rules` need no model and run in CI with the replayed model suites (`pnpm eval --replay --fail-on-regression`).
  The rules' precision misses are known defects, listed in the report; raise the gate as they are fixed.
- A change to the mapping prompt, the summary prompt, the key or kind vocabulary, or a parser changes what the model is sent: re-record (`pnpm eval --record -t <small model> -t <larger model>`), read the report, update the baselines from the new recordings (`pnpm eval --replay --update-baseline`), and put the report's tables in the PR.
- Eval forms are authored for the evals, never copied from a site; each opens with a comment naming the pattern it tests.
  New mapping behavior gets a labelled case here as well as a unit test.
- Recorded targets: `lmstudio/google/gemma-4-e4b` (the small model, closest to what most users run) and `ollama/gemma4:26b`.
  Record both when re-recording; add a target only if its gates hold, since CI replays every committed recording.
- The built-in model (Gemini Nano) runs only inside the browser and is not an eval target; check it by hand on the demo page.

## Design

`DESIGN.md` is the design language for every surface: the family language shared with Moiré and Offline TL;DR (color tokens, type, spacing, hierarchy, the accessibility floor) and this project's own surfaces and expressive element.
Read it before changing anything a user sees; a UI change that departs from it changes `DESIGN.md` in the same commit, and a change to its family section is made in all three repos.

## Style

- TypeScript strict mode, ESM throughout. Match the surrounding code's conventions.
- Keep dependencies minimal; justify any new one.
- Run `pnpm test`, `pnpm typecheck`, and `pnpm build` before committing.
