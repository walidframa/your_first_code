import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Globe, Store, Truck } from 'lucide-react';
import { useBranch } from '../context/BranchContext';
import { cx } from './ui';

/**
 * Which shop you are looking at.
 *
 * High in the rail and always visible, because it changes the meaning of every
 * figure below it: the stock on the tiles, the drawer, the day's takings, the
 * profit. Somebody reading the wrong branch's numbers as their own is the
 * failure this is placed to prevent, so it says the name rather than hiding it
 * behind a menu.
 *
 * For a cashier — pinned to their counter — it is a label, not a control. There
 * is nothing to choose, and a dropdown that refuses every choice is worse than
 * plain text.
 */
/**
 * @param {object} props
 * @param {boolean} props.expanded  Wide enough for a name beside the icon.
 * @param {'chip'|'block'} [props.look]  `chip` is the compact pill the top bar
 *   wears; `block` is the identity card at the foot of the rail — the branch
 *   name as a line of its own with a caption under it, the way the shop's
 *   name sits at the top.
 * @param {'down'|'up'} [props.drop]  Which way the list opens. At the foot of
 *   the rail there is no room below, so it opens upward.
 */
export default function BranchSwitcher({ expanded, look = 'chip', drop = 'down' }) {
  const { branch, branches, canSwitch, switchTo, incoming, loaded, viewingAll, setViewingAll, total } =
    useBranch();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Nothing to say until the app knows where it is, and a single-branch shop
  // should not carry a picker for a choice it does not have.
  if (!loaded || !branch) return null;
  /*
   * `total` rather than what this person can see.
   *
   * Somebody pinned to a counter is sent one branch — their own — so counting
   * that list hid the name from a clerk at Saida exactly as it hid it from a
   * shop that has only one counter. The first is right and the second was not:
   * a clerk who cannot see which shop the till belongs to cannot check they are
   * ringing up against the right shelf.
   */
  if (!canSwitch && (total ?? branches.length) <= 1) return null;

  const label = viewingAll ? 'All branches' : branch.name;
  /* A phone's top bar has room for a code, not a name: "Main bra…" said less
     than "MAIN" does. The full name stays in the title and on wider screens. */
  const short = viewingAll ? 'All' : branch.code || branch.name;

  const block = look === 'block';
  /*
   * What the second line of the block says. The name alone is the chip's job;
   * the block has room to say what kind of place this is, and — when a box is
   * on its way — the one thing about it worth knowing before opening Stock.
   */
  const caption = viewingAll
    ? 'Every branch, reading only'
    : incoming > 0
      ? `${incoming} on the way here`
      : branch?.is_warehouse
        ? 'Warehouse · stock only'
        : 'Current branch';

  if (!canSwitch) {
    return (
      <div
        data-branch-chip=""
        title={label}
        className={cx(
          'mb-2 flex items-center rounded-lg bg-rail-raised/60 text-rail-ink',
          block ? 'py-2' : 'py-1.5',
          expanded ? 'gap-2 px-2.5' : 'justify-center px-1',
        )}
      >
        <Store size={block ? 16 : 14} className="shrink-0 text-rail-muted" />
        {expanded && (
          <span className={cx('truncate font-medium', block ? 'text-sm' : 'text-xs')}>{label}</span>
        )}
      </div>
    );
  }

  return (
    <div ref={ref} className="relative mb-2">
      <button
        onClick={() => setOpen((v) => !v)}
        data-branch-chip=""
        title={`Branch: ${label}`}
        aria-label={`Branch: ${label}. Change branch`}
        aria-expanded={open}
        className={cx(
          'flex w-full items-center text-rail-ink transition hover:bg-rail-edge',
          block ? 'rounded-xl bg-rail-raised' : 'rounded-lg bg-rail-raised py-1.5',
          block && (expanded ? 'gap-2.5 p-2' : 'justify-center py-2'),
          !block && (expanded ? 'gap-2 px-2.5' : 'justify-center px-1'),
        )}
      >
        {/* The block's icon is solid, like the shop's mark at the head of the
            rail: a tint would read on navy and vanish on a white rail. */}
        {block ? (
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-600 text-white">
            <Store size={16} />
          </span>
        ) : (
          <Store size={14} className="shrink-0 text-brand-400" />
        )}
        {expanded && block && (
          <>
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-semibold leading-tight">{label}</span>
              <span className="block truncate text-[11px] leading-tight text-rail-muted">{caption}</span>
            </span>
            <ChevronDown
              size={14}
              className={cx('shrink-0 text-rail-muted transition-transform', drop === 'up' && 'rotate-180')}
            />
          </>
        )}
        {expanded && !block && (
          <>
            <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
              <span className="sm:hidden">{short}</span>
              <span className="hidden sm:inline">{label}</span>
            </span>
            <ChevronDown size={13} className="shrink-0 text-rail-muted" />
          </>
        )}
        {/*
          * A box waiting to be received is stock this shop cannot sell yet, so
          * it is worth a mark on the rail rather than only on the screen nobody
          * has opened. The block already says so in words when it is wide, so
          * the count sits on it only when there is no room for the words.
          */}
        {incoming > 0 && !(block && expanded) && (
          <span
            className={cx(
              'flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold text-white',
              expanded ? '' : 'absolute -top-1 -right-1',
            )}
            title={`${incoming} transfer${incoming === 1 ? '' : 's'} on the way here`}
          >
            {incoming}
          </span>
        )}
      </button>

      {open && (
        <div
          className={cx(
            'absolute left-0 z-50 w-56 overflow-hidden rounded-xl bg-white py-1 shadow-xl ring-1 ring-slate-900/10',
            drop === 'up' ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
        >
          <p className="px-3 py-1.5 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
            Branch
          </p>
          {branches.map((b) => (
            <button
              key={b.id}
              onClick={() => {
                setViewingAll(false);
                switchTo(b.id);
                setOpen(false);
              }}
              className={cx(
                'flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition hover:bg-slate-50',
                b.id === branch.id && !viewingAll ? 'font-medium text-slate-900' : 'text-slate-600',
              )}
            >
              <span className="min-w-0 flex-1 truncate">
                {b.name}
                {b.is_main && <span className="ml-1.5 text-[10px] text-slate-400">main</span>}
                {b.is_warehouse && <span className="ml-1.5 text-[10px] text-slate-400">warehouse</span>}
                {!b.active && <span className="ml-1.5 text-[10px] text-red-500">closed</span>}
              </span>
              {b.id === branch.id && !viewingAll && (
                <Check size={14} className="shrink-0 text-brand-600" />
              )}
            </button>
          ))}
          {/*
            * The whole company, for whoever is allowed to see it.
            *
            * Below the branches rather than above, because it is the unusual
            * choice: the ordinary answer to "which shop am I in" is one of the
            * shops. It reads rather than writes — a sale still belongs to the
            * counter it was rung up on — so the note underneath says so, since
            * a mode that silently changed where a sale landed would be worse
            * than no mode at all.
            */}
          {branches.length > 1 && (
            <button
              onClick={() => {
                setViewingAll(!viewingAll);
                setOpen(false);
              }}
              className={cx(
                'mt-1 flex w-full items-center gap-2 border-t border-slate-100 px-3 py-2 text-left text-sm transition hover:bg-slate-50',
                viewingAll ? 'font-medium text-slate-900' : 'text-slate-600',
              )}
            >
              <Globe size={14} className="shrink-0 text-slate-400" />
              <span className="min-w-0 flex-1 truncate">All branches</span>
              {viewingAll && <Check size={14} className="shrink-0 text-brand-600" />}
            </button>
          )}
          {viewingAll && (
            <p className="px-3 pb-2 text-[11px] leading-snug text-slate-500">
              Reading only. Anything you ring up or write still belongs to {branch.name}.
            </p>
          )}
          {incoming > 0 && (
            <p className="mt-1 flex items-center gap-1.5 border-t border-slate-100 px-3 py-2 text-xs text-amber-700">
              <Truck size={13} /> {incoming} on the way to {branch.name}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
