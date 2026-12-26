/**
 * What a product has cost, over time.
 *
 * A margin that moved has a reason, and the reason is almost always that a
 * supplier changed their price. Without a record there is nothing to point at
 * — the product simply costs what it costs now, and always appears to have.
 */
import { db } from '../db.js';
import { round2 } from './currency.js';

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
 * Everything that has happened to one product, newest first.
 *
 * Four separate tables hold pieces of a product's life — sales, documents,
 * stock corrections and cost changes — and a shopkeeper asking "what happened
 * to this item?" wants one list, in order, not four screens.
 */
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

export function activityFor(productId, limit = 200) {
  const cap = Math.min(Number(limit) || 200, 500);

  /*
   * Which shelf each line happened on.
   *
   * A transfer between branches is two lines — one off the sending shelf,
   * one onto the receiving — and with no branch on either they read as a
   * contradiction: "Sent to DT, −1" and "Received from Main branch, +1" for
   * what was one phone changing shelves. A movement written before branches
   * existed carries none, and belongs to the main shop, the same reading
   * every other query takes.
   */
  const branches = new Map(db.prepare('SELECT id, name FROM branches').all().map((b) => [b.id, b.name]));
  const main = db.prepare('SELECT id FROM branches WHERE is_main = 1 LIMIT 1').get()?.id ?? null;
  const branchName = (id) => branches.get(id ?? main) ?? null;

  const sales = db
    .prepare(
      `SELECT o.id AS order_id, o.created_at, o.order_number AS reference, o.status, o.branch_id,
              oi.quantity, oi.price, oi.cost, u.name AS user_name
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN users u ON u.id = o.cashier_id
       WHERE oi.product_id = ?
       ORDER BY o.created_at DESC LIMIT ?`,
    )
    .all(productId, cap)
    .map((r) => ({
      at: r.created_at,
      kind: r.status === 'refunded' ? 'refund' : 'sale',
      // A refund puts the goods back, so the sign follows what happened to stock.
      quantity: r.status === 'refunded' ? r.quantity : -r.quantity,
      price: r.price,
      cost: r.cost,
      reference: r.reference,
      // What to open when somebody presses the row: the sale it came from.
      orderId: r.order_id,
      who: r.user_name,
      branch: branchName(r.branch_id),
      detail: r.status === 'refunded' ? 'Refunded' : 'Sold at the register',
    }));

  const documents = db
    .prepare(
      `SELECT d.id AS document_id, d.created_at, d.confirmed_at, d.doc_number AS reference,
              d.doc_type, d.status, d.branch_id,
              di.quantity, di.price, di.cost, COALESCE(c.name, s.name) AS party_name
       FROM document_items di
       JOIN documents d ON d.id = di.document_id
       LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
       LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
       WHERE di.product_id = ? AND d.status = 'confirmed'
       ORDER BY d.confirmed_at DESC LIMIT ?`,
    )
    .all(productId, cap)
    .map((r) => {
      const how = {
        purchase_invoice: ['purchase', r.quantity, 'Received from supplier'],
        sales_invoice: ['invoice', -r.quantity, 'Invoiced to customer'],
        sales_return: ['refund', r.quantity, 'Returned by customer'],
        purchase_return: ['returned', -r.quantity, 'Sent back to supplier'],
      }[r.doc_type] || ['adjustment', 0, r.doc_type];
      return {
        at: r.confirmed_at || r.created_at,
        kind: how[0],
        quantity: how[1],
        price: r.price,
        cost: r.cost,
        reference: r.reference,
        documentId: r.document_id,
        who: r.party_name,
        branch: branchName(r.branch_id),
        detail: how[2],
      };
    });

  const adjustments = db
    .prepare(
      `SELECT a.created_at, a.delta, a.resulting_stock, a.reason, a.note, a.branch_id, u.name AS user_name
       FROM stock_adjustments a
       LEFT JOIN users u ON u.id = a.user_id
       WHERE a.product_id = ?
       ORDER BY a.created_at DESC LIMIT ?`,
    )
    .all(productId, cap)
    // Movements a document or a sale already explains would otherwise appear
    // twice: a document's carry its number in the note, and a register sale
    // or refund is written with that reason — the sale rows above already
    // say what left and on which receipt.
    .filter((r) => !['sale', 'refund'].includes(r.reason) && !/^(PI|SI|SO|QT|SR|PR)-\d+$/.test(r.note || ''))
    .map((r) => ({
      at: r.created_at,
      kind: 'adjustment',
      quantity: r.delta,
      stockAfter: r.resulting_stock,
      reference: null,
      who: r.user_name,
      branch: branchName(r.branch_id),
      detail: r.note || r.reason.replace(/_/g, ' '),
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

  return [...sales, ...documents, ...adjustments, ...costs]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, cap);
}
