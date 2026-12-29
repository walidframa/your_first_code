import { useNavigate } from 'react-router';
import { ArrowLeft, X } from 'lucide-react';
import { useTabs } from '../context/TabsContext';
import { cx } from './ui';
import { ADMIN_NAV, COUNTER_NAV } from '../lib/nav';

/*
 * The icon a tab wears: the same one its screen has in the menu.
 *
 * Looked up rather than stored on the tab, so a tab restored from an earlier
 * session picks up whatever the menu shows today. An exact match first, then
 * the longest menu entry the path sits under — a product's edit screen wears
 * the Products icon, a repair the Repairs one. The register is excluded from
 * the prefix match because every path sits under "/".
 */
const MENU_ITEMS = [...COUNTER_NAV, ...ADMIN_NAV.flatMap((group) => group.items)];

function iconFor(path) {
  const exact = MENU_ITEMS.find((item) => item.to === path);
  if (exact) return exact.icon;
  const under = MENU_ITEMS.filter((item) => item.to !== '/' && path.startsWith(`${item.to}/`)).sort(
    (a, b) => b.to.length - a.to.length,
  )[0];
  return under?.icon ?? null;
}

/**
 * Back, and the pages that are open.
 *
 * One strip above the page rather than a back button repeated inside every
 * screen: a control that means the same thing everywhere belongs in one place,
 * and a shop that learns where it is once should never have to look for it
 * again.
 *
 * Back is the browser's own history, not "the tab to the left". Those are
 * different questions — going back from an order you opened from a search
 * should return to the search, whether or not it has a tab.
 */
export default function TabBar() {
  const { tabs, active, close, closeAll, open } = useTabs();
  const navigate = useNavigate();

  // With one tab there is nothing to switch between, and the strip would be a
  // row of chrome above a screen that needs its height.
  if (tabs.length <= 1) {
    return (
      <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-1.5">
        <BackButton onClick={() => navigate(-1)} />
      </div>
    );
  }

  return (
    <nav
      aria-label="Open pages"
      className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-1.5"
    >
      <BackButton onClick={() => navigate(-1)} />

      {/* Scrolls rather than wraps: a second row of tabs would push the page
          down every time somebody opened one more. */}
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const current = tab.path === active;
          const Icon = iconFor(tab.path);
          return (
            <div
              key={tab.path}
              /*
               * The open page is marked by a rule under it, not by a coloured
               * outline round it.
               *
               * It used to be a green fill inside a green ring carrying green
               * text — three signals for one quiet fact, and the shape of a
               * button, so the tab you were already looking at was the loudest
               * thing on the bar and looked like something to press. An
               * underline says the same thing once, and says it where the eye
               * already is: along the edge the strip shares with the page.
               */
              className={cx(
                'group relative flex shrink-0 items-center gap-1 rounded-t-lg py-1 pr-1 pl-3 text-sm transition',
                'after:absolute after:inset-x-2 after:-bottom-1.5 after:h-0.5 after:rounded-full after:transition-colors',
                current
                  ? 'font-medium text-slate-900 after:bg-brand-600'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 after:bg-transparent',
              )}
            >
              <button
                type="button"
                onClick={() => open(tab.path)}
                className="flex max-w-[14rem] items-center gap-1.5"
                aria-current={current ? 'page' : undefined}
              >
                {Icon && (
                  <Icon
                    size={14}
                    className={cx('shrink-0', current ? 'text-brand-600' : 'text-slate-400')}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{tab.title}</span>
              </button>
              <button
                type="button"
                onClick={() => close(tab.path)}
                aria-label={`Close ${tab.title}`}
                className={cx(
                  'rounded p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-900',
                  // Always visible on the open one, and on hover for the rest:
                  // a row of crosses is a row of things to press by accident.
                  current ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100',
                )}
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
      </div>

      {/*
        * Words where there is room for them, a cross where there is not.
        *
        * "Close the rest" is a third of a phone's bar, and it was spending it
        * to explain a button nobody presses by accident — while the tabs it
        * talks about were squeezed down to four letters and a fade.
        */}
      <button
        type="button"
        onClick={closeAll}
        aria-label="Close the rest"
        title="Close the rest"
        className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
      >
        <X size={15} className="sm:hidden" />
        <span className="hidden sm:inline">Close the rest</span>
      </button>
    </nav>
  );
}

function BackButton({ onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Back to the previous page"
      title="Back"
      className="shrink-0 rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
    >
      <ArrowLeft size={18} />
    </button>
  );
}
