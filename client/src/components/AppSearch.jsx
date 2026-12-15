import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Building2,
  Contact,
  CornerDownLeft,
  FileText,
  Loader2,
  Package,
  ScrollText,
  Search,
  Wrench,
  X,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { useLicence } from '../context/LicenceContext';
import { useT } from '../context/LanguageContext';
import { allowedItems } from '../lib/nav';
import { PLACES } from '../lib/places';
import { rankPlaces } from '../lib/finder';
import { when } from '../lib/when';
import { cx, money } from './ui';

/**
 * One box that finds anything.
 *
 * Asked for from the shop in these words: *"a search bar in the dashboard
 * where I can search for features and tabs and settings and everything in
 * the app"*. Thirty screens is more than anybody holds in their head, and the
 * answer to "where do I change the exchange rate" should not be a tour of the
 * menu.
 *
 * Two halves. The places — screens, settings cards, things to do — are matched
 * here, from `lib/places.js`, and appear as you type. The records — products,
 * customers, suppliers, papers, sales, repairs — come from the server once
 * there are two characters to go on, each kind behind the permission of the
 * screen it opens on, so nothing is listed that then cannot be opened.
 *
 * Picking a record is an *arrival*: the destination screen is told what to
 * open, and opens it, even if that screen is already up behind another tab
 * with something else on it. Picking a screen is just going there, and finds
 * the screen as it was left — the search typed on it, the filter ticked.
 */

const KIND_LABEL = {
  purchase_invoice: 'Purchase invoice',
  sales_invoice: 'Sales invoice',
  quotation: 'Quotation',
  sales_order: 'Sales order',
  sales_return: 'Sales return',
  purchase_return: 'Purchase return',
};

/* How long to wait after the last keystroke before asking the server. */
const PAUSE = 220;

export default function AppSearch({
  autoFocus = false,
  size = 'md',
  variant = 'popover',
  onDone,
  className,
}) {
  const t = useT();
  const navigate = useNavigate();
  const { user, can } = useAuth();
  const { hasModule } = useLicence();
  const isAdmin = user?.role === 'admin';
  const listId = useId();

  const [query, setQuery] = useState('');
  const [found, setFound] = useState(null);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const box = useRef(null);
  /* Which request is the latest, so a slow answer cannot overwrite a newer one. */
  const asked = useRef(0);

  const places = useMemo(() => allowedItems(PLACES, can, hasModule, isAdmin), [can, hasModule, isAdmin]);
  const term = query.trim();

  /*
   * The places answer at once; the records after a pause, and only once there
   * is enough typed to mean anything. One letter matches half the catalogue,
   * and a request per keystroke is a request per keystroke.
   */
  useEffect(() => {
    if (term.length < 2) {
      setFound(null);
      setLoading(false);
      return undefined;
    }
    const mine = ++asked.current;
    setLoading(true);
    const timer = setTimeout(() => {
      api
        .get('/search', { params: { q: term } })
        .then((res) => {
          if (asked.current !== mine) return;
          setFound(res.data);
        })
        .catch(() => {
          if (asked.current !== mine) return;
          setFound({});
        })
        .finally(() => {
          if (asked.current === mine) setLoading(false);
        });
    }, PAUSE);
    return () => clearTimeout(timer);
  }, [term]);

  /*
   * Everything to show, flat, so the arrow keys can walk it; grouped again
   * for the eye when it is drawn. Places first — "products" means the screen
   * before it means a product called that.
   */
  const groups = useMemo(() => {
    if (!term) return [];
    const out = [];
    const spots = rankPlaces(places, term, t, 6).map((place) => ({
      key: `place:${place.to}`,
      kind: 'place',
      icon: place.icon,
      title: t(place.label),
      detail: t(place.group),
      to: place.to,
      /* A thing to do or a place inside a screen is an arrival; a screen is not. */
      arrival: place.to.includes('?') || place.to.includes('/new/'),
    }));
    if (spots.length) out.push({ heading: 'Go to', items: spots });

    const seesCatalogue = can('catalogue');
    const records = (kind, heading, icon, rows, shape) => {
      if (!rows?.length) return;
      out.push({ heading, items: rows.map((row) => ({ key: `${kind}:${row.id}`, kind, icon, arrival: true, ...shape(row) })) });
    };
    records('product', 'Products', Package, found?.products, (p) => ({
      title: p.name,
      detail: [p.sku, p.category_name, money(p.price), !p.active && t('Archived')].filter(Boolean).join(' · '),
      /* Whoever may edit the catalogue opens the product; everybody else gets
         the counter's own check-an-item screen with it looked up. */
      to: seesCatalogue
        ? `/admin/products?product=${p.id}`
        : `/lookup?q=${encodeURIComponent(p.sku || p.barcode || p.name)}`,
    }));
    records('customer', 'Customers', Contact, found?.customers, (c) => ({
      title: c.name,
      detail: [c.phone, !c.active && t('Archived')].filter(Boolean).join(' · '),
      to: `/admin/customers?id=${c.id}`,
    }));
    records('supplier', 'Suppliers', Building2, found?.suppliers, (s) => ({
      title: s.name,
      detail: [s.phone, !s.active && t('Archived')].filter(Boolean).join(' · '),
      to: `/admin/suppliers?id=${s.id}`,
    }));
    records('document', 'Documents', FileText, found?.documents, (d) => ({
      title: d.doc_number,
      detail: [t(KIND_LABEL[d.doc_type] || d.doc_type), d.party_name, money(d.total), t(d.status)]
        .filter(Boolean)
        .join(' · '),
      to: `/admin/documents?document=${d.id}`,
    }));
    records('order', 'Sales', ScrollText, found?.orders, (o) => ({
      title: o.order_number,
      detail: [o.customer_name || t('Walk-in'), money(o.total), when(o.created_at)].filter(Boolean).join(' · '),
      to: `/admin/orders?number=${encodeURIComponent(o.order_number)}`,
    }));
    records('repair', 'Repairs', Wrench, found?.repairs, (r) => ({
      title: `${r.ticket_number} · ${r.device}`,
      detail: [r.customer_name, t(r.status)].filter(Boolean).join(' · '),
      to: `/admin/repairs?q=${encodeURIComponent(r.ticket_number)}`,
    }));
    return out;
  }, [term, places, found, t, can]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  /* A new list starts at the top. */
  useEffect(() => {
    setActive(0);
  }, [term, flat.length]);

  /* Keep the highlighted row in view as the arrows walk past the fold. */
  useEffect(() => {
    const row = root.current?.querySelector(`[data-app-search-option][data-index="${active}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  /* The popover goes away when the page is clicked. */
  useEffect(() => {
    if (variant !== 'popover' || !open) return undefined;
    const away = (e) => {
      if (!root.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [variant, open]);

  const go = (item) => {
    if (!item) return;
    /*
     * The state is the arrival: a fresh object each time, so going to the
     * same record twice in a row opens it twice — see TabPanes, which treats
     * a changed state as a new arrival and starts the destination afresh.
     */
    navigate(item.to, item.arrival ? { state: { from: 'search', at: Date.now() } } : undefined);
    setQuery('');
    setFound(null);
    setOpen(false);
    onDone?.();
  };

  const clear = () => {
    setQuery('');
    setFound(null);
    box.current?.focus();
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      if (flat.length) setActive((i) => (i + 1) % flat.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length) setActive((i) => (i - 1 + flat.length) % flat.length);
    } else if (e.key === 'Enter') {
      if (flat.length) {
        e.preventDefault();
        go(flat[active] ?? flat[0]);
      }
    } else if (e.key === 'Escape') {
      if (query) {
        e.preventDefault();
        e.stopPropagation();
        clear();
      } else if (onDone) {
        onDone();
      } else {
        setOpen(false);
      }
    }
  };

  const showing = Boolean(term) && (variant === 'inline' || open);
  const nothing = showing && flat.length === 0 && !loading && (term.length < 2 || found !== null);
  const big = size === 'lg';

  return (
    <div ref={root} data-app-search="" className={cx('relative', className)}>
      <div className="relative">
        <Search
          size={big ? 20 : 17}
          className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-slate-400"
          aria-hidden="true"
        />
        <input
          ref={box}
          data-app-search-input=""
          role="combobox"
          aria-label={t('Search the app')}
          aria-expanded={showing}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showing && flat[active] ? `${listId}-${active}` : undefined}
          autoFocus={autoFocus}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={t('Find a screen, a setting, a product, a customer…')}
          className={cx(
            'w-full rounded-2xl bg-white ps-11 pe-11 text-slate-900 shadow-sm ring-1 ring-slate-200 transition placeholder:text-slate-400 focus:ring-2 focus:ring-brand-600 focus:outline-none',
            big ? 'h-13 text-base' : 'h-11 text-sm',
          )}
        />
        <div className="absolute inset-y-0 end-2 flex items-center">
          {loading ? (
            <Loader2 size={17} className="me-2 animate-spin text-slate-400" aria-hidden="true" />
          ) : query ? (
            <button
              type="button"
              onClick={clear}
              aria-label={t('Clear')}
              className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <X size={16} />
            </button>
          ) : null}
        </div>
      </div>

      {showing && (
        <div
          id={listId}
          role="listbox"
          aria-label={t('Results')}
          className={cx(
            variant === 'popover'
              ? 'absolute inset-x-0 top-full z-30 mt-2 max-h-[60vh] overflow-y-auto rounded-2xl bg-white p-2 shadow-xl ring-1 ring-slate-900/10'
              : 'mt-3',
          )}
        >
          {groups.map((group) => {
            const start = flat.indexOf(group.items[0]);
            return (
              <div key={group.heading} className="mb-2 last:mb-0">
                <p className="px-3 pt-1.5 pb-1 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                  {t(group.heading)}
                </p>
                {group.items.map((item, i) => {
                  const index = start + i;
                  const Icon = item.icon;
                  const on = index === active;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={on}
                      data-app-search-option=""
                      data-kind={item.kind}
                      data-index={index}
                      /* The pointer must not take the focus off the box. */
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={() => setActive(index)}
                      onClick={() => go(item)}
                      className={cx(
                        'flex w-full items-center gap-3 rounded-xl px-3 py-2 text-start transition',
                        on ? 'bg-brand-50 text-brand-900' : 'text-slate-800 hover:bg-slate-50',
                      )}
                    >
                      {Icon && (
                        <span
                          className={cx(
                            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                            on ? 'bg-brand-100 text-brand-700' : 'bg-slate-100 text-slate-500',
                          )}
                        >
                          <Icon size={16} aria-hidden="true" />
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{item.title}</span>
                        {item.detail && (
                          <span className="block truncate text-xs text-slate-500">{item.detail}</span>
                        )}
                      </span>
                      {on && (
                        <CornerDownLeft size={14} className="hidden shrink-0 text-slate-400 sm:block" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {nothing && (
            <p className="px-3 py-6 text-center text-sm text-slate-500">
              {t('Nothing found for')} “{term}”
            </p>
          )}
          {showing && flat.length === 0 && loading && (
            <p className="px-3 py-6 text-center text-sm text-slate-400">{t('Searching…')}</p>
          )}
        </div>
      )}
    </div>
  );
}
