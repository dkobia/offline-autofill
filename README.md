<p align="center">
  <img src="images/offline-autofill-icon.svg" alt="Offline Autofill" width="120" />
</p>

# Offline Autofill

**Fill forms from a profile that never leaves your device.**

Offline Autofill is a zero-telemetry browser extension that fills web forms with your details: name, contact info,
addresses, education, and work history, and attaches your documents (resume, cover letter, transcript, photo) where a
form asks for them. Your profile and documents are stored only in your browser. Field recognition uses built-in rules
first and, for anything they don't recognize, an on-device model: Chrome's built-in Gemini Nano, or a local server you
already run - [oMLX](https://omlx.ai), [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai), llama.cpp server, or any OpenAI-compatible localhost endpoint. The model sees the
form's structure, the page's text, and the questions you have saved, never a value from your profile, never an answer,
and never a document.

## Why

Form fillers are useful and most of them are cloud services. Your name, address, and employment history are exactly the
data you should not hand to a third party in exchange for convenience. Everything here runs on hardware you control:

- **Your profile stays local.** Stored in the browser's extension storage, never uploaded, never synced by us.
  Optionally encrypted with a passphrase.
- **Your documents too.** Keep a resume, cover letter, transcript, or photo in the extension and it is attached to
  the matching upload field, the way you would pick it from the file dialog. Several resumes? Choose in the review.
- **The model never sees your profile.** It maps field labels to profile keys ("Institution attended" means
  `education.institution`) and upload labels to document kinds ("Lebenslauf" means a resume); the extension fills
  the values and attaches the files itself. Nothing you stored is ever in a prompt.
- **Works without a model.** Well-annotated forms are handled by deterministic rules alone. The model only shortens the
  "not recognized" list.
- **Review before fill.** Every value is listed before it is written; untick anything you don't want, change a value
  for this form only, or pick another address or job. Point at a row to see its field outlined on the page.
- **Learns each site.** Pick a profile item for any field it did not recognize, right in the review. It remembers that
  choice, and the model's answers you filled, for that site, so the next visit needs neither you nor the model.
  It keeps the site's name and the field's description, never a value. Settings lists the sites and forgets them.
- **Remembers your answers.** Questions no profile covers ("Why do you want to work here?", "Desired salary") you
  answer once by hand. Click **Save answers**, tick what to keep, and the next form that asks the same question is
  filled from them. Values are read from a page only when you click; the model sees the saved questions, never the
  answers.
- **Know what you're filling.** Each scan describes the form: what it is for, how to complete it, what it asks you to
  attach, and what it wants that the extension will never fill. The built-in rules outline it; the local model, when
  on, explains it.
- **Never fills what it shouldn't.** Passwords, one-time codes, cards, bank accounts, and government IDs are refused on
  sight. Hidden and off-screen fields (honeypots) are never touched.
- **Repeating sections.** Several addresses, degrees, and jobs; forms that number their fields get the right entry in
  the right row.

## How it works

```mermaid
flowchart TD
    page[Page DOM]
    collect["Collect fields and uploads<br/><i>labels, options, visibility</i>"]
    rules["Built-in rules<br/><i>autocomplete, labels, names</i>"]
    model["On-device model<br/>Chrome built-in · oMLX · Ollama · LM Studio · llama.cpp<br/><i>sees labels, page text, and saved questions, never profile values, answers, or documents</i>"]
    plan["Plan<br/><i>profile values matched to fields, documents to uploads</i>"]
    review[Review in panel]
    fill[Fill and attach]
    page --> collect --> rules
    rules -->|unrecognized fields| model
    rules --> plan
    model --> plan
    plan --> review -->|ticked values| fill --> page
```

A page is scanned across all of its frames, so an application form embedded from another site (a Greenhouse or Lever
form on a company careers page) is found and filled like any other.

Collection, mapping, planning, and filling are pure logic in `packages/core`, testable against static HTML fixtures
without a browser. The engines are thin HTTP clients in the extension that implement the `FieldMapper` and
`FormSummarizer` contracts core defines, with the model's answer constrained to a JSON schema. Nothing in any code path sends page content, profile
data, or prompts to a remote host; the manifest requests localhost access only.

## Status

Early.
The pipeline works end to end and is tested, and the panel has a profile editor, documents, a scan-and-review flow, saved answers, passphrase encryption, backup and import, and settings.
Not yet done, in rough order:

- Date pickers and custom dropdowns without ARIA combobox roles (ARIA comboboxes such as react-select are filled).
- Saving an answer from the page's own context menu, one field at a time.

## Encryption

Off by default. Turn it on under **Settings** with a passphrase of at least 8 characters.

- Your profile, saved answers, documents, and remembered sites are encrypted with AES-GCM. The key is protected by
  your passphrase (PBKDF2-SHA256, 600,000 iterations).
- Not encrypted: settings (the model, its address, and a local server's API key, which only opens a server on this
  machine), the panel's own preferences, and (on Chrome) the small local review-prompt record.
- Once unlocked, the key stays in the browser's memory (never on disk) until you lock it or close the browser. It
  also locks after a period without use (15 minutes by default): on time while the panel is open, otherwise the next
  time you use the extension.
- There is no recovery. If you forget the passphrase, the only way back is to erase the profile and documents and
  start again.
- Data stored before you turned encryption on may stay in the browser's storage files on disk until the browser
  compacts them.

## Back up and move your profile

Under **Profile**, **Export** saves your profile to a file, and **Import** reads one back.

- Export makes one JSON file.
  Documents are left out unless you tick **Include documents**.
- **Protect with a passphrase** encrypts the file (AES-GCM, PBKDF2-SHA256).
  It is on by default when encryption is on.
  The passphrase is not stored anywhere, so keep it: without it the file cannot be opened.
- An unprotected file is plain text.
  Anyone with it can read your profile.
- Import reads a backup, a [JSON Resume](https://jsonresume.org) (`.json`), or a vCard (`.vcf`).
  It shows what it would add or change first, and saves only what you tick.
  Entries you already have are skipped, and nothing you have is overwritten unless you tick the change.
  If the file has more about a job, school, or address you already have, import only fills in what is missing.
- Import never sends the file anywhere, and the model never sees it.

## Backends

| Backend                | Prerequisites                                                                   | Typical models                   |
|:-----------------------|:--------------------------------------------------------------------------------|:---------------------------------|
| **Chrome built-in**    | Chrome 138 or newer on a desktop that meets Chrome's requirements (see below)   | Gemini Nano                      |
| **Ollama**             | [Ollama](https://ollama.com) running locally                                    | `llama3.2`, `qwen2.5:7b`, `phi3` |
| **LM Studio**          | [LM Studio](https://lmstudio.ai) with its local server enabled                  | any loaded chat model            |
| **oMLX**               | [oMLX](https://omlx.ai) on a Mac with Apple silicon, plus its API key           | any MLX chat model               |
| **llama.cpp**          | [`llama-server`](https://github.com/ggml-org/llama.cpp) on a localhost port     | any GGUF chat model              |

Chrome's built-in model is the default on Chrome: nothing to install or run. Chrome downloads Gemini Nano once (a few
GB) when you click **Download model** in the panel's status, and keeps it for every site and extension that uses it.
It needs about 22 GB of free disk space and either a GPU with more than 4 GB of memory or 16 GB of RAM with 4 cores;
on a machine below that, the panel says so and you can pick a local server instead. Firefox has no built-in model.

### Choosing a local runtime

If you would rather run a model yourself than use Chrome's built-in one, any of these works; pick the one that fits your machine and habits:

- **[oMLX](https://omlx.ai)** - a Mac app that serves models with Apple's MLX framework, made for Apple silicon.
  It manages downloading, loading, and unloading models from its own window, and requires an API key.
- **[Ollama](https://ollama.com)** - a command-line runtime for macOS, Windows, and Linux.
  `ollama pull` fetches a model and the server runs in the background.
- **[LM Studio](https://lmstudio.ai)** - a desktop app for macOS, Windows, and Linux to browse, download, and chat with models, with a local server you switch on.

The mapping task is small (a list of labels in, a list of keys out), so Gemini Nano and 3B to 8B models do well. The
form summary sends the model the page title, headings, intro text, button labels, and field labels - never your
profile.

## Try it

`demo/` holds a job application page for a fictional company, a sample profile, and a sample resume and cover letter.
Load the profile and the documents as `demo/README.md` describes, open `demo/index.html`, and scan. Nothing on that
page is real and nothing entered there is sent anywhere.

## Install

- Chrome / Edge: not yet listed on the Chrome Web Store - build and load it from source below.
- Firefox: not yet listed - build and load it from source below.

## Quick start (developer mode)

1. Build the extension:

   ```sh
   pnpm install
   pnpm build            # dist/chrome + dist/firefox
   ```

2. Load it:
    - Chrome / Edge: open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select
      `dist/chrome`.
    - Firefox: open `about:debugging`, click **Load Temporary Add-on**, select `dist/firefox/manifest.json`.

3. Open the panel, go to **Profile**, enter your details, and save. Under **Documents**, add a resume or anything
   else forms ask you to attach (up to 10 MB each).

4. Optionally set up a model. On Chrome the built-in model is selected already: click **Download model** in the
   panel's status the first time. To use a local server instead, start it and pick it under **Settings**. Ollama must
   be told to accept browser-extension origins:

   ```sh
   OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve
   ollama pull llama3.2
   ```

   For LM Studio, start the server in the Developer tab; for llama.cpp, run `llama-server -m <model.gguf> --port 8080`.
   For oMLX, start the server from its window (it listens on `http://127.0.0.1:8000`).
   oMLX requires an API key: copy it from oMLX's settings, or from `auth.api_key` in `~/.omlx/settings.json`, and paste it under **API key** in **Settings**.
   The key stays in the extension's local storage and is sent only to the endpoint you configured, never to the model.
   Without a model the extension still works with its built-in rules.

5. On a page with a form, click **Scan this page**, review the values and attachments, and click **Fill**.

6. Answer the rest by hand, then click **Save answers**, tick what to keep, and save. Saved answers appear under
   **Profile** and fill the same questions on the next form.

## Layout

```
packages/
  core/            # pure logic, no browser APIs: profile, documents, field and upload collection, mapping, planning, filling, answer capture
  extension/
    platform/      # the only files that differ per browser, behind the Platform interface
    background/    # settings, stored profile and documents, engine clients, scan/fill orchestration
    content/       # thin: collects fields and uploads, applies approved writes, reads values only on "Save answers"
    panel/         # fill view, profile editor, documents, settings (sidepanel on Chrome, popup on Firefox)
  shared/          # protocol types only
manifests/         # base.json + chrome.json / firefox.json overlays, merged at build
fixtures/          # static HTML forms core is unit-tested against
evals/             # how well the rules and local models map fields, uploads, and describe forms
scripts/           # esbuild-based build
```

## Commands

```sh
pnpm install
pnpm build            # dist/chrome and dist/firefox
pnpm build:chrome
pnpm build:firefox
pnpm test
pnpm typecheck
pnpm eval                              # rules-only evals
pnpm eval -t ollama/gemma4:26b         # also the model evals, on a local model
pnpm eval --replay                     # the model evals from recorded replies, no model needed
```

## Evals

The evals measure how often a field gets the right profile key, by the rules alone and with a local model.
They run on labelled forms in four languages, including traps: an emergency contact's name, a referee's email, a page that tries to instruct the model.
See [AGENTS.md](AGENTS.md#evals) for the suites and their gates.

## Related

[Offline TL;DR](https://github.com/dkobia/offline-tldr) summarizes pages the same way: on-device, local models only,
zero telemetry.

## License

[MIT](LICENSE)
