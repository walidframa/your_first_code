import { matchesSearch } from '../../lib/search';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Ban,
  CornerDownLeft,
  PackageCheck,
  Plus,
  Search,
  Smartphone,
  Truck,
  X,
} from 'lucide-react';
import api from '../../api';
import { useLive } from '../../lib/live';
import PageHeader from '../../components/PageHeader';
import { useBranch } from '../../context/BranchContext';
import { useAuth } from '../../context/AuthContext';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  ModalActions,
  Select,
  Skeleton,
  cx,
  useToast,
} from '../../components/ui';
import { useConfirm } from '../../components/ConfirmProvider';
import HistoryFilter from '../../components/HistoryFilter';
import { useHistoryFilter } from '../../lib/history';
import { when } from '../../lib/when';

const STATUS_TONES = { draft: 'neutral', sent: 'warning', received: 'good', cancelled: 'critical' };

/** One row of a transfer, as a key: a handset is itself, anything else is its product. */
const lineKey = (line) => (line.unitId ? `u${line.unitId}` : `p${line.productId}`);

/**
 * Which handsets are going.
 *
 * A serialised product cannot be sent as a quantity — "three iPhone 13" is
 * three objects with three different numbers on them, and the shop at the
 * other end has to receive *those* three. Until this dialog existed the send
 * form had no way to say which, so it sent a product id and a quantity and the
 * server refused every transfer of a phone with "tracked by IMEI — pick which
 * handset", which is exactly what the shop reported.
 *
 * Several at once, because a shop moving stock between its own branches moves
 * a box of them, not one.
 *
 * Only what is on *this* shelf: `?branch=here`. Offering a handset that is
 * already at the other branch produces a transfer the server then refuses,
 * which reads as the app being broken rather than as the phone being
 * elsewhere.
 */
function HandsetPicker({ product, from, shelf = 'here', already, onAdd, onClose }) {
  const [units, setUnits] = useState(null);
  const [term, setTerm] = useState('');
  const [chosen, setChosen] = useState(() => new Set());

  useEffect(() => {
    let cancelled = false;
    api
      .get(`/units/product/${product.id}`, { params: { branch: shelf } })
      .then((res) => {
        if (cancelled) return;
        /* On the shelf — and one already on this transfer is not on it twice. */
        setUnits(
          res.data.units.filter(
            (u) => (u.status === 'in_stock' || u.status === 'returned') && !already.has(u.id),
          ),
        );
      })
      .catch(() => setUnits([]));
    return () => {
      cancelled = true;
    };
  }, [product.id, shelf, already]);

  const shown = useMemo(() => {
    if (!units) return [];
    const t = term.replace(/[\s-]/g, '').toUpperCase();
    return t ? units.filter((u) => u.imei.includes(t) || (u.imei2 || '').includes(t)) : units;
  }, [units, term]);

  const toggle = (id) =>
    setChosen((was) => {
      const next = new Set(was);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Modal
      open
      onClose={onClose}
      title={product.name}
      subtitle={`Which handsets are going out of ${from.name}?`}
      size="md"
    >
      {units === null ? (
        <Skeleton className="h-40" />
      ) : units.length === 0 ? (
        <EmptyState
          icon={Smartphone}
          title="None on this shelf"
          description={`There is no handset of this model at ${from.name} that is not already on this transfer.`}
        />
      ) : (
        <div className="space-y-3">
          {/* Typing the last few digits is how somebody finds one in a drawer
              of twenty identical boxes. */}
          <div className="relative">
            <Search size={16} className="absolute top-1/2 left-3 -translate-y-1/2 text-slate-400" />
            <input
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              autoFocus
              placeholder="Scan or type part of the IMEI"
              aria-label="Find a handset by IMEI"
              className="w-full rounded-xl py-2 pr-3 pl-9 font-mono text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
            />
          </div>

          <ul className="max-h-80 space-y-1.5 overflow-y-auto">
            {shown.map((u) => (
              <li key={u.id}>
                <label
                  className={cx(
                    'flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 ring-1 transition',
                    chosen.has(u.id)
                      ? 'bg-brand-50 ring-brand-300'
                      : 'bg-white ring-slate-200 hover:bg-slate-50',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={chosen.has(u.id)}
                    onChange={() => toggle(u.id)}
                    className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                  />
                  <span className="flex-1 font-mono text-sm text-slate-800">
                    {u.imei}
                    {u.imei2 && <span className="block text-xs text-slate-400">{u.imei2}</span>}
                  </span>
                  <span className="text-xs text-slate-500 capitalize">{u.condition}</span>
                  {u.status === 'returned' && (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                      returned
                    </span>
                  )}
                </label>
              </li>
            ))}
            {shown.length === 0 && (
              <li className="px-3 py-6 text-center text-sm text-slate-400">
                No handset here matches {term}
              </li>
            )}
          </ul>
        </div>
      )}

      <ModalActions>
        <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          className="flex-1"
          disabled={chosen.size === 0}
          onClick={() => onAdd(units.filter((u) => chosen.has(u.id)))}
        >
          Add {chosen.size || ''} handset{chosen.size === 1 ? '' : 's'}
        </Button>
      </ModalActions>
    </Modal>
  );
}

/**
 * Send stock to another shop.
 *
 * The catalogue is shared, so this is a list of quantities and nothing else —
 * no prices, no product to create at the other end. That is the whole point of
 * one company: the same product, moved.
 */
function SendDialog({ branches, from, warehouse = null, onClose, onSent }) {
  const toast = useToast();
  const { can } = useAuth();
  /*
   * Where the stock comes from. Standing at a shop with a warehouse behind
   * it, the usual move is to pull from the warehouse to here — so that is
   * the default, and sending out of this shop is the other choice. Standing
   * at the warehouse itself, or with no warehouse, it is this shelf.
   *
   * Somebody who may see every branch may send from any of them without
   * walking over first: the owner at the main shop calling goods back from
   * Ashrafieh. The server holds the same line — see routes/stockTransfers.
   */
  const canPull = Boolean(warehouse && warehouse.id !== from.id);
  const anywhere = can('branches');
  const [sourceId, setSourceId] = useState(canPull ? warehouse.id : from.id);
  const source = branches.find((b) => b.id === sourceId) || from;
  const pulling = Boolean(warehouse) && source.id === warehouse.id && source.id !== from.id;
  const sources = anywhere
    ? branches.filter((b) => b.active || b.id === from.id)
    : [from, ...(canPull ? [warehouse] : [])];
  // "Here" first when the goods are coming this way, because that is where
  // the person asking is standing.
  const destinations = [
    ...(source.id !== from.id ? [from] : []),
    ...branches.filter((b) => b.id !== source.id && b.id !== from.id && b.active),
  ];

  const [toBranchId, setToBranchId] = useState(destinations[0]?.id ?? '');
  const choose = (id) => {
    setSourceId(id);
    setLines([]);
    setConfirmAll(false);
    setToBranchId(id !== from.id ? from.id : (branches.find((b) => b.id !== from.id && b.active)?.id ?? ''));
  };
  /* The figure that matters: what is on the shelf the stock is leaving. With
     every shelf in hand it is read off the source's own entry; otherwise it is
     the warehouse figure or this shelf's, which is all the list carries. */
  const shelfOf = (p) =>
    anywhere
      ? (p.stock_by_branch?.find((b) => b.branch_id === source.id)?.stock ?? 0)
      : pulling
        ? (p.warehouse_stock ?? 0)
        : p.stock;
  const [note, setNote] = useState('');
  const [search, setSearch] = useState('');
  const [products, setProducts] = useState([]);
  const [lines, setLines] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  /*
   * The whole shelf, for a delivery or an import booked in at the wrong
   * counter. Confirmed rather than sent on one click, because it moves
   * everything this branch has.
   */
  const [confirmAll, setConfirmAll] = useState(false);

  useEffect(() => {
    // Every shelf at once for somebody who may send from any of them.
    api
      .get('/products', { params: { activeOnly: 'true', ...(anywhere ? { shelves: 'every' } : {}) } })
      .then((res) => setProducts(res.data.products));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* What the button is about to move, as far as this screen can see it. The
     server counts it properly from the shelf; this is so nobody is asked to
     agree to a number they have not been shown. */
  const onTheShelf = useMemo(
    () => products.filter((p) => !p.wallet_id && shelfOf(p) > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [products, sourceId],
  );
  const unitsOnTheShelf = onTheShelf.reduce((n, p) => n + shelfOf(p), 0);

  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return [];
    return products
      .filter(
        (p) =>
          // Only what is actually on this shelf: you cannot send what is not here.
          !p.wallet_id &&
          shelfOf(p) > 0 &&
          /* A model tracked by IMEI can be picked again — the second time adds
             a second handset, not a second line for the same one. Anything
             counted is on the transfer once, with a quantity. */
          (p.tracks_units || !lines.some((l) => l.productId === p.id)) &&
          /* Words in any order — see lib/search.js. */
          matchesSearch(term, p.name, p.sku, p.barcodes),
      )
      .slice(0, 6);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products, search, lines, sourceId]);

  /* The model whose handsets are being chosen, if any. */
  const [picking, setPicking] = useState(null);
  /* What is already on the transfer, so the picker cannot offer it twice. */
  const chosenUnits = useMemo(
    () => new Set(lines.filter((l) => l.unitId).map((l) => l.unitId)),
    [lines],
  );

  /*
   * Where the cursor goes after a line is added.
   *
   * Straight into that line's quantity box, selected, so the next thing typed
   * is the number — the same loop the purchase invoice uses, and the reason a
   * delivery of thirty lines can be booked in without touching the mouse.
   */
  const focusQuantity = useRef(null);
  const searchRef = useRef(null);

  /*
   * Which row the arrows are on.
   *
   * Reset to the top whenever what was typed changes, because the row that was
   * second a keystroke ago is a different product now — leaving the highlight
   * where it sat is how somebody presses Enter and sends the wrong thing.
   */
  const [highlight, setHighlight] = useState(0);
  const matchListRef = useRef(null);

  useEffect(() => setHighlight(0), [search]);

  /* Arrowing past the bottom of the list has to bring the row with it. */
  useEffect(() => {
    matchListRef.current?.children[highlight]?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  useEffect(() => {
    if (!focusQuantity.current) return;
    const box = document.querySelector(`[data-qty-for="${focusQuantity.current}"]`);
    focusQuantity.current = null;
    box?.focus();
    box?.select?.();
  }, [lines]);

  function add(product) {
    /*
     * A phone is not a quantity.
     *
     * Picking a serialised model asks which handsets rather than adding a line
     * with a 1 in it — the transfer has to name the IMEIs, and the shop at the
     * other end receives those exact phones.
     */
    if (product.tracks_units) {
      setPicking(product);
      setSearch('');
      return;
    }
    setLines((l) => [
      ...l,
      { productId: product.id, name: product.name, available: shelfOf(product), quantity: 1 },
    ]);
    setSearch('');
    focusQuantity.current = product.id;
  }

  /** The handsets chosen for one model, each its own line. */
  function addHandsets(product, units) {
    setLines((l) => [
      ...l,
      ...units.map((u) => ({
        productId: product.id,
        unitId: u.id,
        imei: u.imei,
        name: product.name,
        available: 1,
        quantity: 1,
      })),
    ]);
    setPicking(null);
    searchRef.current?.focus();
  }

  const setQuantity = (productId, quantity) =>
    setLines((l) =>
      l.map((line) =>
        line.productId === productId && !line.unitId
          ? { ...line, quantity: Math.max(1, Math.min(Number(quantity) || 1, line.available)) }
          : line,
      ),
    );

  async function send(everything = false) {
    setError('');
    setSaving(true);
    try {
      const res = await api.post('/stock-transfers', {
        fromBranchId: source.id,
        toBranchId: Number(toBranchId),
        note: note || null,
        ...(everything
          ? { everything: true }
          : {
              items: lines.map((l) => ({
                productId: l.productId,
                /* Which handset, for anything tracked by IMEI. Without it the
                   server rightly refuses the whole transfer. */
                unitId: l.unitId ?? null,
                quantity: l.quantity,
              })),
            }),
      });
      const sent = res.data.transfer;
      /* Counted in items rather than lines, because that is the column the
         list below shows and two different numbers for one transfer is a
         reason to go and check. */
      const moved = sent.items.reduce((n, l) => n + l.quantity, 0);
      toast(
        everything
          ? `${sent.reference} sent · ${moved} item${moved === 1 ? '' : 's'}`
          : source.id !== from.id && Number(toBranchId) === from.id
            ? `${sent.reference} sent from ${source.name} — receive it when the boxes arrive`
            : `${sent.reference} sent`,
      );
      onSent();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not send that');
    } finally {
      setSaving(false);
    }
  }

  const submit = (e) => {
    e.preventDefault();
    send(false);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={pulling ? 'Pull from the warehouse' : source.id === from.id ? 'Send stock' : `Move stock from ${source.name}`}
      subtitle={`Out of ${source.name}`}
      size="full"
    >
      <form onSubmit={submit} className="space-y-4">
        {sources.length > 1 && (
          <Select
            label="From where"
            name="fromBranchId"
            value={source.id}
            onChange={(e) => choose(Number(e.target.value))}
          >
            {sources.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
                {b.id === from.id ? ' — here' : warehouse && b.id === warehouse.id ? ' — the warehouse' : ''}
              </option>
            ))}
          </Select>
        )}
        <Select
          label="To which branch"
          name="toBranchId"
          value={toBranchId}
          onChange={(e) => setToBranchId(e.target.value)}
          required
        >
          {destinations.length === 0 && <option value="">No other branch to send to</option>}
          {destinations.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
              {b.id === from.id ? ' — here' : ''}
            </option>
          ))}
        </Select>

        <div>
          <span className="mb-1.5 block text-sm font-medium text-slate-700">What is going</span>
          <div className="relative">
            <Search
              size={16}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400"
            />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              /*
               * **Enter adds the top match. It does not send the transfer.**
               *
               * A single line of text in a form is submitted by Enter — that is
               * what browsers do — so typing a product name and pressing Enter,
               * which is what anybody does, sent the whole transfer. With one
               * line on it, or none. The scanner is worse: it types the code
               * and presses Enter itself, so scanning the first box of a
               * delivery dispatched it.
               */
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight((h) => Math.min(h + 1, matches.length - 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight((h) => Math.max(h - 1, 0));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  if (matches[highlight]) add(matches[highlight]);
                } else if (e.key === 'Escape') {
                  setSearch('');
                }
              }}
              placeholder="Search or scan what you are sending…"
              aria-label="Find a product to send"
              className="h-10 w-full rounded-lg bg-white pr-3 pl-9 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
            />
          </div>

          {matches.length > 0 && (
            <ul
              ref={matchListRef}
              className="mt-1 max-h-64 overflow-y-auto rounded-lg ring-1 ring-slate-200"
            >
              {matches.map((p, i) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => add(p)}
                    /* Hovering moves the highlight too, so the mouse and the
                       arrows never disagree about which row Enter would take. */
                    onMouseEnter={() => setHighlight(i)}
                    className={cx(
                      'flex w-full items-center justify-between gap-3 border-b border-rule px-3 py-2 text-left text-sm last:border-b-0',
                      i === highlight ? 'bg-brand-50' : 'hover:bg-slate-50',
                    )}
                  >
                    <span className="min-w-0 truncate">
                      {p.name} <span className="text-xs text-slate-400">{p.sku}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="tnum text-xs text-slate-500">
                        {shelfOf(p)} {source.id === from.id ? 'here' : 'there'}
                      </span>
                      {i === highlight && <CornerDownLeft size={13} className="text-brand-600" />}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {lines.length > 0 && (
            <ul className="mt-2 space-y-1">
              {lines.map((line) => (
                <li key={lineKey(line)} className="flex items-center gap-3 rounded-lg bg-slate-50 px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-slate-800">{line.name}</span>
                    {/* The number on the box, whole and on its own line: it is
                        what makes this row a different thing from the one under
                        it, and beside a model name it was what got cut off. */}
                    {line.imei && (
                      <span className="block font-mono text-xs text-slate-500">{line.imei}</span>
                    )}
                  </span>

                  {line.unitId ? (
                    /* One phone. There is no quantity to type, and a box
                       holding a 1 nobody may change is a box in the way. */
                    <span className="text-xs text-slate-400">1 handset</span>
                  ) : (
                    <>
                      <span className="text-xs text-slate-400">{line.available} here</span>
                      {/*
                        * Text rather than number, so `select()` works.
                        *
                        * `select()` does nothing on `type="number"` — the spec
                        * does not define a selection for it — so the cursor
                        * arrived beside the 1 that is already there and typing
                        * 12 gave 112. `inputMode` still brings up the number
                        * pad on a phone.
                        */}
                      <input
                        type="text"
                        inputMode="numeric"
                        data-qty-for={line.productId}
                        value={line.quantity}
                        onChange={(e) => setQuantity(line.productId, e.target.value.replace(/\D/g, ''))}
                        onFocus={(e) => e.target.select()}
                        /* Back to the search for the next line, rather than
                           sending what is on the transfer so far. */
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter') return;
                          e.preventDefault();
                          searchRef.current?.focus();
                        }}
                        aria-label={`How many ${line.name}`}
                        className="tnum h-8 w-16 rounded-lg bg-white px-2 text-right text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                      />
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      setLines((l) => l.filter((x) => lineKey(x) !== lineKey(line)))
                    }
                    aria-label={`Take ${line.imei || line.name} off`}
                    className="rounded p-1 text-slate-400 hover:bg-white hover:text-red-600"
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/*
          * Everything at once.
          *
          * The case it exists for: a delivery booked in, or a catalogue
          * imported, while standing at the wrong counter. Ninety-seven
          * products and five hundred handsets cannot be searched for one at a
          * time, and a shop told to do that leaves the stock where it wrongly
          * is. Handsets are sent by number — the server builds those lines
          * from the shelf, because a phone is not a quantity.
          */}
        {onTheShelf.length > 0 &&
          source.id === from.id &&
          (confirmAll ? (
            <div className="rounded-xl bg-amber-50 px-3 py-2.5">
              <p className="text-sm text-amber-900">
                Send <span className="font-medium">everything</span> at {from.name} — about{' '}
                {onTheShelf.length} product{onTheShelf.length === 1 ? '' : 's'} and{' '}
                {unitsOnTheShelf} item{unitsOnTheShelf === 1 ? '' : 's'} — to the branch above?
              </p>
              <p className="mt-1 text-xs text-amber-800">
                This shelf is left empty. Nothing is lost: it lands at the other branch when
                somebody there receives it, and the transfer can be cancelled until they do.
              </p>
              <div className="mt-2 flex gap-2">
                <Button type="button" size="sm" variant="secondary" onClick={() => setConfirmAll(false)}>
                  No, go back
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={saving}
                  disabled={!toBranchId}
                  onClick={() => send(true)}
                >
                  Yes, send the lot
                </Button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmAll(true)}
              className="text-sm text-brand-700 underline underline-offset-2 hover:text-brand-800"
            >
              Send everything on this shelf instead
            </button>
          ))}

        <Input label="Note (optional)" name="note" value={note} onChange={(e) => setNote(e.target.value)} />

        <p className="rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
          {source.id !== from.id && Number(toBranchId) === from.id
            ? `This leaves the ${source.name} shelf as soon as you send it, and only lands here when you receive it under “On the way”. In between, it is in the car — counted at neither end, so it cannot be sold twice.`
            : source.id === from.id
              ? 'This leaves the shelf here as soon as you send it, and only lands at the other branch when somebody there receives it. In between, it is in the car — counted at neither end, so it cannot be sold twice.'
              : `This leaves the ${source.name} shelf as soon as you send it, and only lands at the other branch when somebody there receives it. In between, it is in the car — counted at neither end, so it cannot be sold twice.`}
        </p>

        {error && <p className="text-sm text-red-600">{error}</p>}

        <ModalActions>
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" loading={saving} disabled={lines.length === 0 || !toBranchId}>
            <Truck size={16} /> Send it
          </Button>
        </ModalActions>
      </form>

      {/* Which handsets, for a model that is tracked by IMEI. */}
      {picking && (
        <HandsetPicker
          product={picking}
          from={source}
          shelf={pulling ? 'warehouse' : source.id === from.id ? 'here' : String(source.id)}
          already={chosenUnits}
          onAdd={(units) => addHandsets(picking, units)}
          onClose={() => setPicking(null)}
        />
      )}
    </Modal>
  );
}

/** Take delivery, counting what actually came out of the box. */
function ReceiveDialog({ transfer, onClose, onReceived }) {
  const toast = useToast();
  const [counts, setCounts] = useState(() =>
    Object.fromEntries(transfer.items.map((i) => [i.id, i.quantity])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const short = transfer.items.some((i) => Number(counts[i.id]) < i.quantity);

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      await api.post(`/stock-transfers/${transfer.id}/receive`, { counts });
      toast(`${transfer.reference} received`);
      onReceived();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not receive that');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Receive ${transfer.reference}`}
      subtitle={`From ${transfer.from_branch_name}`}
    >
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-slate-500">
          Count what is actually in the box. It is usually what was sent — change a figure only if it is not.
        </p>

        <ul className="space-y-1">
          {transfer.items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 rounded-lg bg-slate-50 px-3 py-2">
              {/* The number on its own line, whole. It is what somebody
                  checks against the phone in their hand, and beside a model
                  name in a narrow row it was the half that got cut off. */}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-slate-800">{item.name}</span>
                {item.imei && (
                  <span className="block font-mono text-xs text-slate-500">{item.imei}</span>
                )}
              </span>
              {/*
                * A handset is one object with a number on it, and it moved to
                * this branch the moment it was sent — receiving only confirms
                * what already happened (see receiveTransfer). A count box
                * against it would let somebody type 0 for a phone that is
                * already on this shelf, which records a figure the stock does
                * not follow. If it genuinely never arrived, that is a phone to
                * go and look for, not a number to change here.
                */}
              {item.unit_id ? (
                <span className="text-xs text-slate-400">1 handset · already here</span>
              ) : (
                <>
                  <span className="text-xs text-slate-400">{item.quantity} sent</span>
                  <input
                    type="number"
                    min="0"
                    max={item.quantity}
                    value={counts[item.id]}
                    onChange={(e) => setCounts((c) => ({ ...c, [item.id]: e.target.value }))}
                    aria-label={`How many ${item.name} arrived`}
                    className="tnum h-8 w-16 rounded-lg bg-white px-2 text-right text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                  />
                </>
              )}
            </li>
          ))}
        </ul>

        {short && (
          <p className="rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
            Less arrived than was sent. The difference is recorded against {transfer.from_branch_name} as
            short, so somebody can go and ask about it — it is not quietly written off.
          </p>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <ModalActions>
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" loading={saving}>
            <PackageCheck size={16} /> Receive it
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** The words for each stage of a transfer, for the detail's timeline. */
function stageLine(transfer) {
  if (transfer.status === 'cancelled') return 'Cancelled — everything went back to the shelf it left';
  if (transfer.status === 'received') {
    return `Received ${when(transfer.received_at)}${transfer.received_by_name ? ` by ${transfer.received_by_name}` : ''}`;
  }
  if (transfer.status === 'sent') return 'On the way — not unpacked yet';
  return 'Not sent yet';
}

/**
 * What moved on one transfer, line by line.
 *
 * The list says a reference, a route and a count, and that is all it said:
 * to find out *which* phone went to Saida on TR-0012 somebody had to go to
 * the handset and work backwards. Clicking the row opens it — every line,
 * with its number if it has one, what was sent and what was counted at the
 * other end, and a short line called out rather than left to be noticed.
 */
function TransferDetail({ transfer, canReceive, onReceive, onClose }) {
  const items = transfer.items || [];
  const sent = items.reduce((n, i) => n + i.quantity, 0);
  const received = transfer.status === 'received';
  const got = received ? items.reduce((n, i) => n + (i.received_quantity ?? i.quantity), 0) : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={transfer.reference}
      subtitle={`${transfer.from_branch_name} → ${transfer.to_branch_name}`}
      size="lg"
    >
      <div className="space-y-4" data-transfer-detail>
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          <div className="flex justify-between gap-3 sm:block">
            <dt className="text-slate-500">Sent</dt>
            <dd className="text-slate-800">
              {transfer.sent_at ? when(transfer.sent_at) : '—'}
              {transfer.sent_by_name ? ` by ${transfer.sent_by_name}` : ''}
            </dd>
          </div>
          <div className="flex justify-between gap-3 sm:block">
            <dt className="text-slate-500">Then</dt>
            <dd className="text-slate-800">{stageLine(transfer)}</dd>
          </div>
          {transfer.note && (
            <div className="flex justify-between gap-3 sm:col-span-2 sm:block">
              <dt className="text-slate-500">Note</dt>
              <dd className="text-slate-800">{transfer.note}</dd>
            </div>
          )}
        </dl>

        <table className="w-full text-sm">
          <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
            <tr>
              <th className="py-2 pr-3 font-medium">Item</th>
              <th className="py-2 pr-3 text-right font-medium">Sent</th>
              {received && <th className="py-2 text-right font-medium">Arrived</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-rule">
            {items.map((item) => {
              const arrived = item.received_quantity ?? item.quantity;
              const short = received && arrived < item.quantity;
              return (
                <tr key={item.id} className={cx(short && 'bg-amber-50')} data-transfer-line>
                  <td className="py-2 pr-3">
                    <span className="block text-slate-800">{item.name}</span>
                    <span className="block text-xs text-slate-400">
                      {item.sku}
                      {item.imei && (
                        <>
                          {' · '}
                          <span className="font-mono text-slate-500">{item.imei}</span>
                        </>
                      )}
                    </span>
                  </td>
                  <td className="tnum py-2 pr-3 text-right text-slate-700">{item.quantity}</td>
                  {received && (
                    <td className={cx('tnum py-2 text-right', short ? 'font-medium text-amber-800' : 'text-slate-700')}>
                      {arrived}
                      {short && <span className="ml-1 text-xs">· {item.quantity - arrived} short</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          <tfoot className="border-t border-slate-200 text-xs text-slate-500">
            <tr>
              <td className="py-2 pr-3">
                {items.length} line{items.length === 1 ? '' : 's'}
              </td>
              <td className="tnum py-2 pr-3 text-right">{sent}</td>
              {received && <td className="tnum py-2 text-right">{got}</td>}
            </tr>
          </tfoot>
        </table>

        <ModalActions>
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            Close
          </Button>
          {canReceive && (
            <Button type="button" className="flex-1" onClick={onReceive}>
              <PackageCheck size={16} /> Receive it
            </Button>
          )}
        </ModalActions>
      </div>
    </Modal>
  );
}

export default function StockTransfers() {
  const toast = useToast();
  const { branch, branches, warehouse, refresh: refreshBranches } = useBranch();
  /* A shop with a warehouse behind it can always pull, even when it is the
     only branch this person is allowed to see. */
  const canPull = Boolean(warehouse && branch && warehouse.id !== branch.id);
  const [transfers, setTransfers] = useState(null);
  const [sending, setSending] = useState(false);
  const [receiving, setReceiving] = useState(null);
  const [viewing, setViewing] = useState(null);

  /*
   * A period and a search, like every other history in the app. The list
   * was the fifty most recent and stopped there, so a shop moving stock
   * every day could not find last month's box at all.
   */
  const history = useHistoryFilter('month');
  const { from: rangeFrom, to: rangeTo } = history.range;

  const load = useCallback(async () => {
    const res = await api.get('/stock-transfers', {
      params: { limit: 2000, from: rangeFrom || undefined, to: rangeTo || undefined },
    });
    setTransfers(res.data.transfers);
  }, [rangeFrom, rangeTo]);

  useEffect(() => {
    load();
  }, [load, branch?.id]);
  useLive(load);

  const shown = (transfers || []).filter(
    (t) =>
      history.within(t.created_at) &&
      history.matches(t.reference, t.from_branch_name, t.to_branch_name, t.note, t.created_by_name),
  );

  const confirm = useConfirm();

  async function cancel(transfer) {
    const agreed = await confirm({
      title: `Cancel ${transfer.reference}?`,
      body: 'Everything on it goes back to the branch it left, and the transfer stays on the list marked cancelled.',
      confirmLabel: 'Cancel it',
      cancelLabel: 'Leave it',
    });
    if (!agreed) return;

    try {
      await api.post(`/stock-transfers/${transfer.id}/cancel`);
      toast(`${transfer.reference} cancelled — the stock is back`);
      await load();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not cancel that', 'error');
    }
  }

  async function openReceive(row) {
    const res = await api.get(`/stock-transfers/${row.id}`);
    setViewing(null);
    setReceiving(res.data.transfer);
  }

  async function openDetail(row) {
    try {
      const res = await api.get(`/stock-transfers/${row.id}`);
      setViewing(res.data.transfer);
    } catch (err) {
      toast(err.response?.data?.error || 'Could not open that transfer', 'error');
    }
  }

  const done = async () => {
    setSending(false);
    setReceiving(null);
    setViewing(null);
    await load();
    await refreshBranches();
  };

  const incoming = (transfers || []).filter(
    (t) => t.status === 'sent' && t.to_branch_id === branch?.id,
  );

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Move stock"
        subtitle={
          canPull
            ? `Pull goods from ${warehouse.name}, or send them to another branch — the same products, on a different shelf`
            : 'Send goods to another branch — the same products, on a different shelf'
        }
        actions={
          <Button onClick={() => setSending(true)} disabled={branches.length < 2 && !canPull}>
            <Plus size={16} /> {canPull ? 'Pull from the warehouse' : 'Send stock'}
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {branches.length < 2 && !canPull && (
          <Card className="mb-4 px-5 py-4">
            <p className="text-sm text-slate-600">
              There is only one branch, so there is nowhere to send anything yet. Open a second one under{' '}
              <strong>Branches</strong> and its shelf can be stocked from this one — no product needs
              entering twice.
            </p>
          </Card>
        )}

        {/* What is waiting to be unpacked comes first: it is stock this shop
            cannot sell until somebody receives it. */}
        {incoming.length > 0 && (
          <Card className="mb-4 ring-amber-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-3">
              <Truck size={16} className="text-amber-600" />
              <h2 className="text-sm font-semibold text-slate-900">
                On the way to {branch?.name} — {incoming.length} to unpack
              </h2>
            </div>
            <ul className="divide-y divide-rule">
              {incoming.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-slate-800">
                      <button
                        type="button"
                        onClick={() => openDetail(t)}
                        className="rounded underline-offset-2 hover:underline focus:underline focus:outline-none"
                      >
                        {t.reference}
                      </button>{' '}
                      <span className="text-slate-400">from {t.from_branch_name}</span>
                    </p>
                    <p className="text-xs text-slate-400">
                      {t.item_count} item{t.item_count === 1 ? '' : 's'} · sent{' '}
                      {when(t.sent_at)}
                      {t.note ? ` · ${t.note}` : ''}
                    </p>
                  </div>
                  <Button size="sm" onClick={() => openReceive(t)}>
                    <PackageCheck size={14} /> Receive
                  </Button>
                </li>
              ))}
            </ul>
          </Card>
        )}

        <HistoryFilter
          filter={history}
          label="Search transfers"
          placeholder="Reference, branch, note, who sent it…"
        />

        <Card>
          {!transfers ? (
            <div className="space-y-2 p-5">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-12" />
              ))}
            </div>
          ) : shown.length === 0 ? (
            <EmptyState
              icon={Truck}
              title={transfers.length === 0 ? 'Nothing has moved between branches' : 'Nothing in this period'}
              description={
                transfers.length === 0
                  ? 'Sending stock keeps one catalogue and moves the shelf.'
                  : 'Widen the period above, or clear the search.'
              }
            />
          ) : (
            <table className="w-full text-sm">
              <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-2.5 font-medium">Reference</th>
                  <th className="px-3 py-2.5 font-medium">Route</th>
                  <th className="px-3 py-2.5 text-right font-medium">Items</th>
                  <th className="px-3 py-2.5 font-medium">Sent</th>
                  <th className="px-5 py-2.5 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {shown.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => openDetail(t)}
                    className={cx(
                      'cursor-pointer transition hover:bg-slate-50',
                      t.status === 'cancelled' && 'opacity-55',
                    )}
                    data-transfer-row={t.reference}
                  >
                    <td className="px-5 py-2.5 font-medium text-slate-800">
                      {/* A real button under the row's click, so the keyboard
                          can open it too. */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openDetail(t);
                        }}
                        className="rounded underline-offset-2 hover:underline focus:underline focus:outline-none"
                      >
                        {t.reference}
                      </button>
                    </td>
                    <td className="px-3 py-2.5 text-slate-600">
                      <span className="inline-flex items-center gap-1.5">
                        {t.from_branch_name}
                        <ArrowRight size={13} className="text-slate-400" />
                        {t.to_branch_name}
                      </span>
                    </td>
                    <td className="tnum px-3 py-2.5 text-right text-slate-700">{t.item_count}</td>
                    <td className="px-3 py-2.5 text-xs text-slate-400">
                      {t.sent_at ? when(t.sent_at) : '—'}
                    </td>
                    <td className="px-5 py-2.5">
                      <div className="flex items-center justify-end gap-2">
                        <Badge tone={STATUS_TONES[t.status]}>
                          {t.status === 'sent' ? 'on the way' : t.status}
                        </Badge>
                        {t.status === 'sent' && t.from_branch_id === branch?.id && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={(e) => {
                              e.stopPropagation();
                              cancel(t);
                            }}
                          >
                            <Ban size={13} /> Cancel
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      {sending && branch && (
        <SendDialog
          branches={branches}
          from={branch}
          warehouse={warehouse}
          onClose={() => setSending(false)}
          onSent={done}
        />
      )}
      {receiving && (
        <ReceiveDialog transfer={receiving} onClose={() => setReceiving(null)} onReceived={done} />
      )}
      {viewing && !receiving && (
        <TransferDetail
          transfer={viewing}
          canReceive={viewing.status === 'sent' && viewing.to_branch_id === branch?.id}
          onReceive={() => openReceive(viewing)}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}
