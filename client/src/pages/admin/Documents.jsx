import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { isoDay } from '../../lib/when';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Ban,
  Check,
  ClipboardList,
  FileDown,
  FileText,
  History,
  LayoutGrid,
  PackageMinus,
  Pencil,
  Plus,
  Printer,
  Receipt,
  Tag,
  Trash2,
  TrendingUp,
  Truck,
  Undo2,
} from 'lucide-react';
import api from '../../api';
import { useLive } from '../../lib/live';
import PageHeader from '../../components/PageHeader';
import Letterhead from '../../components/Letterhead';
import { useSettings, lbp } from '../../context/SettingsContext';
import { useAuth } from '../../context/AuthContext';
import { useConfirm } from '../../components/ConfirmProvider';
import ProductLineSearch, { AddFreeTextButton } from '../../components/ProductLineSearch';
import HistoryFilter from '../../components/HistoryFilter';
import { useHistoryFilter } from '../../lib/history';
import { useRevalidate } from '../../lib/revalidate';
import { clearDraft, readDraft, useDraft } from '../../lib/draft';
import ProductQuickCreate from '../../components/ProductQuickCreate';
import ProductQuickEdit from '../../components/ProductQuickEdit';
import ImeiFields from '../../components/ImeiFields';
import ReturnHandsets from '../../components/ReturnHandsets';
import { parseImeis, unitKindOf } from '../../lib/imei';

/**
 * The numbers on a document line, under its description.
 *
 * A delivery names what arrived, an invoice names what left, a return names
 * what came or went back — and the paper has to say so, because the number
 * is what the customer's warranty and the supplier's credit note both turn
 * on. One per row; a dual-SIM's pair on one row.
 */
function LineNumbers({ item }) {
  const handsets = parseImeis(item.imeis);
  if (handsets.length === 0) return null;
  const label = item.unit_kind === 'serial' ? 'SN' : 'IMEI';
  return (
    <ul className="mt-0.5 space-y-0.5" data-line-numbers>
      {handsets.map((h, i) => (
        <li key={`${h.imei}-${i}`} className="tnum font-mono text-[11px] text-slate-500">
          {label} {h.imei}
          {h.imei2 ? ` · ${h.imei2}` : ''}
        </li>
      ))}
    </ul>
  );
}
import PartyQuickCreate from '../../components/PartyQuickCreate';
import PartyCombobox from '../../components/PartyCombobox';
import { A4, usePageSize, usePrintClass } from '../../lib/pageSize';
import { pdfError, savePdf } from '../../lib/pdf';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  ModalActions,
  ProductThumb,
  Select,
  Skeleton,
  cx,
  money,
  useToast,
} from '../../components/ui';
import WhatsAppButton from '../../components/WhatsAppButton';

/** A line's cost and what the typed price leaves on top of it. */
function LineCost({ cost, price }) {
  const unit = Number(cost) || 0;
  const sold = Number(price) || 0;
  if (unit <= 0) {
    return (
      <p data-line-cost className="mt-1 text-right text-xs text-amber-700">
        no cost recorded
      </p>
    );
  }
  const gain = Math.round((sold - unit) * 100) / 100;
  const pct = sold > 0 ? Math.round((gain / sold) * 100) : 0;
  return (
    <p
      data-line-cost
      className={cx('tnum mt-1 text-right text-xs', gain < 0 ? 'font-medium text-red-700' : 'text-slate-400')}
    >
      cost {money(unit)} · {gain < 0 ? '−' : '+'}
      {money(Math.abs(gain))}
      {sold > 0 && ` (${pct}%)`}
    </p>
  );
}

/** Each type's identity: icon, wording, and what confirming it will do. */
export const TYPE_META = {
  quotation: {
    label: 'Quotation',
    icon: FileText,
    tint: 'bg-violet-50 text-violet-700 ring-violet-200',
    active: 'bg-violet-600 text-white ring-violet-600',
    effect: 'An offer — nothing moves',
    party: 'customer',
  },
  sales_order: {
    label: 'Sales order',
    icon: ClipboardList,
    tint: 'bg-blue-50 text-blue-700 ring-blue-200',
    active: 'bg-blue-600 text-white ring-blue-600',
    effect: 'A commitment — nothing moves',
    party: 'customer',
  },
  sales_invoice: {
    label: 'Sales invoice',
    icon: Receipt,
    tint: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    active: 'bg-emerald-600 text-white ring-emerald-600',
    effect: 'Stock out, customer billed',
    party: 'customer',
  },
  purchase_invoice: {
    label: 'Purchase invoice',
    icon: Truck,
    tint: 'bg-amber-50 text-amber-700 ring-amber-200',
    active: 'bg-amber-600 text-white ring-amber-600',
    effect: 'Stock in, supplier owed',
    party: 'supplier',
  },
  /*
   * The invoices run backwards. Goods a customer brings back come onto the
   * shelf and off their account; goods sent back to a supplier leave the shelf
   * and come off what the shop owes. Raised from the invoice they undo, or on
   * their own for something that simply came through the door.
   */
  sales_return: {
    label: 'Sales return',
    icon: Undo2,
    tint: 'bg-rose-50 text-rose-700 ring-rose-200',
    active: 'bg-rose-600 text-white ring-rose-600',
    effect: 'Stock back, customer credited',
    party: 'customer',
    returns: true,
  },
  purchase_return: {
    label: 'Purchase return',
    icon: PackageMinus,
    tint: 'bg-orange-50 text-orange-700 ring-orange-200',
    active: 'bg-orange-600 text-white ring-orange-600',
    effect: 'Stock out, supplier owes you',
    party: 'supplier',
    returns: true,
  },
};

const STATUS_TONES = { draft: 'neutral', confirmed: 'good', cancelled: 'critical' };

function TypeIcon({ type, size = 16 }) {
  const Icon = TYPE_META[type]?.icon || FileText;
  return <Icon size={size} />;
}

/* ---------------------------------------------------------- create / edit */

/**
 * The same form creates a document and edits one.
 *
 * Editing keeps the type — the number already says what it is, and changing it
 * would change what the document does — so the type picker only appears when
 * creating.
 */
function DocumentForm({ existing, startAs = null, page = false, onClose, onSaved }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { rate, toLbp, taxRate } = useSettings();
  /*
   * Behind the same permission as the Profit screen and the drawer's profit
   * figure. A cashier writing a quotation for a customer should not be shown
   * the shop's margin on it — it is on screen at a counter, and the customer is
   * standing on the other side of it.
   */
  const { can } = useAuth();
  const canSeeProfit = can('reports');
  // Adding a contact is its own permission — the same one the Customers and
  // Suppliers screens sit behind. Offering a button that always 403s would be
  // worse than not offering one.
  const canAddParty = can('parties');
  const editing = !!existing;
  const doc = existing?.document;

  /*
   * What was typed here last time, if the screen was left without saving.
   *
   * Tabs are a list of places rather than live screens, so moving to another
   * one unmounts this form — and a purchase invoice with forty lines on it is
   * the single most expensive thing in this app to lose. Read once, into a ref,
   * so a re-render never reaches for it again. See lib/draft.js.
   *
   * Keyed on the document *and its kind*.
   *
   * Both halves matter. Without the id, two documents share a drawer; without
   * the kind, a half-written quotation comes back inside the next purchase
   * invoice somebody starts, carrying that customer and those lines into a
   * delivery from a supplier. That is not a hypothetical — it is what the
   * end-to-end suite found within an hour of this being written, and it is a
   * far worse failure than the lost typing this set out to fix.
   */
  const startType = doc?.doc_type || startAs || 'purchase_invoice';
  const initialDraft = useRef(readDraft(`documents:${doc?.id ?? 'new'}:${startType}`));
  const draft = initialDraft.current;

  const [docType, setDocType] = useState(draft?.docType || startType);
  const draftKey = `documents:${doc?.id ?? 'new'}:${docType}`;
  /*
   * Both lists, always.
   *
   * The same people are on both sides of the counter here: the repair shop
   * two streets over buys screens from this one and sells it the odd handset.
   * A sales invoice that could only be made out to a customer meant keeping
   * them on both lists, which is two balances for one business. So the picker
   * offers everybody, and the document remembers which list they came from.
   */
  const [customers, setCustomers] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [partyId, setPartyId] = useState(
    draft?.partyId ?? (doc?.party_id ? String(doc.party_id) : ''),
  );
  const [partyKind, setPartyKind] = useState(
    draft?.partyKind ?? doc?.party_type ?? TYPE_META[draft?.docType || startType].party,
  );
  const [products, setProducts] = useState([]);
  const [lines, setLines] = useState([]);
  const [discountPercent, setDiscountPercent] = useState(
    draft?.discountPercent ?? doc?.discount_percent ?? 0,
  );
  /*
   * Given as a percentage or as a figure — both are said at a counter, and
   * "call it a hundred" was being worked back into a percentage by hand.
   * The figure is held as typed; the server caps it at the goods.
   */
  const [discountMode, setDiscountMode] = useState(
    draft?.discountMode ?? (doc?.discount_mode === 'amount' ? 'amount' : 'percent'),
  );
  const [discountAmount, setDiscountAmount] = useState(
    draft?.discountAmount ?? (doc?.discount_mode === 'amount' ? doc.discount : ''),
  );
  /*
   * How the document is settled. `account` leaves the whole total owing; `full`
   * settles it at the counter; `part` takes something now and leaves the rest.
   * The amount is held as typed so a half-entered figure is never rounded away
   * mid-keystroke.
   */
  /*
   * How it is settled is deliberately *not* kept in the draft.
   *
   * A draft is for what is expensive to retype — the supplier, the lines, the
   * note off the delivery docket. Three toggles and a figure are not, and
   * keeping them is how a form comes back with "part paid" ticked and the
   * amount empty, which leaves Create draft greyed out with nothing on screen
   * saying why. Cheap to redo, and the wrong thing to guess at.
   */
  const [settleAs, setSettleAs] = useState(() => {
    if (!doc || !doc.paid_total) return 'account';
    return doc.outstanding <= 0 ? 'full' : 'part';
  });
  const [payMethod, setPayMethod] = useState(doc?.payment_method || 'cash');
  const [payCurrency, setPayCurrency] = useState(doc?.paid_lbp > 0 ? 'LBP' : 'USD');
  const [payAmount, setPayAmount] = useState(() => {
    if (!doc?.paid_total) return '';
    return String(doc.paid_lbp > 0 ? doc.paid_lbp : doc.paid_usd);
  });
  const [notes, setNotes] = useState(draft?.notes ?? doc?.notes ?? '');
  /* The date on the paper: today, or whichever day the owner says. */
  const [issueDate, setIssueDate] = useState(draft?.issueDate ?? doc?.issue_date ?? isoDay());
  /*
   * What the invoice costs or charges beyond its lines — shipping, customs, a
   * commission. Each row says whether it is on this invoice (in the total, to
   * the party) or paid separately by the shop (an expense written on confirm).
   * On a delivery both kinds are spread into the unit cost of the goods.
   */
  const [charges, setCharges] = useState(
    () =>
      draft?.charges ??
      (existing?.charges || []).map((c, i) => ({
        key: `c${i}`,
        kind: c.kind,
        label: c.label,
        amount: String(c.amount_usd),
        billed: !!c.billed,
        paidWith: c.paid_with || 'cash',
        payee: c.payee || '',
      })),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [quickCreate, setQuickCreate] = useState(null);
  /* The product being corrected from the line it is wrong on, if any. */
  const [editingProduct, setEditingProduct] = useState(null);
  const [newParty, setNewParty] = useState(false);
  /*
   * What this customer was charged last time, product by product.
   *
   * A shop here does not have one price for a thing — it has a price for the
   * public and a price it quoted this man in March, and going back on the
   * second is how a regular stops being one. Asked once when the customer is
   * picked rather than once per line, and only for the documents that sell:
   * what a shop *pays* is on the purchase side and lives with the costs.
   */
  const [lastPrices, setLastPrices] = useState({});

  /*
   * Whether this document is priced for the trade.
   *
   * The same fact as the switch on the register: a shop here has a price for
   * the public and a price for the man who runs the repair place two streets
   * over, and which one applies is a fact about the customer rather than about
   * any one line. A quotation to another shop is priced trade all the way
   * down, and retyping every line by hand is how a figure gets missed.
   *
   * Only for what the shop sells. A purchase invoice is already priced at what
   * the shop *pays*, and a trade price on it would be two answers to the same
   * question.
   */
  const [trade, setTrade] = useState(Boolean(draft?.trade));

  const meta = TYPE_META[docType];
  const partyType = meta.party;
  const isReturn = Boolean(meta.returns);
  /* Settled at the counter, one way or the other: invoices and returns both. */
  const isInvoice = docType.endsWith('invoice') || isReturn;
  /* Priced for the customer's side of the counter, returns included. */
  const sells = partyType === 'customer';
  /*
   * Which figure off the product a new line starts at.
   *
   * `wholesale_price` is null for most of a catalogue, and the reads below all
   * fall back to `price` — which is the behaviour that matters: switching a
   * document to trade must not price everything without a trade price at zero.
   */
  const priceField = !sells ? 'cost' : trade ? 'wholesale_price' : 'price';

  const loadProducts = useCallback(
    () => api.get('/products').then((res) => setProducts(res.data.products.filter((p) => p.active))),
    [],
  );

  useEffect(() => {
    loadProducts();
  }, [loadProducts]);

  /* Picking a different type means a different side of the counter. */
  const lastPartyType = useRef(partyType);
  useEffect(() => {
    if (lastPartyType.current !== partyType) {
      lastPartyType.current = partyType;
      setPartyId('');
      setPartyKind(partyType);
    }
  }, [partyType]);

  useEffect(() => {
    api.get('/customers').then((res) => setCustomers(res.data.parties));
    api.get('/suppliers').then((res) => setSuppliers(res.data.parties));
  }, []);

  /*
   * Lines carry the whole product so the row can show its thumbnail, but the
   * saved document only stores an id — so they are rebuilt once the catalogue
   * has loaded. A product archived since is kept as a free-text line rather
   * than dropped, which would silently change the document.
   */
  /*
   * Seeded once, not on every change to the catalogue.
   *
   * It used to re-run whenever `products` changed, which is every time a
   * product is created from inside the document — so on an invoice being
   * *edited*, adding a product threw away every line added in this sitting and
   * put the saved ones back. Running once fixes that as well as leaving a
   * restored draft alone.
   */
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (seeded || products.length === 0) return;

    /*
     * A draft wins over what is on the server, because it is what this person
     * typed and has not saved. Lines are held as a product *id* rather than the
     * product itself: a catalogue row now carries its picture as a data URI,
     * and forty of those is a megabyte of session storage written on a timer.
     */
    if (draft?.lines) {
      setSeeded(true);
      setLines(
        draft.lines.map((l) => ({
          ...l,
          product: l.productId ? products.find((p) => p.id === l.productId) || null : null,
        })),
      );
      return;
    }

    if (!editing) {
      setSeeded(true);
      return;
    }

    setSeeded(true);
    setLines(
      existing.items.map((item, i) => {
        const product = products.find((p) => p.id === item.product_id) || null;
        return {
          key: `e${item.id ?? i}`,
          product,
          name: item.name,
          quantity: String(item.quantity),
          price: String(item.price),
          /*
           * The numbers already typed against this line.
           *
           * Left out, and every edit of a delivery wiped them: the form loaded
           * without them, saved without them, and the confirm afterwards said
           * "1 on the line but 0 IMEIs given" about handsets the shop had
           * entered and could see on the document a minute earlier.
           */
          imeis: item.imeis || '',
        };
      }),
    );
  }, [editing, existing, products, seeded, draft]);

  /*
   * Changing the kind of a new document leaves nothing behind under the old one.
   *
   * The lines on screen follow the change — the same products, priced the other
   * way round — so the draft moves with them. Left alone, the abandoned key
   * would sit there waiting to reappear the next time somebody started a
   * document of the kind they changed away from.
   */
  const lastType = useRef(docType);
  useEffect(() => {
    if (lastType.current === docType) return;
    if (!editing) clearDraft(`documents:new:${lastType.current}`);
    lastType.current = docType;
  }, [docType, editing]);

  /*
   * And kept up to date from then on.
   *
   * Held back until the lines have been seeded: an empty form saved over the
   * draft it is about to restore would turn this into a way of losing work.
   */
  const discardDraft = useDraft(
    draftKey,
    {
      docType,
      partyId,
      partyKind,
      discountPercent,
      discountMode,
      discountAmount,
      notes,
      issueDate,
      trade,
      charges,
      lines: lines.map((l) => ({
        key: l.key,
        productId: l.product?.id ?? null,
        name: l.name,
        quantity: l.quantity,
        price: l.price,
        imeis: l.imeis ?? null,
      })),
    },
    { active: seeded },
  );

  /*
   * What this customer paid last time, fetched when they are picked.
   *
   * Nothing is applied automatically — the shop may well have put its prices
   * up since, and quietly re-pricing a line to a figure from March would be
   * worse than not knowing. It is shown beside the price, with one tap to use
   * it, which is the decision the person writing the invoice is actually
   * making.
   */
  useEffect(() => {
    if (!sells || partyKind !== 'customer' || !partyId) {
      setLastPrices({});
      return;
    }
    let live = true;
    api
      .get(`/customers/${partyId}/last-prices`)
      .then((res) => live && setLastPrices(res.data.prices || {}))
      // A customer with no history is the common case, and an error here must
      // not stop an invoice being written.
      .catch(() => live && setLastPrices({}));
    return () => {
      live = false;
    };
  }, [sells, partyKind, partyId]);

  /*
   * Changing which figure the lines are priced from re-prices them — switching
   * between a cost-based and a price-based type, and switching a selling
   * document between retail and trade.
   *
   * The first run is skipped so opening an edit form does not overwrite the
   * prices the document was actually agreed at.
   */
  const lastPriceField = useRef(priceField);
  useEffect(() => {
    if (lastPriceField.current === priceField) return;
    lastPriceField.current = priceField;
    setLines((prev) =>
      prev.map((l) => (l.product ? { ...l, price: String(l.product[priceField] ?? l.product.price ?? 0) } : l)),
    );
  }, [priceField]);

  /*
   * Typing in a delivery, without the mouse.
   *
   * The loop a shop actually performs is: find the product, say how many, say
   * what it cost, find the next product. Every one of those was a click —
   * search, then reach for the quantity box, then reach for the price box,
   * then reach back to the search. Twenty lines off a supplier's note is sixty
   * reaches for a mouse that is usually behind the till roll.
   *
   * So: picking a product puts the cursor in that line's quantity with the
   * figure selected, Enter moves to the price, and Enter again comes back to
   * the search for the next one. Hands never leave the keyboard, and a barcode
   * scanner — which is a keyboard that types a number and presses Enter —
   * lands in exactly the same loop.
   */
  /* Arrived with the kind already chosen, so the tiles are a smaller thing. */
  const compactTypes = Boolean(startAs) && !editing;

  const searchRef = useRef(null);
  const formRef = useRef(null);
  const [focusLine, setFocusLine] = useState(null);

  const fieldOf = (key, field) =>
    formRef.current?.querySelector(`[data-line="${CSS.escape(key)}"][data-field="${field}"]`);

  useEffect(() => {
    if (!focusLine) return;
    const box = fieldOf(focusLine, 'quantity');
    if (box) {
      box.focus();
      /* Selected, not appended to: the line arrives saying 1 and what the shop
         is about to type is how many there really are. */
      box.select();
    }
    setFocusLine(null);
  }, [focusLine, lines.length]);

  /** Enter walks the line: quantity to price, price back to the search. */
  function onLineKey(e, key, field) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (field === 'quantity') {
      const price = fieldOf(key, 'price');
      if (price) {
        price.focus();
        price.select();
        return;
      }
    }
    searchRef.current?.focus();
  }

  function addProduct(product) {
    setLines((prev) => {
      const existing = prev.findIndex((l) => l.product?.id === product.id);
      if (existing !== -1) {
        /* Scanned twice: the count goes up, and the cursor still lands on it,
           because the next thing anybody does is correct that count. */
        setFocusLine(prev[existing].key);
        return prev.map((l, i) =>
          i === existing ? { ...l, quantity: String(Number(l.quantity || 0) + 1) } : l,
        );
      }
      const key = `p${product.id}-${Date.now()}`;
      setFocusLine(key);
      return [
        ...prev,
        {
          key,
          product,
          name: product.name,
          quantity: '1',
          price: String(product[priceField] ?? product.price ?? 0),
        },
      ];
    });
  }

  function addFreeText() {
    setLines((prev) => [
      ...prev,
      { key: `f${Date.now()}`, product: null, name: '', quantity: '1', price: '' },
    ]);
  }

  const updateLine = (key, patch) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  /*
   * Turn a product into one tracked by IMEI, from the delivery that made it
   * obvious it should be.
   *
   * This used to be a dead end. The line said "to enter IMEIs, tick Track each
   * one by IMEI on this product first", which meant abandoning a half-typed
   * invoice, finding the product in the catalogue, ticking a box and starting
   * again — for the one case that comes up constantly: a shop that has been
   * selling a handset by the count for a year, and this delivery is the one
   * they want the numbers off.
   *
   * The stock a product already has is the reason this cannot be silent. The
   * server refuses with `needsConvert` rather than zeroing a count because a
   * checkbox moved, so the shop is asked in the words the server used and the
   * same request goes again with its consent.
   */
  const [switchingLine, setSwitchingLine] = useState(null);

  async function trackByImei(line) {
    const product = line.product;
    setSwitchingLine(line.key);

    const attempt = (convertStock) =>
      api.put(`/products/${product.id}`, { ...product, tracks_units: true, convertStock });

    try {
      let saved;
      try {
        saved = await attempt(false);
      } catch (err) {
        const data = err.response?.data;
        if (!data?.needsConvert) throw err;

        const agreed = await confirm({
          title: `Track ${product.name} by IMEI?`,
          body: data.error,
          confirmLabel: 'Clear the count and track by IMEI',
          cancelLabel: 'Leave it counted',
        });
        if (!agreed) return;
        saved = await attempt(true);
      }

      /*
       * Put the new product on the line, not just in the catalogue behind it.
       * The IMEI box is drawn from `l.product.tracks_units`, and a line still
       * holding the old snapshot would go on saying the product is counted
       * while the catalogue says otherwise.
       */
      updateLine(line.key, { product: saved.data.product });
      loadProducts();
      toast(`${product.name} is now tracked by IMEI — type the numbers below`);
    } catch (err) {
      toast(err.response?.data?.error || 'Could not switch that product', 'error');
    } finally {
      setSwitchingLine(null);
    }
  }

  const priced = lines.map((l) => {
    const typed = Number(l.price) || 0;
    /*
     * A delivery that costs more than the last one.
     *
     * The moment to notice a supplier's price going up is while the invoice is
     * being typed, with the paper still in your hand — not at the end of the
     * month when the margin has already gone. It is a flag rather than a
     * refusal: prices do go up, and the shop still has to book the delivery in.
     */
    const was = l.product?.last_cost;
    const dearer =
      docType === 'purchase_invoice' && was != null && typed > was + 0.005 ? was : null;

    // And on the way out: what this customer was charged last time.
    const before = l.product ? lastPrices[l.product.id] : null;
    return {
      ...l,
      lineTotal: (Number(l.quantity) || 0) * typed,
      dearer,
      lastPaid: partyType === 'customer' && before ? before : null,
    };
  });
  const dearerLines = priced.filter((l) => l.dearer !== null && l.product);
  const subtotal = priced.reduce((sum, l) => sum + l.lineTotal, 0);
  const discount =
    discountMode === 'amount'
      ? Math.min(Math.max(0, Number(discountAmount) || 0), subtotal)
      : subtotal * ((Number(discountPercent) || 0) / 100);
  const tax = (subtotal - discount) * taxRate;
  /* On the invoice, to the party: after the discount and outside the tax. */
  const billedCharges = charges.filter((c) => c.billed).reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  const separateCharges = charges.filter((c) => !c.billed).reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  const total = subtotal - discount + tax + billedCharges;

  /*
   * What the shop makes on this document, while it is still being written.
   *
   * The moment to know whether a quotation is worth sending is before it is
   * sent — a discount agreed on the phone can quietly take a line below what
   * the phone cost, and finding that out at the end of the month is finding it
   * out too late.
   *
   * Costs come from the catalogue rather than from anything typed here, so
   * changing the selling price on a line moves the margin and nothing else.
   * Tax is left out of both halves: it is the government's, never the shop's,
   * and counting it as revenue would flatter every figure on this panel.
   */
  const costOf = (l) =>
    (Number(l.quantity) || 0) * (Number(l.product?.cost ?? l.cost ?? 0) || 0);
  const totalCost = priced.reduce((sum, l) => sum + costOf(l), 0);
  const revenue = subtotal - discount;
  const profit = revenue - totalCost;
  const margin = revenue > 0 ? (profit / revenue) * 100 : 0;
  /*
   * A line with no cost recorded is not a line with no cost.
   *
   * Counting it as zero would show the full price as profit, which is the one
   * wrong answer that looks like good news. So the panel says how many lines it
   * could not account for rather than quietly averaging them in.
   */
  const linesWithoutCost = priced.filter(
    (l) => l.lineTotal > 0 && !(Number(l.product?.cost ?? l.cost ?? 0) > 0),
  ).length;

  /*
   * What the payment comes to in dollars. A part payment is entered in whichever
   * currency actually changed hands, so pounds are converted here at the same
   * rate the server will use.
   */
  const partAmountUsd =
    payCurrency === 'LBP' && rate > 0 ? (Number(payAmount) || 0) / rate : Number(payAmount) || 0;
  const paidUsd = settleAs === 'account' ? 0 : settleAs === 'full' ? total : partAmountUsd;
  const outstanding = Math.max(0, total - paidUsd);
  const overpaid = paidUsd > total + 0.01;

  const linesValid =
    lines.length > 0 &&
    lines.every((l) => (l.product || l.name.trim()) && Number(l.quantity) > 0 && Number(l.price) >= 0);
  const paymentValid = settleAs !== 'part' || (partAmountUsd > 0 && !overpaid);
  const chargesValid = charges.every((c) => Number(c.amount) > 0);
  const valid = partyId && linesValid && paymentValid && chargesValid;

  async function submit(e) {
    e.preventDefault();
    setError('');
    setSaving(true);

    // Paying in full is sent as a dollar figure — the total is already in USD,
    // so converting it to pounds and back would only introduce rounding.
    const payments =
      settleAs === 'account'
        ? []
        : settleAs === 'full'
          ? [{ currency: 'USD', amount: Number(total.toFixed(2)) }]
          : [{ currency: payCurrency, amount: Number(payAmount) }];

    const payload = {
      partyId: Number(partyId),
      partyType: partyKind,
      ...(discountMode === 'amount'
        ? { discountAmount: Number(discountAmount) || 0 }
        : { discountPercent: Number(discountPercent) || 0 }),
      payments,
      paymentMethod: payments.length ? payMethod : null,
      notes: notes || null,
      issueDate: issueDate || null,
      items: lines.map((l) => ({
        productId: l.product?.id ?? null,
        name: l.product ? undefined : l.name,
        quantity: Number(l.quantity),
        price: Number(l.price),
        imeis: l.imeis || null,
      })),
      charges: charges.map((c) => ({
        kind: c.kind,
        label: c.label,
        amount: Number(c.amount),
        billed: c.billed,
        paidWith: c.billed ? null : c.paidWith,
        payee: c.billed ? null : c.payee || null,
      })),
    };

    try {
      const res = editing
        ? await api.put(`/documents/${doc.id}`, payload)
        : await api.post('/documents', { docType, ...payload });
      // Saved, so there is nothing left unsaved to come back to — and the
      // form is about to unmount, which is when the draft would be written
      // back if this were merely a delete.
      discardDraft();
      toast(`${meta.label} ${res.data.document.doc_number} ${editing ? 'updated' : 'created'}`);
      onSaved(res.data.document.id);
    } catch (err) {
      setError(err.response?.data?.error || `Could not ${editing ? 'save' : 'create'} the document`);
    } finally {
      setSaving(false);
    }
  }

  /*
   * Leaving without saving, by any of the ways out.
   *
   * Cancel, the × on the dialog and Escape all mean the same thing — "I do not
   * want this" — so all three throw the draft away. Only navigating away keeps
   * it, which is the case the draft exists for.
   *
   * It has to be all three. When only the Cancel button cleared it, a document
   * abandoned with Escape stayed in the drawer and came back inside the *next*
   * new document somebody started, carrying lines they never typed. That is a
   * worse failure than the one this feature set out to fix, and it is what the
   * end-to-end suite caught.
   */
  function abandon() {
    discardDraft();
    onClose();
  }

  const actions = (
    <>
      <Button type="button" variant="secondary" onClick={abandon} className="flex-1">
        Cancel
      </Button>
      <Button type="submit" className="flex-1" disabled={!valid} loading={saving}>
        {editing ? 'Save changes' : 'Create draft'}
      </Button>
    </>
  );

  /*
   * The same form either way.
   *
   * Written once and given two frames rather than copied into a page and left
   * to drift from the dialog — a document form that behaves differently
   * depending on how it was opened is two forms to keep correct.
   */
  const body = (
        <form ref={formRef} onSubmit={submit} className="space-y-4">
          {/*
            * Type is picked by icon — it decides everything else on this form.
            *
            * Arriving from "New purchase invoice" the choice has already been
            * made, so the four tall tiles are a question being asked twice, and
            * the inch and a half they take is an inch and a half of the lines
            * below pushed off the screen. They shrink to a row of chips: still
            * there to change your mind, no longer the loudest thing on a form
            * about a delivery.
            */}
          {!editing && (
            <div
              className={cx(
                compactTypes ? 'flex flex-wrap gap-1.5' : 'grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6',
              )}
            >
              {Object.entries(TYPE_META).map(([key, m]) => {
                const Icon = m.icon;
                const selected = docType === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setDocType(key)}
                    className={cx(
                      'pressable rounded-xl ring-1 transition',
                      compactTypes
                        ? 'flex items-center gap-1.5 px-2.5 py-1.5 text-left'
                        : 'flex flex-col items-center gap-1.5 px-2 py-3 text-center',
                      selected ? m.active : `${m.tint} hover:brightness-95`,
                    )}
                  >
                    <Icon size={compactTypes ? 15 : 20} />
                    <span className="text-xs leading-tight font-medium">{m.label}</span>
                    {!compactTypes && (
                      <span
                        className={cx(
                          'text-[10px] leading-tight',
                          selected ? 'opacity-90' : 'opacity-70',
                        )}
                      >
                        {m.effect}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/*
           * Editing something already confirmed is a correction to the books,
           * not a draft change — say so before it is saved, not after.
           */}
          {editing && doc.status === 'confirmed' && (
            <p className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800 ring-1 ring-amber-200">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>
                {isInvoice ? (
                  <>
                    This {meta.label.toLowerCase()} is confirmed. Saving puts back the stock it moved and
                    clears the balance it created, then applies both again at the new figures — the
                    correction shows in the stock history and on the account.
                  </>
                ) : (
                  <>
                    This {meta.label.toLowerCase()} is confirmed, but a {meta.label.toLowerCase()} moves
                    neither stock nor money — only the paperwork changes.
                  </>
                )}
              </span>
            </p>
          )}

          <div>
            {/*
             * Beside the label, not flung to the far side of the dialog.
             *
             * `justify-between` put it a whole screen away from the picker it
             * belongs to, where it reads as a heading for the right-hand column
             * rather than as an action on this field. Sat next to the word it
             * qualifies, it is obviously part of choosing a supplier.
             */}
            <div className="mb-1.5 flex items-center gap-3">
              <label htmlFor="doc-party" className="block text-sm font-medium text-slate-700">
                {partyType === 'supplier' ? 'Supplier' : 'Customer'}
              </label>
              {canAddParty && (
                <button
                  type="button"
                  onClick={() => setNewParty(true)}
                  className="-my-1 flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-brand-700 transition hover:bg-brand-50"
                >
                  <Plus size={14} /> New {partyType}
                </button>
              )}
            </div>
            {/*
             * Typed into, not scrolled through: the person writing the invoice
             * knows who it is for. The document's own side is listed first,
             * the other side below it, and the value carries which list the
             * name came from — customer 12 and supplier 12 are two people.
             */}
            <PartyCombobox
              id="doc-party"
              value={partyId ? { kind: partyKind, id: partyId } : null}
              onChange={(next) => {
                setPartyKind(next?.kind || partyType);
                setPartyId(next?.id || '');
              }}
              placeholder={`Type a ${partyType === 'supplier' ? 'supplier or customer' : 'customer or supplier'}…`}
              groups={
                partyType === 'supplier'
                  ? [
                      { kind: 'supplier', heading: 'Suppliers', list: suppliers },
                      { kind: 'customer', heading: 'Customers', list: customers },
                    ]
                  : [
                      { kind: 'customer', heading: 'Customers', list: customers },
                      { kind: 'supplier', heading: 'Suppliers', list: suppliers },
                    ]
              }
            />
            {partyId && partyKind !== partyType && (
              <p className="mt-1 text-xs text-slate-500">
                {partyKind === 'supplier'
                  ? 'A supplier — this goes on the account the shop has with them.'
                  : 'A customer — this goes on their account with the shop.'}
              </p>
            )}
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-3">
              <p className="text-sm font-medium text-slate-700">Add items</p>
              {/*
                * Retail or trade for the whole document.
                *
                * Beside the search rather than at the top of the form, because
                * this is the decision that changes what the next line comes in
                * at — and the lines already written move with it, since the
                * price is a fact about who is being sold to rather than about
                * any one of them.
                *
                * Not offered on a purchase invoice: those are already priced at
                * what the shop pays.
                */}
              {sells && (
                <div className="flex shrink-0 rounded-lg bg-slate-100 p-0.5 text-xs font-medium">
                  {[
                    ['Retail', false],
                    ['Wholesale', true],
                  ].map(([label, on]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => setTrade(on)}
                      aria-pressed={trade === on}
                      className={
                        trade === on
                          ? 'rounded-md bg-white px-2.5 py-1 text-slate-900 shadow-sm'
                          : 'rounded-md px-2.5 py-1 text-slate-500 transition hover:text-slate-800'
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <ProductLineSearch
              products={products}
              priceField={priceField}
              onPick={addProduct}
              /* `{ name, barcode }` — a scan and a typed name are different
                 things and land in different fields. See ProductLineSearch. */
              onCreateNew={(seed) => setQuickCreate(seed)}
              inputRef={searchRef}
              /* The cursor goes to the new line's quantity instead — see the
                 loop above addProduct. */
              keepFocus={false}
            />

            {/*
              * Said out loud as well as coloured in.
              *
              * The row tint answers "which line", and a shop working down a
              * supplier's invoice at speed needs "there is one" first — the
              * cost going up is the whole reason to look twice at a delivery
              * that otherwise just gets booked in.
              */}
            {dearerLines.length > 0 && (
              <div className="mt-3 flex gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm text-red-800 ring-1 ring-red-200">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                <p>
                  <span className="font-medium">
                    {dearerLines.length === 1
                      ? `${dearerLines[0].product.name} costs more than last time.`
                      : `${dearerLines.length} lines cost more than last time.`}
                  </span>{' '}
                  {dearerLines
                    .map((l) => `${l.product.name} was ${money(l.dearer)}, now ${money(Number(l.price) || 0)}`)
                    .join('; ')}
                  . Book it in at the new price if that is what the supplier
                  charged — or tap the old figure to put the line back.
                </p>
              </div>
            )}

            {lines.length > 0 && (
              <div className="mt-3 overflow-hidden rounded-xl ring-1 ring-slate-200">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-left text-xs text-slate-500">
                    <tr>
                      <th className="px-3 py-2 font-medium">Item</th>
                      <th className="w-20 px-2 py-2 text-right font-medium">Qty</th>
                      <th className="w-28 px-2 py-2 text-right font-medium">
                        {priceField === 'cost' ? 'Cost' : trade ? 'Wholesale' : 'Price'}
                      </th>
                      <th className="w-24 px-2 py-2 text-right font-medium">Total</th>
                      <th className="w-16 px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rule">
                    {priced.map((l) => (
                      <tr key={l.key} className={cx(l.dearer !== null && 'bg-red-50')}>
                        <td className="px-3 py-2">
                          {l.product ? (
                            <div className="flex items-center gap-2">
                              <ProductThumb product={l.product} size="sm" />
                              <div className="min-w-0 flex-1">
                                <p className="truncate font-medium text-slate-800">{l.product.name}</p>
                                <p className="text-xs text-slate-400">{l.product.sku}</p>
                                {/*
                                  * A delivery is where the IMEIs actually arrive
                                  * — off the boxes, in front of the supplier's
                                  * invoice. Booking them in from another screen
                                  * afterwards means doing the job twice.
                                  */}
                                {/*
                                  * Silence is the worst answer here. A phone
                                  * that was never flagged as serialised simply
                                  * showed no IMEI box and no reason, which
                                  * reads as the feature being broken.
                                  */}
                                {docType === 'purchase_invoice' &&
                                  !l.product.tracks_units &&
                                  !l.product.is_service &&
                                  !l.product.wallet_id && (
                                    <div className="mt-1">
                                      <p className="text-xs text-slate-400">Counted as a quantity.</p>
                                      {can('catalogue') ? (
                                        <button
                                          type="button"
                                          disabled={switchingLine === l.key}
                                          onClick={() => trackByImei(l)}
                                          className="mt-0.5 text-xs font-medium text-brand-700 underline-offset-2 hover:underline disabled:opacity-50"
                                        >
                                          {switchingLine === l.key
                                            ? 'Switching…'
                                            : 'Track each one by IMEI instead'}
                                        </button>
                                      ) : (
                                        <p className="text-xs text-slate-400">
                                          Somebody who can edit the catalogue has to switch it to IMEI
                                          tracking first.
                                        </p>
                                      )}
                                    </div>
                                  )}
                                {/* A delivery names the handsets that arrived, typed off the
                                    boxes. A return to the supplier picks them off the shelf
                                    instead: they are already in stock, so the line offers them. */}
                                {docType === 'purchase_invoice' && l.product.tracks_units && (
                                  <ImeiFields
                                    value={l.imeis || ''}
                                    quantity={l.quantity}
                                    productName={l.product.name}
                                    kind={unitKindOf(l.product)}
                                    onChange={(imeis) => updateLine(l.key, { imeis })}
                                  />
                                )}
                                {docType === 'purchase_return' && l.product.tracks_units && (
                                  <ReturnHandsets
                                    product={l.product}
                                    value={l.imeis || ''}
                                    quantity={l.quantity}
                                    onChange={(patch) => updateLine(l.key, patch)}
                                  />
                                )}
                                {/*
                                  * A sale names which units are leaving, off the
                                  * shelf, the way a return to the supplier does;
                                  * a sales return names which are coming back,
                                  * out of the ones sold. A quotation or an order
                                  * promises nothing in particular yet.
                                  */}
                                {docType === 'sales_invoice' && l.product.tracks_units && (
                                  <ReturnHandsets
                                    mode="sell"
                                    product={l.product}
                                    value={l.imeis || ''}
                                    quantity={l.quantity}
                                    documentId={editing ? doc.id : null}
                                    onChange={(patch) => updateLine(l.key, patch)}
                                  />
                                )}
                                {docType === 'sales_return' && l.product.tracks_units && (
                                  <ReturnHandsets
                                    mode="take_back"
                                    product={l.product}
                                    value={l.imeis || ''}
                                    quantity={l.quantity}
                                    onChange={(patch) => updateLine(l.key, patch)}
                                  />
                                )}
                              </div>
                            </div>
                          ) : (
                            <input
                              value={l.name}
                              onChange={(e) => updateLine(l.key, { name: e.target.value })}
                              placeholder="Description (e.g. delivery)"
                              aria-label="Line description"
                              className="h-8 w-full rounded-lg bg-white px-2 text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                            />
                          )}
                        </td>
                        <td className="px-2 py-2">
                          <input
                            /*
                             * Text, not `number`. Browsers refuse `select()` on
                             * a number input — it silently does nothing — so
                             * the cursor landed on a quantity of 1 with the 1
                             * still there, and typing 12 gave 112. `inputMode`
                             * keeps the numeric keypad on a phone, which is the
                             * only thing `type=number` was buying here.
                             */
                            type="text"
                            inputMode="decimal"
                            value={l.quantity}
                            onChange={(e) => updateLine(l.key, { quantity: e.target.value })}
                            onKeyDown={(e) => onLineKey(e, l.key, 'quantity')}
                            data-line={l.key}
                            data-field="quantity"
                            aria-label={`Quantity for ${l.product?.name || l.name || 'line'}`}
                            className="h-8 w-full rounded-lg bg-white px-2 text-right text-sm ring-1 ring-edge focus:ring-2 focus:ring-brand-600 focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-2">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={l.price}
                            onChange={(e) => updateLine(l.key, { price: e.target.value })}
                            onKeyDown={(e) => onLineKey(e, l.key, 'price')}
                            data-line={l.key}
                            data-field="price"
                            aria-label={`Unit price for ${l.product?.name || l.name || 'line'}`}
                            className={cx(
                              'h-8 w-full rounded-lg bg-white px-2 text-right text-sm ring-1 focus:ring-2 focus:outline-none',
                              l.dearer !== null
                                ? 'ring-red-400 focus:ring-red-500'
                                : 'ring-edge focus:ring-brand-600',
                            )}
                          />

                          {/* What the supplier charged last time, and the way
                              back to it if the new figure was a slip. */}
                          {l.dearer !== null && (
                            <button
                              type="button"
                              onClick={() => updateLine(l.key, { price: String(l.dearer) })}
                              title="Put the line back to what it cost last time"
                              aria-label={`Was ${money(l.dearer)} last time — use that for ${l.product?.name || 'this line'}`}
                              className="mt-1 flex w-full items-center justify-end gap-1 text-right text-xs font-medium text-red-700 hover:underline"
                            >
                              <TrendingUp size={11} className="shrink-0" />
                              was {money(l.dearer)}
                            </button>
                          )}

                          {/* And on a sale: what this customer paid last time.
                              Never applied on its own — see the fetch above. */}
                          {l.dearer === null && l.lastPaid && (
                            <button
                              type="button"
                              onClick={() => updateLine(l.key, { price: String(l.lastPaid.price) })}
                              title={`Last charged on ${l.lastPaid.reference}`}
                              aria-label={`Last time ${money(l.lastPaid.price)} — use that for ${l.product?.name || 'this line'}`}
                              className={cx(
                                'mt-1 flex w-full items-center justify-end gap-1 text-right text-xs hover:underline',
                                Math.abs(l.lastPaid.price - (Number(l.price) || 0)) < 0.005
                                  ? 'text-slate-400'
                                  : 'font-medium text-brand-700',
                              )}
                            >
                              <History size={11} className="shrink-0" />
                              last {money(l.lastPaid.price)}
                            </button>
                          )}

                          {/*
                            * What it cost, under what it is being sold for.
                            *
                            * The panel at the bottom already says what the
                            * whole document makes; the person pricing a line
                            * wants the figure for *that* line while the price
                            * is still in the box. Behind the same permission
                            * as every other profit figure, and only on paper
                            * that sells.
                            */}
                          {canSeeProfit && sells && !isReturn && l.product && !l.product.is_service && (
                            <LineCost cost={l.product.cost} price={l.price} />
                          )}
                        </td>
                        <td className="tnum px-2 py-2 text-right font-medium text-slate-800">
                          {money(l.lineTotal)}
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex items-center justify-end gap-0.5">
                            {/*
                              * Correct the product from the line it is wrong on.
                              *
                              * A wrong barcode or a wrong price is found here —
                              * with the box in one hand and the supplier's
                              * paper in the other — and fixing it used to mean
                              * abandoning the document and going to the
                              * catalogue. Free-text lines have no product
                              * behind them, so they have nothing to edit.
                              */}
                            {l.product && (
                              <button
                                type="button"
                                onClick={() => setEditingProduct(l.product)}
                                aria-label={`Edit ${l.product.name}`}
                                title="Fix this product — its barcode, price or name"
                                className="rounded p-1 text-slate-400 transition hover:bg-brand-50 hover:text-brand-700"
                              >
                                <Pencil size={14} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                              aria-label="Remove line"
                              className="rounded p-1 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-2 flex items-center gap-1">
              <AddFreeTextButton onClick={addFreeText} />
              <button
                type="button"
                onClick={() => setQuickCreate({ name: '', barcode: '' })}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-brand-700 transition hover:bg-brand-50"
              >
                <Plus size={14} /> New product
              </button>
            </div>
          </div>

          {/*
            * Shipping, customs, a commission — on the paper that caused them.
            *
            * A delivery of fifty phones with a $100 freight bill is fifty
            * phones that each cost two dollars more, and an invoice that only
            * carried the supplier's price had every one of those margins
            * reading two dollars too high. Each row says who was paid: the
            * party, on this invoice, or somebody else, by the shop.
            */}
          {!isReturn && (
            <ExtraCharges
              charges={charges}
              onChange={setCharges}
              buying={partyType === 'supplier'}
              separateTotal={separateCharges}
            />
          )}

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label htmlFor="doc-discount" className="block text-sm font-medium text-slate-700">
                    Discount
                  </label>
                  <div className="flex gap-1" data-discount-mode>
                    {[
                      ['percent', '%'],
                      ['amount', '$'],
                    ].map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setDiscountMode(mode)}
                        aria-pressed={discountMode === mode}
                        className={cx(
                          'rounded-md px-2 py-0.5 text-xs font-semibold ring-1 transition',
                          discountMode === mode
                            ? 'bg-brand-600 text-white ring-brand-600'
                            : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {discountMode === 'amount' ? (
                  <Input
                    id="doc-discount"
                    aria-label="Discount in dollars"
                    type="number"
                    min="0"
                    step="0.01"
                    value={discountAmount}
                    onChange={(e) => setDiscountAmount(e.target.value)}
                    hint="Off the goods, before tax and charges"
                  />
                ) : (
                  <Input
                    id="doc-discount"
                    aria-label="Discount %"
                    type="number"
                    min="0"
                    max="100"
                    value={discountPercent}
                    onChange={(e) => setDiscountPercent(e.target.value)}
                  />
                )}
              </div>
              <Input
                label="Date"
                type="date"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
                hint="Behind or ahead, as the paper should read"
              />
              <Input label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>

            <dl className="space-y-1 self-end rounded-xl bg-slate-50 px-4 py-3 text-sm">
              <div className="flex justify-between">
                <dt className="text-slate-500">Subtotal</dt>
                <dd className="tnum text-slate-700">{money(subtotal)}</dd>
              </div>
              {discount > 0 && (
                <div className="flex justify-between">
                  <dt className="text-slate-500">Discount</dt>
                  <dd className="tnum text-slate-700">−{money(discount)}</dd>
                </div>
              )}
              {/* Nothing to show when the shop charges none — see Receipt.jsx. */}
              {tax > 0 && (
                <div className="flex justify-between">
                  <dt className="text-slate-500">Tax</dt>
                  <dd className="tnum text-slate-700">{money(tax)}</dd>
                </div>
              )}
              {billedCharges > 0 && (
                <div className="flex justify-between">
                  <dt className="text-slate-500">{partyType === 'supplier' ? 'Extra costs on the invoice' : 'Extra charges'}</dt>
                  <dd className="tnum text-slate-700">{money(billedCharges)}</dd>
                </div>
              )}
              <div className="flex justify-between border-t border-slate-200 pt-1 font-semibold">
                <dt className="text-slate-900">Total</dt>
                <dd className="tnum text-slate-900">{money(total)}</dd>
              </div>
              {rate > 0 && (
                <div className="flex justify-between text-xs">
                  <dt className="text-slate-400">In LBP</dt>
                  <dd className="tnum text-slate-500">{lbp(toLbp(total))}</dd>
                </div>
              )}

              {/*
                * Behind the same permission as every other profit figure in the
                * app, and not on a purchase invoice — what you make on your own
                * buying is not a number that exists.
                */}
              {canSeeProfit && sells && !isReturn && lines.length > 0 && (
                <div className="mt-2 border-t border-slate-200 pt-2">
                  <div className="flex justify-between">
                    <dt className="text-slate-500">Cost</dt>
                    <dd className="tnum text-slate-500">{money(totalCost)}</dd>
                  </div>
                  <div className="flex justify-between font-semibold">
                    <dt className={profit < 0 ? 'text-red-700' : 'text-emerald-700'}>
                      {profit < 0 ? 'Loss' : 'Profit'}
                    </dt>
                    <dd className={cx('tnum', profit < 0 ? 'text-red-700' : 'text-emerald-700')}>
                      {money(Math.abs(profit))}
                      <span className="ml-1.5 text-xs font-normal opacity-70">
                        {margin.toFixed(1)}%
                      </span>
                    </dd>
                  </div>
                  {linesWithoutCost > 0 && (
                    <p className="mt-1 text-xs text-amber-700">
                      {linesWithoutCost} line{linesWithoutCost === 1 ? '' : 's'} without a cost
                      price — the real profit is lower than this.
                    </p>
                  )}
                </div>
              )}
              {isInvoice && settleAs !== 'account' && (
                <>
                  <div className="flex justify-between border-t border-slate-200 pt-1">
                    <dt className="text-slate-500">{isReturn ? 'Refunded' : 'Paid'}</dt>
                    <dd className="tnum text-slate-700">−{money(paidUsd)}</dd>
                  </div>
                  <div className="flex justify-between font-semibold">
                    <dt className={outstanding > 0 ? 'text-slate-900' : 'text-brand-700'}>
                      {outstanding > 0 ? (isReturn ? 'Still to refund' : 'Still owing') : isReturn ? 'Refunded' : 'Settled'}
                    </dt>
                    <dd className={cx('tnum', outstanding > 0 ? 'text-slate-900' : 'text-brand-700')}>
                      {money(outstanding)}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </div>

          {/*
           * Not everything is bought on credit. A delivery paid in cash on the
           * spot should leave no payable behind, and the money that went out
           * still has to be recorded.
           */}
          {isInvoice && (
            <fieldset className="rounded-xl ring-1 ring-slate-200">
              <legend className="ml-3 px-1 text-sm font-medium text-slate-700">
                {isReturn
                  ? partyType === 'supplier'
                    ? 'How the supplier refunded you'
                    : 'How you refunded the customer'
                  : partyType === 'supplier'
                    ? 'How you paid the supplier'
                    : 'How the customer paid'}
              </legend>

              <div className="space-y-3 px-3 pt-1 pb-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {(isReturn
                    ? [
                        [
                          'account',
                          'Credit on account',
                          partyType === 'supplier' ? 'Comes off what you owe them' : 'Comes off what they owe you',
                        ],
                        ['full', 'Refunded in full', 'The money handed back now'],
                        ['part', 'Part refunded', 'Some now, the rest as credit'],
                      ]
                    : [
                        ['account', 'On account', partyType === 'supplier' ? 'Pay later' : 'They pay later'],
                        ['full', 'Paid in full', 'Nothing left owing'],
                        ['part', 'Part paid', 'Some now, rest later'],
                      ]
                  ).map(([key, label, hint]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setSettleAs(key)}
                      aria-pressed={settleAs === key}
                      className={cx(
                        'rounded-lg px-3 py-2 text-left ring-1 transition',
                        settleAs === key
                          ? 'bg-brand-600 text-white ring-brand-600'
                          : 'bg-white text-slate-600 ring-slate-200 hover:ring-edge',
                      )}
                    >
                      <span className="block text-sm font-medium">{label}</span>
                      <span className={cx('block text-xs', settleAs === key ? 'opacity-90' : 'text-slate-400')}>
                        {hint}
                      </span>
                    </button>
                  ))}
                </div>

                {settleAs !== 'account' && (
                  <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-3">
                    <Select
                      label="Method"
                      name="payMethod"
                      value={payMethod}
                      onChange={(e) => setPayMethod(e.target.value)}
                    >
                      <option value="cash">Cash</option>
                      <option value="card">Card</option>
                      <option value="transfer">Bank transfer</option>
                    </Select>

                    {settleAs === 'part' && (
                      <>
                        <Input
                          label={isReturn ? 'Amount refunded now' : 'Amount paid now'}
                          name="payAmount"
                          type="number"
                          min="0"
                          step={payCurrency === 'LBP' ? '1000' : '0.01'}
                          value={payAmount}
                          onChange={(e) => setPayAmount(e.target.value)}
                          hint={
                            payCurrency === 'LBP' && partAmountUsd > 0 ? `= ${money(partAmountUsd)}` : undefined
                          }
                        />
                        <Select
                          label="Currency"
                          name="payCurrency"
                          value={payCurrency}
                          onChange={(e) => setPayCurrency(e.target.value)}
                        >
                          <option value="USD">USD</option>
                          <option value="LBP">LBP</option>
                        </Select>
                      </>
                    )}
                  </div>
                )}

                {overpaid && (
                  <p className="text-sm text-red-600">
                    That is more than the {money(total)} total. Use “Paid in full” instead.
                  </p>
                )}
              </div>
            </fieldset>
          )}

          {error && <p className="text-sm text-red-600">{error}</p>}

          {/*
            * At the end of the document, not floating over it.
            *
            * They were pinned to the bottom of the window so Save could not
            * scroll away — which sounds right and reads wrong: a bar sitting on
            * top of the invoice takes a strip of the screen on every line
            * typed, to save a keystroke on the one moment the form is finished.
            * The form is short enough to reach the end of, and the end of a
            * document is where anybody looks for the thing that files it.
            */}
          {page ? (
            <div className="mt-2 flex gap-2 border-t border-edge px-1 pt-4">{actions}</div>
          ) : (
            <ModalActions>{actions}</ModalActions>
          )}
        </form>
  );

  return (
    <>
      {page ? (
        body
      ) : (
        <Modal
          open
          onClose={abandon}
          title={editing ? `Edit ${doc.doc_number}` : 'New document'}
          subtitle={editing ? meta.label : undefined}
          size="xl"
        >
          {body}
        </Modal>
      )}

      <ProductQuickEdit
        product={editingProduct}
        priceField={priceField}
        onClose={() => setEditingProduct(null)}
        onSaved={(saved) => {
          setEditingProduct(null);
          /*
           * Onto the lines as well as into the catalogue.
           *
           * The row draws its name and its IMEI box from `l.product`, so a
           * line still holding the old snapshot would go on showing the wrong
           * name under a product that has just been renamed.
           *
           * The price is only carried over where the line was still at the
           * old catalogue figure. Somebody who has typed their own price on
           * this line meant it — that is the whole point of the box — and a
           * correction to the catalogue must not quietly overwrite a price
           * agreed with the customer standing there.
           */
          setLines((prev) =>
            prev.map((l) => {
              if (l.product?.id !== saved.id) return l;
              const wasListed = Number(l.price) === Number(l.product[priceField] ?? l.product.price);
              return {
                ...l,
                product: saved,
                name: saved.name,
                price: wasListed ? String(saved[priceField] ?? saved.price ?? 0) : l.price,
              };
            }),
          );
          loadProducts();
        }}
      />

      <ProductQuickCreate
        open={quickCreate !== null}
        initialName={quickCreate?.name || ''}
        initialBarcode={quickCreate?.barcode || ''}
        onClose={() => setQuickCreate(null)}
        onCreated={(product) => {
          setQuickCreate(null);
          loadProducts();
          addProduct(product);
        }}
      />

      {/*
       * The new contact is put straight onto the document. Adding somebody and
       * then having to find them again in the list is the same trip to another
       * screen, only shorter.
       */}
      <PartyQuickCreate
        open={newParty}
        partyType={partyType}
        onClose={() => setNewParty(false)}
        onCreated={(party) => {
          setNewParty(false);
          const add = (prev) =>
            [...prev.filter((p) => p.id !== party.id), party].sort((a, b) =>
              a.name.localeCompare(b.name),
            );
          (partyType === 'supplier' ? setSuppliers : setCustomers)(add);
          setPartyKind(partyType);
          setPartyId(String(party.id));
        }}
      />
    </>
  );
}

/* ----------------------------------------------------------------- charges */

const CHARGE_KINDS = [
  ['shipping', 'Shipping'],
  ['customs', 'Customs'],
  ['commission', 'Commission'],
  ['other', 'Other cost'],
];

/**
 * The costs and charges an invoice carries beyond its lines.
 *
 * `buying` decides the wording: on a delivery the party is the supplier and
 * the alternative is the shop paying a courier or an agent itself; on a sale
 * the party is the customer being charged for delivery, and the alternative
 * is a cost the shop swallows. The server does the rest — the total, the
 * landed cost on a delivery, the expense for what the shop paid.
 */
function ExtraCharges({ charges, onChange, buying, separateTotal }) {
  const update = (key, patch) => onChange(charges.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  const remove = (key) => onChange(charges.filter((c) => c.key !== key));
  const add = () =>
    onChange([
      ...charges,
      {
        key: `c${Date.now()}`,
        kind: 'shipping',
        label: 'Shipping',
        amount: '',
        billed: true,
        paidWith: 'cash',
        payee: '',
      },
    ]);

  return (
    <div className="rounded-xl ring-1 ring-slate-200" data-extra-charges>
      <div className="flex items-center justify-between px-3 pt-2.5">
        <p className="text-sm font-medium text-slate-700">
          {buying ? 'Extra costs' : 'Extra charges'}
          <span className="ml-2 text-xs font-normal text-slate-400">shipping, customs, commission</span>
        </p>
        <button
          type="button"
          onClick={add}
          className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-brand-700 transition hover:bg-brand-50"
        >
          <Plus size={13} /> Add a cost
        </button>
      </div>

      {charges.length === 0 ? (
        <p className="px-3 pt-1 pb-2.5 text-xs text-slate-400">
          {buying
            ? 'None. A freight or customs bill added here is spread into the unit cost of the goods.'
            : 'None. A delivery charge added here goes on the invoice to the customer.'}
        </p>
      ) : (
        <div className="space-y-2 px-3 pt-2 pb-3">
          {charges.map((c) => (
            <div key={c.key} className="grid grid-cols-2 gap-2 sm:grid-cols-12 sm:items-end">
              <div className="sm:col-span-2">
                <Select
                  label="What"
                  value={c.kind}
                  onChange={(e) => {
                    const kind = e.target.value;
                    const wasDefault = CHARGE_KINDS.some(([, l]) => l === c.label) || !c.label;
                    update(c.key, { kind, label: wasDefault ? CHARGE_KINDS.find(([k]) => k === kind)[1] : c.label });
                  }}
                >
                  {CHARGE_KINDS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="sm:col-span-3">
                <Input label="Description" value={c.label} onChange={(e) => update(c.key, { label: e.target.value })} />
              </div>
              <div className="sm:col-span-2">
                <Input
                  label="Amount (USD)"
                  type="number"
                  min="0"
                  step="0.01"
                  value={c.amount}
                  onChange={(e) => update(c.key, { amount: e.target.value })}
                />
              </div>
              <div className="sm:col-span-4">
                <Select
                  label="Who is paid"
                  value={c.billed ? 'billed' : 'separate'}
                  onChange={(e) => update(c.key, { billed: e.target.value === 'billed' })}
                >
                  <option value="billed">
                    {buying ? 'The supplier, on this invoice' : 'Charged to the customer, on this invoice'}
                  </option>
                  <option value="separate">
                    {buying ? 'Somebody else, paid by you' : 'Somebody else, paid by the shop'}
                  </option>
                </Select>
              </div>
              <div className="flex items-end justify-end sm:col-span-1">
                <button
                  type="button"
                  onClick={() => remove(c.key)}
                  aria-label={`Remove ${c.label || 'this cost'}`}
                  className="rounded-lg p-2 text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {!c.billed && (
                <>
                  <div className="sm:col-span-4">
                    <Select
                      label="Paid with"
                      value={c.paidWith}
                      onChange={(e) => update(c.key, { paidWith: e.target.value })}
                    >
                      <option value="cash">Cash, from the main cash</option>
                      <option value="bank">Bank</option>
                      <option value="card">Card</option>
                    </Select>
                  </div>
                  <div className="sm:col-span-7">
                    <Input
                      label="Who was paid"
                      value={c.payee}
                      onChange={(e) => update(c.key, { payee: e.target.value })}
                      placeholder="The courier, the broker, the agent…"
                    />
                  </div>
                </>
              )}
            </div>
          ))}
          <p className="text-xs text-slate-400">
            {buying
              ? `Both kinds are spread into the unit cost of the goods when the invoice is confirmed${
                  separateTotal > 0 ? `; ${money(separateTotal)} paid separately is written as an expense` : ''
                }.`
              : separateTotal > 0
                ? `${money(separateTotal)} paid by the shop is written as an expense when the invoice is confirmed.`
                : 'Charged to the customer: in the total, on their account.'}
          </p>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ detail */

function DocumentDetail({ id, onClose, onChanged, onDeleted, onConverted }) {
  const toast = useToast();
  const [savingPdf, setSavingPdf] = useState(false);
  async function saveAsPdf(doc) {
    setSavingPdf(true);
    try {
      await savePdf(`/documents/${doc.id}/document.pdf`, `${doc.doc_number}.pdf`);
    } catch (err) {
      toast(await pdfError(err), 'error');
    } finally {
      setSavingPdf(false);
    }
  }
  const navigate = useNavigate();
  const { rate, toLbp } = useSettings();
  // A business paper goes on a sheet, whatever the till roll last printed.
  usePageSize(A4);
  const printClass = usePrintClass('print-document');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  /*
   * Which till this one is settled through.
   *
   * Only asked for while it still matters — a draft with cash on it. Once
   * confirmed the money has moved and the answer is history, and a picker
   * offering to change it would be offering something it cannot do.
   */
  const [tills, setTills] = useState(null);
  /*
   * Empty until the shop *changes* it, and that is the whole point.
   *
   * This used to be seeded with whatever the server said it would use, and then
   * sent back on Confirm — which turned the app's own default into the shop's
   * explicit choice. An explicit choice is held to the open-drawer rule, so a
   * shop whose only till was a closed drawer got the refusal handed straight
   * back to it: the fix worked, and the screen undid it on the way out.
   */
  const [chosenTill, setChosenTill] = useState('');

  const load = useCallback(() => {
    api.get(`/documents/${id}`).then((res) => setData(res.data));
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);
  useLive(load);

  /* And again, quietly, whenever this screen is looked at afresh — see
     lib/revalidate.js. */
  useRevalidate(load);

  const settlesInCash =
    data?.document.status === 'draft' &&
    data.document.payment_method === 'cash' &&
    data.document.paid_total > 0;

  useEffect(() => {
    if (!settlesInCash) return;
    let live = true;
    api.get(`/documents/${id}/settlement`).then((res) => {
      if (!live) return;
      setTills(res.data);
    });
    return () => {
      live = false;
    };
  }, [id, settlesInCash]);

  async function remove() {
    setError('');
    setBusy(true);
    try {
      const res = await api.delete(`/documents/${id}`);
      toast(`${res.data.deleted} deleted`);
      onDeleted();
    } catch (err) {
      setConfirmingDelete(false);
      setError(err.response?.data?.error || 'Could not delete this document');
      setBusy(false);
    }
  }

  async function act(path, body, successMessage) {
    setError('');
    setBusy(true);
    try {
      const res = await api.post(`/documents/${id}/${path}`, body);
      toast(successMessage);
      if (path === 'convert') {
        onChanged();
        /* Straight to the paper just raised, where its lines get trimmed to
           what actually came back — rather than back to a list to find it. */
        if (onConverted) onConverted(res.data.document.id);
        else onClose();
        return;
      }
      load();
      onChanged();
    } catch (err) {
      setError(err.response?.data?.error || 'Action failed');
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return (
      <Modal open onClose={onClose} title="Loading…">
        <Skeleton className="h-40" />
      </Modal>
    );
  }

  const { document: doc, items, convertedTo, charges = [] } = data;
  const meta = TYPE_META[doc.doc_type];
  const billed = charges.filter((c) => c.billed);
  const separate = charges.filter((c) => !c.billed);
  const canConvert = doc.doc_type === 'quotation' || doc.doc_type === 'sales_order';
  /* A confirmed invoice can have goods come back on it — as many times as
     they do; a return does not use the invoice up. */
  const returnType =
    doc.doc_type === 'sales_invoice' ? 'sales_return' : doc.doc_type === 'purchase_invoice' ? 'purchase_return' : null;
  const canReturn = returnType && doc.status === 'confirmed';
  const liveSuccessor = convertedTo.find((c) => c.status !== 'cancelled');

  if (editing) {
    return (
      <DocumentForm
        existing={data}
        onClose={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          load();
          onChanged();
        }}
      />
    );
  }

  if (confirmingDelete) {
    return (
      <Modal open onClose={() => setConfirmingDelete(false)} title={`Delete ${doc.doc_number}?`}>
        <p className="text-sm text-slate-600">
          {doc.status === 'confirmed' && (doc.doc_type.endsWith('invoice') || meta.returns)
            ? `This ${meta.label.toLowerCase()} is confirmed, so it is reversed first — stock goes back and
               the balance is cleared — and then the paperwork is deleted. The reversal stays in the stock
               history and on the account.`
            : `The ${meta.label.toLowerCase()} and its ${items.length} line${
                items.length === 1 ? '' : 's'
              } will be deleted. Nothing else changes.`}
        </p>
        <p className="mt-2 text-sm text-slate-500">This cannot be undone.</p>

        <div className="mt-5 flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => setConfirmingDelete(false)}>
            Keep it
          </Button>
          <Button variant="danger" className="flex-1" loading={busy} onClick={remove}>
            <Trash2 size={15} /> Delete {doc.doc_number}
          </Button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`${meta.label} ${doc.doc_number}`}
      subtitle={`${doc.party_name || '—'} · ${doc.issue_date}`}
      size="lg"
    >
      <div className={printClass}>
      {/*
        * The shop's own details at the top, because this is the copy that goes
        * to the customer — an invoice with no name, address or tax number on it
        * is not a document anybody would accept.
        */}
      <Letterhead
        variant="sheet"
        className="mb-4 border-b border-slate-200 pb-4"
        subtitle={`${meta.label} ${doc.doc_number}`}
      />

      {/*
        * Who it is for, and what it is, side by side.
        *
        * Every business paper in the world is laid out this way, and for a
        * reason: the person holding it looks left to check it is addressed to
        * them and right to find the number to quote back.
        */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-6">
        <div className="min-w-[12rem]">
          <p className="text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
            {TYPE_META[doc.doc_type]?.party === 'supplier' ? 'From' : 'Billed to'}
            {doc.party_type && TYPE_META[doc.doc_type]?.party !== doc.party_type
              ? ` · ${doc.party_type === 'supplier' ? 'a supplier' : 'a customer'}`
              : ''}
          </p>
          <p className="mt-1 font-semibold text-slate-900">{doc.party_name || '—'}</p>
          {doc.party_phone && <p className="text-sm text-slate-600">{doc.party_phone}</p>}
          {doc.party_address && (
            <p className="max-w-[18rem] text-sm whitespace-pre-line text-slate-600">{doc.party_address}</p>
          )}
        </div>

        <dl className="min-w-[13rem] rounded-xl bg-slate-50 px-4 py-3 text-sm ring-1 ring-slate-200">
          <div className="flex justify-between gap-6">
            <dt className="text-slate-500">Number</dt>
            <dd className="font-mono font-medium text-slate-900">{doc.doc_number}</dd>
          </div>
          <div className="mt-1 flex justify-between gap-6">
            <dt className="text-slate-500">Date</dt>
            <dd className="tnum text-slate-800">{doc.issue_date}</dd>
          </div>
          {doc.valid_until && (
            <div className="mt-1 flex justify-between gap-6">
              <dt className="text-slate-500">Valid until</dt>
              <dd className="tnum text-slate-800">{doc.valid_until}</dd>
            </div>
          )}
          {rate > 0 && (
            <div className="mt-1 flex justify-between gap-6">
              <dt className="text-slate-500">Rate</dt>
              <dd className="tnum text-slate-800">{Number(rate).toLocaleString('en-US')} LL</dd>
            </div>
          )}
        </dl>
      </div>

      {/* The badges are the shop's own working state, not part of the paper. */}
      <div className="no-print mb-3 flex flex-wrap items-center gap-2">
        <span className={cx('rounded-lg p-1.5 ring-1', meta.tint)}>
          <TypeIcon type={doc.doc_type} size={15} />
        </span>
        <Badge tone={STATUS_TONES[doc.status]}>{doc.status}</Badge>
        {(doc.doc_type.endsWith('invoice') || meta.returns) &&
          (doc.outstanding <= 0 ? (
            <Badge tone="good">{meta.returns ? 'Refunded' : 'Paid'} {doc.payment_method}</Badge>
          ) : doc.paid_total > 0 ? (
            <Badge tone="warning">{meta.returns ? 'Part refunded' : 'Part paid'}</Badge>
          ) : (
            <Badge tone="info">{meta.returns ? 'Credit on account' : 'On account'}</Badge>
          ))}
        {doc.converted_from_number && (
          <span className="text-xs text-slate-400">from {doc.converted_from_number}</span>
        )}
        {convertedTo.map((c) => (
          <span key={c.id} className="text-xs text-slate-400">
            → {c.doc_number}
          </span>
        ))}
      </div>

      {/*
        * The lines.
        *
        * Numbered, because "the third one" is how somebody on the phone refers
        * to a line and counting down an unnumbered list is how the wrong one
        * gets changed. The code sits under the name rather than beside it: on a
        * narrow sheet a long name and a long SKU on one line wrap into each
        * other and neither can be read.
        *
        * Every figure is right-aligned and tabular, so the decimal points form
        * a column somebody can add up by eye — which is what a customer
        * checking an invoice actually does.
        */}
      <div className="overflow-x-auto">
        {/* The minimum is for paper and desks; on a phone the lines become
            cards (TableCards.jsx) and a floor would only make them scroll. */}
        <table className="w-full border-collapse text-sm sm:min-w-[30rem]">
          <thead>
            <tr className="border-y border-slate-300 text-left text-[11px] tracking-wide text-slate-500 uppercase">
              <th className="w-8 py-2 pr-2 text-right font-semibold">#</th>
              <th className="py-2 pr-3 font-semibold">Description</th>
              <th className="w-16 py-2 px-2 text-right font-semibold">Qty</th>
              <th className="w-28 py-2 px-2 text-right font-semibold">Unit price</th>
              <th className="w-28 py-2 pl-2 text-right font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-rule">
            {items.map((i, n) => (
              <tr key={i.id} className={cx('doc-row border-b border-slate-100', n % 2 === 1 && 'bg-slate-50/60')}>
                <td className="tnum py-2.5 pr-2 text-right align-top text-xs text-slate-400">{n + 1}</td>
                <td className="py-2.5 pr-3 align-top">
                  <p className="font-medium text-slate-900">{i.name}</p>
                  {i.sku && <p className="font-mono text-[11px] text-slate-400">{i.sku}</p>}
                  <LineNumbers item={i} />
                </td>
                <td className="tnum py-2.5 px-2 text-right align-top text-slate-700">{i.quantity}</td>
                <td className="tnum py-2.5 px-2 text-right align-top text-slate-700">
                  {money(i.price)}
                  {rate > 0 && (
                    <span className="block text-[11px] text-slate-400">{lbp(toLbp(i.price))}</span>
                  )}
                </td>
                <td className="tnum py-2.5 pl-2 text-right align-top font-semibold text-slate-900">
                  {money(i.line_total)}
                  {rate > 0 && (
                    <span className="block text-[11px] font-normal text-slate-400">
                      {lbp(toLbp(i.line_total))}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/*
        * Totals to the right, under the column they are the sum of, and half
        * the width of the sheet — a total spread across two hundred
        * millimetres reads as unrelated to the figures above it.
        */}
      <dl className="doc-totals mt-4 ml-auto w-full max-w-[20rem] space-y-1 text-sm">
        <div className="flex justify-between">
          <dt className="text-slate-500">Subtotal</dt>
          <dd className="tnum text-slate-700">{money(doc.subtotal)}</dd>
        </div>
        {doc.discount > 0 && (
          <div className="flex justify-between">
            <dt className="text-slate-500">Discount</dt>
            <dd className="tnum text-slate-700">−{money(doc.discount)}</dd>
          </div>
        )}
        {/* What this document actually carried, not today's setting. */}
        {doc.tax > 0 && (
          <div className="flex justify-between">
            <dt className="text-slate-500">Tax</dt>
            <dd className="tnum text-slate-700">{money(doc.tax)}</dd>
          </div>
        )}
        {/* On the paper: what the party was charged beyond the lines. */}
        {billed.map((c) => (
          <div key={c.id} className="flex justify-between">
            <dt className="text-slate-500">{c.label}</dt>
            <dd className="tnum text-slate-700">{money(c.amount_usd)}</dd>
          </div>
        ))}
        <div className="mt-1 flex justify-between border-t-2 border-slate-800 pt-1.5 text-base font-semibold">
          <dt className="text-slate-900">Total</dt>
          <dd className="tnum text-slate-900">{money(doc.total)}</dd>
        </div>
        {rate > 0 && (
          <div className="flex justify-between text-xs">
            <dt className="text-slate-400">In LBP</dt>
            <dd className="tnum text-slate-500">{lbp(toLbp(doc.total))}</dd>
          </div>
        )}

        {doc.paid_total > 0 && (
          <>
            <div className="flex justify-between border-t border-slate-100 pt-1">
              <dt className="text-slate-500">
                Paid {doc.payment_method}
                {doc.paid_lbp > 0 && doc.paid_usd > 0 && ' (part in LBP)'}
              </dt>
              <dd className="tnum text-slate-700">−{money(doc.paid_total)}</dd>
            </div>
            <div className="flex justify-between font-semibold">
              <dt className={doc.outstanding > 0 ? 'text-slate-900' : 'text-brand-700'}>
                {doc.outstanding > 0 ? 'Still owing' : 'Settled in full'}
              </dt>
              <dd className={cx('tnum', doc.outstanding > 0 ? 'text-slate-900' : 'text-brand-700')}>
                {money(doc.outstanding)}
              </dd>
            </div>
          </>
        )}
      </dl>

      {/*
        * What the shop paid on its own account for this document. Not on the
        * printed paper — a customer's invoice does not carry the agent's cut —
        * and said here so the profit on this document can be read.
        */}
      {separate.length > 0 && (
        <div className="no-print mt-5 rounded-md border border-edge bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <p className="font-medium text-slate-700">Paid separately by the shop</p>
          {separate.map((c) => (
            <p key={c.id} className="tnum">
              {c.label} · {money(c.amount_usd)}
              {c.payee ? ` · ${c.payee}` : ''}
              {c.paid_with ? ` · ${c.paid_with}` : ''}
              {doc.status === 'confirmed' ? ' · written as an expense' : ''}
            </p>
          ))}
        </div>
      )}

      {doc.notes && (
        <div className="mt-5 border-t border-slate-200 pt-3">
          <p className="text-[11px] font-semibold tracking-wide text-slate-400 uppercase">Notes</p>
          <p className="mt-1 text-sm whitespace-pre-line text-slate-600">{doc.notes}</p>
        </div>
      )}

      {/*
        * Somewhere to sign.
        *
        * A quotation is an offer until somebody accepts it, and a delivery is
        * disputed later by whoever did not sign for it. Two ruled lines cost
        * nothing and settle both arguments.
        */}
      <div className="doc-signature mt-10 hidden justify-between gap-10 text-xs text-slate-500 print:flex">
        <div className="flex-1 border-t border-slate-400 pt-1">
          {doc.party_type === 'supplier' || doc.doc_type === 'sales_return'
            ? 'Received by'
            : 'For ' + (doc.party_name || 'the customer')}
        </div>
        <div className="flex-1 border-t border-slate-400 pt-1">For the shop</div>
      </div>
      </div>

      {/*
        * Where the money comes from, said out loud before it moves.
        *
        * The default is the shop's working cash rather than the register, so a
        * bill can be paid with the counter shut — which is what an owner
        * settling a supplier at nine in the morning is actually doing. Choosing
        * a drawer is still allowed, and then it has to be open, so a closed one
        * says so here instead of failing on the click.
        */}
      {settlesInCash && tills && (tills.accounts.length > 1 || tills.willCreate) && (
        <div className="no-print mt-5 flex flex-wrap items-center gap-2 rounded-md border border-edge bg-slate-50 px-3 py-2">
          <span className="text-sm text-slate-600">Paying from</span>
          <Select
            value={chosenTill || String(tills.accountId ?? '')}
            onChange={(e) => setChosenTill(e.target.value)}
            className="min-w-0 flex-1 sm:max-w-64"
          >
            {/*
              * The office's cash before it exists. Confirming is what creates
              * it — see openingOfficeCash — so it has no id to carry, and an
              * empty value is exactly right: it means "let the app decide",
              * which is what sends no accountId at all.
              */}
            {tills.willCreate && <option value="">{tills.name}</option>}
            {tills.accounts.map((a) => (
              <option
                key={a.id}
                value={a.id}
                disabled={a.kind === 'drawer' && !a.open && tills.requiresOpenDrawer}
              >
                {a.name}
                {a.kind === 'drawer' && !a.open ? ' — closed' : ''}
              </option>
            ))}
          </Select>
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      <div className="no-print mt-5 flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => window.print()}>
          <Printer size={15} /> Print
        </Button>
        <Button variant="secondary" onClick={() => saveAsPdf(doc)} loading={savingPdf} aria-label="Save document as PDF">
          <FileDown size={15} /> PDF
        </Button>

        {/*
          * Only what a customer is meant to receive. A purchase invoice is the
          * shop's own record of what it bought and at what price — the supplier
          * wrote it, and sending it back with the shop's margins attached is
          * not something to make one click away.
          */}
        {doc.party_type === 'customer' && (
          <WhatsAppButton path={`/documents/${doc.id}/whatsapp`} label="Send on WhatsApp" />
        )}

        {doc.status === 'draft' && (
          <Button
            loading={busy}
            onClick={() =>
              act(
                'confirm',
                chosenTill ? { accountId: Number(chosenTill) } : null,
                `${doc.doc_number} confirmed`,
              )
            }
          >
            <Check size={15} /> Confirm
          </Button>
        )}

        {canConvert && doc.status !== 'cancelled' && (
          <Button
            variant="secondary"
            loading={busy}
            onClick={() =>
              act(
                'convert',
                { docType: doc.doc_type === 'quotation' ? 'sales_order' : 'sales_invoice' },
                'Converted',
              )
            }
          >
            <ArrowRight size={15} />
            {doc.doc_type === 'quotation' ? 'To sales order' : 'To invoice'}
          </Button>
        )}

        {/*
          * Goods coming back on this invoice. Raised as a draft carrying the
          * invoice's lines, to be trimmed to what actually came back, and
          * capped by the server at what went out.
          */}
        {canReturn && (
          <Button
            variant="secondary"
            loading={busy}
            onClick={() =>
              act('convert', { docType: returnType }, `${TYPE_META[returnType].label} raised as a draft`)
            }
          >
            <Undo2 size={15} /> Return items
          </Button>
        )}

        {/* Labelling stock is the usual next step after receiving it. */}
        {doc.doc_type === 'purchase_invoice' && doc.status === 'confirmed' && (
          <Button variant="secondary" onClick={() => navigate(`/admin/labels?fromDocument=${doc.id}`)}>
            <Tag size={15} /> Print labels
          </Button>
        )}

        <Button variant="secondary" onClick={() => setEditing(true)}>
          <Pencil size={15} /> Edit
        </Button>

        {/*
         * "Void", not "Cancel" — in every other dialog Cancel means "close
         * without doing anything", and this one voids the document. Kept out of
         * the danger variant too, so Delete is the only red button on the row.
         */}
        {doc.status !== 'cancelled' && (
          <Button
            variant="secondary"
            loading={busy}
            onClick={() => act('cancel', null, `${doc.doc_number} cancelled`)}
          >
            <Ban size={15} /> Void
          </Button>
        )}

        {/*
         * Cancelling keeps the paperwork and reverses it; deleting removes it
         * altogether. A document another was created from stays put until that
         * one is dealt with, so the button says why rather than failing later.
         */}
        <Button
          variant="danger"
          disabled={!!liveSuccessor}
          title={liveSuccessor ? `${liveSuccessor.doc_number} was created from this one` : undefined}
          onClick={() => setConfirmingDelete(true)}
        >
          <Trash2 size={15} /> Delete
        </Button>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------- list */

/** How many handsets the typed block actually names. */
/*
 * The four kinds, as they appear in an address.
 *
 * The rail links to a word rather than to `?filter=purchase_invoice`, because
 * these are places in the app now — a screen a shop opens on purpose, not a
 * filter it happens to have set — and a shop that bookmarks one should get the
 * same thing back tomorrow.
 */
const KIND_PATHS = {
  'purchase-invoices': 'purchase_invoice',
  'sales-invoices': 'sales_invoice',
  quotations: 'quotation',
  'sales-orders': 'sales_order',
  'sales-returns': 'sales_return',
  'purchase-returns': 'purchase_return',
};

export default function Documents() {
  const { kind } = useParams();
  const navigate = useNavigate();
  const only = KIND_PATHS[kind] || null;

  const [documents, setDocuments] = useState(null);
  const [counts, setCounts] = useState({});
  const [filter, setFilter] = useState('all');
  /*
   * Arrived at from somewhere else, looking for one document.
   *
   * The Sales screen lists invoices beside register sales and sends anybody who
   * presses one here, because this is where an invoice can actually be edited,
   * converted and reversed. Landing on an unfiltered list of four hundred and
   * being told to find it again would make that a dead end.
   */
  const [params] = useSearchParams();
  /*
   * Arriving with a number in hand means the period is not the question — the
   * invoice could be from March. So that landing starts on everything, and a
   * shop opening the screen normally still starts on this month.
   */
  const arrivedFor = params.get('number') || '';
  const history = useHistoryFilter(arrivedFor ? 'all' : 'month', arrivedFor);
  /*
   * `?document=` is how the new-document page hands back what it just wrote.
   * Read as the opening value rather than watched, so closing the paper does
   * not immediately reopen it — the address is where you arrived from, not a
   * standing instruction.
   */
  const [viewing, setViewing] = useState(() => {
    const arrived = Number(params.get('document'));
    return Number.isInteger(arrived) && arrived > 0 ? arrived : null;
  });

  const load = useCallback(() => {
    // Load everything once so the tiles can show per-type counts.
    api.get('/documents').then((res) => {
      const all = res.data.documents;
      setDocuments(all);
      setCounts(
        all.reduce((acc, d) => {
          acc[d.doc_type] = (acc[d.doc_type] || 0) + 1;
          return acc;
        }, {}),
      );
    });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /*
   * The address wins where there is one. `filter` stays for the unfiltered
   * screen, which still exists — the Sales list sends anybody looking for one
   * invoice there, and it must not be narrowed to a kind they did not pick.
   */
  const showing = only || filter;

  const visible = (documents || []).filter(
    (d) =>
      (showing === 'all' || d.doc_type === showing) &&
      history.within(d.issue_date || d.created_at) &&
      history.matches(d.doc_number, d.party_name, d.notes),
  );

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={only ? `${TYPE_META[only].label}s` : 'Documents'}
        subtitle={only ? TYPE_META[only].effect : 'Quotations, orders, invoices and returns'}
        actions={
          /* On a screen that is one kind, the button already knows which —
             the type tiles on the form were a third choice for a job the shop
             had already made twice. It goes to a screen of its own now, so it
             can be reloaded, bookmarked and kept open in a tab. */
          <Button onClick={() => navigate(kind ? `/admin/documents/new/${kind}` : '/admin/documents/new')}>
            <Plus size={16} /> {only ? `New ${TYPE_META[only].label.toLowerCase()}` : 'New document'}
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {/* Type tiles double as the filter — on the screen that shows all four.
            On one kind's own screen the rail is already the switcher, and a
            second one that disagreed with the address would be worse than
            none. */}
        <div className={cx('mb-4 grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7', only ? 'hidden' : 'grid')}>
          <button
            onClick={() => setFilter('all')}
            className={cx(
              'flex flex-col items-start gap-1.5 rounded-xl px-4 py-3 text-left ring-1 transition',
              filter === 'all'
                ? 'bg-slate-900 text-white ring-slate-900'
                : 'bg-white text-slate-600 ring-slate-200 hover:ring-edge',
            )}
          >
            <LayoutGrid size={18} />
            <span className="text-sm font-medium">All</span>
            <span className={cx('tnum text-xs', filter === 'all' ? 'opacity-80' : 'text-slate-400')}>
              {documents?.length ?? '—'}
            </span>
          </button>

          {Object.entries(TYPE_META).map(([key, m]) => {
            const Icon = m.icon;
            const selected = filter === key;
            return (
              <button
                key={key}
                onClick={() => setFilter(key)}
                className={cx(
                  'pressable flex flex-col items-start gap-1.5 rounded-xl px-4 py-3 text-left ring-1 transition',
                  selected ? m.active : `bg-white ring-slate-200 hover:ring-edge ${m.tint.split(' ')[1]}`,
                )}
              >
                <Icon size={18} />
                <span className="text-sm leading-tight font-medium">{m.label}</span>
                <span className={cx('tnum text-xs', selected ? 'opacity-80' : 'text-slate-400')}>
                  {counts[key] ?? 0}
                </span>
              </button>
            );
          })}
        </div>

        <HistoryFilter
          filter={history}
          label="Search documents"
          placeholder="Search by number, name or note…"
        />

        <Card>
          {!documents ? (
            <div className="space-y-2 p-5">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-11" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <EmptyState
              icon={FileText}
              title="No documents"
              description="Create a quotation, invoice or purchase invoice to get started."
            />
          ) : (
            <table className="w-full text-sm">
              <thead className="border-b border-slate-100 text-left text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-2.5 font-medium">Number</th>
                  <th className="hidden px-3 py-2.5 font-medium sm:table-cell">Type</th>
                  <th className="px-3 py-2.5 font-medium">Party</th>
                  <th className="hidden px-3 py-2.5 font-medium md:table-cell">Date</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-5 py-2.5 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {visible.map((d) => (
                  <tr key={d.id} onClick={() => setViewing(d.id)} className="cursor-pointer hover:bg-slate-50/60">
                    <td className="px-5 py-2.5 font-medium text-slate-800">{d.doc_number}</td>
                    <td className="hidden px-3 py-2.5 sm:table-cell">
                      <span className="flex items-center gap-1.5 text-slate-500">
                        <span className={cx('rounded p-1', TYPE_META[d.doc_type]?.tint)}>
                          <TypeIcon type={d.doc_type} size={13} />
                        </span>
                        {TYPE_META[d.doc_type]?.label}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-slate-500">{d.party_name || '—'}</td>
                    <td className="hidden px-3 py-2.5 text-slate-500 md:table-cell">{d.issue_date}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={STATUS_TONES[d.status]}>{d.status}</Badge>
                    </td>
                    <td className="tnum px-5 py-2.5 text-right font-semibold text-slate-900">
                      {money(d.total)}
                      {/* What is still owed matters more than what it cost. */}
                      {(d.doc_type.endsWith('invoice') || TYPE_META[d.doc_type]?.returns) && d.paid_total > 0 && (
                        <span
                          className={cx(
                            'block text-xs font-normal',
                            d.outstanding > 0 ? 'text-amber-600' : 'text-brand-600',
                          )}
                        >
                          {d.outstanding > 0
                            ? `${money(d.outstanding)} ${TYPE_META[d.doc_type]?.returns ? 'to refund' : 'owing'}`
                            : TYPE_META[d.doc_type]?.returns
                              ? 'refunded'
                              : 'paid'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>


      {viewing && (
        <DocumentDetail
          id={viewing}
          onClose={() => setViewing(null)}
          onChanged={load}
          onConverted={(id) => setViewing(id)}
          onDeleted={() => {
            setViewing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------- new, on its own page */

/**
 * Raising a document on a screen of its own.
 *
 * This used to be a dialog, and a dialog is the wrong shape for the job. An
 * invoice is not a question with two answers — it is a supplier, a stock, a
 * currency and twenty lines typed off a delivery note, with a total that has to
 * be checked against a piece of paper on the counter. In a box floating over
 * the list it gets a fraction of the window, scrolls inside its own little
 * frame, and cannot be linked to, bookmarked, reloaded or left open in a tab
 * while somebody goes to look something up.
 *
 * On a page it has the whole window, it survives a reload, and the browser's
 * own back button means what it says. Each kind has its own address, so the
 * rail can link straight to "new purchase invoice" and a shop can keep one
 * open per tab the way it keeps one paper pad per job.
 */
export function DocumentNew() {
  const { kind } = useParams();
  const navigate = useNavigate();

  const startAs = KIND_PATHS[kind] || null;
  /* Back to the list this was started from, not to the top of the section. */
  const back = kind ? `/admin/documents/${kind}` : '/admin/documents';

  // A business paper is laid out for a sheet, whatever the till roll printed.
  usePageSize(A4);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={startAs ? `New ${TYPE_META[startAs].label.toLowerCase()}` : 'New document'}
        subtitle={startAs ? 'Saved as a draft — nothing moves until it is posted' : 'Pick what it is'}
        actions={
          <Button variant="secondary" onClick={() => navigate(back)}>
            <ArrowLeft size={16} /> Back to the list
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto max-w-6xl">
          <Card className="p-4 sm:p-6">
            <DocumentForm
              page
              startAs={startAs}
              onClose={() => navigate(back)}
              /* Straight to what was just written, rather than back to a list
                 to hunt for it. */
              onSaved={(id) => navigate(`${back}?document=${id}`)}
            />
          </Card>
        </div>
      </div>
    </div>
  );
}
