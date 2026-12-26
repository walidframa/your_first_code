import { useEffect, useMemo, useState } from 'react';
import { Search, Smartphone } from 'lucide-react';
import api from '../api';
import { EmptyState, Modal, Skeleton, cx, money } from './ui';
import { unitHeading, unitKindOf, unitLabel } from '../lib/imei';
import { useBranch } from '../context/BranchContext';

const CONDITION_STYLE = {
  new: 'bg-brand-50 text-brand-700',
  used: 'bg-amber-50 text-amber-700',
  refurbished: 'bg-sky-50 text-sky-700',
};

/**
 * Which handset is leaving the shop.
 *
 * A serialised product cannot just be tapped into the cart — "an iPhone 13" is
 * not a thing anyone can hand over. The cashier picks the actual device, and
 * from that moment the sale is about that IMEI: its cost, its warranty, its
 * customer.
 */
export default function UnitPicker({ product, onPick, onClose }) {
  const [units, setUnits] = useState(null);
  const [term, setTerm] = useState('');
  const serial = unitKindOf(product) === 'serial';
  const word = unitHeading(product);
  /*
   * Which shelf each one is standing on. The register sells what is at this
   * counter; a handset at the other branch is shown — the customer asking
   * for it deserves "it is at Ashrafieh" rather than a list that pretends it
   * does not exist — but cannot be picked, because the server would refuse
   * it, and used not to: a phone sold from the wrong counter came off the
   * shelf it was really on while the sale said otherwise.
   */
  const { branches, branchId } = useBranch();
  const mainId = branches.find((b) => b.is_main)?.id ?? null;
  const here = (u) => branches.length < 2 || (u.branch_id ?? mainId) === (branchId ?? mainId);
  const whereIs = (u) => branches.find((b) => b.id === (u.branch_id ?? mainId))?.name || 'another branch';

  useEffect(() => {
    let cancelled = false;
    api.get(`/units/product/${product.id}`).then((res) => {
      if (!cancelled) setUnits(res.data.units.filter((u) => u.status === 'in_stock' || u.status === 'returned'));
    });
    return () => {
      cancelled = true;
    };
  }, [product.id]);

  const shown = useMemo(() => {
    if (!units) return [];
    const t = term.replace(/[\s-]/g, '').toUpperCase();
    const matching = t ? units.filter((u) => u.imei.includes(t) || (u.imei2 || '').includes(t)) : units;
    /* The ones that can be sold from this counter first; the rest after, greyed. */
    return [...matching].sort((a, b) => Number(here(b)) - Number(here(a)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [units, term, branches, branchId]);

  return (
    <Modal open onClose={onClose} title={product.name} subtitle={serial ? 'Which one?' : 'Which handset?'} size="md">
      {units === null ? (
        <Skeleton className="h-40" />
      ) : units.length === 0 ? (
        <EmptyState
          icon={Smartphone}
          title="None on the shelf"
          description={`Book the ${serial ? 'serial numbers' : 'IMEIs'} in from Products before selling this.`}
        />
      ) : (
        <div className="space-y-3">
          {/* Typing the last few digits is how a cashier finds one in a drawer
              of twenty identical boxes. */}
          <div className="relative">
            <Search size={16} className="absolute top-1/2 left-3 -translate-y-1/2 text-slate-400" />
            <input
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              autoFocus
              placeholder={`Scan or type part of the ${unitLabel(product)}`}
              aria-label={`Find one by ${word}`}
              className="w-full rounded-xl py-2 pr-3 pl-9 font-mono text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
            />
          </div>

          <ul className="max-h-80 space-y-1.5 overflow-y-auto">
            {shown.map((u) => (
              <li key={u.id}>
                <button
                  onClick={() => here(u) && onPick(u)}
                  disabled={!here(u)}
                  title={here(u) ? undefined : `At ${whereIs(u)} — transfer it here to sell it`}
                  data-elsewhere={here(u) ? undefined : whereIs(u)}
                  className={cx(
                    'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left ring-1 transition',
                    here(u)
                      ? 'bg-white ring-slate-200 hover:bg-slate-50 hover:ring-brand-400'
                      : 'cursor-not-allowed bg-slate-50 text-slate-400 ring-slate-100',
                  )}
                >
                  <span className={cx('flex-1 font-mono text-sm', here(u) ? 'text-slate-800' : 'text-slate-400')}>
                    {u.imei}
                    {u.imei2 && <span className="block text-xs text-slate-400">{u.imei2}</span>}
                  </span>
                  {!here(u) && (
                    <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-600">
                      at {whereIs(u)}
                    </span>
                  )}
                  <span
                    className={cx(
                      'rounded-full px-2 py-0.5 text-xs font-medium capitalize',
                      CONDITION_STYLE[u.condition],
                    )}
                  >
                    {u.condition}
                  </span>
                  {u.status === 'returned' && (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                      returned
                    </span>
                  )}
                  <span className="tnum w-16 text-right text-sm text-slate-500">{money(product.price)}</span>
                </button>
              </li>
            ))}
            {shown.length === 0 && (
              <li className="px-3 py-6 text-center text-sm text-slate-400">
                {serial ? 'Nothing' : 'No handset'} here matches {term}
              </li>
            )}
          </ul>
        </div>
      )}
    </Modal>
  );
}
