import { useCallback, useEffect, useState } from 'react';
import { BadgePercent, ChevronDown, ChevronRight, Printer } from 'lucide-react';
import api from '../../api';
import { useLive } from '../../lib/live';
import { when } from '../../lib/when';
import { useHistoryFilter } from '../../lib/history';
import { useBranch } from '../../context/BranchContext';
import PageHeader from '../../components/PageHeader';
import HistoryFilter from '../../components/HistoryFilter';
import { Button, Card, EmptyState, Skeleton, cx, money } from '../../components/ui';

/**
 * What each salesperson is owed on what they sold.
 *
 * One row a person for the period, and the sales behind the figure a click
 * away — an incentive is argued over line by line, and the argument is
 * settled by showing the line. The rate on each sale is the one that stood
 * the day it was rung up; the one beside the name is today's.
 */
export default function Incentives() {
  const { branch, viewingAll } = useBranch();
  const history = useHistoryFilter('month');
  const { from, to } = history.range;
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(() => new Set());

  const load = useCallback(async () => {
    try {
      const res = await api.get('/employees/incentives/report', {
        params: { from: from || undefined, to: to || undefined },
      });
      setReport(res.data);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'Could not load the incentives');
    }
  }, [from, to]);

  useEffect(() => {
    load();
  }, [load, branch?.id, viewingAll]);
  useLive(load);

  const people = (report?.people || []).filter((p) => history.matches(p.name));
  const totals = people.reduce(
    (acc, p) => ({ sales: acc.sales + p.sales, net: acc.net + p.net, due: acc.due + p.due }),
    { sales: 0, net: 0, due: 0 },
  );
  const toggle = (id) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /* Today's rate beside the name; for somebody no longer on one, the rates their sales carried. */
  const rateOf = (p) => {
    if (p.current_rate != null) return `${p.current_rate}%`;
    const rates = [...new Set(p.lines.map((l) => l.rate))];
    return rates.length ? rates.map((r) => `${r}%`).join(', ') : '—';
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Incentives"
        subtitle="What each salesperson is owed on what they sold — before tax, after returns"
        actions={
          <Button variant="secondary" onClick={() => window.print()}>
            <Printer size={16} /> Print
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <HistoryFilter filter={history} label="Find a salesperson" placeholder="Name…" />

        {error && <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {report && people.length > 0 && (
          <div className="mb-4 grid grid-cols-3 gap-3">
            {[
              ['Sales', String(totals.sales)],
              ['Net sales', money(totals.net)],
              ['Owed in incentives', money(totals.due)],
            ].map(([label, value]) => (
              <Card key={label} className="px-4 py-3">
                <p className="text-xs text-slate-500">{label}</p>
                <p className="tnum mt-0.5 text-lg font-semibold text-slate-900" data-incentive-total={label}>
                  {value}
                </p>
              </Card>
            ))}
          </div>
        )}

        <Card className="overflow-hidden">
          {!report ? (
            <div className="space-y-2 p-5">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-10" />
              ))}
            </div>
          ) : people.length === 0 ? (
            <EmptyState
              icon={BadgePercent}
              title={report.people.length === 0 ? 'Nobody is on an incentive yet' : 'Nobody by that name'}
              description={
                report.people.length === 0
                  ? 'Give a salesperson a percentage under Employees, and the register starts asking who sold it.'
                  : 'Clear the search above.'
              }
            />
          ) : (
            <table className="w-full text-sm">
              <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-2.5 font-medium">Salesperson</th>
                  <th className="px-3 py-2.5 text-right font-medium">Sales</th>
                  <th className="px-3 py-2.5 text-right font-medium">Net sales</th>
                  <th className="px-3 py-2.5 text-right font-medium">Rate</th>
                  <th className="px-5 py-2.5 text-right font-medium">Owed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {people.map((p) => {
                  const shown = open.has(p.employee_id);
                  return [
                    <tr
                      key={p.employee_id}
                      onClick={() => p.lines.length > 0 && toggle(p.employee_id)}
                      className={cx(p.lines.length > 0 && 'cursor-pointer hover:bg-slate-50')}
                      data-incentive-row={p.name}
                    >
                      <td className="px-5 py-2.5 font-medium text-slate-800">
                        <span className="flex items-center gap-1.5">
                          {p.lines.length > 0 ? (
                            shown ? (
                              <ChevronDown size={14} className="text-slate-400" />
                            ) : (
                              <ChevronRight size={14} className="text-slate-400" />
                            )
                          ) : (
                            <span className="w-3.5" />
                          )}
                          {p.name}
                          {!p.active && <span className="text-xs font-normal text-slate-400">· left</span>}
                        </span>
                      </td>
                      <td className="tnum px-3 py-2.5 text-right text-slate-600">{p.sales}</td>
                      <td className="tnum px-3 py-2.5 text-right text-slate-700">{money(p.net)}</td>
                      <td className="tnum px-3 py-2.5 text-right text-slate-500">{rateOf(p)}</td>
                      <td className="tnum px-5 py-2.5 text-right font-semibold text-slate-900">{money(p.due)}</td>
                    </tr>,
                    shown && (
                      <tr key={`${p.employee_id}-lines`} className="bg-slate-50/60">
                        <td colSpan={5} className="px-5 py-2">
                          <table className="w-full text-xs">
                            <tbody>
                              {p.lines.map((l) => (
                                <tr key={l.order_id}>
                                  <td className="py-1 text-slate-500">{when(l.at)}</td>
                                  <td className="py-1 font-medium text-slate-700">{l.order_number}</td>
                                  <td className="py-1 text-slate-500">{l.branch_name || ''}</td>
                                  <td className="tnum py-1 text-right text-slate-600">
                                    {money(l.net)}
                                    {l.net !== l.total && (
                                      <span className="text-slate-400"> of {money(l.total)}</span>
                                    )}
                                  </td>
                                  <td className="tnum py-1 text-right text-slate-500">{l.rate}%</td>
                                  <td className="tnum py-1 text-right font-medium text-slate-800">
                                    {money(l.due)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    ),
                  ];
                })}
              </tbody>
              {people.length > 1 && (
                <tfoot className="border-t border-slate-200 text-sm">
                  <tr>
                    <td className="px-5 py-2.5 font-semibold text-slate-800">Everybody</td>
                    <td className="tnum px-3 py-2.5 text-right text-slate-600">{totals.sales}</td>
                    <td className="tnum px-3 py-2.5 text-right text-slate-700">{money(totals.net)}</td>
                    <td />
                    <td className="tnum px-5 py-2.5 text-right font-semibold text-slate-900">
                      {money(totals.due)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          )}
        </Card>
        <p className="mt-3 text-xs text-slate-400">
          Figures are before tax and after anything returned; a refunded sale earns nothing. Each sale
          carries the rate that stood the day it was made, so changing somebody’s rate today does not
          rewrite last month.
        </p>
      </div>
    </div>
  );
}
