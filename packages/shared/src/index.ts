// Protocol types shared between the extension surfaces (background, content, panel).
// Type-only imports from core are allowed; runtime imports are not.

import type {
  AnswerCandidate,
  AssignChoice,
  CollectedField,
  DocumentKind,
  FillOutcome,
  FillPlan,
  FormContext,
  FormOutline,
  FormSummary,
  ImportErrorCode,
  ImportItem,
  ImportOutcome,
  ImportSource,
  Profile,
  ProfilePart,
  ReadValue,
  RefusedDocument,
  SaveOutcome,
  SiteSummary,
  StoredDocument,
  UploadField,
  WriteRequest,
} from "@offline-autofill/core";

export type {
  AnswerCandidate,
  AssignChoice,
  CandidateTarget,
  CollectedField,
  DocumentKind,
  FillOutcome,
  FillPlan,
  FormContext,
  FormOutline,
  FormSummary,
  ImportErrorCode,
  ImportItem,
  ImportOutcome,
  ImportSource,
  Profile,
  ProfilePart,
  ReadValue,
  RefusedDocument,
  SavedAnswer,
  SaveOutcome,
  SiteSummary,
  StoredDocument,
  UploadField,
  WriteRequest,
} from "@offline-autofill/core";

/**
 * Which on-device model the extension talks to: the browser's own built-in
 * model (Chrome's Gemini Nano, through the Prompt API) or a local server.
 */
export type EngineKind = "builtin" | "ollama" | "lmstudio" | "llamacpp" | "omlx" | "custom";

export interface Settings {
  engine: EngineKind;
  /** Base URL of the local server, e.g. "http://localhost:11434". Localhost only. Unused by the built-in model. */
  endpoint: string;
  /** Model identifier as the server knows it, e.g. "llama3.2" or "qwen2.5:7b". Unused by the built-in model. */
  model: string;
  /**
   * Bearer token for an OpenAI-compatible server that requires one (oMLX
   * always does; llama.cpp and LM Studio can). Empty for none. A credential:
   * stored only in the extension's local storage, sent only to the endpoint,
   * never to the model.
   */
  apiKey: string;
  /** Ask the local model about fields the heuristics could not map. Off means heuristics only. */
  useModel: boolean;
  /** Fill fields that already contain a value. */
  overwrite: boolean;
  /** Describe the form (what it is for, how to complete it) with every scan. */
  summary: boolean;
  /**
   * Minutes without a protected read or write after which an encrypted
   * store locks itself: one of 5, 15, or 60, or 0 for never. Anything else
   * normalizes to 15, never to 0.
   */
  autoLockMinutes: number;
}

/** Result of probing the configured engine: a local server's endpoint, or the browser's built-in model. */
export type EngineStatus =
  | { state: "ok"; models: string[] }
  | { state: "unreachable"; detail?: string }
  /** Reachable but the server rejects browser-extension origins (Ollama without OLLAMA_ORIGINS). */
  | { state: "forbidden" }
  /** Reachable but the server wants an API key (HTTP 401): none was sent, or it was rejected. */
  | { state: "unauthorized"; detail?: string }
  /** The browser can run its built-in model but has not downloaded it yet; a user gesture in the panel starts that. */
  | { state: "downloadable" }
  /** The browser is downloading its built-in model; `progress` (0 to 1) is known only to the panel that started it. */
  | { state: "downloading"; progress?: number }
  /** The browser has no built-in model, or this device falls below its requirements. */
  | { state: "unsupported" }
  | { state: "error"; detail: string };

export type EngineErrorCode =
  | "engine-unreachable"
  | "origin-forbidden"
  /** The server requires an API key and none was configured, or it rejected the one sent. */
  | "unauthorized"
  | "model-missing"
  /** The browser's built-in model is not downloaded, still downloading, or not supported on this device. */
  | "model-unavailable"
  | "engine-error";

// ---- Panel -> background one-shot messages ------------------------------------------

/** A document as the panel hands it over: metadata plus the bytes, base64 (messages are JSON). */
export interface NewDocument {
  kind: DocumentKind;
  description: string;
  fileName: string;
  mimeType: string;
  data: string;
}

/**
 * One approved write: a value for a field, or a stored document for an
 * upload. The panel names documents by id only; the background attaches
 * the bytes on the way to the tab.
 */
export type FillRequest = { ref: string; value: string } | { ref: string; documentId: string };

export type BackgroundRequest =
  | { type: "get-settings" }
  | { type: "save-settings"; settings: Settings }
  | { type: "probe-engine"; settings: Settings }
  | { type: "get-profile" }
  /**
   * `base` is the profile the editor started from (as last loaded or
   * saved): only what changed from it is laid onto the stored profile, so a
   * change made elsewhere meanwhile is kept. Without it the profile is
   * written whole.
   */
  | { type: "save-profile"; profile: Profile; base?: Profile }
  | { type: "list-documents" }
  | { type: "add-document"; document: NewDocument }
  | { type: "update-document"; id: string; kind: DocumentKind; description: string }
  | { type: "remove-document"; id: string }
  | { type: "scan-page" }
  | { type: "describe-page" }
  | { type: "fill-page"; tabId: number; requests: FillRequest[] }
  /** `planned` is the reviewed plan's values by ref, so a field holding the extension's own fill is not offered back. */
  | { type: "read-answers"; planned?: PlannedValue[] }
  | { type: "save-answers"; chosen: AnswerCandidate[] }
  /** The user's own key for a field nobody could map, from the scan on screen; remembered for the field's site. */
  | { type: "assign-field"; tabId: number; ref: string; key: string; entry: number }
  | { type: "list-site-mappings" }
  /** Outlines a review row's control on the page; `scroll` brings it into view. Only the ref goes to the page. */
  | { type: "highlight-field"; tabId: number; ref: string; scroll: boolean }
  | { type: "clear-highlight"; tabId: number }
  /** Forgets one site's remembered fields, or every site's when no host is given. */
  | { type: "clear-site-mappings"; host?: string }
  // Backup and import. The passphrases go no further than the background, and are never stored.
  /** The stored profile (and documents, when asked) as a backup file's text, sealed under `passphrase` when one is given. */
  | { type: "export-profile"; includeDocuments: boolean; passphrase?: string }
  /** What a file would add to or change in the profile, for review; nothing is written. */
  | { type: "read-import"; text: string; fileName: string; passphrase?: string }
  /** Merges the items the user ticked from a read-import's proposal. */
  | { type: "apply-import"; chosen: ImportItem[] }
  // Encryption at rest. Each answers a VaultResponse; the passphrases go no further than the background.
  | { type: "vault-status" }
  | { type: "vault-enable"; passphrase: string }
  | { type: "vault-unlock"; passphrase: string }
  | { type: "vault-lock" }
  | { type: "vault-change"; current: string; next: string }
  | { type: "vault-disable"; passphrase: string }
  /** Erases the profile, documents, and remembered sites with the vault: the way out of a forgotten passphrase. Settings stay. */
  | { type: "vault-reset" }
  /** The auto-lock, in minutes (0 never), changed on its own: save-settings keeps the stored value, so a stale panel cannot undo it. */
  | { type: "set-auto-lock"; minutes: number }
  /** Local state for the one-time store review footer (in the clear, no profile or page data, no telemetry). */
  | { type: "get-review-prompt" }
  | { type: "dismiss-review-prompt" };

/**
 * Whether the stored profile, documents, and remembered sites are
 * encrypted, and whether the key to them is at hand: `off` (stored plain),
 * `locked` (encrypted, no key), `unlocked` (encrypted, key in session memory).
 */
export type VaultState = "off" | "locked" | "unlocked";

/** A turn-on (`seal`) or turn-off (`open`) still rewriting the stored records. */
export type VaultMigration = "seal" | "open";

export interface VaultStatus {
  state: VaultState;
  /**
   * When the vault locks if nothing uses it first, in ms since the epoch:
   * null unless unlocked with an auto-lock set. Any protected request
   * moves it later; asking for the status does not.
   */
  locksAt: number | null;
  /** The auto-lock setting, as stored now. */
  autoLockMinutes: number;
  /** A turn-on or turn-off that stopped partway and continues at the next use; null when none. */
  unfinished: VaultMigration | null;
  /** How many times everything was erased: when it moves, an open panel drops unsaved edits of the erased data. */
  erasures: number;
}

/**
 * `wrong-state` is a request the vault's state does not allow (turning on
 * what is on); `unfinished` is a turn-on or turn-off that stopped partway
 * (the status says which, and it continues at the next use); `damaged` is a
 * vault record that cannot be read, which only erasing gets past.
 */
export type VaultErrorCode = "wrong-passphrase" | "weak-passphrase" | "wrong-state" | "unfinished" | "damaged" | "storage";

/** Every vault request's answer: the state after it, and why it failed when it did. */
export type VaultResponse = ({ ok: true } & VaultStatus) | ({ ok: false; error: VaultErrorCode; message: string } & VaultStatus);

/**
 * The one answer every request that reads or writes protected data gets
 * while the vault is locked (get-profile, save-profile, the document
 * requests, scan-page, fill-page, read-answers, save-answers, assign-field,
 * list-site-mappings, clear-site-mappings, export-profile, read-import,
 * apply-import), so the panel checks one shape.
 */
export interface LockedResponse {
  locked: true;
}

export type ExportErrorCode = "weak-passphrase" | "too-large" | "storage";

/**
 * A backup file to save: its name and its text. Never stored by the extension.
 * `leftOut` counts the documents whose bytes could not be read or would be refused on import, so the file goes without them.
 */
export type ExportProfileResponse =
  | { ok: true; fileName: string; text: string; leftOut?: number }
  | { ok: false; error: ExportErrorCode; message: string };

/**
 * What a file would do to the profile, item by item, for the user to tick.
 * The background keeps none of it: the panel sends the ticked items back.
 */
export type ReadImportResponse =
  /** `tooLong` labels the values left out for their length; `empty` says the file held nothing the profile keeps. */
  | { ok: true; source: ImportSource; items: ImportItem[]; refused: RefusedDocument[]; tooLong: string[]; empty: boolean }
  | { ok: false; error: ImportErrorCode; message: string };

/**
 * The profile and documents after an import, and what changed. Once the
 * profile is written the answer is `ok`, whatever happens to the documents
 * after it: `error` says why chosen documents were not stored, `documents`
 * is absent when the stored list could not be read back, and
 * `lockedAfterProfile` says the extension locked between the two, so the
 * panel meets the lock (and its unlock reads the merged profile back).
 */
export type ApplyImportResponse =
  | {
      ok: true;
      profile: Profile;
      documents?: StoredDocument[];
      outcome: ImportOutcome & { documents: number };
      error?: string;
      lockedAfterProfile?: true;
    }
  | { ok: false; error: "storage"; message: string };

/** A value the fill plan assigned to a field, as the panel remembers it. */
export interface PlannedValue {
  ref: string;
  value: string;
}

export interface GetSettingsResponse {
  settings: Settings;
}

/**
 * Local state for the one-time store review footer: when this install was
 * first seen, how many successful fills have run (capped at the prompt
 * threshold), and whether the user dismissed or followed it.
 */
export interface ReviewPromptState {
  firstSeenAt: number;
  successes: number;
  dismissed: boolean;
}

export interface GetReviewPromptResponse {
  state: ReviewPromptState;
}

export interface ProbeEngineResponse {
  status: EngineStatus;
}

export interface GetProfileResponse {
  profile: Profile;
}

/**
 * A save answers the profile as stored after it, or, when a part the user
 * changed was also changed elsewhere since `base`, a conflict: nothing is
 * written, and `profile` is the stored profile, for the panel to rebase on.
 */
export type SaveProfileResponse = GetProfileResponse | { conflict: true; profile: Profile; parts: ProfilePart[] };

/** The stored documents, metadata only, after any change; `error` says why a change did not take. */
export interface ListDocumentsResponse {
  documents: StoredDocument[];
  error?: string;
}

export type AddDocumentErrorCode = "too-large" | "empty" | "storage";

export type AddDocumentResponse =
  | { ok: true; documents: StoredDocument[] }
  | { ok: false; error: AddDocumentErrorCode; message: string };

export type ScanErrorCode = "no-tab" | "page-unsupported" | "no-fields" | "profile-empty";

/** A field nobody could map, as the panel lists it, with what the user may assign it. */
export interface UnmappedField {
  ref: string;
  label: string;
  /** The keys (or, for an upload, the document kinds) the user may pick; empty when nothing fits. */
  choices: AssignChoice[];
  /** A file upload, which takes a stored document rather than a profile item. */
  upload?: true;
}

export type AssignErrorCode = "scan-expired" | "not-assignable";

/**
 * The plan for the one field the user assigned: an assignment or an
 * attachment when it can be filled, a skip with the reason when it cannot.
 */
export type AssignFieldResponse =
  /** `remembered` says whether the choice was stored for the site (a page without a hostname, or a failed write, keeps it for this fill only). */
  | { ok: true; plan: FillPlan; remembered: boolean }
  | { ok: false; error: AssignErrorCode; message: string };

/** Whether the page found the control the ref names. */
export interface HighlightResponse {
  found: boolean;
}

/** The sites whose fields are remembered, most recently changed first. */
export interface SiteMappingsResponse {
  sites: SiteSummary[];
}

export type ScanResponse =
  | {
      ok: true;
      tabId: number;
      plan: FillPlan;
      /** Visible, editable, unblocked fields the scan considered. */
      fieldCount: number;
      /** Editable, unblocked file inputs the scan considered. */
      uploadCount: number;
      /** Fields and uploads nobody could map. */
      unmapped: UnmappedField[];
      /** The refs of the fields, then the uploads, in the page's order (top frame first), so an assigned row takes its place. */
      order: string[];
      /** Fields and uploads refused on sight (passwords, cards, ids). */
      blockedCount: number;
      usedModel: boolean;
      /** Set when the model was wanted but failed; the plan is then heuristics only. */
      modelError?: { code: EngineErrorCode; message: string };
    }
  | { ok: false; error: ScanErrorCode; message: string };

export interface FillResponse {
  outcome: FillOutcome;
}

export type DescribeErrorCode = "no-tab" | "page-unsupported" | "no-fields";

/** What the form is: the rules' outline always, the model's description when one was consulted and answered. */
export type DescribeResponse =
  | {
      ok: true;
      tabId: number;
      outline: FormOutline;
      summary?: FormSummary;
      usedModel: boolean;
      /** Set when the model was wanted but failed; the outline stands on its own. */
      modelError?: { code: EngineErrorCode; message: string };
    }
  | { ok: false; error: DescribeErrorCode; message: string };

export type ReadAnswersErrorCode = "no-tab" | "page-unsupported" | "no-fields";

/**
 * What the page could teach the profile: the fields the user filled by
 * hand, each with where it would be kept. Values are read from the page
 * only for this request and stored only by save-answers.
 */
export type ReadAnswersResponse =
  | { ok: true; tabId: number; candidates: AnswerCandidate[] }
  | { ok: false; error: ReadAnswersErrorCode; message: string };

/** The profile after the chosen answers were saved into it, and what actually changed. */
export interface SaveAnswersResponse {
  profile: Profile;
  outcome: SaveOutcome;
}

// ---- Background -> content -----------------------------------------------------------

export type ContentRequest =
  | { type: "collect-fields" }
  | { type: "apply-fill"; requests: WriteRequest[] }
  | { type: "describe-form" }
  | { type: "get-page-url" }
  | { type: "highlight"; ref: string; scroll: boolean }
  | { type: "clear-highlight" }
  /** The page's fields and the values of those the user filled in; asked only when the user clicks "Save answers". */
  | { type: "collect-answers" };

export interface CollectFieldsResponse {
  fields: CollectedField[];
  uploads: UploadField[];
  /**
   * The frame's hostname, the key its remembered fields are kept under; empty
   * for a page without one (file:, about:). Never a path or a full URL.
   */
  host?: string;
}

export interface ApplyFillResponse {
  outcome: FillOutcome;
}

/** Fields plus the page context the summary is built from, in one round trip. */
export interface DescribeFormResponse {
  fields: CollectedField[];
  context: FormContext;
}

export interface GetPageUrlResponse {
  url: string;
}

export interface CollectAnswersResponse {
  fields: CollectedField[];
  values: ReadValue[];
}
