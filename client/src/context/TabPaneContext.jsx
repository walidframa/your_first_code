import { createContext, useContext } from 'react';

/**
 * Is the screen this code is running in the one on show?
 *
 * Every open tab keeps its screen mounted (see components/TabPanes.jsx), so a
 * screen can be alive and not visible. Most of a screen does not care. The
 * parts that do are the ones that would otherwise act on a page nobody is
 * looking at: a dialog that would draw itself over the page in front, a
 * register that would eat a keystroke meant for another screen, a reload
 * fired by a change on another PC — that one waits, and runs once when the
 * tab is next looked at.
 *
 * True outside the tabs altogether (the lookup page, the sign-in screen), so a
 * component can ask without knowing where it was rendered.
 */
export const TabPaneContext = createContext({ active: true });

export function useTabActive() {
  return useContext(TabPaneContext).active;
}
