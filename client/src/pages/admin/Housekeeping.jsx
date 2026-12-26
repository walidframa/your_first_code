import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, CircleCheck, Hash, Lock, PackageSearch, RotateCcw, Wrench } from 'lucide-react';
import api from '../../api';
import PageHeader from '../../components/PageHeader';
import { useConfirm } from '../../components/ConfirmProvider';
import { when } from '../../lib/when';
import { Badge, Button, Card, Input, Select, cx, money, useToast } from '../../components/ui';

/**
 * Two things a bookkeeper does to books that are already written.
 *
 * Everywhere else this app refuses to touch a posted entry — a mistake is
 * undone by its opposite. These two earn the exception because neither changes
 * a figure: one changes what a voucher is *called*, the other changes which
 * shelf a posting is filed on. The debits, the credits, the dates and the
 * totals come out identical.
 *
 * Both are shown before they are done. A shop should read what will happen, in
 * its own numbers, and then decide — which is also the only honest way to
 * offer an operation that rewrites part of a ledger.
 */
export default function Housekeeping() {
  const toast = useToast();
  const [accounts, setAccounts] = useState([]);

  useEffect(() => {
    api.get('/ledger/accounts').then((res) => setAccounts(res.data.accounts));
  }, []);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Housekeeping"
        subtitle="Tidying the books without changing what they say"
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto max-w-4xl space-y-5">
          <StockCheck toast={toast} />
          <Renumber toast={toast} />
          <MoveAccount accounts={accounts} toast={toast} />
        </div>
      </div>
    </div>
  );
}

/** A red line that is a refusal, not a warning. */
function Refusal({ children }) {
  if (!children) return null;
  return (
    <p className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm text-red-800">
      <AlertTriangle size={15} className="mt-0.5 shrink-0" /> {children}
    </p>
  );
}

/** One finding of the stock check: a heading with a count, and the rows under it. */
function Finding({ title, rows, render, note = null }) {
  if (!rows?.length) return null;
  const shown = rows.slice(0, 25);
  return (
    <div className="mt-4">
      <p className="text-xs font-semibold tracking-wide text-slate-400 uppercase">
        {title} · {rows.length}
      </p>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
      <ul className="mt-1 max-h-56 divide-y divide-slate-100 overflow-y-auto">
        {shown.map((r, i) => (
          <li key={r.id ?? `${r.product_id}-${r.branch_id ?? i}`} className="py-1 text-sm">
            {render(r)}
          </li>
        ))}
        {rows.length > shown.length && (
          <li className="py-1 text-xs text-slate-400">and {rows.length - shown.length} more</li>
        )}
      </ul>
    </div>
  );
}

/**
 * Does the shelf add up?
 *
 * See lib/stockAudit.js on the server. What the records can put right by
 * themselves — a handset count that disagrees with its shelf, a company total
 * that is not the sum of its branches, a count on something with no shelf —
 * one button fixes. An import that set everything it named to zero is listed
 * with what it removed, and put back one import at a time, because somebody
 * has to look at the date and say that was the price list. Shelves below zero
 * are named and left: a count nobody has is not a number to round up.
 */
function StockCheck({ toast }) {
  const confirm = useConfirm();
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(null);
  const [accepting, setAccepting] = useState(null);

  const look = useCallback(async () => {
    setError('');
    try {
      const res = await api.get('/inventory/check');
      setReport(res.data);
    } catch (err) {
      setReport(null);
      setError(err.response?.data?.error || 'Could not read the shelves');
    }
  }, []);

  useEffect(() => {
    look();
  }, [look]);

  async function repair() {
    setBusy(true);
    setError('');
    try {
      const { units, noShelf, mirror } = (await api.post('/inventory/check/repair')).data;
      toast(
        [
          units && `${units} ${units === 1 ? 'shelf' : 'shelves'} recounted from handsets`,
          noShelf && `${noShelf} cleared`,
          mirror && `${mirror} ${mirror === 1 ? 'total' : 'totals'} refreshed`,
        ]
          .filter(Boolean)
          .join(' · ') || 'Nothing needed fixing',
      );
      look();
    } catch (err) {
      setError(err.response?.data?.error || 'That did not work');
    } finally {
      setBusy(false);
    }
  }

  async function restore(run) {
    const ok = await confirm({
      title: `Put back what the import of ${when(run.at)} removed?`,
      body:
        `${run.restorableUnits} across ${run.restorable} ${run.restorable === 1 ? 'product goes' : 'products go'} back onto the shelf` +
        `${run.branch_name ? ` at ${run.branch_name}` : ''}, as they were before the file set them to zero.` +
        (run.skipped ? ` ${run.skipped} counted since ${run.skipped === 1 ? 'is' : 'are'} left as counted.` : ''),
      confirmLabel: 'Put it back',
      cancelLabel: 'Leave it',
      tone: 'primary',
    });
    if (!ok) return;
    setRestoring(run.id);
    setError('');
    try {
      const res = (await api.post('/inventory/check/restore-import', { runId: run.id })).data;
      toast(
        `${res.units} back on the shelf across ${res.restored} ${res.restored === 1 ? 'product' : 'products'}` +
          (res.skipped.length ? ` · ${res.skipped.length} left alone` : ''),
      );
      look();
    } catch (err) {
      setError(err.response?.data?.error || 'That did not work');
    } finally {
      setRestoring(null);
    }
  }

  /*
   * Somebody has counted the shelf and corrected it; the difference the check
   * found is now a thing that happened, not a thing to keep reporting.
   */
  async function accept(gap) {
    const key = `${gap.product_id}:${gap.branch_id}`;
    setAccepting(key);
    setError('');
    try {
      await api.post('/inventory/check/accept-gap', { productId: gap.product_id, branchId: gap.branch_id });
      toast(`${gap.name}: difference accepted, shelf at ${gap.shelf}`);
      look();
    } catch (err) {
      setError(err.response?.data?.error || 'That did not work');
    } finally {
      setAccepting(null);
    }
  }

  const fixable = report ? report.units.length + report.noShelf.length + report.mirror.length : 0;
  const shelf = (r) => (
    <span className="flex items-baseline gap-2">
      <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
      <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
      {r.branch_name && <span className="shrink-0 text-xs text-slate-500">{r.branch_name}</span>}
      <span className="tnum shrink-0 font-medium text-slate-900">{r.stock}</span>
    </span>
  );

  return (
    <Card className="p-5" data-stock-check>
      <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <PackageSearch size={16} /> Stock check
      </h2>
      <p className="mt-1 text-sm text-slate-500">
        Whether every shelf adds up: the handsets booked in against the count, the branches against the
        company total, every change on a shelf against the line in its history that explains it, and any
        import that set everything it named to zero. What the records can put right by themselves is
        fixed with one press; what they cannot is named.
      </p>

      <Refusal>{error}</Refusal>

      {report?.clean && (
        <p className="mt-4 flex items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
          <CircleCheck size={15} className="shrink-0" /> Everything adds up.
        </p>
      )}

      {report && (
        <>
          <Finding
            title="Handset counts that disagree with the shelf"
            rows={report.units}
            render={(r) => (
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
                <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
                <span className="tnum shrink-0 text-xs text-slate-600">
                  {r.branches
                    .map((b) => `${b.branch_name || 'here'}: shelf ${b.shelf}, handsets ${b.handsets}`)
                    .join(' · ')}
                </span>
              </span>
            )}
          />
          <Finding
            title="Company totals that are not the sum of their branches"
            rows={report.mirror}
            render={(r) => (
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
                <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
                <span className="tnum shrink-0 text-xs text-slate-600">
                  total says {r.mirror}, shelves hold {r.shelves}
                </span>
              </span>
            )}
          />
          <Finding
            title="Counts on things that have no shelf"
            rows={report.noShelf}
            render={(r) => (
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
                <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
                <span className="shrink-0 text-xs text-slate-500">
                  {r.why === 'wallet' ? 'sold from a wallet' : 'a service'}
                </span>
                <span className="tnum shrink-0 font-medium text-slate-900">{r.shelves || r.mirror}</span>
              </span>
            )}
          />

          {fixable > 0 && (
            <Button className="mt-4" loading={busy} onClick={repair}>
              <Wrench size={14} /> Fix these {fixable}
            </Button>
          )}

          <Finding
            title="Shelves below zero"
            rows={report.negative}
            note="A count nobody has. Count the shelf and correct it on the stock screen; nothing here guesses."
            render={shelf}
          />
          <Finding
            title="Stock still counted at a closed branch"
            rows={report.closed}
            note="Send it to the branch that actually holds it, from Transfers."
            render={shelf}
          />
          <Finding
            title="Shelves whose written history does not add up"
            rows={report.history || []}
            note={
              'Adding up every line written for the shelf — deliveries, sales, transfers, counts, corrections — since it ' +
              'was last counted or set gives a different figure from the one on record. Until this update the register ' +
              'wrote no stock lines, so a difference here can be old. Count the shelf: a stock count settles it, whether ' +
              'or not it finds a difference. Or press Accept to take the figure on record as right.'
            }
            render={(r) => (
              <span className="flex items-center gap-2" data-history-gap={`${r.product_id}:${r.branch_id}`}>
                <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
                <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
                {r.branch_name && <span className="shrink-0 text-xs text-slate-500">{r.branch_name}</span>}
                <span className="tnum shrink-0 text-xs text-slate-600">
                  lines say {r.expected}, record says {r.shelf} ({r.difference > 0 ? '+' : ''}
                  {r.difference})
                  {r.windows?.length
                    ? ` — between ${when(r.windows[0].from)} and ${r.windows[0].to ? when(r.windows[0].to) : 'now'}`
                    : r.since
                      ? ` since ${when(r.since)}`
                      : ''}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={accepting === `${r.product_id}:${r.branch_id}`}
                  onClick={() => accept(r)}
                >
                  Accept
                </Button>
              </span>
            )}
          />
          <Finding
            title="Shelves that changed with nothing recorded"
            rows={report.gaps || []}
            note={
              `No sale, invoice, transfer, count or correction between the two times explains the change` +
              `${report.ledgerSince ? ` (checked since ${when(report.ledgerSince)})` : ''}. ` +
              'Count that shelf and correct it on the stock screen, then accept the difference here so it is not reported again.'
            }
            render={(r) => (
              <span className="flex items-center gap-2" data-ledger-gap={`${r.product_id}:${r.branch_id}`}>
                <span className="min-w-0 flex-1 truncate text-slate-800">{r.name}</span>
                <span className="shrink-0 font-mono text-xs text-slate-400">{r.sku}</span>
                {r.branch_name && <span className="shrink-0 text-xs text-slate-500">{r.branch_name}</span>}
                <span className="tnum shrink-0 text-xs text-slate-600">
                  {r.difference > 0 ? '+' : ''}
                  {r.difference} between {when(r.from)} and {r.to ? when(r.to) : 'now'} · shelf {r.shelf}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={accepting === `${r.product_id}:${r.branch_id}`}
                  onClick={() => accept(r)}
                >
                  Accept
                </Button>
              </span>
            )}
          />

          {report.imports.length > 0 && (
            <div className="mt-4">
              <p className="text-xs font-semibold tracking-wide text-slate-400 uppercase">
                Imports that set everything to zero · {report.imports.length}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                A file with no stock column used to be read as a count of nought for every product it
                named. Each run below is one such file: what it removed can be put back, product by
                product, onto the shelf it came off. Anything counted since is left as counted.
              </p>
              <ul className="mt-1 divide-y divide-slate-100">
                {report.imports.map((run) => (
                  <li key={run.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                    <span className="w-36 shrink-0 text-xs text-slate-500">{when(run.at)}</span>
                    <span className="min-w-0 flex-1 text-slate-800">
                      {run.user_name || 'Somebody'}
                      {run.branch_name ? ` at ${run.branch_name}` : ''} · {run.products}{' '}
                      {run.products === 1 ? 'product' : 'products'},{' '}
                      <span className="tnum font-medium">{run.units}</span> removed
                      {run.skipped > 0 && (
                        <span className="text-xs text-slate-500"> · {run.skipped} counted since</span>
                      )}
                    </span>
                    {run.restorable > 0 ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={restoring === run.id}
                        onClick={() => restore(run)}
                      >
                        <RotateCcw size={13} /> Put back {run.restorableUnits}
                      </Button>
                    ) : (
                      <Badge tone={run.restored > 0 ? 'good' : 'neutral'}>
                        {run.restored > 0 ? `${run.restored} put back` : 'nothing to put back'}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function Renumber({ toast }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [startAt, setStartAt] = useState('1');
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const look = useCallback(async () => {
    setError('');
    try {
      const res = await api.get('/ledger/renumber/preview', { params: { from, to, startAt } });
      setPlan(res.data);
    } catch (err) {
      setPlan(null);
      setError(err.response?.data?.error || 'Could not read those dates');
    }
  }, [from, to, startAt]);

  useEffect(() => {
    if (from && to) look();
    else setPlan(null);
  }, [from, to, startAt, look]);

  async function run() {
    setBusy(true);
    setError('');
    try {
      const res = await api.post('/ledger/renumber', { from, to, startAt: Number(startAt) || 1 });
      toast(`${res.data.renumbered} vouchers renumbered`);
      look();
    } catch (err) {
      setError(err.response?.data?.error || 'That did not work');
    } finally {
      setBusy(false);
    }
  }

  const changing = plan?.entries.filter((e) => e.from !== e.to) ?? [];

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <Hash size={16} /> Re-number vouchers
      </h2>
      {/*
        * Why anybody wants this. Vouchers are numbered as they are written,
        * which is not the order things happened in — an entry typed on Friday
        * for Tuesday's delivery lands after Thursday's — and drafts that were
        * never posted leave gaps. Plenty of shops live with both; an accountant
        * handing a numbered book to somebody else generally cannot.
        */}
      <p className="mt-1 text-sm text-slate-500">
        Puts the vouchers in date order and closes the gaps between them. Nothing about the money
        changes — only what each entry is called.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="w-40">
          <Input label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="w-40">
          <Input label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="w-28">
          <Input
            label="Start at"
            type="text"
            inputMode="numeric"
            value={startAt}
            onChange={(e) => setStartAt(e.target.value)}
          />
        </div>
      </div>

      {plan?.closedThrough && (
        <p className="mt-3 flex items-center gap-2 text-xs text-slate-500">
          <Lock size={13} /> The books are closed through {plan.closedThrough}. Anything on or before
          that date keeps its number.
        </p>
      )}

      <Refusal>{error || plan?.problem}</Refusal>

      {plan && plan.entries.length > 0 && (
        <>
          <p className="mt-4 text-xs font-semibold tracking-wide text-slate-400 uppercase">
            {changing.length} of {plan.entries.length} would change
          </p>
          <ul className="mt-1 max-h-56 overflow-y-auto">
            {plan.entries.map((e) => (
              <li key={e.id} className="flex items-baseline gap-2 py-1 text-sm">
                <span className="w-20 shrink-0 text-xs text-slate-400">{e.entry_date}</span>
                <span className="font-mono text-xs text-slate-500">{e.from}</span>
                {e.from !== e.to ? (
                  <>
                    <ArrowRight size={12} className="shrink-0 text-slate-300" />
                    <span className="font-mono text-xs font-medium text-slate-900">{e.to}</span>
                  </>
                ) : (
                  <span className="text-xs text-slate-300">stays</span>
                )}
                <span className="min-w-0 flex-1 truncate text-slate-600">{e.memo}</span>
              </li>
            ))}
          </ul>

          <Button
            className="mt-4"
            loading={busy}
            disabled={!!plan.problem || changing.length === 0}
            onClick={run}
          >
            Re-number these {plan.entries.length}
          </Button>
        </>
      )}
    </Card>
  );
}

function MoveAccount({ accounts, toast }) {
  const [fromAccountId, setFrom] = useState('');
  const [toAccountId, setTo] = useState('');
  const [from, setDateFrom] = useState('');
  const [to, setDateTo] = useState('');
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  /* Headings hold nothing, so neither end of this can be one. */
  const postable = accounts.filter((a) => !a.is_group);

  const look = useCallback(async () => {
    setError('');
    if (!fromAccountId || !toAccountId) return setPlan(null);
    try {
      const res = await api.get('/ledger/transfer/preview', {
        params: { fromAccountId, toAccountId, ...(from ? { from } : {}), ...(to ? { to } : {}) },
      });
      setPlan(res.data);
      return undefined;
    } catch (err) {
      setPlan(null);
      setError(err.response?.data?.error || 'Those two cannot be paired');
      return undefined;
    }
  }, [fromAccountId, toAccountId, from, to]);

  useEffect(() => {
    look();
  }, [look]);

  async function run() {
    setBusy(true);
    setError('');
    try {
      const res = await api.post('/ledger/transfer', {
        fromAccountId: Number(fromAccountId),
        toAccountId: Number(toAccountId),
        from: from || null,
        to: to || null,
      });
      toast(`${res.data.moved} postings moved to ${res.data.target.name}`);
      look();
    } catch (err) {
      setError(err.response?.data?.error || 'That did not work');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <ArrowRight size={16} /> Move an account’s postings
      </h2>
      {/*
        * For the mistake that is only visible months later: everything a
        * supplier charged went to Other expenses and belongs under Rent. A
        * correcting journal would move the balance and leave every movement
        * sitting in the wrong account's ledger — which is the page somebody
        * actually reads. So the postings themselves move.
        */}
      <p className="mt-1 text-sm text-slate-500">
        For something filed under the wrong account. The entries, dates and amounts stay exactly as
        they are — only the account they hang from changes.
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <Select label="Move from" value={fromAccountId} onChange={(e) => setFrom(e.target.value)}>
          <option value="">Choose an account…</option>
          {postable.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} · {a.name}
            </option>
          ))}
        </Select>
        <Select label="Move to" value={toAccountId} onChange={(e) => setTo(e.target.value)}>
          <option value="">Choose an account…</option>
          {postable.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} · {a.name}
            </option>
          ))}
        </Select>
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="w-40">
          <Input
            label="From (optional)"
            type="date"
            value={from}
            onChange={(e) => setDateFrom(e.target.value)}
          />
        </div>
        <div className="w-40">
          <Input
            label="To (optional)"
            type="date"
            value={to}
            onChange={(e) => setDateTo(e.target.value)}
          />
        </div>
        <p className="flex-1 pb-2 text-xs text-slate-400">
          Leave the dates empty to move everything the account holds.
        </p>
      </div>

      <Refusal>{error}</Refusal>

      {plan && (
        <>
          <div className="mt-4 rounded-xl bg-slate-50 px-4 py-3 text-sm">
            <p className="text-slate-800">
              <span className="font-medium">{plan.totals.count}</span> posting
              {plan.totals.count === 1 ? '' : 's'} would move from{' '}
              <span className="font-medium">{plan.source.name}</span> to{' '}
              <span className="font-medium">{plan.target.name}</span>.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {money(plan.totals.debit)} debit · {money(plan.totals.credit)} credit ·{' '}
              {money(plan.totals.balance)} off {plan.source.name} and onto {plan.target.name}
            </p>
          </div>

          <Button
            className={cx('mt-4')}
            loading={busy}
            disabled={plan.totals.count === 0}
            onClick={run}
          >
            Move {plan.totals.count} posting{plan.totals.count === 1 ? '' : 's'}
          </Button>
        </>
      )}
    </Card>
  );
}
