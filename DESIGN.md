# Design

How Offline Autofill looks and behaves on screen.
The family language comes first and is shared with Moiré and Offline TL;DR; the Offline Autofill section after it is this project's own.

## Family language

This part is the same in Moiré, Offline TL;DR, and Offline Autofill.
Change it in all three repos in the same pass, so the family keeps one voice.

### Character

A precision instrument: quiet, exact, and calm.
The tool says what it is doing in plain words and gets out of the way.
Every surface (panel, popup, options page, onboarding, anything drawn on a page) follows these rules, not just the panel.

### Color

Near-monochrome inks and grays, anchored on the logo ink `#1f2328`.
Color carries state only: ok (green), warn (amber), and down or danger (red).
No decorative color, no gradients, no illustration.

Light and dark are two explicit palettes switched by `prefers-color-scheme`, with `color-scheme: light dark` on the root.
No `color-mix` on `currentColor` and no opacity tricks to derive a dark color from a light one.
Styles use the tokens; a raw color appears only where the tokens are defined, or where the page's stylesheet cannot reach them (an element drawn on a web page).

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg` | `#f5f5f3` | `#131417` | the page behind cards |
| `--surface` | `#ffffff` | `#1b1d21` | cards, inputs |
| `--surface-2` | `#ecedea` | `#26292e` | quiet fills: chips, hover, code |
| `--ink` | `#1f2328` | `#e7e9eb` | text, primary action, focus ring |
| `--muted` | `#656d76` | `#9aa1a8` | secondary text, micro-labels |
| `--line` | `#dfe1de` | `#2c2f34` | hairline borders and rules |
| `--ok` | `#1a7f37` | `#57ab5a` | ok state |
| `--warn` | `#9a6700` | `#d29922` | warn state |
| `--down` | `#b42318` | `#e5534b` | down or danger state |
| `--warn-line` / `--warn-surface` | `#e4cf9e` / `#fcf7ec` | `#57461c` / `#201d15` | a warn notice's border and fill |
| `--down-line` / `--down-surface` | `#eab7b1` / `#fdf2f1` | `#5f2b26` / `#251817` | a down notice's border and fill |

### Type

- Space Grotesk for headings, sentences, and buttons (`--font-display`).
- JetBrains Mono for labels, statuses, data, identifiers, and commands (`--font-mono`), with ligatures off.
- Micro-labels are uppercase mono with wide tracking, in `--muted`.
- Both fonts are bundled as woff2 in `packages/extension/panel/fonts/` and never loaded from a remote host.

### Space and shape

- A 4/8 spacing rhythm: gaps and card padding are mostly 8, 12, and 16px; tighter 2 to 6px padding is for small controls.
- Hairline borders: 1px in `--line`.
- Cards have a 10px radius; controls inside them 6px; chips and small marks 4px.
- No shadows inside the panel; a border separates.

### Hierarchy

- One primary action per view, solid ink (`button.primary`); every other button is quiet and outlined.
- Plain language at the top rank: a short human status next to a dot ("Ready", "Offline"), and error copy that says what to do next.
- Developer detail (rule traces, raw ids, endpoints, confidence values) is kept but demoted into `<details>`; raw identifiers render as small muted mono, never at decision rank.
- Enum values reach the screen through exhaustive `Record`s of human labels, never raw.
- Shell commands render in mono blocks with `user-select: all`.

### One expressive element

Each surface has one expressive element, built from the product's logo motif; everything else stays disciplined.
Motion is rare and means something: work in progress, never decoration.

### Accessibility floor

- A visible `:focus-visible` ring in ink on every interactive element.
- `prefers-reduced-motion` respected: animation stops and scrolling is instant.
- Real, labeled form controls; an icon-only button has an `aria-label`.
- Buttons at least 28px tall.
- Text meets WCAG AA contrast in both palettes.
- `[hidden] { display: none !important; }` stays, so an author `display` rule never shows a hidden section.

### Code

- Presentation logic that decides what to show is pure and DOM-free, with colocated unit tests; the rendering module only renders and wires.
- The panel is the reference implementation: read its stylesheet before adding a component, and reuse its classes and tokens rather than inventing near-copies.

### Checking a change

Look at every surface a change touches in both palettes, at sidepanel width (320 to 400px) and wide (640px), with long labels and long values.
Report alignment, spacing, clipping, focus, and contrast problems, even ones the change did not cause.

## Offline Autofill

### Surfaces

- The panel: the side panel on Chrome and the popup on Firefox (380 by 560px), with the Fill, Profile, Documents, and Settings views.
  While encryption is locked, the unlock view stands in for Fill, Profile, and Documents: a passphrase field with Unlock as its one primary action, and erasing folded away beneath it, the only button in the down color, its warning in the down color too.
  A passphrase error sits right under the fields it is about, in the down color, with the field at fault marked invalid and linked to it.
- The outline drawn on a web page around the field a review row fills.

### Expressive element

Stacked form fields filling in, the last one still being typed: the logo's motif.
It is the fill view's empty-state glyph, which pulses while a scan runs.

### Status

The header dot reads "Ready", "Rules only", or the model's trouble in a few words.
An unreachable model is a warning, never a blocker: filling works with the built-in rules alone.

### Review rows

- A row is a checkbox, the field's label, the value, and a tag; the whole row toggles the checkbox.
- A hovered row takes `--bg`, not `--surface-2`: a row carries muted text, which measures 4.46:1 on `--surface-2` in the light palette and 4.81:1 on `--bg`.
- Each tag's box hugs its own word at the end of the tag column, never stretched to the widest tag beside it.
- The value is mono and quiet: an editor shows no border until it is hovered or focused, so the list reads as values, not as a form.
- The tag says what to check: "model" for the model's mapping, "you" for one the user assigned, "guess" for a weak rule, or "edited" (in ink) once the user changed the value; a confident rule's unedited row has none.
- A second line holds an entry picker (another address or job) or a several-line value; the checkbox spans the lines and the label keeps the first.
- Switching one row to another entry switches the rows of its section on the same entry with it, and unticks one the new entry cannot fill, so an address or a job is never mixed.
- Clicking a row's label toggles it, as it always has; hovering a row finds its field without changing anything.
- "Not recognized" and "Skipped" are collapsed `<details>` lists below the plan; a picker beside an unrecognized field assigns it a profile item.

### Backup and import

- The Profile view opens with two quiet buttons, Export and Import; each opens its own card beneath them, and the editor's Save profile stays the view's one primary action.
- The export form is a card of two switches, "Include documents" (off) and "Protect with a passphrase" (on while encryption is on), with the passphrase twice beneath the second while it is on.
  Unprotected, a line in the warning color says who can read the file; its own Export is a quiet button, since the editor's Save profile is the view's primary action.
- A protected backup asks for its passphrase in a card of the same shape; a wrong one is told beside the field, as the vault's are.
- The import review stands in for the editor and its footer, in the Save answers style: a card of review rows, ticked, grouped under each section's micro-label, each tagged "add", "change", or "fill in".
  A change shows the stored value struck and quiet on its own line above the imported one; each line is cut short on its own, and its title holds the whole.
  A fill-in is named by the stored entry it completes, lists only the fields it adds, each with its label, and notes beneath, in quiet prose that wraps, the fields it leaves as saved.
  "Import n items" is the review's one primary action, with Cancel beside it.
- Escape closes the export card and the passphrase card as their Cancel does, and focus returns to the button that opened them.
- One status line under the buttons tells what happened, quiet while it works, then in the ok or down color, and takes focus after an import and on an error; after an export, focus returns to Export.

### Profile saved elsewhere

- A profile changed in another window reloads a clean editor at once; a dirty one keeps its edits, and the footer's status line says quietly that the profile changed elsewhere and that saving keeps both.
- A save that meets a conflict (a repeating section or an answer changed on both sides) writes nothing: the status line, in the down color and taking focus, names the parts and says what each way out does, and takes the footer's full width above the buttons.
  "Load saved profile", a quiet button beside Save profile, shows only then.

### The outline on the page

The only thing the extension draws on a web page.
It is the extension's own element, never a change to the page's control: a 2px ink border with a white halo, so it reads on light and dark pages, a 4px radius, and `pointer-events: none`.
Hovering a row shows it without scrolling; focusing or clicking a row also scrolls the field to the middle of the view, instantly under reduced motion.
It goes when the pointer or focus leaves the list, when a scan or fill starts, and when the panel closes.

### Store review and settings footers

In settings, a quiet footer sits below Remembered fields under a hairline (`border-top: 1px solid var(--line)`): the version in small muted mono (`v0.5.0`), a `Leave a review` link on builds with a store listing, and `Report an issue` (GitHub Issues), separated by muted middots.
Clicking `Leave a review` opens the store's reviews page in a new tab and permanently dismisses the one-time prompt.

In the Fill view, below the plan under a hairline (never in Profile, Documents, or Unlock), a one-time earned review footer appears only on listed builds, once at least 3 fills have succeeded and at least 3 days have elapsed since the install was first seen, while the panel is unlocked, idle, not in Save answers review, and the last fill on the current scan wrote at least one field or file.
It carries one muted line of neutral copy, a quiet outlined `Leave a review` link, a quiet `Report an issue` text link, and a quiet `Dismiss` text button; clicking `Leave a review` or `Dismiss` hides it permanently, and activating either while focus is inside the footer moves focus back to Scan (or the Fill tab when Scan is disabled).

### Reference

`packages/extension/panel/panel.css`, with the pure view modules beside it (`plan-view.ts`, `status-view.ts`, `profile-form.ts`, `review-view.ts`, and the rest listed in AGENTS.md).
