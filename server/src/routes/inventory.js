import { Router } from 'express';
import { db, transaction, ADJUSTMENT_REASONS } from '../db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { branchParams, branchScope } from '../lib/branchScope.js';
import { moveStock, stockAt, stockMap, stockByBranchMap } from '../lib/stock.js';
import { repairStock, restoreImportRun, stockCheck, acceptLedgerGap } from '../lib/stockAudit.js';
import {
  applyCount,
  cancelCount,
  countDetail,
  listCounts,
  recordLine,
  scopeSize,
  startCount,
} from '../lib/stockCounts.js';

const router = Router();

/*
 * Does the shelf add up? See lib/stockAudit.js. The check is a read; the two
 * repairs change shelves and are logged like any other correction.
 */
router.get('/check', requireAuth, requirePermission('inventory'), (req, res) => {
  res.json(stockCheck());
});

router.post('/check/repair', requireAuth, requirePermission('inventory'), (req, res) => {
  try {
    res.json(repairStock(req.user.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/check/accept-gap', requireAuth, requirePermission('inventory'), (req, res) => {
  try {
    res.json(
      acceptLedgerGap({
        productId: Number(req.body?.productId),
        branchId: req.body?.branchId ? Number(req.body.branchId) : req.branchId,
        userId: req.user.id,
        note: req.body?.note ?? null,
      }),
    );
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/check/restore-import', requireAuth, requirePermission('inventory'), (req, res) => {
  try {
    res.json(restoreImportRun(req.body?.runId, req.user.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/reasons', requireAuth, (req, res) => {
  res.json({ reasons: ADJUSTMENT_REASONS });
});

/** Inventory overview: stock levels with derived status and value on hand. */
router.get('/', requireAuth, requirePermission('inventory'), (req, res) => {
  /*
   * The shelf being counted is **this branch's**.
   *
   * `products.stock` is the company-wide mirror — what is owned altogether,
   * kept for the questions that really are company-wide. Reading it here was
   * the bug: a shop with two branches saw one number on both screens, so goods
   * imported at one counter appeared to be sitting at the other as well, and
   * "what do I need to order" was being answered with stock nobody at that
   * counter could sell. The register has always asked per branch; this screen
   * now asks the same question.
   *
   * `branch=all` is the owner deliberately looking at the whole company, and
   * that is the one case where the mirror is the right figure.
   */
  const branchId = branchScope(req);
  const here = branchId === null ? null : stockMap(branchId);
  /* The whole company, but branch by branch — a sum hides where the stock is. */
  const byBranch = branchId === null ? stockByBranchMap() : null;

  const products = db
    .prepare(
      `SELECT p.*, c.name AS category_name
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       /* Cards are sold from a wallet, not off a shelf. Listing them here would
          add a screenful of permanent "out of stock" to the one screen whose
          job is to show what genuinely needs reordering. */
       WHERE p.active = 1 AND p.wallet_id IS NULL`,
    )
    .all()
    .map((p) => ({
      ...p,
      /*
       * Kept alongside, because the first thing this fix does is make one
       * branch's screen go empty. "None here, six at the other shop" is the
       * answer that stops a needless order; a bare zero is not.
       */
      total_stock: p.stock,
      stock: here ? (here.get(p.id) ?? 0) : p.stock,
      ...(byBranch ? { stock_by_branch: byBranch.get(p.id) || [] } : {}),
    }))
    /* Sorted on the branch's own figure — what needs reordering here, first. */
    .sort(
      (a, b) =>
        Number(b.stock <= b.reorder_point) - Number(a.stock <= a.reorder_point) ||
        a.stock - b.stock ||
        a.name.localeCompare(b.name),
    );

  const totals = products.reduce(
    (acc, p) => {
      acc.units += p.stock;
      acc.retailValue += p.stock * p.price;
      acc.costValue += p.stock * p.cost;
      if (p.stock <= 0) acc.outOfStock += 1;
      else if (p.stock <= p.reorder_point) acc.lowStock += 1;
      return acc;
    },
    { units: 0, retailValue: 0, costValue: 0, outOfStock: 0, lowStock: 0 },
  );

  res.json({
    products,
    totals: {
      ...totals,
      retailValue: Math.round(totals.retailValue * 100) / 100,
      costValue: Math.round(totals.costValue * 100) / 100,
      skuCount: products.length,
    },
  });
});

/** Recent stock movements across all products. */
router.get('/movements', requireAuth, requirePermission('inventory'), (req, res) => {
  const { productId, limit } = req.query;
  const max = Math.min(Number(limit) || 100, 500);

  /*
   * A correction was made by somebody standing at one counter, with the goods
   * in their hand. Listing the other branch's alongside it turns the history of
   * this shelf into a history of two, and the running figure beside each line
   * stops making sense.
   */
  const branch = branchParams(req);

  const rows = productId
    ? db
        .prepare(
          `SELECT a.*, p.name AS product_name, p.sku, u.name AS user_name
           FROM stock_adjustments a
           JOIN products p ON p.id = a.product_id
           LEFT JOIN users u ON u.id = a.user_id
           WHERE a.product_id = ? AND (? IS NULL OR a.branch_id = ?)
           ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
        )
        .all(productId, ...branch, max)
    : db
        .prepare(
          `SELECT a.*, p.name AS product_name, p.sku, u.name AS user_name
           FROM stock_adjustments a
           JOIN products p ON p.id = a.product_id
           LEFT JOIN users u ON u.id = a.user_id
           WHERE (? IS NULL OR a.branch_id = ?)
           ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
        )
        .all(...branch, max);

  res.json({ movements: rows });
});

/** Apply a stock adjustment and record it in the ledger. */
router.post('/adjust', requireAuth, requirePermission('inventory'), (req, res) => {
  const { productId, delta, setTo, reason, note } = req.body || {};

  /*
   * Either a movement or a counted figure. "Set to 12" used to arrive as a
   * delta the browser worked out from the number it was showing — which, with
   * the stock picker on another branch or on the whole company, was not this
   * shelf's number, so the shelf landed somewhere other than twelve. The count
   * comes through as the count, and the difference is worked out here against
   * the shelf it is actually being applied to.
   */
  const counted = setTo !== undefined && setTo !== null ? Number(setTo) : null;
  const requested = counted === null ? Number(delta) : null;
  if (counted !== null && (!Number.isInteger(counted) || counted < 0)) {
    return res.status(400).json({ error: 'setTo must be a whole number of zero or more' });
  }
  if (counted === null && (!Number.isInteger(requested) || requested === 0)) {
    return res.status(400).json({ error: 'delta must be a non-zero integer' });
  }
  if (!ADJUSTMENT_REASONS.includes(reason)) {
    return res.status(400).json({ error: `reason must be one of: ${ADJUSTMENT_REASONS.join(', ')}` });
  }

  try {
    const result = transaction(() => {
      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
      if (!product) throw new Error('Product not found');
      if (product.wallet_id) {
        throw new Error(`${product.name} is sold from a wallet — top the wallet up instead`);
      }
      if (product.tracks_units) {
        throw new Error(`${product.name} is counted from the handsets booked in — book one in or scrap one instead`);
      }

      /*
       * Counted at one counter. A correction is somebody standing in front of a
       * shelf with the goods in their hand, so it can only ever mean the shelf
       * they are standing at.
       */
      const here = stockAt(req.branchId, product.id);
      const change = counted === null ? requested : counted - here;
      if (change === 0) throw new Error(`${product.name} is already at ${here} here — nothing to change`);
      const resulting = here + change;
      if (resulting < 0) {
        throw new Error(`Adjustment would take ${product.name} below zero at this branch (stock ${here})`);
      }

      moveStock({ branchId: req.branchId, productId: product.id, delta: change });
      db.prepare(
        `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(product.id, req.user.id, change, resulting, reason, note || null, req.branchId);

      return resulting;
    })();

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
    res.json({ product, resultingStock: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/*
 * Stock counts — see lib/stockCounts.js.
 *
 * A count belongs to the branch it was started at. The list follows the stock
 * picker (one branch, or the whole company for whoever may see it); starting
 * one is always "here", because a shelf is a physical thing in one shop.
 */
router.get('/counts', requireAuth, requirePermission('inventory'), (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  res.json({ counts: listCounts({ branchId: branchScope(req), status }) });
});

/** How many products a scope would cover — shown on the start dialog before anything is created. */
router.get('/counts/scope', requireAuth, requirePermission('inventory'), (req, res) => {
  const categoryId = req.query.categoryId ? Number(req.query.categoryId) : null;
  res.json({ products: scopeSize({ categoryId, query: req.query.query ?? null }) });
});

router.post('/counts', requireAuth, requirePermission('inventory'), (req, res) => {
  const { name, categoryId, query } = req.body || {};
  try {
    const count = startCount({
      branchId: req.branchId,
      userId: req.user.id,
      name,
      categoryId: categoryId ? Number(categoryId) : null,
      query,
    });
    res.status(201).json({ count });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/counts/:id', requireAuth, requirePermission('inventory'), (req, res) => {
  const detail = countDetail(Number(req.params.id));
  if (!detail) return res.status(404).json({ error: 'That count is not on record' });
  res.json(detail);
});

/** Write down one product's count. `counted` null takes the line away again. */
router.put('/counts/:id/lines', requireAuth, requirePermission('inventory'), (req, res) => {
  const { productId, counted, imeis, note } = req.body || {};
  if (!productId) return res.status(400).json({ error: 'productId is required' });
  try {
    const item = recordLine(
      Number(req.params.id),
      { productId: Number(productId), counted: counted === undefined ? null : counted, imeis, note },
      req.user.id,
    );
    res.json({ item });
  } catch (err) {
    const code = /not on record|not in this count/.test(err.message) ? 404 : 400;
    res.status(code).json({ error: err.message });
  }
});

router.post('/counts/:id/apply', requireAuth, requirePermission('inventory'), (req, res) => {
  try {
    res.json(applyCount(Number(req.params.id), req.user.id, { note: req.body?.note }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/counts/:id/cancel', requireAuth, requirePermission('inventory'), (req, res) => {
  try {
    res.json({ count: cancelCount(Number(req.params.id), req.user.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
