import { useEffect, useState } from 'react';
import { ArrowLeftRight, ChevronDown, ChevronRight, FileClock } from 'lucide-react';
import api from '../../api';
import { useBranch } from '../../context/BranchContext';
import { useConfirm } from '../../components/ConfirmProvider';
import { when } from '../../lib/when';
import { Badge, Button, Card, Select, cx, useToast } from '../../components/ui';

/**
 * The files that set stock, one row each, at the branch the person is standing
 * at. The question it answers is the one the owner asks with a count sheet in
 * hand — "which files did I import at Ashrafieh, and what did each one do to
 * the shelf?" — and until now the only way to answer was product by product.
 *
 * The owner looking at the whole company sees every branch's files, each
 * named. A file sets the shelf of wherever its importer was standing, so a
 * file that shows up under the wrong branch is a file that was imported there.
 */
export default function PastImports() {
  const { branch, branchId, viewingAll, branches } = useBranch();
  const [runs, setRuns] = useState(null);
  const [open, setOpen] = useState(null);
  const [detail, setDetail] = useState({});

  useEffect(() => {
    let live = true;
    setRuns(null);
    setOpen(null);
    api
      .get('/imports/history')
      .then((res) => live && setRuns(res.data.runs))
      .catch(() => live && setRuns([]));
    return () => {
      live = false;
    };
  }, [branchId, viewingAll]);

  async function load(id) {
    try {
      const res = await api.get(`/imports/history/${id}`);
      setDetail((d) => ({ ...d, [id]: res.data.run }));
    } catch {
      setDetail((d) => ({ ...d, [id]: { lines: [] } }));
    }
  }

  async function toggle(id) {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (!detail[id]) await load(id);
  }

  const where = viewingAll ? 'every branch' : branch?.name || 'this branch';

  return (
    <Card className="mt-6 p-6" data-past-imports>
      <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
        <FileClock size={18} className="text-slate-400" /> Past imports
      </h2>
      <p className="mt-1 text-sm text-slate-500">
        Every file that set stock at {where}, newest first. A file sets the shelf of the branch you were standing
        at when you imported it; switch branch above to see another shop’s. A file of phones books handsets in
        rather than setting a figure, so it is not listed here — each handset carries its own arrival.
      </p>

      {runs === null ? (
        <p className="mt-4 text-sm text-slate-400">Loading…</p>
      ) : runs.length === 0 ? (
        <p className="mt-4 text-sm text-slate-500">No file has set stock at {where} yet.</p>
      ) : (
        <ul className="mt-4 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {runs.map((run) => {
            const lines = detail[run.id]?.lines;
            return (
              <li key={run.id} data-import-run>
                <button
                  type="button"
                  onClick={() => toggle(run.id)}
                  aria-expanded={open === run.id}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-slate-50"
                >
                  {open === run.id ? (
                    <ChevronDown size={16} className="shrink-0 text-slate-400" />
                  ) : (
                    <ChevronRight size={16} className="shrink-0 text-slate-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm text-slate-900">
                      <span className="font-medium">{when(run.at)}</span>
                      {viewingAll && run.branch_name && <Badge>{run.branch_name}</Badge>}
                      <span className="text-slate-500">{run.user_name || 'somebody no longer here'}</span>
                    </div>
                    <div className="tnum mt-0.5 text-xs text-slate-500">
                      {run.products} product{run.products === 1 ? '' : 's'}
                      {run.created > 0 && ` · ${run.created} new`}
                      {run.added > 0 && ` · +${run.added} onto the shelf`}
                      {run.removed > 0 && ` · −${run.removed} off the shelf`}
                      {run.zeroed > 0 && ` · ${run.zeroed} set to zero`}
                    </div>
                  </div>
                </button>

                {open === run.id &&
                  (!lines ? (
                    <p className="px-4 pb-3 text-xs text-slate-400">Loading…</p>
                  ) : (
                    <>
                      <table className="w-full text-sm">
                        <tbody>
                          {lines.map((l) => (
                            <tr key={l.id} className="border-t border-slate-100">
                              <td className="py-2 pl-11 pr-3">
                                <span className={cx(l.gone && 'text-slate-400 line-through')}>
                                  {l.name || 'Product since deleted'}
                                </span>
                                {l.sku && <span className="ml-2 font-mono text-xs text-slate-400">{l.sku}</span>}
                              </td>
                              <td className="px-3 py-2 text-xs text-slate-500">{l.kind === 'opening' ? 'New product' : 'Set'}</td>
                              <td
                                className={cx(
                                  'tnum px-3 py-2 text-right font-medium',
                                  l.delta > 0 ? 'text-emerald-700' : l.delta < 0 ? 'text-red-600' : 'text-slate-500',
                                )}
                              >
                                {l.delta > 0 ? '+' : ''}
                                {l.delta}
                              </td>
                              <td className="tnum py-2 pl-3 pr-4 text-right text-slate-500">→ {l.resulting_stock}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <CameFrom
                        run={detail[run.id]}
                        branches={branches}
                        onDone={async () => {
                          await load(run.id);
                        }}
                      />
                    </>
                  ))}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/**
 * "The goods in this file came from that shop."
 *
 * An import sets a shelf without taking from anywhere, so a file imported at
 * Ashrafieh for goods carried over from Main leaves Main's record too high by
 * exactly what the file put down. This takes it off Main — what the file
 * added, no more than Main's record holds, and nothing from a shelf counted
 * at Main since, because a count already includes what had left.
 */
function CameFrom({ run, branches, onDone }) {
  const toast = useToast();
  const confirm = useConfirm();
  const others = (branches || []).filter((b) => b.id !== run.branch_id && b.active !== 0);
  const [asking, setAsking] = useState(false);
  const [from, setFrom] = useState(() => String(others.find((b) => b.is_main)?.id ?? others[0]?.id ?? ''));
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!asking || !from) return;
    let live = true;
    setPlan(null);
    setError('');
    api
      .get(`/imports/history/${run.id}/from/${from}`)
      .then((res) => live && setPlan(res.data))
      .catch((err) => live && setError(err.response?.data?.error || 'Could not work it out'));
    return () => {
      live = false;
    };
  }, [asking, from, run.id]);

  if (run.moved) {
    return (
      <p className="flex items-center gap-2 border-t border-slate-100 px-4 py-3 text-xs text-slate-600" data-came-from-done>
        <Badge tone="good" icon={ArrowLeftRight}>
          Came from {run.moved.branch_name || 'another shop'}
        </Badge>
        {run.moved.units} taken off its record on {when(run.moved.at)}
        {run.moved.lines < run.lines.length && ` · ${run.lines.length - run.moved.lines} left as they were`}
      </p>
    );
  }

  if (!others.length) return null;

  if (!asking) {
    return (
      <div className="border-t border-slate-100 px-4 py-3">
        <Button variant="secondary" size="sm" onClick={() => setAsking(true)} data-came-from>
          <ArrowLeftRight size={14} /> The goods came from another shop…
        </Button>
      </div>
    );
  }

  async function apply() {
    if (!plan) return;
    const ok = await confirm({
      title: `Take ${plan.units} off ${plan.from.name}?`,
      body:
        `${plan.units} across ${plan.moving} ${plan.moving === 1 ? 'product comes' : 'products come'} off ${plan.from.name}’s record, ` +
        `as goods carried to ${plan.run.branch_name || 'the other shop'} for the file imported there on ${when(plan.run.at)}. ` +
        `${plan.run.branch_name || 'That shop'}’s shelf does not change — the file already put them there.` +
        (plan.skipped ? ` ${plan.skipped} line${plan.skipped === 1 ? ' is' : 's are'} left alone, for the reasons shown.` : ''),
      confirmLabel: 'Take them off',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api.post(`/imports/history/${run.id}/from/${from}`);
      toast(`${res.data.units} taken off ${plan.from.name}`);
      setAsking(false);
      await onDone();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not take them off', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-t border-slate-100 bg-slate-50/60 px-4 py-3" data-came-from-plan>
      <div className="flex flex-wrap items-end gap-3">
        <Select label="They came from" value={from} onChange={(e) => setFrom(e.target.value)} className="max-w-xs">
          {others.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <p className="max-w-md pb-2 text-xs text-slate-500">
          That shop’s record goes down by what this file put on the shelf. Nothing is taken from a shelf counted there
          since, and never more than its record holds.
        </p>
      </div>

      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}
      {!plan && !error && <p className="mt-3 text-xs text-slate-400">Working it out…</p>}
      {plan && (
        <>
          <table className="mt-3 w-full text-sm">
            <tbody>
              {plan.lines.map((l) => (
                <tr key={l.id} className="border-t border-slate-200/70">
                  <td className="py-1.5 pr-3">
                    <span className={cx(l.skip && 'text-slate-400')}>{l.name || 'Product since deleted'}</span>
                    {l.skip && <span className="ml-2 text-xs text-slate-400">{l.skip}</span>}
                    {!l.skip && l.short && (
                      <span className="ml-2 text-xs text-amber-700">
                        the file put {l.quantity}; {plan.from.name} has {l.source_stock} on record
                      </span>
                    )}
                  </td>
                  <td className="tnum py-1.5 pl-3 text-right">
                    {l.skip ? (
                      <span className="text-slate-400">—</span>
                    ) : (
                      <span className="font-medium text-red-600">−{l.take}</span>
                    )}
                  </td>
                  <td className="tnum py-1.5 pl-3 text-right text-slate-500">
                    {l.skip ? '' : `${l.source_stock} → ${l.source_stock - l.take}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => setAsking(false)}>
              Leave it
            </Button>
            <Button size="sm" loading={busy} disabled={!plan.moving} onClick={apply} data-came-from-apply>
              Take {plan.units} off {plan.from.name}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
