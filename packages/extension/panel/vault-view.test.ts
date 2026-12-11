import { describe, expect, it } from "vitest";
import {
  autoLockChoices,
  durationText,
  encryptionView,
  isLocked,
  offerEncryption,
  passphraseProblem,
  resetConfirmed,
  vaultDoneText,
  vaultErrorText,
  vaultWorkingText,
  visibleView,
} from "./vault-view";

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
    expect(passphraseProblem("short", "short")).toBe("Use at least 8 characters.");
    expect(passphraseProblem("correct horse", "correct hrose")).toBe("The two passphrases don’t match.");
    expect(passphraseProblem("correct horse", "correct horse")).toBeNull();
  });

  it("offers turning on while off, and managing while on, with Lock now only while unlocked", () => {
    expect(encryptionView("off", 15)).toMatchObject({ turnOn: true, manage: false, lockNow: false });
    expect(encryptionView("locked", 15)).toMatchObject({ turnOn: false, manage: true, lockNow: false });
    expect(encryptionView("unlocked", 15)).toMatchObject({ turnOn: false, manage: true, lockNow: true });
    expect(encryptionView("off", 15).status).toBe("Off. Your profile and documents are stored without a passphrase.");
    expect(encryptionView("locked", 15).status).toBe("On and locked. Open Fill, Profile, or Documents to unlock.");
    expect(encryptionView("unlocked", 15).status).toBe("On and unlocked. Locks after 15 minutes without use.");
    expect(encryptionView("unlocked", 60).status).toBe("On and unlocked. Locks after 1 hour without use.");
    expect(encryptionView("unlocked", 0).status).toBe("On and unlocked. Locks when you lock it or close the browser.");
  });

  it("offers 5, 15, and 60 minutes or never, keeping a value set some other way", () => {
    expect(autoLockChoices(15)).toEqual([
      { value: 5, label: "After 5 minutes" },
      { value: 15, label: "After 15 minutes" },
      { value: 60, label: "After 1 hour" },
      { value: 0, label: "Never" },
    ]);
    expect(autoLockChoices(30).map((choice) => choice.value)).toEqual([5, 15, 30, 60, 0]);
    expect(autoLockChoices(1440).at(-2)).toEqual({ value: 1440, label: "After 24 hours" });
    expect(autoLockChoices(0).map((choice) => choice.value)).toEqual([5, 15, 60, 0]);
    expect(durationText(1)).toBe("1 minute");
    expect(durationText(90)).toBe("90 minutes");
  });

  it("says what went wrong in words that say what to do, and a storage failure in its own", () => {
    expect(vaultErrorText({ ok: false, error: "wrong-passphrase", message: "x", state: "locked" })).toBe("That passphrase is not right. Check it and try again.");
    expect(vaultErrorText({ ok: false, error: "weak-passphrase", message: "x", state: "off" })).toBe("Use at least 8 characters.");
    expect(vaultErrorText({ ok: false, error: "wrong-state", message: "x", state: "unlocked" })).toContain("try again");
    expect(vaultErrorText({ ok: false, error: "storage", message: "Couldn’t change the stored data: quota exceeded", state: "off" })).toBe(
      "Couldn’t change the stored data: quota exceeded",
    );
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
