import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Only the rows somebody can actually see.
 *
 * A catalogue of eighteen hundred products is eighteen hundred table rows, and
 * each one carries a thumbnail, two badges and four buttons. That is tens of
 * thousands of elements the browser has to lay out, paint and keep in memory —
 * and every scroll asks it to do the work again for rows nobody is looking at.
 * The screen goes from instant to sticky somewhere around a thousand products,
 * which is exactly the size a real shop's catalogue reaches.
 *
 * So the table renders the slice in the window and two spacer rows: one holding
 * open the space above, one below. The scrollbar is the height it always was,
 * the scroll position means what it always meant, and Ctrl+F is the only thing
 * that notices — which is why the search box exists.
 *
 * Written here rather than pulled in: it is sixty lines against a dependency,
 * and the one thing this has to get right — a row height that is measured
 * rather than guessed — is the thing a general-purpose library asks you to
 * configure anyway.
 */
/** The fewest rows the window ever holds, when the list has that many. */
const FLOOR = 60;

export function useWindowedRows({ keys, estimate = 44, overscan = 10 }) {
  const scrollRef = useRef(null);
  const count = keys.length;

  /*
   * Every row's height, measured, remembered by the row's key.
   *
   * One height for every row was the first version, and it held until a
   * product name was allowed to wrap. A row with a two-line name is sixteen
   * pixels taller than its neighbours, and a window that believes every row
   * is forty-four pixels drifts by that much each time such a row scrolls out
   * of the top — the whole catalogue hopping upward while somebody tries to
   * read it. So each row is measured once it has been on the screen, and the
   * rows that have not been yet are given the average of the ones that have.
   *
   * By key rather than by position, because a product's row is the same
   * height whichever search it turns up in: filtering the list to three rows
   * and back to two thousand loses nothing that was learnt.
   *
   * The feedback loop that made re-measuring a hang in the old version — a
   * height that moves the window, which lands on a different row, which
   * reports a different height — cannot start here. A measurement only ever
   * replaces a guess about *that* row, so there are at most as many
   * corrections as there are rows, and the window is worked out from the
   * heights rather than the heights from the window.
   */
  const heights = useRef(new Map());
  const typical = useRef(estimate);
  const [, rerender] = useState(0);

  /* Read through a ref so the scroll handler below sees this render's list
     without being torn down and set up again for every keystroke. Written as
     strings because that is how they come back off the DOM. */
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const keyAt = (i) => String(keysRef.current[i]);
  const heightOf = (i) => heights.current.get(keyAt(i)) ?? typical.current;
  const offsetOf = (index) => {
    let y = 0;
    for (let i = 0; i < index; i += 1) y += heightOf(i);
    return y;
  };

  const [range, setRange] = useState({ start: 0, end: Math.min(count, FLOOR) });

  /*
   * Clamped against the count as it is now. Typing in the search box can take
   * the list from two thousand rows to three between a scroll and its render,
   * and a window still pointing at row 1,400 would ask for a slice past the end
   * and pad the table by sixty thousand pixels of nothing.
   */
  const start = Math.max(0, Math.min(range.start, Math.max(0, count - 1)));
  const end = Math.max(start, Math.min(range.end, count));
  const startRef = useRef(start);
  startRef.current = start;
  /* The window arithmetic, reachable from the measuring effect below. */
  const recomputeRef = useRef(() => {});

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;

    /*
     * The browser's own scroll anchoring is switched off for this scroller.
     *
     * Chrome moves the scroll position by itself when content above the
     * reader changes height, to keep what they were looking at in place. The
     * measuring effect below does the same thing on purpose, for every
     * browser — and with both at work the correction was applied twice, so a
     * scroll up after a long jump threw the list forward by a screen each
     * step. Safari has no anchoring, which is why this cannot simply lean on
     * the browser's.
     */
    el.style.overflowAnchor = 'none';

    let frame = 0;
    let width = el.clientWidth;
    const recompute = () => {
      frame = 0;
      const top = el.scrollTop;
      const bottom = top + el.clientHeight;

      /* The first row whose bottom edge is below the fold, walking the
         measured heights; the last one whose top edge is above it. */
      let first = 0;
      let y = 0;
      while (first < count && y + heightOf(first) <= top) {
        y += heightOf(first);
        first += 1;
      }
      let last = first;
      while (last < count && y < bottom) {
        y += heightOf(last);
        last += 1;
      }

      /*
       * The window is the screen plus twice the overscan, and never fewer
       * rows than the first paint draws. At the top of the list there is
       * nothing to hold above, so the whole allowance goes below.
       *
       * The floor is what keeps the slice the same size on every machine.
       * A window counted in screens is counted in row heights, and a row's
       * height is whatever the fonts make of its name: the same catalogue
       * fit thirty-five rows on one computer and twenty-eight on another,
       * and anything that looked for the thirtieth row in the page found it
       * on one and not the other. Sixty rows is a few screens' worth, which
       * is cheap, and a short catalogue is rendered whole, scrolled or not.
       */
      const above = Math.min(first, overscan);
      const start = first - above;
      setRange((prev) => {
        const next = {
          start,
          end: Math.min(count, Math.max(last + overscan * 2 - above, start + FLOOR)),
        };
        return prev.start === next.start && prev.end === next.end ? prev : next;
      });
    };

    /*
     * One recompute per frame at most. A scroll fires far more often than the
     * screen refreshes, and doing this work per event is its own stutter.
     */
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(recompute);
    };

    recomputeRef.current = recompute;
    recompute();
    el.addEventListener('scroll', onScroll, { passive: true });
    /*
     * The window changes height when the rail folds or the keyboard opens —
     * and when its *width* changes, every name wraps differently, so what was
     * measured is no longer true of anything. Forgotten, and learnt again
     * from the rows on the screen.
     */
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        heights.current.clear();
        rerender((n) => n + 1);
      }
      recompute();
    });
    observer.observe(el);

    return () => {
      recomputeRef.current = () => {};
      el.removeEventListener('scroll', onScroll);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [count, overscan]);

  /* How tall the scroller's content was after the last render, and how many
     rows it held, so the next one can tell whether the reader was at the very
     bottom of the same list. */
  const lastScrollHeight = useRef(0);
  const lastCount = useRef(count);

  /*
   * Measure what is on the screen, after every render, before it is painted.
   *
   * A row is found by the `data-row` the caller writes on it, which is its
   * key. Rows without one — the two spacers — are not rows.
   *
   * Deliberately without a dependency list: a row changes height when a name
   * is edited or a column is hidden, and neither moves the window, so an
   * effect keyed on the window would keep the old height. The state it sets
   * only changes when the average does, so there is no chain of updates.
   */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    /*
     * At the end of the same list, and a list that scrolled at all — a
     * three-row search that fits on the screen is "at the bottom" too, and
     * clearing it must not throw the reader to the last of two thousand.
     */
    const wasAtBottom =
      count === lastCount.current &&
      lastScrollHeight.current > el.clientHeight + 1 &&
      el.scrollTop + el.clientHeight >= lastScrollHeight.current - 1;
    lastCount.current = count;

    let learnt = false;
    let shift = 0;
    const fold = el.getBoundingClientRect().top;
    for (const row of el.querySelectorAll('tr[data-row]')) {
      const rect = row.getBoundingClientRect();
      if (!(rect.height > 0)) continue;
      const key = row.dataset.row;
      const was = heights.current.get(key);
      if (was !== undefined && Math.abs(was - rect.height) < 0.5) continue;
      /*
       * A row above the fold that turns out taller than it was assumed to be
       * has just pushed everything below it down by the difference, under a
       * scroll position that has not moved. Scrolling by that same amount
       * keeps what was under the reader's eye where it was — the case is a
       * scrollbar dragged into rows nobody has seen yet, then scrolled up.
       */
      if (rect.bottom <= fold) shift += rect.height - (was ?? typical.current);
      heights.current.set(key, rect.height);
      learnt = true;
    }
    if (learnt) {
      /* The guess for the rows not yet seen: the average of those that were. */
      let sum = 0;
      for (const h of heights.current.values()) sum += h;
      const mean = sum / heights.current.size;
      const drift = mean - typical.current;
      if (Math.abs(drift) >= 0.5) {
        /* Every unmeasured row above the window just changed height on paper. */
        let unseen = 0;
        for (let i = 0; i < startRef.current; i += 1) if (!heights.current.has(keyAt(i))) unseen += 1;
        shift += unseen * drift;
        typical.current = mean;
        rerender((n) => n + 1);
      }
      if (Math.abs(shift) >= 0.5) el.scrollTop += shift;
    }

    /*
     * Somebody who dragged the thumb to the end was at the end. If the last
     * rows turn out taller than they were guessed to be, the content has just
     * grown underneath them, and "the end" is now a screen short of it: keep
     * them there rather than making them scroll for the rows they asked for.
     *
     * Checked on every render, not only the ones that measured something: the
     * render after the average moves is the one that grows the spacer above,
     * and it measures nothing new.
     */
    if (wasAtBottom && el.scrollHeight > lastScrollHeight.current) el.scrollTop = el.scrollHeight;
    lastScrollHeight.current = el.scrollHeight;

    /*
     * The rows just measured may not cover what the window was sized to
     * cover — a run of one-line rows where two-line ones were assumed leaves
     * the bottom of the screen empty until something scrolls. Ask again now.
     */
    if (learnt) recomputeRef.current();
  });

  return {
    scrollRef,
    start,
    end,
    padTop: offsetOf(start),
    padBottom: offsetOf(count) - offsetOf(end),
  };
}

/**
 * The same idea, for a grid of tiles.
 *
 * The register renders the shelf as cards, and it rendered all of them: a shop
 * with nineteen hundred products put nineteen hundred cards into the page, each
 * with a colour block, a name, a price in two currencies and a stock badge. The
 * cost is not the filtering — matching two thousand strings takes about a
 * millisecond — it is that every keystroke in the search box asks React to
 * reconcile the whole shelf and the browser to lay it out again. Measured on
 * such a shop, a single keypress cost up to 149ms, so a cashier typing a name
 * was a third of a second behind their own fingers.
 *
 * Rows are the unit here as well, because that is what scrolling moves past —
 * but a row is however many cards fit across, and that changes with the window,
 * the rail folding, and the cart sheet opening. So the column count is read off
 * the grid itself rather than worked out from a width nobody can be sure of.
 *
 * Unlike the row height above, the column count is safe to keep fresh: it is
 * derived from the container's *width*, and nothing this returns changes the
 * width. The height feedback loop that made measuring per render a hang cannot
 * happen here — see the warning on `useWindowedRows`.
 */
export function useWindowedGrid({ count, estimate = 132, overscan = 2, resetOn = null }) {
  const scrollRef = useRef(null);
  const gridRef = useRef(null);

  /*
   * Measured off a real tile, once per *shape*.
   *
   * Measuring once is what keeps this from hanging — see the warning on
   * `useWindowedRows`, and do not weaken it. But "once ever" was only right
   * while a tile was one shape. The shelf can now be shown as a list, whose
   * rows are a third the height of a card, and a window still working from the
   * card's height showed a third of a screen of rows with a page of blank
   * space under them.
   *
   * Read from the grid's own first child rather than handed in by a ref
   * callback on each tile. A ref callback fires when a node mounts, and
   * switching between cards and rows re-renders the same `<button>` elements
   * rather than replacing them — so the callback never fired again and the
   * stale height stood. The DOM is right here in `recompute`, which already
   * runs when the shape changes, so it is simply asked.
   */
  const [rowHeight, setRowHeight] = useState(estimate);
  const measured = useRef(false);

  const [columns, setColumns] = useState(1);
  const [range, setRange] = useState({ start: 0, end: 60 });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;

    let frame = 0;
    const recompute = () => {
      frame = 0;

      const grid = gridRef.current;

      /*
       * How many fit across, asked of the browser rather than derived. The
       * track list is `repeat(auto-fill, minmax(150px, 1fr))`, so only the
       * browser knows what it resolved to at this width — and it is the one
       * number that makes the arithmetic below mean anything.
       *
       * Safe to keep fresh, unlike the height: it derives from the container's
       * *width*, and nothing this returns changes the width, so the feedback
       * loop that made measuring per render a hang cannot happen.
       */
      const cols = grid
        ? Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length)
        : 1;
      setColumns((prev) => (prev === cols ? prev : cols));

      let height = rowHeight;
      if (!measured.current && grid?.firstElementChild) {
        const tile = grid.firstElementChild.getBoundingClientRect().height;
        if (tile > 0) {
          /* The gap between rows belongs to the row for this purpose: it is
             space the scroll travels past, and leaving it out drifts the window
             by a whole row every dozen. */
          const gap = parseFloat(getComputedStyle(grid).rowGap) || 0;
          height = tile + gap;
          measured.current = true;
          setRowHeight(height);
        }
      }

      const rows = Math.ceil(count / cols);
      const firstRow = Math.max(0, Math.floor(el.scrollTop / height) - overscan);
      const rowsThatFit = Math.ceil(el.clientHeight / height) + overscan * 2;
      const lastRow = Math.min(rows, firstRow + rowsThatFit);

      setRange((prev) => {
        const next = { start: firstRow * cols, end: Math.min(count, lastRow * cols) };
        return prev.start === next.start && prev.end === next.end ? prev : next;
      });
    };

    /* One recompute per frame at most; a scroll fires far oftener than paint. */
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(recompute);
    };

    recompute();
    el.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(recompute);
    observer.observe(el);
    if (gridRef.current) observer.observe(gridRef.current);

    return () => {
      el.removeEventListener('scroll', onScroll);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [count, rowHeight, overscan, resetOn]);

  /*
   * The shape changed, so the height that was measured is somebody else's.
   *
   * Cleared in its own effect, which runs before the one above re-runs for the
   * same change — so `recompute` finds the flag down and measures the tile that
   * is now on the screen.
   */
  useEffect(() => {
    measured.current = false;
  }, [resetOn]);

  /*
   * Clamped against the count as it is now, for the reason `useWindowedRows`
   * gives: a keystroke can take the shelf from two thousand tiles to three
   * between a scroll and its render, and a window still pointing at tile 1,400
   * would ask for a slice past the end and pad the page with nothing.
   */
  const start = Math.max(0, Math.min(range.start, Math.max(0, count - 1)));
  const end = Math.max(start, Math.min(range.end, count));

  const rowsAbove = Math.floor(start / columns);
  const rowsBelow = Math.max(0, Math.ceil(count / columns) - Math.ceil(end / columns));

  return {
    scrollRef,
    gridRef,
    /* Kept so callers need not change; the height is read off the DOM now. */
    measureTile: () => {},
    start,
    end,
    padTop: rowsAbove * rowHeight,
    padBottom: rowsBelow * rowHeight,
  };
}
