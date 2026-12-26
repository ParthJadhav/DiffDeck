import { findFileCard } from "./diffDom.js";

const RENDER_RETRY_ATTEMPTS = 160;
const RENDER_RETRY_MS = 50;

/**
 * Pierre renders each file into shadow DOM asynchronously, so a requested
 * line or note may not exist yet. Check for a remounted card or a newly
 * attached shadow root every 50 ms. Only search an existing card again
 * after its contents change. Stop after 160 checks, or on cancellation.
 */
export function retryUntilRendered(path: string, attempt: () => boolean): () => void {
  let attempts = 0;
  let timer = 0;
  let card: HTMLElement | null = null;
  let shadow: ShadowRoot | null = null;
  let dirty = true;
  const observer = new MutationObserver(() => {
    dirty = true;
  });
  const options = { childList: true, subtree: true, attributes: true };
  const run = () => {
    const nextCard = findFileCard(path);
    const nextShadow = nextCard?.querySelector("diffs-container")?.shadowRoot ?? null;
    if (dirty || nextCard !== card || nextShadow !== shadow) {
      observer.disconnect();
      card = nextCard;
      shadow = nextShadow;
      if (attempt()) return;
      dirty = false;
      if (card != null) observer.observe(card, options);
      if (shadow != null) observer.observe(shadow, options);
    }
    attempts += 1;
    if (attempts < RENDER_RETRY_ATTEMPTS) timer = window.setTimeout(run, RENDER_RETRY_MS);
    else observer.disconnect();
  };
  const frame = window.requestAnimationFrame(run);
  return () => {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    observer.disconnect();
  };
}
