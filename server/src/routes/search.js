import { Router } from 'express';
import { db } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { can } from '../lib/permissions.js';
import { branchParams } from '../lib/branchScope.js';

/**
 * Find anything by typing some of what it is called.
 *
 * One box on the dashboard that answers "where is…" for a product, a customer,
 * a supplier, a paper, a sale or a repair in one go, rather than a visit to
 * each screen with the same word typed into each. The screens themselves are
 * matched on the client, where their names and translations live; this is
 * the half that needs the database.
 *
 * Each kind is behind the same permission as the screen it lands on, so the
 * list never names something the person then cannot open. Products are the
 * exception: anybody at the counter may ask "do we have…", as on Check an
 * item, and the client sends them there if the catalogue is not theirs.
 *
 * A query is words, and every word has to be on the row somewhere — the same
 * rule as every other search in the app (see client lib/search.js): "sam 20"
 * finds the Samsung A20 charger.
 */
const router = Router();

const LIMIT = 6;

const words = (q) =>
  String(q ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);

/* `%` and `_` typed by the person are letters to find, not wildcards. */
const like = (word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * The WHERE clause: every word in at least one of the expressions. Each
 * expression names where a `?` goes with `{}`, so a subquery can take part.
 */
function where(exprs, ws) {
  const sql = ws.map(() => `(${exprs.map((e) => e.replace('{}', "? ESCAPE '\\'")).join(' OR ')})`).join(' AND ');
  const params = ws.flatMap((w) => exprs.map(() => like(w)));
  return { sql, params };
}

function products(ws, q) {
  const { sql, params } = where(
    [
      'p.name LIKE {}',
      'p.sku LIKE {}',
      'p.barcode LIKE {}',
      'p.supplier LIKE {}',
      'c.name LIKE {}',
      'EXISTS (SELECT 1 FROM product_barcodes b WHERE b.product_id = p.id AND b.barcode LIKE {})',
    ],
    ws,
  );
  return db
    .prepare(
      `SELECT p.id, p.name, p.sku, p.barcode, p.price, p.active, c.name AS category_name
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       WHERE ${sql}
       ORDER BY p.active DESC, (p.name LIKE ? ESCAPE '\\') DESC, p.name
       LIMIT ${LIMIT}`,
    )
    .all(...params, like(q).slice(1));
}

function parties(table, ws, q) {
  const { sql, params } = where(['name LIKE {}', 'phone LIKE {}', 'email LIKE {}'], ws);
  return db
    .prepare(
      `SELECT id, name, phone, active FROM ${table}
       WHERE ${sql}
       ORDER BY active DESC, (name LIKE ? ESCAPE '\\') DESC, name
       LIMIT ${LIMIT}`,
    )
    .all(...params, like(q).slice(1));
}

function documents(ws) {
  const { sql, params } = where(['d.doc_number LIKE {}', 'c.name LIKE {}', 's.name LIKE {}'], ws);
  return db
    .prepare(
      `SELECT d.id, d.doc_number, d.doc_type, d.status, d.issue_date, d.total,
              COALESCE(c.name, s.name) AS party_name
       FROM documents d
       LEFT JOIN customers c ON c.id = d.party_id AND d.party_type = 'customer'
       LEFT JOIN suppliers s ON s.id = d.party_id AND d.party_type = 'supplier'
       WHERE ${sql}
       ORDER BY d.id DESC
       LIMIT ${LIMIT}`,
    )
    .all(...params);
}

function orders(ws, req) {
  const { sql, params } = where(
    ['o.order_number LIKE {}', 'c.name LIKE {}', 'o.buyer_name LIKE {}', 'o.buyer_phone LIKE {}'],
    ws,
  );
  return db
    .prepare(
      `SELECT o.id, o.order_number, o.total, o.status, o.created_at,
              COALESCE(c.name, o.buyer_name) AS customer_name
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ${sql} AND (? IS NULL OR o.branch_id = ?)
       ORDER BY o.id DESC
       LIMIT ${LIMIT}`,
    )
    .all(...params, ...branchParams(req));
}

function repairs(ws, req) {
  const { sql, params } = where(
    ['r.ticket_number LIKE {}', 'r.customer_name LIKE {}', 'r.customer_phone LIKE {}', 'r.device LIKE {}', 'r.imei LIKE {}'],
    ws,
  );
  return db
    .prepare(
      `SELECT r.id, r.ticket_number, r.customer_name, r.device, r.status, r.created_at
       FROM repair_tickets r
       WHERE ${sql} AND (? IS NULL OR r.branch_id = ?)
       ORDER BY r.id DESC
       LIMIT ${LIMIT}`,
    )
    .all(...params, ...branchParams(req));
}

router.get('/', requireAuth, (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const ws = words(q);
  if (ws.length === 0) return res.json({ q, products: [] });

  const out = { q, products: products(ws, q) };
  if (can(req.user, 'parties')) {
    out.customers = parties('customers', ws, q);
    out.suppliers = parties('suppliers', ws, q);
  }
  if (can(req.user, 'documents')) out.documents = documents(ws);
  if (can(req.user, 'reports')) out.orders = orders(ws, req);
  if (can(req.user, 'repairs')) out.repairs = repairs(ws, req);
  res.json(out);
});

export default router;
