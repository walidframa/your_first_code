import { useEffect, useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, History, Plus, Search } from 'lucide-react';
import api from '../api';
import ProductQuickCreate from './ProductQuickCreate';
import IdPhotoField from './IdPhotoField';
import { looksLikeImei } from './HandsetFinder';
import { useSettings, lbp } from '../context/SettingsContext';
import { Button, Input, Modal, ModalActions, Select, cx, money, useToast } from './ui';
import { matchesSearch } from '../lib/search';
import { onDate } from '../lib/when';

const CONDITIONS = [
  ['used', 'Used'],
  ['refurbished', 'Refurbished'],
  ['new', 'New — sealed'],
];

/**
 * Buy a handset over the counter.
 *
 * The mirror of a sale, and the form says so: money leaves the drawer, a phone
 * joins the shelf. The two figures the shop will care about later are what it
 * paid and which model it will be sold as, so those come first.
 */
/**
 * Buying a phone, either on its own or as half of a swap.
 *
 * `onTakeAgainstSale` is what makes it the second thing. Given it, the dialog
 * stops asking what was *paid* and starts asking what the phone is *worth* —
 * because in a swap no notes change hands for the old phone. What is agreed
 * comes off the sale on the way out, and the difference goes whichever way it
 * goes.
 */
export default function BuyHandsetModal({
  onClose,
  onSaved,
  onTakeAgainstSale = null,
  saleTotal = 0,
}) {
  const againstSale = Boolean(onTakeAgainstSale);
  const toast = useToast();
  const { rate, toLbp } = useSettings();

  /*
   * The modal fetches its own catalogue so the register can open it without
   * having loaded one — a trade-in is taken at the counter, not from a screen
   * that happens to have the products to hand.
   */
  const [products, setProducts] = useState([]);
  const [modelTerm, setModelTerm] = useState('');
  const [creating, setCreating] = useState(null);

  const loadProducts = () =>
    api
      .get('/products', { params: { activeOnly: 'true' } })
      .then((res) => setProducts(res.data.products.filter((p) => p.tracks_units)));

  useEffect(() => {
    loadProducts();
  }, []);
  const [form, setForm] = useState({
    productId: '',
    imei: '',
    condition: 'used',
    paidUsd: '',
    paidLbp: '',
    sellerName: '',
    sellerPhone: '',
    // A data: URI until the purchase is saved — see IdPhotoField.
    idPhoto: null,
    note: '',
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  /*
   * Is this one of ours? A phone the shop sold comes back to be sold again
   * often enough — upgraded, unwanted, needed for cash — and the number says
   * so before anyone types the model: it was that model when it left. So the
   * typed number is looked up as it is typed, the model is filled in from the
   * record, and the dialog says it is buying the phone *back* and from which
   * sale. A number still on a shelf is said to be, rather than refused after
   * the whole form has been filled.
   */
  const [known, setKnown] = useState(null);
  const firstNumber = form.imei.split(/[,/;|]/)[0].trim();
  useEffect(() => {
    if (!looksLikeImei(firstNumber)) {
      setKnown(null);
      return undefined;
    }
    let stale = false;
    const t = setTimeout(() => {
      api
        .get('/units/find', { params: { imei: firstNumber } })
        .then((res) => {
          if (stale) return;
          setKnown(res.data.unit ? res.data : null);
        })
        .catch(() => {
          if (!stale) setKnown(null);
        });
    }, 350);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [firstNumber]);
  const boughtBack = known && !known.available ? known : null;
  useEffect(() => {
    if (!boughtBack?.unit || form.productId) return;
    if (products.some((p) => p.id === boughtBack.unit.product_id)) {
      setForm((f) => (f.productId ? f : { ...f, productId: String(boughtBack.unit.product_id) }));
    }
  }, [boughtBack, products, form.productId]);

  // What the handset will have cost the shop, however the money went out.
  const cost =
    (Number(form.paidUsd) || 0) + (rate > 0 ? (Number(form.paidLbp) || 0) / rate : 0);
  /*
   * The sum the cashier is about to do in their head, done here instead.
   * Negative means the old phone is worth more than what is being bought, so
   * the shop is the one handing money over.
   */
  const balance = Math.round((saleTotal - cost) * 100) / 100;
  const owed = balance < 0 ? Math.round(-balance * 100) / 100 : 0;

  const model = products.find((p) => p.id === Number(form.productId));
  const chosen = model;

  const matches = useMemo(() => {
    const t = modelTerm.trim().toLowerCase();
    return products.filter((p) => matchesSearch(t, p.name)).slice(0, 6);
  }, [products, modelTerm]);

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      /*
       * Against a sale, nothing is saved here. The handset, the money and the
       * sale have to succeed or fail as one thing — a phone taken in against a
       * sale that then failed is a shop holding stock it never bought.
       */
      if (againstSale) {
        onTakeAgainstSale({
          ...form,
          productId: Number(form.productId),
          value: cost,
          modelName: model?.name || '',
        });
        return;
      }

      const res = await api.post('/repairs/trade-ins', {
        ...form,
        productId: Number(form.productId),
        paidUsd: Number(form.paidUsd) || 0,
        paidLbp: Number(form.paidLbp) || 0,
      });
      toast(
        `${res.data.unit.imei} bought ${res.data.boughtBack ? 'back' : 'in'} at ${money(res.data.cost)}`,
      );
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not take it in');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={saving ? undefined : onClose}
      title={againstSale ? 'Take a phone in part-exchange' : boughtBack ? 'Buy a handset back' : 'Buy a handset'}
      subtitle={
        againstSale
          ? 'What it is worth comes off this sale — and if it is worth more, you pay the difference'
          : undefined
      }
      size="lg"
    >
      <form onSubmit={submit} className="grid grid-cols-2 gap-3">
        <div className="col-span-2">
          <label htmlFor="model" className="mb-1 block text-sm font-medium text-slate-700">
            Which model will you sell it as?
          </label>

          {chosen ? (
            <div className="flex items-center gap-2 rounded-xl bg-brand-50 px-3 py-2.5 ring-1 ring-brand-200">
              <span className="flex-1 font-medium text-brand-900">{chosen.name}</span>
              <span className="text-sm text-brand-700">sells at {money(chosen.price)}</span>
              <button
                type="button"
                onClick={() => setForm((f) => ({ ...f, productId: '' }))}
                className="text-sm font-medium text-brand-700 underline"
              >
                change
              </button>
            </div>
          ) : (
            <>
              <div className="relative">
                <Search size={16} className="absolute top-1/2 left-3 -translate-y-1/2 text-slate-400" />
                <input
                  id="model"
                  value={modelTerm}
                  onChange={(e) => setModelTerm(e.target.value)}
                  placeholder="Search the model, or type a new one…"
                  className="h-10 w-full rounded-xl bg-white pr-3 pl-9 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                />
              </div>

              {/*
                * A used phone often turns up that the shop has never stocked
                * new. Without a way to create the model here, the trade-in is
                * blocked on a trip to the catalogue and back.
                */}
              <ul className="mt-1.5 space-y-1">
                {matches.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setForm((f) => ({ ...f, productId: String(p.id) }));
                        setModelTerm('');
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-slate-50"
                    >
                      <span className="text-slate-700">{p.name}</span>
                      <span className="text-xs text-slate-400">{money(p.price)}</span>
                    </button>
                  </li>
                ))}
                <li>
                  <button
                    type="button"
                    onClick={() => setCreating(modelTerm.trim())}
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-sm font-medium text-brand-700 transition hover:bg-brand-50"
                  >
                    <Plus size={14} />
                    {modelTerm.trim() ? `New model “${modelTerm.trim()}”` : 'New model…'}
                  </button>
                </li>
              </ul>
            </>
          )}

          <p className="mt-1 text-xs text-slate-500">
            Only models tracked by IMEI can be bought in — a used phone is a specific device.
          </p>
        </div>

        <Input
          label="IMEI"
          value={form.imei}
          onChange={set('imei')}
          /*
           * A barcode reader types the number and then presses Enter, and
           * Enter in a form is "submit". That sent a half-filled purchase off
           * — no price, no seller — and threw the person out of the dialog.
           * The scanner's Enter moves to the next field instead.
           */
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            document.getElementById('cond')?.focus();
          }}
          required
          className="font-mono"
          hint="Both numbers of a dual-SIM, separated by a comma"
        />
        {known && (
          <div
            data-known-handset={known.available ? 'on-shelf' : 'bought-back'}
            className={cx(
              'col-span-2 flex gap-2 rounded-xl px-3 py-2.5 text-sm',
              known.available ? 'bg-amber-50 text-amber-900' : 'bg-brand-50 text-brand-900',
            )}
          >
            <History size={16} className="mt-0.5 shrink-0 opacity-70" />
            {known.available ? (
              <p>
                <span className="font-semibold">{known.unit.product_name}</span> with this number is on the
                shelf{known.unit.branch_name ? ` at ${known.unit.branch_name}` : ''} already — it cannot be
                bought twice.
              </p>
            ) : (
              <p>
                <span className="font-semibold">One of ours.</span> You sold this {known.unit.product_name}
                {known.sale ? ` on ${known.sale.number}` : ''}
                {known.sale?.customer_name ? ` to ${known.sale.customer_name}` : ''}
                {known.sale?.at ? ` (${onDate(known.sale.at)})` : ''}. Buying it back puts it on the shelf
                again at what you pay now; that sale stays on record.
              </p>
            )}
          </div>
        )}
        <div>
          <label htmlFor="cond" className="mb-1 block text-sm font-medium text-slate-700">
            Condition
          </label>
          <Select id="cond" value={form.condition} onChange={set('condition')}>
            {CONDITIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </div>

        <Input
          label={
            againstSale ? 'What is their phone worth?' : 'Paid in dollars'
          }
          type="number"
          step="0.01"
          min="0"
          value={form.paidUsd}
          onChange={set('paidUsd')}
        />
        <Input
          label={againstSale ? 'Or in LBP' : 'Paid in LBP'}
          type="number"
          step="1000"
          min="0"
          value={form.paidLbp}
          onChange={set('paidLbp')}
        />

        {/*
          * Which way the money goes, in words, before anybody commits to it.
          *
          * "Paid in dollars" answered the wrong question in a swap: nothing is
          * being paid yet, and the number on its own does not say whether the
          * customer is about to hand money over or take some. So the sum is
          * spelled out — sale, less the old phone, equals who owes whom — and
          * it changes as the figure is typed.
          */}
        {againstSale && cost > 0 && (
          <div
            className={cx(
              'col-span-2 rounded-xl px-3 py-2.5 text-sm',
              owed > 0 ? 'bg-red-50 text-red-900' : 'bg-emerald-50 text-emerald-900',
            )}
          >
            <div className="flex items-center gap-2 font-semibold">
              {owed > 0 ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}
              {owed > 0
                ? `You pay the customer ${money(owed)}`
                : `The customer pays you ${money(balance)}`}
            </div>
            <p className="mt-0.5 text-xs opacity-80">
              {money(saleTotal)} of goods − {money(cost)} for their phone
              {rate > 0 && (
                <span> · {lbp(toLbp(owed > 0 ? owed : balance))}</span>
              )}
            </p>
          </div>
        )}

        {!againstSale && cost > 0 && (
          <p className="col-span-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
            Costs the shop <span className="font-semibold">{money(cost)}</span>
            {rate > 0 && <span className="text-slate-400"> · {lbp(toLbp(cost))}</span>}
            {model && (
              <span className={cx('ml-1', model.price > cost ? 'text-brand-700' : 'text-red-600')}>
                {'— '}
                {model.price > cost ? `${money(model.price - cost)} margin` : 'above what it sells for'}
              </span>
            )}
          </p>
        )}

        <Input label="Seller's name" value={form.sellerName} onChange={set('sellerName')} />
        <Input label="Phone number" value={form.sellerPhone} onChange={set('sellerPhone')} />

        {/*
          * Who sold it, with their ID beside their name — the two answer the
          * same question, and a used handset with no record of where it came
          * from is the one the shop cannot account for later.
          */}
        <div className="col-span-2">
          <IdPhotoField
            value={form.idPhoto}
            disabled={saving}
            onChange={(idPhoto) => setForm((f) => ({ ...f, idPhoto }))}
          />
        </div>

        <Input
          label="Note"
          value={form.note}
          onChange={set('note')}
          className="col-span-2"
          placeholder="Battery health, scratches, what came with it…"
        />

        {error && (
          <p className="col-span-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        <p className="col-span-2 text-xs text-slate-500">
          The money comes out of the open cashbox, so the count at close still balances.
        </p>

        {/* Spans both columns of the form's grid, and sticks to the bottom of
            the dialog rather than scrolling off it. */}
        <ModalActions className="col-span-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            type="submit"
            className="flex-1"
            loading={saving}
            disabled={!form.productId || !form.imei || Boolean(known?.available)}
          >
            {againstSale ? 'Take it off the sale' : boughtBack ? 'Buy it back' : 'Buy it in'}
          </Button>
        </ModalActions>
      </form>

      {creating !== null && (
        <ProductQuickCreate
          open
          initialName={creating}
          trackUnits
          lockTrackUnits
          onClose={() => setCreating(null)}
          onCreated={async (product) => {
            setCreating(null);
            await loadProducts();
            setForm((f) => ({ ...f, productId: String(product.id) }));
            setModelTerm('');
          }}
        />
      )}
    </Modal>
  );
}

