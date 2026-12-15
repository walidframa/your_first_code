/**
 * Which open tabs keep their screen mounted.
 *
 * Every tab somebody has looked at since the page loaded stays mounted, so
 * going back to it finds the filters, the scroll position and the half-typed
 * form exactly as they were. A tab restored from storage but not yet opened
 * is only a place; it gets a screen the first time it is looked at, so a till
 * that comes back with eight tabs does not load eight screens at once.
 *
 * Capped, because each live screen is memory and layout on a tablet that is
 * not new. Past the cap the one looked at longest ago is let go — it stays
 * on the bar, and comes back fresh when it is opened.
 */
export const MAX_PANES = 8;

/**
 * The paths to keep mounted, in tab order.
 *
 * `tabs` are the open tabs; `recent` is every path looked at this page load,
 * most recent first; `active` is the one on show now. The active path is
 * always kept, whatever the cap says.
 */
export function panesToKeep(tabs, recent, active, max = MAX_PANES) {
  const open = new Set(tabs.map((t) => t.path));
  const keep = new Set([active]);
  for (const path of recent) {
    if (keep.size >= max) break;
    if (open.has(path)) keep.add(path);
  }
  return tabs.map((t) => t.path).filter((p) => keep.has(p));
}

/** `recent`, with `path` moved to the front. */
export function touch(recent, path) {
  return [path, ...recent.filter((p) => p !== path)];
}
