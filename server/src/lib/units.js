/**
 * Individually identified stock — handsets, not quantities.
 *
 * The one rule everything here exists to keep: for a product with
 * `tracks_units`, `products.stock` is the number of its units the shop can
 * still sell. Nothing may change one without the other, or the register will
 * offer a phone that is already in somebody's pocket.
 *
 * Every caller runs inside `transaction()` from the route, so these functions
 * write freely and let the caller roll back.
 */

import { db } from '../db.js';
import { mainBranchId, setStock } from './stock.js';

export const UNIT_CONDITIONS = ['new', 'used', 'refurbished'];
export const UNIT_STATUSES = ['in_stock', 'sold', 'returned', 'scrapped', 'sent_back'];

/**
 * Digits only, uppercased.
 *
 * IMEIs get read off a box by eye and typed in a hurry, so spaces and dashes
 * arrive with them. Serials for other kit can carry letters, so this only
 * strips separators rather than insisting on 15 digits — a shop selling
 * chargers alongside phones should not be told its serial is malformed.
 */
export function normaliseImei(value) {
  return String(value ?? '')
    .replace(/[\s-]/g, '')
    .toUpperCase();
}

/**
 * A unit is on the shelf if the shop can still sell it.
 *
 * `returned` counts: a handset that came back is sitting in the cabinet and can
 * go out again. Only `sold` and `scrapped` are gone. This has to agree with
 * `syncStockFromUnits` exactly — a status the count ignores but a sale allows
 * would let the register offer a phone it believes it does not have.
 */
export const AVAILABLE_STATUSES = ['in_stock', 'returned'];

export function isAvailable(status) {
  return AVAILABLE_STATUSES.includes(status);
}

/**
 * Recount the shelf from the handsets actually on it.
 *
 * Counted per branch, because a phone is a physical object in one shop: the
 * register at one counter must not offer a handset sitting in the other. Every
 * branch holding units of this product is recounted, so a unit that moved is
 * taken off one shelf and added to the other in the same pass.
 */
export function syncStockFromUnits(productId) {
  const placeholders = AVAILABLE_STATUSES.map(() => '?').join(', ');

  const counts = db
    .prepare(
      `SELECT branch_id, COUNT(*) AS n FROM product_units
       WHERE product_id = ? AND status IN (${placeholders})
       GROUP BY branch_id`,
    )
    .all(productId, ...AVAILABLE_STATUSES);

  /*
   * Added up, not overwritten. A handset booked in before branches existed
   * carries no branch and belongs to the main shop — and if the same product
   * also has handsets filed under the main branch by id, the two groups are
   * one shelf. Building the map with `new Map(pairs)` kept whichever group
   * came last and silently dropped the other, and the shelf read short by
   * exactly the phones that were sitting on it.
   */
  const byBranch = new Map();
  for (const c of counts) {
    const key = c.branch_id ?? mainBranchId();
    byBranch.set(key, (byBranch.get(key) ?? 0) + c.n);
  }

  // Every branch that has a row, so one falling to zero is written as zero
  // rather than being left at yesterday's figure.
  const touched = new Set([
    ...byBranch.keys(),
    ...db
      .prepare('SELECT branch_id FROM branch_stock WHERE product_id = ?')
      .all(productId)
      .map((r) => r.branch_id),
  ]);

  for (const branchId of touched) {
    setStock({ branchId, productId, stock: byBranch.get(branchId) ?? 0 });
  }

  return [...byBranch.values()].reduce((sum, n) => sum + n, 0);
}

/** The units of a product, newest first, optionally narrowed to one status. */
export function unitsFor(productId, status = null, branchId = null, onDocumentId = null) {
  /*
   * `branchId` narrows this to the handsets standing in one shop.
   *
   * Null is every one of them, which is what the stock list and the counter's
   * own lookup want — a customer walks in with a phone and "whose shelf is it
   * on" is not the question. What it is right for is anything that moves a
   * physical object: offering to send a handset that is in the other branch
   * produces a transfer the server then refuses, which reads as the app being
   * broken rather than as the phone being elsewhere.
   *
   * A handset booked in before branches existed carries none, and belongs to
   * the main shop — the same reading every other query takes.
   */
  const params = [productId];
  let where = 'u.product_id = ?';
  if (status) {
    where += ' AND u.status = ?';
    params.push(status);
  }
  if (branchId) {
    where += ' AND COALESCE(u.branch_id, ?) = ?';
    params.push(mainBranchId(), branchId);
  }

  /*
   * And the ones that went out on this very document, whatever shelf they
   * were on. An invoice being edited has to be able to keep the handset it
   * sold: offered only what is in stock, the line lost its unit the moment
   * the form opened, and a price correction turned into a sale that could
   * not be saved.
   */
  if (onDocumentId) {
    where = `(${where}) OR (u.product_id = ? AND u.sold_document_id = ?)`;
    params.push(productId, onDocumentId);
  }

  /*
   * Who took it: the account the sale went on, or the name typed in the
   * phone-sale dialog when nobody made an account. Most handset buyers are
   * the second kind, and "who bought this phone" was answered with nothing
   * for every one of them.
   */
  return db
    .prepare(
      `SELECT u.*, o.order_number, o.created_at AS order_date,
              COALESCE(cu.name, o.buyer_name) AS customer_name
       FROM product_units u
       LEFT JOIN orders o ON o.id = u.sold_order_id
       LEFT JOIN customers cu ON cu.id = o.customer_id
       WHERE ${where}
       ORDER BY u.status IN ('in_stock', 'returned') DESC, u.created_at DESC, u.id DESC`,
    )
    .all(...params);
}

/**
 * Split a typed line into the one or two numbers on the box.
 *
 * A dual-SIM handset has both printed together, so they arrive on one line
 * separated by a comma or a slash. Spaces cannot be the separator: they appear
 * *inside* a single IMEI as printed, and `35 1234 5678 9012 3` is one number,
 * not five.
 */
export function parseImeiLine(line) {
  const [first, second] = String(line ?? '')
    .split(/[,/;|]/)
    .map((part) => normaliseImei(part));
  return { imei: first || '', imei2: second || null };
}

/**
 * How long a number has to be before it stands on its own.
 *
 * An IMEI is fifteen digits. Anything shorter is a fragment of one — which is
 * what a person typing off the back of a box produces, because that is how the
 * number is printed: `35 6001 0001 0001 1`.
 */
const WHOLE_NUMBER = 15;

/**
 * A typed or scanned box of numbers, as a list of handsets.
 *
 * Three separators, meaning three different things:
 *
 *  - **A comma, slash, semicolon or pipe** joins two numbers into *one*
 *    dual-SIM handset. It swallows the spaces around it, so "351…1 , 351…9" is
 *    one phone, typed the way a person types.
 *  - **A newline** always starts a new handset.
 *  - **A space** is the awkward one, and it is why this function exists. It
 *    appears *inside* one number as printed, and *between* two numbers when a
 *    barcode reader's key is a Tab rather than an Enter. Length tells them
 *    apart: a token that is already a whole number stands alone, and anything
 *    shorter is a fragment that joins what came before.
 *
 * Before this, space simply did not separate — `normaliseImei` strips every
 * one — so two scans on the same line were glued into a single thirty-digit
 * "IMEI". The shop was told it had given one number for two phones, and nothing
 * on screen said why.
 */
export function parseImeiList(text) {
  const handsets = [];

  for (const line of String(text ?? '').split(/[\r\n]+/)) {
    // A pair separator takes the spaces beside it, so it survives the split
    // below and "a , b" stays one handset.
    const tokens = line.replace(/\s*[,/;|]\s*/g, ',').split(/\s+/).filter(Boolean);

    let buffer = '';
    const flush = () => {
      if (!buffer) return;
      const parsed = parseImeiLine(buffer);
      if (parsed.imei) handsets.push(parsed);
      buffer = '';
    };

    for (const token of tokens) {
      /*
       * Two whole numbers side by side are two handsets; a fragment is more of
       * the number already being built.
       *
       * Measured on the token's *first* number, because a pair separator has
       * already glued a dual-SIM's second number onto it — and "1,356…9",
       * which is the tail of one number and the whole of its twin, is a
       * fragment however long the token reads.
       */
      const head = normaliseImei(token.split(',')[0]);
      if (buffer && (normaliseImei(buffer).length >= WHOLE_NUMBER || head.length >= WHOLE_NUMBER)) {
        flush();
      }
      buffer += token;
    }
    flush();
  }

  return handsets;
}

/**
 * One unit by either of its IMEIs.
 *
 * The customer reads whichever number they can see; asking them which slot it
 * belongs to would be a strange thing to do at a counter.
 */
/**
 * The sale a unit left on — a register order or a sales invoice — or null.
 */
export function saleOf(unit) {
  if (unit.sold_order_id) {
    const o = db
      .prepare(
        `SELECT o.id, o.order_number AS number, o.created_at AS at, o.total,
                COALESCE(c.name, o.buyer_name) AS customer_name,
                COALESCE(c.phone, o.buyer_phone) AS customer_phone
           FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
          WHERE o.id = ?`,
      )
      .get(unit.sold_order_id);
    return o ? { kind: 'order', ...o } : null;
  }
  if (unit.sold_document_id) {
    const d = db
      .prepare(
        `SELECT d.id, d.doc_number AS number, d.doc_type, d.created_at AS at, d.total,
                COALESCE(c.name, s.name) AS customer_name, COALESCE(c.phone, s.phone) AS customer_phone
           FROM documents d
           LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
           LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
          WHERE d.id = ?`,
      )
      .get(unit.sold_document_id);
    return d ? { kind: 'document', ...d } : null;
  }
  return null;
}

/** The purchase a unit arrived as, if it was bought over the counter. */
function tradeInOf(unit) {
  const t = db
    .prepare(
      `SELECT t.*, c.name AS customer_name, c.phone AS customer_phone
         FROM trade_ins t LEFT JOIN customers c ON c.id = t.customer_id
        WHERE t.unit_id = ?
        ORDER BY t.id DESC`,
    )
    .get(unit.id);
  if (!t) return null;
  return {
    id: t.id,
    seller_name: t.customer_name || t.seller_name || null,
    seller_phone: t.customer_phone || t.seller_phone || null,
    at: t.created_at ?? null,
  };
}

/**
 * The row that is this handset now.
 *
 * A number sits on several rows once a phone has been sold and bought back;
 * the newest is its current life, and the one every lookup wants. By either
 * slot of a dual-SIM.
 */
export function currentUnit(imei) {
  const wanted = normaliseImei(imei);
  if (!wanted) return null;
  return (
    db
      .prepare('SELECT * FROM product_units WHERE imei = ? OR imei2 = ? ORDER BY id DESC LIMIT 1')
      .get(wanted, wanted) ?? null
  );
}

/**
 * Where a handset is, and everything the shop has ever done with it.
 *
 * A customer walks in with a phone — "did I buy this here?", "is it still
 * under warranty?", "my brother says you have one in the other shop". The
 * answer used to be scattered over five screens, each searching its own
 * table. This is the one question with one answer: the unit itself, which
 * shelf it is on, the sale it left on and who took it, the delivery it came
 * in on, the repairs it has been through, and the trade-in it arrived as.
 *
 * Null when the shop has never seen the number. A phone that only ever came
 * in for repair — not one of ours — is still an answer, with the tickets and
 * no unit.
 */
export function findHandset(imei, { branchId = null } = {}) {
  const wanted = normaliseImei(imei);
  if (!wanted) return null;

  /*
   * Newest row first: a handset the shop sold and bought back has one row per
   * life, and the one that says where it is now is the latest. The rows
   * before it come back as `earlier`, so the counter can see the first sale
   * under the current one rather than losing it.
   */
  const lives = db
    .prepare(
      `SELECT u.*, p.name AS product_name, p.sku, p.price, p.image_url, p.image_emoji,
              p.unit_kind,
              b.name AS branch_name, b.code AS branch_code
         FROM product_units u
         JOIN products p ON p.id = u.product_id
         LEFT JOIN branches b ON b.id = u.branch_id
        WHERE u.imei = ? OR u.imei2 = ?
        ORDER BY u.id DESC`,
    )
    .all(wanted, wanted);
  const unit = lives[0] ?? null;

  const repairs = db
    .prepare(
      `SELECT id, ticket_number, status, customer_name, customer_phone, device, fault,
              created_at, collected_at
         FROM repair_tickets
        WHERE imei = ?
        ORDER BY created_at DESC
        LIMIT 10`,
    )
    .all(wanted);

  if (!unit && repairs.length === 0) return null;

  let sale = null;
  let received = null;
  let tradeIn = null;
  if (unit) {
    sale = saleOf(unit);
    if (unit.received_document_id) {
      received =
        db
          .prepare(
            `SELECT d.id, d.doc_number AS number, d.doc_type, d.created_at AS at,
                    COALESCE(s.name, c.name) AS party_name
               FROM documents d
               LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
               LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
              WHERE d.id = ?`,
          )
          .get(unit.received_document_id) || null;
    }
    tradeIn = tradeInOf(unit);
  }

  const earlier = lives.slice(1).map((u) => ({
    id: u.id,
    status: u.status,
    product_name: u.product_name,
    condition: u.condition,
    cost: u.cost,
    created_at: u.created_at,
    sold_at: u.sold_at,
    sale: saleOf(u),
    tradeIn: tradeInOf(u),
  }));

  return {
    /* Null, not undefined: JSON drops an undefined key, and "no unit" is an answer. */
    unit: unit ?? null,
    repairs,
    sale,
    received,
    tradeIn,
    /* The handset's lives before this one, newest first — each with the sale it left on. */
    earlier,
    available: unit ? isAvailable(unit.status) : false,
    /* On this counter's shelf, so the register can put it straight on the sale. */
    here: unit ? unit.branch_id == null || branchId == null || unit.branch_id === branchId : false,
  };
}

export function findByImei(imei) {
  const wanted = normaliseImei(imei);
  return db
    .prepare(
      `SELECT u.*, p.name AS product_name, p.sku, p.price, p.unit_kind,
              o.order_number, o.created_at AS sold_on,
              COALESCE(cu.name, o.buyer_name) AS customer_name,
              COALESCE(cu.phone, o.buyer_phone) AS customer_phone
       FROM product_units u
       JOIN products p ON p.id = u.product_id
       LEFT JOIN orders o ON o.id = u.sold_order_id
       LEFT JOIN customers cu ON cu.id = o.customer_id
       WHERE u.imei = ? OR u.imei2 = ?
       ORDER BY u.id DESC LIMIT 1`,
    )
    .get(wanted, wanted);
}

/**
 * Is this number on a shelf right now, on either slot of any handset?
 *
 * Only a live row blocks: a handset the shop sold, scrapped or sent back can
 * come in again — bought back from the customer, returned by the supplier —
 * and gets a row of its own when it does. Two rows on the shelf at once is
 * what cannot happen, and the database says so too (idx_units_live_imei).
 */
function imeiOnShelf(number) {
  return db
    .prepare(
      `SELECT id FROM product_units
        WHERE (imei = ? OR imei2 = ?) AND status IN ('in_stock', 'returned')`,
    )
    .get(number, number);
}

/**
 * Has this handset been booked in again since this row?
 *
 * Then this row is history: the phone's whereabouts are the newer row's
 * business, and a refund of the sale this row left on must not put a second
 * copy of the phone on the shelf.
 */
function supersededBy(unit) {
  return db
    .prepare(
      `SELECT id FROM product_units
        WHERE (imei IN (?, ?) OR imei2 IN (?, ?)) AND id > ?`,
    )
    .get(unit.imei, unit.imei2 ?? unit.imei, unit.imei, unit.imei2 ?? unit.imei, unit.id);
}

/**
 * Take in units against a product.
 *
 * Rejects the whole batch if any IMEI is already known. Receiving twenty
 * handsets and silently keeping nineteen would leave the cashier believing a
 * phone is on the shelf that was never booked in, and a partial success is
 * harder to unpick than an outright refusal.
 */
export function receiveUnits(productId, units, { documentId = null, defaultCost = 0, branchId = null } = {}) {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!product) throw new Error('Product not found');
  if (!product.tracks_units) throw new Error(`${product.name} is not tracked by IMEI`);
  if (!Array.isArray(units) || units.length === 0) throw new Error('No units given');

  const seen = new Set();
  const rows = units.map((u) => {
    /*
     * The typed field carries both numbers whether it arrives as a bare string
     * or as an object's `imei` — the cashier pastes a line either way, and
     * splitting only one of the two shapes would work in tests and fail at the
     * counter. An explicit `imei2` wins over anything found in the line.
     */
    const parsed = parseImeiLine(typeof u === 'string' ? u : u?.imei);
    const imei = parsed.imei;
    const imei2 = (typeof u === 'string' ? null : normaliseImei(u?.imei2) || null) ?? parsed.imei2;

    if (!imei) throw new Error('Every unit needs an IMEI or serial number');
    if (imei2 && imei2 === imei) throw new Error(`${imei} is given twice on the same handset`);

    /*
     * Both slots are checked against both columns. A number is a number: if it
     * is IMEI 2 of one phone it cannot also be IMEI 1 of another, and either
     * way a lookup would have to guess.
     */
    for (const number of [imei, imei2].filter(Boolean)) {
      if (seen.has(number)) throw new Error(`${number} appears twice in this batch`);
      seen.add(number);
      if (imeiOnShelf(number)) throw new Error(`${number} is already in stock`);
    }

    const condition = (typeof u === 'string' ? 'new' : u?.condition) || 'new';
    if (!UNIT_CONDITIONS.includes(condition)) {
      throw new Error(`Condition must be one of: ${UNIT_CONDITIONS.join(', ')}`);
    }

    const rawCost = typeof u === 'string' ? null : u?.cost;
    const cost = Number(rawCost ?? defaultCost ?? product.cost) || 0;
    if (cost < 0) throw new Error('A unit cannot cost less than nothing');

    return { imei, imei2, condition, cost, note: (typeof u === 'string' ? null : u?.note) || null };
  });

  const insert = db.prepare(
    `INSERT INTO product_units (product_id, imei, imei2, condition, cost, note, received_document_id, branch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Booked in at a branch, because a handset is somewhere.
  const at = branchId ?? mainBranchId();
  const ids = rows.map(
    (r) => Number(insert.run(productId, r.imei, r.imei2, r.condition, r.cost, r.note, documentId, at).lastInsertRowid),
  );

  const stock = syncStockFromUnits(productId);
  /* `ids` in the order given, so a caller can find the rows it just made —
     looking them up by number would find the newest life, which is these, but
     saying so is better than relying on it. */
  return { added: rows.length, stock, ids };
}

/**
 * Claim a unit for a sale.
 *
 * Returns the unit so the caller can put its own cost on the line — the whole
 * point of serialising is that this handset's margin is not the average of its
 * shelf-mates.
 */
export function sellUnit(unitId, productId, orderId) {
  const unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(unitId);
  if (!unit) throw new Error('That unit is not in the catalogue');
  if (unit.product_id !== productId) throw new Error(`${unit.imei} is not a unit of that product`);
  if (!isAvailable(unit.status)) {
    throw new Error(`${unit.imei} is already ${unit.status.replace('_', ' ')}`);
  }

  db.prepare(
    `UPDATE product_units SET status = 'sold', sold_order_id = ?, sold_at = datetime('now')
     WHERE id = ?`,
  ).run(orderId, unitId);

  return unit;
}

/**
 * Put units from a refunded order back on the shelf.
 *
 * They come back as `returned` rather than `in_stock`: a handset that has been
 * out of the shop and come back is not the same proposition as one still in its
 * box, and whoever sells it next should be told.
 */
export function returnUnitsOfOrder(orderId) {
  const units = db
    .prepare('SELECT * FROM product_units WHERE sold_order_id = ?')
    .all(orderId)
    /* A handset bought back since — or sold again after that — is wherever
       its newer row says. The money goes back; the old row stays as sold. */
    .filter((u) => !supersededBy(u));
  for (const u of units) {
    db.prepare(
      `UPDATE product_units SET status = 'returned', sold_order_id = NULL, sold_at = NULL
       WHERE id = ?`,
    ).run(u.id);
  }
  for (const productId of new Set(units.map((u) => u.product_id))) {
    syncStockFromUnits(productId);
  }
  /* The handsets that came back, so the caller can write each onto its shelf's history. */
  return units;
}

/**
 * Put one handset back, when only that one is being returned.
 *
 * Same standing as a whole order coming back — `returned`, not `in_stock` —
 * because what makes it a used proposition is that it left the shop, not how
 * many other things left with it.
 */
export function returnOneUnit(unitId) {
  const unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(unitId);
  if (!unit) return null;
  if (supersededBy(unit)) return unit; // see returnUnitsOfOrder
  db.prepare(
    `UPDATE product_units SET status = 'returned', sold_order_id = NULL, sold_at = NULL WHERE id = ?`,
  ).run(unit.id);
  syncStockFromUnits(unit.product_id);
  return unit;
}

/**
 * The product's cost changed on the form: the handsets on the shelf follow.
 *
 * Each unit carries its own cost, which is the point of counting them one at a
 * time — but most of a shelf was booked in at whatever the product cost that
 * day, and when the owner corrects that figure they mean those phones too. So
 * the units still here that carry the old product cost (or none) take the new
 * one; a unit with a figure of its own — a trade-in, a delivery at another
 * price, one corrected by hand — keeps it. Sold units are history, and the
 * profit on a sale made last month must not move when a cost is typed today.
 *
 * Returns how many followed and how many kept their own, so the form can say.
 */
export function recostUnsoldUnits(productId, previousCost, cost) {
  const next = Number(cost) || 0;
  const was = Number(previousCost) || 0;
  const followed = db
    .prepare(
      `UPDATE product_units SET cost = ?
        WHERE product_id = ? AND status IN ('in_stock', 'returned')
          AND (cost IS NULL OR cost = 0 OR cost = ?)`,
    )
    .run(next, productId, was).changes;
  const kept = db
    .prepare(
      `SELECT COUNT(*) AS n FROM product_units
        WHERE product_id = ? AND status IN ('in_stock', 'returned') AND cost != ?`,
    )
    .get(productId, next).n;
  return { followed, kept };
}

/**
 * A sold handset's cost was corrected: the sale it left on follows.
 *
 * The line copied the unit's cost the moment it sold, so the profit on that
 * sale is wrong by exactly the same slip — and the only reason anyone edits
 * the cost of a phone that has already gone is that the profit on it looks
 * wrong. A register line is the unit's alone; an invoice line may carry
 * several units, and is costed at their average again, as it was when they
 * went out.
 */
export function recostSoldUnitLine(unit) {
  if (!unit || unit.status !== 'sold') return 0;
  let lines = 0;
  if (unit.sold_order_id) {
    lines += db.prepare('UPDATE order_items SET cost = ? WHERE order_id = ? AND unit_id = ?')
      .run(unit.cost, unit.sold_order_id, unit.id).changes;
  }
  if (unit.sold_document_id) {
    lines += db
      .prepare(
        `UPDATE document_items
            SET cost = (SELECT ROUND(AVG(COALESCE(u.cost, 0)), 2) FROM product_units u
                         WHERE u.sold_document_id = ? AND u.product_id = ?)
          WHERE document_id = ? AND product_id = ?`,
      )
      .run(unit.sold_document_id, unit.product_id, unit.sold_document_id, unit.product_id).changes;
  }
  return lines;
}

/**
 * Every handset of a model to one cost, by the owner's say-so.
 *
 * The rule on the product form is careful — only the shelf, only the units
 * that carried the old product cost — and careful is sometimes not what is
 * wanted. A model booked in at the wrong figure weeks ago, corrected on the
 * product since, and sold at the wrong cost yesterday needs the lot put
 * right, which is this: the shelf always, and the sold ones when asked, each
 * sale they left on recosted with them.
 */
export function recostAllUnits(productId, cost, { includeSold = false } = {}) {
  const next = Number(cost) || 0;
  const shelf = db
    .prepare(
      `UPDATE product_units SET cost = ?
        WHERE product_id = ? AND status IN ('in_stock', 'returned') AND cost IS NOT ?`,
    )
    .run(next, productId, next).changes;
  let sold = 0;
  let lines = 0;
  if (includeSold) {
    const units = db
      .prepare(`SELECT * FROM product_units WHERE product_id = ? AND status = 'sold' AND cost IS NOT ?`)
      .all(productId, next);
    const set = db.prepare('UPDATE product_units SET cost = ? WHERE id = ?');
    for (const u of units) {
      set.run(next, u.id);
      lines += recostSoldUnitLine({ ...u, cost: next });
      sold += 1;
    }
  }
  return { shelf, sold, lines };
}
