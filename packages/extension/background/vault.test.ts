// The protected store on its own, over a fake Platform whose storage and
// session storage are plain maps, so every assertion can look at what is
// actually stored.

import { isEnvelope } from "@offline-autofill/core";
import { describe, expect, it } from "vitest";
import type { Platform } from "../platform/types";
import { DOCUMENTS_KEY, PROFILE_KEY, SETTINGS_KEY, SITE_MAPPINGS_KEY, VAULT_ERASURES_KEY, VAULT_KEY, VAULT_MIGRATION_KEY, VAULT_SESSION_KEY, documentDataKey } from "./storage-keys";
import { VaultLocked, VaultRefused, createVaultStore, type Vault } from "./vault";

const PASSPHRASE = "correct horse";
const MINUTE = 60_000;

const profile = { identity: { firstName: "Ada", lastName: "Lovelace" }, contact: { email: "ada@example.com" } };
const index = [{ id: "a", kind: "resume", fileName: "ada-cv.pdf", mimeType: "application/pdf", size: 9, addedAt: "2026-12-11T09:00:00.000Z", description: "Tailored" }];
const bytes = btoa("%PDF-1.4 fake");
const sites = { version: 1, sites: { "jobs.example.com": { updated: 1, entries: [] } } };

interface Fake {
  vault: Vault;
  storage: Map<string, unknown>;
  session: Map<string, unknown>;
  clock: { now: number };
  /** `gate`, when set, holds every auto-lock check until it resolves. */
  autoLock: { minutes: number; gate?: Promise<void> };
  /** A second background over the same storage, as after a worker restart. */
  restart(): Vault;
}

function fake(seed: Record<string, unknown> = {}): Fake {
  const storage = new Map<string, unknown>(Object.entries(seed));
  const session = new Map<string, unknown>();
  const clock = { now: Date.UTC(2026, 11, 11, 9) };
  const autoLock: Fake["autoLock"] = { minutes: 15 };
  const unused = () => {
    throw new Error("not used by the vault");
  };
  const platform: Platform = {
    name: "chrome",
    version: "0.5.0",
    storeReviewUrl: undefined,
    builtInModel: undefined,
    getSetting: async (key, fallback) => (storage.has(key) ? (storage.get(key) as never) : fallback),
    setSetting: async (key, value) => void storage.set(key, value),
    removeSetting: async (key) => void storage.delete(key),
    settingKeys: async () => [...storage.keys()],
    getSessionValue: async (key, fallback) => (session.has(key) ? (session.get(key) as never) : fallback),
    setSessionValue: async (key, value) => void session.set(key, value),
    removeSessionValue: async (key) => void session.delete(key),
    onStorageChanged: unused,
    sendMessage: unused,
    sendTabMessage: unused,
    onMessage: unused,
    getActiveTab: unused,
    listFrames: unused,
    injectContentScript: unused,
    initPanelBehavior: unused,
  };
  const make = () => createVaultStore({ platform, autoLockMinutes: async () => {
        await autoLock.gate;
        return autoLock.minutes;
      }, now: () => clock.now, iterations: 1_000 });
  return { vault: make(), storage, session, clock, autoLock, restart: make };
}

/** Every stored value but the settings, as text, to search for what must not be there. */
function stored(storage: Map<string, unknown>): string {
  return JSON.stringify([...storage].filter(([key]) => key !== SETTINGS_KEY));
}

function seeded(): Fake {
  return fake({
    [PROFILE_KEY]: profile,
    [DOCUMENTS_KEY]: index,
    [documentDataKey("a")]: bytes,
    // Bytes a failure left without an index entry: sealed too.
    [documentDataKey("orphan")]: btoa("left behind"),
    [SITE_MAPPINGS_KEY]: sites,
    [SETTINGS_KEY]: { engine: "ollama", autoLockMinutes: 15 },
  });
}

describe("vault", () => {
  it("reads and writes plain records while encryption is off", async () => {
    const { vault, storage } = fake();
    expect(await vault.state()).toBe("off");
    await vault.ensureOpen();
    await vault.write(PROFILE_KEY, profile);
    expect(storage.get(PROFILE_KEY)).toEqual(profile);
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
    expect(await vault.read(DOCUMENTS_KEY)).toBeUndefined();
  });

  it("turns on by sealing every protected record, the unindexed bytes included, and leaves settings plain", async () => {
    const { vault, storage, session } = seeded();
    await vault.enable(PASSPHRASE);
    expect(await vault.state()).toBe("unlocked");
    for (const key of [PROFILE_KEY, DOCUMENTS_KEY, documentDataKey("a"), documentDataKey("orphan"), SITE_MAPPINGS_KEY]) {
      expect(isEnvelope(storage.get(key)), key).toBe(true);
    }
    const raw = stored(storage);
    // "Ada" quoted, as plain JSON holds it: ciphertext is base64, which now and then holds the bare word.
    for (const secret of ['"Ada"', "ada@example.com", "ada-cv.pdf", "Tailored", bytes, btoa("left behind"), "jobs.example.com"]) {
      expect(raw).not.toContain(secret);
    }
    expect(storage.get(SETTINGS_KEY)).toEqual({ engine: "ollama", autoLockMinutes: 15 });
    expect(storage.has(VAULT_MIGRATION_KEY)).toBe(false);
    expect(session.has(VAULT_SESSION_KEY)).toBe(true);
    // Reads give back what was stored; writes seal.
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
    expect(await vault.read(documentDataKey("a"))).toBe(bytes);
    await vault.write(PROFILE_KEY, { ...profile, contact: { email: "new@example.com" } });
    expect(stored(storage)).not.toContain("new@example.com");
  });

  it("refuses to turn on twice, or with a short passphrase", async () => {
    const { vault } = fake();
    await expect(vault.enable("short")).rejects.toMatchObject({ code: "weak-passphrase" });
    expect(await vault.state()).toBe("off");
    await vault.enable(PASSPHRASE);
    await expect(vault.enable(PASSPHRASE)).rejects.toMatchObject({ code: "wrong-state" });
  });

  it("locks: no read or write without the key, though removing still works", async () => {
    const { vault, storage, session } = seeded();
    await vault.enable(PASSPHRASE);
    await vault.lock();
    expect(session.has(VAULT_SESSION_KEY)).toBe(false);
    expect(await vault.state()).toBe("locked");
    await expect(vault.ensureOpen()).rejects.toBeInstanceOf(VaultLocked);
    await expect(vault.read(PROFILE_KEY)).rejects.toBeInstanceOf(VaultLocked);
    await expect(vault.write(PROFILE_KEY, profile)).rejects.toBeInstanceOf(VaultLocked);
    await vault.remove(documentDataKey("orphan"));
    expect(storage.has(documentDataKey("orphan"))).toBe(false);
  });

  it("unlocks with the passphrase only, and stays unlocked across a worker restart", async () => {
    const { vault, restart } = seeded();
    await vault.enable(PASSPHRASE);
    await vault.lock();
    await expect(vault.unlock("wrong horse")).rejects.toMatchObject({ code: "wrong-passphrase" });
    expect(await vault.state()).toBe("locked");
    await vault.unlock(PASSPHRASE);
    expect(await vault.state()).toBe("unlocked");
    // A new worker has no key in memory; the session copy is enough.
    expect(await restart().read(PROFILE_KEY)).toEqual(profile);
  });

  it("locks itself once the auto-lock time passes without use, and counts each use", async () => {
    const { vault, clock, autoLock } = seeded();
    await vault.enable(PASSPHRASE);
    clock.now += 14 * MINUTE;
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
    clock.now += 14 * MINUTE;
    // Asking for the state is not a use.
    expect(await vault.state()).toBe("unlocked");
    clock.now += 1 * MINUTE;
    expect(await vault.state()).toBe("locked");
    await expect(vault.read(PROFILE_KEY)).rejects.toBeInstanceOf(VaultLocked);

    // A changed setting applies at the next use; 0 never locks.
    await vault.unlock(PASSPHRASE);
    autoLock.minutes = 0;
    clock.now += 10_000 * MINUTE;
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
    autoLock.minutes = 5;
    clock.now += 5 * MINUTE;
    await expect(vault.read(PROFILE_KEY)).rejects.toBeInstanceOf(VaultLocked);
  });

  it("never lets a read that started before a lock undo it", async () => {
    const { vault, session, autoLock } = seeded();
    await vault.enable(PASSPHRASE);
    let release = () => {};
    autoLock.gate = new Promise((resolve) => (release = resolve));
    // The read has the session copy and waits on the auto-lock check when the lock comes.
    const reading = vault.read(PROFILE_KEY);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const locking = vault.lock();
    release();
    expect(await reading).toEqual(profile);
    await locking;
    expect(session.has(VAULT_SESSION_KEY)).toBe(false);
    await expect(vault.read(PROFILE_KEY)).rejects.toBeInstanceOf(VaultLocked);
  });

  it("reads a half-migrated store, some records plain and some sealed", async () => {
    const { vault, storage } = seeded();
    await vault.enable(PASSPHRASE);
    // As a migration cut short leaves it.
    storage.set(PROFILE_KEY, profile);
    storage.set(documentDataKey("a"), bytes);
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
    expect(await vault.read(documentDataKey("a"))).toBe(bytes);
    expect(await vault.read(DOCUMENTS_KEY)).toEqual(index);
    expect(await vault.read(SITE_MAPPINGS_KEY)).toEqual(sites);
  });

  it("changes the passphrase by re-wrapping the key, without touching a record", async () => {
    const { vault, storage } = seeded();
    await vault.enable(PASSPHRASE);
    const before = storage.get(PROFILE_KEY);
    await expect(vault.change("wrong horse", "battery staple")).rejects.toMatchObject({ code: "wrong-passphrase" });
    await expect(vault.change(PASSPHRASE, "short")).rejects.toMatchObject({ code: "weak-passphrase" });
    await vault.change(PASSPHRASE, "battery staple");
    expect(storage.get(PROFILE_KEY)).toBe(before);
    await vault.lock();
    await expect(vault.unlock(PASSPHRASE)).rejects.toMatchObject({ code: "wrong-passphrase" });
    await vault.unlock("battery staple");
    expect(await vault.read(PROFILE_KEY)).toEqual(profile);
  });

  it("turns off by opening every record back to plain, then removing the vault and the key", async () => {
    const { vault, storage, session } = seeded();
    const original = new Map(storage);
    await vault.enable(PASSPHRASE);
    await vault.lock();
    await expect(vault.disable("wrong horse")).rejects.toMatchObject({ code: "wrong-passphrase" });
    expect(await vault.state()).toBe("locked");
    // Works while locked: the passphrase is the proof.
    await vault.disable(PASSPHRASE);
    expect(await vault.state()).toBe("off");
    expect(storage).toEqual(original);
    expect(session.size).toBe(0);
  });

  it("erases every protected record, the document bytes, and the vault, keeping settings", async () => {
    const { vault, storage, session } = seeded();
    storage.set("document-orphans", ["orphan"]);
    await vault.enable(PASSPHRASE);
    await vault.lock();
    expect((await vault.status()).erasures).toBe(0);
    await vault.reset();
    // The count stays, in the clear, so every open panel can tell an erase from a turn-off.
    expect([...storage.keys()].sort()).toEqual([SETTINGS_KEY, VAULT_ERASURES_KEY].sort());
    expect(storage.get(VAULT_ERASURES_KEY)).toBe(1);
    expect(session.size).toBe(0);
    expect(await vault.status()).toEqual({ state: "off", locksAt: null, unfinished: null, erasures: 1 });
    await expect(vault.reset()).rejects.toBeInstanceOf(VaultRefused);
    expect(storage.get(VAULT_ERASURES_KEY)).toBe(1);
    // A second erase counts on from the first; a turn-off never counts.
    await vault.enable(PASSPHRASE);
    await vault.disable(PASSPHRASE);
    expect((await vault.status()).erasures).toBe(1);
    await vault.enable(PASSPHRASE);
    await vault.lock();
    await vault.reset();
    expect((await vault.status()).erasures).toBe(2);
  });

  it("counts an erase before it removes anything, so one cut short still tells every panel to drop unsaved edits", async () => {
    const { vault, storage } = seeded();
    await vault.enable(PASSPHRASE);
    await vault.lock();
    const remove = storage.delete.bind(storage);
    storage.delete = () => {
      throw new Error("disk full");
    };
    await expect(vault.reset()).rejects.toThrow("disk full");
    expect(storage.get(VAULT_ERASURES_KEY)).toBe(1);
    expect(storage.has(PROFILE_KEY)).toBe(true);
    // Still locked, and can be run again.
    storage.delete = remove;
    expect((await vault.status()).state).toBe("locked");
    await vault.reset();
    expect(await vault.status()).toEqual({ state: "off", locksAt: null, unfinished: null, erasures: 2 });
  });

  it("finishes a turn-on a restart cut short, once the key is at hand", async () => {
    const { vault, storage, restart } = seeded();
    await vault.enable(PASSPHRASE);
    // Cut short: the marker still set, two records still plain.
    storage.set(VAULT_MIGRATION_KEY, "seal");
    storage.set(PROFILE_KEY, profile);
    storage.set(documentDataKey("a"), bytes);
    await vault.lock();
    const next = restart();
    await next.resume();
    // Locked: nothing to do it with yet.
    expect(storage.get(PROFILE_KEY)).toEqual(profile);
    await next.unlock(PASSPHRASE);
    await next.resume();
    expect(isEnvelope(storage.get(PROFILE_KEY))).toBe(true);
    expect(isEnvelope(storage.get(documentDataKey("a")))).toBe(true);
    expect(storage.has(VAULT_MIGRATION_KEY)).toBe(false);
    expect(await next.read(PROFILE_KEY)).toEqual(profile);
  });

  it("finishes a turn-off a restart cut short, and clears a marker with nothing left to migrate", async () => {
    const { vault, storage } = seeded();
    const original = new Map(storage);
    await vault.enable(PASSPHRASE);
    storage.set(VAULT_MIGRATION_KEY, "open");
    storage.set(PROFILE_KEY, profile);
    await vault.resume();
    expect(await vault.state()).toBe("off");
    expect(storage).toEqual(original);

    const empty = fake({ [VAULT_MIGRATION_KEY]: "seal" });
    await empty.vault.resume();
    expect(empty.storage.size).toBe(0);
  });

  it("reports when it will lock, and asking is not a use", async () => {
    const { vault, clock, autoLock } = seeded();
    expect(await vault.status()).toEqual({ state: "off", locksAt: null, unfinished: null, erasures: 0 });
    const start = clock.now;
    await vault.enable(PASSPHRASE);
    expect(await vault.status()).toEqual({ state: "unlocked", locksAt: start + 15 * MINUTE, unfinished: null, erasures: 0 });
    clock.now += 10 * MINUTE;
    expect(await vault.status()).toMatchObject({ locksAt: start + 15 * MINUTE });
    await vault.read(PROFILE_KEY);
    expect(await vault.status()).toMatchObject({ locksAt: start + 25 * MINUTE });
    autoLock.minutes = 0;
    expect(await vault.status()).toMatchObject({ state: "unlocked", locksAt: null });
    autoLock.minutes = 15;
    clock.now += 15 * MINUTE;
    expect(await vault.status()).toEqual({ state: "locked", locksAt: null, unfinished: null, erasures: 0 });
  });

  it("resumes a migration without counting it as a use, so a status check that resumes never keeps the vault open", async () => {
    const { vault, storage, session, clock } = seeded();
    await vault.enable(PASSPHRASE);
    const used = (session.get(VAULT_SESSION_KEY) as { lastUsed: number }).lastUsed;
    storage.set(VAULT_MIGRATION_KEY, "seal");
    storage.set(PROFILE_KEY, profile);
    expect(await vault.unfinished()).toBe("seal");
    clock.now += 5 * MINUTE;
    await vault.resume();
    expect(isEnvelope(storage.get(PROFILE_KEY))).toBe(true);
    expect(await vault.unfinished()).toBeNull();
    expect((session.get(VAULT_SESSION_KEY) as { lastUsed: number }).lastUsed).toBe(used);
  });

  it("keeps the key before writing the vault record, so no reader finds the vault on and locked mid-way", async () => {
    const { vault, storage, session } = seeded();
    const order: string[] = [];
    storage.set = (key: string, value: unknown) => {
      if (key === VAULT_KEY) order.push(session.has(VAULT_SESSION_KEY) ? "record after key" : "record before key");
      return Map.prototype.set.call(storage, key, value) as Map<string, unknown>;
    };
    await vault.enable(PASSPHRASE);
    expect(order).toEqual(["record after key"]);
  });

  it("calls a damaged vault record damaged, not a wrong passphrase or a decoding error", async () => {
    const { vault, storage } = seeded();
    await vault.enable(PASSPHRASE);
    await vault.lock();
    const record = storage.get(VAULT_KEY) as { wrapped: Record<string, unknown> };
    storage.set(VAULT_KEY, { ...record, wrapped: { ...record.wrapped, iv: "not base64" } });
    await expect(vault.unlock(PASSPHRASE)).rejects.toMatchObject({ code: "damaged" });
    expect(await vault.state()).toBe("locked");
  });
});
