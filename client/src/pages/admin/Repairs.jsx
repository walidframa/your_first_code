import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Eye, Pencil, Plus, Trash2, Wrench } from 'lucide-react';
import Peek from '../../components/Peek';
import { onDate, whenShort } from '../../lib/when';
import api from '../../api';
import { useLive } from '../../lib/live';
import PageHeader from '../../components/PageHeader';
import RepairSlip, { PrintSlipButton } from '../../components/RepairSlip';
import WhatsAppButton from '../../components/WhatsAppButton';
import CustomerField from '../../components/CustomerField';
import HistoryFilter from '../../components/HistoryFilter';
import { useHistoryFilter } from '../../lib/history';
import { useBranch } from '../../context/BranchContext';
import { useSettings } from '../../context/SettingsContext';
import { useConfirm } from '../../components/ConfirmProvider';
import {
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  ModalActions,
  Select,
  Skeleton,
  cx,
  money,
  useToast,
} from '../../components/ui';

const FLOW = ['received', 'diagnosed', 'awaiting_parts', 'repairing', 'ready'];

const STATUS_LABEL = {
  received: 'Received',
  diagnosed: 'Diagnosed',
  awaiting_parts: 'Awaiting parts',
  repairing: 'In repair',
  ready: 'Ready',
  collected: 'Collected',
  cancelled: 'Cancelled',
};

/**
 * How the money is coming: cash across the counter, a card, a Whish transfer,
 * or onto the customer's account. The same three ways the register takes it —
 * asked for from the shop, which until now could only take cash at the bench.
 * The account is only offered on a ticket joined to one; a typed name has no
 * account to put anything on.
 */
function TenderPills({ ticket, tender, onChange }) {
  const choices = [
    ['cash', 'Cash'],
    ['card', 'Card'],
    ['whish', 'Whish'],
    ...(ticket.customer_id ? [['account', `On ${ticket.account_name || 'the'} account`]] : []),
  ];
  return (
    <div className="mb-2 flex flex-wrap gap-1.5" data-repair-settle>
      {choices.map(([value, label]) => (
        <button
          key={value}
          type="button"
          onClick={() => onChange(value)}
          aria-pressed={tender === value}
          className={cx(
            'rounded-lg px-2.5 py-1 text-xs font-medium ring-1 transition',
            tender === value
              ? 'bg-brand-600 text-white ring-brand-600'
              : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50',
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** What a tender does to the cashbox, said under the box. */
const TENDER_NOTE = {
  cash: 'Cash goes into the open cashbox.',
  card: 'Card money does not go through the cashbox.',
  whish: 'Whish money does not go through the cashbox — check the transfer has arrived in the shop’s Whish app.',
  account: 'Goes on their balance; nothing goes through the cashbox.',
};

/** "$20.00 on Whish, $25.00 by card" — how the non-cash money came. */
function paidHow(payments, rate) {
  const byApp = new Map();
  for (const p of payments || []) {
    if (p.method === 'cash') continue;
    const key = p.label || 'card';
    const usd = Number(p.amount_usd || 0) + (rate > 0 ? Number(p.amount_lbp || 0) / rate : 0);
    byApp.set(key, (byApp.get(key) || 0) + usd);
  }
  return [...byApp.entries()]
    .map(([key, usd]) => `${money(usd)} ${key === 'card' ? 'by card' : `on ${key}`}`)
    .join(', ');
}

/* Not a status — a payment, filed in the same history column. */
const EVENT_LABEL = {
  ...STATUS_LABEL,
  payment: 'Paid',
  cost: 'Cost',
  correction: 'Corrected',
  edited: 'Edited',
};

const STATUS_STYLE = {
  received: 'bg-slate-100 text-slate-700',
  diagnosed: 'bg-sky-50 text-sky-700',
  awaiting_parts: 'bg-amber-50 text-amber-700',
  repairing: 'bg-violet-50 text-violet-700',
  ready: 'bg-brand-50 text-brand-700',
  collected: 'bg-slate-100 text-slate-400',
  cancelled: 'bg-red-50 text-red-600',
};

/** Take a device in over the counter. */
function IntakeModal({ onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({
    imei: '',
    customerId: null,
    customerName: '',
    customerPhone: '',
    device: '',
    fault: '',
    conditionNote: '',
    passcode: '',
    quoted: '',
  });
  const [warranty, setWarranty] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  /*
   * Check the IMEI as it is typed. Knowing the phone is under warranty before
   * the price conversation starts is the difference between a quote and an
   * apology.
   */
  async function checkImei() {
    if (!form.imei.trim()) return setWarranty(null);
    try {
      const res = await api.get(`/repairs/warranty/${form.imei.trim()}`);
      setWarranty(res.data);
      setForm((f) => ({ ...f, device: f.device || res.data.unit.product_name }));
    } catch {
      setWarranty({ unknown: true });
    }
  }

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const res = await api.post('/repairs', {
        ...form,
        quoted: form.quoted === '' ? null : Number(form.quoted),
      });
      toast(`${res.data.ticket.ticket_number} opened`);
      onSaved(res.data.ticket.id);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not open the ticket');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={saving ? undefined : onClose} title="Take a device in" size="full">
      <form onSubmit={submit} className="grid grid-cols-2 gap-3">
        <CustomerField
          value={form}
          onChange={(next) => setForm((f) => ({ ...f, ...next }))}
          autoFocus
        />
        <Input label="Phone number" value={form.customerPhone} onChange={set('customerPhone')} />

        <Input
          label="IMEI"
          value={form.imei}
          onChange={set('imei')}
          onBlur={checkImei}
          hint="If we sold it, the warranty is checked automatically"
        />
        <Input label="Device" value={form.device} onChange={set('device')} placeholder="e.g. Galaxy S22" />

        {warranty && (
          <div className="col-span-2">
            {warranty.unknown ? (
              <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">
                Not one of ours — taken in as a walk-in repair.
              </p>
            ) : (
              <p
                className={cx(
                  'rounded-lg px-3 py-2 text-sm',
                  warranty.warranty.active ? 'bg-brand-50 text-brand-800' : 'bg-amber-50 text-amber-800',
                )}
              >
                {warranty.unit.product_name} sold on {onDate(warranty.unit.sold_at)} ·{' '}
                {warranty.warranty.active
                  ? `under warranty until ${warranty.warranty.ends}`
                  : warranty.warranty.ends
                    ? `warranty ended ${warranty.warranty.ends}`
                    : 'sold with no warranty'}
              </p>
            )}
          </div>
        )}

        <div className="col-span-2">
          <label htmlFor="fault" className="mb-1 block text-sm font-medium text-slate-700">
            What is wrong with it
          </label>
          <textarea
            id="fault"
            value={form.fault}
            onChange={set('fault')}
            rows={2}
            required
            className="w-full rounded-xl px-3 py-2 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
          />
        </div>

        <div className="col-span-2">
          <label htmlFor="cond" className="mb-1 block text-sm font-medium text-slate-700">
            Condition it came in
          </label>
          <textarea
            id="cond"
            value={form.conditionNote}
            onChange={set('conditionNote')}
            rows={2}
            placeholder="Scratches, cracked back, missing SIM tray…"
            className="w-full rounded-xl px-3 py-2 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
          />
          <p className="mt-1 text-xs text-slate-500">
            Written down in front of the customer, and printed on their ticket. This is the paragraph
            that settles arguments later.
          </p>
        </div>

        <Input
          label="Passcode"
          value={form.passcode}
          onChange={set('passcode')}
          hint="Encrypted — only an admin can read it back"
        />
        <Input label="Quoted" type="number" step="0.01" min="0" value={form.quoted} onChange={set('quoted')} />

        {error && (
          <p className="col-span-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        <ModalActions className="col-span-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" loading={saving}>
            Open ticket
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/**
 * Put the ticket right.
 *
 * A name typed wrong at the counter, the cousin's phone number, an IMEI read
 * off the box after the ticket was opened: the only cure used to be a new
 * ticket, which lost the history and the money on the old one. The same form
 * as intake, filled from the ticket, and only what is changed is sent. The
 * passcode box is blank because it is never read back here; typed into, it
 * replaces what was there.
 */
function EditTicketModal({ ticket, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({
    customerId: ticket.customer_id ?? null,
    customerName: ticket.customer_name || '',
    customerPhone: ticket.customer_phone || '',
    imei: ticket.imei || '',
    device: ticket.device || '',
    fault: ticket.fault || '',
    conditionNote: ticket.condition_note || '',
    passcode: '',
    quoted: ticket.quoted === null || ticket.quoted === undefined ? '' : String(ticket.quoted),
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const body = {
        customerId: form.customerId ?? null,
        customerName: form.customerName,
        customerPhone: form.customerPhone,
        imei: form.imei,
        device: form.device,
        fault: form.fault,
        conditionNote: form.conditionNote,
        quoted: form.quoted === '' ? null : Number(form.quoted),
      };
      if (form.passcode) body.passcode = form.passcode;
      await api.patch(`/repairs/${ticket.id}`, body);
      toast(`${ticket.ticket_number} updated`);
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Could not save the ticket');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={saving ? undefined : onClose}
      title={`Edit ${ticket.ticket_number}`}
      subtitle="Only what you change is written; the history stays"
      size="full"
    >
      <form onSubmit={submit} className="grid grid-cols-2 gap-3" data-repair-edit>
        <CustomerField value={form} onChange={(next) => setForm((f) => ({ ...f, ...next }))} autoFocus />
        <Input label="Phone number" value={form.customerPhone} onChange={set('customerPhone')} />
        <Input
          label="IMEI"
          value={form.imei}
          onChange={set('imei')}
          hint="If we sold it, the warranty follows the corrected IMEI"
        />
        <Input label="Device" value={form.device} onChange={set('device')} placeholder="e.g. Galaxy S22" />

        <div className="col-span-2">
          <label htmlFor="edit-fault" className="mb-1 block text-sm font-medium text-slate-700">
            What is wrong with it
          </label>
          <textarea
            id="edit-fault"
            value={form.fault}
            onChange={set('fault')}
            rows={2}
            required
            className="w-full rounded-xl px-3 py-2 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
          />
        </div>

        <div className="col-span-2">
          <label htmlFor="edit-cond" className="mb-1 block text-sm font-medium text-slate-700">
            Condition it came in
          </label>
          <textarea
            id="edit-cond"
            value={form.conditionNote}
            onChange={set('conditionNote')}
            rows={2}
            placeholder="Scratches, cracked back, missing SIM tray…"
            className="w-full rounded-xl px-3 py-2 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-500 focus:outline-none"
          />
        </div>

        <Input
          label="Passcode"
          value={form.passcode}
          onChange={set('passcode')}
          placeholder={ticket.passcode_enc ? 'Leave blank to keep the one on file' : ''}
          hint="Encrypted — only an admin can read it back"
        />
        <Input label="Quoted" type="number" step="0.01" min="0" value={form.quoted} onChange={set('quoted')} />

        {error && (
          <p className="col-span-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        <ModalActions className="col-span-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" loading={saving}>
            Save changes
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** One job: its history, its parts, and handing it back. */
function TicketModal({ id, onClose, onChanged }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { rate } = useSettings();
  const [detail, setDetail] = useState(null);
  const [products, setProducts] = useState([]);
  const [partId, setPartId] = useState('');
  /* How many of the part: two speakers, four screws, a pair of flex cables. */
  const [partQty, setPartQty] = useState('1');
  /* The facts of the job, open for correction. */
  const [editing, setEditing] = useState(false);
  const [charged, setCharged] = useState('');
  const [payNow, setPayNow] = useState('');
  /*
   * What the customer will still owe once the money in `payNow` is taken.
   *
   * The two figures the counter actually knows: what was handed over, and what
   * is still to come. What the job is *charged* is the two added to what was
   * paid before — worked out here rather than typed into a third box beside
   * "Hand it back", which asked the same question a different way and was
   * answered differently often enough to matter. Follows the money taken
   * until somebody types into it; then it is theirs.
   */
  const [stillOwed, setStillOwed] = useState('');
  const [stillTouched, setStillTouched] = useState(false);
  /*
   * Across the counter — in cash, by card or on Whish — or onto the
   * customer's account. A regular whose phone is on the bench is the same
   * regular who buys on account, and until now the bench could only take
   * cash from them. See TenderPills.
   */
  const [tender, setTender] = useState('cash');
  const onAccount = tender === 'account';
  /* What the hand-back is missing, said beside the box rather than refused silently. */
  const [missing, setMissing] = useState(null);
  /* The figures as worked out on the last render, for the handlers to send. */
  const figures = useRef({ chargeNow: 0, takeNow: 0, owedNow: 0 });
  /* What the shop paid outside for the job — as typed, so it can be edited. */
  const [outsideCost, setOutsideCost] = useState('');
  const [passcode, setPasscode] = useState(null);
  /* Putting the money right after the fact: what the ticket should say. */
  const [fixing, setFixing] = useState(false);
  const [fixPaidUsd, setFixPaidUsd] = useState('');
  const [fixPaidLbp, setFixPaidLbp] = useState('');

  const load = useCallback(async () => {
    const [d, p] = await Promise.all([api.get(`/repairs/${id}`), api.get('/products')]);
    setDetail(d.data);
    setProducts(p.data.products.filter((x) => !x.tracks_units));
    setCharged(String(d.data.ticket.charged ?? d.data.ticket.quoted ?? d.data.partsTotal ?? ''));
    setPayNow(d.data.outstanding > 0 ? String(d.data.outstanding) : '');
    setStillOwed('');
    setStillTouched(false);
    /*
     * What was typed stays typed. The column cannot tell "never said" from
     * "said nought", so a 0 typed a moment ago must not come back as an empty
     * box after the reload that follows every payment — the hand-back would
     * then ask for it again.
     */
    setOutsideCost((typed) =>
      typed !== '' ? typed : Number(d.data.ticket.outside_cost) > 0 ? String(d.data.ticket.outside_cost) : '',
    );
    setFixPaidUsd(String(Number(d.data.ticket.paid_usd) || 0));
    setFixPaidLbp(String(Math.round(Number(d.data.ticket.paid_lbp) || 0)));
  }, [id]);

  /** The typed cost as a number: blank is nothing paid outside. */
  const outsideCostValue = Math.max(0, Number(outsideCost) || 0);

  /*
   * Write the cost down on its own.
   *
   * The technician's bill arrives when it arrives — often after the phone has
   * gone home — so the figure is saveable without taking money or moving the
   * job, and on a closed ticket too. It exists to make the profit right.
   */
  async function saveCost() {
    try {
      await api.patch(`/repairs/${id}`, { outsideCost: outsideCostValue });
      toast('Cost saved');
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not save that cost', 'error');
    }
  }

  useEffect(() => {
    load();
  }, [load]);
  useLive(load);

  async function move(status) {
    try {
      await api.patch(`/repairs/${id}`, { status });
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not move it', 'error');
    }
  }

  async function fitPart() {
    if (!partId) return;
    const quantity = Math.max(1, Math.round(Number(partQty) || 1));
    try {
      await api.post(`/repairs/${id}/parts`, { productId: Number(partId), quantity });
      setPartId('');
      setPartQty('1');
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not fit that part', 'error');
    }
  }

  /*
   * Take the money now, and leave the phone on the bench.
   *
   * The whole point of this screen having two buttons: what is paid and where
   * the job is up to are different facts, and a shop whose customers pay on
   * drop-off needs to record the first without asserting the second.
   */
  async function takePayment() {
    const amount = Number(payNow) || 0;
    if (amount <= 0) return;
    try {
      await api.post(`/repairs/${id}/payment`, {
        charged: figures.current.chargeNow,
        outsideCost: outsideCostValue,
        ...(onAccount
          ? { onAccount: true, amount }
          : { payments: [{ currency: 'USD', amount, method: tender }] }),
      });
      toast(
        onAccount
          ? `${money(amount)} put on the account`
          : `${money(amount)} taken${tender === 'whish' ? ' on Whish' : tender === 'card' ? ' by card' : ''}`,
      );
      setPayNow('');
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not record that payment', 'error');
    }
  }

  async function collect() {
    const { chargeNow, takeNow, owedNow } = figures.current;
    /*
     * Two things the hand-back will not go without, because they are the two
     * things most often left blank and most expensive to reconstruct later:
     * what the job cost the shop (0 is an answer), and what was received if
     * nothing has been yet (0 is an answer there too — it then goes on the
     * ticket as still to come, or on the account).
     */
    const warranty = detail?.ticket.under_warranty === 1;
    if (outsideCost === '') {
      setMissing('cost');
      toast('Say what the repair cost you outside — 0 if nothing', 'error');
      return;
    }
    const settledBefore =
      Number(detail?.ticket.paid_usd || 0) > 0 ||
      Number(detail?.ticket.paid_lbp || 0) > 0 ||
      Number(detail?.ticket.on_account_usd || 0) > 0;
    if (!warranty && chargeNow > 0 && !settledBefore && payNow === '') {
      setMissing('received');
      toast('Enter what was received — 0 if nothing yet', 'error');
      return;
    }
    setMissing(null);
    /*
     * The phone is about to leave with money still to come. Said out loud,
     * because once it has gone home the figure on the ticket is all the shop
     * has — and "he said he would come back Tuesday" is how it gets lost.
     * Unless the rest is going on the account, which is a settled thing.
     */
    if (owedNow > 0 && !onAccount) {
      const agreed = await confirm({
        title: `${money(owedNow)} still to come from the customer`,
        body: `Take it before the phone goes, or hand it back with ${money(owedNow)} still owing on the ticket.`,
        confirmLabel: `Hand it back, ${money(owedNow)} owing`,
        cancelLabel: 'Not yet',
        tone: 'warning',
      });
      if (!agreed) return;
    }
    try {
      await api.post(`/repairs/${id}/collect`, {
        charged: chargeNow,
        // What it cost the shop, saved in the same breath as what it was
        // charged: this is the moment the profit on the job becomes real.
        outsideCost: outsideCostValue,
        /* What was actually handed over now — nothing if nothing was — and
           how: the account pill puts the *rest* on the account, so money
           typed beside it is cash across the counter, as it always was. */
        payments: takeNow > 0 ? [{ currency: 'USD', amount: takeNow, method: onAccount ? 'cash' : tender }] : [],
        /* And the rest onto the customer's account, when that is the arrangement. */
        onAccount: onAccount && owedNow > 0,
      });
      toast(
        owedNow > 0
          ? onAccount
            ? `Handed back — ${money(owedNow)} put on the account`
            : `Handed back — ${money(owedNow)} still to come`
          : 'Handed back',
      );
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not collect it', 'error');
    }
  }

  /*
   * Put the money right. The till moves by the difference, on the server —
   * a payment corrected from $60 to $50 is $10 that was never in the drawer.
   */
  async function saveMoney() {
    try {
      await api.patch(`/repairs/${id}`, {
        charged: detail?.ticket.under_warranty === 1 ? 0 : Number(charged) || 0,
        paidUsd: Number(fixPaidUsd) || 0,
        paidLbp: Number(fixPaidLbp) || 0,
      });
      toast('Corrected');
      setFixing(false);
      await load();
      onChanged();
    } catch (err) {
      toast(err.response?.data?.error || 'Could not correct that', 'error');
    }
  }

  if (!detail) {
    return (
      <Modal open onClose={onClose} title="Repair" size="lg">
        <Skeleton className="h-64" />
      </Modal>
    );
  }

  const { ticket, parts, events, partsTotal, outstanding } = detail;
  const closed = ['collected', 'cancelled'].includes(ticket.status);
  /* The card and Whish part of what was paid, named — the cash needs no name. */
  const howPaid = paidHow(detail.payments, rate);
  const paid =
    Number(ticket.paid_usd || 0) > 0 ||
    Number(ticket.paid_lbp || 0) > 0 ||
    Number(ticket.on_account_usd || 0) > 0;
  /* What the parts fitted cost the shop — the price they went out at is a
     different figure, and it is the cost that decides what the job makes. */
  const partsCost = parts.reduce((sum, p) => sum + (Number(p.cost) || 0) * p.quantity, 0);
  const agreed = ticket.under_warranty === 1 ? 0 : Number(charged) || 0;
  const makes = Math.round((agreed - partsCost - outsideCostValue) * 100) / 100;
  /* The money as the counter sees it: taken now, still to come, and the charge that makes. */
  const paidSoFar =
    Number(ticket.paid_usd || 0) +
    (rate > 0 ? Number(ticket.paid_lbp || 0) / rate : 0) +
    Number(ticket.on_account_usd || 0);
  const takeNow = Math.max(0, Number(payNow) || 0);
  const owedFollowing = Math.round(Math.max(0, outstanding - takeNow) * 100) / 100;
  const owedShown = stillTouched ? stillOwed : owedFollowing > 0 ? String(owedFollowing) : '';
  const owedNow = Math.max(0, Number(owedShown) || 0);
  const chargeNow =
    ticket.under_warranty === 1 ? 0 : Math.round((paidSoFar + takeNow + owedNow) * 100) / 100;
  figures.current = { chargeNow, takeNow, owedNow };
  const costDirty = outsideCostValue !== Math.round((Number(ticket.outside_cost) || 0) * 100) / 100;

  return (
    <Modal open onClose={onClose} title={ticket.ticket_number} subtitle={ticket.device} size="full">
      <div className="grid grid-cols-2 gap-5">
        <div className="space-y-4">
          {/*
            * Whose phone, which phone, what is wrong: the facts the slip is
            * printed from, and the ones most often typed wrong at the counter.
            * Editable, on a closed job too — see EditTicketModal.
            */}
          <Card className="p-4" data-repair-facts>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 text-sm">
                <p className="font-medium text-slate-900">
                  {ticket.customer_name}
                  {ticket.customer_phone ? (
                    <span className="font-normal text-slate-500"> · {ticket.customer_phone}</span>
                  ) : null}
                  {ticket.customer_id ? (
                    <Link
                      to={`/admin/customers?id=${ticket.customer_id}`}
                      className="ml-2 text-xs font-medium text-brand-700 hover:underline"
                    >
                      account
                    </Link>
                  ) : null}
                </p>
                <p className="text-slate-700">
                  {ticket.device}
                  {ticket.imei ? <span className="font-mono text-xs text-slate-500"> · {ticket.imei}</span> : null}
                </p>
                <p className="text-slate-600">{ticket.fault}</p>
              </div>
              <Button size="sm" variant="secondary" onClick={() => setEditing(true)} data-repair-edit-open>
                <Pencil size={13} /> Edit
              </Button>
            </div>
          </Card>

          {/*
            * Always offered, including on a job that has been paid for and
            * handed back. Money and progress are separate facts now, and a
            * phone that comes straight back through the door on Friday needs
            * to go back on the bench rather than stay frozen at "collected".
            */}
          <div>
            <p className="mb-1.5 text-sm text-slate-600">
              {closed ? 'Put it back on the bench' : 'Where it is up to'}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {FLOW.map((s) => (
                <button
                  key={s}
                  onClick={() => move(s)}
                  className={cx(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition',
                    ticket.status === s
                      ? 'bg-brand-600 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200',
                  )}
                >
                  {STATUS_LABEL[s]}
                </button>
              ))}
              {ticket.status !== 'cancelled' && (
                <button
                  onClick={() => move('cancelled')}
                  className="rounded-lg px-2.5 py-1 text-xs font-medium text-red-600 transition hover:bg-red-50"
                >
                  Cancel job
                </button>
              )}
            </div>
            {closed && (
              <p className="mt-1.5 text-xs text-slate-400">
                {ticket.status === 'collected' ? 'Handed back' : 'Cancelled'}
                {paid ? ' · what was paid stays paid' : ''}.
              </p>
            )}
          </div>

          <Card className="p-4">
            <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">Parts fitted</p>
            {parts.length === 0 ? (
              <p className="text-sm text-slate-400">Nothing fitted yet.</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {parts.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-2">
                    <span className="text-slate-700">
                      {p.quantity > 1 ? `${p.quantity}× ` : ''}
                      {p.name}
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="tnum text-slate-600">{money(p.price * p.quantity)}</span>
                      {!closed && (
                        <button
                          onClick={async () => {
                            await api.delete(`/repairs/parts/${p.id}`);
                            await load();
                            onChanged();
                          }}
                          aria-label={`Remove ${p.name}`}
                          className="rounded p-0.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </span>
                  </li>
                ))}
                <li className="flex justify-between border-t border-slate-100 pt-1 font-semibold">
                  <span>Total</span>
                  <span className="tnum">{money(partsTotal)}</span>
                </li>
              </ul>
            )}

            {!closed && (
              <div className="mt-3 flex gap-2">
                <Select value={partId} onChange={(e) => setPartId(e.target.value)} aria-label="Part to fit">
                  <option value="">Fit a part…</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.stock} left
                    </option>
                  ))}
                </Select>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={partQty}
                  onChange={(e) => setPartQty(e.target.value)}
                  aria-label="How many"
                  title="How many to fit"
                  className="tnum h-10 w-16 rounded-lg bg-white px-2 text-center text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                />
                <Button size="sm" onClick={fitPart} disabled={!partId || !(Number(partQty) >= 1)}>
                  <Plus size={14} /> Fit{Number(partQty) > 1 ? ` ${Math.round(Number(partQty))}` : ''}
                </Button>
              </div>
            )}
          </Card>

          {!closed && (
            <Card className="p-4">
              <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">
                The money
              </p>
              {ticket.under_warranty === 1 && (
                <p className="mb-2 rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-800">
                  Under warranty — collect at nothing to pay.
                </p>
              )}
              {ticket.under_warranty === 1 ? (
                <Button onClick={collect}>Hand it back</Button>
              ) : (
                <>
                  {/*
                    * Two figures the counter knows, and the charge worked out
                    * from them. Most customers pay on drop-off; the rest pay
                    * on pick-up, or partly, and what is left is written down
                    * here so that handing the phone back can say so.
                    */}
                  <TenderPills ticket={ticket} tender={tender} onChange={setTender} />
                  <div className="flex gap-2">
                    <Input
                      label={onAccount ? 'Put on the account now' : 'Take money now'}
                      type="number"
                      step="0.01"
                      min="0"
                      value={payNow}
                      onChange={(e) => {
                        setPayNow(e.target.value);
                        if (missing === 'received') setMissing(null);
                      }}
                      error={missing === 'received' ? 'Enter what was received — 0 if nothing yet' : undefined}
                      hint={
                        onAccount
                          ? 'Goes on their balance; the phone stays on the bench'
                          : tender === 'whish'
                            ? 'On Whish — the phone stays on the bench'
                            : tender === 'card'
                              ? 'By card — the phone stays on the bench'
                              : 'The phone stays on the bench'
                      }
                    />
                    <div className="flex items-start pt-6">
                      <Button variant="secondary" onClick={takePayment} disabled={!(takeNow > 0)}>
                        {onAccount ? 'On account' : 'Take it'}
                      </Button>
                    </div>
                  </div>
                  <Input
                    className="mt-3"
                    label="Still to come from the customer"
                    type="number"
                    step="0.01"
                    min="0"
                    value={owedShown}
                    onChange={(e) => {
                      setStillTouched(true);
                      setStillOwed(e.target.value);
                    }}
                    hint="What they will still owe after this — 0 when the job is paid off"
                  />
                  <div className="mt-3 flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
                    <p className="tnum text-sm text-slate-600">
                      Charge for the job <span className="font-semibold text-slate-900">{money(chargeNow)}</span>
                      {owedNow > 0 && (
                        <span className={onAccount ? 'text-brand-700' : 'text-amber-700'}>
                          {' '}· {money(owedNow)} {onAccount ? 'onto the account' : 'still to come'}
                        </span>
                      )}
                    </p>
                    <Button onClick={collect}>Hand it back</Button>
                  </div>
                  {paid && (
                    <p className="tnum mt-2 text-sm text-slate-600">
                      Paid so far {money(ticket.paid_usd)}
                      {ticket.paid_lbp > 0 ? ` + ${Number(ticket.paid_lbp).toLocaleString('en-US')} LL` : ''}
                      {howPaid ? <span className="text-slate-500"> ({howPaid})</span> : null}
                      {Number(ticket.on_account_usd) > 0
                        ? ` + ${money(ticket.on_account_usd)} on the account`
                        : ''}
                      {outstanding > 0 ? (
                        <span className="text-amber-700"> · {money(outstanding)} still to pay</span>
                      ) : (
                        <span className="text-brand-700"> · nothing left to pay</span>
                      )}
                      {' · '}
                      <button
                        type="button"
                        onClick={() => setFixing((f) => !f)}
                        className="text-xs font-medium text-brand-700 underline-offset-2 hover:underline"
                      >
                        {fixing ? 'Leave it' : 'Correct it'}
                      </button>
                    </p>
                  )}
                  {paid && fixing && (
                  <div className="mt-2 flex flex-wrap items-end gap-2" data-repair-correct>
                    <Input
                      label="Paid in dollars"
                      type="number"
                      step="0.01"
                      min="0"
                      value={fixPaidUsd}
                      onChange={(e) => setFixPaidUsd(e.target.value)}
                    />
                    <Input
                      label="Paid in pounds"
                      type="number"
                      step="1000"
                      min="0"
                      value={fixPaidLbp}
                      onChange={(e) => setFixPaidLbp(e.target.value)}
                    />
                    <Button variant="secondary" onClick={saveMoney}>
                      Save the correction
                    </Button>
                    <p className="basis-full text-xs text-slate-500">
                      The cashbox moves by the difference.
                    </p>
                  </div>
                  )}
                </>
              )}
              <p className="mt-1.5 text-xs text-slate-500">
                {ticket.under_warranty === 1 ? 'Nothing to take.' : TENDER_NOTE[tender]}
              </p>
            </Card>
          )}

          {/*
            * What the job cost the shop, beyond the parts off its own shelf.
            *
            * Most of this bench's work is not done at this bench: the phone
            * goes to a technician across the road, or a screen is bought in
            * for the one job and never enters stock. Without a place to write
            * that down, a job charged at $50 that cost $30 to have done was $50
            * of profit — on this screen, on the register's profit bar, and in
            * the month's report. Editable after the phone has gone home too,
            * because that is when the bill usually turns up.
            */}
          {ticket.status === 'collected' && (
            <Card className="p-4">
              <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">
                The money
              </p>
              {/*
                * The phone has gone home and the figures are on the record —
                * which is exactly when somebody notices they were typed wrong.
                * Editable here, and the cashbox follows.
                */}
              {ticket.under_warranty === 1 ? (
                <p className="text-sm text-slate-600">Under warranty — charged nothing.</p>
              ) : (
                <Input
                  label="Charged for the job"
                  type="number"
                  step="0.01"
                  min="0"
                  value={charged}
                  onChange={(e) => setCharged(e.target.value)}
                />
              )}
                  <div className="mt-3 flex flex-wrap items-end gap-2" data-repair-correct>
                    <Input
                      label="Paid in dollars"
                      type="number"
                      step="0.01"
                      min="0"
                      value={fixPaidUsd}
                      onChange={(e) => setFixPaidUsd(e.target.value)}
                    />
                    <Input
                      label="Paid in pounds"
                      type="number"
                      step="1000"
                      min="0"
                      value={fixPaidLbp}
                      onChange={(e) => setFixPaidLbp(e.target.value)}
                    />
                    <Button variant="secondary" onClick={saveMoney}>
                      Save the correction
                    </Button>
                    <p className="basis-full text-xs text-slate-500">
                      The cashbox moves by the difference.
                    </p>
                  </div>
                  {outstanding > 0 && ticket.under_warranty !== 1 && (
                    <div className="mt-3 border-t border-slate-100 pt-3">
                      <TenderPills ticket={ticket} tender={tender} onChange={setTender} />
                      <div className="flex items-end gap-2">
                        <Input
                          label={onAccount ? 'Put on the account now' : 'Take money now'}
                          type="number"
                          step="0.01"
                          min="0"
                          value={payNow}
                          onChange={(e) => setPayNow(e.target.value)}
                          hint={`${money(outstanding)} still to come from the customer`}
                        />
                        <div className="pb-6">
                          <Button variant="secondary" onClick={takePayment} disabled={!(takeNow > 0)}>
                            {onAccount ? 'On account' : 'Take it'}
                          </Button>
                        </div>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">{TENDER_NOTE[tender]}</p>
                    </div>
                  )}
            </Card>
          )}

          <Card className="p-4" data-repair-cost>
            <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">
              What it cost you
            </p>
            <div className="flex gap-2">
              <Input
                label="Paid outside for this repair"
                name="outsideCost"
                type="number"
                step="0.01"
                min="0"
                value={outsideCost}
                onChange={(e) => {
                  setOutsideCost(e.target.value);
                  if (missing === 'cost') setMissing(null);
                }}
                placeholder="0.00"
                error={missing === 'cost' ? 'Say what it cost you outside — 0 if nothing' : undefined}
                hint="A technician's fee, or a part bought in for this job. Needed before handing back; 0 if nothing."
              />
              <div className="flex items-start pt-6">
                <Button variant="secondary" onClick={saveCost} disabled={!costDirty}>
                  Save
                </Button>
              </div>
            </div>
            {agreed > 0 && (
              <p className="tnum text-sm text-slate-600" data-repair-makes>
                {makes < 0 ? 'Loses' : 'Makes'}{' '}
                <span className={cx('font-semibold', makes < 0 ? 'text-red-600' : 'text-brand-700')}>
                  {money(Math.abs(makes))}
                </span>
                <span className="text-slate-400">
                  {' '}
                  · {money(agreed)} charged
                  {partsCost > 0 ? ` less ${money(partsCost)} of parts` : ''}
                  {outsideCostValue > 0 ? ` less ${money(outsideCostValue)} paid outside` : ''}
                </span>
              </p>
            )}
          </Card>

          <Card className="p-4">
            <p className="mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase">History</p>
            <ul className="space-y-1.5 text-sm">
              {events.map((e) => (
                <li key={e.id} className="flex gap-2">
                  <span className="w-28 shrink-0 text-xs text-slate-400">
                    {whenShort(e.created_at)}
                  </span>
                  <span className="text-slate-700">
                    {EVENT_LABEL[e.status] || e.status}
                    {e.note ? ` — ${e.note}` : ''}
                    {e.user_name ? <span className="text-slate-400"> · {e.user_name}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          </Card>

          {ticket.passcode_enc && (
            <div>
              {passcode === null ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    try {
                      const r = await api.get(`/repairs/${id}/passcode`);
                      setPasscode(r.data.passcode ?? '—');
                    } catch {
                      toast('Only an admin can read the passcode', 'error');
                    }
                  }}
                >
                  <Eye size={14} /> Show passcode
                </Button>
              ) : (
                <p className="font-mono text-sm text-slate-800">Passcode: {passcode}</p>
              )}
            </div>
          )}
        </div>

        <div className="space-y-2">
          <RepairSlip detail={detail} />
          {/*
            * Sending it again is most useful here rather than at intake: this
            * is the screen open when the phone becomes ready to collect, and
            * the message carries the status.
            */}
          <div className="flex justify-center gap-2">
            <PrintSlipButton />
            <WhatsAppButton path={`/repairs/${detail.ticket.id}/whatsapp`} label="WhatsApp" size="sm" />
          </div>
        </div>
      </div>
      {editing && (
        <EditTicketModal
          ticket={ticket}
          onClose={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await load();
            onChanged();
          }}
        />
      )}
    </Modal>
  );
}

/**
 * What the job comes to, and how much of it is still to come.
 *
 * The figure a shop reads down a list for: which phones on the bench are paid
 * for, and which will be a conversation at pick-up.
 */
function AmountCell({ ticket: t, rate }) {
  const agreed = t.under_warranty === 1 ? 0 : Number(t.charged ?? t.quoted ?? 0) || 0;
  const paid =
    Number(t.paid_usd || 0) +
    (rate > 0 ? Number(t.paid_lbp || 0) / rate : 0) +
    Number(t.on_account_usd || 0);
  const owed = Math.round(Math.max(0, agreed - paid) * 100) / 100;
  if (t.under_warranty === 1 || (!agreed && !paid)) return <span className="text-slate-400">—</span>;
  return (
    <>
      <span className="text-slate-800">{money(agreed || paid)}</span>
      <span className={cx('block text-xs', owed > 0 ? 'text-amber-700' : 'text-brand-700')}>
        {owed > 0 ? `${money(owed)} to come` : 'paid'}
      </span>
    </>
  );
}

export default function Repairs() {
  const { rate } = useSettings();
  /* Which shop each phone is at — only worth a column when there is more than one. */
  const { total: branchCount, branches } = useBranch();
  const severalBranches = branchCount > 1;
  /* One shop's bench, or every shop's — '' is all of them. */
  const [branchPick, setBranchPick] = useState('');
  /*
   * Arrived pointing at one ticket — from a customer's account, say, which now
   * lists the phones they have left here. A link that lands on a filtered board
   * and leaves you to find the ticket you clicked is not a link, so the search
   * is filled in and the board is opened at everything rather than at whatever
   * happens to be on the bench today.
   */
  const [params] = useSearchParams();
  const asked = params.get('q') || '';

  const [tickets, setTickets] = useState(null);
  const [filter, setFilter] = useState(asked ? '' : 'open');
  const [intake, setIntake] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [profit, setProfit] = useState(null);
  /*
   * A device left in March is still a device the shop had, and until now the
   * only way to it was a status nobody remembered choosing.
   */
  const history = useHistoryFilter(asked ? 'all' : 'month', asked);
  const q = history.term;

  /*
   * The period goes to the server, not to a filter over what it sent back.
   *
   * The list is capped at the newest two hundred. Narrowing *those* by date
   * meant asking for March and being shown however much of March fell inside
   * the most recent two hundred tickets — with nothing on screen to say the
   * rest had been left out.
   */
  const { from, to } = history.range;

  const load = useCallback(async () => {
    const where = branchPick ? { branchId: branchPick } : { branch: 'all' };
    const params = {
      status: filter || undefined,
      q: q || undefined,
      from: from || undefined,
      to: to || undefined,
      ...where,
    };
    const [list, earned] = await Promise.all([
      api.get('/repairs', { params }),
      // The owner's figure. A cashier has no `reports` permission and simply
      // does not get one, which is not an error worth showing them.
      api
        .get('/repairs/profit', { params: { from: from || undefined, to: to || undefined, ...where } })
        .catch(() => null),
    ]);
    setTickets(list.data.tickets);
    setProfit(earned?.data ?? null);
  }, [filter, q, from, to, branchPick]);

  useEffect(() => {
    load();
  }, [load]);

  const shown = tickets || [];

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Repairs"
        subtitle="Devices in the shop, and what is happening to them"
        actions={
          <Button onClick={() => setIntake(true)}>
            <Plus size={16} /> Take a device in
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <HistoryFilter
          filter={history}
          label="Search repairs"
          placeholder="Ticket number, name, phone or IMEI…"
        >
          <div className="w-44">
            <Select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Status filter">
              <option value="open">On the bench</option>
              <option value="">Every ticket</option>
              {Object.entries(STATUS_LABEL).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          {severalBranches && (
            <div className="w-44">
              <Select value={branchPick} onChange={(e) => setBranchPick(e.target.value)} aria-label="Branch filter">
                <option value="">All branches</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </HistoryFilter>

        {/*
          * What the bench made over whatever period is on screen.
          *
          * Two figures, because a repair takes money and finishes on two
          * different days: profit belongs to the day the phone went home, and
          * the drawer was filled on the day it was paid. Reporting one number
          * would have to be wrong about one of them.
          */}
        {profit && (
          <Card className="mb-4 flex flex-wrap items-end gap-x-8 gap-y-3 px-5 py-4">
            <div>
              <p className="text-xs text-slate-500">Profit on jobs handed back</p>
              <Peek storageKey="pos_peek_repairs" label="Show the profit">
                <p
                  className={cx(
                    'tnum text-2xl font-semibold',
                    profit.profit < 0 ? 'text-red-600' : 'text-slate-900',
                  )}
                >
                  {money(profit.profit)}
                </p>
              </Peek>
              <p className="mt-0.5 text-xs text-slate-400">
                {money(profit.revenue)} charged less {money(profit.partsCost)} of parts
                {profit.outsideCost > 0 ? ` and ${money(profit.outsideCost)} paid outside` : ''} ·{' '}
                {profit.jobs} {profit.jobs === 1 ? 'job' : 'jobs'}
              </p>
            </div>

            <div>
              <p className="text-xs text-slate-500">Money taken</p>
              <p className="tnum text-2xl font-semibold text-slate-700">{money(profit.taken.total)}</p>
              <p className="mt-0.5 text-xs text-slate-400">
                across {profit.taken.jobs} {profit.taken.jobs === 1 ? 'job' : 'jobs'}
                {profit.taken.lbp > 0 &&
                  ` · ${Number(profit.taken.lbp).toLocaleString('en-US')} LL of it in pounds`}
              </p>
            </div>

            {/*
              * Said plainly rather than folded into the figure. A warranty job
              * is charged nothing and its parts cost real money, so it shows as
              * a loss — which is what a warranty is, and hiding it would hide
              * the cost of the promise.
              */}
            {profit.warrantyJobs > 0 && (
              <p className="text-xs text-slate-500">
                {profit.warrantyJobs} under warranty, charged nothing
              </p>
            )}
            {profit.unknownCostParts > 0 && (
              <p className="text-xs text-amber-700">
                {profit.unknownCostParts} {profit.unknownCostParts === 1 ? 'part has' : 'parts have'}{' '}
                no cost recorded, so the profit is flattered by whatever they cost
              </p>
            )}

            {/* The same figure cut into days, weeks or months, and printable. */}
            <Link
              to="/admin/repairs/profit"
              className="ml-auto text-sm font-medium text-brand-700 hover:underline"
            >
              Daily, weekly and monthly report
            </Link>
          </Card>
        )}

        {!tickets ? (
          <Skeleton className="h-64" />
        ) : shown.length === 0 ? (
          <EmptyState
            icon={Wrench}
            title="Nothing on the bench"
            description="Take a device in and it appears here until it is collected."
          />
        ) : (
          <Card className="overflow-hidden">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-2 font-medium">Ticket</th>
                  <th className="hidden px-3 py-2 font-medium sm:table-cell">Taken in</th>
                  <th className="px-3 py-2 font-medium">Device</th>
                  <th className="hidden px-3 py-2 font-medium sm:table-cell">Customer</th>
                  <th className="hidden px-3 py-2 font-medium md:table-cell">Fault</th>
                  {severalBranches && <th className="px-3 py-2 font-medium">Branch</th>}
                  <th className="px-3 py-2 text-right font-medium">Amount</th>
                  <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">Parts</th>
                  <th className="px-5 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {shown.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => setOpenId(t.id)}
                    className="cursor-pointer transition hover:bg-slate-50"
                  >
                    <td className="px-5 py-2.5 font-mono text-xs text-slate-700">
                      {t.ticket_number}
                      {t.under_warranty === 1 && (
                        <span className="ml-1.5 rounded bg-brand-50 px-1 py-0.5 text-[10px] font-medium text-brand-700">
                          warranty
                        </span>
                      )}
                    </td>
                    <td className="tnum hidden px-3 py-2.5 text-slate-600 sm:table-cell">
                      {onDate(t.created_at)}
                    </td>
                    <td className="px-3 py-2.5 text-slate-800">
                      {t.device}
                      <span className="block text-xs text-slate-400 sm:hidden">
                        {onDate(t.created_at)} · {t.customer_name}
                      </span>
                    </td>
                    <td className="hidden px-3 py-2.5 text-slate-600 sm:table-cell">
                      {t.customer_name}
                      {t.customer_phone && (
                        <span className="block text-xs text-slate-400">{t.customer_phone}</span>
                      )}
                    </td>
                    <td className="hidden max-w-[16rem] truncate px-3 py-2.5 text-slate-500 md:table-cell">{t.fault}</td>
                    {severalBranches && (
                      <td className="px-3 py-2.5">
                        <span
                          className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600"
                          title={t.branch_name || ''}
                        >
                          {t.branch_code || t.branch_name || '—'}
                        </span>
                      </td>
                    )}
                    <td className="tnum px-3 py-2.5 text-right">
                      <AmountCell ticket={t} rate={rate} />
                    </td>
                    <td className="tnum hidden px-3 py-2.5 text-right text-slate-600 sm:table-cell">
                      {t.part_count ? money(t.parts_total) : '—'}
                    </td>
                    <td className="px-5 py-2.5">
                      <span
                        className={cx(
                          'rounded-full px-2 py-0.5 text-xs font-medium',
                          STATUS_STYLE[t.status],
                        )}
                      >
                        {STATUS_LABEL[t.status]}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </div>

      {intake && (
        <IntakeModal
          onClose={() => setIntake(false)}
          onSaved={(id) => {
            setIntake(false);
            setOpenId(id);
            load();
          }}
        />
      )}

      {openId && <TicketModal id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}
