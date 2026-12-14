// Panel entry point: fill view, profile editor, documents, and settings.
// The panel holds no policy: what to fill comes from the background's scan,
// how the plan, profile, and documents look comes from the pure view
// modules next to this file. This module reads, paints, and wires.

import { guessDocumentKind, isProfileEmpty, mergeProfileEdits, normalizeDocuments, normalizeProfile, type DocumentKind, type Profile, type StoredDocument } from "@offline-autofill/core";
import type {
  AddDocumentResponse,
  AnswerCandidate,
  ApplyImportResponse,
  AssignFieldResponse,
  DescribeResponse,
  EngineKind,
  EngineStatus,
  ExportProfileResponse,
  FillRequest,
  FillResponse,
  GetProfileResponse,
  GetReviewPromptResponse,
  GetSettingsResponse,
  ImportItem,
  ListDocumentsResponse,
  LockedResponse,
  ProbeEngineResponse,
  ReadAnswersResponse,
  ReadImportResponse,
  ReviewPromptState,
  SaveAnswersResponse,
  SaveProfileResponse,
  ScanResponse,
  Settings,
  SiteMappingsResponse,
  SiteSummary,
  UnmappedField,
  VaultMigration,
  VaultResponse,
  VaultState,
  VaultStatus,
} from "@offline-autofill/shared";
import { platform } from "@platform";
import { DOCUMENTS_KEY, PROFILE_KEY, REVIEW_PROMPT_KEY, VAULT_WATCHED_KEYS } from "../background/storage-keys";
import { ISSUES_URL } from "../lib/review-prompt";
import { ENGINE_LABELS, acceptsApiKey, endpointAfterSwitch, availableEngines, defaultSettings, isLocalEndpoint, isServerEngine, normalizeSettings } from "../lib/settings";
import {
  REVIEW_ACTION_LABEL,
  REVIEW_COPY,
  REVIEW_DISMISS_LABEL,
  REVIEW_ISSUE_LABEL,
  reviewBannerVisible,
  settingsFooterModel,
} from "./review-view";
import {
  CAPTURE_INTRO,
  DIFFERENT_PAGE,
  NOTHING_TO_SAVE,
  PROFILE_UNSAVED,
  READING_STATUS,
  answerRows,
  captureSummary,
  fillEmptyText,
  plannedValues,
  writtenAfterFill,
  readAnswersErrorText,
  saveAnswersButtonText,
  savedText,
} from "./answers-view";
import {
  DESCRIPTION_PLACEHOLDER,
  DOCUMENTS_EMPTY,
  DOCUMENTS_INTRO,
  KIND_OPTIONS,
  addedText,
  documentCards,
  fileError,
  removedText,
} from "./documents-view";
import {
  ASSIGN_PLACEHOLDER,
  assignedText,
  choiceGroups,
  fillButtonText,
  fillSummary,
  modelErrorText,
  nothingFitsText,
  parseChoiceValue,
  highlightNeeded,
  entrySwitch,
  isEdited,
  NOTHING_TO_FILL,
  planRows,
  type EntryOption,
  type EntryRow,
  rowTag,
  scanErrorText,
  scanSummary,
  skipText,
  withAssigned,
  type Highlighted,
  type PlanRow,
} from "./plan-view";
import { SITES_EMPTY, SITES_INTRO, forgottenText, siteRows } from "./sites-view";
import { INITIAL_STATE, actionDisabled, begin, canStart, finish, profileClean, profileEdited, type Operation, type PanelState } from "./panel-state";
import { addEntry, formSections, removeEntry, setValue } from "./profile-form";
import { describeStatusShort, effectiveStatus, shouldProbe, statusView, type BannerView, type DownloadState } from "./status-view";
import { CHANGED_ELSEWHERE, conflictText, followStoredProfile } from "./profile-sync";
import { describesPlan, summaryView, type SummaryState } from "./summary-view";
import {
  EXPORTING,
  EXPORT_INTRO,
  IMPORTING,
  IMPORT_ACCEPT,
  IMPORT_INTRO,
  IMPORT_PASSPHRASE_HINT,
  READING_FILE,
  exportDoneText,
  exportErrorField,
  exportFormView,
  exportProblem,
  importButtonText,
  importErrorPlace,
  importFileProblem,
  importGroups,
  importSummary,
  appliedStatus,
  nothingToImportText,
  protectByDefault,
  unsavedText,
  busyImportText,
} from "./transfer-view";
import {
  AUTO_LOCK_HINT,
  DISABLE_HINT,
  ENCRYPTION_INTRO,
  ENTER_PASSPHRASE,
  NO_RECOVERY,
  OFFER_TEXT,
  RESET_WARNING,
  RETRY_AFTER_UNLOCK,
  SAVE_AFTER_UNLOCK,
  SITES_LOCKED,
  UNLOCK_INTRO,
  answerApplies,
  reloadOwnsProfile,
  autoLockChoices,
  encryptionView,
  fieldAtFault,
  focusAfter,
  isLocked,
  lockCheckDelay,
  statusRetryDelay,
  vaultChangeMatters,
  vaultEffects,
  offerEncryption,
  passphraseProblem,
  resetConfirmed,
  vaultDoneText,
  vaultErrorText,
  vaultWorkingText,
  visibleView,
  type FocusTarget,
  type PassphraseField,
  type VaultAction,
  type ViewId,
} from "./vault-view";

const el = {
  statusDot: byId<HTMLSpanElement>("status-dot"),
  statusText: byId<HTMLSpanElement>("status-text"),
  tabs: Array.from(document.querySelectorAll<HTMLButtonElement>(".tab")),
  statusBanner: byId<HTMLDivElement>("status-banner"),
  profileFooter: byId<HTMLElement>("profile-footer"),
  scanButton: byId<HTMLButtonElement>("scan-button"),
  saveAnswersButton: byId<HTMLButtonElement>("save-answers-button"),
  runStatus: byId<HTMLParagraphElement>("run-status"),
  formSummary: byId<HTMLDetailsElement>("form-summary"),
  planOutput: byId<HTMLDivElement>("plan-output"),
  profileForm: byId<HTMLDivElement>("profile-form"),
  transfer: byId<HTMLDivElement>("transfer"),
  transferActions: byId<HTMLDivElement>("transfer-actions"),
  exportButton: byId<HTMLButtonElement>("export-button"),
  importButton: byId<HTMLButtonElement>("import-button"),
  importFileInput: byId<HTMLInputElement>("import-file-input"),
  exportForm: byId<HTMLFormElement>("export-form"),
  exportIntro: byId<HTMLParagraphElement>("export-intro"),
  exportDocuments: byId<HTMLInputElement>("export-documents"),
  exportProtect: byId<HTMLInputElement>("export-protect"),
  exportPassphraseFields: byId<HTMLDivElement>("export-passphrase-fields"),
  exportPassphrase: byId<HTMLInputElement>("export-passphrase"),
  exportAgain: byId<HTMLInputElement>("export-again"),
  exportError: byId<HTMLParagraphElement>("export-error"),
  exportWarning: byId<HTMLParagraphElement>("export-warning"),
  exportCancel: byId<HTMLButtonElement>("export-cancel"),
  importPassphraseForm: byId<HTMLFormElement>("import-passphrase-form"),
  importPassphraseHint: byId<HTMLParagraphElement>("import-passphrase-hint"),
  importPassphrase: byId<HTMLInputElement>("import-passphrase"),
  importError: byId<HTMLParagraphElement>("import-error"),
  importPassphraseCancel: byId<HTMLButtonElement>("import-passphrase-cancel"),
  transferStatus: byId<HTMLParagraphElement>("transfer-status"),
  importReview: byId<HTMLDivElement>("import-review"),
  saveProfileButton: byId<HTMLButtonElement>("save-profile-button"),
  loadSavedProfileButton: byId<HTMLButtonElement>("load-saved-profile-button"),
  profileStatus: byId<HTMLParagraphElement>("profile-status"),
  documentsIntro: byId<HTMLParagraphElement>("documents-intro"),
  documentList: byId<HTMLDivElement>("document-list"),
  addDocumentButton: byId<HTMLButtonElement>("add-document-button"),
  documentFileInput: byId<HTMLInputElement>("document-file-input"),
  documentsStatus: byId<HTMLParagraphElement>("documents-status"),
  useModelInput: byId<HTMLInputElement>("use-model-input"),
  engineSelect: byId<HTMLSelectElement>("engine-select"),
  engineHint: byId<HTMLSpanElement>("engine-hint"),
  serverSettings: byId<HTMLDivElement>("server-settings"),
  endpointInput: byId<HTMLInputElement>("endpoint-input"),
  modelInput: byId<HTMLInputElement>("model-input"),
  apiKeyField: byId<HTMLLabelElement>("api-key-field"),
  apiKeyInput: byId<HTMLInputElement>("api-key-input"),
  apiKeyHint: byId<HTMLSpanElement>("api-key-hint"),
  modelOptions: byId<HTMLDataListElement>("model-options"),
  overwriteInput: byId<HTMLInputElement>("overwrite-input"),
  summaryInput: byId<HTMLInputElement>("summary-input"),
  testConnectionButton: byId<HTMLButtonElement>("test-connection-button"),
  saveSettingsButton: byId<HTMLButtonElement>("save-settings-button"),
  settingsStatus: byId<HTMLParagraphElement>("settings-status"),
  sitesIntro: byId<HTMLParagraphElement>("sites-intro"),
  sitesList: byId<HTMLUListElement>("sites-list"),
  forgetAllSitesButton: byId<HTMLButtonElement>("forget-all-sites-button"),
  sitesStatus: byId<HTMLParagraphElement>("sites-status"),
  settingsFooter: byId<HTMLElement>("settings-footer"),
  reviewFooter: byId<HTMLElement>("review-footer"),
  reviewCopy: byId<HTMLParagraphElement>("review-copy"),
  reviewLink: byId<HTMLAnchorElement>("review-link"),
  reviewIssueLink: byId<HTMLAnchorElement>("review-issue-link"),
  reviewDismiss: byId<HTMLButtonElement>("review-dismiss"),
  encryptionOffer: byId<HTMLDivElement>("encryption-offer"),
  encryptionOfferText: byId<HTMLParagraphElement>("encryption-offer-text"),
  offerOpenButton: byId<HTMLButtonElement>("offer-open-button"),
  offerDismissButton: byId<HTMLButtonElement>("offer-dismiss-button"),
  unlockView: byId<HTMLElement>("unlock-view"),
  unlockIntro: byId<HTMLParagraphElement>("unlock-intro"),
  unlockForm: byId<HTMLFormElement>("unlock-form"),
  unlockPassphrase: byId<HTMLInputElement>("unlock-passphrase"),
  unlockStatus: byId<HTMLParagraphElement>("unlock-status"),
  unlockError: byId<HTMLParagraphElement>("unlock-error"),
  resetDetails: byId<HTMLDetailsElement>("reset-details"),
  resetWarning: byId<HTMLParagraphElement>("reset-warning"),
  resetConfirm: byId<HTMLInputElement>("reset-confirm"),
  resetButton: byId<HTMLButtonElement>("reset-button"),
  encryptionIntro: byId<HTMLParagraphElement>("encryption-intro"),
  encryptionCard: byId<HTMLDivElement>("encryption-state").closest<HTMLDivElement>(".card")!,
  encryptionState: byId<HTMLParagraphElement>("encryption-state"),
  enableForm: byId<HTMLFormElement>("enable-form"),
  enablePassphrase: byId<HTMLInputElement>("enable-passphrase"),
  enableAgain: byId<HTMLInputElement>("enable-again"),
  enableError: byId<HTMLParagraphElement>("enable-error"),
  noRecovery: byId<HTMLParagraphElement>("no-recovery"),
  encryptionManage: byId<HTMLDivElement>("encryption-manage"),
  autoLockSelect: byId<HTMLSelectElement>("auto-lock-select"),
  autoLockHint: byId<HTMLSpanElement>("auto-lock-hint"),
  lockActions: byId<HTMLDivElement>("lock-actions"),
  lockButton: byId<HTMLButtonElement>("lock-button"),
  changeForm: byId<HTMLFormElement>("change-form"),
  changeCurrent: byId<HTMLInputElement>("change-current"),
  changeNext: byId<HTMLInputElement>("change-next"),
  changeAgain: byId<HTMLInputElement>("change-again"),
  changeError: byId<HTMLParagraphElement>("change-error"),
  disableForm: byId<HTMLFormElement>("disable-form"),
  disableHint: byId<HTMLParagraphElement>("disable-hint"),
  disablePassphrase: byId<HTMLInputElement>("disable-passphrase"),
  disableError: byId<HTMLParagraphElement>("disable-error"),
  encryptionStatus: byId<HTMLParagraphElement>("encryption-status"),
};

/** Whether this browser has a built-in model: decides the default engine and whether settings offer it. */
const hasBuiltIn = platform.builtInModel !== undefined;
let settings: Settings;
let status: EngineStatus | null = null;
let profile: Profile;
/**
 * The profile the editor started from: as last loaded or saved. A save
 * sends it, so only what the user changed from it is laid onto the stored
 * profile, and a change made elsewhere meanwhile is kept.
 */
let profileBase: Profile;

/** The profile as stored, on screen: the editor's content and its base, with no edits pending. */
function adoptProfile(stored: Profile): void {
  profile = stored;
  profileBase = stored;
  endConflict();
}
let documents: StoredDocument[] = [];
/** The last successful scan, kept so checkbox toggles can recompute the fill set. */
let scan: Extract<ScanResponse, { ok: true }> | null = null;
/** The answers read from the page for review, while that list is showing instead of the plan. */
let capture: Extract<ReadAnswersResponse, { ok: true }> | null = null;
/** The refs the fill actually wrote since the last scan, so "Save answers" does not offer the plan's own values back. */
let filledRefs = new Set<string>();
/** What the fill wrote where the user edited the value in review, as read back from the page. */
let writtenValues = new Map<string, string>();
/** The import on review: the background's proposal, kept only while it shows (it holds profile values and document bytes). */
let importReview: Extract<ReadImportResponse, { ok: true }> | null = null;
/** The picked file while its passphrase is asked for; dropped once it is read, cancelled, or locked away. */
let importFile: { text: string; name: string } | null = null;
/** The guard state (one operation at a time; unsaved editor changes); the decisions are in panel-state.ts. */
let state: PanelState = INITIAL_STATE;
/** Whether the stored profile and documents are encrypted, and whether they are open. */
let vaultState: VaultState = "off";
/** When the vault locks unused, as the last status said (null: it cannot lock on time), and a migration left unfinished. */
let vaultLocksAt: number | null = null;
let vaultUnfinished: VaultMigration | null = null;
/** The timer that asks whether the vault has locked, so an open panel forgets what it shows on time. */
let lockCheck: ReturnType<typeof setTimeout> | undefined;
/** Vault answers applied so far: a status check that another answer overtook is dropped, not applied over it. */
let vaultAnswers = 0;
/** Status checks in a row that got no answer; they are retried a few times (vault-view.ts). */
let unansweredChecks = 0;
/** How many erases the panel has seen: one more, by anyone, drops unsaved profile edits. */
let vaultErasures = 0;
/**
 * The protected data's generation, moved on whenever the panel forgets it
 * (a lock, an erase): an answer to a request sent before is dropped, never
 * painted over what came since (vault-view.ts answerApplies).
 */
let protectedGen = 0;
/** Reloads of the protected data; only the latest one paints. */
let reloads = 0;
/**
 * Profile writes sent and still unanswered: a reload whose read may predate
 * one of them must not paint its profile over the write's answer.
 */
let profileWrites = 0;
let profileWritesPending = 0;

async function writingProfile<T>(write: Promise<T>): Promise<T> {
  profileWrites++;
  profileWritesPending++;
  try {
    return await write;
  } finally {
    profileWritesPending--;
  }
}

/** Whether the vault's state may be followed yet: boot paints first, then follows. */
let booted = false;
let followAfterBoot = false;
let refreshReviewAfterBoot = false;
/** The view the user chose; while locked, Fill, Profile, and Documents show the unlock view in its place (vault-view.ts). */
let requestedView: ViewId = "fill-view";
/** Whether the user said "Not now" to the Profile view's offer of encryption. */
let offerDismissed = false;
const OFFER_DISMISSED_KEY = "encryption-offer-dismissed";
/** Local review-prompt state, loaded on boot and refreshed via storage change events. */
let reviewState: ReviewPromptState | null = null;
/** Monotonic latch: once dismissed in this panel, an earlier in-flight reply can never un-dismiss it. */
let reviewDismissed = false;
/** Counts review-prompt reads/updates so an older reply never overwrites a newer dismissal. */
let reviewSeq = 0;
/** True only after a fill wrote at least one field/file on the current scan. */
let lastFillSucceeded = false;

/**
 * Whether an operation may start; when it may not, the reason is shown
 * where it matters (a refusal for unsaved changes is told, a busy click
 * is simply ignored, since its buttons are disabled anyway).
 */
function start(operation: Operation): boolean {
  const verdict = canStart(state, operation);
  if (verdict.ok) {
    return true;
  }
  if (verdict.reason === "profile-unsaved") {
    setRunStatus(PROFILE_UNSAVED, "error");
  }
  return false;
}

function setBusy(flag: boolean): void {
  state = flag ? begin(state) : finish(state);
  el.scanButton.disabled = flag;
  el.saveAnswersButton.disabled = flag;
  el.saveProfileButton.disabled = flag;
  el.loadSavedProfileButton.disabled = flag;
  for (const button of el.planOutput.querySelectorAll<HTMLButtonElement>("button")) {
    button.disabled = actionDisabled(state, button.dataset.idle === "true");
  }
  // Pickers and review values too: a fill writes what they held when it started.
  for (const control of el.planOutput.querySelectorAll<ValueControl>("select.assign-key, .plan-edit, select.plan-entry")) {
    control.disabled = flag;
  }
  // The editor too: an edit made while a save is in flight would be overwritten by what the save stores.
  for (const control of el.profileForm.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>("input, textarea, button")) {
    control.disabled = flag;
  }
  // Backup and import: one at a time, and none while anything else runs.
  for (const control of el.transfer.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) {
    control.disabled = flag;
  }
  for (const box of el.importReview.querySelectorAll<HTMLInputElement>("input")) {
    box.disabled = flag;
  }
  for (const button of el.importReview.querySelectorAll<HTMLButtonElement>("button")) {
    button.disabled = actionDisabled(state, button.dataset.idle === "true");
  }
  // Encryption: one request at a time, and none while a scan or a save runs.
  for (const root of [el.unlockView, el.encryptionCard]) {
    for (const control of root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) {
      control.disabled = flag;
    }
  }
  el.resetButton.disabled = flag || !resetConfirmed(el.resetConfirm.value);
  renderReviewFooter();
}
/** Counts scans, so a slow description for an earlier scan is dropped, never painted over a newer one. */
let describeSeq = 0;
/** The tab the shown description is about; the plan and the description must agree on it. */
let describedTab: number | null = null;
/** Whether the summary card is expanded; the user's last choice, kept across scans and panel opens. */
let summaryOpen = true;
const SUMMARY_OPEN_KEY = "summary-open";

// ---- Navigation ---------------------------------------------------------------------

for (const tab of el.tabs) {
  tab.addEventListener("click", () => showView(tab.dataset.view as ViewId));
}

/** The user chose a view: the tab shows it chosen, and the view or, while locked, the unlock view shows. */
function showView(viewId: ViewId): void {
  const switched = viewId !== requestedView;
  requestedView = viewId;
  paintView();
  if (switched) {
    // The views share one scroller: a new view starts at its top, not where the last one was left.
    document.querySelector("main")?.scrollTo({ top: 0 });
  }
  if (viewId === "settings-view") {
    // A fill since the last look may have remembered a site.
    void loadSites();
  }
}

function paintView(): void {
  const visible = visibleView(requestedView, vaultState);
  for (const tab of el.tabs) {
    tab.setAttribute("aria-selected", String(tab.dataset.view === requestedView));
  }
  for (const section of document.querySelectorAll<HTMLElement>("main > section")) {
    section.hidden = section.id !== visible;
  }
  // The import review stands in for the editor, and its Import is the view's one primary action.
  el.profileFooter.hidden = visible !== "profile-view" || importReview !== null;
  if (visible !== "fill-view") {
    clearPageHighlight();
  }
  renderReviewFooter();
}

// ---- Engine status ------------------------------------------------------------------

/** A download the browser is running on its own is watched by asking again now and then. */
const DOWNLOAD_POLL_MS = 5_000;
let downloadPoll: ReturnType<typeof setTimeout> | undefined;
/** The download of the built-in model this panel is running, if any; effectiveStatus says when it shows. */
let download: DownloadState | null = null;
/** Counts probes, so a slow answer for earlier settings is dropped, never painted over a newer one. */
let probeSeq = 0;

async function probe(): Promise<void> {
  clearTimeout(downloadPoll);
  if (download && "failed" in download) {
    // Asking again is how a failed download is dismissed.
    download = null;
  }
  const seq = ++probeSeq;
  status = null;
  renderStatus();
  if (!shouldProbe(settings)) {
    // Model use is off: nothing to check, and a check would touch the engine (or the built-in model) for nothing.
    return;
  }
  const response = (await platform.sendMessage({ type: "probe-engine", settings })) as ProbeEngineResponse | undefined;
  if (seq !== probeSeq) {
    return;
  }
  status = response?.status ?? { state: "unreachable" };
  renderStatus();
  if (status.state === "downloading" && !download) {
    downloadPoll = setTimeout(() => void probe(), DOWNLOAD_POLL_MS);
  }
}

/**
 * Fetches the browser's built-in model. Chrome starts the download only from
 * a page the user just interacted with, so it happens here, on the banner's
 * button, and not in the background; the session it yields is thrown away,
 * the download is the point. Progress is painted into the status as it comes.
 */
async function downloadModel(): Promise<void> {
  const model = platform.builtInModel;
  if (!model || (download && "progress" in download)) {
    return;
  }
  clearTimeout(downloadPoll);
  download = { progress: 0 };
  renderStatus();
  try {
    const session = await model.create({
      onProgress: (fraction) => {
        download = { progress: fraction };
        renderStatus();
      },
    });
    session.destroy();
  } catch (error) {
    download = { failed: error instanceof Error ? error.message : String(error) };
    renderStatus();
    return;
  }
  download = null;
  await probe();
}

function renderStatus(): void {
  const view = statusView(settings, effectiveStatus(settings, status, download), platform.name);
  el.statusDot.dataset.state = view.dot;
  el.statusText.textContent = view.label;
  renderBanner(view.banner);
}

function renderBanner(banner: BannerView | null): void {
  el.statusBanner.replaceChildren();
  if (!banner) {
    el.statusBanner.hidden = true;
    return;
  }
  el.statusBanner.dataset.tone = banner.tone;
  const title = document.createElement("p");
  title.className = "banner-title";
  title.textContent = banner.title;
  el.statusBanner.append(title);
  for (const block of banner.blocks) {
    if (block.kind === "p") {
      const p = document.createElement("p");
      p.textContent = block.text;
      el.statusBanner.append(p);
      continue;
    }
    const ol = document.createElement("ol");
    for (const step of block.steps) {
      const li = document.createElement("li");
      li.textContent = step.text;
      if (step.command) {
        const code = document.createElement("code");
        code.textContent = step.command;
        li.append(code);
      }
      ol.append(li);
    }
    el.statusBanner.append(ol);
  }
  if (banner.showRetry || banner.showDownload) {
    const actions = document.createElement("div");
    actions.className = "banner-actions";
    if (banner.showDownload) {
      const download = document.createElement("button");
      download.type = "button";
      download.className = "primary";
      download.textContent = "Download model";
      download.addEventListener("click", () => void downloadModel());
      actions.append(download);
    }
    if (banner.showRetry) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Check again";
      retry.addEventListener("click", () => void probe());
      actions.append(retry);
    }
    el.statusBanner.append(actions);
  }
  el.statusBanner.hidden = false;
}

// ---- Fill view ----------------------------------------------------------------------

el.scanButton.addEventListener("click", () => void runScan());

async function runScan(): Promise<void> {
  if (!start("scan")) {
    return;
  }
  clearPageHighlight();
  capture = null;
  reviewBeforeCapture = undefined;
  scan = null;
  filledRefs = new Set();
  writtenValues = new Map();
  lastFillSucceeded = false;
  setBusy(true);
  setRunStatus("Scanning…");
  renderEmpty(true);
  // The description is a separate round trip (it may wait on the model), so
  // the plan never waits for it and neither blocks the other.
  const seq = ++describeSeq;
  describedTab = null;
  if (settings.summary) {
    renderSummary({ kind: "working" });
    void describePage(seq);
  } else {
    renderSummary({ kind: "idle" });
  }
  const sent = protectedGen;
  let response: ScanResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "scan-page" })) as ScanResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    setRunStatus("The extension’s background didn’t answer. Reload the extension and try again.", "error");
    renderEmpty(false);
    return;
  }
  if (!response.ok) {
    setRunStatus(scanErrorText(response), "error");
    renderEmpty(false);
    if (response.error === "profile-empty") {
      // The explanation travels with the user: the fill view's status line is
      // out of sight once the profile view is showing.
      showStatus(el.profileStatus, response.message);
      showView("profile-view");
    }
    return;
  }
  scan = response;
  setRunStatus(scanSummary(response));
  renderPlan(response);
  if (describedTab !== null && !describesPlan(response.tabId, describedTab)) {
    describedTab = null;
    renderSummary({ kind: "idle" });
  }
}

async function describePage(seq: number): Promise<void> {
  let response: DescribeResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "describe-page" })) as DescribeResponse | undefined;
  } catch {
    response = undefined;
  }
  if (seq !== describeSeq) {
    return;
  }
  if (response?.ok && !describesPlan(scan?.tabId ?? null, response.tabId)) {
    renderSummary({ kind: "idle" });
    return;
  }
  describedTab = response?.ok ? response.tabId : null;
  renderSummary(response ? { kind: "ready", response } : { kind: "idle" });
}

// Setting `open` while rendering fires "toggle" too; only the user's own
// toggles are remembered.
let renderingSummary = false;

el.formSummary.addEventListener("toggle", () => {
  if (renderingSummary) {
    return;
  }
  summaryOpen = el.formSummary.open;
  void platform.setSetting(SUMMARY_OPEN_KEY, summaryOpen);
});

function renderSummary(state: SummaryState): void {
  const view = summaryView(state);
  renderingSummary = true;
  el.formSummary.replaceChildren();
  el.formSummary.hidden = view.hidden;
  el.formSummary.classList.toggle("working", view.working);
  el.formSummary.open = summaryOpen;
  renderingSummary = false;
  if (view.hidden) {
    return;
  }
  const head = document.createElement("summary");
  head.className = "summary-head";
  const label = document.createElement("span");
  label.className = "summary-label";
  label.textContent = view.working ? "Reading the form…" : "About this form";
  head.append(label);
  if (view.tag) {
    const tag = document.createElement("span");
    tag.className = "summary-tag";
    tag.textContent = view.tag;
    head.append(tag);
  }
  el.formSummary.append(head);
  if (view.working) {
    return;
  }
  const body = document.createElement("div");
  body.className = "summary-body";
  const purpose = document.createElement("p");
  purpose.className = "summary-purpose";
  purpose.textContent = view.purpose;
  body.append(purpose);
  if (view.howTo.length > 0) {
    body.append(summaryList("How to fill it", "ol", view.howTo));
  }
  if (view.notes.length > 0) {
    body.append(summaryList("Good to know", "ul", view.notes));
  }
  if (view.note) {
    const note = document.createElement("p");
    note.className = "summary-note";
    note.textContent = view.note;
    body.append(note);
  }
  const facts = document.createElement("p");
  facts.className = "summary-facts";
  facts.textContent = view.facts;
  body.append(facts);
  el.formSummary.append(body);
}

function summaryList(title: string, kind: "ol" | "ul", items: string[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const heading = document.createElement("h3");
  heading.className = "summary-subhead";
  heading.textContent = title;
  const list = document.createElement(kind);
  list.className = "summary-list";
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    list.append(li);
  }
  fragment.append(heading, list);
  return fragment;
}

function setRunStatus(text: string | null, tone?: "error"): void {
  el.runStatus.textContent = text ?? "";
  el.runStatus.hidden = text === null;
  if (tone) {
    el.runStatus.dataset.tone = tone;
  } else {
    delete el.runStatus.dataset.tone;
  }
}

function renderEmpty(working: boolean): void {
  const empty = el.planOutput.querySelector(".plan-empty");
  if (empty) {
    empty.classList.toggle("working", working);
    paintEmptyText();
    return;
  }
  // The empty-state markup is authored in index.html; restore it by cloning the template kept at load.
  el.planOutput.replaceChildren(emptyTemplate.cloneNode(true));
  el.planOutput.querySelector(".plan-empty")!.classList.toggle("working", working);
  paintEmptyText();
}

/** The empty state's sentence: how to start while nothing is stored, a scan once something is. */
function paintEmptyText(): void {
  const text = el.planOutput.querySelector(".plan-empty p");
  if (text) {
    text.textContent = fillEmptyText(!isProfileEmpty(profile) || documents.length > 0);
  }
}

const emptyTemplate = el.planOutput.querySelector(".plan-empty")!.cloneNode(true);

/**
 * Paints the plan. `keep` carries the user's review across a repaint (after
 * a field was assigned): which rows are ticked, which file each upload row
 * will attach, which a fill already wrote or failed, and whether "Not
 * recognized" is open. A row new to the plan starts ticked.
 */
/** What the user did to the review on screen, so a repaint (an assignment, a return from "Save answers") keeps it. */
interface ReviewSnapshot {
  ticked: Map<string, boolean>;
  files: Map<string, string>;
  outcomes: Map<string, "filled" | "failed">;
  edits: Map<string, KeptEdit>;
  unmappedOpen: boolean;
}

function snapshotReview(): ReviewSnapshot {
  const review: ReviewSnapshot = { ticked: new Map(), files: new Map(), outcomes: new Map(), edits: new Map(), unmappedOpen: false };
  for (const box of el.planOutput.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-ref]")) {
    review.ticked.set(box.dataset.ref!, box.checked);
    const row = box.closest(".plan-row");
    if (row?.classList.contains("filled")) review.outcomes.set(box.dataset.ref!, "filled");
    if (row?.classList.contains("failed")) review.outcomes.set(box.dataset.ref!, "failed");
  }
  for (const select of el.planOutput.querySelectorAll<HTMLSelectElement>("select.plan-file[data-ref]")) {
    review.files.set(select.dataset.ref!, select.value);
  }
  for (const editor of el.planOutput.querySelectorAll<ValueControl>(".plan-edit[data-ref]")) {
    const entry = el.planOutput.querySelector<HTMLSelectElement>(`select.plan-entry[data-ref="${CSS.escape(editor.dataset.ref!)}"]`);
    review.edits.set(editor.dataset.ref!, { value: editor.value, planned: editor.dataset.planned ?? "", entry: entry?.value });
  }
  review.unmappedOpen = el.planOutput.querySelector<HTMLDetailsElement>("details.unmapped-details")?.open ?? false;
  return review;
}

/** The review as the user left it before "Save answers" replaced it, for the way back. */
let reviewBeforeCapture: ReviewSnapshot | undefined;

function renderPlan(response: Extract<ScanResponse, { ok: true }>, kept?: ReviewSnapshot): void {
  const rows = planRows(response.plan);
  const { ticked, files, outcomes, edits, unmappedOpen } = kept ?? { ticked: new Map(), files: new Map(), outcomes: new Map(), edits: new Map(), unmappedOpen: false };
  el.planOutput.replaceChildren();
  entryOptions.clear();

  if (response.modelError) {
    const note = document.createElement("p");
    note.className = "plan-note";
    note.textContent = modelErrorText(response.modelError);
    el.planOutput.append(note);
  }

  if (rows.length === 0) {
    const none = document.createElement("p");
    none.className = "plan-none";
    none.textContent = "Nothing on this page matches your profile.";
    el.planOutput.append(none);
  }

  const list = document.createElement("div");
  list.className = "plan-rows";
  for (const row of rows) {
    const label = document.createElement("label");
    label.className = "plan-row";
    label.dataset.highlightRef = row.ref;
    const outcome = outcomes.get(row.ref);
    if (outcome) label.classList.add(outcome);
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = ticked.get(row.ref) ?? true;
    checkbox.dataset.ref = row.ref;
    if (row.file) {
      checkbox.dataset.file = "true";
    }
    checkbox.addEventListener("change", updateFillButton);
    const name = document.createElement("span");
    name.className = "plan-label";
    name.textContent = row.label;
    // The label is cut to one line at narrow widths: hovering shows the whole.
    name.title = row.label;
    let value: HTMLElement;
    if (row.file && row.file.choices.length > 1) {
      // Several stored documents fit: the value is the choice itself, the planned one first.
      const select = document.createElement("select");
      select.className = "plan-value plan-file";
      select.dataset.ref = row.ref;
      for (const choice of row.file.choices) {
        const option = document.createElement("option");
        option.value = choice.documentId;
        option.textContent = choice.label;
        select.append(option);
      }
      select.value = files.get(row.ref) ?? row.file.documentId;
      value = select;
    } else if (row.edit) {
      value = valueEditor(row, row.edit, edits.get(row.ref));
    } else {
      value = document.createElement("span");
      value.className = "plan-value";
      value.textContent = row.value;
      value.title = row.value;
    }
    label.append(checkbox, name, value);
    // Always present, so an edit can say so; empty when the mapping is confident and unedited.
    const tag = document.createElement("span");
    tag.className = "plan-tag";
    tag.dataset.source = row.tag;
    tag.textContent = row.tag;
    tag.hidden = row.tag === "";
    label.append(tag);
    const entries = row.edit && row.edit.entries.length > 1 ? entryPicker(row, row.edit.entries, value as ValueControl, edits.get(row.ref)) : undefined;
    if (entries) label.append(entries);
    if (value.classList.contains("plan-edit")) markEdited(value as ValueControl);
    list.append(label);
  }
  el.planOutput.append(list);

  if (rows.length > 0) {
    const actions = document.createElement("div");
    actions.className = "plan-actions";
    const fill = document.createElement("button");
    fill.type = "button";
    fill.className = "primary";
    fill.id = "fill-button";
    fill.addEventListener("click", () => void runFill());
    actions.append(fill);
    el.planOutput.append(actions);
    updateFillButton();
  }

  if (response.unmapped.length > 0) {
    el.planOutput.append(unmappedList(response.unmapped, unmappedOpen));
  }
  if (response.plan.skipped.length > 0) {
    el.planOutput.append(
      detailsList(
        `Skipped (${response.plan.skipped.length})`,
        response.plan.skipped.map((skip) => ({ text: `${skip.label ?? skip.key}: ${skipText(skip.reason)}`, ref: skip.ref })),
      ),
    );
  }
}

/** A review value's control: the field's own options, several lines, or one line of the input's type. */
type ValueControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** What a repaint keeps of a row the user touched: the value it holds, the planned value it is compared with, the entry picked. */
interface KeptEdit {
  value: string;
  planned: string;
  entry: string | undefined;
}

/**
 * The planned value as a quiet control the user may change for this fill
 * only. `data-planned` is what the plan put there (or the entry the user
 * switched to); the row reads "edited" while the value differs from it.
 */
function valueEditor(row: PlanRow, edit: NonNullable<PlanRow["edit"]>, kept: KeptEdit | undefined): ValueControl {
  let control: ValueControl;
  if (edit.editor.kind === "choice") {
    const select = document.createElement("select");
    for (const choice of edit.editor.options) {
      const option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label || choice.value;
      select.append(option);
    }
    control = select;
  } else if (edit.editor.kind === "multiline") {
    const area = document.createElement("textarea");
    area.rows = 3;
    control = area;
  } else {
    const input = document.createElement("input");
    input.type = edit.editor.type;
    input.autocomplete = "off";
    input.spellcheck = false;
    control = input;
  }
  control.className = `plan-value plan-edit plan-edit-${edit.editor.kind}`;
  control.dataset.ref = row.ref;
  control.dataset.section = edit.section;
  control.dataset.block = String(edit.entry);
  control.dataset.entry = kept?.entry ?? String(edit.entry);
  entryOptions.set(row.ref, edit.entries);
  control.dataset.planned = kept?.planned ?? edit.value;
  setControlValue(control, kept?.value ?? edit.value);
  control.setAttribute("aria-label", `Value for ${row.label}`);
  control.disabled = state.busy;
  const changed = () => {
    // A new value has not been written yet, whatever the last fill did with the old one.
    control.closest(".plan-row")?.classList.remove("filled", "failed");
    markEdited(control);
    if (isEdited(control.value, control.dataset.planned ?? "")) tickRow(control);
    // Emptying a row, or filling an emptied one, changes what Fill would write.
    updateFillButton();
  };
  control.addEventListener("input", changed);
  control.addEventListener("change", changed);
  return control;
}

/** The other entries of a repeating section that fill the field; picking one puts its value in the row. */
function entryPicker(row: PlanRow, entries: NonNullable<PlanRow["edit"]>["entries"], control: ValueControl, kept: KeptEdit | undefined): HTMLSelectElement {
  const picker = document.createElement("select");
  picker.className = "plan-entry";
  picker.dataset.ref = row.ref;
  picker.setAttribute("aria-label", `Which entry fills ${row.label}`);
  picker.disabled = state.busy;
  for (const choice of entries) {
    const option = document.createElement("option");
    option.value = String(choice.entry);
    option.textContent = choice.label;
    picker.append(option);
  }
  picker.value = kept?.entry ?? String(row.edit!.entry);
  picker.addEventListener("change", () => {
    const to = Number(picker.value);
    const { switched, unticked } = entrySwitch(entryRows(), row.ref, to);
    for (const ref of [row.ref, ...switched]) {
      switchEntry(ref, to);
    }
    for (const ref of unticked) {
      const box = el.planOutput.querySelector<HTMLInputElement>(`input[type=checkbox][data-ref="${CSS.escape(ref)}"]`);
      if (box) box.checked = false;
    }
    updateFillButton();
  });
  return picker;
}

/**
 * Puts a value in a review control. A date or number input empties a value
 * it cannot hold, but that value is what the fill writes, so the control
 * becomes a text input and shows it rather than nothing.
 */
function setControlValue(control: ValueControl, value: string): void {
  control.value = value;
  if (control instanceof HTMLInputElement && control.type !== "text" && control.value !== value) {
    control.type = "text";
    control.value = value;
  }
}

/** Every entry each review row can fill from, by ref, for the rows painted now. */
const entryOptions = new Map<string, EntryOption[]>();

function entryRows(): EntryRow[] {
  return Array.from(el.planOutput.querySelectorAll<ValueControl>(".plan-edit[data-ref]"), (control) => {
    const options = entryOptions.get(control.dataset.ref!) ?? [];
    const block = Number(control.dataset.block);
    return {
      ref: control.dataset.ref!,
      section: control.dataset.section ?? "",
      block,
      entries: options.length > 0 ? options.map((option) => option.entry) : [block],
      edited: isEdited(control.value, control.dataset.planned ?? ""),
    };
  });
}

/** Puts an entry's value in a row: its planned value now, so the row is not "edited", and ticked, as a wish to fill it. */
function switchEntry(ref: string, to: number): void {
  const control = el.planOutput.querySelector<ValueControl>(`.plan-edit[data-ref="${CSS.escape(ref)}"]`);
  if (!control) return;
  const choice = entryOptions.get(ref)?.find((option) => option.entry === to);
  if (!choice) {
    // A row only its own entry fills (no picker): back on that entry, it fills again.
    if (Number(control.dataset.entry) === to) tickRow(control);
    return;
  }
  const picker = el.planOutput.querySelector<HTMLSelectElement>(`select.plan-entry[data-ref="${CSS.escape(ref)}"]`);
  if (picker) picker.value = String(to);
  control.closest(".plan-row")?.classList.remove("filled", "failed");
  control.dataset.entry = String(to);
  control.dataset.planned = choice.value;
  setControlValue(control, choice.value);
  markEdited(control);
  tickRow(control);
}

/** Changing a row's value or entry is a wish to fill it. */
function tickRow(control: Element): void {
  const box = control.closest(".plan-row")?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (box && !box.checked) {
    box.checked = true;
    updateFillButton();
  }
}

/** Tags the row "edited" while its value differs from the planned one. */
function markEdited(control: ValueControl): void {
  const row = control.closest(".plan-row");
  const tag = row?.querySelector<HTMLElement>(".plan-tag");
  const edited = isEdited(control.value, control.dataset.planned ?? "");
  row?.classList.toggle("edited", edited);
  if (tag) {
    tag.textContent = rowTag(tag.dataset.source ?? "", edited);
    tag.hidden = tag.textContent === "";
  }
}

/** The value a row will fill: what its control holds now, else the planned value. */
function chosenValue(ref: string, planned: string): string {
  for (const control of el.planOutput.querySelectorAll<ValueControl>(".plan-edit[data-ref]")) {
    if (control.dataset.ref === ref) {
      return control.value;
    }
  }
  return planned;
}

// ---- Highlighting the control a row fills ---------------------------------------------

/** The row outlined on the page now; it carries its tab, so clearing never depends on the scan on screen. */
let highlighted: Highlighted | null = null;

/** Outlines a row's control on the page; a pointer passing over never scrolls, a focus or a click does. */
function highlightRow(ref: string, scroll: boolean): void {
  if (!scan || state.busy || !highlightNeeded(highlighted, scan.tabId, ref, scroll)) {
    return;
  }
  highlighted = { tabId: scan.tabId, ref, scrolled: scroll };
  void platform.sendMessage({ type: "highlight-field", tabId: scan.tabId, ref, scroll }).catch(() => undefined);
}

function clearPageHighlight(): void {
  if (!highlighted) {
    return;
  }
  const { tabId } = highlighted;
  highlighted = null;
  void platform.sendMessage({ type: "clear-highlight", tabId }).catch(() => undefined);
}

function rowRef(target: EventTarget | null): string | undefined {
  return target instanceof Element ? target.closest<HTMLElement>("[data-highlight-ref]")?.dataset.highlightRef : undefined;
}

// Only rows outline anything: the Fill button and the list headers inside the output are not rows.
el.planOutput.addEventListener("pointerover", (event) => {
  const ref = rowRef(event.target) ?? rowRef(document.activeElement);
  if (ref) highlightRow(ref, false);
  else clearPageHighlight();
});
el.planOutput.addEventListener("focusin", (event) => {
  const ref = rowRef(event.target);
  if (ref) highlightRow(ref, true);
  else clearPageHighlight();
});
el.planOutput.addEventListener("click", (event) => {
  const ref = rowRef(event.target);
  if (ref) highlightRow(ref, true);
});
el.planOutput.addEventListener("pointerleave", () => {
  // A row still focused: the outline goes back to it, not to the last one hovered.
  const focused = el.planOutput.contains(document.activeElement) ? rowRef(document.activeElement) : undefined;
  if (focused) highlightRow(focused, false);
  else clearPageHighlight();
});
el.planOutput.addEventListener("focusout", (event) => {
  if (!rowRef(event.relatedTarget)) clearPageHighlight();
});
// Closing the panel must not leave an outline on the page.
window.addEventListener("pagehide", clearPageHighlight);

/** "Not recognized", each field with a picker of what the user may assign it. */
function unmappedList(fields: UnmappedField[], open: boolean): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "plan-details unmapped-details";
  details.open = open;
  const summary = document.createElement("summary");
  summary.textContent = `Not recognized (${fields.length})`;
  const list = document.createElement("ul");
  list.className = "unmapped-list";
  for (const field of fields) {
    const item = document.createElement("li");
    item.className = "unmapped-row";
    item.dataset.highlightRef = field.ref;
    const label = document.createElement("span");
    label.className = "unmapped-label";
    label.textContent = field.label;
    label.title = field.label;
    item.append(label);
    const groups = choiceGroups(field.choices);
    if (groups.length === 0) {
      const none = document.createElement("span");
      none.className = "unmapped-none";
      none.textContent = nothingFitsText(field.upload === true);
      item.append(none);
    } else {
      const picker = document.createElement("select");
      picker.className = "assign-key";
      picker.setAttribute("aria-label", `Assign to ${field.label}`);
      picker.disabled = state.busy;
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = ASSIGN_PLACEHOLDER;
      picker.append(placeholder);
      for (const group of groups) {
        const optgroup = document.createElement("optgroup");
        optgroup.label = group.group;
        for (const option of group.options) {
          const element = document.createElement("option");
          element.value = option.value;
          element.textContent = option.label;
          optgroup.append(element);
        }
        picker.append(optgroup);
      }
      picker.addEventListener("change", () => void runAssign(field, picker));
      item.append(picker);
    }
    list.append(item);
  }
  details.append(summary, list);
  return details;
}

/** Plans the user's pick for a field nobody could map; the row joins the review, ticked, and the choice is remembered for the site. */
async function runAssign(field: UnmappedField, picker: HTMLSelectElement): Promise<void> {
  const choice = parseChoiceValue(picker.value);
  if (!scan || !choice || !start("assign")) {
    picker.value = "";
    return;
  }
  const current = scan;
  // Where focus goes once the list is repainted: the picker that takes this one's place, else the list's summary.
  const pickers = Array.from(el.planOutput.querySelectorAll<HTMLSelectElement>("select.assign-key"));
  const position = pickers.indexOf(picker);
  setBusy(true);
  const sent = protectedGen;
  let response: AssignFieldResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "assign-field", tabId: current.tabId, ref: field.ref, ...choice })) as AssignFieldResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  // A scan since the request owns the plan on screen now.
  if (scan !== current) {
    return;
  }
  if (!response) {
    picker.value = "";
    setRunStatus("The extension’s background didn’t answer. Reload the extension and try again.", "error");
    return;
  }
  if (!response.ok) {
    picker.value = "";
    picker.focus();
    setRunStatus(assignedText(response, field.label, current), "error");
    return;
  }
  const next = withAssigned(current, field.ref, response.plan);
  if (next === current) {
    picker.value = "";
    picker.focus();
    setRunStatus(assignedText(response, field.label, current), "error");
    return;
  }
  scan = next;
  renderPlan(next, snapshotReview());
  setRunStatus(assignedText(response, field.label, next));
  const remaining = el.planOutput.querySelectorAll<HTMLSelectElement>("select.assign-key");
  const target = remaining[Math.min(position, remaining.length - 1)] ?? el.planOutput.querySelector<HTMLElement>("details.unmapped-details summary") ?? document.getElementById("fill-button");
  target?.focus();
}

function detailsList(summaryText: string, items: { text: string; ref?: string }[]): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "plan-details";
  const summary = document.createElement("summary");
  summary.textContent = summaryText;
  const ul = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item.text;
    if (item.ref) li.dataset.highlightRef = item.ref;
    ul.append(li);
  }
  details.append(summary, ul);
  return details;
}

/** The ticked rows, and which of them are files. */
function selectedRefs(): { refs: Set<string>; files: Set<string>; emptied: number } {
  const refs = new Set<string>();
  const files = new Set<string>();
  let emptied = 0;
  for (const box of el.planOutput.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-ref]")) {
    // A ticked row emptied in review fills nothing, so it is not counted or sent.
    const control = el.planOutput.querySelector<ValueControl>(`.plan-edit[data-ref="${CSS.escape(box.dataset.ref!)}"]`);
    if (box.checked && control?.value === "") {
      emptied++;
    } else if (box.checked) {
      refs.add(box.dataset.ref!);
      if (box.dataset.file) {
        files.add(box.dataset.ref!);
      }
    }
  }
  return { refs, files, emptied };
}

/** The document chosen for an upload row: the select's value when there is one, else the planned document. */
function chosenDocument(ref: string, planned: string): string {
  for (const select of el.planOutput.querySelectorAll<HTMLSelectElement>("select.plan-file[data-ref]")) {
    if (select.dataset.ref === ref) {
      return select.value || planned;
    }
  }
  return planned;
}

function updateFillButton(): void {
  const button = document.getElementById("fill-button") as HTMLButtonElement | null;
  if (!button) {
    return;
  }
  const { refs, files, emptied } = selectedRefs();
  button.textContent = fillButtonText(refs.size - files.size, files.size, emptied);
  button.dataset.idle = String(refs.size === 0);
  button.disabled = actionDisabled(state, refs.size === 0);
}

async function runFill(): Promise<void> {
  if (!scan || !start("fill")) {
    return;
  }
  // A fill can take seconds (comboboxes wait for their options). No scan
  // may replace the plan meanwhile, and a response for a plan that is no
  // longer on screen is dropped rather than painted onto the new one.
  const current = scan;
  clearPageHighlight();
  const { refs, files } = selectedRefs();
  const requests: FillRequest[] = [
    // A row emptied in review (or a date left half typed, which reads as empty) is not a value to fill.
    ...current.plan.assignments
      .filter((a) => refs.has(a.ref))
      .map((a) => ({ ref: a.ref, value: chosenValue(a.ref, a.value) }))
      .filter((request) => request.value !== ""),
    ...current.plan.attachments.filter((a) => refs.has(a.ref)).map((a) => ({ ref: a.ref, documentId: chosenDocument(a.ref, a.documentId) })),
  ];
  if (requests.length === 0) {
    // Every ticked row was emptied: nothing goes to the page, and nothing is learned from a fill that did not happen.
    setRunStatus(NOTHING_TO_FILL, "error");
    return;
  }
  const sent = new Set(requests.map((request) => request.ref));
  const button = document.getElementById("fill-button") as HTMLButtonElement | null;
  if (button) {
    button.textContent = "Filling…";
  }
  setBusy(true);
  const sentAt = protectedGen;
  let response: FillResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "fill-page", tabId: current.tabId, requests })) as FillResponse | LockedResponse | undefined;
  } catch {
    // A rejected message (background gone) reads as no answer below.
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    // Nothing was written: the background refused before asking the page.
    meetLock(sentAt);
    return;
  }
  if (!answerApplies(sentAt, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (scan !== current) {
    return;
  }
  const outcome = response?.outcome ?? { filled: [], failed: requests.map((r) => ({ ref: r.ref, reason: "unresolvable" as const })) };
  for (const ref of outcome.filled) {
    filledRefs.add(ref);
  }
  writtenValues = writtenAfterFill(
    writtenValues,
    current.plan,
    requests.map((request) => ("value" in request ? { ref: request.ref, value: request.value } : { ref: request.ref })),
    outcome.filled,
  );
  setRunStatus(fillSummary(outcome, files), outcome.filled.length === 0 ? "error" : undefined);
  lastFillSucceeded = outcome.filled.length > 0;
  const filled = new Set(outcome.filled);
  const failed = new Set(outcome.failed.map((f) => f.ref));
  for (const box of el.planOutput.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-ref]")) {
    const row = box.closest(".plan-row");
    // Only what was sent has an outcome; an emptied row was not written either way.
    if (!row || !sent.has(box.dataset.ref!)) {
      continue;
    }
    row.classList.toggle("filled", filled.has(box.dataset.ref!));
    row.classList.toggle("failed", failed.has(box.dataset.ref!));
  }
  updateFillButton();
  renderReviewFooter();
  if (lastFillSucceeded) {
    void refreshReviewPrompt();
  }
}

// ---- Save answers -------------------------------------------------------------------

el.saveAnswersButton.addEventListener("click", () => void runReadAnswers());

/** Asks the page what the user typed and shows it for review; nothing is stored until they save. */
async function runReadAnswers(): Promise<void> {
  if (!start("read-answers")) {
    return;
  }
  // A new read replaces whatever review list is showing, whatever it answers.
  if (capture) {
    leaveCapture();
  }
  setBusy(true);
  setRunStatus(READING_STATUS);
  // What the fill actually wrote, so a field still holding it is not offered back as an answer.
  const planned = scan ? plannedValues(scan.plan, filledRefs, writtenValues) : [];
  const sent = protectedGen;
  let response: ReadAnswersResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "read-answers", planned })) as ReadAnswersResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    setRunStatus("Couldn’t read the page. Reload the extension and try again.", "error");
    return;
  }
  if (!response.ok) {
    setRunStatus(readAnswersErrorText(response), "error");
    return;
  }
  // No scan is needed: a form filled by hand can start a profile. But the
  // side panel outlives a tab switch, and with a scan on screen what was
  // read must be that page, since its plan said which values were the
  // extension's own; the scan goes, and the next read stands on its own.
  if (scan && !describesPlan(scan.tabId, response.tabId)) {
    scan = null;
    lastFillSucceeded = false;
    setRunStatus(DIFFERENT_PAGE, "error");
    renderEmpty(false);
    renderReviewFooter();
    return;
  }
  if (response.candidates.length === 0) {
    setRunStatus(NOTHING_TO_SAVE);
    return;
  }
  capture = response;
  setRunStatus(captureSummary(response.candidates));
  reviewBeforeCapture = snapshotReview();
  renderCapture(response.candidates);
  renderReviewFooter();
}

function renderCapture(candidates: AnswerCandidate[]): void {
  // The review rows go away; their outline goes with them.
  clearPageHighlight();
  el.planOutput.replaceChildren();
  const intro = document.createElement("p");
  intro.className = "plan-intro";
  intro.textContent = CAPTURE_INTRO;
  el.planOutput.append(intro);

  const list = document.createElement("div");
  list.className = "plan-rows";
  for (const row of answerRows(candidates)) {
    const label = document.createElement("label");
    label.className = "plan-row answer-row";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.dataset.answerRef = row.ref;
    checkbox.addEventListener("change", updateSaveAnswersButton);
    const name = document.createElement("span");
    name.className = "plan-label";
    name.textContent = row.label;
    // The label is cut to one line at narrow widths: hovering shows the whole.
    name.title = row.label;
    const value = document.createElement("span");
    value.className = "plan-value";
    // A multi-line answer shows its first line; the title carries the whole.
    value.textContent = row.multiline ? row.value.split("\n")[0]! : row.value;
    value.title = row.value;
    const tag = document.createElement("span");
    tag.className = "plan-tag";
    tag.textContent = row.tag;
    label.append(checkbox, name, value, tag);
    list.append(label);
  }
  el.planOutput.append(list);

  const actions = document.createElement("div");
  actions.className = "plan-actions";
  if (scan) {
    const back = document.createElement("button");
    back.type = "button";
    back.className = "plan-back";
    back.textContent = "Back to plan";
    back.addEventListener("click", () => leaveCapture());
    actions.append(back);
  }
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.id = "save-answers-confirm";
  save.addEventListener("click", () => void runSaveAnswers());
  actions.append(save);
  el.planOutput.append(actions);
  updateSaveAnswersButton();
}

/** The ticked candidates, in the page's order. */
function chosenCandidates(): AnswerCandidate[] {
  if (!capture) {
    return [];
  }
  const ticked = new Set<string>();
  for (const box of el.planOutput.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-answer-ref]")) {
    if (box.checked) {
      ticked.add(box.dataset.answerRef!);
    }
  }
  return capture.candidates.filter((candidate) => ticked.has(candidate.ref));
}

function updateSaveAnswersButton(): void {
  const button = document.getElementById("save-answers-confirm") as HTMLButtonElement | null;
  if (!button) {
    return;
  }
  const count = chosenCandidates().length;
  button.textContent = saveAnswersButtonText(count);
  button.dataset.idle = String(count === 0);
  button.disabled = actionDisabled(state, count === 0);
}

/** Back to the plan the review list replaced, or to the empty state when there was none. */
function leaveCapture(): void {
  capture = null;
  if (scan) {
    setRunStatus(scanSummary(scan));
    renderPlan(scan, reviewBeforeCapture);
    reviewBeforeCapture = undefined;
  } else {
    setRunStatus(null);
    renderEmpty(false);
  }
  renderReviewFooter();
}

async function runSaveAnswers(): Promise<void> {
  const current = capture;
  const chosen = chosenCandidates();
  // Checked again here, not only at the read: the profile may have been edited in between.
  if (!current || chosen.length === 0 || !start("save-answers")) {
    return;
  }
  const button = document.getElementById("save-answers-confirm") as HTMLButtonElement | null;
  if (button) {
    button.textContent = "Saving…";
  }
  // The profile's own Save waits too: a stale whole-profile save queued behind this one would erase what it stores.
  setBusy(true);
  const sent = protectedGen;
  let response: SaveAnswersResponse | LockedResponse | undefined;
  try {
    response = (await writingProfile(platform.sendMessage({ type: "save-answers", chosen }))) as SaveAnswersResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (response) {
    // What was stored is the profile now, whatever the view did meanwhile; the editor had no unsaved changes (see runReadAnswers).
    adoptProfile(normalizeProfile(response.profile));
    renderProfile();
    renderOffer();
  }
  if (capture !== current) {
    return;
  }
  if (!response) {
    setRunStatus("Couldn’t save. Reload the extension and try again.", "error");
    updateSaveAnswersButton();
    return;
  }
  leaveCapture();
  setRunStatus(savedText(response.outcome));
}

// ---- Profile view -------------------------------------------------------------------

el.saveProfileButton.addEventListener("click", () => void saveProfile());

function renderProfile(): void {
  el.profileForm.replaceChildren();
  for (const section of formSections(profile)) {
    const heading = document.createElement("h2");
    heading.textContent = section.label;
    el.profileForm.append(heading);
    if (section.hint) {
      const hint = document.createElement("p");
      hint.className = "section-hint";
      hint.textContent = section.hint;
      el.profileForm.append(hint);
    }
    for (const entry of section.entries) {
      const card = document.createElement("div");
      card.className = "card";
      if (section.repeating) {
        const head = document.createElement("div");
        head.className = "entry-head";
        const title = document.createElement("span");
        title.className = "entry-title";
        title.textContent = entry.title;
        head.append(title);
        if (section.entries.length > 1) {
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "entry-remove";
          remove.textContent = "Remove";
          remove.addEventListener("click", () => {
            profile = removeEntry(profile, section.id, entry.index);
            state = profileEdited(state);
            renderProfile();
          });
          head.append(remove);
        }
        card.append(head);
      }
      for (const field of entry.fields) {
        const label = document.createElement("label");
        label.className = `field ${field.width}`;
        const name = document.createElement("span");
        name.className = "field-label";
        name.textContent = field.label;
        const input = field.kind === "multiline" ? document.createElement("textarea") : document.createElement("input");
        if (input instanceof HTMLInputElement) {
          input.type = inputTypeFor(field.kind);
        } else {
          input.rows = 3;
        }
        input.value = field.value;
        input.dataset.path = field.path;
        input.autocomplete = "off";
        input.addEventListener("input", () => {
          profile = setValue(profile, field.path, input.value);
          state = profileEdited(state);
        });
        label.append(name, input);
        card.append(label);
      }
      el.profileForm.append(card);
    }
    if (section.addLabel) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "entry-add";
      add.textContent = section.addLabel;
      add.addEventListener("click", () => {
        profile = addEntry(profile, section.id);
        state = profileEdited(state);
        renderProfile();
      });
      el.profileForm.append(add);
    }
  }
}

function inputTypeFor(kind: string): string {
  switch (kind) {
    case "email":
    case "tel":
    case "url":
    case "date":
    case "month":
      return kind;
    default:
      return "text";
  }
}

async function saveProfile(): Promise<void> {
  if (!start("save-profile")) {
    return;
  }
  setBusy(true);
  const sent = protectedGen;
  const edited = profile;
  const base = profileBase;
  let response: SaveProfileResponse | LockedResponse | undefined;
  try {
    response = (await writingProfile(platform.sendMessage({ type: "save-profile", profile: edited, base }))) as SaveProfileResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    // The editor keeps the changes (it is dirty), and says so once unlocked.
    meetLock(sent);
    showStatus(el.profileStatus, SAVE_AFTER_UNLOCK, "error");
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    showStatus(el.profileStatus, "Couldn’t save. Reload the extension and try again.", "error");
    return;
  }
  if ("conflict" in response) {
    // Nothing was written. The edits, laid onto what is stored now (the user's
    // side where both changed), become the editor's content, based on what is
    // stored: a second save keeps the user's version, and nothing else of theirs is lost.
    const stored = normalizeProfile(response.profile);
    profile = mergeProfileEdits(base, profile, stored).profile;
    profileBase = stored;
    renderProfile();
    renderOffer();
    el.profileFooter.classList.add("conflict");
    el.loadSavedProfileButton.hidden = false;
    showStatus(el.profileStatus, conflictText(response.parts), "error");
    focusStatus(el.profileStatus);
    return;
  }
  adoptProfile(normalizeProfile(response.profile));
  state = profileClean(state);
  renderProfile();
  renderOffer();
  showStatus(el.profileStatus, "Profile saved.", "ok");
}

/** The conflict's way out and its long line go once the editor is saved, reloaded, or dropped. */
function endConflict(): void {
  el.profileFooter.classList.remove("conflict");
  el.loadSavedProfileButton.hidden = true;
}

el.loadSavedProfileButton.addEventListener("click", () => void loadSavedProfile());

/** Drops the edits for the profile as stored now (read again: another window may have saved since the conflict). */
async function loadSavedProfile(): Promise<void> {
  if (state.busy) {
    return;
  }
  setBusy(true);
  const sent = protectedGen;
  let response: GetProfileResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "get-profile" })) as GetProfileResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    // The edits stay, as on any lock; the unlock brings the stored profile back beside them.
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    return;
  }
  if (!response) {
    showStatus(el.profileStatus, "Couldn’t load the saved profile. Reload the extension and try again.", "error");
    focusStatus(el.profileStatus);
    return;
  }
  adoptProfile(normalizeProfile(response.profile));
  state = profileClean(state);
  renderProfile();
  renderOffer();
  el.profileStatus.hidden = true;
  el.saveProfileButton.focus();
}

// ---- Following writes made elsewhere --------------------------------------------------

/** A documents reload waiting for an edit in the list (a description being typed) to finish. */
let documentsStale = false;

platform.onStorageChanged([PROFILE_KEY, DOCUMENTS_KEY], (changes) => {
  if (!booted || vaultState === "locked") {
    // Boot reads both; while locked nothing protected is shown, and the unlock reads both.
    return;
  }
  if (changes.some((change) => change.key === PROFILE_KEY)) {
    void followProfile();
  }
  if (changes.some((change) => change.key === DOCUMENTS_KEY)) {
    void followDocuments();
  }
});

/**
 * The stored profile changed: another panel, an import, Save answers, or
 * this panel's own write. A clean editor shows it; a dirty one keeps its
 * edits and says so, since the save lays them onto it (see profile-sync.ts).
 */
async function followProfile(): Promise<void> {
  const sent = protectedGen;
  const writesAtSend = { sent: profileWrites, pending: profileWritesPending };
  const response = (await platform.sendMessage({ type: "get-profile" }).catch(() => undefined)) as GetProfileResponse | LockedResponse | undefined;
  if (!response || isLocked(response) || !answerApplies(sent, protectedGen, vaultState)) {
    // A lock is the vault watcher's to follow.
    return;
  }
  if (!reloadOwnsProfile(writesAtSend, { sent: profileWrites, pending: profileWritesPending })) {
    // A write of this panel's own answers for the profile itself; this read may predate it.
    return;
  }
  const stored = normalizeProfile(response.profile);
  switch (followStoredProfile(profileBase, stored, state.profileDirty)) {
    case "none":
      return;
    case "reload":
      adoptProfile(stored);
      state = profileClean(state);
      renderProfile();
      renderOffer();
      return;
    case "note":
      showStatus(el.profileStatus, CHANGED_ELSEWHERE);
      return;
  }
}

/** The stored documents changed: shown again, unless what is shown is the same, or a description is being typed. */
async function followDocuments(): Promise<void> {
  if (el.documentList.contains(document.activeElement)) {
    documentsStale = true;
    return;
  }
  documentsStale = false;
  const sent = protectedGen;
  const response = (await platform.sendMessage({ type: "list-documents" }).catch(() => undefined)) as ListDocumentsResponse | LockedResponse | undefined;
  if (!response || isLocked(response) || !answerApplies(sent, protectedGen, vaultState)) {
    return;
  }
  const next = normalizeDocuments(response.documents);
  if (JSON.stringify(next) === JSON.stringify(documents)) {
    return;
  }
  documents = next;
  renderDocuments();
  renderOffer();
}

el.documentList.addEventListener("focusout", (event) => {
  // Once focus leaves the list, the edit has been committed (change fires first): follow what changed meanwhile.
  if (documentsStale && !el.documentList.contains(event.relatedTarget as Node | null)) {
    void followDocuments();
  }
});

// ---- Backup and import --------------------------------------------------------------

el.exportIntro.textContent = EXPORT_INTRO;
el.importPassphraseHint.textContent = IMPORT_PASSPHRASE_HINT;
el.importFileInput.accept = IMPORT_ACCEPT;

const EXPORT_FORM: PassphraseForm = { error: el.exportError, fields: { passphrase: el.exportPassphrase, again: el.exportAgain } };
const IMPORT_FORM: PassphraseForm = { error: el.importError, fields: { passphrase: el.importPassphrase } };
for (const form of [EXPORT_FORM, IMPORT_FORM]) {
  for (const input of Object.values(form.fields)) {
    input.addEventListener("input", () => clearFieldError(form));
  }
}

el.exportButton.addEventListener("click", () => (el.exportForm.hidden ? openExport() : closeExport()));
el.exportCancel.addEventListener("click", () => {
  closeExport();
  el.exportButton.focus();
});
el.exportDocuments.addEventListener("change", renderExportForm);
el.exportProtect.addEventListener("change", renderExportForm);
el.exportForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void runExport();
});
el.importButton.addEventListener("click", () => chooseImport());
el.importFileInput.addEventListener("change", () => {
  const [file] = el.importFileInput.files ?? [];
  // Reset first, so picking the same file again fires change.
  el.importFileInput.value = "";
  if (file) {
    void readImportFile(file);
  }
});
el.importPassphraseForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (el.importPassphrase.value === "") {
    showFieldError(IMPORT_FORM, "passphrase", ENTER_PASSPHRASE);
    return;
  }
  void runReadImport(el.importPassphrase.value);
});
el.importPassphraseCancel.addEventListener("click", () => {
  dropImportFile();
  el.importButton.focus();
});
// Escape is each card's Cancel (focus back to the button that opened it), and does nothing while Cancel can't be pressed.
for (const [form, cancel] of [
  [el.exportForm, el.exportCancel],
  [el.importPassphraseForm, el.importPassphraseCancel],
] as const) {
  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing && !cancel.disabled) {
      event.preventDefault();
      cancel.click();
    }
  });
}

function clearPassphrases(form: PassphraseForm): void {
  for (const input of Object.values(form.fields)) {
    input.value = "";
  }
  clearFieldError(form);
}

/** Starts a transfer, or says on the transfer line why it waits (unsaved editor changes); a busy click is ignored. */
function startTransfer(operation: "export" | "read-import" | "apply-import"): boolean {
  const verdict = canStart(state, operation);
  if (verdict.ok) {
    return true;
  }
  if (verdict.reason === "profile-unsaved") {
    showStatus(el.transferStatus, unsavedText(operation), "error");
    focusStatus(el.transferStatus);
  }
  return false;
}

/** The export form, fresh: documents off, protection on when the profile is encrypted, no passphrase. */
function openExport(): void {
  dropImportFile();
  el.transferStatus.hidden = true;
  el.exportDocuments.checked = false;
  el.exportProtect.checked = protectByDefault(vaultState);
  clearPassphrases(EXPORT_FORM);
  el.exportForm.hidden = false;
  el.exportButton.setAttribute("aria-expanded", "true");
  renderExportForm();
  el.exportDocuments.focus();
}

function closeExport(): void {
  clearPassphrases(EXPORT_FORM);
  el.exportForm.hidden = true;
  el.exportButton.setAttribute("aria-expanded", "false");
}

function renderExportForm(): void {
  const view = exportFormView({ protect: el.exportProtect.checked, includeDocuments: el.exportDocuments.checked });
  el.exportPassphraseFields.hidden = !view.showPassphrase;
  el.exportWarning.hidden = view.warning === null;
  el.exportWarning.textContent = view.warning ?? "";
  if (!view.showPassphrase) {
    clearPassphrases(EXPORT_FORM);
  }
}

/** Saves the file through the page's own download: a Blob and an <a download>, so no downloads permission is needed. */
function saveFile(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has taken the file long before this.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function runExport(): Promise<void> {
  const protect = el.exportProtect.checked;
  const passphrase = el.exportPassphrase.value;
  const problem = exportProblem(protect, passphrase, el.exportAgain.value);
  if (problem) {
    showFieldError(EXPORT_FORM, problem.field, problem.message);
    return;
  }
  if (!startTransfer("export")) {
    return;
  }
  const includeDocuments = el.exportDocuments.checked;
  // Emptied as it is sent: the passphrase is kept nowhere, not even in its field.
  clearPassphrases(EXPORT_FORM);
  setBusy(true);
  showStatus(el.transferStatus, EXPORTING);
  const sent = protectedGen;
  let response: ExportProfileResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "export-profile", includeDocuments, ...(protect ? { passphrase } : {}) })) as ExportProfileResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    // Only while still locked: another panel may have erased or unlocked since this was sent.
    if (vaultState === "locked") {
      showStatus(el.transferStatus, RETRY_AFTER_UNLOCK, "error");
    }
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this file is of data no longer on screen.
    return;
  }
  if (!response) {
    showStatus(el.transferStatus, NO_BACKGROUND, "error");
    focusStatus(el.transferStatus);
    return;
  }
  if (!response.ok) {
    const field = exportErrorField(response.error);
    if (field) {
      el.transferStatus.hidden = true;
      showFieldError(EXPORT_FORM, field, response.message);
    } else {
      showStatus(el.transferStatus, response.message, "error");
      focusStatus(el.transferStatus);
    }
    return;
  }
  saveFile(response.fileName, response.text);
  closeExport();
  // A document left out is worth the warning color: the file is not the whole backup it was asked for.
  showStatus(el.transferStatus, exportDoneText(response.fileName, protect, response.leftOut ?? 0), (response.leftOut ?? 0) > 0 ? "error" : "ok");
  el.exportButton.focus();
}

function chooseImport(): void {
  closeExport();
  dropImportFile();
  el.transferStatus.hidden = true;
  // Said before the picker opens, not after a file was chosen for nothing.
  if (startTransfer("read-import")) {
    el.importFileInput.click();
  }
}

async function readImportFile(file: File): Promise<void> {
  const problem = importFileProblem(file.size);
  if (problem) {
    showStatus(el.transferStatus, problem, "error");
    focusStatus(el.transferStatus);
    return;
  }
  let content: string;
  try {
    content = await file.text();
  } catch (error) {
    showStatus(el.transferStatus, `Couldn’t read the file (${error instanceof Error ? error.message : String(error)}).`, "error");
    focusStatus(el.transferStatus);
    return;
  }
  importFile = { text: content, name: file.name };
  await runReadImport(undefined);
}

function openImportPassphrase(): void {
  el.importPassphraseForm.hidden = false;
  clearFieldError(IMPORT_FORM);
  el.importPassphrase.focus();
  // The whole card, Open included, not only the field.
  el.importPassphraseForm.scrollIntoView({ block: "nearest" });
}

/** Forgets the picked file and any passphrase typed for it. */
function dropImportFile(): void {
  importFile = null;
  clearPassphrases(IMPORT_FORM);
  el.importPassphraseForm.hidden = true;
}

/** Sends the picked file for review; a protected backup asks for its passphrase first. Nothing is written. */
async function runReadImport(passphrase: string | undefined): Promise<void> {
  const file = importFile;
  if (!file) {
    return;
  }
  const verdict = canStart(state, "read-import");
  if (!verdict.ok) {
    const asked = !el.importPassphraseForm.hidden;
    if (verdict.reason === "busy" && asked) {
      // Another task is running: the card, the file, and the passphrase stay for a second Open.
      showStatus(el.transferStatus, busyImportText(true), "error");
      return;
    }
    // The editor took changes while the file was picked or read (or a task was running and there is no card to
    // press again): the file's text, and any passphrase typed for it, go now rather than wait in memory.
    dropImportFile();
    showStatus(el.transferStatus, verdict.reason === "busy" ? busyImportText(false) : unsavedText("read-import"), "error");
    focusStatus(el.transferStatus);
    return;
  }
  // Emptied as it is sent: the passphrase is kept nowhere.
  el.importPassphrase.value = "";
  setBusy(true);
  showStatus(el.transferStatus, READING_FILE);
  const sent = protectedGen;
  let response: ReadImportResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "read-import", text: file.text, fileName: file.name, ...(passphrase !== undefined ? { passphrase } : {}) })) as
      | ReadImportResponse
      | LockedResponse
      | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    // Only while still locked: another panel may have erased or unlocked since this was sent.
    if (vaultState === "locked") {
      showStatus(el.transferStatus, RETRY_AFTER_UNLOCK, "error");
    }
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState) || importFile !== file) {
    // Locked or erased meanwhile, or the user moved on: this proposal is about a profile no longer on screen.
    return;
  }
  if (!response) {
    dropImportFile();
    showStatus(el.transferStatus, NO_BACKGROUND, "error");
    focusStatus(el.transferStatus);
    return;
  }
  if (!response.ok) {
    switch (importErrorPlace(response.error)) {
      case "ask":
        el.transferStatus.hidden = true;
        openImportPassphrase();
        return;
      case "passphrase":
        el.transferStatus.hidden = true;
        openImportPassphrase();
        showFieldError(IMPORT_FORM, "passphrase", response.message);
        el.importPassphraseForm.scrollIntoView({ block: "nearest" });
        return;
      case "status":
        dropImportFile();
        showStatus(el.transferStatus, response.message, "error");
        focusStatus(el.transferStatus);
        return;
    }
  }
  // The proposal carries what it needs; the file and its passphrase go.
  dropImportFile();
  if (response.items.length === 0) {
    showStatus(el.transferStatus, nothingToImportText(response.refused, response.tooLong, response.empty));
    focusStatus(el.transferStatus);
    return;
  }
  importReview = response;
  showStatus(el.transferStatus, importSummary(response.source, response.items, response.refused, response.tooLong));
  renderImportReview();
  el.importReview.querySelector<HTMLInputElement>("input[type=checkbox]")?.focus();
}

/** The review in place of the editor, Save answers' style: ticked rows grouped by section, "add" or "change", and Import. */
function renderImportReview(): void {
  const review = importReview;
  el.importReview.hidden = review === null;
  el.profileForm.hidden = review !== null;
  el.transferActions.hidden = review !== null;
  paintView();
  el.importReview.replaceChildren();
  if (!review) {
    return;
  }
  const intro = document.createElement("p");
  intro.className = "plan-intro";
  intro.textContent = IMPORT_INTRO;
  el.importReview.append(intro);
  for (const group of importGroups(review.items)) {
    const heading = document.createElement("h3");
    heading.className = "import-group";
    heading.textContent = group.label;
    const list = document.createElement("div");
    list.className = "plan-rows";
    for (const row of group.rows) {
      const label = document.createElement("label");
      label.className = "plan-row answer-row import-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.importId = row.id;
      checkbox.addEventListener("change", updateImportButton);
      const name = document.createElement("span");
      name.className = "plan-label";
      name.textContent = row.label;
      name.title = row.label;
      // One line or more, each cut short on its own, each titled with its whole text.
      const value = document.createElement("span");
      value.className = "plan-value";
      const line = (className: string, text: string, title: string, tag: "span" | "del" = "span") => {
        const element = document.createElement(tag);
        element.className = `import-line ${className}`.trim();
        element.textContent = text;
        element.title = title;
        value.append(element);
      };
      if (row.current !== undefined) {
        // A change: what is stored now, struck, on its own line above what would replace it.
        line("import-was", row.current, `Now: ${row.current}`, "del");
      }
      line("", row.value, row.current !== undefined ? `Imported: ${row.full}` : row.full);
      if (row.note !== undefined) {
        line("import-note", row.note, row.note);
      }
      const tag = document.createElement("span");
      tag.className = "plan-tag";
      tag.textContent = row.tag;
      label.append(checkbox, name, value, tag);
      list.append(label);
    }
    el.importReview.append(heading, list);
  }
  const actions = document.createElement("div");
  actions.className = "plan-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "plan-back";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", () => {
    leaveImport();
    el.transferStatus.hidden = true;
    el.importButton.focus();
  });
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "primary";
  confirm.id = "import-confirm";
  confirm.addEventListener("click", () => void runApplyImport());
  actions.append(cancel, confirm);
  el.importReview.append(actions);
  updateImportButton();
}

/** The ticked items, in the proposal's order. */
function chosenImportItems(): ImportItem[] {
  if (!importReview) {
    return [];
  }
  const ticked = new Set<string>();
  for (const box of el.importReview.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-import-id]")) {
    if (box.checked) {
      ticked.add(box.dataset.importId!);
    }
  }
  return importReview.items.filter((item) => ticked.has(item.id));
}

function updateImportButton(): void {
  const button = document.getElementById("import-confirm") as HTMLButtonElement | null;
  if (!button) {
    return;
  }
  const count = chosenImportItems().length;
  button.textContent = importButtonText(count);
  button.dataset.idle = String(count === 0);
  button.disabled = actionDisabled(state, count === 0);
}

/** Drops the review and shows the editor again; nothing was written. */
function leaveImport(): void {
  importReview = null;
  renderImportReview();
}

/** Forgets everything the transfer holds: the forms, any passphrase typed, the picked file, the review, and its status line. */
function resetTransfer(): void {
  closeExport();
  dropImportFile();
  leaveImport();
  el.transferStatus.hidden = true;
}

async function runApplyImport(): Promise<void> {
  const review = importReview;
  const chosen = chosenImportItems();
  // Checked again here, not only at the read: the editor may have been left with changes before the review opened.
  if (!review || chosen.length === 0 || !startTransfer("apply-import")) {
    return;
  }
  const button = document.getElementById("import-confirm") as HTMLButtonElement | null;
  if (button) {
    button.textContent = IMPORTING;
  }
  setBusy(true);
  const sent = protectedGen;
  let response: ApplyImportResponse | LockedResponse | undefined;
  try {
    response = (await writingProfile(platform.sendMessage({ type: "apply-import", chosen }))) as ApplyImportResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  if (isLocked(response)) {
    meetLock(sent);
    // Only while still locked: another panel may have erased or unlocked since this was sent.
    if (vaultState === "locked") {
      showStatus(el.transferStatus, RETRY_AFTER_UNLOCK, "error");
    }
    return;
  }
  if (response?.ok && response.lockedAfterProfile) {
    // The profile was merged, then the extension locked: meet the lock (which
    // drops the review), say what landed, and let the unlock read it back.
    meetLock(sent);
    if (vaultState === "locked") {
      showStatus(el.transferStatus, appliedStatus(response).text, "error");
    }
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState) || importReview !== review) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response || !response.ok) {
    showStatus(el.transferStatus, response ? response.message : "Couldn’t import. Reload the extension and try again.", "error");
    updateImportButton();
    focusStatus(el.transferStatus);
    return;
  }
  // What was stored is the profile now; the editor had no unsaved changes (checked at the read and here).
  adoptProfile(normalizeProfile(response.profile));
  state = profileClean(state);
  renderProfile();
  if (response.documents) {
    // Absent when the stored list could not be read back: what is shown stays.
    documents = normalizeDocuments(response.documents);
    renderDocuments();
  }
  // Whatever the documents did, the profile changed: the encryption offer and the fill view's empty sentence follow it.
  renderOffer();
  leaveImport();
  const status = appliedStatus(response);
  showStatus(el.transferStatus, status.text, status.tone);
  focusStatus(el.transferStatus);
}

// ---- Documents view -----------------------------------------------------------------

el.documentsIntro.textContent = DOCUMENTS_INTRO;
el.addDocumentButton.addEventListener("click", () => el.documentFileInput.click());
el.documentFileInput.addEventListener("change", () => {
  const [file] = el.documentFileInput.files ?? [];
  // Reset first, so picking the same file again after a removal fires change.
  el.documentFileInput.value = "";
  if (file) {
    void addDocument(file);
  }
});

function renderDocuments(): void {
  // Whether there is anything to encrypt may have just changed (a first document, the last one gone).
  renderOffer();
  el.documentList.replaceChildren();
  const cards = documentCards(documents);
  if (cards.length === 0) {
    const empty = document.createElement("p");
    empty.className = "documents-empty";
    empty.textContent = DOCUMENTS_EMPTY;
    el.documentList.append(empty);
    return;
  }
  for (const card of cards) {
    const box = document.createElement("div");
    box.className = "card document-card";

    const head = document.createElement("div");
    head.className = "entry-head";
    const kind = document.createElement("span");
    kind.className = "document-kind";
    kind.textContent = card.kindLabel;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "entry-remove";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => void removeDocument(card.id, card.fileName));
    head.append(kind, remove);

    const name = document.createElement("p");
    name.className = "document-name";
    name.textContent = card.fileName;
    const facts = document.createElement("p");
    facts.className = "document-facts";
    facts.textContent = card.facts;

    const kindField = document.createElement("label");
    kindField.className = "field";
    const kindLabel = document.createElement("span");
    kindLabel.className = "field-label";
    kindLabel.textContent = "Kind";
    const select = document.createElement("select");
    for (const option of KIND_OPTIONS) {
      const element = document.createElement("option");
      element.value = option.value;
      element.textContent = option.label;
      select.append(element);
    }
    select.value = card.kind;
    select.addEventListener("change", () => void updateDocument(card.id, select.value as DocumentKind, descriptionInput.value));
    kindField.append(kindLabel, select);

    const descriptionField = document.createElement("label");
    descriptionField.className = "field";
    const descriptionLabel = document.createElement("span");
    descriptionLabel.className = "field-label";
    descriptionLabel.textContent = "Description";
    const descriptionInput = document.createElement("input");
    descriptionInput.type = "text";
    descriptionInput.value = card.description;
    descriptionInput.placeholder = DESCRIPTION_PLACEHOLDER;
    descriptionInput.autocomplete = "off";
    descriptionInput.addEventListener("change", () => void updateDocument(card.id, select.value as DocumentKind, descriptionInput.value));
    descriptionField.append(descriptionLabel, descriptionInput);

    box.append(head, name, facts, kindField, descriptionField);
    el.documentList.append(box);
  }
}

/** The file's bytes as base64: what an extension message can carry. */
function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

async function addDocument(file: File): Promise<void> {
  const error = fileError(file.size);
  if (error) {
    showStatus(el.documentsStatus, error, "error");
    return;
  }
  showStatus(el.documentsStatus, `Adding ${file.name}…`);
  el.addDocumentButton.disabled = true;
  try {
    const sent = protectedGen;
    const data = await encodeFile(file);
    const response = (await platform.sendMessage({
      type: "add-document",
      document: { kind: guessDocumentKind(file.name, file.type), description: "", fileName: file.name, mimeType: file.type, data },
    })) as AddDocumentResponse | LockedResponse | undefined;
    if (isLocked(response)) {
      meetLock(sent);
      showStatus(el.documentsStatus, RETRY_AFTER_UNLOCK, "error");
      return;
    }
    if (!answerApplies(sent, protectedGen, vaultState)) {
      return;
    }
    if (!response) {
      showStatus(el.documentsStatus, "Couldn’t save. Reload the extension and try again.", "error");
      return;
    }
    if (!response.ok) {
      showStatus(el.documentsStatus, response.message, "error");
      return;
    }
    documents = response.documents;
    renderDocuments();
    showStatus(el.documentsStatus, addedText(file.name), "ok");
  } catch (error) {
    showStatus(el.documentsStatus, `Couldn’t read the file (${error instanceof Error ? error.message : String(error)}).`, "error");
  } finally {
    el.addDocumentButton.disabled = false;
  }
}

// Document changes go one after another: a failed edit repaints the list
// from storage, and a second edit in flight at that moment would be painted
// over before its answer came back.
let documentChanges: Promise<unknown> = Promise.resolve();

/** A document change's answer, or nothing when the background did not answer at all. */
function changeDocuments(request: object): Promise<ListDocumentsResponse | LockedResponse | undefined> {
  const next = documentChanges.then(
    () => platform.sendMessage(request) as Promise<ListDocumentsResponse | LockedResponse | undefined>,
    () => undefined,
  );
  documentChanges = next.catch(() => undefined);
  return next.catch(() => undefined);
}

/** Whether the user is in the middle of editing a card; a repaint then would pull the control out from under them. */
function editingDocuments(): boolean {
  return el.documentList.contains(document.activeElement);
}

/** After an unanswered change nothing is known: show what is stored, not what was typed. */
async function reloadDocuments(): Promise<void> {
  const sent = protectedGen;
  const response = await changeDocuments({ type: "list-documents" });
  if (isLocked(response)) {
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (response) {
    documents = response.documents;
  }
  renderDocuments();
}

async function updateDocument(id: string, kind: DocumentKind, description: string): Promise<void> {
  const sent = protectedGen;
  const response = await changeDocuments({ type: "update-document", id, kind, description });
  if (isLocked(response)) {
    meetLock(sent);
    showStatus(el.documentsStatus, RETRY_AFTER_UNLOCK, "error");
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    await reloadDocuments();
    showStatus(el.documentsStatus, "Couldn’t save. Reload the extension and try again.", "error");
    return;
  }
  documents = response.documents;
  if (response.error) {
    // The stored state stands; the cards show it again so the failed edit is not mistaken for saved.
    renderDocuments();
    showStatus(el.documentsStatus, response.error, "error");
    return;
  }
  // The list already matches the edit that was just saved, unless an earlier
  // failure repainted it meanwhile; repaint when that cannot interrupt anyone.
  if (!editingDocuments()) {
    renderDocuments();
  }
  showStatus(el.documentsStatus, "Saved.", "ok");
}

async function removeDocument(id: string, fileName: string): Promise<void> {
  const sent = protectedGen;
  const response = await changeDocuments({ type: "remove-document", id });
  if (isLocked(response)) {
    meetLock(sent);
    showStatus(el.documentsStatus, RETRY_AFTER_UNLOCK, "error");
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    await reloadDocuments();
    showStatus(el.documentsStatus, "Couldn’t remove it. Reload the extension and try again.", "error");
    return;
  }
  documents = response.documents;
  renderDocuments();
  if (response.error) {
    showStatus(el.documentsStatus, response.error, "error");
    return;
  }
  showStatus(el.documentsStatus, removedText(fileName), "ok");
}

// ---- Settings view ------------------------------------------------------------------

for (const kind of availableEngines(hasBuiltIn)) {
  const option = document.createElement("option");
  option.value = kind;
  option.textContent = ENGINE_LABELS[kind];
  el.engineSelect.append(option);
}

/** The engine the form showed last, so a switch compares against its default, not the saved engine's. */
let formEngine: EngineKind;

el.engineSelect.addEventListener("change", () => {
  const engine = el.engineSelect.value as EngineKind;
  el.endpointInput.value = endpointAfterSwitch(el.endpointInput.value, formEngine, engine);
  formEngine = engine;
  // A key belongs to the server it was issued by; never carry it to another.
  el.apiKeyInput.value = "";
  renderEngineFields(engine);
});

/** The address, model name, and key belong to a server; the built-in model has a note instead. */
function renderEngineFields(engine: EngineKind): void {
  const server = isServerEngine(engine);
  el.serverSettings.hidden = !server;
  el.engineHint.hidden = server;
  el.apiKeyField.hidden = !acceptsApiKey(engine);
  el.apiKeyHint.textContent =
    engine === "omlx"
      ? "oMLX requires one: copy it from oMLX’s settings. Kept on this device and sent only to the endpoint above."
      : "Only if the server requires one. Kept on this device and sent only to the endpoint above.";
  el.testConnectionButton.textContent = server ? "Test connection" : "Check model";
}

el.testConnectionButton.addEventListener("click", () => void testConnection());
el.saveSettingsButton.addEventListener("click", () => void saveSettings());

function settingsFromForm(): Settings {
  return normalizeSettings(
    {
      engine: el.engineSelect.value,
      endpoint: el.endpointInput.value.trim(),
      model: el.modelInput.value.trim(),
      apiKey: el.apiKeyInput.value.trim(),
      useModel: el.useModelInput.checked,
      overwrite: el.overwriteInput.checked,
      summary: el.summaryInput.checked,
      // Chosen in the Encryption section and saved there on its own.
      autoLockMinutes: settings.autoLockMinutes,
    },
    defaultSettings(hasBuiltIn),
  );
}

function renderSettings(): void {
  el.useModelInput.checked = settings.useModel;
  el.engineSelect.value = settings.engine;
  formEngine = settings.engine;
  el.endpointInput.value = settings.endpoint;
  el.modelInput.value = settings.model;
  el.apiKeyInput.value = settings.apiKey;
  el.overwriteInput.checked = settings.overwrite;
  el.summaryInput.checked = settings.summary;
  renderEngineFields(settings.engine);
}

/** The endpoint matters only for a server engine, and then it must be local. */
function endpointAcceptable(): boolean {
  return !isServerEngine(el.engineSelect.value as EngineKind) || isLocalEndpoint(el.endpointInput.value.trim());
}

async function testConnection(): Promise<void> {
  if (!endpointAcceptable()) {
    showStatus(el.settingsStatus, "The endpoint must be on localhost or 127.0.0.1.", "error");
    return;
  }
  const candidate = settingsFromForm();
  showStatus(el.settingsStatus, isServerEngine(candidate.engine) ? "Testing…" : "Checking…");
  const response = (await platform.sendMessage({ type: "probe-engine", settings: candidate })) as ProbeEngineResponse | undefined;
  const result = response?.status ?? { state: "unreachable" as const };
  showStatus(el.settingsStatus, describeStatusShort(result, candidate.engine), result.state === "ok" ? "ok" : "error");
  el.modelOptions.replaceChildren();
  if (result.state === "ok") {
    for (const model of result.models) {
      const option = document.createElement("option");
      option.value = model;
      el.modelOptions.append(option);
    }
  }
}

async function saveSettings(): Promise<void> {
  if (!endpointAcceptable()) {
    showStatus(el.settingsStatus, "The endpoint must be on localhost or 127.0.0.1.", "error");
    return;
  }
  const response = (await platform.sendMessage({ type: "save-settings", settings: settingsFromForm() })) as
    | GetSettingsResponse
    | undefined;
  if (!response) {
    showStatus(el.settingsStatus, "Couldn’t save. Reload the extension and try again.", "error");
    return;
  }
  settings = response.settings;
  renderSettings();
  showStatus(el.settingsStatus, "Saved.", "ok");
  void probe();
}

function showStatus(target: HTMLElement, text: string, tone?: "ok" | "error"): void {
  target.textContent = text;
  target.hidden = false;
  if (tone) {
    target.dataset.tone = tone;
  } else {
    delete target.dataset.tone;
  }
}

// ---- Encryption ---------------------------------------------------------------------

el.encryptionOfferText.textContent = OFFER_TEXT;
el.unlockIntro.textContent = UNLOCK_INTRO;
el.resetWarning.textContent = RESET_WARNING;
el.encryptionIntro.textContent = ENCRYPTION_INTRO;
el.noRecovery.textContent = NO_RECOVERY;
el.disableHint.textContent = DISABLE_HINT;
el.autoLockHint.textContent = AUTO_LOCK_HINT;

/**
 * The vault's state, as an answer or a check said. Locking forgets what the
 * panel showed of the protected data (the plan, the documents, the sites,
 * and the profile, except unsaved edits, which stay behind the unlock view
 * until unlock or erase); unlocking, an erase, and any change this panel did
 * not make itself load it again (vault-view.ts vaultEffects). Either way the
 * view the user chose comes back, or the unlock view stands in for it.
 */
async function applyVaultState(next: VaultState, { own = true, erasures = vaultErasures }: { own?: boolean; erasures?: number } = {}): Promise<void> {
  // Every state applied counts, whatever its source: a status check sent before it is stale.
  vaultAnswers++;
  if (next !== "unlocked") {
    vaultLocksAt = null;
  }
  const before = vaultState;
  const effects = vaultEffects({ state: before, erasures: vaultErasures }, { state: next, erasures }, own);
  vaultState = next;
  // Never back down: an answer that could not read the count says 0.
  vaultErasures = Math.max(vaultErasures, erasures);
  const changed = before !== next || effects.dropEdits;
  if (changed) {
    // What the encryption lines said was about the state before ("Locked." under "Off.").
    el.encryptionStatus.hidden = true;
    el.unlockStatus.hidden = true;
    for (const form of Object.values(PASSPHRASE_FORMS)) {
      clearFieldError(form);
    }
  }
  if (effects.dropEdits) {
    // Erased: nothing shown may outlive it, the plan's values and unsaved edits included.
    discardProfileEdits();
  }
  if (effects.forget) {
    forgetProtected();
  }
  if (effects.reload) {
    await reloadProtected();
  }
  renderEncryption();
  renderOffer();
  paintView();
  armLockCheck();
  if (changed && focusLost()) {
    // The control that had focus went with the view (an auto-lock, another window): the view now shown takes it.
    focusView();
  }
  if (requestedView === "settings-view" && changed) {
    void loadSites();
  }
}

/**
 * A {locked: true} answer: applied when nothing changed since the request
 * went out; otherwise the status is asked, since the lock it reports may be
 * older than an unlock.
 */
function meetLock(sent: number): void {
  if (sent === protectedGen) {
    void applyVaultState("locked");
  } else {
    void checkVault();
  }
}

/** Whether focus is on nothing, or on a control the last repaint hid. */
function focusLost(): boolean {
  const active = document.activeElement;
  return !(active instanceof HTMLElement) || active === document.body || active.getClientRects().length === 0;
}

/** Focus to the first control of the view now shown, or its heading, or the view itself; never left on the page. */
function focusView(): void {
  const section = byId<HTMLElement>(visibleView(requestedView, vaultState));
  const shown = (element: HTMLElement) => element.getClientRects().length > 0;
  const control = Array.from(section.querySelectorAll<HTMLElement>("button, input, select, textarea, summary")).find(
    (candidate) => shown(candidate) && !(candidate as HTMLButtonElement).disabled,
  );
  const target = control ?? Array.from(section.querySelectorAll<HTMLElement>("h2")).find(shown) ?? section;
  if (!control && !target.hasAttribute("tabindex")) {
    target.tabIndex = -1;
  }
  target.focus();
}

/** Where a vault request moves focus once it succeeded (vault-view.ts decides). */
function moveFocus(target: FocusTarget | null, status: HTMLElement): void {
  switch (target) {
    case "unlock-passphrase":
      el.unlockPassphrase.focus();
      return;
    case "status":
      status.focus();
      return;
    case "view":
      focusView();
      return;
    case null:
      return;
  }
}

/** A vault answer: what it says about the lock and any unfinished change, then its state applied; `own` when this panel asked for the change. */
async function applyVaultStatus(status: VaultStatus, own = true): Promise<void> {
  vaultLocksAt = status.locksAt;
  vaultUnfinished = status.unfinished;
  settings = { ...settings, autoLockMinutes: status.autoLockMinutes };
  await applyVaultState(status.state, { own, erasures: status.erasures });
}

/**
 * The background locks lazily, at the next use after the idle time; the
 * panel asks just after the lock is due, so it forgets what it shows on
 * time even when nothing else is used (vault-view.ts decides when).
 */
function armLockCheck(): void {
  clearTimeout(lockCheck);
  const delay = lockCheckDelay({ state: vaultState, locksAt: vaultLocksAt }, Date.now());
  lockCheck = delay === null ? undefined : setTimeout(() => void checkVault(), delay);
}

/** Asks for the vault's status, which locks it first when it is due, and applies the answer. */
async function checkVault(): Promise<void> {
  const seen = vaultAnswers;
  let response: VaultResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "vault-status" })) as VaultResponse | undefined;
  } catch {
    response = undefined;
  }
  if (!response) {
    // The worker may have stopped mid-way; the next message wakes it, and it finishes what it was doing.
    unansweredChecks++;
    const delay = statusRetryDelay(unansweredChecks);
    if (delay !== null) {
      clearTimeout(lockCheck);
      lockCheck = setTimeout(() => void checkVault(), delay);
    }
    return;
  }
  unansweredChecks = 0;
  if (vaultAnswers !== seen) {
    return;
  }
  // Not this panel's doing: a timer, the panel showing again, or a change made elsewhere.
  await applyVaultStatus(response, false);
}

/**
 * Follows the vault as stored, whoever changes it: another window locking,
 * unlocking, turning off, or erasing, or the background locking or
 * finishing a migration. One check at a time; changes meanwhile ask for one more.
 */
let following = false;
let followAgain = false;

async function followVault(): Promise<void> {
  if (following) {
    followAgain = true;
    return;
  }
  following = true;
  try {
    do {
      followAgain = false;
      await checkVault();
    } while (followAgain);
  } finally {
    following = false;
  }
}

platform.onStorageChanged(VAULT_WATCHED_KEYS, (changes) => {
  if (!vaultChangeMatters(changes)) {
    return;
  }
  if (!booted) {
    // Nothing is painted yet to follow from; boot checks once it has painted.
    followAfterBoot = true;
    return;
  }
  void followVault();
});

// A hidden panel's timers may be throttled past the lock: check again when it shows.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") {
    return;
  }
  if (!booted) {
    followAfterBoot = true;
    return;
  }
  void checkVault();
  void refreshReviewPrompt();
});

platform.onStorageChanged([REVIEW_PROMPT_KEY], () => {
  if (!booted) {
    refreshReviewAfterBoot = true;
    return;
  }
  void refreshReviewPrompt();
});

function forgetProtected(): void {
  protectedGen++;
  // Transient lines about protected data ("Removed cv.pdf.") go with it.
  for (const line of [el.profileStatus, el.documentsStatus, el.sitesStatus]) {
    line.hidden = true;
  }
  clearPageHighlight();
  scan = null;
  capture = null;
  reviewBeforeCapture = undefined;
  filledRefs = new Set();
  writtenValues = new Map();
  lastFillSucceeded = false;
  // A description still on its way belongs to a page that is no longer on screen.
  describeSeq++;
  describedTab = null;
  renderSummary({ kind: "idle" });
  setRunStatus(null);
  // A review holds profile values and document bytes, a picked file and its passphrase too: none outlives the lock.
  resetTransfer();
  documents = [];
  renderDocuments();
  if (!state.profileDirty) {
    adoptProfile(normalizeProfile(undefined));
    renderProfile();
  }
  renderEmpty(false);
  renderSitesLocked();
  renderReviewFooter();
}

/** The profile (unless the editor holds unsaved changes) and the documents, as stored now. */
async function reloadProtected(): Promise<void> {
  const reload = ++reloads;
  const sent = protectedGen;
  const writesAtSend = { sent: profileWrites, pending: profileWritesPending };
  const [profileResponse, documentsResponse] = (await Promise.all([
    platform.sendMessage({ type: "get-profile" }).catch(() => undefined),
    platform.sendMessage({ type: "list-documents" }).catch(() => undefined),
  ])) as [GetProfileResponse | LockedResponse | undefined, ListDocumentsResponse | LockedResponse | undefined];
  if (reload !== reloads || sent !== protectedGen) {
    // Another reload, a lock, or an erase came since: it owns what is on screen.
    return;
  }
  if (isLocked(profileResponse) || isLocked(documentsResponse)) {
    vaultState = "locked";
    vaultLocksAt = null;
    forgetProtected();
    return;
  }
  // A profile write sent before or during this read answers for the profile itself; this read may predate it.
  const profileCurrent = reloadOwnsProfile(writesAtSend, { sent: profileWrites, pending: profileWritesPending });
  if (profileResponse && profileCurrent && !state.profileDirty) {
    adoptProfile(normalizeProfile(profileResponse.profile));
    state = profileClean(state);
    renderProfile();
  }
  if (documentsResponse) {
    documents = normalizeDocuments(documentsResponse.documents);
    renderDocuments();
  }
}

function renderEncryption(): void {
  const view = encryptionView({ state: vaultState, autoLockMinutes: settings.autoLockMinutes, unfinished: vaultUnfinished });
  el.encryptionState.textContent = view.status;
  el.enableForm.hidden = !view.turnOn;
  el.encryptionManage.hidden = !view.manage;
  el.lockActions.hidden = !view.lockNow;
  el.autoLockSelect.replaceChildren();
  for (const choice of autoLockChoices()) {
    const option = document.createElement("option");
    option.value = String(choice.value);
    option.textContent = choice.label;
    el.autoLockSelect.append(option);
  }
  el.autoLockSelect.value = String(settings.autoLockMinutes);
}

function renderOffer(): void {
  // Whatever changed whether anything is stored changes how the fill view's empty state reads, too.
  paintEmptyText();
  el.encryptionOffer.hidden = !offerEncryption({ state: vaultState, hasData: !isProfileEmpty(profile) || documents.length > 0, dismissed: offerDismissed });
}

el.offerOpenButton.addEventListener("click", () => {
  showView("settings-view");
  el.enablePassphrase.focus();
});
el.offerDismissButton.addEventListener("click", () => {
  offerDismissed = true;
  void platform.setSetting(OFFER_DISMISSED_KEY, true);
  renderOffer();
  el.profileForm.querySelector<HTMLElement>("input, textarea")?.focus();
});

/** A form's passphrase fields by their part, and the line under them that says what is wrong. */
interface PassphraseForm {
  error: HTMLElement;
  fields: Partial<Record<PassphraseField, HTMLInputElement>>;
}

const PASSPHRASE_FORMS: Partial<Record<VaultAction, PassphraseForm>> = {
  unlock: { error: el.unlockError, fields: { passphrase: el.unlockPassphrase } },
  enable: { error: el.enableError, fields: { passphrase: el.enablePassphrase, again: el.enableAgain } },
  change: { error: el.changeError, fields: { current: el.changeCurrent, next: el.changeNext, again: el.changeAgain } },
  disable: { error: el.disableError, fields: { passphrase: el.disablePassphrase } },
};

for (const form of Object.values(PASSPHRASE_FORMS)) {
  for (const input of Object.values(form.fields)) {
    // Typing again answers the error; it goes until the next attempt.
    input.addEventListener("input", () => clearFieldError(form));
  }
}

/** An error beside the field at fault: marked invalid, linked to the message, focused, and the message in view. */
function showFieldError(form: PassphraseForm, field: PassphraseField, message: string): void {
  const input = form.fields[field];
  if (!input) {
    return;
  }
  clearFieldError(form);
  form.error.textContent = message;
  form.error.hidden = false;
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-describedby", form.error.id);
  input.focus();
  form.error.scrollIntoView({ block: "nearest" });
}

function clearFieldError(form: PassphraseForm): void {
  form.error.hidden = true;
  for (const input of Object.values(form.fields)) {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  }
}

/**
 * One encryption request: the working text where the user is looking, the
 * status the answer reports applied, then what happened: a passphrase error
 * beside its field, anything else on the status line. Every passphrase
 * field is emptied afterwards, whatever the answer. With no answer at all,
 * the status is asked again, so the panel shows what the background did.
 */
async function runVault(action: VaultAction, message: object, target: HTMLElement, onDone?: () => void): Promise<VaultResponse | undefined> {
  if (!start("vault")) {
    return undefined;
  }
  const form = PASSPHRASE_FORMS[action];
  if (form) {
    clearFieldError(form);
  }
  setBusy(true);
  showStatus(target, vaultWorkingText(action));
  let response: VaultResponse | undefined;
  try {
    response = (await platform.sendMessage(message)) as VaultResponse | undefined;
  } catch {
    response = undefined;
  } finally {
    setBusy(false);
  }
  for (const input of [el.unlockPassphrase, el.enablePassphrase, el.enableAgain, el.changeCurrent, el.changeNext, el.changeAgain, el.disablePassphrase]) {
    input.value = "";
  }
  if (!response) {
    showStatus(target, NO_BACKGROUND, "error");
    focusStatus(target);
    // A worker stopped mid-way finishes at the next message: ask, and show what it did.
    void checkVault();
    return undefined;
  }
  // An erase among them drops unsaved profile edits: its answer carries one more erase.
  await applyVaultStatus(response);
  if (!response.ok) {
    const field = form ? fieldAtFault(action, response.error) : null;
    if (form && field) {
      target.hidden = true;
      showFieldError(form, field, vaultErrorText(response));
    } else {
      showStatus(target, vaultErrorText(response), "error");
      focusStatus(target);
    }
    return response;
  }
  showStatus(target, vaultDoneText(action), "ok");
  onDone?.();
  moveFocus(focusAfter(action, visibleView(requestedView, vaultState)), target);
  return response;
}

/** Focus to a status line that says what went wrong (it takes focus: tabindex -1), in view; never left on the page. */
function focusStatus(line: HTMLElement): void {
  if (line.getClientRects().length > 0) {
    line.focus();
    line.scrollIntoView({ block: "nearest" });
  }
}

/** The editor back to an empty, saved profile, unsaved changes and any "save again" note dropped. */
function discardProfileEdits(): void {
  adoptProfile(normalizeProfile(undefined));
  state = profileClean(state);
  renderProfile();
  el.profileStatus.hidden = true;
}

/** A field that must not be empty: says so beside it, and it takes focus. */
function required(action: VaultAction, field: PassphraseField): boolean {
  const form = PASSPHRASE_FORMS[action];
  const input = form?.fields[field];
  if (!form || !input || input.value !== "") {
    return true;
  }
  showFieldError(form, field, ENTER_PASSPHRASE);
  return false;
}

el.unlockForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void unlock();
});

async function unlock(): Promise<void> {
  if (!required("unlock", "passphrase")) {
    return;
  }
  const response = await runVault("unlock", { type: "vault-unlock", passphrase: el.unlockPassphrase.value }, el.unlockStatus);
  if (response?.ok) {
    // The view the user chose is back, with focus; the status line stays behind on the hidden unlock view.
    el.unlockStatus.hidden = true;
  }
}

el.resetConfirm.addEventListener("input", () => {
  el.resetButton.disabled = state.busy || !resetConfirmed(el.resetConfirm.value);
});
el.resetButton.addEventListener("click", () => void reset());

async function reset(): Promise<void> {
  if (!resetConfirmed(el.resetConfirm.value)) {
    return;
  }
  await runVault("reset", { type: "vault-reset" }, el.unlockStatus, () => {
    el.resetConfirm.value = "";
    el.resetButton.disabled = true;
    el.resetDetails.open = false;
    el.unlockStatus.hidden = true;
    // Nothing is stored now: the profile is where to start again, and focus goes there.
    showView("profile-view");
    showStatus(el.profileStatus, vaultDoneText("reset"), "ok");
  });
}

el.enableForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void enable();
});

async function enable(): Promise<void> {
  const problem = passphraseProblem(el.enablePassphrase.value, el.enableAgain.value);
  if (problem) {
    el.encryptionStatus.hidden = true;
    showFieldError(PASSPHRASE_FORMS.enable!, problem.field, problem.message);
    return;
  }
  const response = await runVault("enable", { type: "vault-enable", passphrase: el.enablePassphrase.value }, el.encryptionStatus);
  if (response?.ok) {
    el.lockButton.focus();
  }
}

el.lockButton.addEventListener("click", () => void runVault("lock", { type: "vault-lock" }, el.encryptionStatus));

el.changeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void change();
});

async function change(): Promise<void> {
  if (!required("change", "current")) {
    return;
  }
  const problem = passphraseProblem(el.changeNext.value, el.changeAgain.value);
  if (problem) {
    el.encryptionStatus.hidden = true;
    // The first of the two is the new passphrase here.
    showFieldError(PASSPHRASE_FORMS.change!, problem.field === "passphrase" ? "next" : problem.field, problem.message);
    return;
  }
  const response = await runVault("change", { type: "vault-change", current: el.changeCurrent.value, next: el.changeNext.value }, el.encryptionStatus);
  if (response?.ok) {
    // Focus is on the status line, outside the folded part.
    el.changeForm.closest("details")?.removeAttribute("open");
  }
}

el.disableForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void disable();
});

async function disable(): Promise<void> {
  if (!required("disable", "passphrase")) {
    return;
  }
  const response = await runVault("disable", { type: "vault-disable", passphrase: el.disablePassphrase.value }, el.encryptionStatus);
  if (response?.ok) {
    el.disableForm.closest("details")?.removeAttribute("open");
    el.enablePassphrase.focus();
  }
}

/**
 * Saved on its own request, so unsaved edits to the model settings above
 * are neither saved nor lost, and save-settings never carries it: a panel
 * holding an old copy cannot undo a change made in another window.
 */
el.autoLockSelect.addEventListener("change", () => void saveAutoLock(Number(el.autoLockSelect.value)));

async function saveAutoLock(minutes: number): Promise<void> {
  let response: VaultResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "set-auto-lock", minutes })) as VaultResponse | undefined;
  } catch {
    response = undefined;
  }
  if (!response) {
    renderEncryption();
    showStatus(el.encryptionStatus, NO_BACKGROUND, "error");
    return;
  }
  await applyVaultStatus(response);
  if (!response.ok) {
    showStatus(el.encryptionStatus, vaultErrorText(response), "error");
    return;
  }
  showStatus(el.encryptionStatus, "Saved.", "ok");
}

// ---- Remembered fields --------------------------------------------------------------

el.sitesIntro.textContent = SITES_INTRO;
el.forgetAllSitesButton.addEventListener("click", () => void forgetSites());

const NO_BACKGROUND = "The extension’s background didn’t answer. Reload the extension and try again.";

async function loadSites(): Promise<void> {
  const sent = protectedGen;
  let response: SiteMappingsResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage({ type: "list-site-mappings" })) as SiteMappingsResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  }
  if (isLocked(response)) {
    // Settings stays open while locked; only the sites wait for the passphrase.
    renderSitesLocked();
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    showStatus(el.sitesStatus, NO_BACKGROUND, "error");
    return;
  }
  renderSites(response.sites);
}

function renderSitesLocked(): void {
  const item = document.createElement("li");
  item.className = "site-empty";
  item.textContent = SITES_LOCKED;
  el.sitesList.replaceChildren(item);
  el.forgetAllSitesButton.disabled = true;
  el.sitesStatus.hidden = true;
}

function renderSites(sites: SiteSummary[]): void {
  const rows = siteRows(sites);
  el.sitesList.replaceChildren();
  if (rows.length === 0) {
    const empty = document.createElement("li");
    empty.className = "site-empty";
    empty.textContent = SITES_EMPTY;
    el.sitesList.append(empty);
  }
  for (const row of rows) {
    const item = document.createElement("li");
    item.className = "site-row";
    const host = document.createElement("span");
    host.className = "site-host";
    host.textContent = row.display;
    host.title = row.host;
    const detail = document.createElement("span");
    detail.className = "site-detail";
    detail.textContent = row.detail;
    const forget = document.createElement("button");
    forget.type = "button";
    forget.textContent = "Forget";
    forget.setAttribute("aria-label", row.forgetLabel);
    forget.addEventListener("click", () => void forgetSites(row.host));
    item.append(host, detail, forget);
    el.sitesList.append(item);
  }
  el.forgetAllSitesButton.disabled = rows.length === 0;
}

/** Forgets one site's remembered fields, or every site's. */
async function forgetSites(host?: string): Promise<void> {
  const request = host === undefined ? { type: "clear-site-mappings" } : { type: "clear-site-mappings", host };
  const sent = protectedGen;
  let response: SiteMappingsResponse | LockedResponse | undefined;
  try {
    response = (await platform.sendMessage(request)) as SiteMappingsResponse | LockedResponse | undefined;
  } catch {
    response = undefined;
  }
  if (isLocked(response)) {
    renderSitesLocked();
    meetLock(sent);
    return;
  }
  if (!answerApplies(sent, protectedGen, vaultState)) {
    // A lock, an erase, or a reload came in between: this answer is about data no longer on screen.
    return;
  }
  if (!response) {
    showStatus(el.sitesStatus, NO_BACKGROUND, "error");
    return;
  }
  // Focus stays in the list: on the Forget button that takes this one's place, else the next control.
  const before = Array.from(el.sitesList.querySelectorAll<HTMLButtonElement>("button"));
  const position = host === undefined ? 0 : before.findIndex((button) => button.getAttribute("aria-label") === `Forget ${host}`);
  renderSites(response.sites);
  showStatus(el.sitesStatus, forgottenText(host), "ok");
  const after = el.sitesList.querySelectorAll<HTMLButtonElement>("button");
  const target = after[Math.min(Math.max(position, 0), after.length - 1)] ?? el.sitesList;
  target.focus();
}

// ---- Store review and settings footers ----------------------------------------------

el.reviewLink.addEventListener("click", () => dismissReview());
el.reviewLink.addEventListener("auxclick", (event) => {
  if (event.button === 1) {
    dismissReview();
  }
});
el.reviewDismiss.addEventListener("click", () => dismissReview());

function renderFootersInit(): void {
  el.reviewCopy.textContent = REVIEW_COPY;
  el.reviewLink.textContent = REVIEW_ACTION_LABEL;
  if (platform.storeReviewUrl) {
    el.reviewLink.href = platform.storeReviewUrl;
  }
  el.reviewIssueLink.textContent = REVIEW_ISSUE_LABEL;
  el.reviewIssueLink.href = ISSUES_URL;
  el.reviewDismiss.textContent = REVIEW_DISMISS_LABEL;

  const model = settingsFooterModel({
    version: platform.version,
    storeReviewUrl: platform.storeReviewUrl,
    issuesUrl: ISSUES_URL,
  });
  const nodes: Node[] = [];
  if (model.version) {
    const ver = document.createElement("span");
    ver.className = "settings-footer-version";
    ver.textContent = model.version;
    nodes.push(ver);
  }
  for (const link of model.links) {
    if (nodes.length > 0) {
      const sep = document.createElement("span");
      sep.className = "settings-footer-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      nodes.push(sep);
    }
    const anchor = document.createElement("a");
    anchor.className = "text-link";
    anchor.href = link.href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.textContent = link.label;
    if (link.kind === "review") {
      anchor.addEventListener("click", () => dismissReview());
      anchor.addEventListener("auxclick", (event) => {
        if (event.button === 1) {
          dismissReview();
        }
      });
    }
    nodes.push(anchor);
  }
  el.settingsFooter.replaceChildren(...nodes);
}

async function refreshReviewPrompt(): Promise<void> {
  if (!platform.storeReviewUrl) {
    return;
  }
  const seq = ++reviewSeq;
  try {
    const response = (await platform.sendMessage({ type: "get-review-prompt" })) as GetReviewPromptResponse | undefined;
    if (seq !== reviewSeq || !response) {
      return;
    }
    reviewState = reviewDismissed ? { ...response.state, dismissed: true } : response.state;
    renderReviewFooter();
  } catch {
    // Review state is optional; leave the footer hidden if unavailable.
  }
}

function dismissReview(): void {
  if (!platform.storeReviewUrl) {
    return;
  }
  // If focus is inside the fill view's review footer (either Dismiss or Leave a review),
  // move it before hiding so focus never drops to document.body.
  const wasFocused = el.reviewFooter.contains(document.activeElement);
  reviewDismissed = true;
  const seq = ++reviewSeq;
  if (reviewState) {
    reviewState = { ...reviewState, dismissed: true };
  }
  renderReviewFooter();
  if (wasFocused) {
    const target = !el.scanButton.disabled ? el.scanButton : el.tabs[0];
    target?.focus();
  }
  void platform.sendMessage({ type: "dismiss-review-prompt" }).then(
    (response) => {
      if (seq === reviewSeq && response) {
        reviewState = { ...(response as GetReviewPromptResponse).state, dismissed: true };
        renderReviewFooter();
      }
    },
    () => {},
  );
}

function renderReviewFooter(): void {
  el.reviewFooter.hidden = !reviewBannerVisible({
    state: reviewState,
    storeReviewUrl: platform.storeReviewUrl,
    fillSucceeded: lastFillSucceeded && scan !== null && capture === null,
    busy: state.busy,
    locked: vaultState === "locked",
    now: Date.now(),
  });
}

async function boot(): Promise<void> {
  const seen = vaultAnswers;
  const reviewBootSeq = ++reviewSeq;
  const [settingsResponse, vaultResponse, profileResponse, documentsResponse, open, dismissed, reviewResponse] = (await Promise.all([
    // A worker stopped mid-reply rejects: boot still paints (with defaults) and follows the vault after.
    platform.sendMessage({ type: "get-settings" }).catch(() => undefined),
    platform.sendMessage({ type: "vault-status" }).catch(() => undefined),
    platform.sendMessage({ type: "get-profile" }).catch(() => undefined),
    platform.sendMessage({ type: "list-documents" }).catch(() => undefined),
    platform.getSetting(SUMMARY_OPEN_KEY, true).catch(() => true),
    platform.getSetting(OFFER_DISMISSED_KEY, false).catch(() => false),
    platform.storeReviewUrl ? platform.sendMessage({ type: "get-review-prompt" }).catch(() => undefined) : Promise.resolve(undefined),
  ])) as [
    GetSettingsResponse | undefined,
    VaultResponse | undefined,
    GetProfileResponse | LockedResponse | undefined,
    ListDocumentsResponse | LockedResponse | undefined,
    unknown,
    unknown,
    GetReviewPromptResponse | undefined,
  ];
  settings = normalizeSettings(settingsResponse?.settings, defaultSettings(hasBuiltIn));
  // A protected answer that says locked outranks a status read a moment before the auto-lock struck.
  const locked = isLocked(profileResponse) || isLocked(documentsResponse);
  vaultState = locked ? "locked" : (vaultResponse?.state ?? "off");
  vaultLocksAt = vaultResponse?.locksAt ?? null;
  vaultUnfinished = vaultResponse?.unfinished ?? null;
  vaultErasures = vaultResponse?.erasures ?? 0;
  adoptProfile(normalizeProfile(isLocked(profileResponse) ? undefined : profileResponse?.profile));
  state = profileClean(state);
  documents = normalizeDocuments(isLocked(documentsResponse) ? undefined : documentsResponse?.documents);
  summaryOpen = open !== false;
  offerDismissed = dismissed === true;
  if (reviewBootSeq === reviewSeq && reviewResponse) {
    reviewState = reviewDismissed ? { ...reviewResponse.state, dismissed: true } : reviewResponse.state;
  }
  renderFootersInit();
  renderSettings();
  renderProfile();
  renderDocuments();
  renderEncryption();
  renderOffer();
  paintView();
  armLockCheck();
  booted = true;
  if (vaultAnswers !== seen || followAfterBoot) {
    // The vault changed while the panel was loading, and what was just painted may predate it.
    followAfterBoot = false;
    void followVault();
  }
  if (refreshReviewAfterBoot) {
    refreshReviewAfterBoot = false;
    void refreshReviewPrompt();
  }
  await probe();
}

void boot();

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`panel: missing #${id}`);
  }
  return element as T;
}
