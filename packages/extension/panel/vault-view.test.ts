import { describe, expect, it } from "vitest";
import type { VaultStatus } from "@offline-autofill/shared";
import {
  AUTO_LOCK_HINT,
  LOCK_CHECK_MARGIN_MS,
  autoLockChoices,
  answerApplies,
  reloadOwnsProfile,
  vaultChangeMatters,
  vaultEffects,
  fieldAtFault,
  focusAfter,
  statusRetryDelay,
  durationText,
  encryptionView,
  isLocked,
  lockCheckDelay,
  offerEncryption,
  passphraseProblem,
  resetConfirmed,
  vaultDoneText,
  vaultErrorText,
  vaultWorkingText,
  visibleView,
} from "./vault-view";

/** A status as the background answers it. */
function status(state: VaultStatus["state"], more: Partial<VaultStatus> = {}): VaultStatus {
  return { state, locksAt: null, autoLockMinutes: 15, unfinished: null, erasures: 0, ...more };
}

describe("vault view", () => {
  it("shows the unlock view in place of Fill, Profile, and Documents while locked, never in place of Settings", () => {
    expect(visibleView("fill-view", "locked")).toBe("unlock-view");
    expect(visibleView("profile-view", "locked")).toBe("unlock-view");
    expect(visibleView("documents-view", "locked")).toBe("unlock-view");
    expect(visibleView("settings-view", "locked")).toBe("settings-view");
    for (const state of ["off", "unlocked"] as const) {
      expect(visibleView("profile-view", state)).toBe("profile-view");
      expect(visibleView("fill-view", state)).toBe("fill-view");
    }
  });

  it("recognizes the one locked answer, and nothing else as it", () => {
    expect(isLocked({ locked: true })).toBe(true);
    expect(isLocked({ locked: false })).toBe(false);
    expect(isLocked({ profile: {} })).toBe(false);
    expect(isLocked({ ok: false, error: "no-tab", message: "No active tab." })).toBe(false);
    expect(isLocked(undefined)).toBe(false);
    expect(isLocked(null)).toBe(false);
  });

  it("asks for eight characters, typed the same twice", () => {
    expect(passphraseProblem("short", "short")).toEqual({ field: "passphrase", message: "Use at least 8 characters." });
    expect(passphraseProblem("correct horse", "correct hrose")).toEqual({ field: "again", message: "The two passphrases don’t match." });
    expect(passphraseProblem("correct horse", "correct horse")).toBeNull();
  });

  it("offers turning on while off, and managing while on, with Lock now only while unlocked", () => {
    expect(encryptionView(status("off"))).toMatchObject({ turnOn: true, manage: false, lockNow: false });
    expect(encryptionView(status("locked"))).toMatchObject({ turnOn: false, manage: true, lockNow: false });
    expect(encryptionView(status("unlocked"))).toMatchObject({ turnOn: false, manage: true, lockNow: true });
    expect(encryptionView(status("off")).status).toBe("Off. Your profile and documents are stored without a passphrase.");
    expect(encryptionView(status("locked")).status).toBe("On and locked. Open Fill, Profile, or Documents to unlock.");
    expect(encryptionView(status("unlocked")).status).toBe("On and unlocked. Locks after 15 minutes without use.");
    expect(encryptionView(status("unlocked", { autoLockMinutes: 60 })).status).toBe("On and unlocked. Locks after 1 hour without use.");
    expect(encryptionView(status("unlocked", { autoLockMinutes: 0 })).status).toBe("On and unlocked. Locks when you lock it or close the browser.");
  });

  it("says a turn-on or turn-off that stopped partway is not finished, never that it is on and unlocked", () => {
    const sealing = encryptionView(status("unlocked", { unfinished: "seal" }));
    expect(sealing.status).toBe("On, but not finished: some of your data isn’t encrypted yet. That continues the next time the extension is used.");
    expect(sealing.status).not.toContain("unlocked");
    expect(encryptionView(status("unlocked", { unfinished: "open" })).status).toBe("Turning encryption off didn’t finish. It continues the next time the extension is used.");
    expect(encryptionView(status("locked", { unfinished: "seal" })).status).toBe("On and locked. The last change didn’t finish; it continues after you unlock.");
  });

  it("asks whether the vault locked just after it is due, and only while it can lock on time", () => {
    const now = 1_000_000;
    expect(lockCheckDelay(status("unlocked", { locksAt: now + 60_000 }), now)).toBe(60_000 + LOCK_CHECK_MARGIN_MS);
    // Already due (a throttled timer, a panel brought back): ask now.
    expect(lockCheckDelay(status("unlocked", { locksAt: now - 5_000 }), now)).toBe(LOCK_CHECK_MARGIN_MS);
    expect(lockCheckDelay(status("unlocked", { locksAt: null }), now)).toBeNull();
    expect(lockCheckDelay(status("locked", { locksAt: now + 60_000 }), now)).toBeNull();
    expect(lockCheckDelay(status("off"), now)).toBeNull();
    // Past what a browser timer can wait: capped, and asked again then.
    expect(lockCheckDelay(status("unlocked", { locksAt: now + 2 ** 40 }), now)).toBe(2_147_483_647);
  });

  it("drops unsaved profile edits on any erase, and reloads on a change it did not make", () => {
    const seen = (state: VaultStatus["state"], erasures = 0) => ({ state, erasures });
    // Locking forgets; unlocking reloads, whoever did it.
    expect(vaultEffects(seen("unlocked"), seen("locked"), false)).toEqual({ forget: true, reload: false, dropEdits: false });
    expect(vaultEffects(seen("locked"), seen("unlocked"), true)).toEqual({ forget: false, reload: true, dropEdits: false });
    // Its own turn-on or turn-off leaves the data as shown; another window's does not.
    expect(vaultEffects(seen("unlocked"), seen("off"), true)).toEqual({ forget: false, reload: false, dropEdits: false });
    expect(vaultEffects(seen("unlocked"), seen("off"), false)).toEqual({ forget: false, reload: true, dropEdits: false });
    expect(vaultEffects(seen("off"), seen("unlocked"), false)).toEqual({ forget: false, reload: true, dropEdits: false });
    // An erase, here or elsewhere, is told from a turn-off by the count.
    // Everything shown goes with it (a plan holds profile values), then what is stored now comes back.
    expect(vaultEffects(seen("locked", 2), seen("off", 3), true)).toEqual({ forget: true, reload: true, dropEdits: true });
    expect(vaultEffects(seen("unlocked", 2), seen("off", 3), false)).toEqual({ forget: true, reload: true, dropEdits: true });
    // Seen while it runs, still locked: edits go now, the reload waits for the passphrase or the end.
    expect(vaultEffects(seen("locked", 2), seen("locked", 3), false)).toEqual({ forget: true, reload: false, dropEdits: true });
    // A count that went down (an answer built without it) is no erase.
    expect(vaultEffects(seen("off", 3), seen("off", 0), false).dropEdits).toBe(false);
    expect(vaultEffects(seen("unlocked"), seen("unlocked"), false)).toEqual({ forget: false, reload: false, dropEdits: false });
  });

  it("follows a stored change when it can be a vault change, not each use of the key", () => {
    expect(vaultChangeMatters([{ area: "session", change: "changed" }])).toBe(false);
    expect(vaultChangeMatters([{ area: "session", change: "removed" }])).toBe(true);
    expect(vaultChangeMatters([{ area: "session", change: "added" }])).toBe(true);
    expect(vaultChangeMatters([{ area: "local", change: "changed" }])).toBe(true);
    expect(vaultChangeMatters([])).toBe(false);
  });

  it("shows an answer to a protected request only if nothing was locked, erased, or reloaded since it was sent", () => {
    expect(answerApplies(4, 4, "unlocked")).toBe(true);
    expect(answerApplies(4, 4, "off")).toBe(true);
    expect(answerApplies(4, 5, "unlocked")).toBe(false);
    expect(answerApplies(4, 4, "locked")).toBe(false);
  });

  it("paints a reloaded profile only if no profile write was pending at send, sent since, or pending now", () => {
    const idle = { sent: 3, pending: 0 };
    expect(reloadOwnsProfile(idle, idle)).toBe(true);
    // A save in flight when the reload was sent: the reload may have read before it landed.
    expect(reloadOwnsProfile({ sent: 3, pending: 1 }, { sent: 3, pending: 0 })).toBe(false);
    // A save sent after the reload, answered or not.
    expect(reloadOwnsProfile(idle, { sent: 4, pending: 0 })).toBe(false);
    expect(reloadOwnsProfile(idle, { sent: 4, pending: 1 })).toBe(false);
  });

  it("puts a refused passphrase beside the field at fault, and anything else on the status line", () => {
    expect(fieldAtFault("unlock", "wrong-passphrase")).toBe("passphrase");
    expect(fieldAtFault("disable", "wrong-passphrase")).toBe("passphrase");
    expect(fieldAtFault("change", "wrong-passphrase")).toBe("current");
    expect(fieldAtFault("change", "weak-passphrase")).toBe("next");
    expect(fieldAtFault("enable", "weak-passphrase")).toBe("passphrase");
    for (const error of ["wrong-state", "unfinished", "damaged", "storage"] as const) {
      expect(fieldAtFault("unlock", error)).toBeNull();
      expect(fieldAtFault("enable", error)).toBeNull();
    }
    expect(fieldAtFault("reset", "wrong-passphrase")).toBeNull();
  });

  it("never leaves focus on the page after a vault request succeeds", () => {
    expect(focusAfter("lock", "unlock-view")).toBe("unlock-passphrase");
    expect(focusAfter("lock", "settings-view")).toBe("status");
    expect(focusAfter("unlock", "profile-view")).toBe("view");
    expect(focusAfter("reset", "profile-view")).toBe("view");
    expect(focusAfter("change", "settings-view")).toBe("status");
    // These move focus to the control that takes over themselves.
    expect(focusAfter("enable", "settings-view")).toBeNull();
    expect(focusAfter("disable", "settings-view")).toBeNull();
  });

  it("asks for the status again after no answer, a few times and further apart, then stops", () => {
    expect(statusRetryDelay(0)).toBeNull();
    expect([1, 2, 3].map(statusRetryDelay)).toEqual([1_000, 2_000, 4_000]);
    expect(statusRetryDelay(4)).toBeNull();
  });

  it("says the auto-lock counts any use of the extension", () => {
    expect(AUTO_LOCK_HINT).toBe("After this long without using the extension, the passphrase is needed again. Closing the browser always locks.");
  });

  it("offers 5, 15, and 60 minutes or never, and nothing else", () => {
    expect(autoLockChoices()).toEqual([
      { value: 5, label: "After 5 minutes" },
      { value: 15, label: "After 15 minutes" },
      { value: 60, label: "After 1 hour" },
      { value: 0, label: "Never" },
    ]);
    expect(durationText(1440)).toBe("24 hours");
    expect(durationText(1)).toBe("1 minute");
    expect(durationText(90)).toBe("90 minutes");
  });

  it("says what went wrong in words that say what to do, and a storage failure in its own", () => {
    expect(vaultErrorText({ ok: false, error: "wrong-passphrase", message: "x", ...status("locked") })).toBe("That passphrase is not right. Check it and try again.");
    expect(vaultErrorText({ ok: false, error: "weak-passphrase", message: "x", ...status("off") })).toBe("Use at least 8 characters.");
    expect(vaultErrorText({ ok: false, error: "wrong-state", message: "x", ...status("unlocked") })).toContain("try again");
    expect(vaultErrorText({ ok: false, error: "storage", message: "Couldn’t change the stored data: quota exceeded", ...status("off") })).toBe(
      "Couldn’t change the stored data: quota exceeded",
    );
    expect(vaultErrorText({ ok: false, error: "damaged", message: "x", ...status("locked") })).toContain("Forgot your passphrase?");
    expect(vaultErrorText({ ok: false, error: "unfinished", message: "x", ...status("unlocked", { unfinished: "seal" }) })).toBe(
      "Couldn’t finish. On, but not finished: some of your data isn’t encrypted yet. That continues the next time the extension is used.",
    );
    expect(vaultErrorText({ ok: false, error: "unfinished", message: "x", ...status("unlocked", { unfinished: "open" }) })).toContain("Turning encryption off didn’t finish.");
  });

  it("says what each action is doing and what it did", () => {
    expect(vaultWorkingText("enable")).toBe("Encrypting…");
    expect(vaultDoneText("enable")).toBe("Encryption is on.");
    expect(vaultDoneText("reset")).toBe("Everything was erased. Settings stay.");
    expect(vaultWorkingText("disable")).toBe("Decrypting…");
  });

  it("erases only once the word is typed", () => {
    expect(resetConfirmed("")).toBe(false);
    expect(resetConfirmed("eras")).toBe(false);
    expect(resetConfirmed(" Erase ")).toBe(true);
  });

  it("offers encryption in the Profile view only while off, with something stored, and not dismissed", () => {
    expect(offerEncryption({ state: "off", hasData: true, dismissed: false })).toBe(true);
    expect(offerEncryption({ state: "off", hasData: false, dismissed: false })).toBe(false);
    expect(offerEncryption({ state: "off", hasData: true, dismissed: true })).toBe(false);
    expect(offerEncryption({ state: "unlocked", hasData: true, dismissed: false })).toBe(false);
    expect(offerEncryption({ state: "locked", hasData: true, dismissed: false })).toBe(false);
  });
});
