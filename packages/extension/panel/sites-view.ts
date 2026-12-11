// Pure view-model for the "Remembered fields" settings: the sites the
// background keeps field choices for, as rows and sentences.

import type { SiteSummary } from "@offline-autofill/shared";

export const SITES_INTRO =
  "When you assign a field by hand, or fill a field the local model placed, Offline Autofill remembers which item it takes on that site, so the next visit needs neither. It keeps the site’s name and the field’s description, never what you filled.";
export const SITES_EMPTY = "No sites remembered yet.";

export interface SiteRow {
  host: string;
  /** The host as shown: a long one loses its middle, never the domain that tells sites apart. */
  display: string;
  detail: string;
  /** The forget button's accessible name. */
  forgetLabel: string;
}

export function siteRows(sites: readonly SiteSummary[]): SiteRow[] {
  return sites.map((site) => ({
    host: site.host,
    display: shortHost(site.host),
    detail: `${site.fields} field${site.fields === 1 ? "" : "s"}`,
    forgetLabel: `Forget ${site.host}`,
  }));
}

const MAX_HOST = 30;

/** "careers-portal-with-a-long-name.example.com" as "careers-port…example.com": the start and the domain stay. */
export function shortHost(host: string): string {
  if (host.length <= MAX_HOST) {
    return host;
  }
  const domain = host.split(".").slice(-2).join(".");
  // The domain when it leaves room for a recognizable start; otherwise an even cut.
  const tail = domain.length <= MAX_HOST - 9 ? domain.length : Math.floor((MAX_HOST - 1) / 2);
  return `${host.slice(0, MAX_HOST - 1 - tail)}…${host.slice(-tail)}`;
}

export function forgottenText(host: string | undefined): string {
  return host === undefined ? "Forgot every site." : `Forgot ${host}.`;
}
