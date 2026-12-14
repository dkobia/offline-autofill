// Background orchestration: settings, the stored profile and documents, and
// the scan/fill round trips to the active tab. Parameterized over Platform
// and the engine factory so it is testable with fakes; the entry point
// (index.ts) wires in the real implementations.
//
// The background is the only surface that sees profile values, documents,
// and field schemas together (in core's planFill). The content script sees
// field schemas and, at fill time, the approved values and files; the model
// sees schemas and page text (for the form summary) only.
//
// Documents live in storage.local like the profile: a metadata index under
// DOCUMENTS_KEY and each file's bytes, base64, under its own key, so listing
// never reads a byte. Data is written before its index entry and removed
// after it, so the index never points at bytes that are not there.
//
// The profile, the document index, each document's bytes, and the remembered
// sites are read and written only through the Vault (vault.ts), which seals
// them when encryption is on. While it is locked, every request that touches
// them is answered `{ locked: true }` and nothing is planned, filled, saved,
// or listed. Turning encryption on or off, and erasing, run under the
// profile, document, and site locks, so no save interleaves with them.
//
// MV3 constraint honored by startBackground: no top-level await, and all
// listeners are registered synchronously when it is called at load.

import {
  MAX_BACKUP_BYTES,
  MAX_DOCUMENT_BYTES,
  MIN_PASSPHRASE_LENGTH,
  PBKDF2_ITERATIONS,
  SEALED_ITERATIONS,
  type IterationRange,
  ImportError,
  applyAnswers,
  applyImport,
  buildBackup,
  type PlainBackup,
  normalizeBackupDocuments,
  utf8ByteLength,
  passphraseAcceptable,
  proposeImport,
  readImport,
  sameDocument,
  sealBackup,
  serializeBackup,
  assignableKeys,
  assignableKinds,
  documentFitsUpload,
  base64ByteLength,
  buildSummaryPrompt,
  describeAnswers,
  eligibleFields,
  fieldSignature,
  uploadSignature,
  eligibleUploads,
  forgetEntries,
  forgetSites,
  isAnswerKey,
  isDocumentKind,
  isProfileEmpty,
  isProfileKey,
  mergeFormContexts,
  normalizeDocuments,
  normalizeProfile,
  mergeProfileEdits,
  RecordUnreadable,
  normalizeSiteMappings,
  outlineForm,
  planFill,
  proposeAnswers,
  recallMappings,
  rememberMappings,
  profileFillsField,
  rememberedFitsField,
  resolveMappings,
  resolveUploads,
  signItems,
  siteKey,
  siteList,
  type AnswerCandidate,
  type AnswerSpec,
  type BackupDocument,
  type DocumentBytes,
  type ImportItem,
  type ImportedData,
  type CollectedField,
  type FilePayload,
  type FillPlan,
  type FormContext,
  type FormSummary,
  type Profile,
  type RememberedEntry,
  type RememberedMapping,
  type SiteMappings,
  type StoredDocument,
  type SummaryInput,
  type UploadField,
  type WriteRequest,
} from "@offline-autofill/core";
import type {
  AddDocumentResponse,
  ApplyFillResponse,
  ApplyImportResponse,
  AssignFieldResponse,
  BackgroundRequest,
  CollectFieldsResponse,
  ContentRequest,
  DescribeFormResponse,
  DescribeResponse,
  DocumentKind,
  EngineErrorCode,
  ExportProfileResponse,
  FillRequest,
  FillResponse,
  GetProfileResponse,
  GetReviewPromptResponse,
  SaveProfileResponse,
  GetSettingsResponse,
  HighlightResponse,
  ListDocumentsResponse,
  LockedResponse,
  NewDocument,
  ProbeEngineResponse,
  CollectAnswersResponse,
  PlannedValue,
  ReadAnswersResponse,
  ReadImportResponse,
  ReviewPromptState,
  SaveAnswersResponse,
  ScanResponse,
  Settings,
  SiteMappingsResponse,
  UnmappedField,
  VaultResponse,
  VaultStatus,
} from "@offline-autofill/shared";
import type { Platform } from "../platform/types";
import { defaultSettings, modelSelected, normalizeSettings } from "../lib/settings";
import { dismissReviewPrompt, normalizeReviewPrompt, recordReviewSuccess, type ReviewTransition } from "../lib/review-prompt";
import { EngineError, type EngineClient } from "./engines";
import { qualifyRef, splitRef } from "./frame-refs";
import { DOCUMENTS_KEY, DOCUMENT_ORPHANS_KEY, PROFILE_KEY, REVIEW_PROMPT_KEY, SETTINGS_KEY, SITE_MAPPINGS_KEY, documentDataKey } from "./storage-keys";
import { VaultLocked, VaultRefused, createVaultStore } from "./vault";

export { DOCUMENTS_KEY, DOCUMENT_ORPHANS_KEY, PROFILE_KEY, REVIEW_PROMPT_KEY, SETTINGS_KEY, SITE_MAPPINGS_KEY, documentDataKey } from "./storage-keys";

/** A local model can take a while on weak hardware; past this the outline stands alone. */
export const SUMMARY_TIMEOUT_MS = 90_000;
/** Recent model descriptions, so a rescan of the same form after a fill is free. */
export const SUMMARY_CACHE_MAX = 20;
/** Tabs whose last scan is kept for assigning fields and learning from the fill. */
export const SCAN_STATE_MAX = 8;

/** Where a field or upload of a scan sits, for remembering it: its frame's site and its signature there. */
interface SignedRef {
  target: "field" | "upload";
  signature: string;
  ordinal: number;
  host?: string;
}

/**
 * What the background keeps of a tab's last scan: how each field and
 * upload is signed, how each was mapped, which rows the plan offered, and
 * whether a fill ran. An assignment reads the page again. No value: the plan's values
 * go to the panel and are not kept here. Lives and dies with the service
 * worker; an assignment after it is gone asks for a new scan.
 */
interface ScanState {
  signed: Map<string, SignedRef>;
  /** How each field or upload was mapped, beyond the rules; `recalled` when it came from the site's memory. */
  mapped: Map<string, RememberedMapping & { recalled?: true }>;
  /** Refs the plan offered as rows: only these can be unticked. */
  offered: Set<string>;
  /** Whether a fill already ran for this scan; a later fill's unticked rows were written before, not refused. */
  filledOnce: boolean;
}

export interface BackgroundDeps {
  platform: Platform;
  createEngine: (settings: Settings) => EngineClient;
  /** Overridable for tests; production uses SUMMARY_TIMEOUT_MS. */
  summaryTimeoutMs?: number;
  /** The clock the auto-lock reads; tests move it. */
  now?: () => number;
  /** PBKDF2 iterations for a new or re-wrapped vault; tests pass few. */
  vaultIterations?: number;
}

export function startBackground({ platform, createEngine, summaryTimeoutMs = SUMMARY_TIMEOUT_MS, now, vaultIterations }: BackgroundDeps): void {
  const clock = now ?? Date.now;
  /**
   * The iteration counts a protected backup may name: near the vault's own,
   * widened only by the few iterations tests seal with, so the background
   * can read back what it exports.
   */
  const backupIterations: IterationRange =
    vaultIterations === undefined
      ? SEALED_ITERATIONS
      : { min: Math.min(vaultIterations, SEALED_ITERATIONS.min), max: Math.max(vaultIterations, SEALED_ITERATIONS.max) };
  platform.initPanelBehavior();

  /** A fresh install uses the browser's built-in model where there is one; a saved choice is kept as saved. */
  const defaults = defaultSettings(platform.builtInModel !== undefined);
  const vault = createVaultStore({
    platform,
    autoLockMinutes: async () => (await loadSettings()).autoLockMinutes,
    ...(now ? { now } : {}),
    ...(vaultIterations !== undefined ? { iterations: vaultIterations } : {}),
  });

  // Keyed by engine, model, endpoint, and the exact prompt text: the same
  // form on the same model gives the same answer (temperature 0). Lives and
  // dies with the service worker.
  const summaryCache = new Map<string, FormSummary>();
  /** Requests for the same key while one is in flight share its answer instead of queueing another. */
  const summaryInFlight = new Map<string, Promise<FormSummary | undefined>>();
  /** Each tab's last scan, oldest first. */
  const scans = new Map<number, ScanState>();

  // Every change to the index is a read-modify-write; two at once (edits to
  // two cards saved back to back, two panels adding) would drop one. They
  // run one after another instead.
  let documentWrites: Promise<unknown> = Promise.resolve();
  let siteWrites: Promise<unknown> = Promise.resolve();
  let profileWrites: Promise<unknown> = Promise.resolve();
  let settingsWrites: Promise<unknown> = Promise.resolve();
  let reviewWrites: Promise<unknown> = Promise.resolve();

  /**
   * A request that reads or writes protected data: answered `{ locked: true }`
   * when the vault is locked, checked before anything else so the answer is
   * the same whatever else is wrong, and again wherever a lock lands mid-way.
   * A turn-on or turn-off that stopped partway is finished first.
   */
  function guarded<T>(run: () => Promise<T>): Promise<T | LockedResponse> {
    return settle()
      .then(() => vault.ensureOpen())
      .then(run)
      .catch((error: unknown) => {
        if (error instanceof VaultLocked) {
          return { locked: true } as const;
        }
        throw error;
      });
  }

  /**
   * Finishes a migration that stopped partway, under every lock, when one
   * is pending (one read otherwise). Reads accept plain and sealed records
   * alike, so a failure here leaves the request to run as it is; it is
   * tried again at the next use.
   */
  async function settle(): Promise<void> {
    if ((await vault.unfinished()) === null) {
      return;
    }
    await withAllLocks(() => vault.resume()).catch(logUnfinished);
  }

  platform.onMessage((message) => {
    const request = message as BackgroundRequest;
    switch (request?.type) {
      case "get-settings":
        return loadSettings().then((settings): GetSettingsResponse => ({ settings }));
      case "save-settings":
        return withSettingsLock(async (): Promise<GetSettingsResponse> => {
          // The auto-lock changes only through set-auto-lock, so a panel holding an old copy cannot undo it.
          const { autoLockMinutes } = await loadSettings();
          const settings = { ...normalizeSettings(request.settings, defaults), autoLockMinutes };
          await platform.setSetting(SETTINGS_KEY, settings);
          return { settings };
        });
      case "probe-engine":
        return probeEngine(normalizeSettings(request.settings, defaults));
      case "get-profile":
        return guarded(() => loadProfile().then((profile): GetProfileResponse => ({ profile })));
      case "save-profile": {
        const profile = normalizeProfile(request.profile);
        if (request.base === undefined) {
          return guarded(() => withProfileLock(() => vault.write(PROFILE_KEY, profile).then((): GetProfileResponse => ({ profile }))));
        }
        const base = request.base;
        // Only the editor's own changes, laid onto the profile as stored now: a write made elsewhere since is never dropped.
        return guarded(() =>
          withProfileLock(async (): Promise<SaveProfileResponse> => {
            const stored = await loadProfile();
            const merged = mergeProfileEdits(base, profile, stored);
            if (merged.conflicts.length > 0) {
              return { conflict: true, profile: stored, parts: merged.conflicts };
            }
            await vault.write(PROFILE_KEY, merged.profile);
            return { profile: merged.profile };
          }),
        );
      }
      case "list-documents":
        return guarded(() =>
          withDocumentLock(async (): Promise<ListDocumentsResponse> => {
            await sweepOrphans();
            return { documents: await loadDocuments() };
          }),
        );
      case "add-document":
        return guarded(() => addDocument(request.document));
      case "update-document":
        return guarded(() => updateDocument(request.id, request.kind, request.description));
      case "remove-document":
        return guarded(() => removeDocument(request.id));
      case "scan-page":
        return guarded(() => scanPage());
      case "describe-page":
        return describePage();
      case "fill-page":
        return guarded(() => fillPage(request.tabId, request.requests));
      case "read-answers":
        return guarded(() => readAnswers(Array.isArray(request.planned) ? request.planned : []));
      case "save-answers":
        return guarded(() => saveAnswers(Array.isArray(request.chosen) ? request.chosen : []));
      case "assign-field":
        return guarded(() => assignField(request.tabId, request.ref, request.key, request.entry));
      case "highlight-field":
        return highlightField(request.tabId, request.ref, request.scroll === true);
      case "clear-highlight":
        return clearPageHighlight(request.tabId).then(() => ({}));
      case "list-site-mappings":
        return guarded(() => loadSiteMappings().then((store): SiteMappingsResponse => ({ sites: siteList(store) })));
      case "clear-site-mappings": {
        // Every site only when no host is named; a host that is not a string forgets nothing.
        const all = request.host === undefined;
        return guarded(() =>
          changeSiteMappings((store) => (all ? forgetSites(store) : typeof request.host === "string" ? forgetSites(store, request.host) : store)).then(
            (store): SiteMappingsResponse => ({ sites: siteList(store) }),
          ),
        );
      }
      case "export-profile":
        return guarded(() => exportProfile(request.includeDocuments === true, typeof request.passphrase === "string" ? request.passphrase : undefined));
      case "read-import":
        return guarded(() => readImportFile(text(request.text), text(request.fileName), typeof request.passphrase === "string" ? request.passphrase : undefined));
      case "apply-import":
        return guarded(() => applyImportItems(Array.isArray(request.chosen) ? request.chosen : []));
      case "vault-status":
        return answerVault(settle);
      case "set-auto-lock":
        return answerVault(() =>
          withSettingsLock(async () => {
            const settings = await loadSettings();
            await platform.setSetting(SETTINGS_KEY, normalizeSettings({ ...settings, autoLockMinutes: request.minutes }, defaults));
          }),
        );
      case "vault-enable":
        return answerVault(() => withAllLocks(() => vault.enable(text(request.passphrase))));
      case "vault-unlock":
        return answerVault(() =>
          withAllLocks(async () => {
            await vault.unlock(text(request.passphrase));
            // A migration cut short is finished now that the key is at hand; failing that, at the next use.
            await vault.resume().catch(logUnfinished);
          }),
        );
      case "vault-lock":
        return answerVault(() => vault.lock());
      case "vault-change":
        return answerVault(() => withAllLocks(() => vault.change(text(request.current), text(request.next))));
      case "vault-disable":
        return answerVault(() => withAllLocks(() => vault.disable(text(request.passphrase))));
      case "vault-reset":
        return answerVault(() =>
          withAllLocks(async () => {
            await vault.reset();
            // What the last scans signed is gone with the sites it pointed into.
            scans.clear();
          }),
        );
      case "get-review-prompt":
        return updateReviewPrompt((state) => ({ state, changed: false }));
      case "dismiss-review-prompt":
        return updateReviewPrompt(dismissReviewPrompt);
      default:
        return undefined;
    }
  });

  // A migration a restart cut short is finished as soon as the key is at
  // hand; started here, not awaited, so the listener above stays registered
  // synchronously at load.
  void withAllLocks(() => vault.resume()).catch(logUnfinished);

  /** Runs a vault request and answers with the status after it, and why it failed when it did. Never a passphrase. */
  async function answerVault(run: () => Promise<void>): Promise<VaultResponse> {
    try {
      await run();
    } catch (error) {
      const status = await vaultStatus().catch((): VaultStatus => ({ state: "locked", locksAt: null, autoLockMinutes: 15, unfinished: null, erasures: 0 }));
      if (error instanceof VaultRefused) {
        if (error.code === "unfinished") {
          logUnfinished(error.cause);
        }
        return { ok: false, error: error.code, message: error.message, ...status };
      }
      return { ok: false, error: "storage", message: `Couldn’t change the stored data: ${errorText(error)}`, ...status };
    }
    return { ok: true, ...(await vaultStatus()) };
  }

  async function vaultStatus(): Promise<VaultStatus> {
    const [report, settings] = await Promise.all([vault.status(), loadSettings()]);
    return { ...report, autoLockMinutes: settings.autoLockMinutes };
  }

  /** A migration that could not finish: it is tried again at the next use; this only makes the cause visible. */
  function logUnfinished(error: unknown): void {
    console.error("Offline Autofill: couldn’t finish the encryption change; it continues at the next use.", error);
  }

  /** Settings writes run one after another: save-settings and set-auto-lock each read, change, and write. */
  function withSettingsLock<T>(run: () => Promise<T>): Promise<T> {
    const next = settingsWrites.then(run, run);
    settingsWrites = next.catch(() => undefined);
    return next;
  }

  async function loadSettings(): Promise<Settings> {
    return normalizeSettings(await platform.getSetting(SETTINGS_KEY, undefined), defaults);
  }

  async function loadProfile(): Promise<Profile> {
    return normalizeProfile(await vault.read(PROFILE_KEY));
  }

  async function loadDocuments(): Promise<StoredDocument[]> {
    return normalizeDocuments(await vault.read(DOCUMENTS_KEY));
  }

  /** Profile writes run one after another, so a save that reads, changes, and writes cannot lose another's change. */
  function withProfileLock<T>(run: () => Promise<T>): Promise<T> {
    const next = profileWrites.then(run, run);
    profileWrites = next.catch(() => undefined);
    return next;
  }

  function withSiteLock<T>(run: () => Promise<T>): Promise<T> {
    const next = siteWrites.then(run, run);
    siteWrites = next.catch(() => undefined);
    return next;
  }

  /**
   * Every protected write waits: turning encryption on or off rewrites
   * every protected record, and a save between its read and its write would
   * be lost or left plain. Always taken in this order; the only other path
   * that holds two (an export or an import with documents) takes the profile
   * lock, then the document lock, the same order, so they cannot deadlock.
   */
  function withAllLocks<T>(run: () => Promise<T>): Promise<T> {
    return withProfileLock(() => withDocumentLock(() => withSiteLock(run)));
  }

  async function loadSiteMappings(): Promise<SiteMappings> {
    return normalizeSiteMappings(await vault.read(SITE_MAPPINGS_KEY));
  }

  /** Reads, changes, and writes the remembered fields under their own lock, so concurrent changes never lose one. */
  function changeSiteMappings(change: (store: SiteMappings) => SiteMappings): Promise<SiteMappings> {
    return withSiteLock(async () => {
      const before = await loadSiteMappings();
      const after = change(before);
      if (after !== before) {
        await vault.write(SITE_MAPPINGS_KEY, after);
      }
      return after;
    });
  }

  /** Remembers entries per site, and says whether they were stored; a failure costs only the next visit, never this fill. */
  async function remember(entries: { host: string; entry: RememberedEntry }[]): Promise<boolean> {
    if (entries.length === 0) {
      return false;
    }
    const now = Date.now();
    return changeSiteMappings((store) => entries.reduce((current, { host, entry }) => rememberMappings(current, host, [entry], now), store)).then(
      () => true,
      () => false,
    );
  }

  /** Forgets the remembered model mappings of these items, so the model is asked about them again. */
  async function forgetModel(entries: { host: string; item: SignedRef }[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    await changeSiteMappings((store) => entries.reduce((current, { host, item }) => forgetEntries(current, host, [item], "model"), store)).catch(() => undefined);
  }

  function keepScan(tabId: number, state: ScanState): void {
    scans.delete(tabId);
    scans.set(tabId, state);
    if (scans.size > SCAN_STATE_MAX) {
      scans.delete(scans.keys().next().value!);
    }
  }

  function withDocumentLock<T>(run: () => Promise<T>): Promise<T> {
    const next = documentWrites.then(run, run);
    documentWrites = next.catch(() => undefined);
    return next;
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /** A lock landing mid-way is the request's answer, never a storage failure to report. */
  function rethrowLocked(error: unknown): void {
    if (error instanceof VaultLocked) {
      throw error;
    }
  }

  async function loadOrphans(): Promise<string[]> {
    const raw = await platform.getSetting<unknown>(DOCUMENT_ORPHANS_KEY, []);
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string" && id !== "") : [];
  }

  /** Records the intent to touch an id's bytes. Throws when storage will not take it, and then nothing else is attempted. */
  async function noteIntent(id: string): Promise<void> {
    const orphans = await loadOrphans();
    if (!orphans.includes(id)) {
      await platform.setSetting(DOCUMENT_ORPHANS_KEY, [...orphans, id]);
    }
  }

  /**
   * The operation completed; nothing is left to clean up for this id. Never
   * throws: it runs after the operation is done and must not undo it, and
   * the next sweep clears a stale intent anyway.
   */
  async function clearIntent(id: string): Promise<void> {
    try {
      const orphans = await loadOrphans();
      if (orphans.includes(id)) {
        await platform.setSetting(
          DOCUMENT_ORPHANS_KEY,
          orphans.filter((entry) => entry !== id),
        );
      }
    } catch {
      // Left for the next sweep.
    }
  }

  /**
   * Deletes what earlier failures or restarts left behind. An id still in
   * the index is a document whose operation completed but whose intent was
   * not cleared: its bytes stay, only the entry goes. Whatever still fails
   * stays listed for next time.
   */
  async function sweepOrphans(): Promise<void> {
    const orphans = await loadOrphans();
    if (orphans.length === 0) {
      return;
    }
    const indexed = new Set((await loadDocuments()).map((document) => document.id));
    const remaining: string[] = [];
    for (const id of orphans) {
      if (indexed.has(id)) {
        continue;
      }
      try {
        await vault.remove(documentDataKey(id));
      } catch {
        remaining.push(id);
      }
    }
    if (remaining.length !== orphans.length) {
      await platform.setSetting(DOCUMENT_ORPHANS_KEY, remaining).catch(() => undefined);
    }
  }

  async function addDocument(input: NewDocument): Promise<AddDocumentResponse> {
    const data = typeof input?.data === "string" ? input.data : "";
    const size = base64ByteLength(data);
    if (size <= 0) {
      return { ok: false, error: "empty", message: "That file is empty." };
    }
    if (size > MAX_DOCUMENT_BYTES) {
      return { ok: false, error: "too-large", message: `That file is too big. Files up to ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB can be stored.` };
    }
    const [document] = normalizeDocuments([
      {
        id: crypto.randomUUID(),
        kind: input.kind,
        description: input.description,
        fileName: input.fileName,
        mimeType: input.mimeType,
        size,
        addedAt: new Date().toISOString(),
      },
    ]);
    if (!document) {
      return { ok: false, error: "empty", message: "That file has no name." };
    }
    return withDocumentLock(async () => {
      await sweepOrphans();
      try {
        // Intent first: if storage will not even take that, no bytes are written.
        await noteIntent(document.id);
      } catch (error) {
        return { ok: false, error: "storage", message: `Couldn’t store the file: ${errorText(error)}` };
      }
      let documents: StoredDocument[];
      try {
        await vault.write(documentDataKey(document.id), data);
        documents = [...(await loadDocuments()), document];
        await vault.write(DOCUMENTS_KEY, documents);
      } catch (error) {
        // Bytes without an index entry are unreachable: take them back out
        // now, or, that failing, leave the recorded intent for the next sweep.
        await vault
          .remove(documentDataKey(document.id))
          .then(() => clearIntent(document.id))
          .catch(() => undefined);
        rethrowLocked(error);
        return { ok: false, error: "storage", message: `Couldn’t store the file: ${errorText(error)}` };
      }
      // Outside the try: the document is stored, and nothing after this may undo that.
      await clearIntent(document.id);
      return { ok: true, documents };
    });
  }

  function updateDocument(id: string, kind: DocumentKind, description: string): Promise<ListDocumentsResponse> {
    return withDocumentLock(async () => {
      await sweepOrphans();
      const before = await loadDocuments();
      const documents = normalizeDocuments(before.map((document) => (document.id === id ? { ...document, kind, description } : document)));
      try {
        await vault.write(DOCUMENTS_KEY, documents);
        return { documents };
      } catch (error) {
        rethrowLocked(error);
        return { documents: before, error: `Couldn’t save the change: ${errorText(error)}` };
      }
    });
  }

  /**
   * The index entry goes first, then the bytes. If the bytes cannot be
   * removed the entry is put back, so the document stays visible and the
   * user can try again rather than leaving invisible bytes behind.
   */
  function removeDocument(id: string): Promise<ListDocumentsResponse> {
    return withDocumentLock(async () => {
      await sweepOrphans();
      const before = await loadDocuments();
      const documents = before.filter((document) => document.id !== id);
      try {
        // Intent first, so bytes that outlive their entry are always known.
        await noteIntent(id);
        await vault.write(DOCUMENTS_KEY, documents);
      } catch (error) {
        await clearIntent(id);
        rethrowLocked(error);
        return { documents: before, error: `Couldn’t remove it: ${errorText(error)}` };
      }
      try {
        await vault.remove(documentDataKey(id));
      } catch (error) {
        // Put the entry back so the bytes stay reachable and removable; if
        // even that fails, the recorded intent has the next sweep delete
        // them. What is answered is what storage actually holds.
        await vault
          .write(DOCUMENTS_KEY, before)
          .then(() => clearIntent(id))
          .catch(() => undefined);
        return { documents: await loadDocuments(), error: `Couldn’t remove it: ${errorText(error)}` };
      }
      // Outside the try: the document is gone, and nothing after this may bring half of it back.
      await clearIntent(id);
      return { documents };
    });
  }

  /** A stored document as the tab receives it, or nothing when it is gone. */
  async function loadDocumentFile(id: string): Promise<FilePayload | undefined> {
    const document = (await loadDocuments()).find((entry) => entry.id === id);
    const data = await vault.read(documentDataKey(id));
    if (!document || typeof data !== "string" || data === "") {
      return undefined;
    }
    return { name: document.fileName, type: document.mimeType, data };
  }

  // ---- Backup and import -------------------------------------------------------------

  /** "offline-autofill-2026-12-11.json", by the local date. */
  function backupFileName(): string {
    const date = new Date(clock());
    const pad = (value: number) => String(value).padStart(2, "0");
    return `offline-autofill-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.json`;
  }

  /**
   * The stored profile, and the documents with their bytes when asked, as a
   * backup file's text: sealed under the passphrase when one is given, which
   * is used here and nowhere else. Read under the profile and document locks,
   * so a save in flight lands wholly before or after. A file import would
   * refuse for its size is never written.
   */
  async function exportProfile(includeDocuments: boolean, passphrase: string | undefined): Promise<ExportProfileResponse> {
    if (passphrase !== undefined && !passphraseAcceptable(passphrase)) {
      return { ok: false, error: "weak-passphrase", message: `Use at least ${MIN_PASSPHRASE_LENGTH} characters.` };
    }
    const exportedAt = new Date(clock()).toISOString();
    let leftOut = 0;
    /** A document's bytes, or undefined when its sealed record cannot be opened: one damaged file never sinks the export. */
    const readBytes = async (id: string): Promise<unknown> => {
      try {
        return await vault.read(documentDataKey(id));
      } catch (error) {
        if (error instanceof RecordUnreadable) {
          return undefined;
        }
        throw error;
      }
    };
    let backup: PlainBackup;
    try {
      backup = await withProfileLock(() =>
        includeDocuments
          ? withDocumentLock(async () => {
              const profile = await loadProfile();
              const documents: BackupDocument[] = [];
              for (const document of await loadDocuments()) {
                const data = await readBytes(document.id);
                // Judged as an import would judge it: bytes missing, unreadable, damaged, or over the cap are left out, and said so.
                const { documents: readable } = normalizeBackupDocuments([{ ...document, data }]);
                if (typeof data === "string" && readable.length === 1) {
                  documents.push({ ...document, data });
                } else {
                  leftOut += 1;
                }
              }
              return buildBackup(profile, documents, exportedAt);
            })
          : loadProfile().then((profile) => buildBackup(profile, undefined, exportedAt)),
      );
    } catch (error) {
      // A lock is the caller's to answer; anything else (storage failing, the profile itself unreadable) is said, never a silent no-answer.
      rethrowLocked(error);
      return { ok: false, error: "storage", message: `Couldn’t read your profile to export it: ${errorText(error)}` };
    }
    const tooLarge = (): ExportProfileResponse => ({
      ok: false,
      error: "too-large",
      message: includeDocuments
        ? `With its documents this backup is over ${MAX_BACKUP_BYTES / 1024 / 1024} MB, too big to import again. Export without documents, or remove some first.`
        : `This backup is over ${MAX_BACKUP_BYTES / 1024 / 1024} MB, too big to import again.`,
    });
    // The plain text is checked first, so no passphrase work is spent on a file that cannot be written.
    if (utf8ByteLength(serializeBackup(backup)) > MAX_BACKUP_BYTES) {
      return tooLarge();
    }
    const text = serializeBackup(passphrase === undefined ? backup : await sealBackup(backup, passphrase, vaultIterations ?? PBKDF2_ITERATIONS));
    if (utf8ByteLength(text) > MAX_BACKUP_BYTES) {
      return tooLarge();
    }
    return { ok: true, fileName: backupFileName(), text, ...(leftOut > 0 ? { leftOut } : {}) };
  }

  /**
   * Stored documents that may be the same file as one being imported: only
   * those whose name and size match are read, since bytes can be large.
   */
  async function documentsLike(incoming: readonly { fileName: string; size: number }[]): Promise<DocumentBytes[]> {
    const out: DocumentBytes[] = [];
    for (const document of await loadDocuments()) {
      if (!incoming.some((other) => other.fileName === document.fileName && other.size === document.size)) {
        continue;
      }
      const data = await vault.read(documentDataKey(document.id));
      if (typeof data === "string") {
        out.push({ fileName: document.fileName, size: document.size, data });
      }
    }
    return out;
  }

  /** What a file would add or change, for the panel to review. Nothing is written and nothing is kept. */
  async function readImportFile(content: string, fileName: string, passphrase: string | undefined): Promise<ReadImportResponse> {
    let imported: ImportedData;
    try {
      imported = await readImport(content, fileName, passphrase, backupIterations);
    } catch (error) {
      if (error instanceof ImportError) {
        return { ok: false, error: error.code, message: error.message };
      }
      throw error;
    }
    const profile = await loadProfile();
    const stored = await documentsLike(imported.documents);
    return {
      ok: true,
      source: imported.source,
      items: proposeImport(profile, imported, stored),
      refused: imported.refused,
      tooLong: imported.tooLong,
      empty: imported.empty,
    };
  }

  /**
   * Merges the ticked items into the stored profile, read fresh under the
   * profile lock, and stores the ticked documents under the document lock
   * (taken after it, as everywhere). The profile is written first, in one
   * write; the documents follow through the intent protocol, so a failure
   * among them leaves no bytes without an entry and the profile as merged.
   * Once the profile is written, nothing after it may turn the answer into a
   * failure: the panel would show the old profile, and a retry would find
   * every profile item already there.
   */
  function applyImportItems(chosen: ImportItem[]): Promise<ApplyImportResponse> {
    const documents = chosen.filter((item) => typeof item === "object" && item !== null && item.kind === "document").map((item) => (item as Extract<ImportItem, { kind: "document" }>).document);
    return withProfileLock(async () => {
      const { profile, outcome } = applyImport(await loadProfile(), chosen);
      if (outcome.added + outcome.changed > 0) {
        try {
          await vault.write(PROFILE_KEY, profile);
        } catch (error) {
          rethrowLocked(error);
          return { ok: false, error: "storage", message: `Couldn’t save the import: ${errorText(error)}` };
        }
      }
      const merged = { ...outcome, documents: 0 };
      try {
        if (documents.length === 0) {
          return { ok: true, profile, documents: await loadDocuments(), outcome: merged };
        }
        const stored = await withDocumentLock(() => importDocuments(documents));
        const response: ApplyImportResponse = {
          ok: true,
          profile,
          documents: stored.documents,
          outcome: { ...outcome, documents: stored.added, skipped: outcome.skipped + stored.skipped },
        };
        if (stored.error) {
          response.error = stored.error;
        }
        return response;
      } catch (error) {
        if (outcome.added + outcome.changed === 0) {
          // Nothing was written: the request failed as a whole, a lock included.
          rethrowLocked(error);
          return { ok: false, error: "storage", message: `Couldn’t store the documents: ${errorText(error)}` };
        }
        if (error instanceof VaultLocked) {
          const response: ApplyImportResponse = { ok: true, profile, outcome: merged, lockedAfterProfile: true };
          if (documents.length > 0) {
            response.error = "The documents weren’t stored, because the extension locked. Unlock and import them again.";
          }
          return response;
        }
        return {
          ok: true,
          profile,
          outcome: merged,
          error: documents.length > 0 ? `Couldn’t store the documents: ${errorText(error)}` : `Couldn’t read the documents back: ${errorText(error)}`,
        };
      }
    });
  }

  /**
   * Stores imported documents under new ids: checked again (bytes, the cap,
   * the same file already stored), each id's intent recorded before its
   * bytes, the bytes before the index, and the index in one write.
   */
  async function importDocuments(incoming: unknown[]): Promise<{ documents: StoredDocument[]; added: number; skipped: number; error?: string }> {
    await sweepOrphans();
    const before = await loadDocuments();
    const { documents: valid, refused } = normalizeBackupDocuments(incoming);
    let skipped = refused.length;
    const known = await documentsLike(valid);
    const fresh: BackupDocument[] = [];
    for (const document of valid) {
      if (known.some((other) => sameDocument(other, document)) || fresh.some((other) => sameDocument(other, document))) {
        skipped += 1;
        continue;
      }
      fresh.push({ ...document, id: crypto.randomUUID() });
    }
    if (fresh.length === 0) {
      return { documents: before, added: 0, skipped };
    }
    const failed = (error: unknown) => ({ documents: before, added: 0, skipped, error: `Couldn’t store the documents: ${errorText(error)}` });
    try {
      // Intents first: if storage will not even take those, no bytes are written.
      for (const document of fresh) {
        await noteIntent(document.id);
      }
    } catch (error) {
      for (const document of fresh) {
        await clearIntent(document.id);
      }
      return failed(error);
    }
    let documents: StoredDocument[];
    try {
      for (const document of fresh) {
        await vault.write(documentDataKey(document.id), document.data);
      }
      documents = [...before, ...fresh.map(({ data: _bytes, ...meta }) => meta)];
      await vault.write(DOCUMENTS_KEY, documents);
    } catch (error) {
      // Bytes without an index entry are unreachable: take them back out now,
      // or, that failing, leave the recorded intents for the next sweep.
      for (const document of fresh) {
        await vault
          .remove(documentDataKey(document.id))
          .then(() => clearIntent(document.id))
          .catch(() => undefined);
      }
      rethrowLocked(error);
      return failed(error);
    }
    // Outside the try: the documents are stored, and nothing after this may undo that.
    for (const document of fresh) {
      await clearIntent(document.id);
    }
    return { documents, added: fresh.length, skipped };
  }

  async function probeEngine(settings: Settings): Promise<ProbeEngineResponse> {
    try {
      return { status: await createEngine(settings).probe() };
    } catch (error) {
      return { status: { state: "error", detail: String(error) } };
    }
  }

  /**
   * The frame of each tab whose page shows an outline, set before the frame
   * is asked, so a clear that arrives meanwhile knows where to go.
   */
  const highlighted = new Map<number, number>();
  /** The latest highlight or clear asked for each tab: a slower, earlier one must not leave its outline behind. */
  const highlightTurn = new Map<number, number>();
  let highlightCount = 0;

  /**
   * Outlines a review row's control in its frame. An outline in another
   * frame of the tab is cleared first, so the page shows one at a time; a
   * request overtaken by a later highlight or clear takes back what it drew.
   */
  async function highlightField(tabId: number, ref: string, scroll: boolean): Promise<HighlightResponse> {
    if (typeof ref !== "string" || !Number.isInteger(tabId)) {
      return { found: false };
    }
    const turn = ++highlightCount;
    highlightTurn.set(tabId, turn);
    const { frameId, ref: local } = splitRef(ref);
    const previous = highlighted.get(tabId);
    if (previous !== undefined && previous !== frameId) {
      await clearFrameHighlight(tabId, previous);
      if (highlightTurn.get(tabId) !== turn) {
        // Overtaken while the other frame cleared: nothing was drawn, and recording this frame would undo a clear.
        return { found: false };
      }
    }
    highlighted.set(tabId, frameId);
    const answer = await askFrame<HighlightResponse>(tabId, frameId, { type: "highlight", ref: local, scroll });
    const found = answer?.found === true;
    if (highlightTurn.get(tabId) !== turn) {
      // Overtaken. A later highlight in this frame replaces this outline itself; otherwise nothing will.
      if (found && highlighted.get(tabId) !== frameId) await clearFrameHighlight(tabId, frameId);
      return { found: false };
    }
    if (!found) {
      highlighted.delete(tabId);
    }
    return { found };
  }

  /**
   * Clears the tab's outline, and outruns any highlight still on its way.
   * With no frame recorded (a worker restart forgot it) every frame is
   * asked, since the panel clears only after it drew one.
   */
  async function clearPageHighlight(tabId: number): Promise<void> {
    if (!Number.isInteger(tabId)) {
      return;
    }
    highlightTurn.set(tabId, ++highlightCount);
    const frameId = highlighted.get(tabId);
    highlighted.delete(tabId);
    if (frameId !== undefined) {
      await clearFrameHighlight(tabId, frameId);
      return;
    }
    let frames: number[] = [0];
    try {
      frames = await platform.listFrames(tabId);
    } catch {
      // The tab is gone, or its frames cannot be listed: the top frame is the one left to try.
    }
    await Promise.all(frames.map((frame) => clearFrameHighlight(tabId, frame)));
  }

  /** A frame without the script has nothing drawn, so nothing is injected to clear it. */
  async function clearFrameHighlight(tabId: number, frameId: number): Promise<void> {
    try {
      await platform.sendTabMessage(tabId, { type: "clear-highlight" }, frameId);
    } catch {
      // The frame is gone or never loaded the script.
    }
  }

  /** Sends to one frame's content script, injecting it first when the frame predates the extension load. */
  async function askFrame<T>(tabId: number, frameId: number, request: ContentRequest): Promise<T | undefined> {
    try {
      return (await platform.sendTabMessage(tabId, request, frameId)) as T;
    } catch {
      // No listener: inject and retry once. Browser-internal pages and cross-origin frames reject the injection too.
    }
    try {
      await platform.injectContentScript(tabId, frameId);
      return (await platform.sendTabMessage(tabId, request, frameId)) as T;
    } catch {
      return undefined;
    }
  }

  /**
   * A page is the set of its frames: an application form is routinely
   * embedded from another site. Every frame that answers is heard, top
   * frame first; a frame without a content script (a tab open since before
   * the extension loaded, a frame the browser will not let it into) is
   * skipped, and the caller decides what an empty answer means.
   */
  async function askFrames<T>(tabId: number, request: ContentRequest): Promise<FrameAnswer<T>[]> {
    const frames = await platform.listFrames(tabId);
    const answers = await Promise.all(frames.map((frameId) => askFrame<T>(tabId, frameId, request).then((answer) => ({ frameId, answer }))));
    const heard: FrameAnswer<T>[] = [];
    for (const { frameId, answer } of answers) {
      if (answer !== undefined) {
        heard.push({ frameId, answer });
      }
    }
    return heard;
  }

  async function scanPage(): Promise<ScanResponse> {
    const tab = await platform.getActiveTab();
    if (!tab) {
      return { ok: false, error: "no-tab", message: "No active tab." };
    }
    const [profile, documents] = await Promise.all([loadProfile(), loadDocuments()]);
    if (isProfileEmpty(profile) && documents.length === 0) {
      return { ok: false, error: "profile-empty", message: "Your profile is empty. Add some details, import a file, or add a document first." };
    }
    const answers = await askFrames<CollectFieldsResponse>(tab.id, { type: "collect-fields" });
    if (answers.length === 0) {
      return { ok: false, error: "page-unsupported", message: "This page cannot be filled (browser pages and some restricted sites)." };
    }
    // A content script loaded before this version answers without uploads, or without a host.
    const frames = answers.map(({ frameId, answer }) => ({
      host: siteKey(answer.host),
      fields: qualifyAll(frameId, listOf(answer.fields)),
      uploads: qualifyAll(frameId, listOf(answer.uploads)),
    }));
    const fields: CollectedField[] = frames.flatMap((frame) => frame.fields);
    const uploads: UploadField[] = frames.flatMap((frame) => frame.uploads);
    if (fields.length === 0 && uploads.length === 0) {
      return { ok: false, error: "no-fields", message: "No form fields found on this page." };
    }

    // Each frame is its own site: an application system embedded in a
    // careers page keeps its fields under its own host. Only the fields the
    // scan would offer are signed, so a hidden copy coming and going does
    // not renumber the rest.
    // Frames of one host share its entries, so they are signed together:
    // identical fields in two such frames get different ordinals.
    const sites = await loadSiteMappings();
    const signed = new Map<string, SignedRef>();
    const remembered = new Map<string, RememberedMapping>();
    const fieldsByRef = new Map(fields.map((field) => [field.ref, field]));
    const uploadsByRef = new Map(uploads.map((upload) => [upload.ref, upload]));
    for (const host of new Set(frames.map((frame) => frame.host))) {
      const mine = frames.filter((frame) => frame.host === host);
      const items = signItems(
        mine.flatMap((frame) => eligibleFields(frame.fields).eligible),
        mine.flatMap((frame) => eligibleUploads(frame.uploads).eligible),
      );
      for (const item of items) {
        const ref: SignedRef = { target: item.target, signature: item.signature, ordinal: item.ordinal };
        if (host) ref.host = host;
        signed.set(item.ref, ref);
      }
      // A remembered key the profile cannot fill now (its value is gone, or
      // the dropdown has no option for it), or a kind with no stored
      // document the upload accepts, gives way to the rules and the model, and the field is
      // offered for assignment again; the entry stays for when it fits.
      // Values are checked here, so the mapping layer never sees one.
      for (const [ref, mapping] of recallMappings(sites, host, items)) {
        const field = fieldsByRef.get(ref);
        const upload = uploadsByRef.get(ref);
        const usable = field ? profileFillsField(field, mapping, profile) : upload !== undefined && documentFitsUpload(upload, mapping.key, documents);
        if (usable) remembered.set(ref, mapping);
      }
    }

    const settings = await loadSettings();
    let mapper: EngineClient | undefined;
    let modelError: { code: EngineErrorCode; message: string } | undefined;
    if (modelSelected(settings)) {
      try {
        mapper = createEngine(settings);
      } catch (error) {
        modelError = describeError(error);
      }
    }

    /** The model failed: the heuristics alone still make a plan. Each pipeline falls back on its own. */
    const withModel = async <T>(run: (mapper?: EngineClient) => Promise<T>): Promise<T> => {
      if (!mapper) {
        return run();
      }
      try {
        return await run(mapper);
      } catch (error) {
        modelError = describeError(error);
        return run();
      }
    };
    const answerSpecs = describeAnswers(profile.answers);
    const [resolved, resolvedUploads] = await Promise.all([
      withModel((engine) => resolveMappings(fields, engine, { answers: answerSpecs, remembered })),
      withModel((engine) => resolveUploads(uploads, engine, { remembered })),
    ]);

    const mapped = new Map<string, RememberedMapping & { recalled?: true }>();
    const recalled = (ref: string, key: string, source: string) => remembered.get(ref)?.key === key && remembered.get(ref)?.source === source;
    for (const mapping of resolved.mappings) {
      if (mapping.source === "heuristic") continue;
      mapped.set(mapping.ref, { key: mapping.key, entry: mapping.entry, source: mapping.source, ...(recalled(mapping.ref, mapping.key, mapping.source) ? { recalled: true as const } : {}) });
    }
    for (const mapping of resolvedUploads.mappings) {
      if (mapping.source === "heuristic") continue;
      mapped.set(mapping.ref, { key: mapping.kind, entry: 0, source: mapping.source, ...(recalled(mapping.ref, mapping.kind, mapping.source) ? { recalled: true as const } : {}) });
    }
    const plan = planFill(fields, resolved.mappings, profile, {
      overwrite: settings.overwrite,
      attach: { uploads, mappings: resolvedUploads.mappings, documents },
    });
    const offered = new Set([...plan.assignments, ...plan.attachments].map((row) => row.ref));
    keepScan(tab.id, { signed, mapped, offered, filledOnce: false });
    const response: ScanResponse = {
      ok: true,
      tabId: tab.id,
      plan,
      fieldCount: fields.length - resolved.blocked.length,
      uploadCount: resolvedUploads.mappings.length + resolvedUploads.unmapped.length,
      unmapped: [
        ...resolved.unmapped.map((field) => unmappedOf(field, profile, answerSpecs)),
        ...resolvedUploads.unmapped.map((upload) => unmappedUploadOf(upload, documents)),
      ],
      order: [...fields, ...uploads].map((item) => item.ref),
      blockedCount: resolved.blocked.length + resolvedUploads.blocked.length,
      usedModel: resolved.usedModel || resolvedUploads.usedModel,
    };
    if (modelError) {
      response.modelError = modelError;
    }
    return response;
  }

  /**
   * What the page could teach the profile. The tab answers with its fields
   * and the values of the ones the scan would offer (visible, editable,
   * unblocked) that hold one, from a single pass, so the fields the values
   * are named by are the fields of that instant; the candidate rule then
   * says which are new and where each would go. `planned` is what the
   * reviewed plan filled, so those values are not offered back. No model,
   * no profile value leaves here: the candidates go to the panel for review
   * and are stored only by saveAnswers.
   */
  async function readAnswers(planned: PlannedValue[]): Promise<ReadAnswersResponse> {
    const tab = await platform.getActiveTab();
    if (!tab) {
      return { ok: false, error: "no-tab", message: "No active tab." };
    }
    const answers = (await askFrames<CollectAnswersResponse>(tab.id, { type: "collect-answers" })).filter(({ answer }) => Array.isArray(answer.fields));
    if (answers.length === 0) {
      return { ok: false, error: "page-unsupported", message: "This page cannot be read (browser pages and some restricted sites)." };
    }
    const fields = answers.flatMap(({ frameId, answer }) => qualifyAll(frameId, answer.fields));
    if (fields.length === 0) {
      return { ok: false, error: "no-fields", message: "No form fields found on this page." };
    }
    const values = answers.flatMap(({ frameId, answer }) => qualifyAll(frameId, listOf(answer.values)));
    const profile = await loadProfile();
    return { ok: true, tabId: tab.id, candidates: proposeAnswers({ fields, values, profile, planned }) };
  }

  /** Saves the ticked candidates into the stored profile, read fresh under the lock so no other save is lost. */
  function saveAnswers(chosen: AnswerCandidate[]): Promise<SaveAnswersResponse> {
    return withProfileLock(async () => {
      const { profile, outcome } = applyAnswers(await loadProfile(), chosen);
      await vault.write(PROFILE_KEY, profile);
      return { profile, outcome };
    });
  }

  /**
   * What the form is: the rules' outline always, plus the model's description
   * when a model is configured. Needs no profile, so it works before one is
   * entered. A model failure or timeout leaves the outline standing.
   */
  async function describePage(): Promise<DescribeResponse> {
    const tab = await platform.getActiveTab();
    if (!tab) {
      return { ok: false, error: "no-tab", message: "No active tab." };
    }
    const answers = (await askFrames<DescribeFormResponse>(tab.id, { type: "describe-form" })).filter(({ answer }) => typeof answer.context === "object" && answer.context !== null);
    if (answers.length === 0) {
      return { ok: false, error: "page-unsupported", message: "This page cannot be read (browser pages and some restricted sites)." };
    }
    const fields = answers.flatMap(({ frameId, answer }) => qualifyAll(frameId, listOf(answer.fields)));
    const contexts = answers.map(({ answer }) => answer.context);
    // A form of uploads alone is still a form. A content script from before
    // this version answers without blockedUploads and with every upload label
    // in uploads, judged by nothing; those are left out rather than trusted.
    // On a careers page the top frame holds the job description and the
    // embedded frame the form; the summary reads both as one page.
    const context = mergeFormContexts(contexts.map(legacySafeContext));
    // Whether the page has any control at all is judged on what was sent,
    // legacy labels included; only what is said about them is withheld.
    const hasUploads = contexts.some((sent) => (sent.uploads?.length ?? 0) > 0 || (sent.blockedUploads?.length ?? 0) > 0);
    if (fields.length === 0 && !hasUploads) {
      return { ok: false, error: "no-fields", message: "No form fields found on this page." };
    }
    const { eligible, blocked } = eligibleFields(fields);
    const outline = outlineForm(eligible, blocked, context);
    const response: DescribeResponse = { ok: true, tabId: tab.id, outline, usedModel: false };

    // The panel skips the request when the summary is switched off; the
    // background checks too, so page text never reaches the model on the
    // word of a stale panel alone.
    const settings = await loadSettings();
    if (!settings.summary || !modelSelected(settings)) {
      return response;
    }
    const input: SummaryInput = { context, fields: eligible, blocked: outline.blocked };
    const key = [settings.engine, settings.model, settings.endpoint, buildSummaryPrompt(input).user].join("\u0000");
    const cached = summaryCache.get(key);
    if (cached) {
      return { ...response, summary: cached, usedModel: true };
    }
    let pending = summaryInFlight.get(key);
    if (!pending) {
      pending = askModel(settings, input);
      summaryInFlight.set(key, pending);
      void pending.catch(() => undefined).finally(() => summaryInFlight.delete(key));
    }
    try {
      const summary = await pending;
      response.usedModel = true;
      if (summary) {
        response.summary = summary;
        rememberSummary(key, summary);
      }
    } catch (error) {
      response.modelError = describeError(error);
    }
    return response;
  }

  /**
   * One engine call under the timeout. Engine creation and the timeout both
   * fail inside this promise, so every request sharing it reads the same
   * error, whether it started the call or joined it.
   */
  async function askModel(settings: Settings, input: SummaryInput): Promise<FormSummary | undefined> {
    const signal = AbortSignal.timeout(summaryTimeoutMs);
    try {
      return await createEngine(settings).summarizeForm(input, signal);
    } catch (error) {
      if (signal.aborted) {
        throw new EngineError("engine-error", "The model took too long to answer.");
      }
      throw error;
    }
  }

  function rememberSummary(key: string, summary: FormSummary): void {
    summaryCache.set(key, summary);
    if (summaryCache.size > SUMMARY_CACHE_MAX) {
      // Map iterates in insertion order, so the first key is the oldest.
      summaryCache.delete(summaryCache.keys().next().value!);
    }
  }

  /**
   * The user's own key for a field of the scan on screen. The choice is
   * checked against the field as any mapping is (a crafted request cannot
   * put a profile value where the rules would refuse it), remembered for
   * the field's site, and planned on its own, so the panel can add the row
   * without scanning again.
   */
  async function assignField(tabId: number, ref: string, key: string, entry: number): Promise<AssignFieldResponse> {
    const state = scans.get(tabId);
    const sign = state?.signed.get(ref);
    if (!state || !sign) {
      return { ok: false, error: "scan-expired", message: "Scan the page again to assign this field." };
    }
    const refuse: AssignFieldResponse = { ok: false, error: "not-assignable", message: "That can’t fill this field." };
    const index = Number.isInteger(entry) && entry >= 0 ? entry : 0;
    const [profile, documents, settings] = await Promise.all([loadProfile(), loadDocuments(), loadSettings()]);
    let plan: FillPlan;
    if (sign.target === "field") {
      // The page as it is now: the user may have typed into the field since
      // the scan, and the plan must not overwrite that unasked.
      const fresh = await freshItems(tabId, ref);
      const field = fresh.host === sign.host ? fresh.fields.find((candidate) => candidate.ref === ref) : undefined;
      if (!field || !eligibleFields([field]).eligible.length || fieldSignature(field) !== sign.signature) {
        return { ok: false, error: "scan-expired", message: "The field has changed since the scan. Scan the page again to assign it." };
      }
      if (
        !(isProfileKey(key) || isAnswerKey(key)) ||
        !rememberedFitsField(field, { key, entry: index }, describeAnswers(profile.answers)) ||
        !profileFillsField(field, { key, entry: index }, profile)
      ) {
        return refuse;
      }
      plan = planFill([field], [{ ref, key, entry: index, source: "user", confidence: 1 }], profile, { overwrite: settings.overwrite });
    } else {
      // Fresh for the same reason: a file attached by hand since the scan is not replaced unasked.
      const fresh = await freshItems(tabId, ref);
      const upload = fresh.host === sign.host ? fresh.uploads.find((candidate) => candidate.ref === ref) : undefined;
      if (!upload || !eligibleUploads([upload]).eligible.length || uploadSignature(upload) !== sign.signature) {
        return { ok: false, error: "scan-expired", message: "The field has changed since the scan. Scan the page again to assign it." };
      }
      if (!isDocumentKind(key) || !documentFitsUpload(upload, key, documents)) {
        return refuse;
      }
      plan = planFill([], [], profile, {
        overwrite: settings.overwrite,
        attach: { uploads: [upload], mappings: [{ ref, kind: key, source: "user", confidence: 1 }], documents },
      });
    }
    // Remembered only when the plan can use it now: a choice the field
    // cannot take (it holds a value already) is not kept to fill it later
    // unasked.
    if (plan.assignments.length === 0 && plan.attachments.length === 0) {
      return { ok: true, plan, remembered: false };
    }
    const chosen = { key: key as RememberedMapping["key"], entry: sign.target === "field" ? index : 0 };
    state.mapped.set(ref, { ...chosen, source: "user" });
    state.offered.add(ref);
    const remembered = sign.host
      ? await remember([{ host: sign.host, entry: { target: sign.target, signature: sign.signature, ordinal: sign.ordinal, ...chosen, source: "user" } }])
      : false;
    return { ok: true, plan, remembered };
  }

  /**
   * The fields and uploads of a ref's frame as it describes them now. The
   * caller checks the item's signature against the scan's, since a ref is a
   * selector path that a page changing in place can hand to another control.
   */
  async function freshItems(tabId: number, ref: string): Promise<{ host: string | undefined; fields: CollectedField[]; uploads: UploadField[] }> {
    const { frameId } = splitRef(ref);
    const answer = await askFrame<CollectFieldsResponse>(tabId, frameId, { type: "collect-fields" });
    return { host: siteKey(answer?.host), fields: qualifyAll(frameId, listOf(answer?.fields)), uploads: qualifyAll(frameId, listOf(answer?.uploads)) };
  }

  /**
   * What the fill teaches the site's memory. The model's mappings the user
   * kept and the fill wrote are remembered, so the next visit does not ask
   * again; a remembered model mapping the user unticked is forgotten, so
   * the next visit asks again rather than offering the same wrong key. The
   * user's own choices are never forgotten here.
   */
  async function learnFromFill(tabId: number, requests: readonly FillRequest[], filled: string[]): Promise<void> {
    const state = scans.get(tabId);
    if (!state) {
      return;
    }
    const requested = new Set(requests.map((request) => request.ref));
    // Only the first fill of a scan shows what the user refused: a later
    // fill leaves out rows written before, and a row the plan skipped was
    // never there to untick.
    const firstFill = !state.filledOnce;
    state.filledOnce = true;
    const written = new Set(filled);
    const kindOf = new Map((await loadDocuments()).map((document) => [document.id, document.kind]));
    const entries: { host: string; entry: RememberedEntry }[] = [];
    const unticked: { host: string; item: SignedRef }[] = [];
    // A document of another kind attached where a kind was mapped is the
    // user's correction: remembered as their choice, in place of the mapping.
    for (const request of requests) {
      const mapping = state.mapped.get(request.ref);
      const sign = state.signed.get(request.ref);
      const kind = "documentId" in request ? kindOf.get(request.documentId) : undefined;
      if (!mapping || !sign?.host || !kind || kind === mapping.key || !written.has(request.ref)) {
        continue;
      }
      const chosen = { key: kind, entry: 0, source: "user" as const };
      state.mapped.set(request.ref, chosen);
      entries.push({ host: sign.host, entry: { target: sign.target, signature: sign.signature, ordinal: sign.ordinal, ...chosen } });
    }
    for (const [ref, mapping] of state.mapped) {
      const sign = state.signed.get(ref);
      if (mapping.source !== "model" || !sign?.host) {
        continue;
      }
      if (written.has(ref) && !mapping.recalled) {
        entries.push({ host: sign.host, entry: { target: sign.target, signature: sign.signature, ordinal: sign.ordinal, key: mapping.key, entry: mapping.entry, source: "model" } });
      } else if (firstFill && mapping.recalled && state.offered.has(ref) && !requested.has(ref)) {
        unticked.push({ host: sign.host, item: sign });
        // Forgotten now: a later fill of this scan that writes the row learns it again.
        state.mapped.set(ref, { key: mapping.key, entry: mapping.entry, source: mapping.source });
      }
    }
    await remember(entries);
    await forgetModel(unticked);
  }

  /**
   * Values go to the tab as they are; documents are looked up by id and go
   * as files. A document removed since the scan fails its request here,
   * before the tab is asked. Each frame is written on its own, with the
   * refs as its document knows them, one frame after another so the
   * outcome keeps the plan's order.
   */
  async function fillPage(tabId: number, requests: FillRequest[]): Promise<FillResponse> {
    const byFrame = new Map<number, WriteRequest[]>();
    const failed: FillResponse["outcome"]["failed"] = [];
    for (const request of requests) {
      const { frameId, ref } = splitRef(request.ref);
      let write: WriteRequest;
      if ("documentId" in request) {
        const file = await loadDocumentFile(request.documentId);
        if (!file) {
          failed.push({ ref: request.ref, reason: "unresolvable" });
          continue;
        }
        write = { ref, file };
      } else {
        write = { ref, value: request.value };
      }
      const writes = byFrame.get(frameId) ?? [];
      writes.push(write);
      byFrame.set(frameId, writes);
    }
    const filled: string[] = [];
    for (const [frameId, writes] of byFrame) {
      const applied = await askFrame<ApplyFillResponse>(tabId, frameId, { type: "apply-fill", requests: writes });
      if (!applied) {
        failed.push(...writes.map((w) => ({ ref: qualifyRef(frameId, w.ref), reason: "unresolvable" as const })));
        continue;
      }
      filled.push(...applied.outcome.filled.map((ref) => qualifyRef(frameId, ref)));
      failed.push(...applied.outcome.failed.map((failure) => ({ ...failure, ref: qualifyRef(frameId, failure.ref) })));
    }
    // What the page now holds is the answer: learning is for the next visit,
    // and a lock or a storage failure on the way costs only that. A lock is
    // expected (the auto-lock can land mid-fill); anything else is a bug to see.
    await learnFromFill(tabId, requests, filled).catch((error: unknown) => {
      if (!(error instanceof VaultLocked)) {
        console.error("Offline Autofill: couldn’t remember the fields this fill used.", error);
      }
    });
    if (filled.length > 0 && platform.storeReviewUrl) {
      // Never blocks or fails a fill: serialized behind reviewWrites on its own.
      void updateReviewPrompt(recordReviewSuccess).catch(() => {});
    }
    return { outcome: { filled, failed } };
  }

  /**
   * Serializes updates to the local review-prompt record (a non-personal UI
   * preference stored in the clear), so a fill completion never races a
   * dismissal. Unlisted builds (Firefox) never touch storage.
   */
  function updateReviewPrompt(step: (state: ReviewPromptState) => ReviewTransition): Promise<GetReviewPromptResponse> {
    if (!platform.storeReviewUrl) {
      return Promise.resolve({ state: { firstSeenAt: 0, successes: 0, dismissed: true } });
    }
    const write = reviewWrites.then(async (): Promise<GetReviewPromptResponse> => {
      const normalized = normalizeReviewPrompt(await platform.getSetting<unknown>(REVIEW_PROMPT_KEY, undefined), clock());
      const next = step(normalized.state);
      if (normalized.changed || next.changed) {
        await platform.setSetting(REVIEW_PROMPT_KEY, next.state);
      }
      return { state: next.state };
    });
    reviewWrites = write.catch(() => {});
    return write;
  }
}

/** What one frame's content script answered. */
interface FrameAnswer<T> {
  frameId: number;
  answer: T;
}

/** A string as sent, or empty: a passphrase that is not a string matches nothing. */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** An array as sent, or nothing: a malformed or older answer is not trusted for what it lacks. */
function listOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

/** The items as the rest of the extension refers to them: by a ref that names the frame. */
function qualifyAll<T extends { ref: string }>(frameId: number, items: T[]): T[] {
  return items.map((item) => ({ ...item, ref: qualifyRef(frameId, item.ref) }));
}

/**
 * A context as the current collector makes it, from one an older content
 * script may have sent (until its page reloads). The old collector judged
 * no upload, and a label alone cannot be judged here (the identifier and
 * section that would refuse it are gone), so its uploads are dropped: the
 * summary says nothing about attachments rather than something unsafe.
 */
function legacySafeContext(context: FormContext): FormContext {
  if (Array.isArray(context.blockedUploads)) {
    return context;
  }
  return { ...context, uploads: [], blockedUploads: [] };
}

function unmappedUploadOf(upload: UploadField, documents: readonly StoredDocument[]): UnmappedField {
  return { ref: upload.ref, label: upload.label ?? upload.name ?? upload.id ?? "File upload", choices: assignableKinds(upload, documents), upload: true };
}

function unmappedOf(field: CollectedField, profile: Profile, answers: readonly AnswerSpec[]): UnmappedField {
  return {
    ref: field.ref,
    label: field.label ?? field.ariaLabel ?? field.placeholder ?? field.nearbyText ?? field.name ?? field.id ?? field.ref,
    choices: assignableKeys(field, profile, answers),
  };
}

function describeError(error: unknown): { code: EngineErrorCode; message: string } {
  if (error instanceof EngineError) {
    return { code: error.code, message: error.message };
  }
  return { code: "engine-error", message: error instanceof Error ? error.message : String(error) };
}
