import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Routes, useLocation } from 'react-router';
import { useTabs } from '../context/TabsContext';
import { TabPaneContext } from '../context/TabPaneContext';
import { SHELL_ROUTES } from '../shellRoutes';
import { cx } from './ui';

/**
 * The open tabs' screens, all mounted, one of them showing.
 *
 * Each tab is a `<Routes>` of its own, matched against the tab's address
 * rather than the browser's, so the screen behind an inactive tab goes on
 * thinking it is at its own address — its search params, its order number —
 * while the browser's bar shows the tab in front. The router scopes
 * `useLocation` and `useNavigate` to the location it was given, which is
 * what makes this work without each screen knowing about it.
 *
 * Hidden by visibility rather than by display. A screen taken out of layout
 * forgets how far it was scrolled and measures its lists as zero rows tall;
 * one that is merely invisible keeps both. `inert` keeps the keyboard and the
 * screen reader out of it, so Tab never lands on a field nobody can see.
 *
 * Keyed on the branch, so switching branches still rebuilds every screen —
 * nearly every one fetches on mount, and remounting is what makes "the shop
 * I am looking at changed" correct by construction.
 */
export default function TabPanes({ branchKey }) {
  const { panes, active } = useTabs();
  /*
   * The one on show comes first in the document. Nothing visual depends on
   * the order — the others are invisible — but anything that reads the page
   * from the top (a screen reader, a test looking for "the search box") finds
   * the screen in front before the ones behind it, as it did when there was
   * only ever one screen. React keeps each pane's state across the reorder;
   * it moves the node rather than rebuilding it.
   */
  const ordered = [active, ...panes.filter((p) => p !== active)].filter((p) => panes.includes(p));
  return (
    <div key={branchKey} data-tab-panes="" className="relative min-h-0 flex-1 overflow-hidden">
      {ordered.map((path) => (
        <TabPane key={path} path={path} active={path === active} />
      ))}
    </div>
  );
}

function TabPane({ path, active }) {
  const location = useLocation();
  /*
   * The address this screen last had while it was in front, search and state
   * included — a tab is keyed on its path, but the screen may have been opened
   * at `?number=…`, and must keep seeing that after another tab goes in front.
   */
  const last = useRef(location);
  /*
   * Coming back *with a new address* is an arrival, not a return.
   *
   * Raising a document ends with "open the list, showing the paper just
   * saved": `/admin/documents?document=12`. The list reads that once, when it
   * mounts — deliberately, so closing the paper does not reopen it — and when
   * there was one screen at a time the list was mounted afresh on the way
   * back, and read it. Kept alive, it had already read its address, and the
   * new paper never opened. So a tab that comes back in front at a different
   * search or state than it last showed is rebuilt, the way it always was;
   * one that comes back to its bare path — the strip, the rail — is kept,
   * with everything on it. A screen changing its own search while in front,
   * the way a list writes its filter into the address, is neither: it never
   * left.
   *
   * Decided while rendering, not in an effect afterwards. The screen about to
   * be replaced must never be shown the new address: the label screen reads
   * `?product=` and clears it the moment it sees it, and an effect-driven
   * rebuild let the old screen see the address for one render, eat the
   * parameter, and hand the fresh screen a bare path with nothing to load.
   * Setting state during render makes React re-render this component before
   * anything below it is touched, so the old screen is unmounted unseen.
   */
  const [wasActive, setWasActive] = useState(active);
  const [arrival, setArrival] = useState(0);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) {
      const prev = last.current;
      const explicit = location.search !== '' || location.state != null;
      if (explicit && (location.search !== prev.search || location.state !== prev.state)) {
        setArrival((n) => n + 1);
      }
    }
  }
  useLayoutEffect(() => {
    if (active) last.current = location;
  }, [active, location]);
  const shown = active ? location : last.current;

  const value = useMemo(() => ({ active }), [active]);
  return (
    <div
      className={cx(
        'absolute inset-0 flex flex-col',
        active ? 'animate-page-in' : 'invisible pointer-events-none',
      )}
      inert={!active}
      aria-hidden={active ? undefined : true}
      data-tab-pane={path}
      data-tab-active={active ? 'true' : 'false'}
    >
      <TabPaneContext.Provider value={value}>
        <div key={arrival} className="flex min-h-0 flex-1 flex-col">
          <Routes location={shown}>{SHELL_ROUTES}</Routes>
        </div>
      </TabPaneContext.Provider>
    </div>
  );
}
