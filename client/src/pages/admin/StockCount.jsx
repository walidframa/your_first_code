import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  ArrowLeft,
  Check,
  ClipboardCheck,
  Download,
  Printer,
  ScanLine,
  Search,
  Smartphone,
  X,
} from 'lucide-react';
import api from '../../api';
import PageHeader from '../../components/PageHeader';
import ExportList from '../../components/ExportList';
import BarcodeScanner, { ScanButton, canScan } from '../../components/BarcodeScanner';
import { useConfirm } from '../../components/ConfirmProvider';
import { useLive } from '../../lib/live';
import { useRevalidate } from '../../lib/revalidate';
import { matchesSearch } from '../../lib/search';
import { when } from '../../lib/when';
import {
  STATUS_LABELS,
  STATUS_TONES,
  emptyOnRecord,
  findByCode,
  hasVariance,
  keepsRow,
  normaliseImei,
  scopeOf,
} from '../../lib/stockCounts';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  LoadError,
  Modal,
  ModalActions,
  ProductThumb,
  Skeleton,
  cx,
  money,
  useToast,
} from '../../components/ui';

const signed = (n) => (n > 0 ? `+${n}` : String(n));

function Delta({ value, muted = false }) {
  if (value === null || value === undefined) return <span className="text-slate-300">—</span>;
  if (value === 0) {
    return (
      <span className={cx('inline-flex items-center gap-1 text-xs font-medium', muted ? 'text-slate-400' : 'text-emerald-700')}>
        <Check size={12} /> Right
      </span>
    );
  }
  return (
    <span
      className={cx(
        'tnum inline-flex rounded-full px-2 py-0.5 text-xs font-semibold',
        value > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700',
      )}
    >
      {signed(value)}
    </span>
  );
}

/**
 * Counting a phone by its numbers.
 *
 * The handsets on record are listed with a tick against each one scanned, so
 * the person can see which box is still to be found. A number scanned that is
 * on none of them is kept and reported as not belonging here, with where the
 * records say it is.
 */
function HandsetsDialog({ item, onClose, onSave }) {
  const [scanned, setScanned] = useState(() => item.line?.imeis || []);
  const [note, setNote] = useState(item.line?.note || '');
  const [code, setCode] = useState('');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef(null);

  const add = (raw) => {
    const n = normaliseImei(raw);
    if (!n) return;
    setScanned((list) => (list.includes(n) ? list : [...list, n]));
    setCode('');
    inputRef.current?.focus();
  };
  const remove = (n) => setScanned((list) => list.filter((x) => x !== n));

  const has = (h) => scanned.includes(h.imei) || (h.imei2 && scanned.includes(h.imei2));
  const known = new Set((item.handsets || []).flatMap((h) => [h.imei, h.imei2].filter(Boolean)));
  const strangers = scanned.filter((n) => !known.has(n));
  const found = (item.handsets || []).filter(has).length;

  async function save() {
    setSaving(true);
    try {
      await onSave({ imeis: scanned, note: note.trim() || null });
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={item.name} subtitle={`${item.sku} · ${item.handsets?.length ?? 0} on record here`}>
      <div className="space-y-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            add(code);
          }}
          className="flex gap-2"
        >
          <Input
            ref={inputRef}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Scan or type an IMEI, then Enter"
            inputMode="numeric"
            autoFocus
            aria-label="Handset number"
          />
          <Button type="submit" variant="secondary" disabled={!normaliseImei(code)}>
            Add
          </Button>
        </form>

        <ul className="divide-y divide-rule rounded-xl ring-1 ring-slate-900/[0.07]">
          {(item.handsets || []).map((h) => (
            <li key={h.imei} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
              <span className="tnum text-slate-800">
                {h.imei}
                {h.imei2 ? <span className="text-slate-400"> / {h.imei2}</span> : null}
              </span>
              {has(h) ? (
                <Badge tone="good" icon={Check}>
                  Seen
                </Badge>
              ) : (
                <Badge tone="warning">Not scanned</Badge>
              )}
            </li>
          ))}
          {(item.handsets || []).length === 0 && (
            <li className="px-4 py-3 text-sm text-slate-500">No handset of this product is on record at this branch.</li>
          )}
        </ul>

        {strangers.length > 0 && (
          <div className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p className="font-medium">Scanned, but not on this shelf’s records</p>
            <ul className="mt-1 space-y-1">
              {strangers.map((n) => {
                const where = item.line?.unexpected?.find((u) => u.imei === n)?.where;
                return (
                  <li key={n} className="flex items-center justify-between gap-3">
                    <span className="tnum">
                      {n}
                      {where ? <span className="text-amber-700"> · {where}</span> : null}
                    </span>
                    <button type="button" onClick={() => remove(n)} className="text-amber-700 hover:text-amber-900" aria-label={`Remove ${n}`}>
                      <X size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <Input label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. one in the repair drawer" />

        <p className="text-xs text-slate-500">
          {found} of {item.handsets?.length ?? 0} seen. Handsets are reported, not adjusted — a phone that is missing is a
          question for the owner, not a figure to overwrite.
        </p>

        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} className="flex-1">
            Cancel
          </Button>
          <Button type="button" onClick={save} loading={saving} className="flex-1">
            Save
          </Button>
        </ModalActions>
      </div>
    </Modal>
  );
}

/**
 * One count: every product in its scope, what was found against what the
 * records said, and the buttons that end it.
 *
 * Built for standing at a shelf: a scan box at the top that takes a barcode,
 * a SKU or an IMEI and does the obvious thing with it, a counted box on every
 * row that saves itself and moves to the next on Enter, and filters so the
 * person can see what is left to do and what disagrees.
 */
export default function StockCount() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();

  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  /*
   * Skip what the records say is not there. Remembered, because a shop that
   * wants it wants it on every count, and it is a question of how that shop
   * counts rather than of this count.
   */
  const [hideEmpty, setHideEmpty] = useState(() => localStorage.getItem('pos_count_hide_empty') === 'true');
  function chooseHideEmpty(next) {
    setHideEmpty(next);
    localStorage.setItem('pos_count_hide_empty', String(next));
  }
  const [code, setCode] = useState('');
  const [scanning, setScanning] = useState(false);
  const [drafts, setDrafts] = useState({});
  const [handsetsFor, setHandsetsFor] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);
  const codeRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get(`/inventory/counts/${id}`);
      setData(res.data);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);
  useLive(load, ['inventory']);
  useRevalidate(load);

  const count = data?.count;
  const items = useMemo(() => data?.items || [], [data]);
  const open = count?.status === 'open';

  /** Put one product's line back from the server's answer, then settle the totals quietly. */
  const saveLine = useCallback(
    async (productId, body) => {
      try {
        const res = await api.put(`/inventory/counts/${id}/lines`, { productId, ...body });
        setData((d) => (d ? { ...d, items: d.items.map((it) => (it.product_id === productId ? res.data.item : it)) } : d));
        setDrafts((m) => {
          const next = { ...m };
          delete next[productId];
          return next;
        });
        load();
        return res.data.item;
      } catch (err) {
        toast(err.response?.data?.error || 'That could not be saved', 'error');
        throw err;
      }
    },
    [id, load, toast],
  );

  const draftOf = (it) => drafts[it.product_id] ?? {};
  const setDraft = (it, patch) => setDrafts((m) => ({ ...m, [it.product_id]: { ...(m[it.product_id] ?? {}), ...patch } }));

  /** The counted box lost focus or took Enter: save it if it changed. */
  async function commit(it) {
    const d = draftOf(it);
    const typed = d.counted;
    const noteTyped = d.note;
    const counted = typed === undefined ? (it.line?.counted ?? null) : typed === '' ? null : Number(typed);
    const note = noteTyped === undefined ? (it.line?.note ?? null) : noteTyped.trim() || null;
    const unchanged = counted === (it.line?.counted ?? null) && note === (it.line?.note ?? null);
    if (unchanged) {
      setDrafts((m) => {
        const next = { ...m };
        delete next[it.product_id];
        return next;
      });
      return;
    }
    if (counted !== null && (!Number.isInteger(counted) || counted < 0)) {
      toast('A count is a whole number of zero or more', 'error');
      return;
    }
    await saveLine(it.product_id, { counted, note }).catch(() => {});
  }

  function focusNext(from) {
    const boxes = [...document.querySelectorAll('[data-count-input]')];
    const i = boxes.indexOf(from);
    const next = boxes[i + 1];
    if (next) {
      next.focus();
      next.select?.();
    } else {
      codeRef.current?.focus();
    }
  }

  /** A code arrived — from the scanner gun, the camera, or typed. */
  async function takeCode(raw) {
    const typed = String(raw || '').trim();
    setCode('');
    if (!typed) return;
    const hit = findByCode(items, typed);
    if (!hit) {
      toast(`Nothing in this count has the code ${typed}`, 'error');
      return;
    }
    if (hit.ambiguous) {
      toast(`${hit.imei} is on no handset here — open the phone’s row and add it there`, 'error');
      return;
    }
    if (!hit.item) {
      toast(`No handset in this count carries ${hit.imei}`, 'error');
      return;
    }
    const it = hit.item;
    try {
      if (it.tracks_units) {
        const list = it.line?.imeis || [];
        if (list.includes(hit.imei)) {
          toast(`${hit.imei} was already scanned`);
          return;
        }
        const saved = await saveLine(it.product_id, { counted: list.length + 1, imeis: [...list, hit.imei], note: it.line?.note ?? null });
        toast(
          hit.unexpected
            ? `${hit.imei} is not on this shelf’s records — kept as a finding on ${it.name}`
            : `${it.name}: ${saved.line.found} of ${it.handsets.length} seen`,
        );
      } else {
        const next = (it.line?.counted ?? 0) + 1;
        await saveLine(it.product_id, { counted: next, note: it.line?.note ?? null });
        toast(`${it.name}: ${next}`);
      }
      setFlash(it.product_id);
      setTimeout(() => setFlash((f) => (f === it.product_id ? null : f)), 1200);
      document.querySelector(`[data-count-row="${it.product_id}"]`)?.scrollIntoView({ block: 'nearest' });
    } catch {
      /* said by saveLine */
    }
  }

  async function apply() {
    const s = data.summary;
    const lines = [
      `${s.counted} of ${s.products} products counted${s.remaining ? `; ${s.remaining} not counted and left as they are` : ''}.`,
      s.variances
        ? `${s.variances} with a difference: ${s.over_units ? `${s.over_units} unit${s.over_units === 1 ? '' : 's'} over (${money(s.over_cost)} at cost)` : ''}${s.over_units && s.short_units ? ', ' : ''}${s.short_units ? `${s.short_units} unit${s.short_units === 1 ? '' : 's'} short (${money(s.short_cost)} at cost)` : ''}.`
        : 'Every count agrees with the records.',
      s.handsets_missing || s.handsets_unexpected
        ? `Handsets: ${s.handsets_missing} not found, ${s.handsets_unexpected} not on record — reported, not changed.`
        : null,
      'Each shelf moves by the difference found, logged as a count correction with your name.',
    ].filter(Boolean);
    const agreed = await confirm({
      title: `Apply ${count.reference}?`,
      body: lines.join(' '),
      confirmLabel: 'Apply the count',
      cancelLabel: 'Not yet',
      tone: 'primary',
    });
    if (!agreed) return;
    setBusy(true);
    try {
      const res = await api.post(`/inventory/counts/${id}/apply`, {});
      setData(res.data);
      toast(`${count.reference} applied — ${res.data.applied} product${res.data.applied === 1 ? '' : 's'} corrected`);
    } catch (err) {
      toast(err.response?.data?.error || 'The count could not be applied', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    const agreed = await confirm({
      title: `Cancel ${count.reference}?`,
      body: 'Nothing on the shelf changes. What was counted so far stays on the record of this count, marked cancelled.',
      confirmLabel: 'Cancel the count',
      cancelLabel: 'Keep counting',
      tone: 'danger',
    });
    if (!agreed) return;
    setBusy(true);
    try {
      await api.post(`/inventory/counts/${id}/cancel`, {});
      await load();
      toast(`${count.reference} cancelled`);
    } catch (err) {
      toast(err.response?.data?.error || 'The count could not be cancelled', 'error');
    } finally {
      setBusy(false);
    }
  }

  const { shown, emptyHidden } = useMemo(() => {
    const term = search.trim().toLowerCase();
    const matching = items.filter(
      (it) => keepsRow(filter, it) && matchesSearch(term, it.name, it.sku, it.supplier, it.category_name),
    );
    if (!hideEmpty) return { shown: matching, emptyHidden: 0 };
    const kept = matching.filter((it) => !emptyOnRecord(it));
    return { shown: kept, emptyHidden: matching.length - kept.length };
  }, [items, filter, search, hideEmpty]);

  const exportColumns = useMemo(
    () => [
      { key: 'name', label: 'Product', get: (r) => r.name, default: true },
      { key: 'sku', label: 'SKU', get: (r) => r.sku, default: true },
      { key: 'category', label: 'Category', get: (r) => r.category_name || '', default: true },
      { key: 'expected', label: 'On record', get: (r) => (r.line ? r.line.expected : r.shelf_now), align: 'right', default: true },
      { key: 'counted', label: 'Counted', get: (r) => (r.line ? r.line.counted : ''), align: 'right', default: true },
      { key: 'delta', label: 'Difference', get: (r) => (r.line && !r.tracks_units ? r.line.delta : ''), align: 'right', default: true },
      { key: 'applied', label: 'Applied', get: (r) => r.line?.applied_delta ?? '', align: 'right', default: count?.status === 'applied' },
      { key: 'cost', label: 'Difference at cost', get: (r) => (r.line && !r.tracks_units ? Math.round(r.line.delta * (Number(r.cost) || 0) * 100) / 100 : ''), align: 'right', default: true },
      { key: 'missing', label: 'Handsets missing', get: (r) => (r.line?.missing || []).join(', '), default: false },
      { key: 'unexpected', label: 'Handsets not on record', get: (r) => (r.line?.unexpected || []).map((u) => u.imei).join(', '), default: false },
      { key: 'note', label: 'Note', get: (r) => r.line?.note || '', default: true },
      { key: 'who', label: 'Counted by', get: (r) => r.line?.counted_by_name || '', default: false },
      { key: 'when', label: 'Counted at', get: (r) => (r.line ? when(r.line.counted_at) : ''), default: false },
    ],
    [count?.status],
  );

  if (failed) return <LoadError onRetry={load} />;
  if (!data) {
    return (
      <div className="p-6">
        <Skeleton className="h-64" />
      </div>
    );
  }

  const s = data.summary;
  const title = `${count.reference}${count.name ? ` · ${count.name}` : ''}`;
  const subtitle = [
    scopeOf(count),
    count.branch_name,
    `started ${when(count.started_at)}${count.started_by_name ? ` by ${count.started_by_name}` : ''}`,
    count.finished_at ? `${STATUS_LABELS[count.status].toLowerCase()} ${when(count.finished_at)}${count.finished_by_name ? ` by ${count.finished_by_name}` : ''}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="flex h-full flex-col" data-stock-count={count.reference}>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <button
              type="button"
              onClick={() => navigate('/admin/stock-counts')}
              className="no-print -ml-1 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              aria-label="Back to all counts"
            >
              <ArrowLeft size={18} />
            </button>
            {title}
            <Badge tone={STATUS_TONES[count.status]}>{STATUS_LABELS[count.status]}</Badge>
          </span>
        }
        subtitle={subtitle}
        actions={
          <div className="no-print flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => setExporting(true)}>
              <Download size={14} /> Export
            </Button>
            <Button variant="secondary" size="sm" onClick={() => window.print()}>
              <Printer size={14} /> Print
            </Button>
            {open && (
              <>
                <Button variant="secondary" size="sm" onClick={cancel} disabled={busy}>
                  Cancel count
                </Button>
                <Button size="sm" onClick={apply} disabled={busy || s.counted === 0} data-apply-count>
                  <ClipboardCheck size={14} /> Apply count
                </Button>
              </>
            )}
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mb-4 grid grid-cols-2 gap-4 sm:grid-cols-4" data-count-summary>
          <Card className="px-4 py-3.5">
            <p className="text-xs text-slate-500">Counted</p>
            <p className="mt-1 text-2xl font-semibold text-slate-900">
              {s.counted} <span className="text-base font-normal text-slate-400">of {s.products}</span>
            </p>
            <p className="mt-0.5 text-xs text-slate-400">{s.remaining ? `${s.remaining} still to count` : 'Everything counted'}</p>
          </Card>
          <Card className="px-4 py-3.5">
            <p className="text-xs text-slate-500">Differences</p>
            <p className="mt-1 text-2xl font-semibold text-slate-900">{s.variances}</p>
            <p className="mt-0.5 text-xs text-slate-400">{s.variances ? 'products that disagree with the records' : 'none so far'}</p>
          </Card>
          <Card className="px-4 py-3.5">
            <p className="text-xs text-slate-500">Over</p>
            <p className="mt-1 text-2xl font-semibold text-emerald-700">{s.over_units ? `+${s.over_units}` : '0'}</p>
            <p className="mt-0.5 text-xs text-slate-400">{money(s.over_cost)} at cost</p>
          </Card>
          <Card className="px-4 py-3.5">
            <p className="text-xs text-slate-500">Short</p>
            <p className="mt-1 text-2xl font-semibold text-red-600">{s.short_units ? `−${s.short_units}` : '0'}</p>
            <p className="mt-0.5 text-xs text-slate-400">
              {money(s.short_cost)} at cost
              {s.handsets_missing ? ` · ${s.handsets_missing} handset${s.handsets_missing === 1 ? '' : 's'} not found` : ''}
            </p>
          </Card>
        </div>

        {open && (
          <Card className="no-print mb-4 px-5 py-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                takeCode(code);
              }}
              className="flex items-center gap-2"
            >
              <div className="relative flex-1">
                <ScanLine size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400" />
                <input
                  ref={codeRef}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="Scan a barcode or IMEI here — each scan counts one"
                  className="h-10 w-full rounded-lg bg-slate-100 pr-3 pl-9 text-sm ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none"
                  aria-label="Scan or type a code"
                  autoComplete="off"
                  data-count-scan
                />
              </div>
              {canScan() && <ScanButton onClick={() => setScanning(true)} />}
              <Button type="submit" variant="secondary" disabled={!code.trim()}>
                Count one
              </Button>
            </form>
            <p className="mt-2 text-xs text-slate-500">
              Or type the figure straight into a row below — Enter saves it and moves to the next. The records are
              only changed when you apply the count.
            </p>
          </Card>
        )}

        <Card>
          <div className="no-print flex flex-wrap items-center gap-3 border-b border-slate-100 px-5 py-3">
            <div className="relative min-w-[12rem] flex-1">
              <Search size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Find a product…"
                className="h-9 w-full rounded-lg bg-slate-100 pr-3 pl-9 text-sm ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none"
                aria-label="Find a product in this count"
              />
            </div>
            <div className="flex max-w-full overflow-x-auto rounded-lg bg-slate-100 p-0.5 text-sm font-medium">
              {[
                { key: 'all', label: 'All' },
                { key: 'remaining', label: `To count${s.remaining ? ` · ${s.remaining}` : ''}` },
                { key: 'variances', label: `Differences${s.variances ? ` · ${s.variances}` : ''}` },
                { key: 'counted', label: 'Counted' },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setFilter(f.key)}
                  className={cx(
                    'rounded-md px-3 py-1 whitespace-nowrap transition',
                    filter === f.key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500',
                  )}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <label
              className="flex items-center gap-2 text-sm whitespace-nowrap text-slate-600"
              title="Skip the products the records say are empty and nobody has counted yet"
            >
              <input
                type="checkbox"
                data-count-hide-empty=""
                checked={hideEmpty}
                onChange={(e) => chooseHideEmpty(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-brand-600"
              />
              Hide 0 on record
            </label>
          </div>

          {shown.length === 0 ? (
            <EmptyState
              icon={filter === 'remaining' ? Check : Search}
              title={
                emptyHidden > 0
                  ? 'Only empty shelves left'
                  : filter === 'remaining' && !search
                    ? 'Everything is counted'
                    : 'No product matches'
              }
              description={
                emptyHidden > 0
                  ? `${emptyHidden} product${emptyHidden === 1 ? '' : 's'} with 0 on record ${emptyHidden === 1 ? 'is' : 'are'} hidden — untick “Hide 0 on record” to see ${emptyHidden === 1 ? 'it' : 'them'}.`
                  : filter === 'remaining' && !search
                    ? 'Apply the count to put the records right.'
                    : 'Try another filter or search.'
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Product</th>
                    <th className="px-3 py-2.5 text-right font-medium">On record</th>
                    <th className="px-3 py-2.5 text-right font-medium">Counted</th>
                    <th className="px-3 py-2.5 text-right font-medium">Difference</th>
                    {count.status === 'applied' && <th className="px-3 py-2.5 text-right font-medium">Applied</th>}
                    <th className="px-3 py-2.5 font-medium">Note</th>
                    <th className="px-5 py-2.5 font-medium">Counted by</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule">
                  {shown.map((it) => {
                    const line = it.line;
                    const d = draftOf(it);
                    const countedValue = d.counted !== undefined ? d.counted : line ? String(line.counted) : '';
                    const noteValue = d.note !== undefined ? d.note : line?.note || '';
                    return (
                      <tr
                        key={it.product_id}
                        data-count-row={it.product_id}
                        className={cx(
                          'transition-colors',
                          flash === it.product_id ? 'bg-brand-50' : hasVariance(it) ? 'bg-amber-50/40' : 'hover:bg-slate-50/60',
                        )}
                      >
                        <td className="px-5 py-2.5">
                          <div className="flex items-center gap-3">
                            <ProductThumb product={it} size="sm" />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-slate-800">{it.name}</p>
                              <p className="truncate text-xs text-slate-400">
                                {it.sku}
                                {it.category_name ? ` · ${it.category_name}` : ''}
                                {it.tracks_units ? ' · by IMEI' : ''}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="tnum px-3 py-2.5 text-right text-slate-700">
                          {line ? line.expected : it.shelf_now}
                          {line?.moved_since && (
                            <p className="text-xs text-amber-700" title="The shelf has moved since this was counted — a sale or a delivery. The difference found still applies.">
                              now {it.shelf_now}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {it.tracks_units ? (
                            <button
                              type="button"
                              onClick={() => setHandsetsFor(it)}
                              className={cx(
                                'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm ring-1 transition',
                                line ? 'bg-white text-slate-800 ring-edge hover:bg-slate-50' : 'bg-slate-100 text-slate-600 ring-transparent hover:bg-slate-200',
                              )}
                              data-count-handsets={it.product_id}
                            >
                              <Smartphone size={14} />
                              {line ? `${line.found} of ${it.handsets.length} seen` : open ? 'Scan handsets' : 'Not counted'}
                            </button>
                          ) : open ? (
                            <input
                              type="number"
                              min="0"
                              step="1"
                              inputMode="numeric"
                              value={countedValue}
                              placeholder="—"
                              onChange={(e) => setDraft(it, { counted: e.target.value })}
                              onBlur={() => commit(it)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commit(it);
                                  focusNext(e.currentTarget);
                                }
                              }}
                              className={cx(
                                'tnum h-9 w-24 rounded-lg px-2 text-right text-sm ring-1 transition focus:outline-none focus:ring-2 focus:ring-brand-600',
                                line ? 'bg-white ring-edge' : 'bg-slate-100 ring-transparent',
                              )}
                              aria-label={`Counted ${it.name}`}
                              data-count-input
                            />
                          ) : (
                            <span className="tnum text-slate-700">{line ? line.counted : <span className="text-slate-300">not counted</span>}</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {it.tracks_units ? (
                            line ? (
                              line.missing.length || line.unexpected.length ? (
                                <div className="text-xs">
                                  {line.missing.length > 0 && (
                                    <p className="text-red-700">{line.missing.length} not found</p>
                                  )}
                                  {line.unexpected.length > 0 && (
                                    <p className="text-amber-700">{line.unexpected.length} not on record</p>
                                  )}
                                </div>
                              ) : (
                                <Delta value={0} />
                              )
                            ) : (
                              <Delta value={null} />
                            )
                          ) : (
                            <Delta value={line ? line.delta : null} />
                          )}
                        </td>
                        {count.status === 'applied' && (
                          <td className="tnum px-3 py-2.5 text-right text-slate-700">
                            {line && !it.tracks_units ? (
                              <>
                                {signed(line.applied_delta ?? 0)}
                                {line.applied_delta !== line.delta && (
                                  <p className="text-xs text-amber-700">stopped at zero</p>
                                )}
                              </>
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>
                        )}
                        <td className="px-3 py-2.5">
                          {open && !it.tracks_units ? (
                            <input
                              value={noteValue}
                              placeholder="Note"
                              onChange={(e) => setDraft(it, { note: e.target.value })}
                              onBlur={() => commit(it)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commit(it);
                                }
                              }}
                              className="h-9 w-full min-w-[8rem] rounded-lg bg-transparent px-2 text-sm ring-1 ring-transparent transition hover:ring-edge focus:bg-white focus:ring-brand-600 focus:outline-none"
                              aria-label={`Note for ${it.name}`}
                            />
                          ) : (
                            <span className="text-slate-600">{line?.note || <span className="text-slate-300">—</span>}</span>
                          )}
                        </td>
                        <td className="px-5 py-2.5 text-xs text-slate-500">
                          {line ? (
                            <>
                              {line.counted_by_name || '—'}
                              <br />
                              <span className="text-slate-400">{when(line.counted_at)}</span>
                            </>
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {handsetsFor && (
        <HandsetsDialog
          item={items.find((it) => it.product_id === handsetsFor.product_id) || handsetsFor}
          onClose={() => setHandsetsFor(null)}
          onSave={({ imeis, note }) => saveLine(handsetsFor.product_id, { counted: imeis.length, imeis, note })}
        />
      )}

      {scanning && (
        <BarcodeScanner
          onCancel={() => setScanning(false)}
          onScanned={(value) => {
            setScanning(false);
            takeCode(value);
          }}
        />
      )}

      <ExportList
        open={exporting}
        onClose={() => setExporting(false)}
        title={`Export ${count.reference}`}
        subtitle={`${shown.length} product${shown.length === 1 ? '' : 's'} as shown`}
        filename={`stock-count-${count.reference}`}
        columns={exportColumns}
        rows={shown}
        storageKey="export.stockCount"
      />
    </div>
  );
}
