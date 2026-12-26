/**
 * What a product has cost, over time.
 *
 * A margin that moved has a reason, and the reason is almost always that a
 * supplier changed their price. Without a record there is nothing to point at
 * — the product simply costs what it costs now, and always appears to have.
 */
import { db } from '../db.js';
import { round2 } from './currency.js';
import { movementRows, netEdits, shelvesOf, workBack } from './shelfLedger.js';

/**
 * Record a change, if it is one.
 *
 * Saving a product without touching the cost, or receiving a delivery at the
 * same price as last time, is not history — writing those would bury the real
 * changes in noise.
 */
export function recordCostChange({ productId, cost, previousCost, source, note = null, documentId = null, userId = null }) {
  const next = round2(Number(cost) || 0);
  const before = previousCost === null || previousCost === undefined ? null : round2(Number(previousCost));
  if (before !== null && before === next) return null;

  const info = db
    .prepare(
      `INSERT INTO product_cost_history (product_id, cost, previous_cost, source, note, document_id, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(productId, next, before, source, note, documentId, userId);
  return info.lastInsertRowid;
}

export function costHistoryFor(productId, limit = 50) {
  return db
    .prepare(
      `SELECT h.*, u.name AS user_name, d.doc_number
       FROM product_cost_history h
       LEFT JOIN users u ON u.id = h.user_id
       LEFT JOIN documents d ON d.id = h.document_id
       WHERE h.product_id = ?
       ORDER BY h.created_at DESC, h.id DESC LIMIT ?`,
    )
    .all(productId, Math.min(Number(limit) || 50, 200));
}

/**
 * How much of this has been sold, and over what stretch.
 *
 * The list below says what happened one line at a time, which answers "when
 * did that go out" and not "do we sell these". A shopkeeper deciding whether to
 * order more wants the second question answered without counting rows.
 *
 * Register sales and confirmed invoices both count, because both are the shop
 * selling one. Returns are taken off rather than listed separately: eleven sold
 * and three brought back is eight sold, and any other answer is a number
 * somebody has to do arithmetic on before they can use it.
 */
export function salesSummaryFor(productId) {
  const counter = db
    .prepare(
      `SELECT COALESCE(SUM(oi.quantity - COALESCE(oi.returned_qty, 0)), 0) AS units,
              COALESCE(SUM((oi.quantity - COALESCE(oi.returned_qty, 0)) * oi.price), 0) AS revenue,
              MIN(o.created_at) AS first_at, MAX(o.created_at) AS last_at
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.product_id = ? AND o.status != 'refunded'`,
    )
    .get(productId);

  const invoiced = db
    .prepare(
      `SELECT COALESCE(SUM(di.quantity), 0) AS units,
              COALESCE(SUM(di.line_total), 0) AS revenue,
              MIN(COALESCE(d.confirmed_at, d.created_at)) AS first_at,
              MAX(COALESCE(d.confirmed_at, d.created_at)) AS last_at
       FROM document_items di
       JOIN documents d ON d.id = di.document_id
       WHERE di.product_id = ? AND d.doc_type = 'sales_invoice' AND d.status = 'confirmed'`,
    )
    .get(productId);

  /* Brought back on a sales return: eleven invoiced and three back is eight. */
  const returned = db
    .prepare(
      `SELECT COALESCE(SUM(di.quantity), 0) AS units, COALESCE(SUM(di.line_total), 0) AS revenue
       FROM document_items di
       JOIN documents d ON d.id = di.document_id
       WHERE di.product_id = ? AND d.doc_type = 'sales_return' AND d.status = 'confirmed'`,
    )
    .get(productId);
  invoiced.units -= returned.units;
  invoiced.revenue -= returned.revenue;

  const earliest = [counter.first_at, invoiced.first_at].filter(Boolean).sort()[0] || null;
  const latest = [counter.last_at, invoiced.last_at].filter(Boolean).sort().pop() || null;

  return {
    units: round2(counter.units + invoiced.units),
    revenue: round2(counter.revenue + invoiced.revenue),
    atCounter: round2(counter.units),
    onInvoices: round2(invoiced.units),
    firstSoldAt: earliest,
    lastSoldAt: latest,
  };
}

/**
 * One product's life, in order, with the shelf after every line.
 *
 * Built on the shelf ledger (see lib/shelfLedger.js), which gathers every
 * movement once and works the shelf back from today — so the list adds up,
 * each line carries the figure it left behind, and a branch whose record
 * the lines cannot explain says so in a line of its own rather than in a
 * count three months later. The paper is then put back on: the delivery's
 * supplier and number on the row its confirmation wrote, the receipt behind
 * a sale, the cashier's name, and the quotations and orders that named the
 * product without moving it.
 */
export function productLedger(productId, limit = 500) {
  const cap = Math.min(Number(limit) || 500, 500);
  const main = db.prepare('SELECT id FROM branches WHERE is_main = 1 LIMIT 1').get()?.id ?? null;
  const branches = new Map(db.prepare('SELECT id, name, active, is_main FROM branches').all().map((b) => [b.id, b]));
  const branchName = (id) => branches.get(id ?? main)?.name ?? null;

  const rows = netEdits(movementRows({ productId }));
  const shelves = shelvesOf(productId);
  /* Every open branch has a shelf, counted or not; a closed one only if it still holds something. */
  for (const b of branches.values()) if (b.active && !shelves.has(b.id)) shelves.set(b.id, 0);
  const verdict = workBack(rows, shelves);

  const inList = (values) => values.map(() => '?').join(', ');
  const orderNumbers = [...new Set(rows.map((r) => r.orderNumber).filter(Boolean))];
  const orders = new Map(
    orderNumbers.length
      ? db
          .prepare(
            `SELECT o.id, o.order_number, u.name AS user_name FROM orders o LEFT JOIN users u ON u.id = o.cashier_id
              WHERE o.order_number IN (${inList(orderNumbers)})`,
          )
          .all(...orderNumbers)
          .map((o) => [o.order_number, o])
      : [],
  );
  const docNumbers = [...new Set(rows.map((r) => r.docNumber).filter(Boolean))];
  const documents = new Map(
    docNumbers.length
      ? db
          .prepare(
            `SELECT d.id, d.doc_number, d.doc_type, COALESCE(c.name, s.name) AS party,
                    (SELECT di.price FROM document_items di WHERE di.document_id = d.id AND di.product_id = ? ORDER BY di.id LIMIT 1) AS price,
                    (SELECT di.cost FROM document_items di WHERE di.document_id = d.id AND di.product_id = ? ORDER BY di.id LIMIT 1) AS cost
               FROM documents d
               LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
               LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
              WHERE d.doc_number IN (${inList(docNumbers)})`,
          )
          .all(productId, productId, ...docNumbers)
          .map((d) => [d.doc_number, d])
      : [],
  );
  const userIds = [...new Set(rows.map((r) => r.userId).filter((id) => id != null))];
  const users = new Map(
    userIds.length
      ? db.prepare(`SELECT id, name FROM users WHERE id IN (${inList(userIds)})`).all(...userIds).map((u) => [u.id, u.name])
      : [],
  );

  const DOCS = {
    purchase_invoice: ['purchase', 'Received from supplier'],
    sales_invoice: ['invoice', 'Invoiced to customer'],
    sales_return: ['refund', 'Returned by customer'],
    purchase_return: ['returned', 'Sent back to supplier'],
  };

  const activity = rows.map((r) => {
    const out = {
      at: r.at,
      kind: r.kind,
      quantity: r.delta,
      after: r.after ?? null,
      reference: null,
      who: users.get(r.userId) ?? null,
      branch: branchName(r.branch_id),
      branchId: r.branch_id,
      detail: r.detail,
      seq: r.seq,
    };
    if (r.undated) out.undated = true;
    if (r.orderNumber) {
      const o = orders.get(r.orderNumber);
      out.reference = r.orderNumber;
      out.orderId = r.orderId ?? o?.id ?? null;
      out.who = out.who ?? o?.user_name ?? null;
    }
    if (r.docNumber) {
      const d = documents.get(r.docNumber);
      out.reference = r.docNumber;
      out.documentId = d?.id ?? null;
      if (r.kind === 'document') {
        const [kind, detail] = DOCS[d?.doc_type] || ['adjustment', r.docNumber];
        out.kind = kind;
        out.detail = detail;
        out.who = d?.party ?? null;
        /* What that delivery cost, or that invoice charged, per unit. */
        out.price = d?.price ?? null;
        out.cost = d?.cost ?? null;
      } else if (d?.party) {
        out.who = d.party;
      }
    }
    return out;
  });

  /*
   * Paper that named the product without moving it. A quotation or a sales
   * order is part of the story — "we quoted MA TECH five of these in August"
   * — but it is not a movement, and used to sit in the list as "Adjusted 0".
   */
  const paper = db
    .prepare(
      `SELECT d.id AS document_id, COALESCE(d.confirmed_at, d.created_at) AS at, d.doc_number AS reference,
              d.doc_type, d.branch_id, di.quantity, COALESCE(c.name, s.name) AS party_name
         FROM document_items di
         JOIN documents d ON d.id = di.document_id
         LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
         LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
        WHERE di.product_id = ? AND d.status = 'confirmed' AND d.doc_type IN ('quotation', 'sales_order')`,
    )
    .all(productId)
    .map((r) => ({
      at: r.at,
      kind: 'paper',
      quantity: null,
      after: null,
      reference: r.reference,
      documentId: r.document_id,
      who: r.party_name,
      branch: branchName(r.branch_id),
      branchId: r.branch_id ?? main,
      detail: `${r.doc_type === 'quotation' ? 'Quoted' : 'Ordered'} ${r.quantity}`,
    }));

  const costs = costHistoryFor(productId, cap).map((r) => ({
    at: r.created_at,
    kind: 'cost',
    cost: r.cost,
    previousCost: r.previous_cost,
    reference: r.doc_number,
    who: r.user_name,
    detail:
      r.previous_cost === null
        ? 'Cost set'
        : `Cost ${r.cost > r.previous_cost ? 'up' : 'down'} from ${Number(r.previous_cost).toFixed(2)}`,
  }));

  /*
   * The verdict, as a line in the list where it belongs: after the settlement
   * it is measured from, or at the very bottom when there is none. Only for a
   * shelf that is a count of things — a handset shelf is its handsets.
   */
  const product = db.prepare('SELECT tracks_units, wallet_id, is_service FROM products WHERE id = ?').get(productId);
  const loose = product && !product.tracks_units && !product.wallet_id && !product.is_service;
  const unexplained = loose
    ? verdict
        .filter((v) => v.unexplained !== 0)
        .map((v) => ({
          at: v.since ?? rows.find((r) => r.branch_id === v.branch_id)?.at ?? '0000',
          kind: 'unexplained',
          quantity: v.unexplained,
          after: v.after_gap,
          reference: null,
          who: null,
          branch: branchName(v.branch_id),
          branchId: v.branch_id,
          detail: `${Math.abs(v.unexplained)} ${v.unexplained > 0 ? 'more' : 'fewer'} on the shelf than the lines ${v.since ? 'since it was last counted or set' : 'written'} add up to — nothing recorded says why`,
          /* Sorts just above the settlement it is measured from. */
          seq: (v.since_seq ?? -1) + 0.5,
        }))
    : [];

  /* Newest first; within one second, the order things were written in. */
  const all = [...activity, ...paper, ...costs, ...unexplained]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)) || (b.seq ?? -1) - (a.seq ?? -1))
    .slice(0, cap);
  for (const a of all) delete a.seq;

  return {
    activity: all,
    shelves: verdict
      .map((v) => ({
        branch_id: v.branch_id,
        branch_name: branchName(v.branch_id),
        is_main: Boolean(branches.get(v.branch_id ?? main)?.is_main),
        stock: v.shelf,
        unexplained: loose ? v.unexplained : 0,
        since: v.since,
        settled_by: v.settled_by,
      }))
      .sort((a, b) => Number(b.is_main) - Number(a.is_main) || String(a.branch_name).localeCompare(String(b.branch_name))),
  };
}

/** The list alone, for callers that only want the lines. */
export function activityFor(productId, limit = 500) {
  return productLedger(productId, limit).activity;
}
