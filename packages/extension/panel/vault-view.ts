// Pure view-model for encryption at rest: which view shows while the store
// is locked, the Encryption settings for each state, passphrase checks, the
// auto-lock choices, and every sentence the panel says about it. No DOM, so
// each decision and message is unit tested; main.ts renders and wires.

import { MIN_PASSPHRASE_LENGTH, passphraseAcceptable } from "@offline-autofill/core";
import { AUTO_LOCK_CHOICES } from "../lib/settings";
import type { LockedResponse, VaultErrorCode, VaultMigration, VaultResponse, VaultState, VaultStatus } from "@offline-autofill/shared";

/** The panel's views, by section id. */
export type ViewId = "fill-view" | "profile-view" | "documents-view" | "settings-view" | "unlock-view";

/** The views that show protected data; while locked, the unlock view stands in for them. Settings stays reachable. */
const PROTECTED_VIEWS: ReadonlySet<ViewId> = new Set(["fill-view", "profile-view", "documents-view"]);

/** The view to show for the one the user chose, given the vault's state. */
export function visibleView(requested: ViewId, state: VaultState): ViewId {
  return state === "locked" && PROTECTED_VIEWS.has(requested) ? "unlock-view" : requested;
}

/** The answer every protected request gets while locked. */
export function isLocked(response: unknown): response is LockedResponse {
  return typeof response === "object" && response !== null && (response as { locked?: unknown }).locked === true;
}

export type VaultAction = "enable" | "unlock" | "lock" | "change" | "disable" | "reset";

export const ENCRYPTION_INTRO =
  "Encrypt your profile, saved answers, documents, and remembered sites with a passphrase. Settings stay readable, so the extension still knows its model while locked.";
export const NO_RECOVERY = "There is no way to recover a forgotten passphrase. Without it, your profile and documents can’t be read again; you can only erase them and start over.";
export const UNLOCK_INTRO = "Your profile and documents are encrypted. Enter your passphrase to use them.";
export const RESET_WARNING = "Erasing removes your profile, saved answers, documents, and remembered sites for good. Settings stay. Your passphrase is not needed, and nothing can be recovered.";
export const OFFER_TEXT = "Protect your profile and documents with a passphrase, so they can’t be read from this computer’s disk.";
export const DISABLE_HINT = "Your profile and documents are decrypted and stored without a passphrase again.";
export const AUTO_LOCK_HINT = "After this long without using the extension, the passphrase is needed again. Closing the browser always locks.";
export const ENTER_PASSPHRASE = "Enter your passphrase.";
/** Shown in the Profile view after unlocking, when a save met the lock: the editor kept the changes. */
export const SAVE_AFTER_UNLOCK = "Encryption locked before your profile was saved. Your changes are still here: save again.";
/** Shown where a document change met the lock, once unlocked. */
export const RETRY_AFTER_UNLOCK = "Encryption locked before that was done. Try it again.";
export const SITES_LOCKED = "Unlock to see the remembered sites.";
/** Typed to confirm erasing, so it is never one stray click. */
export const RESET_WORD = "erase";

export function resetConfirmed(typed: string): boolean {
  return typed.trim().toLowerCase() === RESET_WORD;
}

/**
 * A passphrase field, by its part in a form: the one passphrase (unlock,
 * turn off, the first of turn-on's two), its repeat, or change's current
 * and new ones. An error is shown beside the field at fault.
 */
export type PassphraseField = "passphrase" | "again" | "current" | "next";

export interface FieldProblem {
  field: PassphraseField;
  message: string;
}

/** What is wrong with a new passphrase, and in which field, or null: at least MIN_PASSPHRASE_LENGTH characters, typed the same twice. */
export function passphraseProblem(passphrase: string, again: string): FieldProblem | null {
  if (!passphraseAcceptable(passphrase)) {
    return { field: "passphrase", message: `Use at least ${MIN_PASSPHRASE_LENGTH} characters.` };
  }
  if (passphrase !== again) {
    return { field: "again", message: "The two passphrases don’t match." };
  }
  return null;
}

/**
 * The field a refused vault request blames, so its message sits beside it:
 * a wrong passphrase is the current one when changing it, a weak one the
 * new one. Any other failure is not about a field and goes to the status line.
 */
export function fieldAtFault(action: VaultAction, error: VaultErrorCode): PassphraseField | null {
  if (error === "wrong-passphrase" && (action === "unlock" || action === "disable" || action === "change")) {
    return action === "change" ? "current" : "passphrase";
  }
  if (error === "weak-passphrase" && (action === "enable" || action === "change")) {
    return action === "change" ? "next" : "passphrase";
  }
  return null;
}

/** Where focus goes after a vault request succeeds, so it never falls to the page: the unlock field, the status line, or the view now shown. */
export type FocusTarget = "unlock-passphrase" | "status" | "view";

export function focusAfter(action: VaultAction, visible: ViewId): FocusTarget | null {
  switch (action) {
    case "lock":
      // From Settings, which stays open while locked, the status line says what happened.
      return visible === "unlock-view" ? "unlock-passphrase" : "status";
    case "unlock":
    case "reset":
      return "view";
    case "change":
      return "status";
    case "enable":
    case "disable":
      // Each moves focus to the control that takes over (Lock now; the turn-on form).
      return null;
  }
}

/**
 * When to ask for the status again after a vault request or status check
 * got no answer (the worker stopped mid-way, and the next message wakes
 * it), by how many asks have gone unanswered; null to stop asking.
 */
export function statusRetryDelay(unanswered: number): number | null {
  return unanswered >= 1 && unanswered <= 3 ? 1_000 * 2 ** (unanswered - 1) : null;
}

/** The Encryption section for a state: what it says, and which of its parts show. */
export interface EncryptionView {
  status: string;
  /** The passphrase-twice form and the no-recovery warning. */
  turnOn: boolean;
  /** Auto-lock, change passphrase, turn off. */
  manage: boolean;
  lockNow: boolean;
}

export function encryptionView({ state, autoLockMinutes, unfinished }: Pick<VaultStatus, "state" | "autoLockMinutes" | "unfinished">): EncryptionView {
  switch (state) {
    case "off":
      return { status: "Off. Your profile and documents are stored without a passphrase.", turnOn: true, manage: false, lockNow: false };
    case "locked":
      return {
        status: unfinished
          ? "On and locked. The last change didn’t finish; it continues after you unlock."
          : "On and locked. Open Fill, Profile, or Documents to unlock.",
        turnOn: false,
        manage: true,
        lockNow: false,
      };
    case "unlocked":
      return {
        status: unfinished
          ? UNFINISHED_TEXT[unfinished]
          : autoLockMinutes > 0
            ? `On and unlocked. Locks after ${durationText(autoLockMinutes)} without use.`
            : "On and unlocked. Locks when you lock it or close the browser.",
        turnOn: false,
        manage: true,
        lockNow: true,
      };
  }
}

/** A turn-on or turn-off that stopped partway: said plainly, with what happens next. */
const UNFINISHED_TEXT: Record<VaultMigration, string> = {
  seal: "On, but not finished: some of your data isn’t encrypted yet. That continues the next time the extension is used.",
  open: "Turning encryption off didn’t finish. It continues the next time the extension is used.",
};

/** Asked a little after the lock is due, so the background's own check has certainly passed it. */
export const LOCK_CHECK_MARGIN_MS = 500;
/** The longest a browser timer waits (about 24.8 days); the setting's own maximum is far below it. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * How long until an open panel should ask whether the vault has locked, or
 * null when nothing can lock it on time (off, locked, or no auto-lock).
 * The background locks lazily, at the next use after the idle time; asking
 * for the status is that use's check without being a use, so the panel
 * learns of the lock and forgets what it shows. A use since only moves the
 * lock later: the answer then says when, and the panel asks again.
 */
export function lockCheckDelay(status: Pick<VaultStatus, "state" | "locksAt">, now: number): number | null {
  if (status.state !== "unlocked" || status.locksAt === null) {
    return null;
  }
  return Math.min(Math.max(status.locksAt - now, 0) + LOCK_CHECK_MARGIN_MS, MAX_TIMER_MS);
}

/** What the panel knows of the vault between answers. */
export interface VaultSeen {
  state: VaultState;
  erasures: number;
}

/** What a vault change asks of the panel's copy of the protected data. */
export interface VaultEffects {
  /** Locked now, or erased: forget the plan, the documents, the sites, and the profile unless it holds unsaved edits. */
  forget: boolean;
  /** Load the profile (unless it holds unsaved edits) and the documents again. */
  reload: boolean;
  /** An erase: unsaved profile edits go first, or saving them would write the erased data back, in the clear. */
  dropEdits: boolean;
}

/**
 * How the panel follows a vault change. `own` is a change this panel asked
 * for (its own turn-on or turn-off leaves the data as shown); any other
 * change of state, from another window or the background, reloads. An erase
 * is told from a turn-off by the erase count going up, whoever erased.
 */
export function vaultEffects(before: VaultSeen, after: VaultSeen, own: boolean): VaultEffects {
  const dropEdits = after.erasures > before.erasures;
  const locked = after.state === "locked";
  return {
    forget: (locked && before.state !== "locked") || dropEdits,
    reload: !locked && (before.state === "locked" || dropEdits || (!own && before.state !== after.state)),
    dropEdits,
  };
}

/** Whether a stored change may be a vault change: any watched persistent key, or the unlocked key appearing or going (not each use's last-used write). */
export function vaultChangeMatters(changes: readonly { area: "local" | "session"; change: "added" | "removed" | "changed" }[]): boolean {
  return changes.some((change) => change.area === "local" || change.change !== "changed");
}

/**
 * Whether the answer to a protected request still belongs on screen: no
 * lock, erase, or reload of the protected data since it was sent (`sent`
 * and `current` are the panel's generation then and now), and not locked now.
 */
export function answerApplies(sent: number, current: number, state: VaultState): boolean {
  return sent === current && state !== "locked";
}

/** Profile writes the panel has sent in all (`sent`) and still awaits (`pending`). */
export interface ProfileWrites {
  sent: number;
  pending: number;
}

/**
 * Whether a reload's profile may be painted: no profile write was pending
 * when the reload was sent, none was sent since, and none is pending now.
 * Otherwise the reload's read may predate a write, and the write's own
 * answer paints the profile instead.
 */
export function reloadOwnsProfile(atSend: ProfileWrites, now: ProfileWrites): boolean {
  return atSend.pending === 0 && now.sent === atSend.sent && now.pending === 0;
}

export interface AutoLockChoice {
  value: number;
  label: string;
}

/** 5, 15, and 60 minutes, or never: the only values the settings keep. */
export function autoLockChoices(): AutoLockChoice[] {
  return AUTO_LOCK_CHOICES.map((value) => ({ value, label: value === 0 ? "Never" : `After ${durationText(value)}` }));
}

/** "5 minutes", "1 minute", "1 hour", "24 hours". */
export function durationText(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

const ERROR_TEXT: Record<Exclude<VaultErrorCode, "storage" | "unfinished">, string> = {
  "wrong-passphrase": "That passphrase is not right. Check it and try again.",
  "weak-passphrase": `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`,
  "wrong-state": "Encryption changed in another window. Look at its state above and try again.",
  damaged: "The stored encryption record is damaged, so your data can’t be unlocked. Erasing is the only way back: use “Forgot your passphrase?”.",
};

/** Why a vault request failed, in words that say what to do next; a storage failure carries its own. */
export function vaultErrorText(response: Extract<VaultResponse, { ok: false }>): string {
  switch (response.error) {
    case "storage":
      return response.message;
    case "unfinished":
      return response.unfinished
        ? `Couldn’t finish. ${UNFINISHED_TEXT[response.unfinished]}`
        : "Couldn’t finish. It continues the next time the extension is used.";
    default:
      return ERROR_TEXT[response.error];
  }
}

const WORKING_TEXT: Record<VaultAction, string> = {
  enable: "Encrypting…",
  unlock: "Unlocking…",
  lock: "Locking…",
  change: "Changing the passphrase…",
  disable: "Decrypting…",
  reset: "Erasing…",
};

const DONE_TEXT: Record<VaultAction, string> = {
  enable: "Encryption is on.",
  unlock: "Unlocked.",
  lock: "Locked.",
  change: "Passphrase changed.",
  disable: "Encryption is off.",
  reset: "Everything was erased. Settings stay.",
};

export function vaultWorkingText(action: VaultAction): string {
  return WORKING_TEXT[action];
}

export function vaultDoneText(action: VaultAction): string {
  return DONE_TEXT[action];
}

/** The Profile view offers encryption while it is off, once there is something to protect, until dismissed. */
export function offerEncryption({ state, hasData, dismissed }: { state: VaultState; hasData: boolean; dismissed: boolean }): boolean {
  return state === "off" && hasData && !dismissed;
}
