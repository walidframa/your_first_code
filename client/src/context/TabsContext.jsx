import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { titleFor } from '../lib/tabTitles';
import { panesToKeep, touch } from '../lib/tabPanes';

/**
 * The pages somebody has open, as tabs across the top.
 *
 * A shop does not do one thing at a time. Somebody is halfway through a sale
 * when a customer asks what a phone costs in the other branch, and the honest
 * shape of that is two pages open, not a trail of back buttons.
 *
 * A tab is a live screen. Switching to another one hides the screen you were
 * on rather than throwing it away, so coming back finds the search you had
 * typed, the row you had scrolled to and the dialog you had half filled in,
 * exactly as you left them. The shop asked for this in so many words: a count
 * abandoned because somebody went to look up a price is a count done twice.
 *
 * They used to be a list of places, each re-read from the server on arrival,
 * to keep half a dozen screens from polling behind a till on an old tablet.
 * The cost of keeping them is paid differently now: a hidden screen does not
 * reload on changes made elsewhere — it reloads once, when it is next looked
 * at (see lib/live.js and lib/revalidate.js) — and only the tabs looked at
 * this session are mounted, up to a cap (see lib/tabPanes.js). The cart is
 * still in session storage as well, because a reload must not lose a sale.
 */

const TabsContext = createContext(null);

export { titleFor };

const STORAGE_KEY = 'pos_tabs';

export function TabsProvider({ children }) {
  const location = useLocation();
  const navigate = useNavigate();

  /*
   * Session storage rather than local: tabs are what this person is doing now,
   * not a preference. A till left open overnight should come back to a clean
   * screen, and the next cashier should not inherit somebody else's morning.
   */
  const [tabs, setTabs] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(saved) ? saved.filter((t) => typeof t?.path === 'string') : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
    } catch {
      /* A tab bar is not worth failing over when storage is full or blocked. */
    }
  }, [tabs]);

  /*
   * Wherever the app goes, that place is open — however it was reached. A tab
   * bar that only knows about pages opened by clicking a tab is a tab bar that
   * disagrees with the screen, which is worse than not having one.
   */
  const path = location.pathname;
  useEffect(() => {
    setTabs((prev) =>
      prev.some((t) => t.path === path) ? prev : [...prev, { path, title: titleFor(path) }],
    );
  }, [path]);

  /*
   * Which tabs have a screen behind them — every one looked at since the page
   * loaded, most recent first. Not stored: a reload starts from nothing, and
   * each tab gets its screen back the first time it is opened.
   */
  const [recent, setRecent] = useState([]);
  useEffect(() => {
    setRecent((prev) => touch(prev, path));
  }, [path]);
  const panes = useMemo(() => panesToKeep(tabs, recent, path), [tabs, recent, path]);

  const close = useCallback(
    (target) => {
      setTabs((prev) => {
        const next = prev.filter((t) => t.path !== target);
        /*
         * Closing the page you are looking at has to land somewhere. The one
         * to its left is what every other tabbed thing does, and the register
         * is where a shop belongs when nothing else is open.
         */
        if (target === path) {
          const at = prev.findIndex((t) => t.path === target);
          const fallback = next[Math.max(0, at - 1)]?.path || '/';
          navigate(fallback);
        }
        return next;
      });
    },
    [path, navigate],
  );

  /**
   * Tidy the strip without leaving the page.
   *
   * It used to clear every tab and go to the register, which turned "put these
   * away" into "and lose what I was doing". Somebody eight tabs deep who wants
   * one screen back was being sent to the till and made to walk to it again.
   *
   * So the page in front of them stays — it is the one they are looking at,
   * and closing it is not what they asked for. Everything else goes, and
   * nothing navigates.
   */
  const closeAll = useCallback(() => {
    setTabs((prev) => prev.filter((t) => t.path === path));
  }, [path]);

  const value = useMemo(
    () => ({ tabs, panes, active: path, close, closeAll, open: (to) => navigate(to) }),
    [tabs, panes, path, close, closeAll, navigate],
  );

  return <TabsContext.Provider value={value}>{children}</TabsContext.Provider>;
}

export function useTabs() {
  const ctx = useContext(TabsContext);
  if (!ctx) throw new Error('useTabs must be used within TabsProvider');
  return ctx;
}
