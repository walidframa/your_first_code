import { useLayoutEffect } from 'react';
import { useTabActive } from '../context/TabPaneContext';

/**
 * The one thing in the app that decides what size the paper is.
 *
 * `@page` cannot be scoped to a selector — it is a property of the document,
 * not of anything on it. So a stylesheet that writes one and a component that
 * writes another are both writing the same setting, and which of them wins
 * comes down to where in the document their rules ended up. That is how a
 * receipt asked for A4 and came out on the roll: two live `@page` rules and no
 * rule about which was in charge.
 *
 * Now there is exactly one, in a `<style>` this module owns. Whatever is about
 * to be printed says what it needs; when it closes, the paper goes back to the
 * roll, which is what a shop prints on when nobody has said otherwise.
 */
const ID = 'pos-page-size';

/** 80mm roll less what the printer will not reach, running as long as it needs. */
export const ROLL = '@page { size: 72mm auto; margin: 3mm; }';
export const A4 = '@page { size: A4; margin: 14mm; }';

export function setPageSize(rule) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById(ID);
  if (!el) {
    el = document.createElement('style');
    el.id = ID;
    document.head.append(el);
  }
  el.textContent = rule;
}

/**
 * Claim the page size for as long as this is on screen — and in front.
 *
 * A layout effect rather than an ordinary one: the rule has to be in place
 * before anything can be painted or printed, and a browser print triggered in
 * the same tick as the dialog opening must not catch the old size.
 *
 * "On screen" is not enough since every open tab keeps its screen mounted
 * (TabPanes): a label sheet left behind another tab is still there, and must
 * not go on deciding what paper the receipt in front prints on. The claim is
 * only held by the tab in front, and is made again when its tab comes back —
 * React runs every cleanup of a commit before any setup, so on a switch the
 * old tab lets go before the new one takes hold.
 */
export function usePageSize(rule) {
  const inFront = useTabActive();
  useLayoutEffect(() => {
    if (!inFront) return undefined;
    setPageSize(rule);
    return () => setPageSize(ROLL);
  }, [rule, inFront]);
}

/**
 * The class the print stylesheet looks for, worn only by the screen in front.
 *
 * Everything that prints isolates itself with one of these — `print-document`,
 * `print-receipt`, `print-slip`, `label-sheet` — and the stylesheet finds it
 * with `body:has(…)`, then takes the rest of the page apart around it. An
 * invoice left open behind another tab is still in the document, `:has()`
 * finds it there, and the labels in front would print as a blank sheet. So
 * the class is put on only while the tab is in front; behind another tab the
 * paper is merely a box nobody can see.
 */
export function usePrintClass(name) {
  return useTabActive() ? name : '';
}
