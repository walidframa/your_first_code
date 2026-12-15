import { useEffect } from 'react';
import { useT } from '../context/LanguageContext';
import AppSearch from './AppSearch';
import { Modal } from './ui';

/**
 * The find-anything box, as a dialog over whatever screen is up.
 *
 * The dashboard carries the same box in the page, and so does the menu. This
 * is for everywhere else: Ctrl+K (⌘K on a Mac), or the Search row at the top
 * of the rail, from any screen in the shell.
 *
 * Near the top of the window rather than centred, where a box that is about
 * to grow a list under it belongs.
 */
export default function SearchPalette({ open, onClose }) {
  const t = useT();
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('Search')}
      subtitle={t('Screens, settings, products, customers, papers, sales and repairs')}
      size="lg"
      className="mt-[6vh] self-start"
    >
      <AppSearch autoFocus variant="inline" onDone={onClose} />
    </Modal>
  );
}

/**
 * Ctrl+K / ⌘K opens it, from anywhere in the shell.
 *
 * The one shortcut nearly every desktop app has settled on for "find", so it
 * is the one somebody will try. Taken over from the browser deliberately: on
 * Chrome it would otherwise jump to the address bar, which is not what anyone
 * standing at a till is looking for.
 */
export function useSearchShortcut(openSearch) {
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openSearch]);
}
