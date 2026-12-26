/**
 * Counting the shelf.
 *
 * A stock count is the shop walking its shelves with the screen in hand,
 * typing or scanning what is actually there, and then — once, at the end —
 * putting the records right in one go. Until now the only way to do that was
 * one "Set to" at a time on the inventory screen, with nothing saying which
 * products had been done, who did them, or what the count found.
 *
 * A count is scoped to one branch (a shelf is a physical thing in one shop)
 * and, optionally, to a category or a few words — "the charger wall", "all
 * Samsung". Each product counted is a line carrying the shelf figure *as it
 * was when counted* beside what was found. Applying the count moves each
 * shelf by that difference, not to the counted figure: a sale rung up while
 * the count was going on has already moved the shelf, and must not be undone
 * by a figure written down before it.
 *
 * Handsets are counted by their numbers. The line keeps which IMEIs were
 * scanned, and the report names the ones on record that nobody scanned and
 * the ones scanned that are not on this shelf. Their stock is the handsets
 * themselves, so nothing is moved for them automatically — a missing phone is
 * a question for the owner, not a figure to overwrite.
 */
import { db, transaction } from '../db.js';
import { moveStock, resolveBranch, stockAt, stockMap } from './stock.js';
import { currentUnit, isAvailable, normaliseImei, unitsFor } from './units.js';

export const COUNT_STATUSES = ['open', 'applied', 'cancelled'];

const reference = (id) => `SC-${String(id).padStart(4, '0')}`;

/** The words of a scope query, lower-cased — the same reading the screens use. */
export function terms(query) {
  return String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

const COUNT_SELECT = `
  SELECT sc.*, b.name AS branch_name, c.name AS category_name,
         su.name AS started_by_name, fu.name AS finished_by_name
    FROM stock_counts sc
    LEFT JOIN branches b ON b.id = sc.branch_id
    LEFT JOIN categories c ON c.id = sc.category_id
    LEFT JOIN users su ON su.id = sc.started_by
    LEFT JOIN users fu ON fu.id = sc.finished_by`;

export function countRow(id) {
  return db.prepare(`${COUNT_SELECT} WHERE sc.id = ?`).get(id) ?? null;
}

/**
 * The products a count covers.
 *
 * Active, on a shelf (not a wallet, not a service), in the category if one was
 * named, and matching every word of the query if any were — against the name,
 * SKU, supplier and category, which is what the inventory screen's search
 * looks at too, so "what this count covers" is what that search would show.
 */
export function scopeProducts({ category_id: categoryId = null, query = null } = {}) {
  const words = terms(query);
  const rows = db
    .prepare(
      `SELECT p.*, c.name AS category_name
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.active = 1 AND p.wallet_id IS NULL AND COALESCE(p.is_service, 0) = 0
          AND (? IS NULL OR p.category_id = ?)
        ORDER BY c.name, p.name`,
    )
    .all(categoryId, categoryId);
  if (words.length === 0) return rows;
  return rows.filter((p) => {
    const hay = [p.name, p.sku, p.supplier, p.category_name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** The handsets standing on one branch's shelf, for a tracked product. */
function handsetsOnShelf(productId, branchId) {
  return unitsFor(productId, null, branchId)
    .filter((u) => isAvailable(u.status))
    .map((u) => ({ id: u.id, imei: u.imei, imei2: u.imei2 ?? null }));
}

/**
 * What scanning found against what is on record, for a tracked product.
 *
 * Scanned numbers are matched on either slot of a dual-SIM. A number scanned
 * that is not on this shelf is looked up, so the report can say "sold on
 * ORD-…" or "at the other branch" rather than just "not here".
 */
function trackedFindings(handsets, scanned) {
  const onShelf = new Map();
  for (const h of handsets) {
    onShelf.set(h.imei, h);
    if (h.imei2) onShelf.set(h.imei2, h);
  }
  const seen = new Set();
  const unexpected = [];
  for (const number of scanned) {
    const h = onShelf.get(number);
    if (h) {
      seen.add(h.id);
      continue;
    }
    const unit = currentUnit(number);
    let where = 'not in the shop’s records';
    if (unit) {
      if (isAvailable(unit.status)) {
        const branch = db.prepare('SELECT name FROM branches WHERE id = ?').get(unit.branch_id);
        where = `on the shelf${branch ? ` at ${branch.name}` : ''}, as another product`;
        const p = db.prepare('SELECT name FROM products WHERE id = ?').get(unit.product_id);
        if (p) where = `on the shelf${branch ? ` at ${branch.name}` : ''} as ${p.name}`;
      } else if (unit.status === 'sold') {
        const order = unit.sold_order_id
          ? db.prepare('SELECT order_number FROM orders WHERE id = ?').get(unit.sold_order_id)?.order_number
          : unit.sold_document_id
            ? db.prepare('SELECT doc_number FROM documents WHERE id = ?').get(unit.sold_document_id)?.doc_number
            : null;
        where = `sold${order ? ` on ${order}` : ''}`;
      } else {
        where = unit.status.replace('_', ' ');
      }
    }
    unexpected.push({ imei: number, where });
  }
  const missing = handsets.filter((h) => !seen.has(h.id)).map((h) => h.imei);
  return { found: seen.size, missing, unexpected };
}

function parseImeis(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** One product of the count, as the screen shows it: the product, the shelf now, and its line if counted. */
function itemFor(product, count, line, shelf, barcodes) {
  const tracked = Boolean(product.tracks_units);
  const handsets = tracked ? handsetsOnShelf(product.id, count.branch_id) : null;
  const shelfNow = tracked ? handsets.length : (shelf.get(product.id) ?? 0);
  const scanned = line ? parseImeis(line.imeis) : [];
  return {
    product_id: product.id,
    name: product.name,
    sku: product.sku,
    barcodes: barcodes.get(product.id) || [],
    category_name: product.category_name ?? null,
    supplier: product.supplier ?? null,
    cost: product.cost,
    price: product.price,
    image_url: product.image_url ?? null,
    image_emoji: product.image_emoji ?? '',
    tracks_units: tracked,
    unit_kind: product.unit_kind ?? null,
    shelf_now: shelfNow,
    handsets: tracked ? handsets.map((h) => ({ imei: h.imei, imei2: h.imei2 })) : undefined,
    line: line
      ? {
          counted: line.counted,
          expected: line.expected,
          delta: line.counted - line.expected,
          note: line.note,
          counted_at: line.counted_at,
          counted_by_name: line.counted_by_name ?? null,
          applied_delta: line.applied_delta,
          /* The shelf has moved since this was counted — a sale, a delivery.
             The difference still applies; this just says so. */
          moved_since: !tracked && count.status === 'open' && line.expected !== shelfNow,
          imeis: tracked ? scanned : undefined,
          ...(tracked ? trackedFindings(handsets, scanned) : {}),
        }
      : null,
  };
}

function barcodesByProduct(productIds) {
  const map = new Map();
  if (productIds.length === 0) return map;
  const rows = db
    .prepare(
      `SELECT product_id, barcode FROM product_barcodes
        WHERE product_id IN (${productIds.map(() => '?').join(', ')})
        ORDER BY product_id, position`,
    )
    .all(...productIds);
  for (const r of rows) {
    if (!map.has(r.product_id)) map.set(r.product_id, []);
    map.get(r.product_id).push(r.barcode);
  }
  return map;
}

function linesOf(countId) {
  return new Map(
    db
      .prepare(
        `SELECT l.*, u.name AS counted_by_name
           FROM stock_count_lines l LEFT JOIN users u ON u.id = l.counted_by
          WHERE l.count_id = ?`,
      )
      .all(countId)
      .map((l) => [l.product_id, l]),
  );
}

/** The figures at the top of the screen, worked out from the items. */
export function summarise(items) {
  const s = {
    products: items.length,
    counted: 0,
    remaining: 0,
    variances: 0,
    over_units: 0,
    short_units: 0,
    over_cost: 0,
    short_cost: 0,
    handsets_missing: 0,
    handsets_unexpected: 0,
  };
  for (const it of items) {
    if (!it.line) {
      s.remaining += 1;
      continue;
    }
    s.counted += 1;
    if (it.tracks_units) {
      s.handsets_missing += it.line.missing.length;
      s.handsets_unexpected += it.line.unexpected.length;
      if (it.line.missing.length || it.line.unexpected.length) s.variances += 1;
      continue;
    }
    const delta = it.line.delta;
    if (delta === 0) continue;
    s.variances += 1;
    const cost = Number(it.cost) || 0;
    if (delta > 0) {
      s.over_units += delta;
      s.over_cost += delta * cost;
    } else {
      s.short_units += -delta;
      s.short_cost += -delta * cost;
    }
  }
  s.over_cost = Math.round(s.over_cost * 100) / 100;
  s.short_cost = Math.round(s.short_cost * 100) / 100;
  return s;
}

/** The whole count: its row, every product in its scope with its line, and the totals. */
export function countDetail(id) {
  const count = countRow(id);
  if (!count) return null;
  const products = scopeProducts(count);
  const shelf = stockMap(count.branch_id);
  const lines = linesOf(id);
  const barcodes = barcodesByProduct(products.map((p) => p.id));
  const items = products.map((p) => itemFor(p, count, lines.get(p.id) ?? null, shelf, barcodes));
  return { count, items, summary: summarise(items) };
}

/**
 * Start a count at a branch.
 *
 * Refused when nothing matches the scope: an empty count is a mistake in the
 * words typed, and better said now than discovered on a blank screen.
 */
export function startCount({ branchId, userId, name = null, categoryId = null, query = null }) {
  const branch = resolveBranch(branchId);
  if (!branch) throw new Error('No branch to count at');
  const category = categoryId ? db.prepare('SELECT id FROM categories WHERE id = ?').get(categoryId) : null;
  if (categoryId && !category) throw new Error('That category does not exist');
  const words = terms(query);
  const scope = { category_id: category?.id ?? null, query: words.length ? words.join(' ') : null };
  if (scopeProducts(scope).length === 0) throw new Error('Nothing to count — no product matches that scope');

  return transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO stock_counts (reference, branch_id, name, category_id, query, started_by)
         VALUES ('', ?, ?, ?, ?, ?)`,
      )
      .run(branch, String(name ?? '').trim() || null, scope.category_id, scope.query, userId);
    const id = Number(info.lastInsertRowid);
    db.prepare('UPDATE stock_counts SET reference = ? WHERE id = ?').run(reference(id), id);
    return countRow(id);
  })();
}

/** How many products a scope would cover, before a count is started. */
export function scopeSize({ categoryId = null, query = null } = {}) {
  return scopeProducts({ category_id: categoryId || null, query }).length;
}

/**
 * Write down what was found for one product.
 *
 * The shelf figure is read now and kept with the line, so the difference
 * applied later is the difference *at the time of counting*. Counting a
 * product again replaces its line and re-reads the shelf. `counted` null
 * takes the line away — "I did not count that after all".
 */
export function recordLine(countId, { productId, counted, imeis = null, note = null }, userId) {
  const count = countRow(countId);
  if (!count) throw new Error('That count is not on record');
  if (count.status !== 'open') throw new Error(`${count.reference} is ${count.status} — nothing more can be counted on it`);

  const product = scopeProducts(count).find((p) => p.id === Number(productId));
  if (!product) throw new Error('That product is not in this count');

  if (counted === null || counted === undefined) {
    db.prepare('DELETE FROM stock_count_lines WHERE count_id = ? AND product_id = ?').run(count.id, product.id);
    return itemFor(product, count, null, stockMap(count.branch_id), barcodesByProduct([product.id]));
  }

  let found;
  let expected;
  let scanned = null;
  if (product.tracks_units) {
    const list = Array.isArray(imeis) ? imeis : [];
    scanned = [...new Set(list.map((n) => normaliseImei(n)).filter(Boolean))];
    found = scanned.length;
    expected = handsetsOnShelf(product.id, count.branch_id).length;
  } else {
    found = Number(counted);
    if (!Number.isInteger(found) || found < 0) throw new Error('A count is a whole number of zero or more');
    expected = stockAt(count.branch_id, product.id);
  }

  db.prepare(
    `INSERT INTO stock_count_lines (count_id, product_id, expected, counted, imeis, note, counted_by, counted_at, applied_delta)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), NULL)
     ON CONFLICT(count_id, product_id) DO UPDATE SET
       expected = excluded.expected, counted = excluded.counted, imeis = excluded.imeis,
       note = excluded.note, counted_by = excluded.counted_by, counted_at = excluded.counted_at,
       applied_delta = NULL`,
  ).run(
    count.id,
    product.id,
    expected,
    found,
    scanned ? JSON.stringify(scanned) : null,
    String(note ?? '').trim() || null,
    userId,
  );

  const line = linesOf(count.id).get(product.id);
  return itemFor(product, count, line, stockMap(count.branch_id), barcodesByProduct([product.id]));
}

/**
 * Put the records right, from the count.
 *
 * Every counted product whose count differs from the shelf *as it was when
 * counted* is moved by that difference, logged as a count correction naming
 * the count. Never below zero: if the shelf moved under the count by more
 * than the count allows for — three counted, five sold since — the shelf
 * stops at nothing and the line says what was actually applied.
 *
 * Products in scope but not counted are left exactly as they are. A count
 * that did not reach a shelf says nothing about it.
 */
export function applyCount(id, userId, { note = null } = {}) {
  return transaction(() => {
    const count = countRow(id);
    if (!count) throw new Error('That count is not on record');
    if (count.status !== 'open') throw new Error(`${count.reference} is already ${count.status}`);

    const lines = db
      .prepare(
        `SELECT l.*, p.name, p.tracks_units FROM stock_count_lines l
           JOIN products p ON p.id = l.product_id
          WHERE l.count_id = ? ORDER BY l.id`,
      )
      .all(id);
    if (lines.length === 0) throw new Error('Nothing has been counted yet');

    let applied = 0;
    const write = db.prepare(
      `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
       VALUES (?, ?, ?, ?, 'count_correction', ?, ?)`,
    );
    for (const line of lines) {
      if (line.tracks_units) {
        db.prepare('UPDATE stock_count_lines SET applied_delta = 0 WHERE id = ?').run(line.id);
        continue;
      }
      const wanted = line.counted - line.expected;
      const now = stockAt(count.branch_id, line.product_id);
      const delta = Math.max(wanted, -now);
      db.prepare('UPDATE stock_count_lines SET applied_delta = ? WHERE id = ?').run(delta, line.id);
      if (delta === 0) {
        /*
         * Counted and found right is still a count. Written down with nought
         * moved, it is the point the shelf's history is settled at: whatever
         * the lines before it could not explain, somebody has now stood in
         * front of the shelf and said what it holds (see lib/shelfLedger.js).
         */
        write.run(line.product_id, userId, 0, now, `Stock count ${count.reference} — counted, no difference`, count.branch_id);
        continue;
      }
      const resulting = moveStock({ branchId: count.branch_id, productId: line.product_id, delta });
      const why = [`Stock count ${count.reference}`, line.note, delta !== wanted ? `stopped at zero (count said ${wanted})` : null]
        .filter(Boolean)
        .join(' — ');
      write.run(line.product_id, userId, delta, resulting, why, count.branch_id);
      applied += 1;
    }

    db.prepare(
      `UPDATE stock_counts SET status = 'applied', finished_by = ?, finished_at = datetime('now'), note = ?
        WHERE id = ?`,
    ).run(userId, String(note ?? '').trim() || null, id);

    return { ...countDetail(id), applied };
  })();
}

/** Abandon a count. Its lines are kept, as a record of what was found. */
export function cancelCount(id, userId) {
  const count = countRow(id);
  if (!count) throw new Error('That count is not on record');
  if (count.status !== 'open') throw new Error(`${count.reference} is already ${count.status}`);
  db.prepare(
    `UPDATE stock_counts SET status = 'cancelled', finished_by = ?, finished_at = datetime('now') WHERE id = ?`,
  ).run(userId, id);
  return countRow(id);
}

/**
 * Every count, newest first, with how far it got.
 *
 * `branchId` null is the whole company. The scope size is worked out for the
 * open ones only — a finished count's progress is history, and its scope is
 * whatever it was on the day.
 */
export function listCounts({ branchId = null, status = null } = {}) {
  const rows = db
    .prepare(
      `${COUNT_SELECT}
        WHERE (? IS NULL OR sc.branch_id = ?) AND (? IS NULL OR sc.status = ?)
        ORDER BY sc.status = 'open' DESC, sc.id DESC
        LIMIT 200`,
    )
    .all(branchId, branchId, status, status);
  const progress = db.prepare(
    `SELECT COUNT(*) AS counted,
            SUM(CASE WHEN counted != expected THEN 1 ELSE 0 END) AS variances,
            SUM(CASE WHEN counted > expected THEN counted - expected ELSE 0 END) AS over_units,
            SUM(CASE WHEN counted < expected THEN expected - counted ELSE 0 END) AS short_units
       FROM stock_count_lines WHERE count_id = ?`,
  );
  return rows.map((c) => {
    const p = progress.get(c.id);
    return {
      ...c,
      counted: p?.counted ?? 0,
      variances: p?.variances ?? 0,
      over_units: p?.over_units ?? 0,
      short_units: p?.short_units ?? 0,
      products: c.status === 'open' ? scopeProducts(c).length : null,
    };
  });
}
