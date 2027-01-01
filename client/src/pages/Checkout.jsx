import { matchesSearch } from '../lib/search';
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BadgePercent,
  ChevronDown,
  HandCoins,
  LayoutGrid,
  Minus,
  PauseCircle,
  Plus,
  RotateCcw,
  Rows3,
  Search,
  Send,
  ShoppingCart,
  Smartphone,
  Tags,
  TicketPercent,
  Trash2,
  UserRound,
  Wrench,
  X,
} from 'lucide-react';
import api, { setAtRegister } from '../api';
import { looksLikeImei, whereIs } from '../components/HandsetFinder';
import { useLive } from '../lib/live';
import Receipt from '../components/Receipt';
import { HeldSalesDialog, HoldSaleDialog, ResumeIssues } from '../components/HeldSales';
import TakeInRepair from '../components/TakeInRepair';
import PaymentSheet from '../components/PaymentSheet';
import CustomerPicker from '../components/CustomerPicker';
import { createPortal } from 'react-dom';
import CashBox from '../components/CashBox';
import UnitPicker from '../components/UnitPicker';
import PhoneSaleDialog from '../components/PhoneSaleDialog';
import BuyHandsetModal from '../components/BuyHandsetModal';
import SellSim from '../components/SellSim';
import SendCredit from '../components/SendCredit';
import SittingSales from '../components/SittingSales';
import { ringUp } from '../lib/sales';
import { useNarrow } from '../lib/screen';
import { useWindowedGrid } from '../lib/windowedRows';
import { buzzBad, buzzGood, keepAwake, letSleep, tap } from '../lib/native';
import { useRevalidate } from '../lib/revalidate';
import { useOffline } from '../context/OfflineContext';
import { useLicence } from '../context/LicenceContext';
import { useT } from '../context/LanguageContext';
import MoneyInput from '../components/MoneyInput';
import {
  Button,
  EmptyState,
  Modal,
  ModalActions,
  ProductThumb,
  Skeleton,
  cx,
  money,
  useToast,
} from '../components/ui';
import { useSettings, lbp } from '../context/SettingsContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useAuth } from '../context/AuthContext';
import { useTabActive } from '../context/TabPaneContext';
import BarcodeScanner, { ScanButton, canScan } from '../components/BarcodeScanner';
import PackEditor from '../components/PackEditor';

/**
 * A request the screen can open without.
 *
 * Resolves to `fallback` instead of throwing, so one feature a shop has not
 * bought cannot take down the screen that sells everything else.
 */
const optional = (request, fallback) => request.then((res) => res.data).catch(() => fallback);


const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Things that cannot be sold out, whatever the stock column says.
 *
 * A service is something the shop does rather than something it has, and a
 * card is sold out of a carrier's credit rather than off a shelf. Both sit at
 * zero for ever, so anything that reasons about "in stock" has to know to skip
 * them — the tiles already did, and now so does hiding sold-out stock.
 */
const neverRunsOut = (p) => Boolean(p.is_service || p.wallet_id);

/** Where a half-rung sale waits while somebody looks at another page. */
const CART_KEY = 'pos_cart';

/**
 * What this line is going out at.
 *
 * A phone shop haggles. Until now the only answer to "make it two hundred" was
 * the whole-sale discount, which is the wrong instrument when one handset moved
 * on price and the case beside it did not — and it left the books saying the
 * phone sold at list with a discount on the basket, which is not what happened.
 * A price agreed on one line is recorded on that line, so the margin on the
 * phone is the margin on the phone.
 *
 * Typed in either currency, because half of what is quoted across this counter
 * is quoted in pounds. Nothing here touches the catalogue: the shelf price is
 * kept beside it and is one press away again.
 */
function LinePrice({ item, onClose, onSet }) {
  const t = useT();
  const { rate } = useSettings();
  const listed = item.listPrice ?? item.price;
  const [value, setValue] = useState(String(item.price));

  const asked = Number(value);
  const valid = value !== '' && Number.isFinite(asked) && asked >= 0;
  const changed = valid && round2(asked) !== round2(listed);

  return (
    <Modal open onClose={onClose} title={t('Price for this sale')} subtitle={item.name}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onSet(round2(asked));
        }}
        className="space-y-4"
      >
        <MoneyInput
          label={t('Price each')}
          name="linePrice"
          value={value}
          onChange={setValue}
          autoFocus
          hint={`${t('On the shelf')}: ${money(listed)}${rate > 0 ? ` · ${lbp(Math.round(listed * rate))}` : ''}`}
        />

        {/*
          * What it means for this sale, said in the terms it was argued in —
          * a customer asks for money off, not for a new unit price.
          */}
        {changed && (
          <p className="rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800 ring-1 ring-amber-200">
            {asked < listed
              ? `${money(round2(listed - asked))} off each, ${money(round2((listed - asked) * item.quantity))} off this line.`
              : `${money(round2(asked - listed))} more each than the shelf price.`}
          </p>
        )}

        {/* Zero is a giveaway with the stock still moving, which is what the
            Gift button is for — said here so nobody invents it with a price. */}
        {valid && round2(asked) === 0 && (
          <p className="text-xs text-slate-500">
            {t('At nothing, this is a gift — the Gift button says so on the receipt.')}
          </p>
        )}

        <ModalActions>
          {item.listPrice != null && item.listPrice !== item.price ? (
            <Button type="button" variant="secondary" className="flex-1" onClick={() => onSet(listed)}>
              {t('Back to')} {money(listed)}
            </Button>
          ) : (
            <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
              {t('Cancel')}
            </Button>
          )}
          <Button type="submit" className="flex-1" disabled={!valid}>
            {t('Use this price')}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

export default function Checkout() {
  /*
   * Is this the screen on show? The register stays mounted behind the other
   * tabs now (see TabPanes), so "mounted" no longer means "in front", and
   * everything below that used to mean the latter asks this instead.
   */
  const inFront = useTabActive();

  /*
   * While this page is on screen, every request says it is the register's —
   * which is what sends a refund out of the drawer rather than out of the
   * shop's main cash. Cleared the moment it is left. See api.js.
   *
   * On show, not merely mounted: with the register alive behind the back
   * office, "mounted" would have every expense and every refund written from
   * the Sales screen claim the drawer — which is what happened.
   *
   * A layout effect, so it has run before any child's effect sends the first
   * request of a return to this tab.
   */
  useLayoutEffect(() => {
    if (!inFront) return undefined;
    setAtRegister(true);
    return () => setAtRegister(false);
  }, [inFront]);

  const toast = useToast();
  const confirm = useConfirm();
  const searchRef = useRef(null);
  const { rate, toLbp } = useSettings();
  const { refreshQueue } = useOffline();
  // What this shop actually bought — see lib/nav.js.
  const { hasModule } = useLicence();
  const t = useT();
  // Keyboard advice belongs on things with keyboards.
  const narrow = useNarrow();
  /*
   * On a phone the register is two screens rather than two panes.
   *
   * 767.98px is `--breakpoint-desk` (48rem) less a hair — the width the `desk:`
   * classes take over at. What the stylesheet does and what this decides must
   * not disagree about where the line is, and they did: this used to say
   * 1023px, so a 900-pixel tablet got the two-pane layout from the classes and
   * the phone's behaviour from the code.
   */
  const compact = useNarrow('(max-width: 767.98px)');

  /*
   * Which of the two screens a phone is on.
   *
   * The counter's own order is: the sale is the thing, and the shelf is how
   * you add to it. On a desktop both are on screen at once and the question
   * does not arise. On a phone it used to be answered the other way round —
   * the shelf was the page and the sale was a sheet you pulled up — which
   * meant the running total, the customer, the discount and the Charge button
   * were all behind a gesture, and a shop with nineteen hundred products
   * scrolled a long way past them.
   *
   * So the sale is the page, and the shelf is somewhere you go: press Add
   * item, search or scan, tap what you are selling, come back. The shelf is
   * kept mounted behind the sale rather than unmounted with it, so coming back
   * to it returns to the same place in the same list.
   */
  const [picking, setPicking] = useState(false);

  /*
   * Who is buying: the public, or the trade.
   *
   * A shop here does not have one price for a thing. The man who runs the
   * repair place two streets over buys chargers by the box and pays what a
   * shop pays; the customer who walks in for one pays what the sticker says.
   * Until now the cashier retyped every line by hand for the first man, which
   * is slow at the counter and wrong about as often as it is right.
   *
   * A whole-sale switch rather than a per-line one, because that is the shape
   * of the fact: it is not this charger that is being sold at trade, it is
   * this customer who is in the trade.
   *
   * It resets to retail on every sale, deliberately — a till left in trade
   * mode after the wholesaler has gone is a day of sales at cost that nobody
   * notices until the month is counted.
   */
  const [trade, setTrade] = useState(false);

  /*
   * The screen stays on while the register is open, and only while it is.
   *
   * A phone locks after thirty seconds. On a counter that means the till goes
   * black between one customer and the next and every sale begins with a
   * passcode — which is the single thing that would stop a shop using a phone
   * as a till at all.
   *
   * Released on the way out, because holding a shop's phone awake all day
   * while somebody reads a report is their battery, not ours.
   */
  useEffect(() => {
    if (!inFront) return undefined;
    keepAwake();
    return () => letSleep();
  }, [inFront]);

  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  /*
   * The credit behind the cards. A cashier selling recharge needs to see the
   * wallet running out before a customer is standing there waiting for a code
   * the shop cannot produce.
   */
  const [wallets, setWallets] = useState([]);
  const [taxRate, setTaxRate] = useState(0);
  // What the shop calls it on a receipt — VAT, TVA, or its own word.
  const [taxName, setTaxName] = useState('Tax');
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState('all');
  /*
   * The cart survives leaving this screen.
   *
   * It is somebody's actual sale, half rung up, with a customer standing
   * there. Before tabs there was no ordinary way to leave the register
   * mid-sale; now there is — checking a price, looking up a repair — and
   * losing the cart on the way back would make that a trap rather than a
   * feature.
   *
   * Session storage, not local: a sale belongs to whoever is at the counter
   * now. A till reopened tomorrow morning must not offer the night's abandoned
   * cart to whoever opens it. Anything meant to outlive the sitting is a held
   * sale, which is a deliberate act with a name on it.
   */
  const [cart, setCart] = useState(() => {
    try {
      const kept = JSON.parse(sessionStorage.getItem(CART_KEY) || '[]');
      return Array.isArray(kept) ? kept : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      if (cart.length) sessionStorage.setItem(CART_KEY, JSON.stringify(cart));
      else sessionStorage.removeItem(CART_KEY);
    } catch {
      /* A full or blocked store must not stop anybody selling. */
    }
  }, [cart]);
  /*
   * A discount, and which of the three things it is.
   *
   * "Ten per cent off", "call it fifty dollars" and "knock off two hundred
   * thousand" are all normal at a counter, and none of them should need the
   * cashier to work out what the other two come to.
   */
  const [discountValue, setDiscountValue] = useState(0);
  const [discountMode, setDiscountMode] = useState('percent');
  /*
   * Whether the controls for it are showing. Not part of the sale — a held
   * sale resumed with a discount on it says so on the chip, and opening the
   * box is a thing somebody does, not a thing the sale carries.
   */
  const [discountOpen, setDiscountOpen] = useState(false);
  /*
   * Whether the working under the total is showing — the discount chip, the
   * subtotal, the tax. A shop that never discounts and pays no tax was looking
   * at three lines that only ever restated the total, on the panel where
   * height is worth most. Remembered on the device: it is a preference about
   * this counter's screen, not about any sale.
   */
  const [breakdownOpen, setBreakdownOpen] = useState(
    () => localStorage.getItem('pos_cart_breakdown') !== 'closed',
  );
  const toggleBreakdown = () => {
    const next = !breakdownOpen;
    setBreakdownOpen(next);
    localStorage.setItem('pos_cart_breakdown', next ? 'open' : 'closed');
    if (!next) setDiscountOpen(false);
  };

  const [paymentOpen, setPaymentOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState(null);
  /*
   * Bumped after every completed sale. The cashbox panel watches it, so the
   * drawer's figure follows the till instead of going stale the moment a
   * customer pays — which is exactly when it is being read.
   */
  const [salesMade, setSalesMade] = useState(0);
  const [customer, setCustomer] = useState(null);
  // The serialised product waiting for the cashier to say which handset.
  const [pickingUnitFor, setPickingUnitFor] = useState(null);
  /* The cart line whose price is being argued over, if any. */
  const [pricing, setPricing] = useState(null);
  // The handset picked, waiting on its price, gifts and accounts.
  const [sellingUnit, setSellingUnit] = useState(null);
  // Buying a phone happens at the counter too, not only in the back office.
  const [buyingHandset, setBuyingHandset] = useState(false);
  // A phone left in for repair. Counter work, so it starts at the counter.
  const [takingRepair, setTakingRepair] = useState(false);
  // This till's sales, over the register rather than away from it.
  const [showingSales, setShowingSales] = useState(false);
  // A SIM sold by its number, and calling credit sent by SMS. Both are counter
  // work with their own dialog, and neither is a product on the shelf.
  const [sellingSim, setSellingSim] = useState(false);
  const [sendingCredit, setSendingCredit] = useState(false);
  /*
   * Who walked out with the phone, and what the shop set up for them. Most
   * buyers never become a customer account — what is needed months later is a
   * name, a number, and the iCloud they have forgotten.
   */
  const [buyer, setBuyer] = useState({ name: '', phone: '' });
  const [accounts, setAccounts] = useState([]);
  /*
   * Who sold it, for the incentive on the sale. Everybody on the payroll is
   * offered; `undefined` means "nobody has said", which falls back to the
   * cashier's own record when they are on the payroll themselves — the common
   * case in a small shop — and null means "nobody", said on purpose.
   */
  const [salespeople, setSalespeople] = useState([]);
  const [salespersonId, setSalespersonId] = useState(undefined);

  /**
   * The customer on the sale, and the paperwork that follows from it.
   *
   * Picking a customer at the register is the shop saying who this sale is
   * for. Everything after it used to ask again: the handset dialog wants a
   * buyer's name, the SIM dialog wants a buyer's name and number, the credit
   * dialog wants a number — the same person typed two and three times over,
   * with a customer standing there.
   *
   * So the name and number come with them. Only into what is still blank: a
   * cashier who has already typed a different name meant it — the account is
   * often the father and the handset is for the son — and this must never
   * overwrite that.
   */
  function chooseCustomer(picked) {
    setCustomer(picked);
    if (!picked) return;
    setBuyer((b) => ({
      name: b.name || picked.name || '',
      phone: b.phone || picked.phone || '',
    }));
  }
  /*
   * Sales put to one side. The count sits on the button so a cart parked by the
   * morning shift is visible to the afternoon one without anybody going looking
   * for it.
   */
  const [heldCount, setHeldCount] = useState(0);
  const [heldDialog, setHeldDialog] = useState(null);
  const [resumeIssues, setResumeIssues] = useState(null);

  /*
   * What the till needs, and what it merely likes to have.
   *
   * These were one `Promise.all`, which means they were one thing: any of the
   * five failing threw before the first `setState`, so the products were never
   * put on the screen and the grid sat on its loading skeletons for ever, with
   * no error and nothing to press.
   *
   * That is not hypothetical. `/wallets` is behind the `cards` module, and a
   * shop that had not bought recharge cards got a 403 there — so a feature it
   * had never asked for silently took away the ability to sell anything at all.
   * The screen showed grey rectangles where its own stock should be.
   *
   * So: three requests that the register cannot open without, and two that it
   * can. An optional one that fails costs its own feature — the wallet button,
   * the held-sales count — and nothing else.
   */
  const loadData = useCallback(async () => {
    const [productsRes, categoriesRes, taxRes] = await Promise.all([
      api.get('/products', { params: { activeOnly: 'true' } }),
      api.get('/products/categories'),
      api.get('/orders/tax-rate'),
    ]);
    setProducts(productsRes.data.products);
    /*
     * Only the ones a shop asked for on the counter screen. An imported
     * catalogue brings its supplier's filing with it — forty families, most of
     * which mean nothing here — and the chip row became a wall of words to read
     * past on the way to the products. Chosen per category in Products →
     * Categories.
     */
    setCategories(categoriesRes.data.categories.filter((c) => c.on_register));
    setTaxRate(taxRes.data.taxRate);
    setTaxName(taxRes.data.taxName || 'Tax');
    /* Optional: a shop without the staff module has nobody to name. */
    api
      .get('/employees/salespeople')
      .then((res) => setSalespeople(res.data.salespeople || []))
      .catch(() => setSalespeople([]));
    // Shown as soon as there is something to sell, rather than waiting on the
    // parts of the screen that are allowed to be missing.
    setLoading(false);

    const [wallets, held] = await Promise.all([
      optional(api.get('/wallets', { params: { activeOnly: 'true' } }), { wallets: [] }),
      optional(api.get('/held-sales'), { count: 0 }),
    ]);
    setWallets(wallets.wallets ?? []);
    setHeldCount(held.count ?? 0);
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  /* And again, quietly, whenever this screen is looked at afresh — see
     lib/revalidate.js. */
  useRevalidate(loadData);
  /* And whatever another screen just sold, moved or repriced. */
  useLive(loadData);

  /*
   * What one of these costs the person standing in front of the till.
   *
   * The fallback is the retail price, and it is not a rounding: most of a
   * catalogue has no trade price at all, and a shop switched into wholesale
   * must not start selling the rest of its stock at zero.
   */
  /*
   * A price set in pounds is the pounds; the dollars are that figure at the
   * day's rate. Priced the other way round — dollars kept to the cent,
   * multiplied back — 300,000 LL came up as 301,000 on the counter, and when
   * the rate moved the pound price moved with it though nobody had changed it.
   */
  const lbpPriceOf = useCallback(
    (product) =>
      product.price_lbp > 0 &&
      rate > 0 &&
      !(trade && product.wholesale_price !== null && product.wholesale_price !== undefined)
        ? Number(product.price_lbp)
        : null,
    [trade, rate],
  );
  const priceOf = useCallback(
    (product) => {
      const pounds = lbpPriceOf(product);
      if (pounds !== null) return Math.round((pounds / rate) * 100) / 100;
      return trade && product.wholesale_price !== null && product.wholesale_price !== undefined
        ? product.wholesale_price
        : product.price;
    },
    [trade, rate, lbpPriceOf],
  );
  /* The pounds a cart line is worth, exactly, or null when they follow the rate. */
  const exactLbp = (item) =>
    item.price_lbp != null && !item.isGift && (item.listPrice == null || item.listPrice === item.price)
      ? Number(item.price_lbp)
      : null;

  const addToCart = useCallback(
    (product, quantity = 1, unit = null) => {
      let outcome = 'added';
      setCart((prev) => {
        /*
         * A serialised product never merges: two iPhones are IMEI A and IMEI B,
         * each with its own line, its own cost and its own row on the receipt.
         */
        if (unit) {
          if (prev.some((i) => i.unitId === unit.id)) {
            outcome = 'duplicate';
            return prev;
          }
          return [
            ...prev,
            {
              lineKey: `${product.id}:${unit.id}`,
              productId: product.id,
              unitId: unit.id,
              imei: unit.imei,
              name: product.name,
              sku: product.sku,
              price: priceOf(product),
              price_lbp: lbpPriceOf(product),
              stock: 1,
              image_url: product.image_url,
              image_emoji: product.image_emoji,
              // A serialised handset costs what that handset cost, not the
              // product's average — the point of tracking units is that this
              // one's margin is its own.
              cost: unit.cost ?? product.cost ?? null,
              quantity: 1,
            },
          ];
        }

        /*
         * Two kinds of line with no shelf behind them, and so nothing to cap a
         * quantity against.
         *
         * A card spends the wallet's credit, which is settled with the supplier
         * rather than at the counter. A **service** is not a thing at all — it
         * is an hour of somebody's time, a fitting, a delivery — and a shop
         * cannot run out of doing something.
         *
         * The server already knows this (see lib/stock.js) and the tile is no
         * longer greyed out at zero, but the cart kept its own count and capped
         * the line here: the first press added the service and the second took
         * it straight back off with "Only 0 of Screen fitting in stock". Three
         * places had to agree and only two of them did.
         */
        const unlimited = Boolean(product.wallet_id || product.is_service);

        /*
         * A validity card that is going to sell the days and move no credit.
         *
         * Worth saying here rather than only on the Cards screen, because this
         * is where somebody finds out: they sell one, go and look at the
         * carrier balance, and it is still zero. The setup is a press away in
         * the back office and this is the moment they would want to know.
         */
        const noCreditSetUp =
          Boolean(product.validity_days) &&
          !(product.credit_recovered > 0 && product.credit_wallet_id);

        const existing = prev.find((i) => i.productId === product.id && !i.unitId);
        const inCart = existing?.quantity || 0;
        if (!unlimited && inCart + quantity > product.stock) {
          outcome = 'capped';
          return prev;
        }
        if (existing) {
          return prev.map((i) =>
            i.productId === product.id && !i.unitId ? { ...i, quantity: i.quantity + quantity } : i,
          );
        }
        return [
          ...prev,
          {
            lineKey: String(product.id),
            productId: product.id,
            unitId: null,
            name: product.name,
            sku: product.sku,
            price: priceOf(product),
            price_lbp: lbpPriceOf(product),
            stock: product.stock,
            unlimited,
            noCreditSetUp,
            image_url: product.image_url,
            image_emoji: product.image_emoji,
            // What is in the pack, so the line can say what goes in the bag.
            bundleOf: product.bundleOf || null,
            /*
             * What it cost the shop.
             *
             * Copied onto the line rather than looked up when it is needed:
             * the cart is what the margin beside it is computed from, and a
             * line without this made every sale look like it made nothing.
             */
            cost: product.cost ?? null,
            quantity,
          },
        ];
      });
      if (outcome === 'capped') {
        toast(`Only ${product.stock} of ${product.name} in stock`, 'warning');
      }
      if (outcome === 'duplicate') {
        toast('That handset is already on this sale', 'warning');
      }
      return outcome;
    },
    [toast, priceOf],
  );

  /** Scan or type an exact barcode/SKU and press Enter to add it. */
  async function handleScan(code) {
    try {
      const res = await api.get('/products/lookup', { params: { code } });
      const product = res.data.product;
      if (!product.wallet_id && !product.is_service && product.stock <= 0) {
        toast(`${product.name} is out of stock`, 'error');
        return;
      }
      if (product.tracks_units) {
        setPickingUnitFor(product);
        setSearch('');
        return;
      }
      if (addToCart(product) === 'added') sayAdded(product.name);
      setSearch('');
    } catch (err) {
      /*
       * Not a barcode the catalogue knows — but a run of digits that long is
       * an IMEI, and the handset itself may well be on the shelf. One of ours
       * and available here goes straight on the sale; anything else, the
       * cashier is told where it is rather than "product not found".
       */
      if (err.response?.status === 404 && looksLikeImei(code) && (await scanHandset(code))) return;
      toast(err.response?.data?.error || 'Product not found', 'error');
    }
  }

  async function scanHandset(code) {
    try {
      const res = await api.get('/units/find', { params: { imei: code } });
      const { unit, available, here } = res.data;
      const product = unit && products.find((p) => p.id === unit.product_id);
      if (unit && available && here && product) {
        setSellingUnit({ product, unit });
        setSearch('');
        return true;
      }
      toast(whereIs(res.data), 'warning');
      setSearch('');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Say a thing joined the sale, in whichever way this screen can.
   *
   * A toast is right at a counter machine, where it appears in a corner of a
   * wide screen and nothing is behind it. On the phone's picker it lands on
   * top of the search box and the shelves — the two controls somebody is about
   * to use next — and tapping four things stacks four of them there.
   *
   * On that screen the confirmation is already on the screen and larger than a
   * toast: the count in the bar at the top and the total on the button under
   * the thumb both change. So the phone gets a tap it can feel instead of a
   * notice in its way.
   */
  const sayAdded = useCallback(
    (name) => {
      if (compact && picking) {
        tap();
        return;
      }
      toast(`Added ${name}`);
    },
    [compact, picking, toast],
  );

  const walletById = useMemo(() => new Map(wallets.map((w) => [w.id, w])), [wallets]);

  /*
   * The shelf lags one frame behind the box, on purpose.
   *
   * `search` drives the input, so what is typed appears the instant it is
   * typed. `deferredSearch` drives the shelf, and React is allowed to drop a
   * stale render of it when another key arrives — so a cashier typing quickly
   * gets every character on screen at once instead of the shelf re-filtering
   * between each one. Without it the input is only ever as fast as the slowest
   * thing that reads it.
   */
  const deferredSearch = useDeferredValue(search);

  /*
   * Whether the shelf shows what it hasn't got.
   *
   * A sold-out tile is not useless — it answers "do you have any?" without the
   * cashier walking to the back — but a shop whose catalogue is mostly things
   * it once stocked is scrolling past grey rectangles to reach what it can
   * actually sell. Which of those two shops this is, is not something to guess
   * at, so it is a switch, and it is remembered per till like the shelf's own
   * shape.
   */
  const [hideSoldOut, setHideSoldOut] = useState(
    () => localStorage.getItem('pos_hide_sold_out') === 'true',
  );

  function chooseHideSoldOut(next) {
    setHideSoldOut(next);
    localStorage.setItem('pos_hide_sold_out', String(next));
  }

  /*
   * Everything the search box and that switch allow, before the category tabs
   * get a say.
   *
   * Split out from the line below so each tab can carry the number of things
   * it would actually show — a count that has to be measured after the search
   * and after sold-out are applied, or a tab reads "12" and opens on nothing.
   */
  const shelfMatches = useMemo(() => {
    const term = deferredSearch.trim().toLowerCase();
    return products.filter((p) => {
      if (hideSoldOut && !neverRunsOut(p) && p.stock <= 0) return false;
      /* Words in any order, across name, code and barcode — see
         lib/search.js. "phone case" has to find PHONE NEW CASE. */
      return matchesSearch(term, p.name, p.sku, p.barcode);
    });
  }, [products, deferredSearch, hideSoldOut]);

  const filteredProducts = useMemo(
    () =>
      shelfMatches.filter((p) => activeCategory === 'all' || p.category_id === activeCategory),
    [shelfMatches, activeCategory],
  );

  /*
   * Which way the tab strip carries on, so its edges can say so.
   *
   * Measured rather than assumed: whether twelve shelves overflow depends on
   * their names, the text size somebody has chosen and how wide this half of
   * the screen is, none of which can be known from here.
   */
  const tabsRef = useRef(null);
  const [tabsMore, setTabsMore] = useState({ before: false, after: false });

  const measureTabs = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const room = el.scrollWidth - el.clientWidth;
    /* Right-to-left makes scrollLeft negative in every current browser, so it
       is the distance from each end that is measured, not the sign. */
    const from = Math.abs(el.scrollLeft);
    setTabsMore((was) => {
      const now = { before: from > 4, after: room - from > 4 };
      return was.before === now.before && was.after === now.after ? was : now;
    });
  }, []);

  /* Again whenever the strip's contents or the room for them changes. */
  useEffect(() => {
    measureTabs();
    const el = tabsRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(measureTabs);
    watch.observe(el);
    return () => watch.disconnect();
  }, [measureTabs, categories]);

  const tabsMask = useMemo(() => {
    if (!tabsMore.before && !tabsMore.after) return undefined;
    return `linear-gradient(to right, ${
      tabsMore.before ? 'transparent 0, #000 24px' : '#000 0'
    }, ${tabsMore.after ? '#000 calc(100% - 24px), transparent 100%' : '#000 100%'})`;
  }, [tabsMore]);

  /** How many each tab would show, so the tabs can say. */
  const shelfCounts = useMemo(() => {
    const counts = new Map();
    for (const p of shelfMatches) {
      counts.set(p.category_id, (counts.get(p.category_id) ?? 0) + 1);
    }
    return counts;
  }, [shelfMatches]);

  /*
   * Whether anything is being hidden right now, which is what makes an empty
   * shelf explicable rather than alarming.
   */
  const soldOutHidden = useMemo(() => {
    if (!hideSoldOut) return 0;
    const term = deferredSearch.trim().toLowerCase();
    return products.filter(
      (p) =>
        !neverRunsOut(p) &&
        p.stock <= 0 &&
        (activeCategory === 'all' || p.category_id === activeCategory) &&
        matchesSearch(term, p.name, p.sku, p.barcode),
    ).length;
  }, [products, deferredSearch, hideSoldOut, activeCategory]);

  /*
   * Only the tiles somebody can see — see lib/windowedRows.js. A shop with
   * nineteen hundred products was putting nineteen hundred cards in the page
   * and reconciling all of them on every keystroke.
   */
  /*
   * Cards or rows, and the shop's own answer is remembered.
   *
   * A card carries a picture and is quick to aim at with a finger — the right
   * shape for a counter selling forty things somebody recognises by sight. A
   * shop with two thousand lines of accessories knows them by name and price,
   * and for that a card is mostly whitespace: four fit across where fourteen
   * rows fit down.
   *
   * Neither is right for both shops, so it is a button rather than a decision
   * made here.
   */
  const [shelfView, setShelfView] = useState(
    () => localStorage.getItem('pos_shelf_view') || 'grid',
  );
  const asList = shelfView === 'list';

  function chooseShelfView(next) {
    setShelfView(next);
    localStorage.setItem('pos_shelf_view', next);
  }

  const shelf = useWindowedGrid({
    count: filteredProducts.length,
    estimate: asList ? 56 : 132,
    // A row is a third the height of a card, so the window has to be measured
    // again when the shape changes — see lib/windowedRows.js.
    resetOn: shelfView,
  });

  /**
   * Everything settled in the sale dialog, put into the cart at once.
   *
   * The gifts are ordinary lines marked as gifts rather than something attached
   * to the phone: each one leaves stock in its own right, and the receipt has
   * to show what the customer actually walked out with.
   */
  function addPhoneToCart(product, unit, details) {
    setCart((prev) => {
      if (prev.some((i) => i.unitId === unit.id)) return prev;

      const lines = [
        {
          lineKey: `${product.id}:${unit.id}`,
          productId: product.id,
          unitId: unit.id,
          imei: unit.imei,
          name: product.name,
          sku: product.sku,
          price: details.price,
          discount: details.discount,
          stock: 1,
          image_url: product.image_url,
          image_emoji: product.image_emoji,
          // This handset's own cost — see the note on the other unit line.
          cost: unit.cost ?? product.cost ?? null,
          quantity: 1,
        },
      ];

      for (const g of details.gifts) {
        // Keyed to the handset so two phones can each carry the same freebie.
        if (prev.some((i) => i.lineKey === `gift:${unit.id}:${g.productId}`)) continue;
        lines.push({
          lineKey: `gift:${unit.id}:${g.productId}`,
          productId: g.productId,
          unitId: null,
          name: g.name,
          price: 0,
          stock: g.stock,
          quantity: 1,
          isGift: true,
        });
      }

      return [...prev, ...lines];
    });

    // The buyer belongs to the sale, not the line — the last one named wins,
    // which is what a counter would expect when two phones go out together.
    if (details.buyerName || details.buyerPhone) {
      setBuyer({ name: details.buyerName, phone: details.buyerPhone });
    }
    if (details.accounts.length) setAccounts((a) => [...a, ...details.accounts]);

    toast(`Added ${product.name} · ${unit.imei}`);
  }

  /**
   * Everything on screen that belongs to this sale but is not a cart line.
   *
   * Held alongside the lines so picking the sale back up puts the cashier
   * exactly where they stood — the customer on the account, the buyer's name
   * for the phone, the discount already agreed. A cart restored without them is
   * a sale that has to be set up twice.
   */
  const saleContext = () => ({ discountValue, discountMode, customer, buyer, accounts });

  function applyHeldSale(held, issues, count) {
    const context = held.context || {};

    /*
     * The lines come back as they were typed — a negotiated price stays
     * negotiated — but what is on the shelf is read again. Otherwise the
     * quantity stepper would still be capped at yesterday's stock, and the
     * cashier would only find out at the moment they take the money.
     */
    const current = new Map(products.map((p) => [p.id, p]));
    setCart(
      (held.cart || []).map((linefromHold) => {
        const product = current.get(linefromHold.productId);
        if (!product || linefromHold.unitId) return linefromHold;
        return {
          ...linefromHold,
          stock: product.stock,
          unlimited: Boolean(product.wallet_id || product.is_service),
        };
      }),
    );
    /*
     * `discountPercent` is what a sale held before any of this existed carries,
     * so an old one picked up today still comes back with its discount.
     */
    setDiscountValue(context.discountValue ?? context.discountPercent ?? 0);
    setDiscountMode(context.discountMode || 'percent');
    setCustomer(context.customer ?? null);
    setBuyer(context.buyer ?? { name: '', phone: '' });
    setAccounts(context.accounts ?? []);
    setHeldDialog(null);
    if (typeof count === 'number') setHeldCount(count);
    // Only if something actually moved underneath it — an unchanged sale should
    // come back without a dialog in the way.
    if (issues?.length) setResumeIssues(issues);
  }

  /**
   * What actually goes in this pack, for this sale.
   *
   * On the line rather than on the product: a cashier meeting one customer's
   * request must not redefine the pack for everybody after them. The server
   * freezes what is sent here against the sold line, so a refund puts back the
   * blue case that went out rather than the black one the catalogue names.
   *
   * `null` puts the line back to the catalogue's version, which is not the same
   * as sending the catalogue's list — an untouched pack sends nothing at all,
   * and goes on meaning "whatever the pack is" right up until it is sold.
   */
  function setPackParts(lineKey, parts) {
    setCart((prev) =>
      prev.map((i) => {
        if (i.lineKey !== lineKey) return i;
        if (!parts) return { ...i, components: null, cost: i.listCost ?? i.cost, stock: i.listStock ?? i.stock };

        /*
         * The cost and the ceiling follow the parts.
         *
         * Both were the catalogue's answers about the catalogue's pack, and
         * leaving them would show a margin worked out from a case that is not
         * in the bag and let the quantity be nudged past what the swapped-in
         * shelf can make. The server is the authority on both; this is so the
         * cashier sees the truth while the customer is still standing there.
         */
        const shelfOf = (id) => products.find((p) => p.id === id)?.stock ?? 0;
        const costOfPart = (id) => Number(products.find((p) => p.id === id)?.cost) || 0;

        return {
          ...i,
          components: parts,
          // Kept so "back to normal" has something to go back to.
          listCost: i.listCost ?? i.cost,
          listStock: i.listStock ?? i.stock,
          cost: round2(parts.reduce((sum, c) => sum + costOfPart(c.productId) * c.quantity, 0)),
          stock: Math.min(...parts.map((c) => Math.floor(shelfOf(c.productId) / (c.quantity || 1)))),
        };
      }),
    );
  }

  /** Give a line away: no money, but the stock still moves. */
  function toggleGift(lineKey) {
    setCart((prev) => prev.map((i) => (i.lineKey === lineKey ? { ...i, isGift: !i.isGift } : i)));
  }

  /**
   * What this one is going out at, today, for this customer.
   *
   * Haggling is how a phone is sold here, and until now the only way to meet a
   * price was the whole-sale discount — which is the wrong instrument when one
   * handset moved and the case beside it did not. The catalogue is untouched:
   * this is the line's price, and `listPrice` keeps what the shelf says so the
   * change stays visible and reversible while the cart is open.
   *
   * Not behind a permission of its own, deliberately. The discount box on this
   * same screen already lets anybody standing here take money off the total,
   * so gating this and not that would be a lock on one door of two — and the
   * sale records what was actually charged either way, which is what the
   * profit report reads.
   */
  function setLinePrice(lineKey, price) {
    setCart((prev) =>
      prev.map((i) =>
        i.lineKey === lineKey
          ? { ...i, price, listPrice: i.listPrice ?? i.price }
          : i,
      ),
    );
  }

  /**
   * Switch the whole sale between retail and trade prices.
   *
   * Everything already on the cart is re-priced, because the switch is about
   * the customer rather than about one line — realising halfway through that
   * this is the man from the repair shop should not mean starting the sale
   * again.
   *
   * With one exception: a line whose price was typed by hand is left as it was
   * typed. Somebody stood at the counter and agreed that figure out loud, and
   * quietly replacing it with a catalogue price is the one thing this must not
   * do. `listPrice` is set only by `setLinePrice`, so it is exactly the mark of
   * a line that was argued over.
   */
  function setTradePrices(on) {
    setTrade(on);
    setCart((prev) =>
      prev.map((i) => {
        if (i.listPrice !== undefined && i.listPrice !== null) return i;
        const product = products.find((p) => p.id === i.productId);
        if (!product) return i;
        const price =
          on && product.wholesale_price !== null && product.wholesale_price !== undefined
            ? product.wholesale_price
            : product.price;
        return price === i.price ? i : { ...i, price };
      }),
    );
  }

  /** How many lines the switch above will actually move, for the tally beside it. */
  const tradeLines = trade
    ? cart.filter((i) => {
        const product = products.find((p) => p.id === i.productId);
        return product?.wholesale_price !== null && product?.wholesale_price !== undefined;
      }).length
    : 0;

  function updateQuantity(lineKey, quantity) {
    setCart((prev) =>
      prev.flatMap((i) => {
        if (i.lineKey !== lineKey) return [i];
        if (quantity <= 0) return [];
        return [{ ...i, quantity: i.unlimited ? quantity : Math.min(quantity, i.stock) }];
      }),
    );
  }

  /*
   * A phone handed over as part of this sale.
   *
   * Held here rather than saved when the dialog closes: the handset, the money
   * and the sale have to land together. A trade-in written down against a sale
   * that then failed leaves the shop holding stock it never bought and a
   * customer holding a phone it thinks it sold.
   */
  const [tradeIn, setTradeIn] = useState(null);
  const [scanning, setScanning] = useState(false);
  /*
   * The header's slot, once the shell has painted it.
   *
   * Held in state rather than read straight from the DOM: on the first render
   * the node does not exist yet, and a portal into null is a strip that never
   * appears until something else happens to re-render this page.
   */
  const [headerSlot, setHeaderSlot] = useState(null);
  const [counterSlot, setCounterSlot] = useState(null);
  useEffect(() => {
    setHeaderSlot(document.getElementById('pos-header-slot'));
    setCounterSlot(document.getElementById('pos-header-counter'));
  }, []);
  /*
   * Whether the customer and the counter's buttons go up into the bar or stay
   * in the cart. The bar's slot only exists from the `desk` width (48rem, see
   * index.css); below that the bar is full and the cart keeps the row. Decided
   * here rather than by hiding one of two copies, because two pickers would be
   * two sets of state and two "Add customer" buttons for a test to find.
   */
  const counterInBar = useNarrow('(min-width: 48rem)') && Boolean(counterSlot) && inFront;
  // The pack somebody is changing the contents of, or null.
  const [editingPack, setEditingPack] = useState(null);
  const { can, user } = useAuth();
  const soldBy =
    salespersonId === undefined
      ? (salespeople.find((s) => s.user_id === user?.id) ?? null)
      : (salespeople.find((s) => s.id === salespersonId) ?? null);

  const subtotal = round2(
    cart.reduce(
      (sum, i) => sum + (i.isGift ? 0 : i.price * i.quantity - (i.discount || 0)),
      0,
    ),
  );
  const discountAmount = Math.min(
    subtotal,
    round2(
      discountMode === 'percent'
        ? subtotal * (Number(discountValue) / 100)
        : discountMode === 'lbp'
          ? (rate > 0 ? Number(discountValue) / rate : 0)
          : Number(discountValue) || 0,
    ),
  );
  /** The discount as it was asked for — "10% off", "$5 off", "500,000 LL off". */
  const discountLabel = `${
    discountMode === 'percent'
      ? `${Number(discountValue) || 0}%`
      : discountMode === 'lbp'
        ? lbp(Number(discountValue) || 0)
        : money(Number(discountValue) || 0)
  } ${t('off')}`;

  const taxableAmount = round2(subtotal - discountAmount);
  const tax = round2(taxableAmount * taxRate);
  const total = round2(taxableAmount + tax);
  /*
   * The total in pounds. Lines priced in pounds add up in pounds; the rest is
   * the dollar figure at the rate. A discount or tax puts the whole thing back
   * through the dollars, because a share of a pound price is not a round
   * number of pounds anyway.
   */
  const totalLbp = (() => {
    if (!(rate > 0)) return 0;
    if (discountAmount > 0 || tax > 0 || tradeIn) return toLbp(total);
    let pounds = 0;
    let dollars = 0;
    for (const item of cart) {
      const exact = exactLbp(item);
      if (exact !== null) pounds += exact * item.quantity;
      else dollars += item.price * item.quantity;
    }
    return pounds + (dollars > 0 ? toLbp(dollars) : 0);
  })();

  /*
   * What the shop stands to make on the sale in front of it.
   *
   * The figure a shopkeeper wants before agreeing to a price, not after — the
   * whole reason a counter haggles is to find out how far down it can go, and
   * working that out on paper while a customer waits is how a shop sells at a
   * loss and finds out at the end of the month.
   *
   * Tax is not in it. Tax is collected, not earned; counting it as margin would
   * flatter every line by whatever the government's share is.
   *
   * A gift is priced at nothing and still cost what it cost, so it drags the
   * figure down — which is exactly what giving something away does.
   */
  const costOf = (i) =>
    i.unit?.cost ?? (i.cost === null || i.cost === undefined ? null : Number(i.cost));
  const priced = cart.filter((i) => costOf(i) !== null);
  const unknownCost = cart.length - priced.length;
  const cartCost = round2(priced.reduce((sum, i) => sum + costOf(i) * i.quantity, 0));
  const cartTakings = round2(
    priced.reduce((sum, i) => sum + (i.isGift ? 0 : i.price * i.quantity - (i.discount || 0)), 0),
  );
  // The whole-sale discount comes off the margin, not off the cost.
  const cartProfit = round2(cartTakings - cartCost - discountAmount);
  const cartMargin = cartTakings > 0 ? Math.round((cartProfit / cartTakings) * 100) : 0;
  /*
   * What somebody actually hands over — allowed to be negative, which is the
   * whole point. `total` stays what the goods came to, because that is what the
   * receipt and the day's takings are about.
   */
  const tradeInValue = tradeIn ? round2(Number(tradeIn.value) || 0) : 0;
  const due = round2(total - tradeInValue);
  const owedToCustomer = due < 0 ? round2(-due) : 0;
  const itemCount = cart.reduce((sum, i) => sum + i.quantity, 0);

  /**
   * Settle a sale where the shop owes the money.
   *
   * Deliberately not the payment sheet. That screen is built around counting
   * out what a customer handed over and working out their change, and none of
   * that exists here — there is one number, it goes the other way, and it comes
   * out of the drawer. One question, then done.
   */
  async function payTheCustomer() {
    const ok = await confirm({
      title: `${t('Hand the customer')} ${money(owedToCustomer)} ${t('out of the drawer?')}`,
      body: t('This takes the money out of the drawer now.'),
      confirmLabel: t('Hand it over'),
      cancelLabel: t('Not yet'),
      tone: 'warning',
    });
    if (!ok) return;
    await handleConfirmPayment({ paymentMethod: 'cash', payments: [], changeCurrency: 'LBP' });
  }

  async function handleConfirmPayment({
    paymentMethod,
    payments,
    // A sale settled with more than one thing sends its pieces instead of a
    // method; the server understands either.
    tenders,
    /*
     * Whoever the credit half of a split was put on. It arrives with the
     * confirmation rather than being read off state, because it can be chosen
     * in the same breath as the sale is confirmed and React has not caught up
     * yet — a sale is not the place to lose a customer to a render.
     */
    customerId: namedOnSplit = null,
    changeCurrency,
    changeUsd,
    changeLbp,
  }) {
    setSubmitting(true);
    try {
      const res = await ringUp({
        items: cart.map((i) => ({
          productId: i.productId,
          quantity: i.quantity,
          unitId: i.unitId,
          isGift: Boolean(i.isGift),
          /*
           * Credit is not a product: the server works out the messages and what
           * they cost from the carrier's own settings, and only takes the
           * amount and the number from here.
           */
          creditSend: i.creditSend,
          // A SIM is a line registered to somebody, so the buyer's ID rides
          // with it and is attached to the sale line once it exists.
          idPhoto: i.idPhoto,
          // Undefined leaves the catalogue price alone; a handset carries what
          // was actually agreed at the counter.
          price: i.price,
          discount: i.discount,
          /*
           * What goes in this pack, when the counter has changed it. Absent
           * for an untouched pack, so the server takes the catalogue's answer
           * and there is nothing to keep in step when a definition changes.
           */
          components: i.components || undefined,
        })),
        // The shape the server settles on; it converts pounds with its own
        // rate rather than trusting the one this browser happens to hold.
        discount: { mode: discountMode, value: Number(discountValue) || 0 },
        paymentMethod,
        payments,
        tenders,
        changeCurrency,
        // Both only matter when change is split, and then they are what the
        // cashier is actually handing over.
        changeUsd,
        changeLbp,
        customerId: namedOnSplit ?? customer?.id ?? null,
        salespersonId: soldBy?.id ?? null,
        buyerName: buyer.name || null,
        buyerPhone: buyer.phone || null,
        accounts: accounts.filter((a) => a.username.trim()),
        // The old phone, taken in as part of this sale rather than before it,
        // so the handset and the money land together or not at all.
        tradeIn: tradeIn
          ? {
              productId: tradeIn.productId,
              imei: tradeIn.imei,
              condition: tradeIn.condition,
              value: tradeInValue,
              sellerName: tradeIn.sellerName || buyer.name || null,
              sellerPhone: tradeIn.sellerPhone || buyer.phone || null,
              idPhoto: tradeIn.idPhoto || null,
              note: tradeIn.note || null,
            }
          : null,
        /*
         * What the till believes it just sold. Only read when the sale has to
         * wait — the server is the authority on totals whenever it is there,
         * and this is what lets a receipt print and a queue be counted while it
         * is not.
         */
        localTotal: total,
        localLines: cart.map((i) => ({
          id: i.lineKey,
          name: i.name,
          quantity: i.quantity,
          price: i.price,
          line_total: round2(i.price * i.quantity),
        })),
      });

      if (res.waiting) {
        toast('Saved on this till — it will be sent when the server is back', 'warning', 7000);
      }
      setReceipt({ order: res.order, items: res.items, tenders: res.tenders });
      /*
       * What the sale did that somebody should hear about. The cart line said
       * it in small print before the sale; this is the same fact after it, at
       * the moment the shop reported noticing — "I sold one, looked at the
       * carrier balance, and it had not moved."
       */
      for (const warning of res.warnings || []) toast(warning, 'warning', 9000);
      /* The sale went through. On a phone held low at a counter this is often
         the only confirmation somebody actually notices. */
      buzzGood();
      setSalesMade((n) => n + 1);
      /* Whatever screen the phone was on, the next customer starts at the sale. */
      setPicking(false);
      setCart([]);
      setDiscountValue(0);
      setDiscountOpen(false);
      setCustomer(null);
      setBuyer({ name: '', phone: '' });
      setAccounts([]);
      setTradeIn(null);
      /* Back to the cashier's own name; the next sale says otherwise if it is. */
      setSalespersonId(undefined);
      /*
       * Back to retail for the next customer. The wholesaler is a visitor, not
       * a setting: a till left in trade mode sells the rest of the day at cost
       * and nobody notices until the month is counted.
       */
      setTrade(false);
      setPaymentOpen(false);
      /*
       * Only worth re-reading the catalogue when there is something to read it
       * from; offline it would fail and say so for no reason.
       */
      if (!res.waiting) await loadData();
      else await refreshQueue();
    } catch (err) {
      /* Distinctly different in the hand from the success above, so a refusal
         is not mistaken for a sale by somebody who did not look up. */
      buzzBad();
      toast(err.response?.data?.error || 'Checkout failed', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  /*
   * Keyboard shortcuts: "/" focuses search, F2 charges, F3 holds the sale and
   * F4 opens the shelf of held ones. Holding is a queue-length problem, and
   * reaching for the mouse is exactly what there is no time for.
   */
  useEffect(() => {
    function onKey(e) {
      // Behind another tab, the keys are that tab's.
      if (!inFront) return;
      if (e.key === '/' && document.activeElement !== searchRef.current) {
        e.preventDefault();
        searchRef.current?.focus();
      }
      if (e.key === 'F2' && cart.length > 0 && !receipt) {
        e.preventDefault();
        setPaymentOpen(true);
      }
      if (e.key === 'F3' && cart.length > 0 && !receipt) {
        e.preventDefault();
        setHeldDialog('hold');
      }
      if (e.key === 'F4' && !receipt) {
        e.preventDefault();
        setHeldDialog('list');
      }
      /*
       * F6 takes a phone in. Not F5, which reloads the page — pressed by
       * mistake at a counter that would throw away the cart.
       *
       * It works with a sale part-rung, because that is when it is needed: the
       * customer buying a charger is also the one asking whether you can look
       * at their screen. Taking the repair in does not touch the cart.
       */
      if (e.key === 'F6' && !receipt) {
        e.preventDefault();
        setTakingRepair(true);
      }
      // The two that are sold from the counter without being on the shelf.
      if (e.key === 'F7' && !receipt) {
        e.preventDefault();
        setSellingSim(true);
      }
      if (e.key === 'F8' && !receipt) {
        e.preventDefault();
        setSendingCredit(true);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cart.length, receipt, inFront]);

  /*
   * The four things that start at the counter rather than on the shelf: a
   * phone bought in, a phone taken for repair, a SIM found by its number, and
   * credit that does not exist until it is sent. Each has a function key; the
   * buttons are for the hand that is not on the keyboard. Drawn in the top bar
   * on a wide screen and in the cart on a phone — see `counterInBar`.
   */
  const counterButtons = [
    /*
     * One button, two jobs, decided by the cart.
     *
     * With something in it the customer is standing there swapping a
     * phone, so what they hand over comes off this sale. With an empty
     * cart it is an ordinary purchase — somebody selling the shop a
     * phone and walking out with the money.
     */
    [
      HandCoins,
      cart.length > 0 ? 'Part-exchange' : 'Buy in',
      cart.length > 0
        ? 'Take their old phone off this sale'
        : 'Buy a used handset from a customer',
      () => setBuyingHandset(true),
    ],
    [Wrench, 'Repair', 'Take a phone in for repair (F6)', () => setTakingRepair(true), 'repairs'],
    [Smartphone, 'Sell a SIM', 'Sell a SIM card (F7)', () => setSellingSim(true), 'sims'],
    [Send, 'Send credit', 'Send calling credit (F8)', () => setSendingCredit(true), 'credit'],
  ]
    // Nothing the shop did not buy: the till would refuse it anyway,
    // and a button that always fails is worse than no button.
    // Nothing the shop did not buy: the till would refuse it anyway,
    // and a button that always fails is worse than no button.
    .filter(([, , , , module]) => !module || hasModule(module));

  return (
    /*
     * Side by side on anything with room, stacked on a phone.
     *
     * A 380-pixel cart beside a product grid needs about a thousand pixels
     * before the grid stops being a single column of squeezed tiles. Below that
     * the two become one scrolling page — shelf first, then the cart under it —
     * which is the order somebody works in anyway: find the thing, then take
     * the money.
     */
    <div className="flex h-full flex-col overflow-hidden desk:flex-row">
      {/* Catalog */}
      <section
        /*
         * A pane on a desktop, a screen you go into on a phone.
         *
         * Kept mounted either way — off to the side rather than unmounted —
         * so coming back to it finds the same search, the same shelf and the
         * same scroll position, and so the tiles are not rebuilt every time
         * somebody adds a second thing to the sale.
         *
         * `inert` rather than only a transform: a panel sitting off the bottom
         * of the screen is still in the tab order and still read out, and a
         * shop that swipes into it by accident has no way back.
         */
        inert={compact && !picking ? true : undefined}
        className={cx(
          'over-shell flex min-h-0 min-w-0 flex-1 flex-col bg-slate-100',
          'fixed inset-0 z-50 transition-transform duration-200 ease-out',
          picking ? 'translate-y-0' : 'translate-y-full',
          /*
           * Every part of "it is a screen on top" undone at desk width, and
           * two of them are subtler than they look.
           *
           * `z-auto`, because **this is a flex item**, and a flex item's
           * z-index counts even though it is `position: static` — so `z-50`
           * quietly made this pane a stacking context above everything in the
           * header, and the drawer's own menu opened *behind the shelf*.
           *
           * `translate-none` rather than `translate-y-0`, because any translate
           * but none makes a stacking context too. Zero is a value; none is the
           * absence of one.
           */
          'desk:static desk:z-auto desk:translate-none desk:transition-none',
        )}
      >
        {/*
          * The way back, at the top where a thumb reaches for it on a phone
          * and where every other screen in this app keeps its back.
          */}
        {compact && (
          <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-2 py-2 desk:hidden">
            <button
              type="button"
              onClick={() => setPicking(false)}
              aria-label={t('Back to the sale')}
              className="pressable flex h-10 w-10 items-center justify-center rounded-xl text-slate-600 transition hover:bg-slate-100"
            >
              <ArrowLeft size={20} />
            </button>
            <span className="font-semibold text-slate-900">{t('Add to the sale')}</span>
            {cart.length > 0 && (
              <span className="tnum ms-auto pr-2 text-sm text-slate-500">
                {itemCount} · {money(total)}
              </span>
            )}
          </div>
        )}
        <div className="border-b border-slate-200 bg-white px-5 py-3">
          {/*
            * The camera sits beside the box rather than inside it: a scan is a
            * different act from typing, and a button tucked into the field is
            * one somebody hits while reaching for the clear cross.
            */}
          <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              size={17}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400"
            />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && search.trim()) handleScan(search.trim());
                if (e.key === 'Escape') setSearch('');
              }}
              placeholder={
                narrow
                  ? t('Scan barcode or search products…')
                  : `${t('Scan barcode or search products…')}  (${t('press / to focus')})`
              }
              aria-label={t('Scan barcode or search products')}
              className="h-11 w-full rounded-xl bg-slate-100 pr-9 pl-10 text-sm ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none"
            />
            {search && (
              <button
                onClick={() => setSearch('')}
                aria-label="Clear search"
                className="absolute top-1/2 right-3 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700"
              >
                <X size={15} />
              </button>
            )}
          </div>

          {/*
            * Only where the browser can actually decode. A scanner that opens
            * a camera and never finds anything is worse than none, because
            * somebody will stand there holding a box up to it.
            */}
          {canScan() && (
            <ScanButton
              onClick={() => setScanning(true)}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
            />
          )}

          <button
            type="button"
            onClick={() => chooseShelfView(asList ? 'grid' : 'list')}
            aria-label={asList ? t('Show products as cards') : t('Show products as a list')}
            title={asList ? t('Show products as cards') : t('Show products as a list')}
            className="pressable flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
          >
            {asList ? <LayoutGrid size={19} /> : <Rows3 size={19} />}
          </button>
          </div>

          {/*
            * The shelves, as one strip that scrolls sideways.
            *
            * It used to wrap, and a shop with fourteen categories got four
            * rows of pills that pushed the products themselves below the fold
            * — a filter taking more of the screen than the thing being
            * filtered. One line that slides is the shape a phone has taught
            * everybody to expect, and the shelf keeps the same height whatever
            * the catalogue does.
            *
            * Each tab carries what it would show, counted after the search and
            * the sold-out switch. A tab that opens on an empty shelf is a tap
            * wasted with a customer waiting, and the number is what stops it.
            */}
          <div className="mt-3 flex items-center gap-2">
            <div
              ref={tabsRef}
              onScroll={measureTabs}
              /*
               * Faded where it carries on.
               *
               * A strip that scrolls and does not say so is a strip a shop
               * believes is the whole list — the fourth chip happening to end
               * near the edge reads as "four categories", and the other eight
               * are never looked for. The mask sits on the box rather than on
               * the content, so it fades whatever has scrolled under it and
               * fades nothing at all when everything fits.
               */
              style={{
                maskImage: tabsMask,
                WebkitMaskImage: tabsMask,
              }}
              className="scroll-x-quiet -mx-1 min-w-0 flex-1 overflow-x-auto px-1 py-0.5">
              <div className="flex w-max items-center gap-1">
                {[{ id: 'all', name: 'All' }, ...categories].map((c) => {
                  const on = activeCategory === c.id;
                  const count = c.id === 'all' ? shelfMatches.length : (shelfCounts.get(c.id) ?? 0);
                  return (
                    <button
                      key={c.id}
                      onClick={() => setActiveCategory(c.id)}
                      aria-pressed={on}
                      /* Named so a theme can re-colour the chosen one without
                         having to guess at `bg-slate-900`, which four other
                         things use for reasons of their own — a camera
                         preview, a chart tooltip, the remove mark on a photo. */
                      data-filter-chip={c.name}
                      className={cx(
                        'pressable flex shrink-0 items-center gap-2 rounded-full py-2 pr-2.5 pl-3.5 text-sm font-medium whitespace-nowrap transition',
                        on
                          ? 'bg-slate-900 text-white shadow-sm'
                          : count === 0
                            ? 'text-slate-400 ring-1 ring-slate-200/70 ring-inset hover:bg-slate-50'
                            : 'text-slate-600 ring-1 ring-slate-200 ring-inset hover:bg-slate-50 hover:text-slate-900',
                      )}
                    >
                      {t(c.name)}
                      <span
                        className={cx(
                          'tnum rounded-full px-1.5 py-0.5 text-[11px] leading-none font-semibold',
                          on ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500',
                        )}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/*
              * Sold-out stock, in or out.
              *
              * Beside the shelves rather than in a settings screen: it is a
              * decision that changes with the hour — hidden while serving,
              * shown while ordering — and a switch somebody has to go and find
              * is a switch that gets set once and resented.
              */}
            <label
              className={cx(
                'pressable flex shrink-0 cursor-pointer items-center gap-2 rounded-full py-2 pr-3.5 pl-3 text-sm font-medium whitespace-nowrap transition',
                hideSoldOut
                  ? 'bg-brand-50 text-brand-800 ring-1 ring-brand-200 ring-inset'
                  : 'text-slate-500 ring-1 ring-slate-200 ring-inset hover:bg-slate-50',
              )}
              title={t('Leave out anything the shelf has none of')}
            >
              <input
                type="checkbox"
                checked={hideSoldOut}
                onChange={(e) => chooseHideSoldOut(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-brand-600"
              />
              {t('Hide sold out')}
            </label>
          </div>
        </div>

        <div ref={shelf.scrollRef} className="min-h-0 flex-1 overflow-y-auto p-5">
          {loading ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
              {Array.from({ length: 12 }).map((_, i) => (
                <Skeleton key={i} className="h-[132px]" />
              ))}
            </div>
          ) : filteredProducts.length === 0 ? (
            <EmptyState
              icon={Search}
              title="No products found"
              /*
               * An empty shelf that is empty because of a switch has to say so.
               * Otherwise the shop is looking at "no products found" for stock
               * it knows perfectly well it has a tile for.
               */
              description={
                soldOutHidden > 0
                  ? `${soldOutHidden} sold-out product${soldOutHidden === 1 ? ' is' : 's are'} hidden — untick “Hide sold out” to see ${soldOutHidden === 1 ? 'it' : 'them'}.`
                  : search
                    ? `Nothing matches “${search}”.`
                    : 'This category has no active products yet.'
              }
            />
          ) : (
            <>
              {/* Holding open the space the tiles above would have taken, so
                  the scrollbar is the length it always was and the position
                  means what it always meant. */}
              <div style={{ height: shelf.padTop }} aria-hidden="true" />
              <div
                ref={shelf.gridRef}
                /* Keyed on the shape so switching between cards and rows is a
                   change somebody can see happen rather than the shelf being a
                   different thing between one blink and the next. */
                key={shelfView}
                className={cx(
                  'animate-page-in grid',
                  asList
                    ? /* One column, ruled — see the note on separators in
                         index.css. The rows are the list. */
                      'grid-cols-1 overflow-hidden rounded-xl bg-white ring-1 ring-slate-900/[0.06]'
                    : 'grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3',
                )}
              >
              {filteredProducts.slice(shelf.start, shelf.end).map((p) => {
                /*
                 * A card is never sold out. What it can be is unfunded — the
                 * wallet behind it empty — which is worth saying on the tile
                 * without refusing the sale: the customer is here, the code can
                 * still be given, and the supplier is settled with later.
                 */
                const wallet = p.wallet_id ? walletById.get(p.wallet_id) : null;
                /* A service never runs out — it is something the shop does,
                   not something it has. Nor does a card, which is sold from a
                   wallet's credit. */
                const noShelf = neverRunsOut(p);
                const soldOut = !noShelf && p.stock <= 0;
                const low = !noShelf && !soldOut && p.stock <= p.reorder_point;
                /* Said once, so the card and the row cannot come to disagree
                   about what a product's stock line says. */
                const standing = p.is_service
                  ? t('service')
                  : wallet
                    ? wallet.balance <= 0
                      ? t('no credit')
                      : t('card')
                    : soldOut
                      ? t('Sold out')
                      : `${p.stock} ${t('left')}`;
                const standingTone = cx(
                  'tnum',
                  soldOut || (wallet && wallet.balance <= 0)
                    ? 'text-red-600'
                    : low
                      ? 'text-amber-700'
                      : 'text-slate-400',
                );
                const open = () => {
                  if (p.tracks_units) {
                    setPickingUnitFor(p);
                    return;
                  }
                  if (addToCart(p) === 'added') sayAdded(p.name);
                };

                if (asList) {
                  return (
                    <button
                      key={p.id}
                      ref={shelf.measureTile}
                      onClick={open}
                      disabled={soldOut}
                      className={cx(
                        'pressable flex w-full items-center gap-3 border-b border-edge px-3 py-2 text-left transition last:border-b-0',
                        soldOut ? 'cursor-not-allowed opacity-45' : 'hover:bg-slate-50',
                      )}
                    >
                      <div className="h-9 w-9 shrink-0 overflow-hidden rounded-lg">
                        <ProductThumb product={p} size="fill" />
                      </div>
                      {/*
                        * Two lines rather than one with a tail cut off.
                        *
                        * "TECNO SPARK GO 3 4/64GB BLACK" is a name where the
                        * last word is the whole point — the colour is what
                        * tells two rows apart — and truncating is exactly what
                        * hid it. A second line costs nothing here: the row is
                        * already as tall as its thumbnail.
                        */}
                      <span className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug font-medium break-words text-slate-800">
                        {p.name}
                      </span>
                      <span className={cx('shrink-0 text-xs', standingTone)}>{standing}</span>
                      <span className="tnum w-24 shrink-0 text-right text-sm font-semibold text-slate-900">
                        {money(p.price)}
                        {rate > 0 && (
                          <span className="block text-[11px] font-medium text-slate-500">
                            {lbp(p.price_lbp > 0 ? Number(p.price_lbp) : toLbp(p.price))}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                }

                return (
                  <button
                    key={p.id}
                    ref={shelf.measureTile}
                    onClick={open}
                    disabled={soldOut}
                    className={cx(
                      'pressable group flex flex-col items-start gap-2 rounded-xl bg-white p-3 text-left ring-1 ring-slate-900/[0.06] transition',
                      soldOut
                        ? 'cursor-not-allowed opacity-45'
                        : 'hover:-translate-y-0.5 hover:shadow-md hover:ring-brand-300 active:translate-y-0',
                    )}
                  >
                    {/* A box of the shape the tile wants, with the picture
                        filling it — see ProductThumb. */}
                    <div className="aspect-[4/3] w-full overflow-hidden rounded-xl">
                      <ProductThumb product={p} size="fill" />
                    </div>
                    <span className="line-clamp-2 min-h-[2.5rem] text-sm leading-tight font-medium text-slate-800">
                      {p.name}
                    </span>
                    <div className="w-full">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="tnum text-sm font-semibold text-slate-900">{money(p.price)}</span>
                        <span className={cx('text-xs', standingTone)}>{standing}</span>
                      </div>
                      {rate > 0 && (
                        <span className="tnum block text-xs font-medium text-slate-500">
                          {lbp(p.price_lbp > 0 ? Number(p.price_lbp) : toLbp(p.price))}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
              </div>
              <div style={{ height: shelf.padBottom }} aria-hidden="true" />
            </>
          )}
        </div>

        {/*
          * And the way back again, under the thumb.
          *
          * The arrow at the top is where a phone's back lives; this is where
          * the hand already is after tapping four tiles, and it carries what
          * the sale has come to so the shop can decide it is finished without
          * leaving to look.
          */}
        {compact && (
          <div className="shrink-0 border-t border-slate-200 bg-white p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] desk:hidden">
            <Button size="lg" className="w-full" onClick={() => setPicking(false)}>
              {cart.length === 0
                ? t('Back to the sale')
                : `${t('Done')} · ${itemCount} ${itemCount === 1 ? t('item') : t('items')} · ${money(total)}`}
            </Button>
          </div>
        )}
      </section>

      {/*
        * Cart.
        *
        * Wider than it was, and wider again on a big screen. This column is
        * what the sale actually is — the names, the quantities, the prices
        * somebody is about to charge for — and at 380px a phone model with a
        * capacity and a colour in its name wrapped to three lines, which is
        * where a cashier stops reading and starts guessing.
        *
        * It grows only past `lg`, so the small counter monitor the app is
        * usually on keeps its shelf of products at the width it had.
        */}
      {/*
        * A third of the window, leaving the shelf the rest of it.
        *
        * `@container` is the important word. What the lines inside want to know
        * is how wide *this panel* is, not how wide the window is — those are
        * only the same thing until somebody changes the fraction, and then
        * every rule written against the window is wrong in a way that only
        * shows up on one size of monitor.
        */}
      {/*
        * The cart, and where it lives on a phone.
        *
        * Wide, it is the column down the right and always in view. Narrow, it
        * is the page itself — the sale is what a till is for, so it is what a
        * phone shows: the lines, the customer, the discount, the total and the
        * Charge button, all without scrolling past a shelf to reach them.
        *
        * It has been both of the other two things. First the bottom half of
        * one long scrolling page, which meant taking the money required
        * scrolling past nineteen hundred products. Then a sheet you pulled up
        * over the shelf, which fixed the distance but left everything about
        * the sale behind a gesture — and the shop reported exactly that: "I
        * have to scroll all the way down to reach the cash and subtotal."
        */}
      <aside
        className={cx(
          '@container no-print flex flex-col bg-white',
          /* The column, on anything with room for one. */
          /*
           * Half the screen.
           *
           * It was a third, then two fifths, and the shop has asked twice for
           * more — which is the answer: this column is what the sale actually
           * *is*, and the grid beside it is a way of adding to it. The extra
           * width buys twice over. Names stop wrapping, and past the
           * container's `@xl` the quantity controls move up onto the name's own
           * row, so each line is shorter and more of them fit down the screen.
           */
          'desk:w-1/2 desk:shrink-0 desk:border-s desk:border-slate-200',
          /* The page, below that: the whole of what is left of the screen. */
          'min-h-0 min-w-0 flex-1',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-slate-100 px-4 py-3 @xl:px-5 @xl:py-3.5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <div className="min-w-0">
              <h2 className="font-semibold text-slate-900">{t('Current sale')}</h2>
              {rate > 0 && (
                <p className="tnum text-[11px] text-slate-400">
                  1 USD = {Number(rate).toLocaleString('en-US')} LL
                </p>
              )}
            </div>

            {/*
              * What this sale is worth making, before it is agreed.
              *
              * Behind the same permission as the drawer's own profit: a cashier
              * who can see the margin on every line can work out what the shop
              * paid for everything on the shelf, and that is not theirs to know.
              * The owner haggling at the counter is exactly who needs it.
              */}
            {can('reports') && cart.length > 0 && (
              <span
                aria-label="What this sale makes"
                className={cx(
                  'tnum shrink-0 rounded-lg px-2 py-0.5 text-xs font-semibold',
                  priced.length === 0
                    ? 'bg-slate-100 text-slate-500'
                    : cartProfit < 0
                      ? 'bg-red-50 text-red-700'
                      : 'bg-emerald-50 text-emerald-700',
                )}
                title={
                  unknownCost > 0
                    ? `${unknownCost} line${unknownCost === 1 ? '' : 's'} on this sale have no cost recorded, so this is understated`
                    : 'What this sale makes, before tax'
                }
              >
                {/*
                  * With no cost on anything, the honest answer is not "$0.00"
                  * — that reads as "this sale makes nothing", when what is
                  * true is that the shop has never said what these cost. Say
                  * the second thing, because it is the one somebody can act
                  * on.
                  */}
                {priced.length === 0 ? (
                  <>No cost set</>
                ) : (
                  <>
                    {money(cartProfit)}
                    {cartTakings > 0 && <span className="font-normal"> · {cartMargin}%</span>}
                    {unknownCost > 0 && (
                      <span className="font-normal"> · {unknownCost} without a cost</span>
                    )}
                  </>
                )}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {/*
             * Retail or trade, and which one it is on right now.
             *
             * A switch rather than a menu: there are two answers, the cashier
             * needs to see which is live without opening anything, and when it
             * is on it has to be impossible to miss — a till left in trade
             * mode after the wholesaler has left sells a day's stock at cost
             * and nobody finds out until the month is counted. So retail is
             * quiet and trade is loud.
             */}
            <button
              onClick={() => setTradePrices(!trade)}
              title={
                trade
                  ? 'Selling at wholesale prices — press to go back to retail'
                  : 'Selling at retail prices — press to switch to wholesale'
              }
              aria-pressed={trade}
              className={cx(
                'flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold transition',
                trade
                  ? 'bg-violet-600 text-white hover:bg-violet-700'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800',
              )}
            >
              <Tags size={13} />
              {trade ? t('Wholesale') : t('Retail')}
              {/* How many lines are actually on a trade price, so a cart of
                  things that have none does not look like a discount that
                  never happened. */}
              {trade && tradeLines > 0 && <span className="font-normal">· {tradeLines}</span>}
            </button>

            {/*
             * What this till has already sold, and the way to put something
             * back. The sale somebody wants to correct is almost always the
             * last one, so the way to it belongs here rather than three screens
             * into the back office.
             */}
            {/*
             * Named after the job it is pressed for.
             *
             * It said "Sales", which is what is behind it rather than what
             * anybody comes to it wanting — and a shop looking for how to hand
             * a customer their money back did not find it, then went to the
             * back office to do something the register could already do. The
             * takings are still one press away, and still in the subtitle.
             */}
            <button
              onClick={() => setShowingSales(true)}
              title="Find a sale to return an item or void it — and this sitting's takings"
              className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
            >
              <RotateCcw size={13} /> {t('Sales & returns')}
            </button>
            {/*
             * The shelf of parked sales, with its count on the face of it.
             * A held sale nobody can see is a held sale nobody finishes.
             */}
            {heldCount > 0 && (
              <button
                onClick={() => setHeldDialog('list')}
                className="flex items-center gap-1 rounded-lg bg-amber-50 px-2 py-1 text-xs font-medium text-amber-700 transition hover:bg-amber-100"
              >
                <PauseCircle size={13} /> Held {heldCount}
              </button>
            )}
            {cart.length > 0 && (
              <>
                <button
                  onClick={() => setHeldDialog('hold')}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
                >
                  <PauseCircle size={13} /> {t('Hold')}
                </button>
                <button
                  onClick={() => {
                    setCart([]);
                    // The trade-in goes with it: a phone left attached to an
                    // emptied cart would be taken in against the next customer.
                    setTradeIn(null);
                    setTrade(false);
                  }}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition hover:bg-red-50 hover:text-red-600"
                >
                  <Trash2 size={13} /> {t('Clear')}
                </button>
              </>
            )}
          </div>
        </div>

        {/*
          * The customer and the counter's buttons, here only on a phone.
          *
          * On a wide screen the same row is drawn in the top bar (see the
          * portal below), so the cart is lines and money and nothing else. A
          * phone's bar has no room, so the row stays here.
          *
          * One row of icons rather than two rows of labelled buttons. They are
          * pressed a handful of times a day between them and each has a function
          * key on it; the cart underneath is read on every single sale, and it
          * was the cart that was losing the argument for space.
          */}
        {!counterInBar && (
          <div className="flex items-center gap-1.5 border-b border-slate-100 px-3 py-2">
            <div className="min-w-0 flex-1">
              <CustomerPicker customer={customer} onChange={chooseCustomer} />
            </div>
            {counterButtons.map(([Icon, name, tip, onClick]) => (
              <button
                key={name}
                onClick={onClick}
                title={tip}
                aria-label={name}
                className="flex shrink-0 items-center justify-center rounded-lg bg-slate-100 p-2 text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        )}
        {/* Who sold it — only when there is somebody on the payroll to name. */}
        {salespeople.length > 0 && (
          <label className="flex items-center gap-2 border-b border-slate-100 px-3 py-1.5 text-xs text-slate-500">
            <BadgePercent size={14} className="shrink-0 text-slate-400" />
            <span className="shrink-0">{t('Sold by')}</span>
            <select
              data-salesperson=""
              value={soldBy?.id ?? ''}
              onChange={(e) => setSalespersonId(Number(e.target.value) || null)}
              className="h-7 min-w-0 flex-1 rounded-md bg-slate-100 px-2 text-xs font-medium text-slate-800 focus:ring-2 focus:ring-brand-600 focus:outline-none"
            >
              <option value="">{t('Nobody')}</option>
              {salespeople.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}

        {/*
          * The way onto the shelf, on a phone.
          *
          * The one thing this screen cannot do by itself is add a product, so
          * it is the one full-width button on it — above the lines, where the
          * list it adds to begins, and in the same place whether the sale is
          * empty or has eight things on it.
          *
          * The camera sits beside it rather than inside the shelf, because a
          * scan is the commonest way a thing joins a sale and it should not
          * cost a screen to get to: read the code, the product joins the sale,
          * the shop never leaves this page.
          */}
        {compact && (
          <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2 desk:hidden">
            <Button
              size="lg"
              className="flex-1"
              onClick={() => {
                tap();
                setPicking(true);
              }}
            >
              <Plus size={18} /> {t('Add item')}
            </Button>
            {canScan() && (
              <ScanButton
                onClick={() => setScanning(true)}
                className="pressable flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
              />
            )}
          </div>
        )}

        {/*
          * Buyer and accounts are collected in the sale dialog on the way in,
          * so a handset cannot reach the cart without them being asked for.
          * Shown here only as a reminder of what was captured.
          */}
        {(buyer.name || accounts.length > 0) && (
          <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2 text-xs text-slate-500">
            <UserRound size={13} className="text-slate-400" />
            <span className="truncate">
              {buyer.name || 'no name'}
              {buyer.phone ? ` · ${buyer.phone}` : ''}
            </span>
            {accounts.length > 0 && (
              <span className="ml-auto rounded-full bg-brand-50 px-1.5 py-0.5 font-medium text-brand-700">
                {accounts.length} account{accounts.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {cart.length === 0 ? (
            <EmptyState
              icon={ShoppingCart}
              title={t('No items yet')}
              description={
                compact
                  ? t('Press Add item to pick from the shelf, or scan a barcode.')
                  : t('Scan a barcode or tap a product to start the sale.')
              }
            />
          ) : (
            <ul className="space-y-1">
              {/*
                * Two columns, not four. A picture and then everything else,
                * stacked — because a name, a unit price, a stepper and a line
                * total side by side in a column this narrow leaves the name
                * about a hundred pixels, and "Chocolat…" is not what anybody
                * needs to read off a cart.
                */}
              {cart.map((item) => (
                <li key={item.lineKey} className="flex gap-2.5 rounded-xl px-2 py-2 hover:bg-slate-50">
                  <ProductThumb product={item} size="sm" className="mt-0.5 shrink-0 @xl:mt-0" />
                  <div className="min-w-0 flex-1">
                    {/*
                      * One row per item once there is width for it.
                      *
                      * Measured against the cart rather than the window, so it
                      * is right whatever fraction the panel is given and on a
                      * phone as well as a counter monitor. Stacked into three
                      * rows a line spends any spare width on emptiness down the
                      * middle while showing four items where twelve would fit;
                      * on one line the name, the stepper and the total read
                      * across like a receipt. Narrow, it stacks exactly as it
                      * always did.
                      */}
                    <div className="@xl:flex @xl:items-center @xl:gap-4">
                    <div className="min-w-0 @xl:flex-1">
                    <div className="flex items-baseline gap-2">
                      {/* Two lines here as well. The cart is now half the
                          screen; a name it still cannot finish is a name worth
                          wrapping. */}
                      <p className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug font-medium break-words text-slate-800">
                        {item.name}
                      </p>
                      <span
                        className={cx(
                          'tnum shrink-0 text-sm font-semibold @xl:hidden',
                          item.isGift ? 'text-slate-300 line-through' : 'text-slate-900',
                        )}
                      >
                        {money(item.price * item.quantity)}
                      </span>
                    </div>

                    <div className="flex items-baseline gap-2 text-[11px] text-slate-400">
                      {/*
                        * The price is a button, because at this counter it is
                        * a question rather than a fact. A gift line is already
                        * at nothing and credit is priced by the carrier, so
                        * neither is ours to argue with.
                        */}
                      {item.isGift || item.creditSend ? (
                        <span className="tnum min-w-0 flex-1 truncate @xl:flex-none">
                          {money(item.price)} each
                          {rate > 0 && <> · {lbp(exactLbp(item) ?? toLbp(item.price))}</>}
                        </span>
                      ) : (
                        <button
                          onClick={() => setPricing(item)}
                          title={t('Change the price for this sale')}
                          className={cx(
                            'tnum min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left transition @xl:flex-none',
                            'hover:bg-slate-100 hover:text-slate-700',
                            item.listPrice != null && item.listPrice !== item.price
                              ? 'font-medium text-amber-700'
                              : 'underline decoration-dotted underline-offset-2',
                          )}
                        >
                          {money(item.price)} each
                          {rate > 0 && <> · {lbp(exactLbp(item) ?? toLbp(item.price))}</>}
                          {item.listPrice != null && item.listPrice !== item.price && (
                            <> · was {money(item.listPrice)}</>
                          )}
                        </button>
                      )}
                      {/*
                        * Only when it says something the unit price did not.
                        * At a quantity of one the two are the same number, and
                        * printing it twice on one line reads as a mistake in
                        * the arithmetic rather than as a total.
                        */}
                      {rate > 0 && item.quantity > 1 && (
                        <span className="tnum shrink-0">
                          {lbp(exactLbp(item) !== null ? exactLbp(item) * item.quantity : toLbp(item.price * item.quantity))}
                        </span>
                      )}
                    </div>

                    {item.imei && (
                      <p className="truncate font-mono text-[11px] text-slate-400">{item.imei}</p>
                    )}

                    {item.noCreditSetUp && (
                      <p className="mt-0.5 text-[11px] leading-snug text-amber-700">
                        No credit will reach a carrier — set it up under Cards
                      </p>
                    )}

                    </div>

                    <div className="mt-1 flex items-center gap-1 @xl:mt-0 @xl:shrink-0">
                      <button
                        onClick={() => updateQuantity(item.lineKey, item.quantity - 1)}
                        aria-label={`Decrease ${item.name}`}
                        className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-slate-600 transition hover:bg-slate-200"
                      >
                        <Minus size={13} />
                      </button>
                      {/*
                        * Typed, not only stepped.
                        *
                        * Twelve of something is twelve presses of a 28-pixel
                        * button with a customer waiting, and one press too many
                        * is silent — the number goes up and nobody is counting
                        * it out loud. A box takes "12" in one go.
                        *
                        * The + and − stay: one or two more of a thing is still
                        * quicker with a thumb than with a keyboard, and on a
                        * phone a number field opens the keypad over the cart.
                        */}
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label={`Quantity of ${item.name}`}
                        value={item.quantity}
                        onChange={(e) => {
                          /*
                           * Digits only, and an empty box is allowed to stay
                           * empty while somebody is retyping. Committing zero
                           * on the way through would delete the line under
                           * their hands — `updateQuantity` removes a line at
                           * zero, which is right for the − button and wrong
                           * halfway through typing "10".
                           */
                          const typed = e.target.value.replace(/\D/g, '');
                          if (typed === '') return;
                          updateQuantity(item.lineKey, Number(typed));
                        }}
                        onFocus={(e) => e.target.select()}
                        className="tnum h-7 w-9 rounded-lg bg-slate-100 text-center text-sm font-medium text-slate-800 ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none"
                      />
                      <button
                        onClick={() => updateQuantity(item.lineKey, item.quantity + 1)}
                        disabled={!item.unlimited && item.quantity >= item.stock}
                        aria-label={`Increase ${item.name}`}
                        className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-slate-600 transition hover:bg-slate-200 disabled:opacity-40"
                      >
                        <Plus size={13} />
                      </button>
                      <button
                        onClick={() => toggleGift(item.lineKey)}
                        className={cx(
                          'ml-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition',
                          item.isGift
                            ? 'bg-brand-50 text-brand-700'
                            : 'text-slate-400 hover:bg-slate-100 hover:text-slate-600',
                        )}
                      >
                        {item.isGift ? t('★ Gift — free') : t('Make it a gift')}
                      </button>
                    </div>

                    {/* The line total, at the end of the row where a wide cart
                        reads like a receipt rather than a stack of cards. */}
                    <span
                      className={cx(
                        'tnum hidden w-28 shrink-0 text-end text-sm font-semibold @xl:block',
                        item.isGift ? 'text-slate-300 line-through' : 'text-slate-900',
                      )}
                    >
                      {money(item.price * item.quantity)}
                    </span>
                    </div>

                    {/*
                      * What is actually in the pack.
                      *
                      * A bundle is one line with one price, and a cashier
                      * handing it over has to put the right things in the bag.
                      * Listed under the line rather than behind a tap, because
                      * the moment it is needed is while the customer is
                      * standing there and the parts are on the shelf.
                      */}
                    {item.bundleOf?.length > 0 && (
                      <div className="mt-1.5 border-s-2 border-slate-100 ps-2.5">
                        <ul className="space-y-0.5">
                          {(item.components || item.bundleOf).map((part) => (
                            <li key={part.productId} className="text-[11px] text-slate-500">
                              <span className="tnum text-slate-400">
                                {part.quantity * item.quantity}×
                              </span>{' '}
                              {part.name}
                            </li>
                          ))}
                        </ul>
                        {/*
                          * Changing it is one tap from the list, because the
                          * moment it is wanted is the moment the customer says
                          * "have you got it in blue" — with the pack already on
                          * the sale and somebody waiting.
                          */}
                        <button
                          onClick={() => setEditingPack(item.lineKey)}
                          className="mt-0.5 text-[11px] font-medium text-brand-700 transition hover:underline"
                        >
                          {item.components ? t('Changed — edit again') : t('Swap something')}
                        </button>
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="border-t border-slate-100 bg-white px-5 py-3">
          {/*
            * The discount, put away.
            *
            * It was three quarters of an inch of permanently open form —
            * a labelled box and three unit buttons — sitting between the
            * things being sold and what they come to, on the one panel of this
            * app where vertical space is worth most. And it is used on a small
            * minority of sales: most customers pay the price.
            *
            * So it is a chip that says whether there is one, and opens the
            * controls under itself when there is going to be. Folded rather
            * than mounted and unmounted so the movement is the height of the
            * panel changing rather than a form appearing from nowhere, and so
            * the boxes keep what has been typed while it is shut — see .fold
            * in index.css, which also keeps them out of the tab order closed.
            */}
          <div
            id="cart-breakdown"
            className={cx('fold', breakdownOpen && 'fold-open')}
            inert={breakdownOpen ? undefined : true}
          >
          <div>
          <div className="mb-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDiscountOpen((v) => !v)}
              aria-expanded={discountOpen}
              aria-controls="discount-panel"
              className={cx(
                'pressable inline-flex items-center gap-1.5 rounded-full py-1.5 pr-3 pl-2.5 text-xs font-semibold transition',
                discountAmount > 0
                  ? 'bg-brand-50 text-brand-800 ring-1 ring-brand-200 ring-inset'
                  : 'text-slate-500 ring-1 ring-slate-200 ring-inset hover:bg-slate-50 hover:text-slate-700',
              )}
            >
              <TicketPercent size={14} />
              {/*
                * What was asked for, not what it comes to. The line below
                * already says what it comes to, and two of the same figure an
                * inch apart is one of them wasted — this way the chip answers
                * "ten per cent" and the total answers "so, $3.15".
                */}
              {discountAmount > 0 ? discountLabel : t('Discount')}
              <ChevronDown
                size={13}
                className={cx('transition-transform duration-200', discountOpen && 'rotate-180')}
              />
            </button>

            {/* One tap back to full price, without hunting for the box that
                took it off. */}
            {discountAmount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setDiscountValue(0);
                  setDiscountOpen(false);
                }}
                aria-label={t('Take the discount off')}
                title={t('Take the discount off')}
                className="pressable flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div
            id="discount-panel"
            className={cx('fold -mt-1', discountOpen && 'fold-open')}
          >
            <div>
            <div className="mb-3 flex items-center gap-2 rounded-xl bg-slate-50 p-2 ring-1 ring-slate-200/70 ring-inset">
              {/* The empty half of the row, spent saying what the boxes do
                  rather than on a text field wide enough for a phone number
                  when what goes in it is "10". */}
              <span className="min-w-0 flex-1 pl-1 text-xs leading-tight text-slate-500">
                {t('Money off the whole sale')}
              </span>
              <input
                id="discount"
                type="number"
                min="0"
                max={discountMode === 'percent' ? 100 : undefined}
                step={discountMode === 'lbp' ? 1000 : discountMode === 'usd' ? 0.5 : 1}
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
                aria-label={t('Discount')}
                className="tnum h-11 w-24 shrink-0 rounded-lg bg-white px-3 text-right text-sm ring-1 ring-slate-200 focus:ring-2 focus:ring-brand-600 focus:outline-none"
              />
              {/*
                * Three buttons rather than a dropdown: it is three short words,
                * and on a touch screen a select is a menu to open and aim at.
                *
                * At the size they were — 8 units tall, 2 of padding, 12px type
                * — each was about 28 by 22 pixels, well under the 44 a finger
                * lands on reliably. Missing "$" and hitting "LL" turns a five
                * dollar discount into five pounds, which is nothing, and the
                * cashier finds out from the total rather than from the button.
                */}
              <div className="flex shrink-0 overflow-hidden rounded-lg bg-white ring-1 ring-slate-200">
                {[
                  ['percent', '%'],
                  ['usd', '$'],
                  ['lbp', 'LL'],
                ].map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setDiscountMode(mode)}
                    aria-pressed={discountMode === mode}
                    className={cx(
                      'pressable h-11 min-w-11 px-3 text-sm font-semibold transition',
                      discountMode === mode
                        ? 'bg-brand-600 text-white'
                        : 'text-slate-500 hover:bg-slate-200 hover:text-slate-800',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            </div>
          </div>

          <dl className="space-y-1 pb-1.5 text-sm">
            <div className="flex justify-between">
              <dt className="text-slate-500">
                {t('Subtotal')} <span className="text-slate-400">· {itemCount} item{itemCount === 1 ? '' : 's'}</span>
              </dt>
              <dd className="tnum text-slate-700">{money(subtotal)}</dd>
            </div>
            {discountAmount > 0 && (
              <div className="flex justify-between">
                <dt className="text-slate-500">Discount</dt>
                <dd className="tnum text-brand-700">−{money(discountAmount)}</dd>
              </div>
            )}
            {/* No tax means no line, rather than a line reading zero: a shop
                that does not charge it should not have to explain a nought on
                every receipt it hands over. */}
            {taxRate > 0 && (
              <div className="flex justify-between">
                <dt className="text-slate-500">
                  {t(taxName)} ({(taxRate * 100).toFixed(taxRate * 100 % 1 ? 2 : 0)}%)
                </dt>
                <dd className="tnum text-slate-700">{money(tax)}</dd>
              </div>
            )}
          </dl>
          </div>
          </div>

          <dl className="space-y-1 text-sm">
            <div
              className={cx(
                'flex items-baseline justify-between',
                breakdownOpen && 'border-t border-slate-100 pt-1.5',
              )}
            >
              <dt className="flex items-baseline gap-1.5 font-semibold text-slate-900">
                {/*
                  * The handle is on the total, because the total is the line
                  * that stays. Folded, a discount in force is still said here
                  * — in the chip's own words — so nothing the customer is
                  * getting can disappear from the screen along with the
                  * working.
                  */}
                <button
                  type="button"
                  onClick={toggleBreakdown}
                  aria-expanded={breakdownOpen}
                  aria-controls="cart-breakdown"
                  aria-label={breakdownOpen ? 'Hide the subtotal and discount' : 'Show the subtotal and discount'}
                  className="-ms-1 rounded p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                >
                  <ChevronDown
                    size={14}
                    className={cx('transition-transform duration-200', !breakdownOpen && '-rotate-90')}
                  />
                </button>
                {t('Total')}
                {!breakdownOpen && discountAmount > 0 && (
                  <span className="text-xs font-medium text-brand-700">· {discountLabel}</span>
                )}
                {!breakdownOpen && itemCount > 0 && (
                  <span className="text-xs font-normal text-slate-400">
                    · {itemCount} item{itemCount === 1 ? '' : 's'}
                  </span>
                )}
              </dt>
              {/*
                * Keyed on the figure itself, so the emphasis replays whenever
                * the number changes and at no other time.
                *
                * The one place in the app worth animating a value: this is what
                * the customer is about to be asked for, it changes on every
                * scan, and a total that silently becomes a different total is
                * how the wrong amount gets read out.
                *
                * The pounds sit under the dollars rather than on a labelled row
                * of their own. It is the same figure said again in the other
                * currency, so a row saying "In LBP" spent a line of the panel
                * on a label that "LL" already carries — and this panel is where
                * vertical space is worth most.
                */}
              <dd key={total} className="animate-value-bump origin-right text-end">
                <span className="block text-2xl leading-none font-semibold text-slate-900">
                  {money(total)}
                </span>
                {!tradeIn && rate > 0 && (
                  <span className="tnum mt-0.5 block text-xs font-medium text-slate-500">
                    {lbp(totalLbp)}
                  </span>
                )}
              </dd>
            </div>

            {/*
              * The old phone, as a line of its own under the total.
              *
              * Not folded into the discount: a discount is the shop giving
              * money away, and this is the shop buying something. Keeping them
              * apart is what lets the receipt, the day's takings and the margin
              * all still mean what they say.
              */}
            {tradeIn && (
              <div className="flex items-start justify-between gap-2 rounded-lg bg-amber-50 px-2 py-1.5">
                <dt className="min-w-0 text-amber-900">
                  {t('Traded in')}
                  <span className="block truncate text-xs text-amber-700">
                    {tradeIn.modelName} · {tradeIn.imei}
                  </span>
                  <button
                    type="button"
                    onClick={() => setTradeIn(null)}
                    className="text-xs font-medium text-amber-800 underline"
                  >
                    {t('Take it off')}
                  </button>
                </dt>
                <dd className="tnum shrink-0 font-semibold text-amber-900">
                  −{money(tradeInValue)}
                </dd>
              </div>
            )}

            {tradeIn && (
              <div className="flex items-baseline justify-between border-t border-slate-100 pt-1.5">
                <dt className="font-semibold text-slate-900">
                  {owedToCustomer > 0 ? t('You pay the customer') : t('To pay')}
                </dt>
                <dd className="text-end">
                  <span
                    className={cx(
                      'block text-2xl leading-none font-semibold',
                      owedToCustomer > 0 ? 'text-red-700' : 'text-slate-900',
                    )}
                  >
                    {money(owedToCustomer > 0 ? owedToCustomer : due)}
                  </span>
                  {rate > 0 && (
                    <span className="tnum mt-0.5 block text-xs font-medium text-slate-500">
                      {lbp(toLbp(owedToCustomer > 0 ? owedToCustomer : due))}
                    </span>
                  )}
                </dd>
              </div>
            )}
          </dl>

          <Button
            size="xl"
            className="mt-3 w-full"
            disabled={cart.length === 0}
            variant={owedToCustomer > 0 ? 'danger' : undefined}
            onClick={() => (owedToCustomer > 0 ? payTheCustomer() : setPaymentOpen(true))}
          >
            {owedToCustomer > 0
              ? `${t('Pay the customer')} ${money(owedToCustomer)}`
              : `${t('Charge')} ${money(due)}`}
          </Button>
          {/*
            * Not on a phone.
            *
            * Two lines of function keys on a device that has none is advice
            * that is wrong, and it is taking the room directly under the one
            * button that matters — which on a sheet is the room a thumb needs
            * to press it without covering the total.
            */}
          <p className="mt-2 hidden text-center text-[11px] text-slate-400 desk:block">
            <kbd className="rounded bg-slate-100 px-1 font-sans">F2</kbd> charge ·{' '}
            <kbd className="rounded bg-slate-100 px-1 font-sans">F3</kbd> hold ·{' '}
            <kbd className="rounded bg-slate-100 px-1 font-sans">F4</kbd> held sales ·{' '}
            <kbd className="rounded bg-slate-100 px-1 font-sans">F6</kbd> repair
            <br />
            <kbd className="rounded bg-slate-100 px-1 font-sans">F7</kbd> SIM ·{' '}
            <kbd className="rounded bg-slate-100 px-1 font-sans">F8</kbd> credit
          </p>
        </div>
      </aside>

      <PaymentSheet
        open={paymentOpen}
        total={due}
        totalLbp={due === total && rate > 0 ? totalLbp : null}
        customer={customer}
        submitting={submitting}
        onClose={() => setPaymentOpen(false)}
        onConfirm={handleConfirmPayment}
        /* A customer named inside the split belongs to the sale — the receipt
           and the account entry have to agree about who this was. */
        onCustomer={setCustomer}
      />

      {/*
        * The drawer and the profit, drawn in the header.
        *
        * A portal rather than a move: the figures have to follow the till the
        * moment a sale lands, which only this component knows about. Lifting
        * that state into the shell to put two numbers in a bar would be paying
        * for the pixels with the wiring.
        */}
      {/* And only while the register is the screen in front: kept alive behind
          another tab (TabPanes), it would otherwise go on hanging its drawer in
          the bar above every other screen. */}
      {headerSlot && inFront && createPortal(<CashBox refreshOn={salesMade} showProfit compact />, headerSlot)}

      {/*
        * The customer and the counter's buttons, in the bar on a wide screen.
        *
        * Same reasoning as the drawer: the state is this page's, only the
        * pixels go up. Sized like the bar's own buttons, with a hairline
        * between the customer and the four actions so the row reads as two
        * things rather than five.
        */}
      {counterInBar &&
        createPortal(
          <>
            <div className="min-w-0">
              <CustomerPicker customer={customer} onChange={chooseCustomer} compact />
            </div>
            <span aria-hidden="true" className="mx-1 h-6 w-px shrink-0 bg-slate-200" />
            {counterButtons.map(([Icon, name, tip, onClick]) => (
              <button
                key={name}
                onClick={onClick}
                title={tip}
                aria-label={name}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
              >
                <Icon size={18} />
              </button>
            ))}
          </>,
          counterSlot,
        )}

      {editingPack && (
        <PackEditor
          item={cart.find((i) => i.lineKey === editingPack)}
          products={products}
          onClose={() => setEditingPack(null)}
          onSave={(parts) => {
            /*
             * Put back exactly as it was, so the line goes back to meaning
             * "whatever the pack is" rather than freezing today's definition
             * onto it. The two are the same list now and need not stay so.
             */
            const line = cart.find((i) => i.lineKey === editingPack);
            const original = line?.bundleOf || [];
            const same =
              parts.length === original.length &&
              parts.every(
                (c) =>
                  original.find((o) => o.productId === c.productId)?.quantity === c.quantity,
              );
            setPackParts(editingPack, same ? null : parts);
            setEditingPack(null);
          }}
        />
      )}

      {scanning && (
        <BarcodeScanner
          onCancel={() => setScanning(false)}
          /*
           * Straight into the path a USB scanner's keystrokes already end up
           * in, so a code read by the camera behaves exactly like one read by
           * the gun: found, it joins the sale; unknown, it says so.
           */
          onScanned={(code) => {
            setScanning(false);
            handleScan(code);
          }}
        />
      )}

      {pricing && (
        <LinePrice
          item={pricing}
          onClose={() => setPricing(null)}
          onSet={(price) => {
            setLinePrice(pricing.lineKey, price);
            setPricing(null);
          }}
        />
      )}

      {pickingUnitFor && (
        <UnitPicker
          product={pickingUnitFor}
          onClose={() => setPickingUnitFor(null)}
          onPick={(unit) => {
            setSellingUnit({ product: pickingUnitFor, unit });
            setPickingUnitFor(null);
          }}
        />
      )}

      {buyingHandset && (
        <BuyHandsetModal
          onClose={() => setBuyingHandset(false)}
          onSaved={async () => {
            setBuyingHandset(false);
            await loadData();
            setSalesMade((n) => n + 1);
          }}
          /*
           * Nothing is saved by the dialog in this mode — it hands the phone
           * back here and the sale carries both. A trade-in written down
           * against a sale that then failed is a shop holding stock it never
           * bought.
           */
          saleTotal={total}
          onTakeAgainstSale={
            cart.length > 0
              ? (taken) => {
                  setTradeIn(taken);
                  setBuyingHandset(false);
                }
              : null
          }
        />
      )}

      {sellingUnit && (
        <PhoneSaleDialog
          product={sellingUnit.product}
          unit={sellingUnit.unit}
          /* Whoever the sale is already for — see chooseCustomer. */
          buyer={buyer}
          customer={customer}
          onCancel={() => setSellingUnit(null)}
          onAdd={(details) => {
            addPhoneToCart(sellingUnit.product, sellingUnit.unit, details);
            setSellingUnit(null);
          }}
        />
      )}

      {heldDialog === 'hold' && (
        <HoldSaleDialog
          cart={cart}
          context={saleContext()}
          customer={customer}
          total={total}
          onClose={() => setHeldDialog(null)}
          onHeld={({ count }) => {
            // The counter is free again, so the screen has to be too.
            setCart([]);
            setDiscountValue(0);
            setDiscountMode('percent');
            setDiscountOpen(false);
            setTrade(false);
            setCustomer(null);
            // The old phone goes with it: a trade-in left attached to a cleared
            // counter would be taken in against the next customer.
            setTradeIn(null);
            setBuyer({ name: '', phone: '' });
            setAccounts([]);
            setHeldCount(count);
            setHeldDialog(null);
          }}
        />
      )}

      {heldDialog === 'list' && (
        <HeldSalesDialog
          onClose={() => setHeldDialog(null)}
          onCountChange={setHeldCount}
          onResume={({ held, issues, count }) => applyHeldSale(held, issues, count)}
        />
      )}

      {resumeIssues && <ResumeIssues issues={resumeIssues} onClose={() => setResumeIssues(null)} />}

      {takingRepair && <TakeInRepair onClose={() => setTakingRepair(false)} />}

      {showingSales && (
        <SittingSales
          onClose={() => setShowingSales(false)}
          /* A void or a return moves the drawer, so the panel above has to
             catch up the same way it does after a sale. */
          onChanged={() => setSalesMade((n) => n + 1)}
        />
      )}

      {sellingSim && (
        <SellSim
          onClose={() => setSellingSim(false)}
          buyer={buyer}
          customer={customer}
          onPicked={({ sim, price, buyer: who, idPhoto }) => {
            /*
             * A SIM never merges with anything: it is one card with one number,
             * and its own buyer.
             */
            setCart((prev) => [
              ...prev,
              {
                lineKey: `sim:${sim.id}`,
                productId: sim.product_id,
                unitId: sim.id,
                name: sim.product_name,
                imei: sim.msisdn,
                price,
                stock: 1,
                quantity: 1,
                idPhoto,
              },
            ]);
            if (who?.name || who?.phone) setBuyer({ name: who.name, phone: who.phone });
          }}
        />
      )}

      {sendingCredit && (
        <SendCredit
          onClose={() => setSendingCredit(false)}
          customer={customer}
          onPicked={({ walletId, carrierName, msisdn, amount, price, quote }) => {
            setCart((prev) => [
              ...prev,
              {
                lineKey: `credit:${Date.now()}`,
                productId: null,
                unitId: null,
                name: `${carrierName} credit — $${amount}`,
                /* The number is optional now, so the line reads as the send it
                   is rather than starting with an empty separator. */
                imei: [msisdn, `${quote.smsCount} SMS`].filter(Boolean).join(' · '),
                price,
                stock: 1,
                quantity: 1,
                creditSend: { walletId, msisdn, amount },
              },
            ]);
          }}
        />
      )}

      {receipt && <Receipt receipt={receipt} onClose={() => setReceipt(null)} />}
    </div>
  );
}
