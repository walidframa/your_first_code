/**
 * Does the shelf add up?
 *
 * Every movement in this app goes through lib/stock.js, and most of them leave
 * a line in `stock_adjustments` saying so. That makes a few things checkable
 * from the records alone, and this is where they are checked:
 *
 *   - the company total on a product (`products.stock`) is a mirror of its
 *     shelves and must equal their sum;
 *   - a serialised product's shelf is the number of handsets booked in and
 *     still sellable at that branch — nothing else;
 *   - a shelf cannot be below zero, and a closed branch should not be holding
 *     anything;
 *   - a card sold from a wallet, or a service, has no shelf at all;
 *   - a CSV import that set *every* product it named to nought is the mark of
 *     a file with no stock column, read as "zero of everything" — which this
 *     app did until the import was corrected. Each such run is listed, with
 *     what it removed, so it can be put back.
 *
 * The first two are mechanical and `repairStock` simply recomputes them. The
 * import runs are put back one run at a time, on request, because somebody
 * has to look at the date and say "yes, that was the price list". Negative
 * shelves and stock at closed branches are reported and left: a count below
 * zero is a thing somebody has to go and look at, not a number to round up.
 *
 * What this cannot do is recover a count that was overwritten with no record —
 * the product form used to write its stock box back on every save without a
 * word in the history. Those shelves have to be counted again.
 */
import { db, transaction } from '../db.js';
import { clearStockEverywhere, mainBranchId, moveStock, setStock, stockAt } from './stock.js';
import { AVAILABLE_STATUSES } from './units.js';
import { setSetting } from './settings.js';
import { historyGaps, isSettlement, ledgerSince, shelfVerdict } from './shelfLedger.js';

const branchNames = () => new Map(db.prepare('SELECT id, name FROM branches').all().map((b) => [b.id, b.name]));

const logMovement = (productId, userId, delta, resulting, reason, note, branchId) =>
  db
    .prepare(
      `INSERT INTO stock_adjustments (product_id, user_id, delta, resulting_stock, reason, note, branch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(productId, userId, delta, resulting, reason, note, branchId);

/** Products whose company total is not the sum of their shelves. */
export function mirrorDrift() {
  return db
    .prepare(
      `SELECT p.id AS product_id, p.name, p.sku, p.stock AS mirror,
              COALESCE((SELECT SUM(s.stock) FROM branch_stock s WHERE s.product_id = p.id), 0) AS shelves
         FROM products p
        WHERE p.wallet_id IS NULL AND p.is_service = 0
          AND p.stock <> COALESCE((SELECT SUM(s.stock) FROM branch_stock s WHERE s.product_id = p.id), 0)
        ORDER BY p.name`,
    )
    .all();
}

/**
 * Serialised products whose shelf disagrees with the handsets on it.
 *
 * Counted the way `syncStockFromUnits` counts: sellable statuses only, a
 * handset with no branch belonging to the main shop.
 */
export function unitDrift() {
  const main = mainBranchId();
  const names = branchNames();
  const placeholders = AVAILABLE_STATUSES.map(() => '?').join(', ');
  const handsetsAt = db.prepare(
    `SELECT COALESCE(branch_id, ?) AS branch_id, COUNT(*) AS n
       FROM product_units
      WHERE product_id = ? AND status IN (${placeholders})
      GROUP BY COALESCE(branch_id, ?)`,
  );
  const shelvesOf = db.prepare('SELECT branch_id, stock FROM branch_stock WHERE product_id = ?');

  const out = [];
  for (const p of db.prepare('SELECT id, name, sku FROM products WHERE tracks_units = 1 ORDER BY name').all()) {
    const handsets = new Map(handsetsAt.all(main, p.id, ...AVAILABLE_STATUSES, main).map((r) => [r.branch_id, r.n]));
    const shelves = new Map(shelvesOf.all(p.id).map((r) => [r.branch_id, r.stock]));
    const wrong = [];
    for (const branchId of new Set([...handsets.keys(), ...shelves.keys()])) {
      const shelf = shelves.get(branchId) ?? 0;
      const n = handsets.get(branchId) ?? 0;
      if (shelf !== n) {
        wrong.push({ branch_id: branchId, branch_name: names.get(branchId) ?? null, shelf, handsets: n });
      }
    }
    if (wrong.length) out.push({ product_id: p.id, name: p.name, sku: p.sku, branches: wrong });
  }
  return out;
}

/** Shelves below zero — a number nobody can act on, reported by name. */
export function negativeShelves() {
  return db
    .prepare(
      `SELECT p.id AS product_id, p.name, p.sku, s.branch_id, b.name AS branch_name, s.stock
         FROM branch_stock s
         JOIN products p ON p.id = s.product_id
         JOIN branches b ON b.id = s.branch_id
        WHERE s.stock < 0
        ORDER BY p.name, b.name`,
    )
    .all();
}

/** Stock still counted at a branch that has closed. */
export function stockAtClosedBranches() {
  return db
    .prepare(
      `SELECT p.id AS product_id, p.name, p.sku, s.branch_id, b.name AS branch_name, s.stock
         FROM branch_stock s
         JOIN products p ON p.id = s.product_id
         JOIN branches b ON b.id = s.branch_id
        WHERE b.active = 0 AND s.stock <> 0
        ORDER BY b.name, p.name`,
    )
    .all();
}

/** Counts on things that have no shelf: cards sold from a wallet, and services. */
export function noShelfStock() {
  return db
    .prepare(
      `SELECT p.id AS product_id, p.name, p.sku, p.stock AS mirror,
              COALESCE((SELECT SUM(s.stock) FROM branch_stock s WHERE s.product_id = p.id), 0) AS shelves,
              CASE WHEN p.wallet_id IS NOT NULL THEN 'wallet' ELSE 'service' END AS why
         FROM products p
        WHERE (p.wallet_id IS NOT NULL OR p.is_service = 1)
          AND (p.stock <> 0 OR EXISTS (SELECT 1 FROM branch_stock s WHERE s.product_id = p.id AND s.stock <> 0))
        ORDER BY p.name`,
    )
    .all();
}

const RESTORED_NOTE = 'Restored after a CSV import zeroed it';

/** The adjustment ids that a restore has already put back. */
function restoredIds() {
  const ids = new Set();
  for (const r of db
    .prepare(`SELECT note FROM stock_adjustments WHERE note LIKE ?`)
    .all(`${RESTORED_NOTE} (#%`)) {
    const m = /\(#(\d+)\)$/.exec(r.note || '');
    if (m) ids.add(Number(m[1]));
  }
  return ids;
}

/**
 * Has somebody counted this shelf since?
 *
 * A later count — on the form, by another import, or as a correction made by
 * hand — means the figure the zeroing left behind has already been dealt
 * with, and putting the old quantity back on top of it would overstate the
 * shelf by exactly what was restored. Movements a document or a sale made are
 * not counts: their notes carry the document's number.
 */
const recountedSince = db.prepare(
  `SELECT 1 FROM stock_adjustments
    WHERE product_id = ? AND COALESCE(branch_id, -1) = COALESCE(?, -1) AND id > ?
      AND (
        note IN ('Set by CSV import', 'Set on the product form')
        OR (
          reason = 'count_correction'
          AND (note IS NULL OR note NOT GLOB '*[A-Z][A-Z]-[0-9][0-9][0-9][0-9]*')
          AND COALESCE(note, '') NOT LIKE 'Shelf switched%'
          AND COALESCE(note, '') NOT LIKE 'Switched to IMEI%'
          AND COALESCE(note, '') NOT LIKE 'Recounted from%'
          AND COALESCE(note, '') NOT LIKE 'Restored after%'
        )
      )
    LIMIT 1`,
);

/**
 * Imports that set every product they touched to nought.
 *
 * The adjustments one import wrote arrive within seconds of each other, from
 * one person at one branch. They are grouped on that, with two minutes' grace
 * for a long file, and a group is listed only when *everything* in it went to
 * zero — a file that carried a real stock column leaves a mix of figures, and
 * one that carried none leaves nothing but noughts.
 */
export function zeroingImports() {
  const names = branchNames();
  const restored = restoredIds();
  const rows = db
    .prepare(
      `SELECT a.id, a.product_id, a.user_id, a.branch_id, a.delta, a.resulting_stock, a.created_at,
              p.name, p.sku, p.tracks_units, p.wallet_id, p.is_service, u.name AS user_name
         FROM stock_adjustments a
         LEFT JOIN products p ON p.id = a.product_id
         LEFT JOIN users u ON u.id = a.user_id
        WHERE a.note = 'Set by CSV import'
        ORDER BY a.created_at, a.id`,
    )
    .all();

  const runs = [];
  let run = null;
  for (const r of rows) {
    const t = Date.parse(`${String(r.created_at).replace(' ', 'T')}Z`);
    if (!run || run.user_id !== r.user_id || run.branch_id !== r.branch_id || t - run.lastAt > 120_000) {
      run = { id: r.id, user_id: r.user_id, user_name: r.user_name, branch_id: r.branch_id, at: r.created_at, lastAt: t, rows: [] };
      runs.push(run);
    }
    run.lastAt = t;
    run.rows.push(r);
  }

  return runs
    .filter((g) => g.rows.every((r) => r.resulting_stock === 0 && r.delta < 0))
    .map((g) => {
      const detailed = g.rows.map((r) => {
        let skip = null;
        if (!r.name) skip = 'the product no longer exists';
        else if (r.tracks_units) skip = 'counted from handsets now';
        else if (r.wallet_id || r.is_service) skip = 'has no shelf now';
        else if (recountedSince.get(r.product_id, r.branch_id, r.id)) skip = 'counted again since';
        return {
          id: r.id,
          product_id: r.product_id,
          name: r.name,
          sku: r.sku,
          removed: -r.delta,
          restored: restored.has(r.id),
          skip,
        };
      });
      const waiting = detailed.filter((r) => !r.restored && !r.skip);
      return {
        id: g.id,
        at: g.at,
        user_name: g.user_name,
        branch_id: g.branch_id,
        branch_name: names.get(g.branch_id) ?? null,
        products: detailed.length,
        units: detailed.reduce((sum, r) => sum + r.removed, 0),
        restorable: waiting.length,
        restorableUnits: waiting.reduce((sum, r) => sum + r.removed, 0),
        restored: detailed.filter((r) => r.restored).length,
        skipped: detailed.filter((r) => r.skip && !r.restored).length,
        rows: detailed,
      };
    });
}

/** The whole report, for the Housekeeping screen. */
export function stockCheck() {
  const mirror = mirrorDrift();
  const units = unitDrift();
  const negative = negativeShelves();
  const closed = stockAtClosedBranches();
  const noShelf = noShelfStock();
  const imports = zeroingImports();
  const windows = ledgerGaps();
  const history = historyGaps();
  /*
   * One shelf, one line. The finer check pins a difference to a window
   * between two lines; the whole-history check says how much since the last
   * count. Where both name the same shelf the window goes onto the history
   * line, so the owner reads one finding rather than the same shelf twice.
   */
  const covered = new Set(history.map((h) => `${h.product_id}:${h.branch_id}`));
  for (const h of history) {
    h.windows = windows
      .filter((g) => g.product_id === h.product_id && g.branch_id === h.branch_id)
      .map((g) => ({ from: g.from, to: g.to, difference: g.difference }));
  }
  const gaps = windows.filter((g) => !covered.has(`${g.product_id}:${g.branch_id}`));
  return {
    mirror,
    units,
    negative,
    closed,
    noShelf,
    imports,
    gaps,
    history,
    ledgerSince: ledgerSince(),
    clean:
      mirror.length === 0 &&
      units.length === 0 &&
      negative.length === 0 &&
      closed.length === 0 &&
      noShelf.length === 0 &&
      gaps.length === 0 &&
      history.length === 0 &&
      imports.every((i) => i.restorable === 0),
  };
}

/**
 * Put right what the records can put right by themselves.
 *
 * Serialised shelves are recounted from their handsets, counts on things with
 * no shelf are cleared, and the company totals are refreshed from the shelves
 * — in that order, because the first two change shelves and the third reads
 * them. Every shelf that moves is logged, so the history says it happened.
 */
export function repairStock(userId = null, { note = 'Recounted from the handsets booked in' } = {}) {
  return transaction(() => {
    const units = unitDrift();
    for (const p of units) {
      for (const b of p.branches) {
        setStock({ branchId: b.branch_id, productId: p.product_id, stock: b.handsets });
        logMovement(p.product_id, userId, b.handsets - b.shelf, b.handsets, 'count_correction', note, b.branch_id);
      }
    }

    const noShelf = noShelfStock();
    for (const p of noShelf) {
      clearStockEverywhere(p.product_id);
      logMovement(
        p.product_id,
        userId,
        -p.shelves,
        0,
        'count_correction',
        p.why === 'wallet' ? 'Cleared — sold from a wallet, no shelf' : 'Cleared — a service has no shelf',
        null,
      );
    }

    const mirror = mirrorDrift();
    const refresh = db.prepare('UPDATE products SET stock = ? WHERE id = ?');
    for (const p of mirror) refresh.run(p.shelves, p.product_id);

    return { units: units.length, noShelf: noShelf.length, mirror: mirror.length };
  })();
}

/* ------------------------------------------------------------- the ledger */

/**
 * Since when the history has been complete.
 *
 * Every movement a shelf can make is now written into `stock_adjustments`
 * with the figure the shelf stood at afterwards — sales and refunds at the
 * register included, which until this build left no line at all. From that
 * moment on the rows at one shelf chain: each one's resulting figure is the
 * previous one's plus its own delta, and the last one's is what the shelf
 * says now. A break in the chain is a change nobody recorded.
 *
 * Before that moment the chain is full of holes by construction (every sale
 * is one), so the check starts here. Set once, at the first start of a build
 * that writes the sales, and never moved.
 */
export { ledgerSince, historyGaps };

export function startLedger() {
  if (ledgerSince()) return ledgerSince();
  const now = db.prepare("SELECT datetime('now') AS now").get().now;
  setSetting('stock_ledger_since', now, null);
  return now;
}

/**
 * Shelves that changed with nothing recorded.
 *
 * Loose products only: a serialised shelf is recounted from its handsets, and
 * `unitDrift` is the check for those. For every other product, at every
 * branch, the rows since `ledgerSince` are walked oldest first:
 *
 *   - two rows in a row must agree — the later one's `resulting_stock` is the
 *     earlier one's plus the later one's `delta`; anything else means the
 *     shelf moved between them by a difference nobody wrote down;
 *   - the last row must agree with the shelf as it stands now.
 *
 * A row written by `acceptLedgerGap` ends the matter: somebody has counted,
 * corrected and said "yes, that is what happened", so nothing before it is
 * reported again. The list is what is still unexplained, each entry with the
 * window it happened in and the size of it, so the shelf can be counted.
 */
export function ledgerGaps() {
  const since = ledgerSince();
  if (!since) return [];
  const main = mainBranchId();
  const names = branchNames();

  const rows = db
    .prepare(
      `SELECT a.id, a.product_id, COALESCE(a.branch_id, ?) AS branch_id, a.delta, a.resulting_stock,
              a.reason, a.note, a.created_at, p.name, p.sku
         FROM stock_adjustments a
         JOIN products p ON p.id = a.product_id
        WHERE a.created_at >= ?
          AND p.tracks_units = 0 AND p.wallet_id IS NULL AND p.is_service = 0
        ORDER BY a.product_id, COALESCE(a.branch_id, ?), a.created_at, a.id`,
    )
    .all(main, since, main);

  const out = [];
  let group = null;
  let prev = null;
  let found = [];

  const finish = () => {
    if (!group) return;
    const shelf = stockAt(group.branch_id, group.product_id);
    if (prev && shelf !== prev.resulting_stock) {
      found.push({ from: prev.created_at, to: null, difference: shelf - prev.resulting_stock });
    }
    for (const gap of found) {
      out.push({
        id: `${group.product_id}:${group.branch_id}:${gap.from}`,
        product_id: group.product_id,
        name: group.name,
        sku: group.sku,
        branch_id: group.branch_id,
        branch_name: names.get(group.branch_id) ?? null,
        shelf,
        ...gap,
      });
    }
  };

  for (const row of rows) {
    if (!group || group.product_id !== row.product_id || group.branch_id !== row.branch_id) {
      finish();
      group = row;
      prev = null;
      found = [];
    }
    if (isSettlement(row.reason, row.note)) {
      /* Everything before this was looked at: counted, set, or accepted. */
      found = [];
    } else if (prev && row.resulting_stock !== prev.resulting_stock + row.delta) {
      found.push({
        from: prev.created_at,
        to: row.created_at,
        difference: row.resulting_stock - row.delta - prev.resulting_stock,
      });
    }
    prev = row;
  }
  finish();

  return out.sort((a, b) => a.name.localeCompare(b.name) || a.branch_id - b.branch_id || String(a.from).localeCompare(String(b.from)));
}

/**
 * Say that a shelf's unexplained difference has been looked at.
 *
 * Writes a line that moves nothing — delta nought, the shelf as it stands —
 * and names the difference it closes, so the history shows that somebody
 * counted and decided rather than that the figure quietly became right. The
 * next check starts from here for this shelf.
 */
export function acceptLedgerGap({ productId, branchId, userId = null, note = null }) {
  const branch = branchId ?? mainBranchId();
  /*
   * The whole of what the written history cannot explain since the last
   * settlement — which includes whatever the finer check pinned to a window.
   * Failing that, the windows alone.
   */
  const whole = shelfVerdict(productId).find((v) => (v.branch_id ?? mainBranchId()) === Number(branch));
  const open = ledgerGaps().filter((g) => g.product_id === Number(productId) && g.branch_id === Number(branch));
  if (!(whole && whole.unexplained !== 0) && open.length === 0) throw new Error('Nothing is unexplained on that shelf');
  const total = whole && whole.unexplained !== 0 ? whole.unexplained : open.reduce((sum, g) => sum + g.difference, 0);
  const shelf = stockAt(branch, productId);
  const said = String(note ?? '').trim();
  logMovement(
    productId,
    userId,
    0,
    shelf,
    'reconciled',
    `${total > 0 ? '+' : ''}${total} with nothing recorded, accepted at ${shelf}${said ? ` — ${said}` : ''}`,
    branch,
  );
  return { productId: Number(productId), branchId: branch, accepted: total, shelf };
}

/**
 * Put back what one zeroing import took off.
 *
 * Each product goes back up by exactly what that import's adjustment took
 * off, at the branch it took it off, and is logged against the adjustment it
 * reverses so it cannot be put back twice. A product counted since is left
 * alone and named in the result — see recountedSince.
 */
export function restoreImportRun(runId, userId = null) {
  const run = zeroingImports().find((g) => g.id === Number(runId));
  if (!run) throw new Error('That import is not on the list — it may have been put back already');

  return transaction(() => {
    let restored = 0;
    let units = 0;
    const skipped = [];
    for (const r of run.rows) {
      if (r.restored) continue;
      if (r.skip) {
        skipped.push({ name: r.name || `product ${r.product_id}`, why: r.skip });
        continue;
      }
      const resulting = moveStock({ branchId: run.branch_id, productId: r.product_id, delta: r.removed });
      logMovement(r.product_id, userId, r.removed, resulting, 'count_correction', `${RESTORED_NOTE} (#${r.id})`, run.branch_id);
      restored += 1;
      units += r.removed;
    }
    return { restored, units, skipped };
  })();
}

/**
 * At startup: the two mechanical checks, quietly.
 *
 * A mirror that has drifted or a serialised shelf that disagrees with its
 * handsets is wrong by construction, whatever caused it, and the register
 * should not open on a wrong number because nobody had pressed a button on the
 * Housekeeping screen yet. Cheap — one pass over the serialised products and
 * one query for the totals — and a no-op when everything adds up.
 */
export function healStockAtStartup() {
  const units = unitDrift();
  if (units.length) {
    transaction(() => {
      for (const p of units) {
        for (const b of p.branches) {
          setStock({ branchId: b.branch_id, productId: p.product_id, stock: b.handsets });
          logMovement(
            p.product_id,
            null,
            b.handsets - b.shelf,
            b.handsets,
            'count_correction',
            'Recounted from the handsets booked in',
            b.branch_id,
          );
        }
      }
    })();
  }
  const mirror = mirrorDrift();
  if (mirror.length) {
    const refresh = db.prepare('UPDATE products SET stock = ? WHERE id = ?');
    transaction(() => {
      for (const p of mirror) refresh.run(p.shelves, p.product_id);
    })();
  }
  return { units: units.length, mirror: mirror.length };
}
