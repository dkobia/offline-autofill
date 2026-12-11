// What storage.onChanged reports, reduced to what a listener may know: which
// watched key appeared, went, or changed, and where. Values are dropped here,
// before any handler sees them: the session area holds the vault's data key.
// The same on both browsers, so both platforms use it.

import type { StorageChange } from "./types";

/** One key's change as the browser reports it. */
interface RawChange {
  oldValue?: unknown;
  newValue?: unknown;
}

export function storageChangesOf(changes: Record<string, RawChange>, areaName: string, keys: readonly string[]): StorageChange[] {
  if (areaName !== "local" && areaName !== "session") {
    return [];
  }
  const result: StorageChange[] = [];
  for (const key of keys) {
    const raw = changes[key];
    if (!raw) {
      continue;
    }
    const change = raw.oldValue === undefined ? "added" : raw.newValue === undefined ? "removed" : "changed";
    result.push({ key, area: areaName, change });
  }
  return result;
}
