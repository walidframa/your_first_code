import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { ClipboardCheck, Plus } from 'lucide-react';
import api from '../../api';
import PageHeader from '../../components/PageHeader';
import StockScope, { stockScopeParams } from '../../components/StockScope';
import { useBranch } from '../../context/BranchContext';
import { useLive } from '../../lib/live';
import { useRevalidate } from '../../lib/revalidate';
import { when } from '../../lib/when';
import { STATUS_LABELS, STATUS_TONES, scopeOf } from '../../lib/stockCounts';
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


/**
 * Starting a count.
 *
 * The scope is chosen here and sized before anything is created: "Chargers ·
 * 14 products" tells the person whether that is the shelf they meant, and an
 * empty scope is refused before it becomes a blank screen.
 */
function StartDialog({ onClose, onStarted }) {
  const toast = useToast();
  const { branch, branches } = useBranch();
  const [categories, setCategories] = useState([]);
  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [query, setQuery] = useState('');
  const [size, setSize] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/products/categories').then((res) => setCategories(res.data.categories || []));
  }, []);

  useEffect(() => {
    let stale = false;
    const t = setTimeout(() => {
      api
        .get('/inventory/counts/scope', { params: { categoryId: categoryId || undefined, query: query.trim() || undefined } })
        .then((res) => {
          if (!stale) setSize(res.data.products);
        })
        .catch(() => {
          if (!stale) setSize(null);
        });
    }, 200);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [categoryId, query]);

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const res = await api.post('/inventory/counts', {
        name: name.trim() || null,
        categoryId: categoryId || null,
        query: query.trim() || null,
      });
      toast(`${res.data.count.reference} started`);
      onStarted(res.data.count);
    } catch (err) {
      setError(err.response?.data?.error || 'The count could not be started');
    } finally {
      setSaving(false);
    }
  }

  const where = branches?.length > 1 && branch?.name ? ` at ${branch.name}` : '';

  return (
    <Modal open onClose={onClose} title="Start a count" subtitle={`What is actually on the shelf${where}`}>
      <form onSubmit={submit} className="space-y-4">
        <Input
          label="Name (optional)"
          placeholder="e.g. Charger wall, Monthly count"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
        />
        <Select label="Category" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
          <option value="">Every category</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <Input
          label="Narrow it further (optional)"
          hint="Words matched against the name, SKU, supplier and category — “samsung”, “anker cable”."
          placeholder="Leave empty for the whole category"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <p
          className={cx('text-sm', size === 0 ? 'text-red-600' : 'text-slate-600')}
          data-count-scope-size={size ?? ''}
        >
          {size === null
            ? 'Working out how many products that is…'
            : size === 0
              ? 'No product matches that — nothing to count.'
              : `${size} product${size === 1 ? '' : 's'} to count.`}
        </p>
        <p className="text-xs text-slate-500">
          Nothing changes until the count is applied. Sales carry on as normal while you count.
        </p>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <ModalActions>
          <Button type="button" variant="secondary" onClick={onClose} className="flex-1">
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={!size} loading={saving}>
            Start counting
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function Progress({ counted, products }) {
  const pct = products ? Math.round((counted / products) * 100) : 0;
  return (
    <div className="flex items-center gap-3">
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
        <div className="h-full rounded-full bg-brand-600 transition-[width]" style={{ width: `${pct}%` }} />
      </div>
      <span className="tnum shrink-0 text-xs text-slate-500">
        {counted} of {products}
      </span>
    </div>
  );
}

/**
 * Every count: the ones under way, to pick up where they were left, and the
 * finished ones, as the record of what each found.
 */
export default function StockCounts() {
  const navigate = useNavigate();
  const [counts, setCounts] = useState(null);
  const [starting, setStarting] = useState(false);
  const [stockScope, setStockScope] = useState('here');

  const load = useCallback(async () => {
    const res = await api.get('/inventory/counts', { params: stockScopeParams(stockScope) });
    setCounts(res.data.counts);
  }, [stockScope]);

  useEffect(() => {
    load();
  }, [load]);
  useLive(load);
  useRevalidate(load);

  const open = (counts || []).filter((c) => c.status === 'open');
  const past = (counts || []).filter((c) => c.status !== 'open');
  const openOne = (c) => navigate(`/admin/stock-counts/${c.id}`);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Stock count"
        subtitle="Walk the shelf, write down what is there, and put the records right in one go"
        actions={
          <>
            <StockScope value={stockScope} onChange={setStockScope} className="h-9" />
            <Button onClick={() => setStarting(true)} data-start-count>
              <Plus size={16} /> Start a count
            </Button>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {!counts ? (
          <Skeleton className="h-64" />
        ) : counts.length === 0 ? (
          <EmptyState
            icon={ClipboardCheck}
            title="No count yet"
            description="Start one for a shelf, a category or the whole shop. Each product you count is written down with who counted it; applying the count corrects the stock and logs every change."
            action={
              <Button onClick={() => setStarting(true)}>
                <Plus size={16} /> Start a count
              </Button>
            }
          />
        ) : (
          <div className="space-y-6">
            {open.length > 0 && (
              <section>
                <h2 className="mb-3 text-sm font-semibold text-slate-700">Being counted</h2>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                  {open.map((c) => (
                    <Card
                      key={c.id}
                      className="cursor-pointer px-5 py-4 transition hover:ring-brand-600/40"
                      onClick={() => openOne(c)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && openOne(c)}
                      data-open-count={c.reference}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="truncate font-medium text-slate-900">
                            {c.reference}
                            {c.name ? ` · ${c.name}` : ''}
                          </p>
                          <p className="mt-0.5 truncate text-xs text-slate-500">{scopeOf(c)}</p>
                        </div>
                        <Badge tone="warning">{STATUS_LABELS.open}</Badge>
                      </div>
                      <div className="mt-4">
                        <Progress counted={c.counted} products={c.products ?? 0} />
                      </div>
                      <p className="mt-3 text-xs text-slate-400">
                        {c.variances > 0 ? `${c.variances} variance${c.variances === 1 ? '' : 's'} so far · ` : ''}
                        Started {when(c.started_at)}
                        {c.started_by_name ? ` by ${c.started_by_name}` : ''}
                        {c.branch_name ? ` · ${c.branch_name}` : ''}
                      </p>
                    </Card>
                  ))}
                </div>
              </section>
            )}

            {past.length > 0 && (
              <section>
                <h2 className="mb-3 text-sm font-semibold text-slate-700">Past counts</h2>
                <Card>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                        <tr>
                          <th className="px-5 py-2.5 font-medium">Count</th>
                          <th className="px-3 py-2.5 font-medium">Scope</th>
                          <th className="px-3 py-2.5 font-medium">Branch</th>
                          <th className="px-3 py-2.5 text-right font-medium">Counted</th>
                          <th className="px-3 py-2.5 text-right font-medium">Variances</th>
                          <th className="px-3 py-2.5 text-right font-medium">Over / short</th>
                          <th className="px-3 py-2.5 font-medium">Finished</th>
                          <th className="px-5 py-2.5 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-rule">
                        {past.map((c) => (
                          <tr key={c.id} className="cursor-pointer hover:bg-slate-50/60" onClick={() => openOne(c)}>
                            <td className="px-5 py-2.5">
                              <p className="font-medium text-slate-800">{c.reference}</p>
                              {c.name && <p className="text-xs text-slate-400">{c.name}</p>}
                            </td>
                            <td className="px-3 py-2.5 text-slate-600">{scopeOf(c)}</td>
                            <td className="px-3 py-2.5 text-slate-600">{c.branch_name || '—'}</td>
                            <td className="tnum px-3 py-2.5 text-right text-slate-700">{c.counted}</td>
                            <td className="tnum px-3 py-2.5 text-right text-slate-700">{c.variances}</td>
                            <td className="tnum px-3 py-2.5 text-right text-slate-700">
                              {c.over_units > 0 && <span className="text-emerald-700">+{c.over_units}</span>}
                              {c.over_units > 0 && c.short_units > 0 && ' / '}
                              {c.short_units > 0 && <span className="text-red-600">−{c.short_units}</span>}
                              {!c.over_units && !c.short_units && '—'}
                            </td>
                            <td className="px-3 py-2.5 text-xs text-slate-500">
                              {c.finished_at ? when(c.finished_at) : '—'}
                              {c.finished_by_name ? ` · ${c.finished_by_name}` : ''}
                            </td>
                            <td className="px-5 py-2.5">
                              <Badge tone={STATUS_TONES[c.status]}>{STATUS_LABELS[c.status] || c.status}</Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </section>
            )}
          </div>
        )}
      </div>

      {starting && (
        <StartDialog
          onClose={() => setStarting(false)}
          onStarted={(c) => {
            setStarting(false);
            navigate(`/admin/stock-counts/${c.id}`);
          }}
        />
      )}
    </div>
  );
}
