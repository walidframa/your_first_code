import { matchesSearch } from '../../lib/search';
import { useCallback, useEffect, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, ClipboardCheck, History, Search, SlidersHorizontal ,
  Smartphone,
} from 'lucide-react';
import { useNavigate } from 'react-router';
import api from '../../api';
import HandsetFinder, { looksLikeImei } from '../../components/HandsetFinder';
import StockScope, { stockScopeParams } from '../../components/StockScope';
import { useBranch } from '../../context/BranchContext';
import { useLive } from '../../lib/live';
import PageHeader from '../../components/PageHeader';
import { when } from '../../lib/when';
import { useRevalidate } from '../../lib/revalidate';
import {
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  ModalActions,
  ProductThumb,
  Select,
  Skeleton,
  StockBadge,
  cx,
  money,
  useToast,
} from '../../components/ui';

const REASON_LABELS = {
  received: 'Stock received',
  damaged: 'Damaged',
  theft: 'Theft / shrinkage',
  count_correction: 'Count correction',
  return: 'Customer return',
  transfer: 'Transfer',
  other: 'Other',
  /* Written by the register, not chosen by anybody: the sale and the refund. */
  sale: 'Sold at the register',
  refund: 'Refunded at the register',
  /* The stock check's "yes, that is what happened" on an unexplained change. */
  reconciled: 'Difference accepted',
};

/**
 * `branchId` is the shelf the picker was on, when it was on another branch's;
 * null means the branch the app is standing at. The correction lands on that
 * shelf, and the figure shown as "currently" is that shelf's — with the picker
 * on "all branches" the row's `stock` is the company total, which is not a
 * number anybody can correct, so the branch's own figure is read off the
 * per-branch breakdown instead.
 */
function AdjustModal({ product, reasons, branchId = null, onClose, onSaved }) {
  const toast = useToast();
  const { branch, branches } = useBranch();
  const [mode, setMode] = useState('add');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('received');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const atBranch = branchId ?? branch?.id ?? null;
  const atName = branches?.find((b) => b.id === atBranch)?.name || branch?.name || null;
  const current = product.stock_by_branch?.find((b) => b.branch_id === atBranch)?.stock ?? product.stock;
  /* Named only when there is more than one shelf it could mean. */
  const where = branches?.length > 1 && atName ? ` · at ${atName}` : '';

  const parsed = Number(amount);
  const delta = mode === 'add' ? parsed : mode === 'remove' ? -parsed : parsed - current;
  const resulting = mode === 'set' ? parsed : current + delta;
  const valid = Number.isFinite(parsed) && amount !== '' && delta !== 0 && resulting >= 0;

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      /*
       * "Set to" goes as the count itself and the server works out the
       * difference against the shelf it lands on — a difference worked out
       * here, from a figure that might have been another branch's, landed the
       * shelf somewhere other than what was typed.
       */
      await api.post(
        '/inventory/adjust',
        {
          productId: product.id,
          ...(mode === 'set' ? { setTo: Math.trunc(parsed) } : { delta: Math.trunc(delta) }),
          reason,
          note: note.trim() || null,
        },
        { params: branchId ? { branchId } : {} },
      );
      toast(`${product.name} updated to ${resulting} in stock`);
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Adjustment failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title="Adjust stock" subtitle={`${product.name} · ${product.sku}${where}`}>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center gap-3 rounded-xl bg-slate-50 px-4 py-3">
          <ProductThumb product={product} />
          <div>
            <p className="text-sm font-medium text-slate-800">{product.name}</p>
            <p className="tnum text-xs text-slate-500">Currently {current} in stock</p>
          </div>
        </div>

        <div className="flex max-w-full overflow-x-auto rounded-lg bg-slate-100 p-0.5 text-sm font-medium">
          {[
            { key: 'add', label: 'Add' },
            { key: 'remove', label: 'Remove' },
            { key: 'set', label: 'Set to' },
          ].map((m) => (
            <button
              key={m.key}
              type="button"
              onClick={() => setMode(m.key)}
              className={cx(
                'flex-1 rounded-md px-3 py-1.5 whitespace-nowrap transition',
                mode === m.key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800',
              )}
            >
              {m.label}
            </button>
          ))}
        </div>

        <Input
          type="number"
          min="0"
          step="1"
          label={mode === 'set' ? 'New stock level' : 'Quantity'}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          autoFocus
          required
        />

        <Select label="Reason" value={reason} onChange={(e) => setReason(e.target.value)}>
          {reasons.map((r) => (
            <option key={r} value={r}>
              {REASON_LABELS[r] || r}
            </option>
          ))}
        </Select>

        <Input
          label="Note (optional)"
          placeholder="e.g. PO #1042"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />

        {amount !== '' && Number.isFinite(parsed) && (
          <p className={cx('text-sm', resulting < 0 ? 'text-red-600' : 'text-slate-600')}>
            {resulting < 0
              ? 'That would take stock below zero.'
              : `New stock level: ${current} → ${resulting}`}
          </p>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}

        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} className="flex-1">
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={!valid} loading={saving}>
            Save adjustment
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function HistoryModal({ product, onClose }) {
  const [movements, setMovements] = useState(null);

  useEffect(() => {
    api
      .get('/inventory/movements', { params: { productId: product.id, limit: 100 } })
      .then((res) => setMovements(res.data.movements));
  }, [product.id]);

  return (
    <Modal open onClose={onClose} title="Stock history" subtitle={`${product.name} · ${product.sku}`}>
      {!movements ? (
        <Skeleton className="h-32" />
      ) : movements.length === 0 ? (
        <EmptyState icon={History} title="No movements yet" description="Sales, deliveries, transfers, corrections and imports appear here." />
      ) : (
        <ul className="divide-y divide-rule">
          {movements.map((m) => (
            <li key={m.id} className="flex items-start gap-3 py-2.5">
              <div
                className={cx(
                  'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
                  m.delta > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-600',
                )}
              >
                {m.delta > 0 ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-slate-800">
                  {REASON_LABELS[m.reason] || m.reason}
                  <span className="tnum ml-2 font-normal text-slate-500">
                    {m.delta > 0 ? '+' : ''}
                    {m.delta} → {m.resulting_stock}
                  </span>
                </p>
                <p className="text-xs text-slate-400">
                  {when(m.created_at)} · {m.user_name || 'System'}
                  {m.note ? ` · ${m.note}` : ''}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

export default function Inventory() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  /* A count under way at this branch, so the screen can say so and lead to it. */
  const [openCounts, setOpenCounts] = useState([]);
  const [reasons, setReasons] = useState([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [adjusting, setAdjusting] = useState(null);
  const [viewingHistory, setViewingHistory] = useState(null);

  /* Whose shelf the quantities are for — see StockScope. */
  const [stockScope, setStockScope] = useState('here');
  /* Where is this handset — the finder, and the IMEI it was opened with. */
  const [finding, setFinding] = useState(null);
  const load = useCallback(async () => {
    const [invRes, reasonsRes, countsRes] = await Promise.all([
      api.get('/inventory', { params: stockScopeParams(stockScope) }),
      api.get('/inventory/reasons'),
      api.get('/inventory/counts', { params: { status: 'open', ...stockScopeParams(stockScope) } }),
    ]);
    setData(invRes.data);
    setReasons(reasonsRes.data.reasons);
    setOpenCounts(countsRes.data.counts || []);
  }, [stockScope]);

  useEffect(() => {
    load();
  }, [load]);
  useLive(load);

  /* And again, quietly, whenever this screen is looked at afresh — see
     lib/revalidate.js. */
  useRevalidate(load);

  const products = (data?.products || []).filter((p) => {
    const term = search.trim().toLowerCase();
    /* Words in any order — see lib/search.js. */
    const matchesFilter =
      filter === 'all' ||
      (filter === 'low' && p.stock > 0 && p.stock <= p.reorder_point) ||
      (filter === 'out' && p.stock <= 0);
    return matchesFilter && matchesSearch(term, p.name, p.sku, p.supplier);
  });

  /*
   * The figures follow the search.
   *
   * The four cards were the whole shop, always — so typing "charger" narrowed
   * the list to forty rows and left "Retail value $61,000" standing over them,
   * which is the wrong answer to the question that had just been asked. What
   * somebody searching wants is what *these* are worth: how many, and what
   * they cost — the stocktake question, answered for the shelf they are
   * looking at. Nothing typed, nothing filtered, and it is the whole shop as
   * before.
   *
   * A product with no cost is counted in the units and named, rather than
   * quietly valued at nothing — a nought here is not a price, it is a blank.
   */
  const narrowed = search.trim() !== '' || filter !== 'all';
  const shown = products.reduce(
    (acc, p) => {
      const stock = Number(p.stock) || 0;
      acc.units += stock;
      acc.retailValue += stock * (Number(p.price) || 0);
      acc.costValue += stock * (Number(p.cost) || 0);
      if (stock > 0 && !(Number(p.cost) > 0) && !p.is_service) acc.uncosted += 1;
      if (stock <= 0) acc.outOfStock += 1;
      else if (stock <= p.reorder_point) acc.lowStock += 1;
      return acc;
    },
    { units: 0, retailValue: 0, costValue: 0, outOfStock: 0, lowStock: 0, uncosted: 0 },
  );
  const round2 = (n) => Math.round(n * 100) / 100;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Inventory"
        subtitle="Stock levels, adjustments and movement history"
        actions={
          <Button variant="secondary" size="sm" onClick={() => navigate('/admin/stock-counts')} data-go-stock-count>
            <ClipboardCheck size={14} /> Stock count
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {!data ? (
          <Skeleton className="h-64" />
        ) : (
          <>
            {openCounts.length > 0 && (
              <div
                className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200"
                data-open-count-banner
              >
                <p>
                  <span className="font-medium">{openCounts[0].reference}</span>
                  {openCounts[0].name ? ` · ${openCounts[0].name}` : ''} is being counted
                  {openCounts[0].products ? ` — ${openCounts[0].counted} of ${openCounts[0].products} done` : ''}
                  {openCounts.length > 1 ? `, and ${openCounts.length - 1} more` : ''}. Stock set here is
                  corrected straight away; the count is applied as a whole when it is finished.
                </p>
                <Button size="sm" variant="secondary" onClick={() => navigate(`/admin/stock-counts/${openCounts[0].id}`)}>
                  Continue counting
                </Button>
              </div>
            )}
            <div className="mb-4 grid grid-cols-2 gap-4 sm:grid-cols-4" data-inventory-totals={narrowed ? 'matching' : 'all'}>
              <Card className="px-4 py-3.5">
                <p className="text-xs text-slate-500">{narrowed ? 'Matching' : 'SKUs tracked'}</p>
                <p className="mt-1 text-2xl font-semibold text-slate-900">{products.length}</p>
                {narrowed && (
                  <p className="mt-0.5 truncate text-xs text-slate-400">
                    of {data.totals.skuCount}
                    {search.trim() ? ` · “${search.trim()}”` : ''}
                    {filter !== 'all' ? ` · ${filter === 'low' ? 'low' : 'out of stock'}` : ''}
                  </p>
                )}
              </Card>
              <Card className="px-4 py-3.5">
                <p className="text-xs text-slate-500">Units on hand</p>
                <p className="mt-1 text-2xl font-semibold text-slate-900">{shown.units.toLocaleString()}</p>
              </Card>
              <Card className="px-4 py-3.5">
                {/*
                  * Cost leads when a search is on. Somebody who has typed
                  * "batteries" is asking what is tied up on that shelf, and that
                  * is money spent, not money hoped for.
                  */}
                <p className="text-xs text-slate-500">{narrowed ? 'Worth at cost' : 'Retail value'}</p>
                <p className="mt-1 text-2xl font-semibold text-slate-900" data-inventory-cost={round2(shown.costValue)}>
                  {money(narrowed ? round2(shown.costValue) : round2(shown.retailValue))}
                </p>
                <p className="mt-0.5 text-xs text-slate-400">
                  {narrowed
                    ? `${money(round2(shown.retailValue))} at the shelf price`
                    : `${money(round2(shown.costValue))} at cost`}
                  {shown.uncosted > 0 && (
                    <span className="block text-amber-700">
                      {shown.uncosted} with no cost recorded, so this is short
                    </span>
                  )}
                </p>
              </Card>
              <Card className="px-4 py-3.5">
                <p className="text-xs text-slate-500">Needs attention</p>
                <p className="mt-1 text-2xl font-semibold text-slate-900">
                  {shown.lowStock + shown.outOfStock}
                </p>
                <p className="mt-0.5 text-xs text-slate-400">
                  {shown.outOfStock} out · {shown.lowStock} low
                </p>
              </Card>
            </div>

            <Card>
              <div className="flex items-center gap-3 border-b border-slate-100 px-5 py-3">
                <div className="relative flex-1">
                  <Search
                    size={16}
                    className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400"
                  />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search by name, SKU or supplier…"
                    className="h-9 w-full rounded-lg bg-slate-100 pr-3 pl-9 text-sm ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none"
                  />
                </div>
                <div className="flex max-w-full overflow-x-auto rounded-lg bg-slate-100 p-0.5 text-sm font-medium">
                  {[
                    { key: 'all', label: 'All' },
                    { key: 'low', label: 'Low' },
                    { key: 'out', label: 'Out' },
                  ].map((f) => (
                    <button
                      key={f.key}
                      onClick={() => setFilter(f.key)}
                      className={cx(
                        'rounded-md px-3 py-1 transition',
                        filter === f.key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500',
                      )}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <StockScope value={stockScope} onChange={setStockScope} className="h-9" />
                {looksLikeImei(search) && (
                  <Button variant="secondary" size="sm" onClick={() => setFinding(search.trim())} data-find-handset-chip>
                    <Smartphone size={14} /> Look up this IMEI
                  </Button>
                )}
              </div>
              <HandsetFinder open={finding !== null} initialImei={finding || ''} onClose={() => setFinding(null)} />

              {products.length === 0 ? (
                <EmptyState icon={Search} title="No products match" description="Try a different search or filter." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                      <tr>
                        <th className="px-5 py-2.5 font-medium">Product</th>
                        <th className="px-3 py-2.5 font-medium">Supplier</th>
                        <th className="px-3 py-2.5 text-right font-medium">Reorder at</th>
                        <th className="px-3 py-2.5 text-right font-medium">Value</th>
                        <th className="px-3 py-2.5 font-medium">Status</th>
                        <th className="px-5 py-2.5 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-rule">
                      {products.map((p) => (
                        <tr key={p.id} className="hover:bg-slate-50/60">
                          <td className="px-5 py-2.5">
                            <div className="flex items-center gap-3">
                              <ProductThumb product={p} size="sm" />
                              <div className="min-w-0">
                                <p className="truncate font-medium text-slate-800">{p.name}</p>
                                <p className="text-xs text-slate-400">
                                  {p.sku}
                                  {/* This screen counts the shelf you are standing
                                      at. Saying where the rest of it is turns an
                                      alarming zero into a transfer request. */}
                                  {p.warehouse_stock > 0 && (
                                    <span className="text-slate-500">
                                      {' · '}
                                      {p.warehouse_stock} in the warehouse
                                    </span>
                                  )}
                                  {p.total_stock - p.stock - (p.warehouse_stock || 0) > 0 && (
                                    <span className="text-slate-400">
                                      {' · '}
                                      {p.total_stock - p.stock - (p.warehouse_stock || 0)} at other branches
                                    </span>
                                  )}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-slate-500">{p.supplier || '—'}</td>
                          <td className="tnum px-3 py-2.5 text-right text-slate-500">{p.reorder_point}</td>
                          <td className="tnum px-3 py-2.5 text-right text-slate-700">
                            {money(p.stock * p.price)}
                          </td>
                          <td className="px-3 py-2.5">
                            <StockBadge
                              stock={p.stock}
                              reorderPoint={p.reorder_point}
                              byBranch={p.stock_by_branch}
                              warehouse={p.warehouse_stock}
                            />
                          </td>
                          <td className="px-5 py-2.5">
                            <div className="flex justify-end gap-1">
                              <Button size="sm" variant="secondary" onClick={() => setAdjusting(p)}>
                                <SlidersHorizontal size={13} /> Adjust
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setViewingHistory(p)}
                                aria-label={`History for ${p.name}`}
                              >
                                <History size={14} />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        )}
      </div>

      {adjusting && (
        <AdjustModal
          product={adjusting}
          reasons={reasons}
          /* The picker on another branch means that branch's shelf is the one
             being corrected; "here" and "all" both mean the one the app is at. */
          branchId={stockScope !== 'here' && stockScope !== 'all' ? Number(stockScope) : null}
          onClose={() => setAdjusting(null)}
          onSaved={() => {
            setAdjusting(null);
            load();
          }}
        />
      )}
      {viewingHistory && <HistoryModal product={viewingHistory} onClose={() => setViewingHistory(null)} />}
    </div>
  );
}
