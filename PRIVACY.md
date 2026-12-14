# Privacy Policy

**Offline Autofill**

Last updated: 14 December 2026

## Summary

Offline Autofill does not collect, transmit, store on any server, or sell any personal data.
There are no analytics, no error reporting, no accounts, and no servers operated by the developer.
The extension communicates only with software running on your own computer.

## What the extension stores

Your profile - the name, contact details, addresses, education, and employment history you enter, and the answers you choose to save from forms you filled - is stored in your browser's extension storage on your device.
It is isolated from web pages and from other extensions.
It is not uploaded anywhere, and the developer has no access to it.

Unless you turn on encryption, the profile is stored as plain data, protected by your operating system's user account and disk encryption.

Documents you add (a resume, a cover letter, a transcript, a photo) are stored the same way: the file itself, its name and type, the kind you assigned, and any description you typed.
Each file may be up to 10 MB; the extension asks for the `unlimitedStorage` permission so that a few such files fit.

Settings (the selected engine, its localhost address, the model name, a local server's API key if you entered one, and the filling and locking options) are stored the same way, and are never encrypted.

When you assign a profile item to a field by hand, or fill a field the model recognized, the extension remembers that choice for the site, so the next visit to it needs neither you nor the model.
For each such field it keeps the site's hostname (for example `jobs.example.com`, never the page's full address), a description of the field (its type, `name` and `id` attributes, label, and section heading), and which profile item, saved answer, or document kind it takes.
It never keeps the value that was filled.
These are stored the same way, and the extension's settings list the sites and let you forget one or all of them.

On listed store builds (Chrome), the extension also keeps a small local review-prompt record: when this install was first seen, a counter capped at 3 successful fills, and whether you dismissed or followed the one-time review link.
It holds no profile, document, or page data and is never sent anywhere; clicking **Leave a review** or **Report an issue** opens the Chrome Web Store or GitHub in a normal browser tab.

### Encryption with a passphrase

Encryption is off by default.
When you turn it on in the extension's settings, your profile, saved answers, documents (their contents, names, and descriptions), and remembered fields are encrypted on your device with AES-GCM.
The key that encrypts them is itself protected by your passphrase, through PBKDF2-SHA256 with 600,000 iterations.
The passphrase is never stored.
While the extension is unlocked, the key is kept in the browser's memory-only session storage and is never written to disk.
It is removed when you lock the extension and when the browser closes.
It is also removed once the extension has gone unused for the time you chose (15 minutes by default), at the first moment the extension checks: an open extension panel checks on time, and locks when the time is up.
With the panel closed, the key stays in the browser's session memory, never on disk, past that time, until the extension is next used, which locks it first, or until the browser closes.
If a change to turn encryption on or off is interrupted, some records may stay in their old form until it finishes, the next time the extension is used.
Without the passphrase the encrypted data cannot be read, by you or by anyone else.
There is no recovery: if you forget the passphrase, the only way back is to erase the profile, documents, and remembered fields and start again.
These stay unencrypted: the settings, the record that holds the protected key, the identifiers of documents being cleaned up after a failed change, a count of how many times the data was erased, the panel's own display preferences, and (on listed store builds) a small local review-prompt record (when this install was first seen, a counter capped at 3 successful fills, and whether you dismissed or followed the one-time review link).
That review-prompt record holds no profile, document, or page data and is never sent anywhere; clicking **Leave a review** or **Report an issue** opens the Chrome Web Store or GitHub in a normal browser tab.
Anyone who can read the browser's files can still see how many documents are stored and roughly how large they are.
Data stored before encryption was turned on may remain in the browser's storage files on disk until the browser compacts them.

Removing the extension deletes all of it: the profile, the documents, the remembered fields, and the settings.

### Backup files you export

When you choose **Export**, the extension makes a file of your profile and saved answers, and your browser saves it where you choose.
Documents are included only when you tick **Include documents**.
The file is created on your device and is never sent anywhere; once saved, it is outside the extension, and keeping it safe is up to you.
Unless you choose **Protect with a passphrase**, the file is plain text that anyone who has it can read, even when encryption is on in the extension.
A protected file is encrypted with AES-GCM under a key PBKDF2-SHA256 derives from the passphrase you give it, which may differ from the extension's own.
That passphrase is never stored, and there is no recovery: without it the file cannot be opened.
Settings and remembered fields are never exported.

When you choose **Import**, the extension reads the file you pick (a backup, a JSON Resume, or a vCard) on your device.
It shows what the file would add or change, and stores only what you tick; it does not keep the file.
An imported file is never sent anywhere, and no part of it is given to a model.

If you use Chrome's built-in model (Gemini Nano), the model itself is Chrome's, not the extension's: Chrome downloads it once, from Google, when you click **Download model** in the extension's status, stores it with the browser, and shares it with every site and extension that uses it.
The extension never starts that download on its own, and removing the extension does not remove the model; Chrome manages it, and `chrome://on-device-internals` shows it.

## What the extension accesses

When you click **Scan this page**, the extension reads the structure of the form on that page: field labels, names, types, dropdown options, and the labels and accepted file types of its upload controls.
To describe the form, it also reads the page title, headings, paragraph text, button labels, and the labels of file-upload controls.
It also notes the hostname of the page, and of each frame holding a form, to look up the fields you confirmed there before; the rest of the address is not read.
This happens on your device.

If you have enabled a model, the fields the built-in rules could not recognize are described to an on-device model: on Chrome, by default, the browser's built-in model, which runs inside Chrome on your device and sends nothing anywhere; or a local inference server that you run yourself, at an address on `localhost` or `127.0.0.1` that you configure in the extension's settings.
What follows about "the local server" applies to the built-in model in the same way: it receives the same descriptions and nothing more.
For each such field that description is its label, its `name` or `id` attribute, its type, the heading of its section, and its dropdown options.
With the form summary switched on (the default), the page title, headings, paragraph text, button labels, and the labels of file-upload controls are sent to that same local server so it can describe the form, together with each fillable field's label, type, section heading, and whether it is required (the first 40 fields; beyond that only a count of the rest).
A field without a label is named by its ARIA label, placeholder, or the prose beside it, and failing those by its `name` attribute.
Upload controls the built-in rules could not place are described to that server by their label, `name` or `id`, accepted file types, and section heading, so it can say which kind of document (resume, cover letter, transcript, and so on) each asks for.
Your documents themselves, their file names, and your descriptions of them are never sent to the model.
The questions of your saved answers are sent to the model as part of the vocabulary it may choose from, so it can recognize the same question on another form; the answers themselves are never sent.
Fields the extension refuses to fill (passwords, one-time codes, payment cards, bank accounts, government identifiers) are described to the model only by kind ("a password"), never by label or name.
Page text can contain personal information the page itself shows; that text stays on your machine, but it does reach the local server you chose.
Examples are Ollama, LM Studio, and a llama.cpp server.
That server is on your machine, under your control, and is not operated by the developer of this extension.
**Your profile values are never included in what is sent to the model.**

When you click **Fill**, the values you reviewed are written into the page's form fields, and the documents you reviewed are handed to the page's upload controls, exactly as if you had chosen them in the file dialog.
That is the only time profile data or a document reaches a web page, and only into the fields you left selected.
The page then does with the file what it would do with any upload; the extension does not control where the site sends it.

When you click **Save answers**, the extension reads the current values of the form fields it could fill on that page - the same visible, editable fields a scan would offer, never a password, code, card, bank account, or identifier field - and lists them for review.
Nothing is stored until you choose which ones to keep and confirm; the rest are discarded.
That is the only time a value from a page enters the extension, and it never leaves your device or reaches the model.

No page content, no profile data, no prompt, and no metadata is ever sent to the developer or to any third party.

The extension declares access only to `localhost` and `127.0.0.1`.
It requests no other hosts.
In addition, the address you configure is checked against a list of local hostnames before every request, so nothing can be sent to a remote server even if the stored setting were altered.

## Permissions

- **`activeTab` and `scripting`** let the extension read the form fields of the page you asked it to fill, write your reviewed values into them, and read what you typed when you click **Save answers**.
- **`webNavigation`** lets the extension list the frames of that one page, because application forms are often embedded from another site (a company careers page showing a Greenhouse or Lever form).
  It is used only when you scan or fill, only for the tab you are looking at, and only to find the frames to ask; the addresses it returns are not kept, shown, or sent anywhere.
  Chrome describes this permission as "Read your browsing history"; the extension reads no history.
- **`storage`** keeps your profile, documents, remembered fields, settings, and the small review-prompt record, as described above.
- **`unlimitedStorage`** lets the stored documents exceed the browser's default 10 MB allowance for extension storage.
- **`sidePanel`** displays the extension's own interface. It does not read page content.
- **Access to `localhost` and `127.0.0.1`** lets the extension reach the local inference server you run.
- Chrome's built-in model needs no permission; the extension uses Chrome's Prompt API, which runs the model inside the browser.

The extension's content script is registered for all sites, because you may ask to fill a form on any page.
It reads form structure, reads typed values, and writes values only when you ask it to from the panel.

## Third parties

There are none.
No data is shared with, sold to, or transferred to any third party, and none is used for advertising, profiling, or creditworthiness.

## Children

The extension collects no data from anyone, including children.

## Changes

Any change to this policy will be published in this file, in the extension's public repository, with an updated date above.

## Contact

Questions or concerns: https://github.com/dkobia/offline-autofill/issues
