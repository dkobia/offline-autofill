// Shows the user which control a review row fills: one outline drawn over
// the control, scrolled into view on request. The outline is the
// extension's own element, outside any form, and carries no value; the
// control itself is never touched, so highlighting changes nothing a page
// reads from its form.

import { resolveRef } from "./selector";

/** Marks the outline, so it is found again and never mistaken for the page's. */
export const HIGHLIGHT_ATTRIBUTE = "data-offline-autofill-highlight";

/** Room between the control and the outline, in CSS pixels. */
const GAP = 3;

export interface HighlightOptions {
  /** Bring the control into view. Off for a pointer passing over the review, so the page never moves under it. */
  scroll?: boolean;
}

/** What tears down the outline shown in a document: its element and its listeners. */
const shown = new WeakMap<Document, () => void>();

/**
 * What a ref's outline goes around: a radio's group (the ref names its
 * first radio), or, for a control with no box of its own (a file input
 * hidden behind a styled button), its nearest ancestor that has one.
 * Undefined when nothing on the way has a box (a collapsed section): an
 * outline there would sit at the corner of the page, over nothing.
 */
export function highlightTarget(document: Document, ref: string): Element | undefined {
  const element = resolveRef(document, ref);
  if (!element) {
    return undefined;
  }
  const start = element.tagName === "INPUT" && element.getAttribute("type")?.toLowerCase() === "radio" ? radioGroup(element) : element;
  for (let node: Element | null = start; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (hasBox(node)) {
      return node;
    }
  }
  return undefined;
}

/**
 * What holds a radio's group and nothing else: its fieldset or radiogroup
 * when that holds no other control (so the question's legend is inside),
 * otherwise the smallest element around every radio of the name; never a
 * section-wide fieldset, which would outline the whole section.
 */
function radioGroup(radio: Element): Element {
  const name = radio.getAttribute("name");
  const scope = radio.closest("form") ?? radio.ownerDocument;
  const radios = name
    ? Array.from(scope.querySelectorAll("input")).filter((input) => input.getAttribute("type")?.toLowerCase() === "radio" && input.getAttribute("name") === name)
    : [radio];
  const holdsOnly = (container: Element) =>
    radios.every((input) => container.contains(input)) &&
    Array.from(container.querySelectorAll("input, select, textarea")).every((control) => radios.includes(control as HTMLInputElement));
  const labelled = radio.closest("fieldset, [role=radiogroup]");
  if (labelled && holdsOnly(labelled)) {
    return labelled;
  }
  let node: Element = radio;
  while (node.parentElement && !radios.every((input) => node.contains(input))) {
    node = node.parentElement;
  }
  return node;
}

/** Below this, a box is the screen-reader-only pattern (1px, clipped), not something a person sees. */
const MIN_BOX = 3;

/**
 * Whether an element shows a box a person could find. A control hidden the
 * screen-reader-only way (a 1px box, or one clipped to nothing) has none,
 * whatever size it reports, so the outline goes around what shows instead.
 */
function hasBox(element: Element): boolean {
  if (typeof element.getBoundingClientRect !== "function") {
    return false;
  }
  const rect = element.getBoundingClientRect();
  if (rect.width < MIN_BOX || rect.height < MIN_BOX) {
    return false;
  }
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
  return !style || !clippedAway(style);
}

function clippedAway(style: CSSStyleDeclaration): boolean {
  const clip = style.getPropertyValue("clip").replace(/\s+/g, "");
  if (/^rect\(0(px)?,?0(px)?,?0(px)?,?0(px)?\)$/.test(clip) || clip === "rect(1px,1px,1px,1px)") {
    return true;
  }
  return /inset\((50|100)%/.test(style.getPropertyValue("clip-path"));
}

/** Outlines the control a ref names, replacing any outline already shown; false when the ref names nothing. */
export function showHighlight(document: Document, ref: string, options: HighlightOptions = {}): boolean {
  clearHighlight(document);
  const target = highlightTarget(document, ref);
  if (!target) {
    return false;
  }
  const overlay = document.createElement("div");
  overlay.setAttribute(HIGHLIGHT_ATTRIBUTE, "");
  overlay.setAttribute("aria-hidden", "true");
  // Inline and !important, so a page's own styles cannot hide or restyle it.
  // Ink with a light halo reads on light and dark pages alike.
  const style = [
    "position: fixed",
    "pointer-events: none",
    "z-index: 2147483647",
    "box-sizing: border-box",
    "margin: 0",
    "padding: 0",
    "border: 2px solid #1f2328",
    "border-radius: 4px",
    "box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.9), 0 0 0 6px rgba(31, 35, 40, 0.18)",
    "background: transparent",
  ];
  overlay.setAttribute("style", style.map((rule) => `${rule} !important`).join("; "));

  const place = () => {
    if (typeof target.getBoundingClientRect !== "function") {
      return;
    }
    const rect = target.getBoundingClientRect();
    overlay.style.setProperty("top", `${rect.top - GAP}px`, "important");
    overlay.style.setProperty("left", `${rect.left - GAP}px`, "important");
    overlay.style.setProperty("width", `${rect.width + GAP * 2}px`, "important");
    overlay.style.setProperty("height", `${rect.height + GAP * 2}px`, "important");
  };
  place();
  document.documentElement.append(overlay);

  // Fixed to the viewport, so it follows the control through any scroll
  // (the page's or an inner container's) and any resize while shown.
  const view = document.defaultView;
  let frame: number | undefined;
  const follow = () => {
    if (frame !== undefined || !view) {
      return;
    }
    frame = view.requestAnimationFrame(() => {
      frame = undefined;
      place();
    });
  };
  view?.addEventListener("scroll", follow, { capture: true, passive: true });
  view?.addEventListener("resize", follow, { passive: true });
  shown.set(document, () => {
    view?.removeEventListener("scroll", follow, { capture: true });
    view?.removeEventListener("resize", follow);
    if (frame !== undefined) view?.cancelAnimationFrame(frame);
    overlay.remove();
  });

  if (options.scroll && typeof target.scrollIntoView === "function") {
    const reduced = view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    // Sideways only as far as needed: a field already in view horizontally stays put.
    target.scrollIntoView({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" });
  }
  return true;
}

/** Removes the outline, if one is shown; also any left by an earlier copy of the script. */
export function clearHighlight(document: Document): void {
  shown.get(document)?.();
  shown.delete(document);
  for (const stale of document.querySelectorAll(`[${HIGHLIGHT_ATTRIBUTE}]`)) {
    stale.remove();
  }
}
