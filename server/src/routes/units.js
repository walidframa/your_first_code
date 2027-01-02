import { Router } from 'express';
import { db, transaction } from '../db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { warehouseBranchId } from '../lib/branches.js';
import { can } from '../lib/permissions.js';
import {
  UNIT_CONDITIONS,
  UNIT_STATUSES,
  findByImei,
  isAvailable,
  normaliseImei,
  findHandset,
  receiveUnits,
  recostAllUnits,
  recostSoldUnitLine,
  syncStockFromUnits,
  unitsFor,
} from '../lib/units.js';

const router = Router();

router.get('/meta', requireAuth, (req, res) => {
  res.json({ conditions: UNIT_CONDITIONS, statuses: UNIT_STATUSES });
});

/**
 * Counter lookup by IMEI.
 *
 * Someone walks in with a phone and a complaint. This answers "did we sell it,
 * when, and to whom" from the number on the box, which is the only thing they
 * reliably have. Any signed-in user can ask — refusing a cashier the ability to
 * check a warranty would defeat the point.
 */
router.get('/lookup', requireAuth, (req, res) => {
  const imei = normaliseImei(req.query.imei);
  if (!imei) return res.status(400).json({ error: 'Give an IMEI or serial number to look up' });

  const unit = findByImei(imei);
  if (!unit) return res.status(404).json({ error: `Nothing in the shop's records for ${imei}` });

  res.json({ unit, available: isAvailable(unit.status) });
});

/** Every unit of a product, for the stock list and the sale picker. */
/**
 * Where is this handset — the one question with one answer. See
 * lib/units.js. Not found is a 404 that says so in words a counter can read.
 */
router.get('/find', requireAuth, (req, res) => {
  const found = findHandset(req.query.imei, { branchId: req.branchId ?? null });
  if (!found) {
    const shown = normaliseImei(req.query.imei) || 'that number';
    return res.status(404).json({ error: `Nothing in the shop's records for ${shown}` });
  }
  res.json(found);
});

router.get('/product/:productId', requireAuth, (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.productId);
  if (!product) return res.status(404).json({ error: 'Product not found' });

  const { status } = req.query;
  if (status && !UNIT_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${UNIT_STATUSES.join(', ')}` });
  }

  /*
   * `?branch=here` is "the ones on this shop's shelf", for anything that is
   * about to move a physical handset — see unitsFor. Everything else still
   * gets the company's whole history of the product, which is what a warranty
   * question needs.
   */
  const onDocument = Number(req.query.onDocument) || null;
  const shelf =
    req.query.branch === 'here'
      ? req.branchId
      : // `?branch=warehouse` is the warehouse's shelf, for a transfer pulled
        // from it while standing at the shop. No warehouse means no handsets.
        req.query.branch === 'warehouse'
          ? (warehouseBranchId() ?? -1)
          : // A branch by id, for a transfer the owner sends out of a shop they
            // are not standing at — the same people who may see every shelf.
            /^\d+$/.test(String(req.query.branch ?? '')) && can(req.user, 'branches')
            ? Number(req.query.branch)
            : null;
  const units = unitsFor(product.id, status || null, shelf, onDocument);
  res.json({
    product,
    units,
    available: units.filter((u) => isAvailable(u.status)).length,
  });
});

/** Book handsets in against a product. */
router.post('/product/:productId', requireAuth, requirePermission('inventory'), (req, res) => {
  const { units, documentId = null } = req.body || {};
  try {
    /*
     * On the shelf of the shop booking them in.
     *
     * It used to leave the branch off, and `receiveUnits` falls back to the
     * main shop — so a second branch booking in a delivery of phones put them
     * on the *other* shop's shelf. Its own stock never moved, and any transfer
     * of one was refused with "is not at Saida", which is the same complaint
     * that brought all this up.
     */
    const result = transaction(() =>
      receiveUnits(req.params.productId, units, { documentId, branchId: req.branchId }),
    )();
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Every handset of this product to one cost — the shelf, and the sold ones
 * too when asked, with the sales they left on recosted. See recostAllUnits.
 */
router.post('/product/:productId/recost', requireAuth, requirePermission('inventory'), (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.productId);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  const { cost = product.cost, includeSold = false } = req.body || {};
  if (!Number.isFinite(Number(cost)) || Number(cost) < 0) {
    return res.status(400).json({ error: 'A cost is a number, zero or more' });
  }
  try {
    const result = transaction(() => recostAllUnits(product.id, cost, { includeSold: Boolean(includeSold) }))();
    res.json({ cost: Number(cost), ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** Correct a unit's condition, cost or note. */
router.patch('/:id', requireAuth, requirePermission('inventory'), (req, res) => {
  const unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(req.params.id);
  if (!unit) return res.status(404).json({ error: 'Unit not found' });

  const { condition = unit.condition, cost = unit.cost, note = unit.note, status = unit.status } = req.body || {};

  if (!UNIT_CONDITIONS.includes(condition)) {
    return res.status(400).json({ error: `condition must be one of: ${UNIT_CONDITIONS.join(', ')}` });
  }
  if (!UNIT_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${UNIT_STATUSES.join(', ')}` });
  }
  if (Number(cost) < 0) return res.status(400).json({ error: 'A unit cannot cost less than nothing' });

  /*
   * Selling is what a sale does, not what an edit does. Letting this endpoint
   * write 'sold' would mark a handset gone with no order behind it, and the
   * next stock count would be wrong with nothing to explain it.
   */
  if (status === 'sold' && unit.status !== 'sold') {
    return res.status(400).json({ error: 'A unit is marked sold by selling it, not by editing it' });
  }
  if (unit.status === 'sold' && status !== 'sold') {
    return res.status(400).json({ error: 'Refund the order to bring this unit back' });
  }
  // Sent back to the supplier by a purchase return, and brought back by
  // cancelling it: a document's doing, not an edit's.
  if (status === 'sent_back' && unit.status !== 'sent_back') {
    return res.status(400).json({ error: 'A handset goes back to the supplier on a purchase return, not by editing it' });
  }
  if (unit.status === 'sent_back' && status !== 'sent_back') {
    return res.status(400).json({ error: 'Cancel the purchase return to bring this unit back' });
  }

  try {
    let linesRecosted = 0;
    transaction(() => {
      db.prepare(
        'UPDATE product_units SET condition = ?, cost = ?, note = ?, status = ? WHERE id = ?',
      ).run(condition, Number(cost) || 0, note || null, status, unit.id);
      syncStockFromUnits(unit.product_id);
      /*
       * A sold handset's cost corrected after the fact: the sale it left on
       * copied the old figure, and its profit is wrong by the same slip.
       */
      if (unit.status === 'sold' && Number(cost) !== Number(unit.cost)) {
        linesRecosted = recostSoldUnitLine(db.prepare('SELECT * FROM product_units WHERE id = ?').get(unit.id));
      }
    })();
    res.json({
      unit: db.prepare('SELECT * FROM product_units WHERE id = ?').get(unit.id),
      lines_recosted: linesRecosted,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Remove a unit booked in by mistake.
 *
 * Only one that never left: a sold handset is part of a sale's history, and
 * deleting it would leave the order pointing at nothing.
 */
router.delete('/:id', requireAuth, requirePermission('inventory'), (req, res) => {
  const unit = db.prepare('SELECT * FROM product_units WHERE id = ?').get(req.params.id);
  if (!unit) return res.status(404).json({ error: 'Unit not found' });
  if (unit.sold_order_id || unit.status === 'sold') {
    return res.status(400).json({ error: 'This unit has been sold — refund the order instead' });
  }

  transaction(() => {
    db.prepare('DELETE FROM product_units WHERE id = ?').run(unit.id);
    syncStockFromUnits(unit.product_id);
  })();
  res.json({ ok: true });
});

export default router;
