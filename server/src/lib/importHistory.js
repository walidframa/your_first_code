/**
 * The files that set stock, file by file.
 *
 * An import writes one stock line per product it touched, and nothing that
 * says "these lines were one file". What it does leave is enough: the lines
 * of one file land within seconds of each other, from one person, at one
 * branch. Group on that and the files come back, newest first, each with the
 * shelves it set. The same grouping serves Housekeeping's check for an
 * import that set everything to nought, so the two can never disagree about
 * where one file ends and the next begins.
 */
import { db, transaction } from '../db.js';
import { mainBranchId, moveStock, stockAt } from './stock.js';
import { logStockMovement } from './stockLog.js';
import { isSettlement } from './shelfLedger.js';

/** The notes an import leaves on a shelf. Matched exactly, elsewhere too. */
export const IMPORT_NOTES = ['Set by CSV import', 'Opening stock from CSV import'];

/** A file's lines are written in one go; a longer silence means another file. */
const FILE_GAP_MS = 10_000;

/**
 * Rows, in time order, into runs. A new run starts when the person or the
 * branch changes, or when more than `gapMs` passed since the previous row.
 * The run's id is its first row's, which is how Housekeeping names one to
 * put back.
 */
export function groupRuns(rows, gapMs) {
  const runs = [];
  let run = null;
  for (const r of rows) {
    const t = Date.parse(`${String(r.created_at).replace(' ', 'T')}Z`);
    if (!run || run.user_id !== r.user_id || run.branch_id !== r.branch_id || t - run.lastAt > gapMs) {
      run = {
        id: r.id,
        user_id: r.user_id,
        user_name: r.user_name,
        branch_id: r.branch_id,
        at: r.created_at,
        lastAt: t,
        rows: [],
      };
      runs.push(run);
    }
    run.lastAt = t;
    run.rows.push(r);
  }
  return runs;
}

/*
 * A line written before there were branches names none; it belongs to the
 * main one, as everything that names no branch does.
 */
const linesOf = db.prepare(
  `SELECT a.id, a.product_id, a.user_id, COALESCE(a.branch_id, ?) AS branch_id,
          a.delta, a.resulting_stock, a.created_at, a.note,
          p.name, p.sku, p.tracks_units, p.wallet_id, p.is_service, u.name AS user_name
     FROM stock_adjustments a
     LEFT JOIN products p ON p.id = a.product_id
     LEFT JOIN users u ON u.id = a.user_id
    WHERE a.note IN ('Set by CSV import', 'Opening stock from CSV import')
      AND (? IS NULL OR COALESCE(a.branch_id, ?) = ?)
    ORDER BY a.created_at, a.id`,
);

function branchNames() {
  return new Map(db.prepare('SELECT id, name FROM branches').all().map((b) => [b.id, b.name]));
}

function runsAt(branchId) {
  const mainId = mainBranchId();
  return groupRuns(linesOf.all(mainId, branchId, mainId, branchId), FILE_GAP_MS);
}

function summary(run, names) {
  const created = run.rows.filter((r) => r.note.startsWith('Opening')).length;
  return {
    id: run.id,
    at: run.at,
    user_name: run.user_name,
    branch_id: run.branch_id,
    branch_name: names.get(run.branch_id) ?? null,
    products: run.rows.length,
    created,
    set: run.rows.length - created,
    added: run.rows.reduce((sum, r) => sum + Math.max(0, r.delta), 0),
    removed: run.rows.reduce((sum, r) => sum + Math.max(0, -r.delta), 0),
    zeroed: run.rows.filter((r) => r.resulting_stock === 0).length,
  };
}

/**
 * Every file that set stock at a branch, newest first. `branchId` null means
 * the whole company — the owner's view, with the branch named on each file.
 */
export function importRuns(branchId = null) {
  const names = branchNames();
  return runsAt(branchId)
    .map((run) => summary(run, names))
    .reverse();
}

/*
 * The line a later "these came from Main" wrote at the source, found by the
 * import line it answers for. The marker rides at the end of the note, as the
 * restore's does, so no column is needed to remember what has been done.
 */
const movedFor = db.prepare(
  `SELECT branch_id, delta, created_at FROM stock_adjustments
    WHERE reason = 'transfer' AND note LIKE ?
    ORDER BY id DESC LIMIT 1`,
);
const movedMarker = (lineId) => movedFor.get(`%(#${lineId})`) || null;

/** One file with its lines, or null if no such file was imported at that branch. */
export function importRun(runId, branchId = null) {
  const run = runsAt(branchId).find((r) => r.id === Number(runId));
  if (!run) return null;
  const names = branchNames();
  const lines = run.rows.map((r) => {
    const moved = movedMarker(r.id);
    return {
      id: r.id,
      product_id: r.product_id,
      name: r.name,
      sku: r.sku,
      /* The product was deleted since; the line still says what the file did. */
      gone: !r.name,
      kind: r.note.startsWith('Opening') ? 'opening' : 'set',
      at: r.created_at,
      delta: r.delta,
      resulting_stock: r.resulting_stock,
      moved: moved && { branch_id: moved.branch_id, branch_name: names.get(moved.branch_id) ?? null, units: -moved.delta, at: moved.created_at },
    };
  });
  const movedLines = lines.filter((l) => l.moved);
  return {
    ...summary(run, names),
    lines,
    /* Where the goods were later said to have come from, if anybody said. */
    moved: movedLines.length
      ? {
          branch_id: movedLines[0].moved.branch_id,
          branch_name: movedLines[0].moved.branch_name,
          units: movedLines.reduce((sum, l) => sum + l.moved.units, 0),
          lines: movedLines.length,
          at: movedLines.map((l) => l.moved.at).sort().at(-1),
        }
      : null,
  };
}

/*
 * The first count (or set, or accepted figure) of a shelf after a given line.
 * Times are kept to the second, so a line written in the same second is told
 * apart by its id, which only ever grows.
 */
const after = db.prepare(
  `SELECT reason, note, created_at FROM stock_adjustments
    WHERE product_id = ? AND COALESCE(branch_id, ?) = ?
      AND (created_at > ? OR (created_at = ? AND id > ?))
    ORDER BY created_at, id`,
);
function settledSince(productId, branchId, line) {
  const mainId = mainBranchId();
  return (
    after.all(productId, mainId, branchId, line.at, line.at, line.id).find((r) => isSettlement(r.reason, r.note)) || null
  );
}

const dayOf = (at) =>
  new Date(`${String(at).replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * What saying "the goods in this file came from that shop" would do, line by
 * line, before anybody presses the button.
 *
 * An import sets a shelf without taking from anywhere. When the goods had in
 * fact been carried over from another shop, that shop's record is too high by
 * exactly what the file put down, and stays so until somebody counts it. This
 * takes it off — only what the file added, only what the source record still
 * holds, and never from a shelf counted since, because a count already
 * includes what had left.
 */
export function moveFromPreview(runId, scopeBranchId, fromBranchId) {
  const run = importRun(runId, scopeBranchId);
  if (!run) return null;
  const from = db.prepare('SELECT id, name, active FROM branches WHERE id = ?').get(Number(fromBranchId));
  if (!from || !from.active) throw new Error('No such branch to take the goods from');
  if (from.id === run.branch_id) throw new Error('That is the shop the file was imported at; the goods came from somewhere else');

  const flags = db.prepare('SELECT tracks_units, wallet_id, is_service FROM products WHERE id = ?');
  const lines = run.lines.map((l) => {
    const quantity = Math.max(0, l.delta);
    const p = flags.get(l.product_id);
    let skip = null;
    let take = 0;
    let sourceStock = null;
    if (l.gone) skip = 'the product no longer exists';
    else if (quantity === 0) skip = 'the file put nothing on the shelf';
    else if (p?.tracks_units) skip = 'handsets move by their number, not as a quantity';
    else if (p?.wallet_id || p?.is_service) skip = 'has no shelf';
    else if (l.moved) skip = `already taken off ${l.moved.branch_name ?? 'the other shop'} on ${dayOf(l.moved.at)}`;
    else {
      const counted = settledSince(l.product_id, from.id, { at: l.at, id: l.id });
      if (counted) skip = `counted at ${from.name} on ${dayOf(counted.created_at)}, which already includes what left`;
      else {
        sourceStock = stockAt(from.id, l.product_id);
        take = Math.min(quantity, sourceStock);
        if (take === 0) skip = `${from.name}’s record has none to take`;
      }
    }
    return { ...l, quantity, source_stock: sourceStock, take, short: !skip && take < quantity, skip };
  });
  return {
    run: { id: run.id, at: run.at, branch_id: run.branch_id, branch_name: run.branch_name },
    from: { id: from.id, name: from.name },
    lines,
    units: lines.reduce((sum, l) => sum + l.take, 0),
    moving: lines.filter((l) => !l.skip).length,
    skipped: lines.filter((l) => l.skip).length,
  };
}

/** Do it: the source record goes down by what the preview said, with a transfer line saying why. */
export function moveFromApply(runId, scopeBranchId, fromBranchId, userId = null) {
  const plan = moveFromPreview(runId, scopeBranchId, fromBranchId);
  if (!plan) return null;
  if (!plan.moving) throw new Error('Nothing left to take: every line is skipped');
  return transaction(() => {
    let units = 0;
    for (const l of plan.lines) {
      if (l.skip) continue;
      const resulting = moveStock({ branchId: plan.from.id, productId: l.product_id, delta: -l.take });
      logStockMovement({
        productId: l.product_id,
        userId,
        delta: -l.take,
        resulting,
        reason: 'transfer',
        note: `Sent to ${plan.run.branch_name ?? 'the other shop'} · the file imported there on ${dayOf(plan.run.at)} (#${l.id})`,
        branchId: plan.from.id,
      });
      units += l.take;
    }
    return { moved: plan.moving, units, skipped: plan.lines.filter((l) => l.skip).map((l) => ({ name: l.name, why: l.skip })) };
  })();
}
