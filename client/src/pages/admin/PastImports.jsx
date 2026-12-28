import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, FileClock } from 'lucide-react';
import api from '../../api';
import { useBranch } from '../../context/BranchContext';
import { when } from '../../lib/when';
import { Badge, Card, cx } from '../../components/ui';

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
  const { branch, branchId, viewingAll } = useBranch();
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

  async function toggle(id) {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (!detail[id]) {
      try {
        const res = await api.get(`/imports/history/${id}`);
        setDetail((d) => ({ ...d, [id]: res.data.run }));
      } catch {
        setDetail((d) => ({ ...d, [id]: { lines: [] } }));
      }
    }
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
                  ))}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
