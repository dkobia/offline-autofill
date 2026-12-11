// The protected store: the profile, the document index, each document's
// bytes, and the remembered sites, read and written through here so that,
// with encryption on, each is sealed under the data key (core's vault/).
//
// States: `off` (no vault record; records are plain), `locked` (a record,
// and no live session key), `unlocked` (the data key is in session
// storage, memory only, cleared when the browser closes). The imported
// CryptoKey is cached in worker memory; the session copy is what survives a
// worker restart.
//
// Auto-lock: every protected read or write checks the session key's last
// use against the setting and locks first when that has passed; otherwise
// it counts as a use. Session reads and writes run one at a time, so a
// "Lock now" can never be undone by a read that started before it.
//
// Turning encryption on or off rewrites every protected record. A marker in
// the clear says which way a migration runs while it runs. One that fails
// is tried once more; one that still fails, or that a restart cut short,
// keeps its marker and is finished the next time the key is at hand (the
// service resumes it before any protected request while the marker is
// set). Reads accept a plain record and a sealed one alike, so a
// half-finished store never loses data. The service runs each migration
// under the profile, document, and site locks, so no save interleaves.

import {
  PBKDF2_ITERATIONS,
  WrongPassphrase,
  createVault,
  exportKey,
  importKey,
  isEnvelope,
  isVaultRecord,
  openRecord,
  openVault,
  passphraseAcceptable,
  rewrapVault,
  sealRecord,
  MIN_PASSPHRASE_LENGTH,
  type VaultRecord,
} from "@offline-autofill/core";
import type { VaultErrorCode, VaultMigration, VaultState } from "@offline-autofill/shared";
import type { Platform } from "../platform/types";
import { DOCUMENT_ORPHANS_KEY, PROTECTED_KEYS, VAULT_ERASURES_KEY, VAULT_KEY, VAULT_MIGRATION_KEY, VAULT_SESSION_KEY, isDocumentDataKey } from "./storage-keys";

/** A protected read or write while the vault is locked. The service answers the request with `{ locked: true }`. */
export class VaultLocked extends Error {
  constructor() {
    super("Encryption is on and locked.");
    this.name = "VaultLocked";
  }
}

/** A vault request refused for a reason the user can act on. */
export class VaultRefused extends Error {
  constructor(
    readonly code: Exclude<VaultErrorCode, "storage">,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "VaultRefused";
  }
}

export interface VaultDeps {
  platform: Platform;
  /** The auto-lock setting, read at each use; 0 never locks. */
  autoLockMinutes: () => Promise<number>;
  /** The clock, injectable for tests. */
  now?: () => number;
  /** PBKDF2 iterations for a new or re-wrapped vault; tests pass few. */
  iterations?: number;
}

/** The vault as the panel sees it, less the setting the service adds. */
export interface VaultReport {
  state: VaultState;
  /** When an unlocked vault locks if nothing uses it first; null when off, locked, or never auto-locking. */
  locksAt: number | null;
  unfinished: VaultMigration | null;
  erasures: number;
}

export interface Vault {
  state(): Promise<VaultState>;
  /** The state, when it locks, and any unfinished migration. Not a use: asking never keeps the vault open. */
  status(): Promise<VaultReport>;
  /** The migration that stopped partway, while encryption is on; null when none. */
  unfinished(): Promise<VaultMigration | null>;
  /** Throws VaultLocked when encryption is on and locked; otherwise counts as a use. */
  ensureOpen(): Promise<void>;
  /** A protected record as stored before sealing, or undefined when there is none. */
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
  /** Removing reveals nothing, so it needs no key. */
  remove(key: string): Promise<void>;
  enable(passphrase: string): Promise<void>;
  unlock(passphrase: string): Promise<void>;
  lock(): Promise<void>;
  change(current: string, next: string): Promise<void>;
  disable(passphrase: string): Promise<void>;
  /** Erases every protected record and the vault: the way out of a forgotten passphrase. Settings stay. */
  reset(): Promise<void>;
  /** Finishes a migration that stopped partway, when the key is at hand. Not a use. */
  resume(): Promise<void>;
}

/** The unlocked data key, base64, and when it was last used. */
interface SessionCopy {
  key: string;
  lastUsed: number;
}

type Migration = VaultMigration;

const WEAK = `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`;
const UNFINISHED: Record<Migration, string> = {
  seal: "Encryption is on, but some records are not encrypted yet. That continues the next time the extension is used.",
  open: "Turning encryption off stopped partway. It continues the next time the extension is used.",
};

export function createVaultStore({ platform, autoLockMinutes, now = Date.now, iterations = PBKDF2_ITERATIONS }: VaultDeps): Vault {
  let cached: { raw: string; key: CryptoKey } | undefined;
  let sessionTurn: Promise<unknown> = Promise.resolve();

  /** Session reads and writes, one at a time. */
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = sessionTurn.then(run, run);
    sessionTurn = next.catch(() => undefined);
    return next;
  }

  async function isOn(): Promise<boolean> {
    return (await platform.getSetting<unknown>(VAULT_KEY, undefined)) !== undefined;
  }

  async function usableRecord(): Promise<VaultRecord> {
    const raw = await platform.getSetting<unknown>(VAULT_KEY, undefined);
    if (raw === undefined) {
      throw new VaultRefused("wrong-state", "Encryption is off.");
    }
    if (!isVaultRecord(raw)) {
      throw new VaultRefused("damaged", "The encryption record is damaged; erasing is the only way back.");
    }
    return raw;
  }

  async function unwrap(record: VaultRecord, passphrase: string): Promise<CryptoKey> {
    try {
      return await openVault(record, passphrase);
    } catch (error) {
      if (error instanceof WrongPassphrase) {
        throw new VaultRefused("wrong-passphrase", "That passphrase is not right.");
      }
      throw error;
    }
  }

  /**
   * The session copy while it is live, and when it locks unused (null:
   * never). An expired one is removed: that is the auto-lock. Run inside serial.
   */
  async function liveSession(): Promise<(SessionCopy & { locksAt: number | null }) | undefined> {
    const session = sessionCopyOf(await platform.getSessionValue<unknown>(VAULT_SESSION_KEY, undefined));
    if (!session) {
      cached = undefined;
      return undefined;
    }
    const minutes = await autoLockMinutes();
    const locksAt = minutes > 0 ? session.lastUsed + minutes * 60_000 : null;
    if (locksAt !== null && now() >= locksAt) {
      cached = undefined;
      await platform.removeSessionValue(VAULT_SESSION_KEY);
      return undefined;
    }
    return { ...session, locksAt };
  }

  /** The data key, counting this as a use unless `use` is false. Throws VaultLocked without a live session copy. */
  function dataKey(use = true): Promise<CryptoKey> {
    return serial(async () => {
      const session = await liveSession();
      if (!session) {
        throw new VaultLocked();
      }
      if (use) {
        await platform.setSessionValue<SessionCopy>(VAULT_SESSION_KEY, { key: session.key, lastUsed: now() });
      }
      if (cached?.raw !== session.key) {
        cached = { raw: session.key, key: await importKey(session.key) };
      }
      return cached.key;
    });
  }

  /** Unlocked: the data key goes to session storage, used now. */
  function keep(key: CryptoKey): Promise<void> {
    return serial(async () => {
      const raw = await exportKey(key);
      await platform.setSessionValue<SessionCopy>(VAULT_SESSION_KEY, { key: raw, lastUsed: now() });
      cached = { raw, key };
    });
  }

  function forget(): Promise<void> {
    return serial(async () => {
      cached = undefined;
      await platform.removeSessionValue(VAULT_SESSION_KEY);
    });
  }

  /** Every protected key that may hold a record: the fixed ones and each document's bytes, indexed or not. */
  async function protectedKeys(): Promise<string[]> {
    return [...PROTECTED_KEYS, ...(await platform.settingKeys()).filter(isDocumentDataKey)];
  }

  /** Seals every plain protected record; a sealed one is left as it is. */
  async function sealAll(key: CryptoKey): Promise<void> {
    for (const storageKey of await protectedKeys()) {
      const raw = await platform.getSetting<unknown>(storageKey, undefined);
      if (raw !== undefined && !isEnvelope(raw)) {
        await platform.setSetting(storageKey, await sealRecord(key, storageKey, raw));
      }
    }
  }

  /** Opens every sealed protected record back to plain; a plain one is left as it is. */
  async function openAll(key: CryptoKey): Promise<void> {
    for (const storageKey of await protectedKeys()) {
      const raw = await platform.getSetting<unknown>(storageKey, undefined);
      if (isEnvelope(raw)) {
        await platform.setSetting(storageKey, await openRecord(key, storageKey, raw));
      }
    }
  }

  /** Plain again: every record opened first, the vault removed only after, so a failure never strands a sealed record without its key. */
  async function finishOpening(key: CryptoKey): Promise<void> {
    await openAll(key);
    await platform.removeSetting(VAULT_KEY);
    await forget();
  }

  /** One direction of a migration, then its marker removed. */
  async function finish(migration: Migration, key: CryptoKey): Promise<void> {
    await (migration === "seal" ? sealAll(key) : finishOpening(key));
    await platform.removeSetting(VAULT_MIGRATION_KEY);
  }

  /**
   * A migration run now, and once more if it fails (a storage write that
   * failed once often goes through). Failing twice, the marker stays and
   * the next use finishes it; the answer says so.
   */
  async function migrate(migration: Migration, key: CryptoKey): Promise<void> {
    try {
      await finish(migration, key);
    } catch {
      try {
        await finish(migration, key);
      } catch (error) {
        throw new VaultRefused("unfinished", UNFINISHED[migration], { cause: error });
      }
    }
  }

  async function unfinished(): Promise<Migration | null> {
    if (!(await isOn())) {
      return null;
    }
    const marker = await platform.getSetting<unknown>(VAULT_MIGRATION_KEY, undefined);
    return marker === "seal" || marker === "open" ? marker : null;
  }

  async function erasures(): Promise<number> {
    const count = await platform.getSetting<unknown>(VAULT_ERASURES_KEY, 0);
    return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0;
  }

  async function status(): Promise<VaultReport> {
    const erased = await erasures();
    if (!(await isOn())) {
      return { state: "off", locksAt: null, unfinished: null, erasures: erased };
    }
    const pending = await unfinished();
    return serial(async () => {
      const session = await liveSession();
      return session
        ? { state: "unlocked", locksAt: session.locksAt, unfinished: pending, erasures: erased }
        : { state: "locked", locksAt: null, unfinished: pending, erasures: erased };
    });
  }

  return {
    async state() {
      return (await status()).state;
    },

    status,
    unfinished,

    async ensureOpen() {
      if (await isOn()) {
        await dataKey();
      }
    },

    async read(key) {
      if (!(await isOn())) {
        const raw = await platform.getSetting<unknown>(key, undefined);
        // A sealed record with no vault left to open it cannot be read.
        return isEnvelope(raw) ? undefined : raw;
      }
      const dataKeyNow = await dataKey();
      const raw = await platform.getSetting<unknown>(key, undefined);
      // Plain when a migration is half done: read as it is.
      return isEnvelope(raw) ? openRecord(dataKeyNow, key, raw) : raw;
    },

    async write(key, value) {
      if (!(await isOn())) {
        await platform.setSetting(key, value);
        return;
      }
      const dataKeyNow = await dataKey();
      await platform.setSetting(key, await sealRecord(dataKeyNow, key, value));
    },

    async remove(key) {
      await platform.removeSetting(key);
    },

    async enable(passphrase) {
      if (await isOn()) {
        throw new VaultRefused("wrong-state", "Encryption is already on.");
      }
      if (!passphraseAcceptable(passphrase)) {
        throw new VaultRefused("weak-passphrase", WEAK);
      }
      const { record, dataKey: key } = await createVault(passphrase, iterations);
      await platform.setSetting<Migration>(VAULT_MIGRATION_KEY, "seal");
      // The key before the record: a request that finds the vault on finds it unlocked, never locked mid-way.
      await keep(key);
      await platform.setSetting(VAULT_KEY, record);
      await migrate("seal", key);
    },

    async unlock(passphrase) {
      const key = await unwrap(await usableRecord(), passphrase);
      await keep(key);
    },

    lock: forget,

    async change(current, next) {
      const record = await usableRecord();
      if (!passphraseAcceptable(next)) {
        throw new VaultRefused("weak-passphrase", WEAK);
      }
      const key = await unwrap(record, current);
      await platform.setSetting(VAULT_KEY, await rewrapVault(record, key, next, iterations));
      await keep(key);
    },

    async disable(passphrase) {
      const key = await unwrap(await usableRecord(), passphrase);
      await platform.setSetting<Migration>(VAULT_MIGRATION_KEY, "open");
      // Kept in session, so a disable a restart cuts short is finished from it.
      await keep(key);
      await migrate("open", key);
    },

    async reset() {
      if (!(await isOn())) {
        throw new VaultRefused("wrong-state", "Encryption is off.");
      }
      // Counted first, so every open panel drops unsaved edits of what goes, even if this is cut short.
      await platform.setSetting(VAULT_ERASURES_KEY, (await erasures()) + 1);
      // The records next, the vault last: a reset cut short is still locked, and can be run again.
      for (const key of [...(await protectedKeys()), DOCUMENT_ORPHANS_KEY]) {
        await platform.removeSetting(key);
      }
      await platform.removeSetting(VAULT_MIGRATION_KEY);
      await platform.removeSetting(VAULT_KEY);
      await forget();
    },

    async resume() {
      const migration = await platform.getSetting<unknown>(VAULT_MIGRATION_KEY, undefined);
      if (migration === undefined) {
        return;
      }
      if ((migration !== "seal" && migration !== "open") || !(await isOn())) {
        // Nothing left to migrate: the record was never written, or was already removed.
        await platform.removeSetting(VAULT_MIGRATION_KEY);
        return;
      }
      let key: CryptoKey;
      try {
        // Not a use: a status check that resumes must not keep the vault open.
        key = await dataKey(false);
      } catch (error) {
        if (error instanceof VaultLocked) {
          return; // Finished at the next unlock.
        }
        throw error;
      }
      await finish(migration, key);
    },
  };
}

function sessionCopyOf(raw: unknown): SessionCopy | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const { key, lastUsed } = raw as Partial<Record<keyof SessionCopy, unknown>>;
  return typeof key === "string" && typeof lastUsed === "number" ? { key, lastUsed } : undefined;
}
