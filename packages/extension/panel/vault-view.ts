// Pure view-model for encryption at rest: which view shows while the store
// is locked, the Encryption settings for each state, passphrase checks, the
// auto-lock choices, and every sentence the panel says about it. No DOM, so
// each decision and message is unit tested; main.ts renders and wires.

import { MIN_PASSPHRASE_LENGTH, passphraseAcceptable } from "@offline-autofill/core";
import type { LockedResponse, VaultErrorCode, VaultResponse, VaultState } from "@offline-autofill/shared";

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
export const AUTO_LOCK_HINT = "After this long without filling or editing, the passphrase is needed again. Closing the browser always locks.";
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

/** What is wrong with a new passphrase, or null: at least MIN_PASSPHRASE_LENGTH characters, typed the same twice. */
export function passphraseProblem(passphrase: string, again: string): string | null {
  if (!passphraseAcceptable(passphrase)) {
    return `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  }
  if (passphrase !== again) {
    return "The two passphrases don’t match.";
  }
  return null;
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

export function encryptionView(state: VaultState, autoLockMinutes: number): EncryptionView {
  switch (state) {
    case "off":
      return { status: "Off. Your profile and documents are stored without a passphrase.", turnOn: true, manage: false, lockNow: false };
    case "locked":
      return { status: "On and locked. Open Fill, Profile, or Documents to unlock.", turnOn: false, manage: true, lockNow: false };
    case "unlocked":
      return {
        status:
          autoLockMinutes > 0
            ? `On and unlocked. Locks after ${durationText(autoLockMinutes)} without use.`
            : "On and unlocked. Locks when you lock it or close the browser.",
        turnOn: false,
        manage: true,
        lockNow: true,
      };
  }
}

export interface AutoLockChoice {
  value: number;
  label: string;
}

/** 5, 15, and 60 minutes, or never; a value set some other way is kept among them rather than lost. */
export function autoLockChoices(current: number): AutoLockChoice[] {
  const minutes = [5, 15, 60];
  if (current > 0 && !minutes.includes(current)) {
    minutes.push(current);
    minutes.sort((a, b) => a - b);
  }
  return [...minutes.map((value) => ({ value, label: `After ${durationText(value)}` })), { value: 0, label: "Never" }];
}

/** "5 minutes", "1 minute", "1 hour", "24 hours". */
export function durationText(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

const ERROR_TEXT: Record<Exclude<VaultErrorCode, "storage">, string> = {
  "wrong-passphrase": "That passphrase is not right. Check it and try again.",
  "weak-passphrase": `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`,
  "wrong-state": "Encryption changed in another window. Look at its state above and try again.",
};

/** Why a vault request failed, in words that say what to do next; a storage failure carries its own. */
export function vaultErrorText(response: Extract<VaultResponse, { ok: false }>): string {
  return response.error === "storage" ? response.message : ERROR_TEXT[response.error];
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
