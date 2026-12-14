// Where the background keeps things in extension storage. The profile, the
// document index, each document's bytes, and the remembered sites are
// protected: sealed by the vault when encryption is on. Everything else here
// is stored in the clear.

export const SETTINGS_KEY = "settings";
export const PROFILE_KEY = "profile";
export const DOCUMENTS_KEY = "documents";
/**
 * Fields the user confirmed, per site: a frame's hostname, the field's
 * signature, and the key it takes. No value, no answer, no document.
 */
export const SITE_MAPPINGS_KEY = "site-mappings";
/**
 * Ids whose bytes may exist without an index entry. An id is written here
 * before its bytes are touched (adding, removing) and cleared once the
 * operation completes, so whatever a failure or a restart leaves behind is
 * known, and the next document operation deletes it. Ids only, in the clear.
 */
export const DOCUMENT_ORPHANS_KEY = "document-orphans";

const DOCUMENT_DATA_PREFIX = "document:";

/** Where a stored document's bytes live, base64. */
export function documentDataKey(id: string): string {
  return `${DOCUMENT_DATA_PREFIX}${id}`;
}

/** Whether a storage key holds a document's bytes. */
export function isDocumentDataKey(key: string): boolean {
  return key.startsWith(DOCUMENT_DATA_PREFIX);
}

/** The protected keys that exist whatever is stored; each document's bytes come on top (isDocumentDataKey). */
export const PROTECTED_KEYS = [PROFILE_KEY, DOCUMENTS_KEY, SITE_MAPPINGS_KEY] as const;

/** The vault record: how the passphrase derives the key that unwraps the data key. In the clear. */
export const VAULT_KEY = "vault";
/**
 * Set while every protected record is being sealed ("seal") or opened
 * ("open"), and cleared when that is done, so a migration a crash or a
 * restart interrupted is finished the next time the key is at hand.
 */
export const VAULT_MIGRATION_KEY = "vault-migration";
/** The unlocked data key and when it was last used, in session (memory-only) storage. */
export const VAULT_SESSION_KEY = "vault-session";
/**
 * How many times everything was erased, counted up as an erase begins. In
 * the clear, a number only: it tells another open panel that an erase, not a
 * turn-off, ended encryption, so it drops unsaved edits of erased data.
 */
export const VAULT_ERASURES_KEY = "vault-erasures";

/** Local UI preference for the one-time store review footer. In the clear (no profile or page data). */
export const REVIEW_PROMPT_KEY = "review-prompt";

/** What an open panel watches to follow a change another window or the background made. */
export const VAULT_WATCHED_KEYS = [VAULT_KEY, VAULT_MIGRATION_KEY, VAULT_ERASURES_KEY, VAULT_SESSION_KEY, SETTINGS_KEY] as const;
