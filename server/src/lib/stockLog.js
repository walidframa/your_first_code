/**
 * One line in a shelf's history.
 *
 * `stock_adjustments` started life as the record of hand corrections and grew
 * into the place every movement is written down — deliveries, transfers,
 * parts fitted to repairs, counts. The one thing missing from it was the
 * commonest movement of all: a sale at the register, and the refund that
 * undoes one. So a product's history at one branch read "received 10,
 * corrected to 7" with nothing between, and a shopkeeper asking why the main
 * branch said seven could not see the three sales that made it so.
 *
 * Every writer goes through here so the row always carries the shelf it
 * landed on and the figure that shelf stood at afterwards. The two together
 * are what make the history a ledger that can be checked — see
 * `ledgerGaps` in stockAudit.js.
 */
import { db } from '../db.js';
import { resolveBranch, stockAt } from './stock.js';

const write = db.prepare(
  `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);

/**
 * Record that `delta` of a product moved at a branch.
 *
 * `resulting` is read from the shelf when it is not given, which is right for
 * every caller that has just moved the stock through lib/stock.js. The branch
 * is resolved rather than stored as null: a null branch reads as "nobody's"
 * on every list, and the main shop is what null has always meant.
 */
export function logStockMovement({ productId, userId = null, delta, resulting, reason, note = null, branchId = null }) {
  const branch = resolveBranch(branchId);
  const after = resulting === undefined ? stockAt(branch, productId) : resulting;
  write.run(productId, userId ?? null, Math.round(Number(delta) || 0), after, reason, note, branch);
}
