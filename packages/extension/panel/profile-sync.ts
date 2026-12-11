// Pure view-model for keeping the profile editor in step with writes made
// elsewhere (another panel, an import, Save answers): what to do when the
// stored profile changes, and what to say when a save meets a conflict.
// No DOM, so each decision is unit tested; main.ts renders and wires.

import { sameProfile, sectionSpec, type Profile, type ProfilePart } from "@offline-autofill/core";

/**
 * What the editor does when the stored profile changed: nothing when it is
 * what the editor started from (this panel's own write, or no change);
 * reload when the editor holds no unsaved edits; otherwise keep the edits
 * and say so, since the save will lay them onto the new profile.
 */
export function followStoredProfile(base: Profile, stored: Profile, dirty: boolean): "none" | "reload" | "note" {
  if (sameProfile(base, stored)) {
    return "none";
  }
  return dirty ? "note" : "reload";
}

export const CHANGED_ELSEWHERE = "Your profile was changed in another window. Saving keeps those changes and adds yours.";

function partLabel(part: ProfilePart): string {
  return part === "answers" ? "Saved answers" : sectionSpec(part).label;
}

function listed(labels: string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? "";
  }
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)!}`;
}

/**
 * Why a save was refused, and what to do: the parts both sides changed, and
 * the two ways out. The editor then shows the stored profile with the
 * user's edits laid on it, so Save again keeps the user's version of those
 * parts (and everything else of theirs), and Load saved profile drops the edits.
 */
export function conflictText(parts: readonly ProfilePart[]): string {
  const names = listed(parts.map(partLabel));
  const verb = parts.length === 1 ? "was" : "were";
  return `${names} ${verb} also changed in another window, so nothing was saved. Save again to keep your version, or load the saved profile to drop your changes.`;
}
