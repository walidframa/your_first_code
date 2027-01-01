import { db } from '../db.js';
import { round2, tenderTotals, validatePayments } from './currency.js';
import { addEntry, creditCheck } from './accounts.js';
import { recordMovement } from './cash.js';
import { postDocument } from './postings.js';
import { cancelDocumentVouchers, recordDocumentVoucher } from './vouchers.js';
import { recordCostChange } from './costHistory.js';
import { currentUnit, parseImeiList, isAvailable, receiveUnits, syncStockFromUnits } from './units.js';
import { costOfLine } from './wallets.js';
import { mainBranchId, moveStock, stockAt } from './stock.js';
import { componentsOf, movePartsStock } from './bundles.js';
import { scratchPlan } from './validityCards.js';
import { taxRate } from './settings.js';
import { addExpense, deleteExpense } from './expenses.js';
import { shopDay } from './shopTime.js';

/**
 * When a document counts, if not at the moment it was written or confirmed.
 *
 * The date written on the paper, at noon, when it is not today's — so an
 * invoice dated last week sits in last week in the profit report and on the
 * customer's statement, and one dated ahead waits for its day. Today's paper
 * gets null: it is dated now, to the minute, like everything else that
 * happens today, which is what keeps it inside the sitting it was rung up in.
 * Noon rather than midnight so the day lands inside the shop's day whatever
 * zone the shop keeps.
 */
export function effectiveAt(day) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day === shopDay()) return null;
  return `${day} 12:00:00`;
}

/** The account entries follow the same clock. */
function postedAt(doc) {
  return effectiveAt(doc.issue_date);
}

/*
 * The shop's own rate, read when a document is priced rather than at boot —
 * see settings.js. Kept as a function so the export below stays a live figure
 * instead of whatever it happened to be when this file was first imported.
 */

/**
 * What each document type is for, and what confirming it does.
 *
 * `stock` is the direction stock moves on confirm; `posts` is the sign of the
 * ledger entry. A quotation and a sales order are commitments only — neither
 * touches stock or the books until they become an invoice.
 *
 * A **return** is an invoice run backwards. Goods a customer brings back come
 * onto the shelf and off their account; goods sent back to a supplier leave
 * the shelf and come off what the shop owes. `posts` is −1 for both, and every
 * sign below — the stock, the ledger entry, the cash — is derived from the
 * type rather than tested by name, so the two directions cannot drift apart.
 * A return raised from an invoice (`converted_from_id`) is capped at what that
 * invoice carried, less what has already come back on other returns.
 */
export const DOC_TYPES = {
  quotation: {
    label: 'Quotation',
    prefix: 'QT',
    party: 'customer',
    stock: 0,
    posts: 0,
    convertsTo: ['sales_order', 'sales_invoice'],
  },
  sales_order: {
    label: 'Sales order',
    prefix: 'SO',
    party: 'customer',
    stock: 0,
    posts: 0,
    convertsTo: ['sales_invoice'],
  },
  sales_invoice: {
    label: 'Sales invoice',
    prefix: 'SI',
    party: 'customer',
    stock: -1,
    posts: 1,
    convertsTo: ['sales_return'],
  },
  purchase_invoice: {
    label: 'Purchase invoice',
    prefix: 'PI',
    party: 'supplier',
    stock: 1,
    posts: 1,
    convertsTo: ['purchase_return'],
  },
  sales_return: {
    label: 'Sales return',
    prefix: 'SR',
    party: 'customer',
    stock: 1,
    posts: -1,
    convertsTo: [],
    returns: true,
  },
  purchase_return: {
    label: 'Purchase return',
    prefix: 'PR',
    party: 'supplier',
    stock: -1,
    posts: -1,
    convertsTo: [],
    returns: true,
  },
};

/**
 * Which way cash moves when a document is settled: +1 into the till, −1 out.
 *
 * A customer pays for an invoice and is paid for a return; a supplier is paid
 * for a delivery and pays for what goes back. Read off the type rather than
 * the name so a fifth kind of paper cannot be added with the money going the
 * wrong way.
 */
export function cashDirection(docType) {
  const type = DOC_TYPES[docType];
  if (!type || type.posts === 0) return 0;
  return type.posts * (type.party === 'customer' ? 1 : -1);
}

export const PARTY_TABLE = { customer: 'customers', supplier: 'suppliers' };

/**
 * Which way the party's account moves when the document posts: +1 billed to
 * them, −1 credited to them, 0 for paper that posts nothing.
 *
 * Anybody can be on either side of the counter. The repair shop two streets
 * over buys screens from this one and sells it the odd handset, so a sales
 * invoice can be made out to a supplier and a delivery booked in from a
 * customer. The ledger is signed per side — positive is what a customer owes
 * the shop, and what the shop owes a supplier — so when the party is the
 * other kind the posting flips: a sale to a supplier comes off what the shop
 * owes them, and a delivery from a customer goes on to what the shop owes.
 */
export function ledgerSign(doc) {
  const type = DOC_TYPES[doc.doc_type];
  if (!type || type.posts === 0) return 0;
  return type.posts * (doc.party_type === type.party ? 1 : -1);
}

/** Next number for a type, e.g. PI-0007. Sequential per type. */
export function nextDocNumber(docType) {
  const { prefix } = DOC_TYPES[docType];
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM documents WHERE doc_type = ?')
    .get(docType);
  let seq = row.n + 1;

  // Numbers must be unique even if a document was deleted, so step past clashes.
  const exists = db.prepare('SELECT 1 FROM documents WHERE doc_number = ?');
  let candidate = `${prefix}-${String(seq).padStart(4, '0')}`;
  while (exists.get(candidate)) {
    seq += 1;
    candidate = `${prefix}-${String(seq).padStart(4, '0')}`;
  }
  return candidate;
}

/**
 * Validate and price a set of lines.
 *
 * Prices default to the product's current price but may be overridden — a
 * purchase invoice is priced at cost, and quotations often carry a negotiated
 * figure. Quantities allow fractions for weighed goods.
 */
export function buildLines(items, docType) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('A document needs at least one line');
  }

  const lines = [];
  for (const item of items) {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Every line needs a quantity greater than zero');
    }

    let product = null;
    if (item.productId) {
      product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.productId);
      if (!product) throw new Error(`Product ${item.productId} not found`);
    }

    const name = item.name || product?.name;
    if (!name) throw new Error('Every line needs a product or a description');

    /* Priced at what the shop pays on the supplier's side of the counter,
       and at what it charges on the customer's — returns included. */
    const buying = DOC_TYPES[docType]?.party === 'supplier';
    const fallbackPrice = buying ? product?.cost : product?.price;
    const price = item.price !== undefined && item.price !== null ? Number(item.price) : Number(fallbackPrice);
    if (!Number.isFinite(price) || price < 0) {
      throw new Error(`Line "${name}" needs a price of zero or more`);
    }

    lines.push({
      productId: product?.id ?? null,
      name,
      sku: item.sku || product?.sku || null,
      price: round2(price),
      quantity,
      lineTotal: round2(price * quantity),
      /*
       * What the goods cost us. On a purchase invoice that is the price being
       * paid; on a sale it is the product's cost at the time, kept on the line
       * so profit is computed from what was true then.
       */
      cost: buying ? round2(price) : (product?.cost ?? null),
      // The IMEIs off the boxes, kept as typed so the delivery can be undone
      // against exactly the handsets it created.
      imeis: item.imeis ? String(item.imeis) : null,
    });
  }
  return lines;
}

/* ----------------------------------------------------------------- charges */

/**
 * The kinds of cost an invoice carries beyond its lines, and where each one
 * lands in the books when the shop pays it itself.
 */
export const CHARGE_KINDS = {
  shipping: { label: 'Shipping', category: 'transport' },
  customs: { label: 'Customs', category: 'tax' },
  commission: { label: 'Commission', category: 'fees' },
  other: { label: 'Other cost', category: 'other' },
};

/**
 * Validate the extra charges sent with a document.
 *
 * `billed` means on this invoice, to the party: in the total, on their
 * account, paid with the goods. Otherwise the shop paid somebody else for it
 * — the courier, the customs broker, the agent — and that is an expense of
 * its own, written when the document is confirmed. A return carries none:
 * nothing is shipped back with a freight bill on this paper.
 */
export function buildCharges(input, docType) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('Charges must be a list');
  const type = DOC_TYPES[docType];
  if (input.length && type?.returns) throw new Error('A return carries no extra charges');

  return input.map((c) => {
    const kind = CHARGE_KINDS[c.kind] ? c.kind : 'other';
    const amount = Number(c.amount ?? c.amountUsd);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`${c.label || CHARGE_KINDS[kind].label}: the amount has to be more than nothing`);
    }
    const billed = c.billed === undefined ? true : Boolean(c.billed);
    const paidWith = billed ? null : ['cash', 'bank', 'card', 'other'].includes(c.paidWith) ? c.paidWith : 'cash';
    return {
      kind,
      label: String(c.label || CHARGE_KINDS[kind].label).trim() || CHARGE_KINDS[kind].label,
      amountUsd: round2(amount),
      billed,
      paidWith,
      payee: c.payee ? String(c.payee).trim() || null : null,
    };
  });
}

export function chargesOf(documentId) {
  return db
    .prepare('SELECT * FROM document_charges WHERE document_id = ? ORDER BY id')
    .all(documentId)
    .map((c) => ({ ...c, billed: !!c.billed }));
}

/** Replace a document's charges with the list given. Only for a draft or a reversed document. */
export function saveCharges(documentId, charges) {
  db.prepare('DELETE FROM document_charges WHERE document_id = ?').run(documentId);
  const insert = db.prepare(
    `INSERT INTO document_charges (document_id, kind, label, amount_usd, billed, paid_with, payee)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const c of charges) {
    insert.run(documentId, c.kind, c.label, c.amountUsd, c.billed ? 1 : 0, c.paidWith, c.payee);
  }
}

/** What the charges on this invoice add to its total: the billed ones. */
export function billedCharges(charges) {
  return round2(charges.filter((c) => c.billed).reduce((sum, c) => sum + Number(c.amountUsd ?? c.amount_usd), 0));
}

/**
 * Subtotal, discount, tax and total for a set of lines.
 *
 * Charges billed on the invoice go on after the discount and outside the tax:
 * a freight bill is not discounted with the goods and is passed through at
 * what it cost. The shop's own tax setting is on the goods, as it always was.
 */
export function totalsFor(lines, discountPercent = 0, charges = [], discountAmount = null) {
  const subtotal = round2(lines.reduce((sum, l) => sum + l.lineTotal, 0));

  /*
   * A discount is given either way at a counter — "ten percent off" and
   * "call it a hundred" are both said — so both are taken. A figure is
   * capped at the goods: a hundred off eighty is eighty off. The percentage
   * it came to is kept beside it so every report that reads one still can.
   */
  let pct;
  let discount;
  let mode = 'percent';
  if (discountAmount !== null && discountAmount !== undefined && discountAmount !== '') {
    const amount = round2(Number(discountAmount) || 0);
    if (amount < 0) throw new Error('A discount cannot be less than nothing');
    discount = Math.min(amount, subtotal);
    pct = subtotal > 0 ? Math.round((discount / subtotal) * 10000) / 100 : 0;
    mode = 'amount';
  } else {
    pct = Number(discountPercent) || 0;
    if (pct < 0 || pct > 100) throw new Error('Discount must be between 0 and 100 percent');
    discount = round2(subtotal * (pct / 100));
  }
  const taxable = round2(subtotal - discount);
  const tax = round2(taxable * taxRate());
  const extra = billedCharges(charges);

  return {
    subtotal,
    discountPercent: pct,
    discount,
    discountMode: mode,
    tax,
    charges: extra,
    total: round2(taxable + tax + extra),
  };
}

/* ----------------------------------------------------------------- payment */

export const PAYMENT_METHODS = ['cash', 'card', 'transfer'];

/**
 * What was handed over on a document, in USD.
 *
 * Pounds are converted at the rate stored on the document rather than today's,
 * so a purchase settled last month still reconciles after the rate moves.
 */
export function paidUsdEquivalent(doc) {
  const rate = Number(doc.exchange_rate);
  const lbpAsUsd = rate > 0 ? Number(doc.paid_lbp || 0) / rate : 0;
  return round2(Number(doc.paid_usd || 0) + lbpAsUsd);
}

/** What is left on the party's account after the payment. */
export function outstandingOf(doc) {
  return round2(Number(doc.total) - paidUsdEquivalent(doc));
}

/**
 * Validate and total a payment made against a document.
 *
 * `payments` is the same { currency, amount } list the register uses, so a
 * supplier paid partly in dollars and partly in pounds is expressed the same
 * way at the counter and on a purchase invoice. Returns the sums plus the
 * method, or throws with a message meant for the user.
 */
export function settlement(payments, method, total, rate) {
  if (!payments || payments.length === 0) {
    return { paidUsd: 0, paidLbp: 0, paidTotal: 0, method: null };
  }

  const invalid = validatePayments(payments);
  if (invalid) throw new Error(invalid);
  if (!PAYMENT_METHODS.includes(method)) {
    throw new Error(`Payment method must be one of: ${PAYMENT_METHODS.join(', ')}`);
  }

  const totals = tenderTotals(payments, rate);
  if (totals.totalUsdEquivalent <= 0) throw new Error('A payment must be greater than zero');
  if (totals.totalUsdEquivalent > round2(total) + 0.01) {
    throw new Error(
      `Paying ${totals.totalUsdEquivalent.toFixed(2)} USD is more than the ${round2(total).toFixed(2)} USD total`,
    );
  }

  return {
    paidUsd: totals.paidUsd,
    paidLbp: totals.paidLbp,
    paidTotal: totals.totalUsdEquivalent,
    method,
  };
}

/* ------------------------------------------------------------------ effects */

/*
 * Confirming a document moves stock and posts to the ledger; cancelling undoes
 * exactly that. Editing or deleting a confirmed document is the same pair run
 * back to back, so both live here rather than inline in the route — a fix
 * applied in one place would otherwise drift from the other.
 *
 * Every caller must already be inside a transaction: a half-applied document
 * would leave stock and the ledger disagreeing.
 */

export function itemsOf(documentId) {
  return db.prepare('SELECT * FROM document_items WHERE document_id = ? ORDER BY id').all(documentId);
}

/**
 * Move stock for a document's lines. `direction` is +1 to apply the document's
 * own effect and -1 to undo it.
 */
function applyDocumentStock(doc, items, userId, direction, note, { keepUnits = null, editing = false } = {}) {
  const type = DOC_TYPES[doc.doc_type];
  if (type.stock === 0) return;

  /*
   * Goods land at, or leave, the branch the document belongs to — the shop that
   * took the delivery, not the company in the abstract.
   */
  const branchId = doc.branch_id ?? null;
  const logMovement = db.prepare(
    `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const item of items) {
    if (!item.product_id) continue; // free-text line, nothing to move

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
    if (!product) {
      // A product deleted since can still be undone — there is just no stock to
      // put back. Applying against a missing product is a real error.
      if (direction < 0) continue;
      throw new Error(`Product for line "${item.name}" no longer exists`);
    }

    /*
     * A service is something the shop does, not something it has. It belongs on
     * the invoice and in the books and nowhere near a shelf — so no movement,
     * and no stock adjustment logged either: a count that never happened would
     * turn up in the product's history as though it had.
     */
    if (product.is_service) continue;

    /*
     * A serialised product does not move as a quantity. On a delivery the line
     * carries the IMEIs off the boxes and they become the stock; stock is then
     * recounted from the units rather than added to, so the two cannot drift.
     */
    if (product.tracks_units) {
      /*
       * A handset has an identity, and a return document has no way to name
       * which one. One coming back from a customer is taken back off the sale
       * it went out on, which puts that very unit back; one going back to a
       * supplier is a unit to scrap or move by its IMEI. Refused by name
       * rather than booked in as a new phone that never existed.
       */
      if (type.returns && type.party === 'customer') {
        takeUnitsBack({ doc, item, product, direction, userId, note, branchId });
        continue;
      }
      if (type.returns) {
        sendUnitsBack({ doc, item, product, direction, userId, note, branchId });
        continue;
      }
      if (type.stock < 0) {
        sellUnitsOut({ doc, item, product, direction, userId, note, branchId });
        continue;
      }
      moveUnits({ doc, item, product, direction, userId, note, branchId, keepUnits });
      continue;
    }

    /*
     * A card has no stock to move — buying more of it means buying credit. So a
     * delivery tops the wallet up by what was paid and a sale spends it, which
     * is the same thing the register does, just arriving on an invoice.
     */
    /*
     * A validity card has no shelf either — see the register, which has always
     * known this. Invoicing one was refused with "not enough stock (have 0)",
     * the nought being the shelf it does not have. On an invoice it does what
     * it does at the till: scratches the cards that deliver it and puts the
     * recovered credit on the carrier's line.
     *
     * Before the wallet check, as at the register: the starter catalogue gives
     * a validity card the recharge wallet too, and read as a card it would be
     * charged its own price off that wallet instead of scratching anything.
     */
    if (product.validity_days) {
      moveValidityCredit({ doc, item, product, direction, userId, note, sign: type.stock });
      continue;
    }

    if (product.wallet_id) {
      moveWalletCredit({ doc, item, product, direction, userId, note, sign: type.stock });
      continue;
    }

    /*
     * A pack is not stock — its parts are.
     *
     * Nothing sits on a shelf called "starter pack": selling one has to take a
     * phone, a case and a protector off the shelves they really are on. The
     * register has always known that; this did not, so an invoice for a pack
     * checked the pack's own stock row, found the nought that is *supposed* to
     * be there, and refused a sale the shop could perfectly well make — "not
     * enough stock for fuse box (have 0, need 2)" with the fuse boxes on the
     * shelf. And on the occasions it did go through, it moved that same
     * meaningless row and left the parts uncounted.
     *
     * Symmetric with a delivery: receiving a pack from a supplier puts its
     * parts on the shelf, because that is what arrived in the box.
     */
    const parts = componentsOf(product.id);
    if (parts.length) {
      movePackStock({ doc, item, product, parts, type, direction, userId, note, branchId, logMovement, editing });
      continue;
    }

    const delta = Math.round(item.quantity) * type.stock * direction;
    const here = stockAt(branchId, product.id);
    const resulting = here + delta;
    /*
     * Undoing a delivery whose goods have sold on is refused — except in the
     * middle of an edit, where the edited version is applied straight after
     * and the shelf only dips below zero for the length of the transaction.
     * Correcting the price on a delivery of ten was refused for a week
     * after the tenth sold, which is the moment the price usually turns out
     * to be wrong. The route checks the shelf once the edit has landed —
     * see productsBelowZero — so a delivery cannot be edited down to fewer
     * than were sold.
     */
    if (delta < 0 && resulting < 0 && !editing) {
      throw new Error(
        direction > 0
          ? `Not enough stock for ${product.name} (have ${here}, need ${Math.round(item.quantity)})`
          : `${product.name} would go below zero (have ${here}) — it has been sold on already`,
      );
    }

    /*
     * A delivery is where a supplier's price change actually arrives. Update
     * the product's cost to what was just paid, and keep the old figure on the
     * record so the margin's movement can be explained later.
     */
    if (direction > 0 && type.stock > 0 && !type.returns && item.cost !== null && item.cost !== undefined) {
      db.prepare('UPDATE products SET cost = ? WHERE id = ?').run(item.cost, product.id);
      recordCostChange({
        productId: product.id,
        cost: item.cost,
        previousCost: product.cost,
        source: 'purchase',
        note: `Received on ${note}`,
        documentId: doc.id,
        userId,
      });
    }

    moveStock({ branchId, productId: product.id, delta, allowNegative: editing });
    logMovement.run(
      product.id,
      userId,
      delta,
      resulting,
      type.returns ? 'return' : direction > 0 && type.stock > 0 ? 'received' : 'count_correction',
      note,
      branchId,
    );
  }
}


/**
 * A pack's parts, on or off the shelves they actually sit on.
 *
 * `type.stock` is the document's own direction — +1 for a delivery, −1 for a
 * sale — and `direction` flips it when the document is undone. Multiplied
 * rather than branched on, so applying and cancelling cannot drift into two
 * rules that disagree about what came off.
 *
 * The shortfall is named per part. "Not enough stock for fuse box" is unhelpful
 * when the fuse boxes are on the shelf and it is the terminal blocks that ran
 * out — the person reading it has to go and count three shelves to find out
 * which one the message meant.
 *
 * What a pack is made of is read from the catalogue in both directions, so a
 * definition changed between confirming an invoice and cancelling it would put
 * back something other than what came off. The register avoids that by freezing
 * each line's parts as it sells them; documents have no such table yet, and
 * giving them one is its own change.
 */
function movePackStock({ item, product, parts, type, direction, userId, note, branchId, logMovement, editing = false }) {
  const packs = Math.round(item.quantity);
  const sign = type.stock * direction;

  /* Same allowance as a plain line: an edit may dip below zero on the way
     through, and is checked once it has landed. */
  if (sign < 0 && !editing) {
    for (const c of parts) {
      const need = (Number(c.quantity) || 0) * packs;
      const here = stockAt(branchId, c.productId);
      if (here < need) {
        throw new Error(
          direction > 0
            ? `Not enough ${c.name} for ${packs} × ${product.name} (have ${here}, need ${need})`
            : `${c.name} would go below zero (have ${here}) — it has been sold on already`,
        );
      }
    }
  }

  movePartsStock({ branchId, parts, quantity: packs, sign, allowNegative: editing });

  for (const c of parts) {
    const delta = sign * (Number(c.quantity) || 0) * packs;
    if (!delta) continue;
    logMovement.run(
      c.productId,
      userId,
      delta,
      stockAt(branchId, c.productId),
      sign > 0 ? 'received' : 'count_correction',
      /* Named after the pack it moved for, or the history reads as somebody
         adjusting three unrelated shelves at the same second. */
      `${note} · in ${product.name}`,
      branchId,
    );
  }
}

/**
 * Move a card line's credit instead of its stock.
 *
 * `sign` is the document type's stock direction: +1 for a delivery, −1 for a
 * sale. A delivery of cards is a top-up — the shop paid the dealer and its
 * balance with them went up — and a sale spends what the card cost. `direction`
 * flips both when the document is undone.
 *
 * A reversal is recorded as an adjustment rather than as a negative top-up, so
 * the statement reads as what happened rather than as money that arrived owing.
 */
function moveWalletCredit({ doc, item, product, direction, userId, note, sign }) {
  const wallet = db.prepare('SELECT * FROM wallets WHERE id = ?').get(product.wallet_id);
  if (!wallet) throw new Error(`${product.name} is funded by a wallet that no longer exists`);

  // On a delivery the price on the line is what was actually paid for the
  // credit; on a sale the cost is the product's own.
  const each = sign > 0 ? (item.cost ?? item.price ?? product.cost) : product.cost;
  const { usd, amount } = costOfLine(
    wallet,
    each,
    Math.round(item.quantity),
    doc.exchange_rate ?? null,
    // What was paid on a delivery is the line's own figure; a sale is charged
    // what the card costs, in pounds where that is how it was set.
    sign > 0 ? null : product.cost_lbp,
  );
  if (amount === 0) return;

  const movement = sign * direction;
  const kind = direction < 0 ? 'adjustment' : sign > 0 ? 'top_up' : 'sale';

  db.prepare(
    `INSERT INTO wallet_movements
       (wallet_id, kind, amount, amount_usd, exchange_rate, document_id, product_id, note, user_id, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    wallet.id,
    kind,
    movement * amount,
    round2(movement * usd),
    doc.exchange_rate || null,
    doc.id,
    product.id,
    note,
    userId,
    // The branch the invoice belongs to is whose line the credit moved on.
    doc.branch_id ?? mainBranchId(),
  );
}

/**
 * A validity card on an invoice: the same three things as at the register.
 *
 * The customer pays for days; whole cards are scratched to deliver them, so
 * their credit leaves the wallet behind each; and what the shop takes back
 * lands on the carrier balance named on the card. Undoing the invoice puts
 * all of it back. A *delivery* of a validity card is nothing at all — there is
 * no shelf to receive onto — so it neither moves nor refuses.
 *
 * Every movement carries the document's id, so the wallet statement can say
 * which invoice did it, and cancelling can find exactly what it did.
 */
function moveValidityCredit({ doc, item, product, direction, userId, note, sign }) {
  if (sign > 0) return;
  const packs = Math.round(item.quantity);
  const movement = sign * direction; // −1 on a sale, +1 undoing one
  const at = doc.branch_id ?? mainBranchId();
  const stamp = db.prepare(
    `INSERT INTO wallet_movements
       (wallet_id, kind, amount, amount_usd, cost_usd, exchange_rate, document_id, product_id, note, user_id, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const card of scratchPlan(product)) {
    const linked = db.prepare('SELECT * FROM products WHERE id = ?').get(card.cardId);
    const each = packs * card.quantity;
    if (linked.wallet_id) {
      const wallet = db.prepare('SELECT * FROM wallets WHERE id = ?').get(linked.wallet_id);
      if (!wallet) throw new Error(`${linked.name} is funded by a wallet that no longer exists`);
      const { usd, amount } = costOfLine(wallet, linked.cost, each, doc.exchange_rate ?? null, linked.cost_lbp);
      if (amount !== 0) {
        stamp.run(
          wallet.id,
          direction < 0 ? 'adjustment' : 'sale',
          movement * amount,
          round2(movement * usd),
          null,
          doc.exchange_rate || null,
          doc.id,
          linked.id,
          `${each} × ${linked.name} · ${note}`,
          userId,
          at,
        );
      }
    } else {
      moveStock({ branchId: doc.branch_id ?? null, productId: linked.id, delta: movement * each });
    }
  }

  if (product.credit_recovered > 0 && product.credit_wallet_id) {
    const back = round2(product.credit_recovered * packs);
    stamp.run(
      product.credit_wallet_id,
      direction > 0 ? 'top_up' : 'adjustment',
      -movement * back,
      -movement * back,
      /* It cost nothing: the card it came off was already bought and sold at
         a margin. See the register's own note on this. */
      0,
      doc.exchange_rate || null,
      doc.id,
      product.id,
      `Back off ${packs} × ${product.name} · ${note}`,
      userId,
      at,
    );
  }
}

/**
 * Book a delivery's handsets in, or take them back out again.
 *
 * Undoing only works while every unit is still on the shelf. Once one has been
 * sold, deleting the invoice that brought it in would leave a sale pointing at
 * a handset the shop has no record of receiving — better to refuse and make
 * someone decide what actually happened.
 */
/*
 * Why a handset that came in on this document cannot simply be deleted.
 *
 * A row in `product_units` is an identity, and the rest of the app points at
 * it: the sale it went out on, the sale it came back from, the transfer that
 * moved it, the repair it was booked in for, the instalment plan it is being
 * paid off on. Deleting it under any of those is what the database refused
 * with "FOREIGN KEY constraint failed" — true, and useless to somebody who
 * only changed a price. Asked first, so the refusal can name the handset and
 * say what still holds it.
 */
function whatHolds(unitId) {
  const checks = [
    ['SELECT 1 FROM order_items WHERE unit_id = ? LIMIT 1', 'a sale (it has been sold, or sold and returned)'],
    ['SELECT 1 FROM stock_transfer_items WHERE unit_id = ? LIMIT 1', 'a stock transfer'],
    ['SELECT 1 FROM repair_tickets WHERE unit_id = ? LIMIT 1', 'a repair'],
    ['SELECT 1 FROM trade_ins WHERE unit_id = ? LIMIT 1', 'a trade-in'],
    ['SELECT 1 FROM order_accounts WHERE unit_id = ? LIMIT 1', 'an instalment plan'],
  ];
  for (const [sql, what] of checks) {
    try {
      if (db.prepare(sql).get(unitId)) return what;
    } catch {
      /* A table this shop's schema does not have yet holds nothing. */
    }
  }
  return null;
}

/**
 * Handsets going back to the supplier on a purchase return.
 *
 * A return document could not name which phone it meant, so a line for a
 * serialised product was refused and the shop was sent to scrap them one at a
 * time — which is not what happened: the phones went back in their boxes and
 * the supplier owes for them. So the line carries the IMEIs, exactly as the
 * delivery's did, and each named unit leaves the shelf as `sent_back`, pointed
 * at this document. Cancelling the return puts those same units back.
 *
 * Only a handset the shop still holds can go back. One already sold is on a
 * sale's history; one on a plan or in transit is spoken for.
 */
function sendUnitsBack({ doc, item, product, direction, userId, note, branchId = null }) {
  if (direction < 0) {
    const gone = db
      .prepare("SELECT * FROM product_units WHERE sold_document_id = ? AND product_id = ? AND status = 'sent_back'")
      .all(doc.id, product.id);
    for (const u of gone) {
      db.prepare(
        `UPDATE product_units SET status = 'in_stock', sold_document_id = NULL, sold_at = NULL WHERE id = ?`,
      ).run(u.id);
    }
    if (gone.length) {
      const left = syncStockFromUnits(product.id);
      db.prepare(
        `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(product.id, userId, gone.length, left, 'count_correction', note, branchId);
    }
    return;
  }

  const wanted = Math.round(item.quantity);
  const handsets = parseImeiList(item.imeis);
  if (handsets.length !== wanted) {
    throw new Error(
      `${product.name}: ${wanted} on the line but ${handsets.length} ${numberWord(product, handsets.length)} given — say which ones are going back`,
    );
  }

  const units = [];
  for (const h of handsets) {
    const unit = currentUnit(h.imei);
    if (!unit) throw new Error(`${h.imei} is not in the shop's records`);
    if (unit.product_id !== product.id) throw new Error(`${h.imei} is not a ${product.name}`);
    if (!isAvailable(unit.status)) {
      throw new Error(`${unit.imei} is already ${unit.status.replace('_', ' ')} — it cannot go back`);
    }
    /*
     * Only a transfer still on the road holds it. One received months ago is
     * history — the phone is on this shelf, which is the whole point — and a
     * blanket "ever on a transfer" refused every handset that had moved
     * between the shops.
     */
    const inTransit = db
      .prepare(
        `SELECT t.reference FROM stock_transfer_items i
           JOIN stock_transfers t ON t.id = i.transfer_id
          WHERE i.unit_id = ? AND t.status IN ('draft', 'sent') LIMIT 1`,
      )
      .get(unit.id);
    if (inTransit) {
      throw new Error(`${unit.imei} is on ${inTransit.reference}, still on its way — receive or cancel that first`);
    }
    units.push(unit);
  }

  for (const u of units) {
    db.prepare(
      `UPDATE product_units SET status = 'sent_back', sold_document_id = ?, sold_at = datetime('now') WHERE id = ?`,
    ).run(doc.id, u.id);
  }
  const left = syncStockFromUnits(product.id);
  db.prepare(
    `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(product.id, userId, -units.length, left, 'count_correction', note, branchId);
}

/** How the shop calls the number on a product's units, for a message. */
function numberWord(product, n = 1) {
  const word = product.unit_kind === 'serial' ? 'serial number' : 'IMEI';
  return n === 1 ? word : `${word}s`;
}

/**
 * The units a line names, looked up and checked against the line.
 *
 * Every number on the line must be a unit the shop knows, of this product,
 * and the count must match the quantity — a line that says two and names
 * one is refused by count rather than guessed at. The caller decides what
 * state the unit has to be in.
 */
function unitsNamedOn(item, product, why) {
  const wanted = Math.round(item.quantity);
  const handsets = parseImeiList(item.imeis);
  if (handsets.length !== wanted) {
    throw new Error(
      `${product.name}: ${wanted} on the line but ${handsets.length} ${numberWord(product, handsets.length)} given — ${why}`,
    );
  }
  const units = [];
  for (const h of handsets) {
    const unit = currentUnit(h.imei);
    if (!unit) throw new Error(`${h.imei} is not in the shop's records`);
    if (unit.product_id !== product.id) throw new Error(`${h.imei} is not a ${product.name}`);
    if (units.some((u) => u.id === unit.id)) throw new Error(`${unit.imei} is on this line twice`);
    units.push(unit);
  }
  return units;
}

/**
 * Units leaving on a sales invoice.
 *
 * A serialised product used to be refused on an invoice and sent to the
 * register, which is the right place when the customer is standing there and
 * the wrong one for the trade sale written up at the desk. So the line names
 * which units are going, the way a return to the supplier names which are
 * going back, and each one leaves the shelf as sold on this document. The
 * line's cost becomes what those very units cost, which is the whole reason
 * they are counted one at a time.
 *
 * Cancelling the invoice puts the same units back on the shelf — only the
 * ones still marked sold on it: one that has since come back on a return is
 * already on the shelf and is left where it is.
 */
function sellUnitsOut({ doc, item, product, direction, userId, note, branchId = null }) {
  if (direction < 0) {
    const gone = db
      .prepare("SELECT * FROM product_units WHERE sold_document_id = ? AND product_id = ? AND status = 'sold'")
      .all(doc.id, product.id);
    for (const u of gone) {
      db.prepare(
        `UPDATE product_units
            SET status = 'in_stock', sold_document_id = NULL, sold_at = NULL,
                warranty_months = NULL, warranty_starts = NULL
          WHERE id = ?`,
      ).run(u.id);
    }
    if (gone.length) {
      const left = syncStockFromUnits(product.id);
      db.prepare(
        `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(product.id, userId, gone.length, left, 'count_correction', note, branchId);
    }
    return;
  }

  const units = unitsNamedOn(item, product, 'say which ones are being sold');
  /* Goods leave the branch the invoice belongs to — see applyDocumentStock. */
  const invoicedAt = branchId ?? mainBranchId();
  for (const unit of units) {
    if (!isAvailable(unit.status)) {
      throw new Error(`${unit.imei} is already ${unit.status.replace('_', ' ')}`);
    }
    /*
     * And it has to be standing there. Invoicing a handset from the other
     * branch took it off that shelf while the paper said it left this one,
     * and the two counts drifted apart by the phones sold across town. The
     * register refuses the same sale the same way.
     */
    const standsAt = unit.branch_id ?? mainBranchId();
    if (standsAt !== invoicedAt) {
      const there = db.prepare('SELECT name FROM branches WHERE id = ?').get(standsAt);
      throw new Error(
        `${unit.imei} is at ${there?.name ?? 'another branch'} — transfer it to this branch before invoicing it`,
      );
    }
    const inTransit = db
      .prepare(
        `SELECT t.reference FROM stock_transfer_items i
           JOIN stock_transfers t ON t.id = i.transfer_id
          WHERE i.unit_id = ? AND t.status IN ('draft', 'sent') LIMIT 1`,
      )
      .get(unit.id);
    if (inTransit) {
      throw new Error(`${unit.imei} is on ${inTransit.reference}, still on its way — receive or cancel that first`);
    }
  }

  /* The shop's promise starts the day the unit leaves, as at the register. */
  const sell = db.prepare(
    `UPDATE product_units
        SET status = 'sold', sold_document_id = ?, sold_order_id = NULL, sold_at = datetime('now'),
            warranty_months = ?, warranty_starts = date('now')
      WHERE id = ?`,
  );
  for (const u of units) sell.run(doc.id, product.warranty_months ?? 0, u.id);

  /*
   * What this line cost is what these units cost, not the catalogue's
   * average — a handset bought dear and sold at the list price made less
   * than its shelf-mates, and the profit report should say so.
   */
  if (item.id && units.length) {
    const each = units.reduce((sum, u) => sum + (Number(u.cost) || 0), 0) / units.length;
    db.prepare('UPDATE document_items SET cost = ? WHERE id = ?').run(round2(each), item.id);
  }

  const left = syncStockFromUnits(product.id);
  db.prepare(
    `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(product.id, userId, -units.length, left, 'count_correction', note, branchId);
}

/**
 * Units coming back from a customer on a sales return.
 *
 * Named, like everything else that moves a serialised product: the line says
 * which units came through the door, each has to be one that is out with a
 * customer, and a return raised against an invoice can only take back what
 * went out on it. They come back as `returned` rather than `in_stock` — the
 * same standing as a handset refunded at the register — pointed at this
 * document so that cancelling the return sends the same units out again.
 * One sold on since cannot be sent out twice, so that cancel is refused by
 * name.
 */
function takeUnitsBack({ doc, item, product, direction, userId, note, branchId = null }) {
  if (direction < 0) {
    const back = db
      .prepare('SELECT * FROM product_units WHERE returned_document_id = ? AND product_id = ?')
      .all(doc.id, product.id);
    for (const u of back) {
      if (u.status !== 'returned') {
        throw new Error(`${u.imei} has been ${u.status.replace('_', ' ')} since it came back — the return cannot be undone`);
      }
    }
    for (const u of back) {
      db.prepare(`UPDATE product_units SET status = 'sold', returned_document_id = NULL WHERE id = ?`).run(u.id);
    }
    if (back.length) {
      const left = syncStockFromUnits(product.id);
      db.prepare(
        `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(product.id, userId, -back.length, left, 'count_correction', note, branchId);
    }
    return;
  }

  const units = unitsNamedOn(item, product, 'say which ones came back');
  const source = doc.converted_from_id
    ? db.prepare('SELECT id, doc_number FROM documents WHERE id = ?').get(doc.converted_from_id)
    : null;
  for (const unit of units) {
    if (unit.status !== 'sold') {
      throw new Error(`${unit.imei} is not out with a customer — it is ${unit.status.replace('_', ' ')}`);
    }
    if (source && unit.sold_document_id !== source.id) {
      throw new Error(`${unit.imei} did not go out on ${source.doc_number}`);
    }
  }

  const back = db.prepare(
    `UPDATE product_units SET status = 'returned', returned_document_id = ? WHERE id = ?`,
  );
  for (const u of units) back.run(doc.id, u.id);

  const left = syncStockFromUnits(product.id);
  db.prepare(
    `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(product.id, userId, units.length, left, 'return', note, branchId);
}

function moveUnits({ doc, item, product, direction, userId, note, branchId = null, keepUnits = null }) {
  const wanted = Math.round(item.quantity);

  if (direction < 0) {
    const received = db
      .prepare('SELECT * FROM product_units WHERE received_document_id = ? AND product_id = ?')
      .all(doc.id, product.id);

    /*
     * On an edit, the handsets still on the line stay exactly as they are.
     *
     * Undoing a delivery used to delete every handset it brought in and
     * confirming the edit booked them in again — new rows, new ids — so
     * correcting the *price* of ten phones recreated ten phones. Any of them
     * that had been sold and returned, moved between branches, or put on a
     * plan was pointed at by something else, and the delete failed with a
     * database error that named nothing.
     *
     * So the edit says which IMEIs it keeps, and those are left alone: same
     * row, same history, cost updated on the way back in. Only what the edit
     * actually took off the line is removed — and refused, by name, if it is
     * held.
     */
    const leaving = keepUnits
      ? received.filter((u) => !keepUnits.has(u.imei) && !(u.imei2 && keepUnits.has(u.imei2)))
      : received;

    for (const u of leaving) {
      if (!isAvailable(u.status)) {
        throw new Error(
          `${u.imei} came in on this document and has already been ${u.status.replace('_', ' ')}`,
        );
      }
      const held = whatHolds(u.id);
      if (held) {
        throw new Error(
          `${u.imei} came in on this document and is still on ${held} — it cannot be taken off the delivery`,
        );
      }
    }
    for (const u of leaving) {
      db.prepare('DELETE FROM product_units WHERE id = ?').run(u.id);
    }
    if (leaving.length) {
      const left = syncStockFromUnits(product.id);
      db.prepare(
        `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(product.id, userId, -leaving.length, left, 'count_correction', note, branchId);
    }
    return;
  }

  /* Only a delivery reaches here: sales and returns name their units above. */
  if (DOC_TYPES[doc.doc_type].stock < 0) {
    throw new Error(`${product.name} is tracked by ${numberWord(product)} — the invoice has to name which ones`);
  }

  /*
   * One handset per whitespace-separated token, both numbers of a dual-SIM
   * joined by a comma. Splitting on newlines alone was the rule, and a barcode
   * reader whose key is a Tab puts two scans on one line — where `normaliseImei`
   * then glued them into one thirty-digit number and the shop was told it had
   * given one IMEI for two phones. See lib/units.js.
   */
  const handsets = parseImeiList(item.imeis);

  if (handsets.length !== wanted) {
    throw new Error(
      `${product.name}: ${wanted} on the line but ${handsets.length} ${numberWord(product, handsets.length)} given`,
    );
  }

  const cost = item.cost ?? product.cost;

  /*
   * The other half of the edit: handsets already here from this document are
   * not booked in twice. They get the line's new cost — that is usually the
   * whole reason the delivery was reopened — and only the IMEIs the edit
   * added are received.
   */
  const already = new Set(
    db
      .prepare('SELECT imei, imei2 FROM product_units WHERE received_document_id = ? AND product_id = ?')
      .all(doc.id, product.id)
      .flatMap((u) => [u.imei, u.imei2].filter(Boolean)),
  );
  const staying = handsets.filter((h) => already.has(h.imei));
  const arriving = handsets.filter((h) => !already.has(h.imei));

  if (staying.length && cost !== null && cost !== undefined) {
    const recost = db.prepare(
      'UPDATE product_units SET cost = ? WHERE received_document_id = ? AND product_id = ? AND imei = ?',
    );
    for (const h of staying) recost.run(cost, doc.id, product.id, h.imei);
  }

  if (arriving.length) {
    receiveUnits(product.id, arriving.map((h) => ({ ...h, cost })), {
      documentId: doc.id,
      // The handsets are on the counter of the branch that took the delivery.
      branchId: doc.branch_id ?? null,
    });
  }

  if (cost !== null && cost !== undefined) {
    db.prepare('UPDATE products SET cost = ? WHERE id = ?').run(cost, product.id);
    recordCostChange({
      productId: product.id,
      cost,
      previousCost: product.cost,
      source: 'purchase',
      note: `Received on ${note}`,
      documentId: doc.id,
      userId,
    });
  }

  const resulting = syncStockFromUnits(product.id);
  if (arriving.length) {
    db.prepare(
      `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(product.id, userId, arriving.length, resulting, 'received', note, branchId);
  }
}

/** Does this document belong on somebody's account at all? */
function postsToLedger(doc) {
  return DOC_TYPES[doc.doc_type].posts !== 0 && !!doc.party_id;
}

/**
 * Apply what confirming a document does: stock out or in, the party billed, and
 * whatever was paid at the counter taken off again. Throws — rolling the
 * caller's transaction back — if stock or credit will not allow it.
 *
 * The bill and the payment are posted as two entries even when they cancel out.
 * A cash purchase leaves no balance, but the shop still needs to see the money
 * that went out, and the supplier's statement should show the delivery.
 */
/**
 * Which till a document's cash went into, read off the movement it wrote.
 *
 * Reversing has to put the money back where it came from, and a shop that has
 * since changed its default till would otherwise take it out of the wrong one.
 */
function tillOf(documentId) {
  const row = db
    .prepare(
      `SELECT account_id FROM cash_movements
       WHERE document_id = ? AND kind = 'document' ORDER BY id LIMIT 1`,
    )
    .get(documentId);
  return row?.account_id ?? null;
}

/**
 * A return raised from an invoice cannot bring back more than went out on it.
 *
 * Counted per product across every other confirmed return against the same
 * invoice, so two part-returns of five cannot add up to eleven. A return
 * raised on its own, with no invoice behind it, is not capped: it is the
 * shop writing down what came through the door.
 */
function checkReturnAgainstSource(doc, items) {
  const type = DOC_TYPES[doc.doc_type];
  if (!type.returns || !doc.converted_from_id) return;
  const source = db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.converted_from_id);
  if (!source) return;

  const wentOut = db.prepare(
    'SELECT COALESCE(SUM(quantity), 0) AS n FROM document_items WHERE document_id = ? AND product_id = ?',
  );
  const cameBack = db.prepare(
    `SELECT COALESCE(SUM(di.quantity), 0) AS n
       FROM document_items di JOIN documents d ON d.id = di.document_id
      WHERE d.converted_from_id = ? AND d.status = 'confirmed' AND d.id != ? AND di.product_id = ?`,
  );
  const perProduct = new Map();
  for (const item of items) {
    if (!item.product_id) continue;
    perProduct.set(item.product_id, (perProduct.get(item.product_id) || 0) + Number(item.quantity));
  }
  for (const [productId, quantity] of perProduct) {
    const out = wentOut.get(source.id, productId).n;
    const back = cameBack.get(source.id, doc.id, productId).n;
    if (quantity + back > out + 1e-9) {
      const name = items.find((i) => i.product_id === productId)?.name || 'that product';
      throw new Error(
        out === 0
          ? `${name} was not on ${source.doc_number}`
          : `${source.doc_number} only had ${out} × ${name}${
              back ? `, and ${back} already came back` : ''
            } — ${quantity} cannot be returned against it`,
      );
    }
  }
}

/**
 * Spread a delivery's extra costs into the unit cost of what it brought.
 *
 * Freight, customs and the agent's cut are part of what the goods cost to
 * put on the shelf, whoever was paid for them. Shared out by value across the
 * product lines — a $100 freight bill on $900 of phones and $100 of cases is
 * $90 on the phones — so each line's `cost`, which is what every margin and
 * every handset's own cost is read from, is the landed figure.
 *
 * Written onto the rows and onto the objects in hand, because the stock move
 * that follows reads `item.cost` from the objects.
 */
function landCharges(doc, items) {
  if (doc.doc_type !== 'purchase_invoice') return;
  const charges = chargesOf(doc.id);
  const extra = round2(charges.reduce((sum, c) => sum + Number(c.amount_usd), 0));
  const goods = items.filter((i) => i.product_id && Number(i.quantity) > 0);
  const value = goods.reduce((sum, i) => sum + Number(i.line_total), 0);
  const units = goods.reduce((sum, i) => sum + Number(i.quantity), 0);
  const update = db.prepare('UPDATE document_items SET cost = ? WHERE id = ?');

  for (const item of goods) {
    /* By value; by count when the goods were free — samples, a warranty
       replacement — because a freight bill on them is still a cost of theirs. */
    const share =
      extra <= 0 || !goods.length
        ? 0
        : value > 0
          ? (extra * Number(item.line_total)) / value
          : (extra * Number(item.quantity)) / units;
    const cost = round2(Number(item.price) + share / Number(item.quantity));
    item.cost = cost;
    update.run(cost, item.id);
  }
}

/**
 * Pay for what the shop paid somebody else for, and take it back again.
 *
 * A charge the shop settled itself — the courier, the broker — is an expense
 * of the shop's, dated and categorised like any other, written the moment
 * the document becomes real and removed if it stops being. Linked by id so a
 * document edited three times does not leave three couriers on the books.
 */
function payCharges(doc, userId) {
  const link = db.prepare('UPDATE document_charges SET expense_id = ? WHERE id = ?');
  for (const c of chargesOf(doc.id)) {
    if (c.billed || c.expense_id) continue;
    const kind = CHARGE_KINDS[c.kind] || CHARGE_KINDS.other;
    const expense = addExpense({
      category: kind.category,
      amountUsd: c.amount_usd,
      paidWith: c.paid_with || 'cash',
      note: `${c.label} on ${doc.doc_number}${c.payee ? ` — ${c.payee}` : ''}`,
      userId,
      branchId: doc.branch_id ?? null,
      /* A supplier's document names the supplier the charge belongs with. */
      supplierId: doc.party_type === 'supplier' ? doc.party_id : null,
    });
    link.run(expense.id, c.id);
  }
}

function unpayCharges(doc, userId) {
  const unlink = db.prepare('UPDATE document_charges SET expense_id = NULL WHERE id = ?');
  for (const c of chargesOf(doc.id)) {
    if (!c.expense_id) continue;
    /* Unlinked first: the expense row cannot go while this one points at it. */
    unlink.run(c.id);
    deleteExpense(c.expense_id, userId);
  }
}

export function applyEffects(doc, items, userId, note = doc.doc_number, accountId = null, options = {}) {
  if (items.length === 0) throw new Error('A document needs at least one line');

  checkReturnAgainstSource(doc, items);
  landCharges(doc, items);
  applyDocumentStock(doc, items, userId, 1, note, options);
  payCharges(doc, userId);
  if (!postsToLedger(doc)) return;

  const type = DOC_TYPES[doc.doc_type];
  /* +1 bills the party, −1 credits them: the whole difference between an
     invoice and a return, on the account. */
  const posts = type.posts;
  /* And on this party's account in particular — see ledgerSign. */
  const signed = ledgerSign(doc);

  // Only the unpaid remainder is credit, so that is what the limit applies to.
  // A return owes the customer, so there is no credit to check.
  if (doc.party_type === 'customer' && signed > 0) {
    const check = creditCheck(doc.party_id, outstandingOf(doc));
    if (!check.ok) throw new Error(check.error);
  }

  addEntry({
    partyType: doc.party_type,
    partyId: doc.party_id,
    kind: posts < 0 ? 'refund' : type.party === 'supplier' ? 'bill' : 'sale',
    amountUsd: signed * doc.total,
    exchangeRate: doc.exchange_rate,
    note,
    userId,
    // The branch that raised the paperwork, not whoever opened it later.
    branchId: doc.branch_id ?? null,
    at: postedAt(doc),
  });

  const paid = paidUsdEquivalent(doc);
  if (paid > 0) {
    const entryId = addEntry({
      partyType: doc.party_type,
      partyId: doc.party_id,
      kind: 'payment',
      amountUsd: -signed * paid,
      paidUsd: doc.paid_usd,
      paidLbp: doc.paid_lbp,
      exchangeRate: doc.exchange_rate,
      note: `${note} — ${posts < 0 ? 'refunded' : 'paid'} ${doc.payment_method}`,
      userId,
      // The branch that raised the paperwork, not whoever opened it later.
      branchId: doc.branch_id ?? null,
      at: postedAt(doc),
    });

    /*
     * Paid from the till, so the till has to know. A purchase settled in cash
     * empties the drawer; an invoice a customer pays on the spot fills it; a
     * return refunded in cash is the same money going back the other way.
     * Card and transfer never reach the drawer.
     */
    if (doc.payment_method === 'cash') {
      const sign = cashDirection(doc.doc_type);
      const movementId = recordMovement({
        /*
         * Into the till it was actually taken at.
         *
         * Told nothing, this fell to the shop's default till — which is the
         * counter — so an invoice settled in the back office turned up in the
         * cashier's drawer and made the figure on the register wrong by
         * whatever the office had taken. With one till that is still the right
         * answer and nothing changes; with a safe or an office float, the shop
         * can now say which.
         */
        accountId,
        kind: 'document',
        amountUsd: sign * doc.paid_usd,
        amountLbp: sign * doc.paid_lbp,
        reason:
          type.party === 'supplier' ? 'supplier' : posts < 0 ? 'refund' : 'customer_payment',
        documentId: doc.id,
        note,
        userId,
      });

      /*
       * And so does the voucher book. The money has already moved — this only
       * writes the numbered slip for it, so that an owner reading down the
       * receipts sees the invoices among them instead of a day that appears to
       * be missing its largest takings.
       */
      recordDocumentVoucher({ doc, movementId, entryId, userId });
    }
  }

  /*
   * And the books, in this same transaction — see lib/postings.js. A confirmed
   * invoice that moved stock and a balance but posted nothing would leave the
   * ledger wrong by that invoice for ever.
   */
  postDocument({ doc, tillAccountId: accountId, userId });
}

/**
 * Undo what confirming a document did. The ledger is corrected with offsetting
 * entries rather than by deleting the originals, so the party's statement still
 * shows what happened and when.
 */
export function reverseEffects(doc, items, userId, note = `Cancelled ${doc.doc_number}`, accountId = null, options = {}) {
  applyDocumentStock(doc, items, userId, -1, note, options);
  unpayCharges(doc, userId);
  if (!postsToLedger(doc)) return;

  const posts = DOC_TYPES[doc.doc_type].posts;
  const signed = ledgerSign(doc);

  addEntry({
    partyType: doc.party_type,
    partyId: doc.party_id,
    /* Undoing an invoice is a refund; undoing a return is the charge put back. */
    kind: posts < 0 ? 'adjustment' : 'refund',
    amountUsd: -signed * doc.total,
    exchangeRate: doc.exchange_rate,
    note,
    userId,
  
    // The branch that raised the paperwork, not whoever opened it later.
    branchId: doc.branch_id ?? null,});

  // Money paid at the counter comes back with it.
  const paid = paidUsdEquivalent(doc);
  if (paid > 0) {
    addEntry({
      partyType: doc.party_type,
      partyId: doc.party_id,
      kind: 'adjustment',
      amountUsd: signed * paid,
      exchangeRate: doc.exchange_rate,
      note: `${note} — ${doc.payment_method} ${posts < 0 ? 'refund' : 'payment'} returned`,
      userId,
    
      // The branch that raised the paperwork, not whoever opened it later.
      branchId: doc.branch_id ?? null,});

    if (doc.payment_method === 'cash') {
      const sign = -cashDirection(doc.doc_type);
      recordMovement({
        // Back out of the same drawer it went into.
        accountId: accountId ?? tillOf(doc.id),
        kind: 'document',
        amountUsd: sign * doc.paid_usd,
        amountLbp: sign * doc.paid_lbp,
        reason: 'correction',
        documentId: doc.id,
        note,
        userId,
      });

      // The slip is voided with it, and only voided: the money has just been
      // put back above, and cancelling it as a voucher would put it back twice.
      cancelDocumentVouchers(doc.id);
    }
  }
}

/**
 * The shelves an edit left below zero, by name.
 *
 * An edit undoes the old lines and applies the new, and is allowed to dip
 * below zero in between (see applyDocumentStock). This is the check at the
 * end: every product on either version, a pack's parts included, has to be
 * back at nought or more, or the delivery was edited down to fewer than the
 * shop has already sold.
 */
export function productsBelowZero(branchId, items) {
  const ids = new Set();
  for (const item of items) {
    if (!item.product_id) continue;
    ids.add(item.product_id);
    for (const c of componentsOf(item.product_id)) ids.add(c.productId);
  }
  const short = [];
  for (const id of ids) {
    const here = stockAt(branchId ?? null, id);
    if (here < 0) {
      const product = db.prepare('SELECT name FROM products WHERE id = ?').get(id);
      short.push({ id, name: product?.name || `product ${id}`, stock: here });
    }
  }
  return short;
}

/**
 * A document another one was created from cannot be deleted while that
 * successor is live, or the successor would point at nothing. Returns the
 * blocking document, or null.
 */
export function liveSuccessorOf(documentId) {
  return (
    db
      .prepare(
        "SELECT id, doc_number FROM documents WHERE converted_from_id = ? AND status != 'cancelled'",
      )
      .get(documentId) || null
  );
}

export function getDocument(id) {
  const doc = db
    .prepare(
      `SELECT d.*, u.name AS user_name,
              COALESCE(c.name, s.name) AS party_name,
              COALESCE(c.phone, s.phone) AS party_phone,
              COALESCE(c.address, s.address) AS party_address,
              src.doc_number AS converted_from_number
       FROM documents d
       LEFT JOIN users u ON u.id = d.user_id
       LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
       LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
       LEFT JOIN documents src ON src.id = d.converted_from_id
       WHERE d.id = ?`,
    )
    .get(id);
  if (!doc) return null;

  /* With the kind of number the line's product carries, so the printed
     invoice can head the numbers on a line "IMEI" or "Serial number". */
  const items = db
    .prepare(
      `SELECT di.*, p.unit_kind
         FROM document_items di
         LEFT JOIN products p ON p.id = di.product_id
        WHERE di.document_id = ?
        ORDER BY di.id`,
    )
    .all(id);
  const convertedTo = db
    .prepare('SELECT id, doc_type, doc_number, status FROM documents WHERE converted_from_id = ?')
    .all(id);

  return {
    document: {
      ...doc,
      on_account: !!doc.on_account,
      // Derived so the client never has to redo the conversion itself.
      paid_total: paidUsdEquivalent(doc),
      outstanding: outstandingOf(doc),
    },
    items,
    charges: chargesOf(id),
    convertedTo,
  };
}

export { taxRate };
