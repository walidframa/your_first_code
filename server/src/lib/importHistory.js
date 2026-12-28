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
import { db } from '../db.js';
import { mainBranchId } from './stock.js';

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
          p.name, p.sku, u.name AS user_name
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

/** One file with its lines, or null if no such file was imported at that branch. */
export function importRun(runId, branchId = null) {
  const run = runsAt(branchId).find((r) => r.id === Number(runId));
  if (!run) return null;
  return {
    ...summary(run, branchNames()),
    lines: run.rows.map((r) => ({
      id: r.id,
      product_id: r.product_id,
      name: r.name,
      sku: r.sku,
      /* The product was deleted since; the line still says what the file did. */
      gone: !r.name,
      kind: r.note.startsWith('Opening') ? 'opening' : 'set',
      delta: r.delta,
      resulting_stock: r.resulting_stock,
    })),
  };
}
