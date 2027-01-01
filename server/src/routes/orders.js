import { Router } from 'express';
import { branchParams } from '../lib/branchScope.js';
import crypto from 'crypto';
import { db, transaction } from '../db.js';
import { requireAuth, requirePermission, tokenFromQuery } from '../middleware/auth.js';
import { renderReceiptPdf, sendPdf } from '../lib/paperPdf.js';
import { can } from '../lib/permissions.js';
import { productForCode } from '../lib/barcodes.js';
import { getSettings, taxRate } from '../lib/settings.js';
import { addEntry, balanceOf, creditCheck } from '../lib/accounts.js';
import { dominantMethod, readTenders, recordTenders, tenderSplit, tendersFor } from '../lib/tenders.js';
import { currentSession, recordMovement, registerAccountId, registerSession, requiresSession, tillFor } from '../lib/cash.js';
import { notify } from '../lib/telegram.js';
import { refundText, returnText, saleText } from '../lib/notifyText.js';
import { postRefund, postSale } from '../lib/postings.js';
import {
  isAvailable,
  returnOneUnit,
  returnUnitsOfOrder,
  sellUnit,
  syncStockFromUnits,
} from '../lib/units.js';
import {
  chargeSale,
  recordMovement as recordWalletMovement,
  refundOrder as refundWallets,
  refundOrderLine as refundWalletLine,
} from '../lib/wallets.js';
import { mainBranchId, moveStock, stockAt, stockElsewhere } from '../lib/stock.js';
import { logStockMovement } from '../lib/stockLog.js';
import { branchById, isWarehouse } from '../lib/branches.js';
import {
  availableFromParts,
  movePartsStock,
  partsCost,
  partsUsedOn,
  recordLineParts,
  resolveLineParts,
} from '../lib/bundles.js';
import { encryptSecret } from '../lib/secrets.js';
import { setIdPhoto } from '../lib/idPhotos.js';
import { scratchPlan } from '../lib/validityCards.js';
import { quote, describe as describeCredit } from '../lib/credit.js';
import { creditCostBasis } from '../lib/wallets.js';
import { orderMessage, sendable } from '../lib/whatsapp.js';
import { takeTradeIn } from '../lib/repairs.js';
import { dayEndUtc, dayStartUtc, shopZone } from '../lib/shopTime.js';
import {
  CHANGE_MODES,
  round2,
  roundLbp,
  changeBreakdown,
  combinedUsd,
  tenderTotals,
  validatePayments,
} from '../lib/currency.js';

/** The three ways a counter agrees a discount. */
export const DISCOUNT_MODES = ['percent', 'usd', 'lbp'];

/** What kind of account the shop set up for the customer. */
export const ACCOUNT_KINDS = ['icloud', 'gmail', 'other'];

const router = Router();

/*
 * Read per request, not once at boot.
 *
 * A shop turning tax off has to see it gone from the next sale, not after
 * somebody restarts the server — and on a machine running a shop, nobody is
 * going to.
 */
router.get('/tax-rate', requireAuth, (req, res) => {
  const settings = getSettings();
  res.json({
    taxRate: taxRate(settings),
    taxName: settings.tax_name || 'Tax',
    taxEnabled: String(settings.tax_enabled) === 'true',
  });
});

/**
 * One line of calling credit, priced.
 *
 * The split into messages and the fee per message are worked out here from the
 * carrier's own settings, never taken from the request: the browser can say how
 * much the customer asked for and what they were charged, but what it costs the
 * shop is not the browser's to assert.
 *
 * The price defaults to the face value, because that is what most shops charge
 * — and it is deliberately allowed to be less than the cost. A shop selling $10
 * for $10 is losing the sixty cents of message fees, and the honest thing is to
 * record that and show it in the margin rather than refuse the sale.
 */
function buildCreditLine(item, branchId, exchangeRate) {
  const { walletId, msisdn, amount } = item.creditSend || {};

  const wallet = db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId);
  if (!wallet) throw new Error('Pick which carrier the credit is coming from');
  if (!wallet.sends_credit) throw new Error(`${wallet.name} is not set up to send credit`);
  if (!wallet.active) throw new Error(`${wallet.name} is closed`);

  /*
   * Who it went to, when the shop bothered to say.
   *
   * It used to be required, and it is genuinely useful — "did the $10 reach
   * that number" is a question customers come back with, and it is answered
   * from this column. But it is not what the sale *is*: a shop that tops up
   * the phone in the hand of the person paying already knows whose it is, and
   * making them type it turns a five-second sale into a form. Left blank it is
   * simply an unrecorded number, not a broken sale.
   */
  const to = String(msisdn || '').trim();

  // Throws with something the counter can act on for a bad amount.
  const quoted = quote(amount, wallet.sms_fee);

  /*
   * What the shop is really out of pocket, not the face value.
   *
   * A shop that gets its credit back off validity cards did not pay a dollar
   * for a dollar of it, and costing the line at face value would report that
   * the most profitable half of the business earns nothing. The fees are
   * multiplied too — they come off the same balance, so they are worth what
   * that balance cost.
   */
  const basis = creditCostBasis(wallet.id, branchId);
  const realCost = round2(quoted.cost * basis);

  /*
   * Priced in pounds, because that is the only way credit is quoted here —
   * "110,000 a dollar". Converted back at today's rate because the order is
   * kept in dollars, the same as every other line.
   */
  const suggested =
    exchangeRate > 0
      ? round2(Math.round(quoted.amount * wallet.credit_price_lbp) / exchangeRate)
      : quoted.amount;

  const charged =
    item.price === undefined || item.price === null ? suggested : Number(item.price);
  if (!Number.isFinite(charged) || charged < 0) {
    throw new Error('The price for the credit must be zero or more');
  }

  return {
    creditSend: { wallet, to, quoted, realCost, basis },
    product: null,
    quantity: 1,
    price: charged,
    lineTotal: round2(charged),
    unit: null,
    isGift: false,
    branchId,
    name: `${wallet.name} credit — $${quoted.amount} to ${to}`,
  };
}

/**
 * The lines of a sale, each pack carrying what actually went in the bag.
 *
 * Attached here rather than left to the caller because there are three places
 * that read a sale back — the receipt printed at the counter, a reprint, and an
 * offline till catching up — and a pack that listed its parts on one of them
 * and not the others would be a receipt that disagreed with itself depending on
 * which screen it was printed from.
 */
function itemsOfOrder(orderId) {
  return db
    .prepare(
      /*
       * The number on the handset that left, on the line it left on. The
       * receipt is the customer's proof of which phone they bought, and a
       * warranty claim starts with the IMEI on the slip — a receipt that said
       * "Galaxy A55" and nothing else could be for any of them.
       */
      `SELECT oi.*, u.imei, u.imei2, p.unit_kind
         FROM order_items oi
         LEFT JOIN product_units u ON u.id = oi.unit_id
         LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ?
        ORDER BY oi.id`,
    )
    .all(orderId)
    .map((item) => {
      if (!item.product_id) return item;
      const parts = partsUsedOn(item.id, item.product_id);
      // Absent, not empty, for anything that is not a pack — so the screens can
      // ask "is this a pack?" without a second field to keep in step.
      return parts.length ? { ...item, components: parts } : item;
    });
}

router.post('/', requireAuth, requirePermission('register'), (req, res) => {
  // The shop this sale happens in: the cashier's own counter, or whichever the
  // owner has switched to. Set by resolveBranch on every request.
  const branchId = req.branchId;
  /*
   * A warehouse has no counter. Stock leaves it on a transfer to a shop that
   * sells, never on a receipt — a sale rung up "at the warehouse" would be a
   * sale with no drawer behind it and a shelf nobody meant to sell from.
   */
  if (isWarehouse(branchId)) {
    return res.status(400).json({
      error: `${branchById(branchId)?.name || 'This branch'} is a warehouse — move the stock to a shop and sell it there`,
    });
  }
  const {
    items,
    discountPercent = 0,
    paymentMethod,
    amountTendered,
    payments,
    /*
     * How it was paid, when it took more than one thing: a list of pieces
     * rather than one method. `paymentMethod` above is the older shape and
     * still works, so a till that queued a sale offline before this existed
     * still checks out.
     */
    tenders = null,
    changeCurrency = 'LBP',
    changeUsd: requestedChangeUsd = null,
    changeLbp: requestedChangeLbp = null,
    customerId = null,
    salespersonId = null,
    buyerName = null,
    buyerPhone = null,
    accounts = [],
    /*
     * How the discount was agreed: `{ mode: 'percent' | 'usd' | 'lbp', value }`.
     * `discountPercent` above is the older shape and still works.
     */
    discount = null,
    /*
     * A handset handed over as part of this sale.
     *
     * The commonest sale in a phone shop is not a sale, it is a swap: an old
     * phone in, a newer one out, and some money one way or the other. Doing
     * that as a purchase and then a sale leaves the arithmetic to the cashier
     * and the drawer moving twice for one exchange — and gets it wrong in the
     * case the shop notices most, which is when the old phone is worth more
     * than the new one and the shop is the one paying.
     */
    tradeIn = null,
    /*
     * The till's own name for this sale, when it has one.
     *
     * Sent by a till that made the sale while the server was unreachable and is
     * catching up. It is what stops a retry becoming a second sale — see below,
     * and see the unique index in db.js.
     */
    clientRef = null,
  } = req.body || {};

  /*
   * Already have it? Hand back the sale that exists.
   *
   * The dangerous failure is not the send that fails, it is the one that
   * succeeds and looks like it failed — the answer lost on the way back, the
   * till trying again, and the shop having sold the same phone twice. Answered
   * before any of the work below, so a replay costs nothing and changes
   * nothing.
   */
  if (clientRef) {
    const already = db.prepare('SELECT * FROM orders WHERE client_ref = ?').get(String(clientRef));
    if (already) {
      return res.status(200).json({
        order: already,
        items: itemsOfOrder(already.id),
        alreadyHad: true,
      });
    }
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart must contain at least one item' });
  }
  /*
   * One method, or a list of pieces — but one of the two.
   *
   * `tenders` is how a split arrives; `paymentMethod` is the older shape, still
   * sent by a till that queued a sale offline before splits existed. The list
   * is checked properly further down, where a bad one can be refused before
   * anything has moved.
   */
  const hasTenders = Array.isArray(tenders) && tenders.length > 0;
  if (!hasTenders && !['cash', 'card', 'account'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'paymentMethod must be cash, card or account' });
  }
  if (!hasTenders && paymentMethod === 'account' && !customerId) {
    return res.status(400).json({ error: 'A customer is required for an account sale' });
  }
  /*
   * Who made the sale, for the incentive on it: somebody on the payroll, still
   * working here. The rate they are on is written onto the sale, so a change
   * to it next month does not rewrite this one.
   */
  let salesperson = null;
  if (salespersonId) {
    salesperson = db
      .prepare('SELECT id, commission_rate FROM employees WHERE id = ? AND active = 1')
      .get(Number(salespersonId));
    if (!salesperson) return res.status(400).json({ error: 'That salesperson is not on the payroll' });
  }
  /*
   * A discount is three different things depending on how it was agreed.
   *
   * "Ten per cent off" and "call it fifty dollars" and "knock off two hundred
   * thousand" are all normal at a counter, and the cashier should not have to
   * work out which percentage the last two come to. The percentage is still
   * accepted on its own, because a till that made a sale offline is holding
   * payloads written before any of this existed.
   *
   * A discount in pounds is converted with the *server's* rate, not the
   * browser's: what the shop is owed is not the browser's to assert.
   */
  const discountMode = discount?.mode ?? (discountPercent ? 'percent' : 'percent');
  const discountValue = Number(discount?.value ?? discountPercent ?? 0);
  if (!DISCOUNT_MODES.includes(discountMode)) {
    return res.status(400).json({ error: `discount.mode must be one of: ${DISCOUNT_MODES.join(', ')}` });
  }
  if (!Number.isFinite(discountValue) || discountValue < 0) {
    return res.status(400).json({ error: 'A discount cannot be less than nothing' });
  }
  if (discountMode === 'percent' && discountValue > 100) {
    return res.status(400).json({ error: 'A discount cannot be more than 100%' });
  }
  // 'SPLIT' is a third way of giving change, not a third currency.
  if (!CHANGE_MODES.includes(changeCurrency)) {
    return res.status(400).json({ error: `changeCurrency must be one of: ${CHANGE_MODES.join(', ')}` });
  }
  if (changeCurrency === 'SPLIT' && (Number(requestedChangeUsd) < 0 || Number(requestedChangeLbp) < 0)) {
    return res.status(400).json({ error: 'Change given cannot be negative in either currency' });
  }

  const { exchange_rate: exchangeRate, lbp_rounding: lbpRounding } = getSettings();

  // A bare `amountTendered` is treated as a single USD cash leg, so older
  // clients keep working now that tender is a list.
  const tender =
    payments ?? (amountTendered !== undefined ? [{ currency: 'USD', amount: amountTendered }] : null);

  try {
    const result = transaction(() => {
      const lineItems = [];
      let subtotal = 0;

      const claimedUnits = new Set();

      for (const item of items) {
        /*
         * Calling credit sent by SMS, which is not a product at all: nothing
         * comes off a shelf and nothing has a catalogue price. What it costs
         * the shop is the credit plus a fee for every message the carrier makes
         * it send, and that is worked out here rather than trusted from the
         * browser — it is the figure the shop's margin is made of.
         */
        if (item.creditSend) {
          lineItems.push(buildCreditLine(item, branchId, exchangeRate));
          subtotal += lineItems.at(-1).lineTotal;
          continue;
        }

        const product = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(item.productId);
        if (!product) throw new Error(`Product ${item.productId} not found`);
        const quantity = Number(item.quantity);
        if (!Number.isInteger(quantity) || quantity <= 0) {
          throw new Error(`Invalid quantity for ${product.name}`);
        }

        /*
         * A serialised product is sold one identified handset at a time. Two of
         * "an iPhone 13" is meaningless — it is this IMEI and that IMEI, each
         * with its own cost, so the cart carries a line per unit.
         */
        let unit = null;
        /*
         * What this pack is being made of, or null for anything that is not a
         * pack. Declared out here because it is decided in the branch below and
         * needed when the line is written, and because "not a bundle" and "a
         * bundle whose parts we have not worked out yet" must not be the same
         * value.
         */
        let lineParts = null;
        if (product.tracks_units) {
          if (!item.unitId) throw new Error(`Pick which ${product.name} — it is tracked by IMEI`);
          if (quantity !== 1) throw new Error(`${product.name} sells one unit per line`);

          unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(item.unitId);
          if (!unit || unit.product_id !== product.id) {
            throw new Error(`That unit is not a ${product.name}`);
          }
          if (!isAvailable(unit.status)) {
            throw new Error(`${unit.imei} is already ${unit.status.replace('_', ' ')}`);
          }
          // Two lines naming one handset would sell it twice and only take it
          // off the shelf once.
          if (claimedUnits.has(unit.id)) throw new Error(`${unit.imei} is on this sale twice`);
          claimedUnits.add(unit.id);
          /*
           * And standing at this counter. A phone is one object in one shop,
           * and the shelf it comes off is the one it is really on — so a sale
           * rung up at the other branch took it off *this* shelf while saying
           * it happened there, and the two branches' counts drifted apart by
           * exactly the phones sold across town. Refused by name, with where
           * the handset is, the way a loose product short here names the
           * branch that has it.
           */
          const standsAt = unit.branch_id ?? mainBranchId();
          if (standsAt !== branchId) {
            const there = branchById(standsAt);
            throw new Error(
              `${unit.imei} is at ${there?.name ?? 'another branch'} — transfer it here before selling it`,
            );
          }
        } else {
          /*
           * A unit named against a product that is not serialised is a caller
           * bug, and ignoring it would be the worst kind: the sale would go
           * through, the handset would stay on the shelf, and whoever sent it
           * would believe otherwise.
           */
          if (item.unitId) throw new Error(`${product.name} is not tracked by IMEI`);
          /*
           * A card has no shelf to run out of. What limits it is the credit
           * behind it, and that is spent below rather than counted here — an
           * empty wallet is a bill to settle with the supplier, not a customer
           * to turn away at the counter.
           */
          /*
           * At this counter, not across the company: a phone sitting in the
           * other branch cannot be handed to the customer standing here.
           */
          /*
           * A bundle has no shelf of its own — nothing sits in the stockroom
           * called "starter pack". What limits it is whichever of its parts
           * runs out first, so that is what is counted and that is what the
           * refusal names.
           *
           * Counting the bundle's own row instead would refuse every bundle
           * sale ever attempted, because that row is always zero and always
           * will be.
           */
          /*
           * And what limits it is what *this* pack is being made of, which the
           * counter is allowed to change. A cashier swapping the black case for
           * the blue one has not made a different product; they have made this
           * pack out of what the customer wanted, and the shelf that has to be
           * counted is the blue one.
           */
          lineParts = resolveLineParts(product.id, item.components);
          if (lineParts) {
            const canMake = availableFromParts(branchId, lineParts);
            if (canMake < quantity) {
              const short = lineParts
                .filter((c) => stockAt(branchId, c.productId) < c.quantity * quantity)
                .map((c) => `${c.name} (${stockAt(branchId, c.productId)} left)`);
              throw new Error(
                `Only ${canMake} × ${product.name} can be made up — short of ${short.join(', ')}`,
              );
            }
          }

          const here = stockAt(branchId, product.id);
          /*
           * A validity card has no shelf of its own either. What limits it is
           * the card it is delivered by, which is checked when that card is
           * spent — counting a quantity here would refuse a sale the shop can
           * perfectly well make.
           */
          /*
           * And a service has no shelf at all — see lib/stock.js. Counting a
           * quantity for one refuses the very thing it exists to allow: a shop
           * charging for an hour's labour would be told it had run out of
           * hours.
           */
          if (
            !lineParts &&
            !product.wallet_id &&
            !product.validity_days &&
            !product.is_service &&
            here < quantity
          ) {
            const elsewhere = stockElsewhere(branchId, product.id);
            const alsoAt = elsewhere.length
              ? ` — ${elsewhere.map((b) => `${b.stock} at ${b.branch_name}`).join(', ')}`
              : '';
            throw new Error(
              `Not enough stock for ${product.name} (have ${here}, need ${quantity})${alsoAt}`,
            );
          }
        }

        /*
         * A gift still leaves the shop, so stock moves — but it is not revenue.
         * Charging zero and counting it as a sale at full price would flatter
         * the margin on every handset thrown in with a case.
         */
        const isGift = Boolean(item.isGift);

        /*
         * The price is haggled over at the counter, so the line carries what
         * was actually agreed rather than the catalogue figure. An override of
         * zero is meaningful — a phone given away is not the same as one at
         * list — so only `undefined` falls back.
         */
        const agreed =
          item.price === undefined || item.price === null ? product.price : Number(item.price);
        if (!Number.isFinite(agreed) || agreed < 0) {
          throw new Error(`${product.name} needs a price of zero or more`);
        }

        const lineDiscount = Math.max(0, Number(item.discount) || 0);
        if (lineDiscount > agreed * quantity) {
          throw new Error(`The discount on ${product.name} is more than the line comes to`);
        }

        const lineTotal = isGift ? 0 : round2(agreed * quantity - lineDiscount);
        subtotal += lineTotal;
        lineItems.push({
          product,
          quantity,
          lineTotal,
          unit,
          isGift,
          price: agreed,
          // Null for an ordinary product; for a pack, exactly what goes in the
          // bag — which is what comes off the shelves and what a refund puts
          // back, whether or not it matches the catalogue.
          parts: lineParts,
          /*
           * Only meaningful on a SIM, and only ever set by the register's SIM
           * dialog. A photo sent against anything else is simply carried and
           * attached to that line — harmless, and refusing it would be a rule
           * with no failure behind it.
           */
          idPhoto: item.idPhoto || null,
        });
      }

      subtotal = round2(subtotal);
      /*
       * Never more than the goods came to. A discount bigger than the sale
       * would make the total negative, which is a different thing entirely —
       * money owed to the customer — and it has one honest cause, a trade-in.
       */
      const discountAmount = Math.min(
        subtotal,
        round2(
          discountMode === 'percent'
            ? subtotal * (discountValue / 100)
            : discountMode === 'lbp'
              ? (exchangeRate > 0 ? discountValue / exchangeRate : 0)
              : discountValue,
        ),
      );
      const taxableAmount = round2(subtotal - discountAmount);
      const tax = round2(taxableAmount * taxRate());
      const total = round2(taxableAmount + tax);

      /*
       * What the goods came to, less what the old phone was worth, is what
       * somebody actually has to hand over — and it is allowed to be negative.
       *
       * Everything below settles `due`, not `total`. `total` stays what the
       * sale was worth, because that is what the receipt, the day's takings and
       * the profit are all about; the trade-in is how it was paid for, not a
       * discount on it.
       */
      const tradeInValue = tradeIn ? round2(Number(tradeIn.value)) : 0;
      if (tradeIn && (!Number.isFinite(tradeInValue) || tradeInValue <= 0)) {
        throw new Error('What is the old phone worth?');
      }
      const due = round2(total - tradeInValue);
      // Read here so a bad payment is refused before anything has moved.
      const tenderLines = readTenders(tenders, exchangeRate);
      // Money going the other way: the old phone was worth more than the new one.
      const owedToCustomer = due < 0 ? round2(-due) : 0;

      /*
       * Money about to leave the drawer needs a drawer that is open, and this
       * is the one path that pays out without going through the cash branch
       * below — where that check already lives.
       */
      if (owedToCustomer > 0 && requiresSession() && !registerSession(branchId)) {
        throw new Error('The cashbox is closed — open it before paying the difference');
      }

      if (owedToCustomer > 0 && paymentMethod !== 'cash') {
        /*
         * Paying a customer by card is not a thing, and putting it on their
         * account would be the shop owing money to somebody who came in to buy
         * something. Notes out of the drawer is the only honest way to settle
         * this, so it is the only one offered.
         */
        throw new Error('Pay the difference in cash — the customer is owed money on this sale');
      }

      let amountTenderedValue = null;
      let changeDue = null;
      let paidUsd = 0;
      let paidLbp = 0;
      let changeUsd = 0;
      let changeLbp = 0;

      /*
       * How it was paid, when it took more than one thing.
       *
       * `tenders` is the new shape and `paymentMethod` the old one; a till that
       * queued a sale offline before this existed still sends the old, so both
       * are understood and the old path below is left exactly as it was.
       */
      const split = tenderLines ? tenderSplit(tenderLines) : null;
      if (split) {
        if (round2(split.total) + 0.01 < due) {
          throw new Error(
            `The payments come to ${split.total.toFixed(2)} USD, less than the ${due.toFixed(2)} USD due`,
          );
        }
        if (split.account > 0 && !customerId) {
          throw new Error('Name the customer whose account the rest is going on');
        }
        if (split.account > 0) {
          // Inside the transaction, so a concurrent sale cannot slip the
          // customer past their limit between the check and the insert.
          const check = creditCheck(customerId, split.account);
          if (!check.ok) throw new Error(check.error);
        }
        if (split.cash > 0 && requiresSession() && !registerSession(branchId)) {
          throw new Error('The cashbox is closed — open it before taking cash');
        }

        paidUsd = split.cashUsd;
        paidLbp = split.cashLbp;
        amountTenderedValue = split.total;

        /*
         * Change comes out of the cash, and only out of the cash. Nobody hands
         * back notes because a card was over-swiped, and an account remainder
         * is by definition exactly what is left.
         */
        changeDue = round2(Math.max(0, split.total - due));
        if (changeDue > 0) {
          const breakdown = changeBreakdown(
            changeDue,
            changeCurrency,
            exchangeRate,
            lbpRounding,
            requestedChangeUsd,
            requestedChangeLbp,
          );
          changeUsd = breakdown.changeUsd;
          changeLbp = breakdown.changeLbp;
        }
      }

      if (!split && paymentMethod === 'account') {
        // Checked inside the transaction so a concurrent sale cannot slip the
        // customer past their limit between the check and the insert.
        const check = creditCheck(customerId, due);
        if (!check.ok) throw new Error(check.error);
      }

      if (!split && paymentMethod === 'cash' && due > 0) {
        /*
         * Cash needs a drawer to go into. Card and account sales do not touch
         * it, so they are left alone — refusing those would stop the shop
         * trading for no reason.
         */
        // This branch's drawer: a sale at one counter cannot be taken against
        // the other shop's till.
        if (requiresSession() && !registerSession(branchId)) {
          throw new Error('The cashbox is closed — open it before taking cash');
        }

        const invalid = validatePayments(tender || []);
        if (invalid) throw new Error(invalid);

        const totals = tenderTotals(tender, exchangeRate);
        /*
         * Short by less than the shop can be paid in is not short.
         *
         * The pounds a customer is asked for are rounded to the shop's step,
         * so paying exactly what the screen said can come to a fraction of a
         * cent under the dollar total. Refusing that is refusing the money the
         * shop itself asked for; the shortfall is forgiven when, rounded the
         * way the shop rounds pounds, it comes to nothing.
         */
        const short = round2(due - totals.totalUsdEquivalent);
        const forgivable = short > 0 && roundLbp(short * exchangeRate, lbpRounding) <= 0;
        if (short > 0 && !forgivable) {
          throw new Error(
            `Tendered ${totals.totalUsdEquivalent.toFixed(2)} USD is less than the ${due.toFixed(2)} USD due`,
          );
        }

        paidUsd = totals.paidUsd;
        paidLbp = totals.paidLbp;
        amountTenderedValue = totals.totalUsdEquivalent;
        changeDue = Math.max(0, round2(totals.totalUsdEquivalent - due));

        const breakdown = changeBreakdown(
          changeDue,
          changeCurrency,
          exchangeRate,
          lbpRounding,
          requestedChangeUsd,
          requestedChangeLbp,
        );
        changeUsd = breakdown.changeUsd;
        changeLbp = breakdown.changeLbp;

        /*
         * Both halves of a split are the cashier's to name, so the two together
         * can miss the exact change by whatever rounding to a giveable note
         * costs. Anything beyond that is a slipped digit — 25,000,000 LL where
         * 2,500,000 was meant — and the shop should not pay for it silently.
         */
        if (changeCurrency === 'SPLIT') {
          const given = combinedUsd(changeUsd, changeLbp, exchangeRate);
          const slack = round2(lbpRounding / exchangeRate) + 0.01;
          if (given > changeDue + slack) {
            throw new Error(
              `Change of ${given.toFixed(2)} USD is more than the ${changeDue.toFixed(2)} USD owed`,
            );
          }
        }
      }

      /*
       * Take the old phone in before the order is written, so its cost is on
       * the shelf whichever way the money went.
       *
       * Paid at its agreed value even though no notes changed hands for it:
       * that is what the shop gave up to get it, and costing it at zero would
       * report the whole of its eventual resale as profit.
       *
       * The drawer is deliberately *not* moved here. `takeTradeIn` records the
       * purchase; the money is settled once, below, as the net of this sale.
       */
      let tradeInRecord = null;
      if (tradeIn) {
        tradeInRecord = takeTradeIn(
          {
            ...tradeIn,
            paidUsd: tradeInValue,
            paidLbp: 0,
            customerId: tradeIn.customerId ?? customerId ?? null,
            exchangeRate,
          },
          req.user.id,
          branchId,
        );
      }

      const orderNumber = `ORD-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const orderInfo = db.prepare(`
        INSERT INTO orders (
          order_number, cashier_id, customer_id, subtotal, discount, tax, total, payment_method,
          amount_tendered, change_due, status,
          exchange_rate, paid_usd, paid_lbp, change_usd, change_lbp, change_currency,
          buyer_name, buyer_phone, branch_id, cash_session_id, client_ref,
          trade_in_value, trade_in_id, salesperson_id, incentive_rate
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        orderNumber, req.user.id, customerId || null, subtotal, discountAmount, tax, total,
        split ? dominantMethod(split) : paymentMethod,
        amountTenderedValue, changeDue,
        exchangeRate, paidUsd, paidLbp, changeUsd, changeLbp,
        (split ? split.cash > 0 : paymentMethod === 'cash') ? changeCurrency : null,
        buyerName?.trim() || null,
        buyerPhone?.trim() || null,
        // Which shop sold it. Everything a branch reports about itself — its
        // takings, its profit, its shift report — reads from this.
        branchId,
        /*
         * And which sitting of its drawer, so "what has this register sold"
         * can be answered exactly rather than by comparing timestamps that are
         * only kept to the second.
         */
        registerSession(branchId)?.id ?? null,
        clientRef ? String(clientRef) : null,
        tradeInValue,
        tradeInRecord?.tradeInId ?? null,
        salesperson?.id ?? null,
        salesperson ? salesperson.commission_rate : null,
      );

      const orderId = orderInfo.lastInsertRowid;

      // The detail under the single method above: what each piece was, and
      // which app it came through when it was not cash.
      if (tenderLines) recordTenders(orderId, tenderLines);

      // The cost is copied onto the line, not looked up later: profit for a
      // sale made last month must not change when a supplier puts a price up.
      const insertItem = db.prepare(`
        INSERT INTO order_items (order_id, product_id, name, price, quantity, line_total, cost, unit_id, is_gift)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);


      /*
       * Things the sale did that the cashier should hear about, said back on
       * the response. Not refusals — the sale is the shop's money and it goes
       * through — but a card scratched with nothing coming back is a loss the
       * shop would want to know about now, not at the end of the month.
       */
      const warnings = [];

      for (const li of lineItems) {
        /*
         * A serialised line carries the cost of the handset that left, not the
         * product's average — the point of tracking units is that this one's
         * margin is its own. Credit costs what the carrier took off the
         * balance, messages included.
         */
        const cost = li.creditSend
          ? li.creditSend.realCost
          : li.unit
            ? li.unit.cost
            : li.parts
              ? /*
                 * A pack costs what its parts cost, and it has to be *these*
                 * parts. A swapped-in case at twice the price is a swapped-in
                 * case at twice the price, and a margin worked out from the
                 * catalogue would quietly report the pack as earning what it
                 * would have earned if nobody had asked for anything.
                 */
                partsCost(li.parts)
              : (li.product.cost ?? null);

        const lineInfo = insertItem.run(
          orderId,
          li.product?.id ?? null,
          li.product?.name ?? li.name,
          li.isGift ? 0 : li.price,
          li.quantity,
          li.lineTotal,
          cost,
          li.unit?.id ?? null,
          li.isGift ? 1 : 0,
        );
        const orderItemId = Number(lineInfo.lastInsertRowid);

        /*
         * A SIM is a line registered to a person, so the buyer's ID is
         * photographed at the counter and kept against the sale — this line
         * rather than the card, because a SIM returned and sold on again has a
         * different buyer the second time.
         */
        if (li.idPhoto) setIdPhoto('sim_sale', orderItemId, li.idPhoto, req.user.id);

        /*
         * What actually went in the bag, frozen against the line.
         *
         * Written for every pack, not only for a substituted one. A definition
         * that changes next month must not rewrite what a sale last month took
         * off the shelves — and a refund reads this, so "the pack as it was
         * sold" has to be a fact on the row rather than a lookup that has moved
         * on.
         */
        if (li.parts) recordLineParts(orderItemId, li.parts);

        if (li.creditSend) {
          const { wallet, to, quoted } = li.creditSend;
          /*
           * The balance loses the credit and the message fees together — the
           * fees are the part a shop never sees, so they are spent through the
           * same movement rather than left as a rounding difference nobody
           * accounts for.
           */
          recordWalletMovement({
            walletId: wallet.id,
            kind: 'sale',
            /*
             * The balance loses the credit and the fees at face value — that is
             * how much credit is gone, whatever it cost to get. What it cost is
             * on the order line, where margin is read from.
             */
            amount: -quoted.cost,
            amountUsd: -quoted.cost,
            orderId,
            userId: req.user.id,
            branchId,
            note: to
              ? `$${quoted.amount} to ${to} — ${quoted.smsCount} SMS`
              : `$${quoted.amount} — ${quoted.smsCount} SMS`,
          });

          db.prepare(
            `INSERT INTO credit_sends
               (order_id, wallet_id, msisdn, amount, sms_count, fee_each, fees, cost, charged,
                breakdown, branch_id, user_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            orderId, wallet.id, to, quoted.amount, quoted.smsCount, quoted.feeEach, quoted.fees,
            quoted.cost, li.lineTotal, describeCredit(quoted), branchId, req.user.id,
          );
        } else if (li.unit) {
          sellUnit(li.unit.id, li.product.id, orderId);
          /*
           * The warranty is copied onto the handset as it leaves, not read from
           * the product later. Shortening the shop's policy tomorrow must not
           * shorten the cover somebody is already holding.
           */
          db.prepare(
            `UPDATE product_units SET warranty_months = ?, warranty_starts = date('now') WHERE id = ?`,
          ).run(li.product.warranty_months ?? 0, li.unit.id);
          // Stock is recounted from the units rather than decremented, so the
          // two can never drift apart.
          syncStockFromUnits(li.product.id);
          logStockMovement({ productId: li.product.id, userId: req.user.id, delta: -1, reason: 'sale', note: orderNumber, branchId });
        } else if (li.product.validity_days) {
          /*
           * A validity card is three things happening at once.
           *
           * The customer pays for days. A whole recharge card is scratched to
           * deliver them, so that card's credit is spent out of the wallet
           * behind it. And the dollars the shop takes back off the customer's
           * line land on its own carrier balance, ready to resell — which is
           * where this shop's margin actually comes from.
           *
           * Doing the last two by hand is how a credit balance ends up as a
           * number nobody trusts, so selling the validity card does all three.
           *
           * A card that has not been linked yet sells the days and nothing
           * else. That is a real arrangement, not an oversight — the shop
           * says so by leaving the link empty.
           */
          /*
           * Every card on the list, not one.
           *
           * A 180-day package is often two cards — sometimes two of the same
           * denomination — because the carrier sells what it sells and the
           * package is priced against a total. `scratchPlan` refuses outright
           * if any of them has been retired since it was linked, rather than
           * scratching the rest and leaving the package half delivered.
           */
          const scratched = scratchPlan(li.product);
          if (scratched.length && !(li.product.credit_recovered > 0 && li.product.credit_wallet_id)) {
            warnings.push(
              `${li.product.name} scratched ${scratched
                .map((c) => `${c.quantity * li.quantity} × ${c.name}`)
                .join(', ')} but nothing came back onto a carrier balance — set how much comes back, and onto which balance, under Cards`,
            );
          }
          for (const card of scratched) {
            const linked = db.prepare('SELECT * FROM products WHERE id = ?').get(card.cardId);
            const each = li.quantity * card.quantity;

            if (linked.wallet_id) {
              chargeSale({
                walletId: linked.wallet_id,
                product: linked,
                quantity: each,
                orderId,
                userId: req.user.id,
                branchId,
              });
            } else {
              // A linked card held as ordinary stock comes off the shelf instead.
              moveStock({ branchId, productId: linked.id, delta: -each });
              logStockMovement({
                productId: linked.id,
                userId: req.user.id,
                delta: -each,
                reason: 'sale',
                note: `${orderNumber} · ${li.product.name}`,
                branchId,
              });
            }
          }

          if (li.product.credit_recovered > 0 && li.product.credit_wallet_id) {
            recordWalletMovement({
              walletId: li.product.credit_wallet_id,
              kind: 'top_up',
              amount: round2(li.product.credit_recovered * li.quantity),
              /*
               * It cost nothing: the card it came off was already bought and
               * has just been sold at a margin. Costing it at face value would
               * report that reselling it earns nothing.
               */
              costUsd: 0,
              orderId,
              productId: li.product.id,
              userId: req.user.id,
              branchId,
              note: `Back off ${li.quantity} × ${li.product.name}`,
            });
          }
        } else if (li.product.wallet_id) {
          /*
           * The wallet is this product's stock, so selling a card spends it.
           * A gift is spent too: giving a recharge away still uses the credit
           * the shop paid for, even though nothing is charged for it.
           */
          chargeSale({
            walletId: li.product.wallet_id,
            product: li.product,
            quantity: li.quantity,
            orderId,
            userId: req.user.id,
            branchId,
          });
        } else if (li.parts) {
          /*
           * A pack comes off the shelves its parts are on, not off a shelf of
           * its own — and off the shelves of the parts *this* pack was made of,
           * which is the whole point of letting the counter change them.
           */
          movePartsStock({ branchId, parts: li.parts, quantity: li.quantity });
          for (const c of li.parts) {
            logStockMovement({
              productId: c.productId,
              userId: req.user.id,
              delta: -(Number(c.quantity) || 0) * li.quantity,
              reason: 'sale',
              note: `${orderNumber} · ${li.product.name}`,
              branchId,
            });
          }
        } else {
          moveStock({ branchId, productId: li.product.id, delta: -li.quantity });
          logStockMovement({ productId: li.product.id, userId: req.user.id, delta: -li.quantity, reason: 'sale', note: orderNumber, branchId });
        }
      }

      /*
       * What goes on the customer's account.
       *
       * With a split that is the piece they did not settle — the commonest
       * case being a customer who is short and pays the rest on Friday. Without
       * one it is the whole sale, as before.
       */
      const onAccount = split ? split.account : paymentMethod === 'account' ? due : 0;
      if (onAccount > 0) {
        addEntry({
          partyType: 'customer',
          partyId: customerId,
          kind: 'sale',
          // What they owe is the balance after the old phone came off it, not
          // the ticket price of what they walked out with.
          amountUsd: onAccount,
          exchangeRate,
          orderId,
          note: orderNumber,
          userId: req.user.id,
          // Where it happened, so the cash-flow feed can be a branch's own.
          branchId: req.branchId,
        });
      }

      /*
       * Accounts the shop set up on the customer's behalf. The password is
       * encrypted before it touches the table; only the username is searchable,
       * which is what the counter has when someone comes back.
       */
      if (Array.isArray(accounts) && accounts.length > 0) {
        const insertAccount = db.prepare(
          `INSERT INTO order_accounts (order_id, unit_id, kind, username, password_enc, note)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const a of accounts) {
          const username = String(a?.username ?? '').trim();
          if (!username) continue;
          if (!ACCOUNT_KINDS.includes(a?.kind)) {
            throw new Error(`Account type must be one of: ${ACCOUNT_KINDS.join(', ')}`);
          }
          // Only against a handset actually on this sale — an account pinned to
          // someone else's phone would surface under the wrong IMEI later.
          const unitId = a.unitId && claimedUnits.has(a.unitId) ? a.unitId : null;
          insertAccount.run(orderId, unitId, a.kind, username, encryptSecret(a.password), a.note || null);
        }
      }

      /*
       * What actually stayed in the drawer: taken less change given back, per
       * currency. A $20 note for a $7 sale with change in pounds leaves the
       * drawer $20 heavier and its pounds lighter, and both need recording or
       * the count will not add up.
       */
      // A split moves the drawer for its cash piece and for nothing else; a
      // card or an account remainder never touched it.
      if (split ? split.cash > 0 : paymentMethod === 'cash') {
        recordMovement({
          // The drawer in front of the cashier, named rather than left to the
          // shop's default account — which for a shop that keeps its money in
          // a safe is not the drawer at all.
          accountId: registerAccountId(branchId),
          kind: 'sale',
          amountUsd: round2(paidUsd - changeUsd),
          amountLbp: paidLbp - changeLbp,
          orderId,
          note: orderNumber,
          userId: req.user.id,
        });
      }

      /*
       * The other direction: the old phone was worth more than the new one, so
       * the customer leaves with notes.
       *
       * One movement for the net, not a purchase out and a sale in. The drawer
       * is counted at the end of the shift against what actually happened at
       * the counter, and what happened was one exchange with one difference
       * paid — recording it as two would make the shift report describe two
       * transactions nobody would recognise.
       */
      if (owedToCustomer > 0) {
        recordMovement({
          accountId: registerAccountId(branchId),
          kind: 'cash_out',
          amountUsd: -owedToCustomer,
          reason: 'supplier',
          orderId,
          note: `${orderNumber} — paid the difference on a trade-in`,
          userId: req.user.id,
        });
      }

      /*
       * And the books, inside this same transaction.
       *
       * Together or neither. A sale that moved stock and took money but posted
       * nothing leaves the ledger permanently wrong by that sale and nothing
       * will ever find it again — so this is not fired off afterwards the way a
       * notification is. It cannot refuse the sale either: see lib/postings.js,
       * where every unmapped account falls back to Suspense rather than
       * throwing.
       */
      postSale({
        order: db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId),
        items: itemsOfOrder(orderId),
        tillAccountId: registerAccountId(branchId),
        userId: req.user.id,
      });

      return {
        orderId,
        orderNumber,
        subtotal,
        discountAmount,
        tax,
        total,
        changeDue,
        tradeInValue,
        due,
        owedToCustomer,
        warnings,
      };
    })();

    /*
     * Read back with the names on it, not as a bare row.
     *
     * The receipt shown the instant a sale goes through was built from
     * `SELECT *`, which carries `customer_id` and no customer *name* — so it
     * could never print who the sale was for, however much the receipt asked
     * for one. A reprint reads the same order through the join below and did
     * have the name, which is what made this look fixed when it was not: the
     * two paths were showing different things about the same sale.
     */
    const order = db
      .prepare(
        `SELECT o.*, u.name AS cashier_name, c.name AS customer_name, sp.name AS salesperson_name
         FROM orders o
         JOIN users u ON u.id = o.cashier_id
         LEFT JOIN customers c ON c.id = o.customer_id
         LEFT JOIN employees sp ON sp.id = o.salesperson_id
         WHERE o.id = ?`,
      )
      .get(result.orderId);
    const orderItems = itemsOfOrder(result.orderId);
    /*
     * What they still owe, for the receipt.
     *
     * A customer buying on account should walk out knowing the figure, and the
     * moment to tell them is the piece of paper in their hand — asking at the
     * counter next month is how a shop ends up arguing about it. Read after the
     * sale is posted, so it is the balance including what was just bought.
     */
    const withBalance = order.customer_id
      ? { ...order, customer_balance: balanceOf('customer', order.customer_id) }
      : order;
    res.status(201).json({
      order: withBalance,
      items: orderItems,
      tenders: tendersFor(order.id),
      /* Only when there is something to say: a sale with nothing to warn about
         should not carry an empty list every caller has to know about. */
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    });

    /*
     * And the owner's phone, after the till already has its answer.
     *
     * Below the response deliberately: a notification is a courtesy and the
     * sale is the shop's money, so nothing about telling somebody may delay or
     * fail a sale that has already happened. `notify` never throws and never
     * blocks — see lib/telegram.js.
     */
    notify(
      'sale',
      saleText({
        orderNumber: order.order_number,
        total: order.total,
        paymentMethod: order.payment_method,
        itemCount: orderItems.length,
        user: order.cashier_name,
        branchId: order.branch_id,
        customer: order.customer_name,
      }),
    );
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/', requireAuth, (req, res) => {
  const { from, to } = req.query;
  /*
   * Which app the electronic money came through, when the tender said.
   *
   * A Whish transfer and a bank card are both `card` to the drawer — neither
   * is in it — and the list showed both as "Card". The shop reconciling its
   * Whish balance against the day's sales had to open each one. The tender
   * carries the name (see lib/tenders.js), so the row carries it too.
   */
  let sql = `SELECT o.*, u.name AS cashier_name, c.name AS customer_name, sp.name AS salesperson_name,
    (SELECT op.label FROM order_payments op
      WHERE op.order_id = o.id AND op.method = 'card' AND op.label IS NOT NULL AND op.label != ''
      ORDER BY op.id LIMIT 1) AS card_label
    FROM orders o JOIN users u ON u.id = o.cashier_id
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN employees sp ON sp.id = o.salesperson_id WHERE 1=1`;
  const params = [];

  /*
   * The counter these sales were rung up at. Alongside the cashier filter
   * below, not instead of it: one says whose sales, the other says whose shop.
   */
  sql += ' AND (? IS NULL OR o.branch_id = ?)';
  params.push(...branchParams(req));

  /*
   * Whose sales, on top of whose shop.
   *
   * Normally your own: a cashier has no business reading what the others took.
   * But whoever may *undo* a sale has to be able to find it — a customer comes
   * back the next day, and the person on shift is not the person who sold it.
   * Refusing to show them the sale they are allowed to refund is a rule that
   * only ever stops the right thing happening, and it is what sent returns to
   * the back office. Still their own branch, which the clause above pins.
   */
  if (req.user.role !== 'admin' && !can(req.user, 'refunds')) {
    sql += ' AND o.cashier_id = ?';
    params.push(req.user.id);
  }
  /*
   * A range is inclusive of both whole days, in the shop's own day.
   *
   * `created_at` is a timestamp and these come in as dates, so comparing them
   * raw made `to` mean "up to midnight at the start of that day" — asking for
   * sales up to today returned everything except today, which is the one day
   * anybody is actually looking at.
   *
   * And the day is the shop's, cut where the profit report cuts it — see
   * lib/shopTime.js. This list is what somebody checks the report against, so
   * the two agreeing about which day a sale belongs to is the whole point:
   * before this, a sale rung up after midnight was in one of them and not the
   * other.
   */
  const zone = shopZone();
  if (from) {
    sql += ' AND o.created_at >= ?';
    params.push(dayStartUtc(from, zone));
  }
  if (to) {
    sql += ' AND o.created_at <= ?';
    params.push(dayEndUtc(to, zone));
  }
  /*
   * `?scope=sitting` — what has been sold on this till since it was opened.
   *
   * The question a cashier asks is "what have I rung up today", and today means
   * this sitting: the drawer was counted at the start of it, so the sales that
   * belong to it are the ones that have to reconcile against it. Scoped to the
   * branch too, because the second shop's takings are not this one's.
   *
   * A closed drawer has no sitting, so it has no sales — said with an empty
   * list rather than by quietly falling back to every sale ever rung up.
   */
  if (req.query.scope === 'sitting') {
    const session = registerSession(req.branchId);
    if (!session) return res.json({ orders: [], session: null });
    sql += ' AND o.cash_session_id = ?';
    params.push(session.id);
  }

  /*
   * Finding the sale somebody has come back to.
   *
   * Two things get offered at a counter and they are not worth two boxes: the
   * number on the receipt in the customer's hand, and the customer's name when
   * the receipt is at home. Matched anywhere in either, because a receipt
   * number is long — ORD-1757… and four characters — and what gets read out is
   * the tail of it.
   *
   * Without this, returning something is limited to whatever the recent list
   * still holds, which is a couple of days in a busy shop. That is what pushed
   * returns off the register and into the back office.
   */
  const q = String(req.query.q || '').trim();

  /*
   * A scanned barcode is a different question, and the box is the same box.
   *
   * At a counter the thing in somebody's hand is usually the *product*, not the
   * receipt — "this charger came back, when did we sell it?" — and until now
   * the scanner going off in this box found nothing at all. So a code that
   * belongs to a product resolves to that product, and the sales that contain
   * it become the answer.
   */
  let scanned = q ? productForCode(q) : null;

  /*
   * Named outright, or by name.
   *
   * From an item's own history the product is already known, so it is given
   * by id and the sales are the answer. From a search box, a name is what
   * gets typed — "charger", "A15 screen" — and a name that fits exactly one
   * product is as good as its barcode. One that fits several is offered back
   * as a short list to choose from rather than guessed at.
   */
  let candidates = [];
  if (req.query.productId) {
    scanned = db
      .prepare('SELECT id, name, sku, barcode FROM products WHERE id = ?')
      .get(Number(req.query.productId)) || null;
  } else if (q && !scanned) {
    candidates = db
      .prepare(
        `SELECT id, name, sku, barcode FROM products
          WHERE lower(name) LIKE ? ORDER BY active DESC, name LIMIT 8`,
      )
      .all(`%${q.toLowerCase()}%`);
    if (candidates.length === 1) {
      scanned = candidates[0];
      candidates = [];
    }
  }

  if (scanned && !q) {
    sql += ' AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ?)';
    params.push(scanned.id);
  } else if (q) {
    sql += ` AND (o.order_number LIKE ? OR c.name LIKE ? OR o.buyer_name LIKE ?
                  OR EXISTS (SELECT 1 FROM order_items oi
                              WHERE oi.order_id = o.id
                                AND (${scanned ? 'oi.product_id = ?' : 'lower(oi.name) LIKE ?'})))`;
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, scanned ? scanned.id : `%${q.toLowerCase()}%`);
  }

  sql += ' ORDER BY o.created_at DESC LIMIT 500';

  const orders = db.prepare(sql).all(...params);

  /*
   * When the query was a product, each sale carries that product's line.
   *
   * Which is what makes this a *sales history for the thing being handed back*
   * rather than a list of receipts: how many went out on each one, at what
   * price, and how many have already come back — enough to return it from
   * here, off a sale that had five other things on it.
   */
  let lines;
  if (scanned && orders.length) {
    const holes = orders.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, order_id, name, quantity, returned_qty, price, unit_id
           FROM order_items
          WHERE product_id = ? AND order_id IN (${holes})`,
      )
      .all(scanned.id, ...orders.map((o) => o.id));
    lines = new Map();
    /* A product can appear twice on one sale — two lines at two prices, which
       is what haggling over the second one looks like. Kept as a list. */
    for (const row of rows) {
      if (!lines.has(row.order_id)) lines.set(row.order_id, []);
      lines.get(row.order_id).push(row);
    }
  }

  res.json({
    orders: lines ? orders.map((o) => ({ ...o, lines: lines.get(o.id) || [] })) : orders,
    product: scanned || null,
    /* Several products fit the name typed: the screen offers them to pick. */
    products: candidates,
  });
});

/** One sale with the names on it, or null. */
function orderWithNames(id) {
  return db.prepare(`
    SELECT o.*, u.name AS cashier_name, c.name AS customer_name, sp.name AS salesperson_name
    FROM orders o JOIN users u ON u.id = o.cashier_id
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN employees sp ON sp.id = o.salesperson_id WHERE o.id = ?
  `).get(id);
}

/*
 * Who may read a sale: your own, anybody's if you run the shop — or anybody's
 * *at your own counter* if you are the one allowed to refund it. Same reason
 * as the list above, and pinned to the branch the way that list is: reading
 * another shop's sale is not something a refund needs.
 */
function mayReadOrder(req, order) {
  const mayRefundHere = can(req.user, 'refunds') && order.branch_id === req.branchId;
  return req.user.role === 'admin' || mayRefundHere || order.cashier_id === req.user.id;
}

/** The receipt as a file, to keep on a phone or send on. */
router.get('/:id/receipt.pdf', tokenFromQuery, requireAuth, (req, res) => {
  const order = orderWithNames(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!mayReadOrder(req, order)) return res.status(403).json({ error: 'Insufficient permissions' });
  const pdf = renderReceiptPdf(
    { order, items: itemsOfOrder(order.id), tenders: tendersFor(order.id) },
    { timeZone: req.query.tz },
  );
  sendPdf(res, pdf, `${order.order_number}.pdf`);
});

router.get('/:id', requireAuth, (req, res) => {
  const order = orderWithNames(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!mayReadOrder(req, order)) return res.status(403).json({ error: 'Insufficient permissions' });
  const items = itemsOfOrder(req.params.id);
  // See the note where a sale is created: a reprint carries the balance too.
  const withBalance = order.customer_id
    ? { ...order, customer_balance: balanceOf('customer', order.customer_id) }
    : order;
  // And how it was paid for, when that took more than one thing.
  res.json({ order: withBalance, items, tenders: tendersFor(order.id) });
});

/**
 * The receipt as a WhatsApp message, ready to send.
 *
 * Same rule as reading the order itself: your own sales, or anybody's if you
 * run the shop. `?phone=` overrides what is on file, for the customer who gives
 * a different number at the counter than the one the shop wrote down.
 */
router.get('/:id/whatsapp', requireAuth, (req, res) => {
  const order = db.prepare('SELECT id, cashier_id FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (req.user.role !== 'admin' && order.cashier_id !== req.user.id) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  res.json(sendable(orderMessage(order.id), req.query.phone || null));
});

/*
 * What goes back across the counter, and in which currency.
 *
 * A refund used to reverse the *tender legs*: what was paid in dollars less
 * the change in dollars, what was paid in pounds less the change in pounds.
 * For a $15 sale paid with a $50 note and 3,150,000 LL of change that is
 * "−$50 and +3,150,000 LL" — arithmetically the same fifteen dollars, and
 * nothing like what happened, which was a cashier handing over $15. The
 * drawer then said it was $50 down and three million pounds up, and the
 * report said the refund was fifty dollars.
 *
 * So a refund is one amount in one currency: the one the cashier hands
 * back. Chosen at the counter when it matters; defaulting to pounds only
 * when the customer paid in pounds and nothing else, because that is what
 * the drawer will have to give them.
 */
function refundLegs(order, refundUsd, currency = null) {
  const netUsd = round2((order.paid_usd || 0) - (order.change_usd || 0));
  const netLbp = Math.round((order.paid_lbp || 0) - (order.change_lbp || 0));
  const inPounds =
    currency === 'LBP' || (currency !== 'USD' && netLbp > 0 && netUsd <= 0);
  const rate = Number(order.exchange_rate) || 0;
  if (inPounds && rate > 0) return { amountUsd: 0, amountLbp: -Math.round(refundUsd * rate) };
  return { amountUsd: -round2(refundUsd), amountLbp: 0 };
}

function refundCurrencyFrom(body) {
  const c = String(body?.currency || '').toUpperCase();
  return c === 'LBP' || c === 'USD' ? c : null;
}

/**
 * The sale's own drawer movement, turned back exactly.
 *
 * A refund hands the customer the sale's total, which is right when the sale
 * was real: the change they walked out with was real too, and it is not
 * coming back. It is wrong when the sale never happened as rung up — $300,000
 * typed for a $3.33 card, change of twenty-seven billion pounds given on
 * paper, nobody handing anything over. Refunding $3.33 from that leaves the
 * drawer three hundred thousand dollars heavy and a mountain of pounds light,
 * and "drawer short" for the rest of the shift. So a void can say the tender
 * was a mistake, and then what comes out is what went in, pile by pile.
 */
function tenderUndone(order) {
  return {
    amountUsd: -round2((order.paid_usd || 0) - (order.change_usd || 0)),
    amountLbp: -Math.round((order.paid_lbp || 0) - (order.change_lbp || 0)),
  };
}

router.post('/:id/refund', requireAuth, requirePermission('refunds'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'refunded') return res.status(400).json({ error: 'Order already refunded' });

  /*
   * A swap cannot be undone by pressing refund.
   *
   * Reversing one means giving the customer their old phone back, taking the
   * new one off them, and moving the difference the other way — and the old
   * phone may already have been sold to somebody else this morning. Guessing at
   * any of that would leave a shop with a stock count and a drawer that are
   * both quietly wrong, which is worse than a refusal it can act on.
   */
  if (order.trade_in_value > 0) {
    return res.status(400).json({
      error:
        'This sale took a phone in part-exchange. Undo it by buying the new phone back and ' +
        'selling the old one on, so the handsets and the money both end up where they belong.',
    });
  }

  /* What the void hands back; worked out inside the transaction, read by the notice after it. */
  let refundable = round2(order.total);
  transaction(() => {
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);

    /*
     * Cards never came off a shelf, so nothing goes back on one — the credit is
     * returned to the wallet instead. Read from what was actually spent rather
     * than from the product as it stands today, in case it has since been
     * pointed at a different wallet.
     */
    const fromWallet = new Set(
      db
        .prepare("SELECT DISTINCT product_id FROM wallet_movements WHERE order_id = ? AND kind = 'sale'")
        .all(order.id)
        .map((r) => r.product_id),
    );

    /*
     * What is still out. A line returned one at a time before the void has
     * already gone back on the shelf and already been paid for, and putting
     * the whole line back again counted the returned ones twice — a sale of
     * four with one brought back left the shelf one heavier than before the
     * sale, and the customer paid out for the same item twice.
     */
    let alreadyRefunded = 0;
    for (const item of items) {
      const returned = Number(item.returned_qty) || 0;
      if (returned > 0 && item.quantity > 0) {
        alreadyRefunded = round2(alreadyRefunded + (lineShareOfTotal(order, item) * returned) / item.quantity);
      }
    }
    refundable = round2(Math.max(0, order.total - alreadyRefunded));

    for (const item of items) {
      const back = item.quantity - (Number(item.returned_qty) || 0);
      if (back <= 0) continue;
      // Serialised lines are put back by identity below; adding to `stock` here
      // as well would count the returned handset twice.
      if (item.product_id && !item.unit_id && !fromWallet.has(item.product_id)) {
        /*
         * A pack goes back as the parts that came out of it, which are recorded
         * against the line rather than looked up on the product. Reading the
         * definition here was the bug this table exists to prevent: a customer
         * who asked for the blue case would have handed back a pack and been
         * credited a black one to the shelf, leaving the shop short of one and
         * holding a phantom of the other.
         */
        const parts = partsUsedOn(item.id, item.product_id);
        if (parts.length) {
          movePartsStock({
            branchId: order.branch_id,
            parts,
            quantity: back,
            sign: 1,
          });
          for (const c of parts) {
            logStockMovement({
              productId: c.productId,
              userId: req.user.id,
              delta: (Number(c.quantity) || 0) * back,
              reason: 'refund',
              note: `${order.order_number} · ${item.name}`,
              branchId: order.branch_id,
            });
          }
        } else {
          moveStock({ branchId: order.branch_id, productId: item.product_id, delta: back });
          logStockMovement({
            productId: item.product_id,
            userId: req.user.id,
            delta: back,
            reason: 'refund',
            note: order.order_number,
            branchId: order.branch_id,
          });
        }
      }
    }
    /* Each handset back on the shelf it was sold from, written down like the rest. */
    for (const u of returnUnitsOfOrder(order.id)) {
      logStockMovement({
        productId: u.product_id,
        userId: req.user.id,
        delta: 1,
        reason: 'refund',
        note: order.order_number,
        branchId: u.branch_id ?? order.branch_id,
      });
    }
    refundWallets(order.id, req.user.id);
    db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(order.id);
    // Everything is back, so every line says so — otherwise a voided sale still
    // offers its lines for return one at a time.
    db.prepare('UPDATE order_items SET returned_qty = quantity WHERE order_id = ?').run(order.id);

    if (order.payment_method === 'account' && order.customer_id && refundable > 0) {
      addEntry({
        partyType: 'customer',
        partyId: order.customer_id,
        kind: 'refund',
        amountUsd: -refundable,
        orderId: order.id,
        note: `Refund of ${order.order_number}`,
        userId: req.user.id,
        // Where it happened, so the cash-flow feed can be a branch's own.
        branchId: req.branchId,
      });
    }

    /*
     * Which pile the money comes back out of: the drawer when this is the
     * register with its till open, the shop's main cash otherwise — a void
     * done from the Sales screen, or after the drawer was counted and closed,
     * is paid from the safe, not from a count somebody has already signed.
     */
    let till = tillFor({ atRegister: req.atRegister, branchId: order.branch_id });

    /*
     * Undoing the tender puts the money back where the sale put it.
     *
     * A refund from the Sales screen is paid from the safe — a drawer that
     * has been counted is not reopened for it. But a tender undone is not a
     * payment to anybody: it is the drawer's own record being corrected, and
     * correcting it in the safe leaves the drawer wrong by the typo and the
     * safe wrong by the same amount the other way. So while the drawer the
     * sale went into is still open, the undo goes there; once it has been
     * closed and counted, the safe is the only place left.
     */
    const undoTender = Boolean(req.body?.undoTender);
    if (undoTender) {
      const took = db
        .prepare(
          `SELECT s.account_id FROM cash_movements m
             JOIN cash_sessions s ON s.id = m.session_id
            WHERE m.order_id = ? AND m.kind = 'sale'
            ORDER BY m.id LIMIT 1`,
        )
        .get(order.id);
      if (took && currentSession(took.account_id)) till = took.account_id;
    }

    postRefund({
      order,
      items: itemsOfOrder(order.id),
      /* Only what is still owed: the line returns before the void paid their share already. */
      amount: alreadyRefunded > 0 ? refundable : null,
      tillAccountId: till,
      userId: req.user.id,
    });

    // Refunding a cash sale hands money back across the counter — the sale's
    // total, in one currency, not the tender turned inside out. Unless the
    // tender itself was the mistake: then it is exactly that, see tenderUndone.
    if (order.payment_method === 'cash' && (refundable > 0 || undoTender)) {
      recordMovement({
        accountId: till,
        kind: 'refund',
        ...(undoTender ? tenderUndone(order) : refundLegs(order, refundable, refundCurrencyFrom(req.body))),
        orderId: order.id,
        reason: 'refund',
        note: undoTender
          ? `Refund of ${order.order_number} — rung up by mistake, the cash undone as taken`
          : `Refund of ${order.order_number}`,
        userId: req.user.id,
      });
    }
  })();

  const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  res.json({ order: updated });

  // The one an owner most wants to hear about within seconds rather than in
  // tomorrow's report. Below the response, and never able to fail it.
  notify(
    'refund',
    refundText({
      orderNumber: order.order_number,
      total: refundable,
      user: req.user.name,
      branchId: order.branch_id,
      reason: req.body?.reason || null,
    }),
  );
});

/**
 * One thing off a sale, handed back.
 *
 * A customer returns one item out of six far more often than they hand the
 * whole sale back, and the only answer used to be to void all of it and ring
 * the rest up again — which loses the sale's own prices, its time of day and
 * its place in the takings, and hands back money that was never in dispute.
 *
 * What comes back is what that line contributed to the total, not its shelf
 * price: the customer paid after a discount and with tax on top, and refunding
 * the sticker price would hand back more than was ever taken.
 */
router.post('/:id/return-line', requireAuth, requirePermission('refunds'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'refunded') return res.status(400).json({ error: 'That sale was already voided' });

  const item = db
    .prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?')
    .get(req.body?.itemId, order.id);
  if (!item) return res.status(404).json({ error: 'That line is not on this sale' });

  const left = item.quantity - item.returned_qty;
  const returning = Number(req.body?.quantity ?? left);
  if (!Number.isInteger(returning) || returning <= 0) {
    return res.status(400).json({ error: 'Say how many are coming back' });
  }
  if (returning > left) {
    return res.status(400).json({
      error:
        left === 0
          ? `${item.name} has already been returned`
          : `Only ${left} of ${item.name} left to return`,
    });
  }

  /*
   * The line's share of what was actually paid. Discount and tax both apply
   * across the whole sale, so a line is worth its slice of the total rather
   * than its own price — refunding the sticker price would hand back money the
   * shop never took.
   *
   * Worked out as a running total against the line rather than per item, so
   * that returning three then two refunds exactly what returning five would:
   * the rounding lands once, on the line, instead of once per return.
   *
   * A sale that was entirely gifted has no subtotal to take a share of, and
   * nothing was paid for it either — so nothing goes back.
   */
  const lineShare = order.subtotal > 0 ? round2((item.line_total / order.subtotal) * order.total) : 0;
  const refundedSoFar = round2((lineShare * item.returned_qty) / item.quantity);
  const refundedAfter = round2((lineShare * (item.returned_qty + returning)) / item.quantity);
  const refund = round2(refundedAfter - refundedSoFar);

  transaction(() => {
    const fromWallet = db
      .prepare(
        "SELECT 1 FROM wallet_movements WHERE order_id = ? AND kind = 'sale' AND product_id = ? LIMIT 1",
      )
      .get(order.id, item.product_id);

    const returnNote = `${order.order_number} · ${returning} returned`;
    if (item.unit_id) {
      // A handset is one line of one, so returning the line returns that phone.
      const unit = returnOneUnit(item.unit_id);
      if (unit) {
        logStockMovement({
          productId: unit.product_id,
          userId: req.user.id,
          delta: 1,
          reason: 'refund',
          note: returnNote,
          branchId: unit.branch_id ?? order.branch_id,
        });
      }
    } else if (fromWallet) {
      refundWalletLine({
        orderId: order.id,
        productId: item.product_id,
        returning,
        sold: item.quantity,
        userId: req.user.id,
      });
    } else if (item.product_id) {
      // As above: the parts this line actually went out with, not the ones the
      // catalogue says the pack contains today.
      const parts = partsUsedOn(item.id, item.product_id);
      if (parts.length) {
        movePartsStock({ branchId: order.branch_id, parts, quantity: returning, sign: 1 });
        for (const c of parts) {
          logStockMovement({
            productId: c.productId,
            userId: req.user.id,
            delta: (Number(c.quantity) || 0) * returning,
            reason: 'refund',
            note: `${returnNote} · ${item.name}`,
            branchId: order.branch_id,
          });
        }
      } else {
        moveStock({ branchId: order.branch_id, productId: item.product_id, delta: returning });
        logStockMovement({
          productId: item.product_id,
          userId: req.user.id,
          delta: returning,
          reason: 'refund',
          note: returnNote,
          branchId: order.branch_id,
        });
      }
    }

    db.prepare('UPDATE order_items SET returned_qty = returned_qty + ? WHERE id = ?').run(
      returning,
      item.id,
    );

    /*
     * A sale with nothing left on it is a voided sale, however it got there.
     * Said once, here, so the two routes cannot disagree about what a fully
     * returned order looks like.
     */
    const outstanding = db
      .prepare('SELECT COALESCE(SUM(quantity - returned_qty), 0) AS n FROM order_items WHERE order_id = ?')
      .get(order.id).n;
    if (outstanding === 0) {
      db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(order.id);
    }

    if (order.payment_method === 'account' && order.customer_id) {
      addEntry({
        partyType: 'customer',
        partyId: order.customer_id,
        kind: 'refund',
        amountUsd: -refund,
        orderId: order.id,
        note: `Returned ${returning} × ${item.name} from ${order.order_number}`,
        userId: req.user.id,
        // Where it happened, so the cash-flow feed can be a branch's own.
        branchId: req.branchId,
      });
    }

    /* The drawer at the register with the till open; the main cash anywhere
       else, including a return taken after the drawer was closed. */
    const till = tillFor({ atRegister: req.atRegister, branchId: order.branch_id });
    postRefund({
      order,
      items: itemsOfOrder(order.id),
      amount: refund,
      tillAccountId: till,
      userId: req.user.id,
    });

    /*
     * Money handed back comes out of that till — in the currency it came in.
     * A customer who paid in pounds is given pounds back, so the share of the
     * sale being returned is taken off each leg of what was actually tendered
     * rather than converted into dollars on the way out.
     */
    if (order.payment_method === 'cash' && order.total > 0) {
      recordMovement({
        accountId: till,
        kind: 'refund',
        ...refundLegs(order, refund, refundCurrencyFrom(req.body)),
        orderId: order.id,
        /* Tagged with the line, so undoing this return can reverse exactly
           this movement — see the column's note in db.js. */
        orderItemId: item.id,
        reason: 'refund',
        note: `Returned ${returning} × ${item.name} from ${order.order_number}`,
        userId: req.user.id,
      });
    }
  })();

  res.json({
    refunded: refund,
    order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id),
  });

  notify(
    'return',
    returnText({
      orderNumber: order.order_number,
      amount: refund,
      quantity: returning,
      itemName: item.name,
      user: req.user.name,
      branchId: order.branch_id,
    }),
  );
});

/*
 * A return taken back.
 *
 * "I should be able to cancel a refund if I did it by mistake." Until now a
 * return was final: the line said returned, the money had left the drawer,
 * and the only way back was to ring the same thing up again as a new sale —
 * which is a second sale on the day's list for a thing that was sold once.
 *
 * So a return is undone the way it was done, in reverse: the goods go back
 * off the shelf (or the handset is sold again, or the card's credit spent
 * again), the money comes back into the drawer — exactly the movement that
 * went out, in the currency it went out in — and the books are turned back.
 *
 * Refused where it cannot be true any more: a returned handset already sold
 * to somebody else, a returned charger that has since been sold on and would
 * take the shelf below zero. Those are a new sale, not an undo.
 */
function lineShareOfTotal(order, item) {
  const subtotal = Number(order.subtotal) || 0;
  if (subtotal <= 0) return 0;
  return round2((Number(order.total) || 0) * ((Number(item.line_total) || 0) / subtotal));
}

function undoReturnsOnLine({ order, item, userId, branchId, atRegister = false }) {
  const back = Number(item.returned_qty) || 0;
  if (!(back > 0)) throw new Error(`Nothing on ${item.name} has been returned`);

  const fromWallet = db
    .prepare(
      "SELECT 1 FROM wallet_movements WHERE order_id = ? AND kind = 'sale' AND product_id = ? LIMIT 1",
    )
    .get(order.id, item.product_id);

  if (item.unit_id) {
    const unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(item.unit_id);
    if (!unit) throw new Error(`${item.name} is no longer in the catalogue`);
    if (unit.status !== 'returned' || unit.sold_order_id) {
      throw new Error(`${unit.imei} has been ${unit.status.replace('_', ' ')} since — sell it again instead`);
    }
    db.prepare(
      `UPDATE product_units SET status = 'sold', sold_order_id = ?, sold_at = datetime('now') WHERE id = ?`,
    ).run(order.id, unit.id);
    syncStockFromUnits(unit.product_id);
    logStockMovement({
      productId: unit.product_id,
      userId,
      delta: -1,
      reason: 'sale',
      note: `${order.order_number} · return undone`,
      branchId: unit.branch_id ?? order.branch_id,
    });
  } else if (fromWallet) {
    /* Spend the card's credit again: every refund movement this line put
       back, turned over. */
    const refunds = db
      .prepare(
        "SELECT * FROM wallet_movements WHERE order_id = ? AND kind = 'refund' AND product_id = ?",
      )
      .all(order.id, item.product_id);
    for (const m of refunds) {
      db.prepare(
        `INSERT INTO wallet_movements
           (wallet_id, kind, amount, amount_usd, exchange_rate, order_id, product_id, note, user_id, branch_id)
         VALUES (?, 'sale', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(m.wallet_id, -m.amount, -m.amount_usd, m.exchange_rate, order.id, m.product_id, 'Return undone', userId, m.branch_id);
    }
  } else if (item.product_id) {
    const parts = partsUsedOn(item.id, item.product_id);
    const undoNote = `${order.order_number} · return undone`;
    if (parts.length) {
      movePartsStock({ branchId: order.branch_id, parts, quantity: back, sign: -1 });
      for (const c of parts) {
        logStockMovement({
          productId: c.productId,
          userId,
          delta: -(Number(c.quantity) || 0) * back,
          reason: 'sale',
          note: `${undoNote} · ${item.name}`,
          branchId: order.branch_id,
        });
      }
    } else {
      // Throws if the shelf would go below zero: the returned goods were sold on.
      moveStock({ branchId: order.branch_id, productId: item.product_id, delta: -back });
      logStockMovement({
        productId: item.product_id,
        userId,
        delta: -back,
        reason: 'sale',
        note: undoNote,
        branchId: order.branch_id,
      });
    }
  }

  db.prepare('UPDATE order_items SET returned_qty = 0 WHERE id = ?').run(item.id);

  const refunded = round2(lineShareOfTotal(order, item) * (back / (Number(item.quantity) || 1)));

  if (order.payment_method === 'account' && order.customer_id && refunded > 0) {
    addEntry({
      partyType: 'customer',
      partyId: order.customer_id,
      kind: 'sale',
      amountUsd: refunded,
      orderId: order.id,
      note: `Return of ${back} × ${item.name} undone on ${order.order_number}`,
      userId,
      branchId,
    });
  }

  if (refunded > 0) {
    postRefund({
      order,
      items: itemsOfOrder(order.id),
      amount: refunded,
      tillAccountId: tillFor({ atRegister, branchId: order.branch_id }),
      userId,
      undo: true,
    });
  }

  /*
   * The money, exactly as it went out. Only movements since the last undo on
   * this line, so a line returned, undone, returned again and undone again
   * gives back each refund once.
   */
  const since =
    db
      .prepare(
        "SELECT MAX(id) AS id FROM cash_movements WHERE order_id = ? AND order_item_id = ? AND reason = 'return_undone'",
      )
      .get(order.id, item.id)?.id ?? 0;
  const out = db
    .prepare(
      "SELECT * FROM cash_movements WHERE order_id = ? AND order_item_id = ? AND kind = 'refund' AND id > ?",
    )
    .all(order.id, item.id, since);
  for (const m of out) {
    recordMovement({
      accountId: m.account_id,
      kind: 'sale',
      amountUsd: -m.amount_usd,
      amountLbp: -m.amount_lbp,
      orderId: order.id,
      orderItemId: item.id,
      reason: 'return_undone',
      note: `Return of ${back} × ${item.name} undone on ${order.order_number}`,
      userId,
    });
  }

  return { refunded, cashReversed: out.length };
}

router.post('/:id/return-line/undo', requireAuth, requirePermission('refunds'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const item = db
    .prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?')
    .get(Number(req.body?.itemId), order.id);
  if (!item) return res.status(404).json({ error: 'That line is not on this sale' });

  try {
    const restored = transaction(() => {
      const { refunded, cashReversed } = undoReturnsOnLine({
        order,
        item,
        userId: req.user.id,
        branchId: req.branchId,
        atRegister: req.atRegister,
      });
      /*
       * A return made before movements were tagged with their line.
       *
       * Its money left the drawer under the old rule — the tender turned
       * inside out — with nothing to say which line it was for, so there is
       * no movement to reverse by identity. The goods and the line were
       * still being put right, and the drawer was not, which is what the
       * shop saw: "I undo the refund but no changes in the cash on hand."
       * So what the line was refunded goes back in, in dollars, which is
       * what the drawer is counted in.
       */
      if (cashReversed === 0 && order.payment_method === 'cash' && refunded > 0) {
        recordMovement({
          accountId: tillFor({ atRegister: req.atRegister, branchId: order.branch_id }),
          kind: 'sale',
          amountUsd: refunded,
          orderId: order.id,
          orderItemId: item.id,
          reason: 'return_undone',
          note: `Return of ${item.name} undone on ${order.order_number}`,
          userId: req.user.id,
        });
      }
      /* A sale that was only "refunded" because every line had come back is a
         sale again the moment one of them has not. */
      if (order.status === 'refunded') {
        db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(order.id);
      }
      return refunded;
    })();
    res.json({
      order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id),
      items: itemsOfOrder(order.id),
      restored,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * A void taken back: every returned line undone, and the sale a sale again.
 *
 * The same routine, line by line, so the two cannot disagree about what
 * undoing means — and the void's own drawer movement, which is tagged with no
 * line, reversed with them.
 */
router.post('/:id/unrefund', requireAuth, requirePermission('refunds'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'refunded') return res.status(400).json({ error: 'This sale was not refunded' });

  try {
    transaction(() => {
      for (const item of db.prepare('SELECT * FROM order_items WHERE order_id = ? AND returned_qty > 0').all(order.id)) {
        undoReturnsOnLine({ order, item, userId: req.user.id, branchId: req.branchId, atRegister: req.atRegister });
      }
      const since =
        db
          .prepare(
            "SELECT MAX(id) AS id FROM cash_movements WHERE order_id = ? AND order_item_id IS NULL AND reason = 'return_undone'",
          )
          .get(order.id)?.id ?? 0;
      const voids = db
        .prepare(
          "SELECT * FROM cash_movements WHERE order_id = ? AND order_item_id IS NULL AND kind = 'refund' AND id > ?",
        )
        .all(order.id, since);
      for (const m of voids) {
        recordMovement({
          accountId: m.account_id,
          kind: 'sale',
          amountUsd: -m.amount_usd,
          amountLbp: -m.amount_lbp,
          orderId: order.id,
          reason: 'return_undone',
          note: `Void of ${order.order_number} undone`,
          userId: req.user.id,
        });
      }
      /* The void's account entry and its books were the whole sale; a line
         undo covered each line's share above, so nothing more to turn. */
      db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(order.id);
    })();
    res.json({
      order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id),
      items: itemsOfOrder(order.id),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
