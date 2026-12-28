/**
 * One shelf's story, added up.
 *
 * The question behind every stock complaint is the same one: "the app says
 * thirty-two, I count twenty-three — which of you is wrong?" The history
 * screen listed what had happened and left the arithmetic to the reader, and
 * the reader, reasonably, did not do it. Worse, the list was assembled from
 * three tables that overlap: a delivery was on it once as the document and
 * again as the stock row the document wrote, an invoice edited from five to
 * seven was on it as seven *and* as "+5, −7", and a register sale with one
 * brought back was on it as the sale alone. Adding that list up gave the
 * wrong answer, which is a worse place to be than not adding it up at all.
 *
 * So the movements are gathered here, once each, in one shape, from the one
 * table that is written whenever a shelf actually moves — stock_adjustments
 * — with the register's older sales taken from the receipts, because until
 * the ledger began (stockAudit.startLedger) the register wrote none. Then
 * the shelf is worked back from today's figure, line by line, which gives
 * every line the figure after it and the oldest line a figure before it.
 * That last figure is the verdict. Nought means the record is explained by
 * what was written; anything else is stock that came or went with nothing
 * written down, and it is named as that — on the product, and in the stock
 * check across the whole shop — rather than left for a count to find and a
 * shop to argue about.
 *
 * A count, a "set to", or an accepted difference is a settlement: the shelf
 * was looked at and a figure declared, so the lines before it no longer owe
 * the figure after it anything. The working-back restarts from each one, and
 * the difference that matters is the one since the latest.
 */
import { db } from '../db.js';
import { mainBranchId } from './stock.js';

/** When the register started writing its sales into the stock history. */
export function ledgerSince() {
  return db.prepare("SELECT value FROM settings WHERE key = 'stock_ledger_since'").get()?.value ?? null;
}

/* A row whose note is exactly a document number was written by that document's confirmation. */
const DOC_NOTE = /^(PI|SI|SO|QT|SR|PR)-\d+$/;
const EDIT_NOTE = /^Edited ((?:PI|SI|SR|PR)-\d+)$/;
const CANCEL_NOTE = /^Cancelled ((?:PI|SI|SR|PR)-\d+)/;
/* Anything a document wrote — its confirmation, an edit, a cancellation, a pack part moved for it. */
const DOC_RELATED = /^(Edited |Cancelled )?(PI|SI|SO|QT|SR|PR)-\d+( · |$)/;

/**
 * Does this row declare the shelf rather than move it? A count, a "set to",
 * an accepted difference — see the top of the file. Documents borrow the
 * count_correction reason for what they take off a shelf, and an invoice is
 * no count, so they are told apart by the note they carry.
 */
export function isSettlement(reason, note) {
  if (reason === 'reconciled') return true;
  return reason === 'count_correction' && !DOC_RELATED.test(String(note || ''));
}
/* Products with a shelf that is a count of things: not handsets, cards or services. */
export const LOOSE = 'p.tracks_units = 0 AND p.wallet_id IS NULL AND p.is_service = 0';

const receipt = (note) => {
  const [number, ...rest] = String(note || '').split(' · ');
  return { number, tail: rest.join(' · ') || null };
};

/**
 * Every movement written for one product — or for every loose product at
 * once, for the stock check — one row each, oldest first.
 *
 * Each row: product_id, branch_id, at, delta, kind, detail, resulting (the
 * figure the row itself recorded, when it did), settles, and what it points
 * at — orderNumber / orderId, docNumber — for the screen to decorate.
 */
export function movementRows({ productId = null, looseOnly = false } = {}) {
  const main = mainBranchId();
  const since = ledgerSince();
  const one = productId != null;
  const where = one ? 'a.product_id = ?' : looseOnly ? LOOSE : '1 = 1';
  const args = one ? [productId] : [];

  const rows = [];
  /*
   * What the register has written back since the ledger began, by receipt and
   * product — taken off a receipt's own returned count below, so a return the
   * ledger saw is not shown a second time from the receipt.
   */
  const recordedBack = new Map();

  const adjustments = db
    .prepare(
      `SELECT a.id, a.product_id, COALESCE(a.branch_id, ?) AS branch_id, a.delta, a.resulting_stock,
              a.reason, a.note, a.created_at, a.user_id
         FROM stock_adjustments a JOIN products p ON p.id = a.product_id
        WHERE ${where}
        ORDER BY a.created_at, a.id`,
    )
    .all(main, ...args);

  for (const a of adjustments) {
    const row = {
      product_id: a.product_id,
      branch_id: a.branch_id,
      at: a.created_at,
      delta: Number(a.delta) || 0,
      resulting: typeof a.resulting_stock === 'number' ? a.resulting_stock : null,
      reason: a.reason,
      note: a.note,
      userId: a.user_id,
      settles: isSettlement(a.reason, a.note),
      kind: 'adjustment',
      /* A "(#123)" at the end of a note is a marker for the books, not for the reader. */
      detail: (a.note || String(a.reason || '').replace(/_/g, ' ')).replace(/ \(#\d+\)$/, ''),
    };
    const note = a.note || '';
    if (a.reason === 'sale' || a.reason === 'refund') {
      const { number, tail } = receipt(note);
      row.orderNumber = number;
      if (a.reason === 'sale') {
        row.kind = 'sale';
        if (tail === 'return undone') {
          row.detail = 'Return undone';
          recordedBack.set(`${number}|${a.product_id}`, (recordedBack.get(`${number}|${a.product_id}`) || 0) + row.delta);
        } else {
          row.detail = tail ? `Sold at the register · in ${tail}` : 'Sold at the register';
        }
      } else {
        row.kind = 'refund';
        row.detail = tail ? 'Returned at the register' : 'Refunded';
        recordedBack.set(`${number}|${a.product_id}`, (recordedBack.get(`${number}|${a.product_id}`) || 0) + row.delta);
      }
    } else if (DOC_NOTE.test(note)) {
      row.kind = 'document';
      row.docNumber = note;
    } else if (EDIT_NOTE.test(note)) {
      row.kind = 'edit';
      row.docNumber = note.match(EDIT_NOTE)[1];
      row.detail = `${row.docNumber} edited`;
    } else if (CANCEL_NOTE.test(note)) {
      row.kind = 'cancel';
      row.docNumber = note.match(CANCEL_NOTE)[1];
      row.detail = `${row.docNumber} cancelled`;
    } else if (a.reason === 'count_correction') {
      row.kind = 'count';
      row.detail = a.note || 'Count correction';
    } else if (a.reason === 'reconciled') {
      row.kind = 'accepted';
    } else if (a.reason === 'transfer') {
      row.kind = 'transfer';
    }
    rows.push(row);
  }

  /*
   * The register before the ledger: its sales are on the receipts and nowhere
   * else. Once the ledger began every sale and return wrote its own row above,
   * so receipts from then on are not read again.
   */
  const whereItems = one ? 'oi.product_id = ?' : looseOnly ? LOOSE : 'oi.product_id IS NOT NULL';
  const items = db
    .prepare(
      `SELECT oi.id, oi.product_id, COALESCE(o.branch_id, ?) AS branch_id, oi.quantity,
              COALESCE(oi.returned_qty, 0) AS returned_qty, o.id AS order_id, o.order_number, o.status,
              o.created_at, o.cashier_id
              ${one ? `, (SELECT MIN(m.created_at) FROM cash_movements m WHERE m.order_id = o.id AND m.kind = 'refund') AS refunded_at` : ''}
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN products p ON p.id = oi.product_id
        WHERE ${whereItems} AND (? IS NULL OR o.created_at < ?)
        ORDER BY o.created_at, oi.id`,
    )
    .all(main, ...args, since, since);

  for (const it of items) {
    const quantity = Number(it.quantity) || 0;
    if (!quantity) continue;
    const base = {
      product_id: it.product_id,
      branch_id: it.branch_id,
      orderNumber: it.order_number,
      orderId: it.order_id,
      userId: it.cashier_id,
      resulting: null,
      settles: false,
    };
    rows.push({ ...base, at: it.created_at, delta: -quantity, kind: 'sale', detail: 'Sold at the register' });
    /*
     * What came back. A voided sale brought everything back whether or not the
     * lines were marked at the time; a line return marked the line. Less what
     * the ledger has since written for this receipt, which is already a row.
     */
    const came = it.status === 'refunded' ? quantity : Number(it.returned_qty) || 0;
    const back = came - (recordedBack.get(`${it.order_number}|${it.product_id}`) || 0);
    if (back > 0) {
      rows.push({
        ...base,
        at: it.refunded_at || it.created_at,
        delta: back,
        kind: 'refund',
        detail: it.status === 'refunded' ? 'Refunded' : 'Returned at the register',
        /* The receipt does not say when a line came back; the sale's own time stands in. */
        undated: !it.refunded_at,
      });
    }
  }

  /* Oldest first; rows written in the same second keep the order they were written in. */
  rows.sort((x, y) => String(x.at).localeCompare(String(y.at)));
  rows.forEach((r, i) => {
    r.seq = i;
  });
  return rows;
}

/**
 * An edit that reversed the old lines and applied the new wrote two rows per
 * product — "+5" then "−7" — which is one thing that happened: two more went
 * out. Said once, with the net, and not at all when the edit left the
 * quantity alone.
 */
export function netEdits(rows) {
  const out = [];
  const seen = new Map();
  for (const r of rows) {
    if (r.kind !== 'edit') {
      out.push(r);
      continue;
    }
    const key = `${r.product_id}|${r.branch_id}|${r.docNumber}|${r.at}`;
    const prior = seen.get(key);
    if (prior) {
      prior.delta += r.delta;
      prior.resulting = r.resulting;
    } else {
      const copy = { ...r };
      seen.set(key, copy);
      out.push(copy);
    }
  }
  return out.filter((r) => r.kind !== 'edit' || r.delta !== 0);
}

/**
 * Work one product's shelves back from today, line by line.
 *
 * Rows are one product's, oldest first, and are given `after`: the figure the
 * shelf stood at once the line had happened. Returns one entry per branch:
 * the shelf, the unexplained difference since the latest settlement (or since
 * the beginning when there is none), and which settlement that was.
 */
export function workBack(rows, shelves) {
  const byBranch = new Map();
  for (const r of rows) {
    if (!byBranch.has(r.branch_id)) byBranch.set(r.branch_id, []);
    byBranch.get(r.branch_id).push(r);
  }
  for (const b of shelves.keys()) if (!byBranch.has(b)) byBranch.set(b, []);

  const out = [];
  for (const [branch_id, list] of byBranch) {
    const shelf = Number(shelves.get(branch_id)) || 0;
    let running = shelf;
    let settled = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (r.settles && r.resulting !== null) {
        /* A count shows the figure it declared; what the newer lines imply
           instead is the difference, reported once rather than smeared over
           every older line. */
        if (!settled) settled = { row: r, gap: running - r.resulting };
        r.after = r.resulting;
        running = r.resulting;
      } else {
        r.after = running;
      }
      running -= r.delta;
    }
    const gap = settled ? settled.gap : running;
    out.push({
      branch_id,
      shelf,
      unexplained: gap,
      expected: shelf - gap,
      /* What the shelf stood at once the unexplained change had happened. */
      after_gap: (settled ? settled.row.resulting : 0) + gap,
      since: settled ? settled.row.at : null,
      since_seq: settled ? settled.row.seq : null,
      settled_by: settled ? settled.row.detail : null,
      lines: list.length,
    });
  }
  return out;
}

/** The shelves one product has, anywhere, as a Map branch → stock. */
export function shelvesOf(productId) {
  return new Map(
    db
      .prepare('SELECT branch_id, stock FROM branch_stock WHERE product_id = ?')
      .all(productId)
      .map((r) => [r.branch_id, Number(r.stock) || 0]),
  );
}

/**
 * The verdict for one product: its shelves with what each cannot explain.
 */
export function shelfVerdict(productId) {
  const rows = netEdits(movementRows({ productId }));
  return workBack(rows, shelvesOf(productId));
}

/**
 * Every loose shelf in the shop whose written history does not add up to the
 * figure on record, with the size of the difference.
 */
export function historyGaps() {
  const main = mainBranchId();
  const rows = netEdits(movementRows({ looseOnly: true }));
  const byProduct = new Map();
  for (const r of rows) {
    if (!byProduct.has(r.product_id)) byProduct.set(r.product_id, []);
    byProduct.get(r.product_id).push(r);
  }
  const shelves = new Map();
  for (const s of db
    .prepare(
      `SELECT s.product_id, s.branch_id, s.stock FROM branch_stock s JOIN products p ON p.id = s.product_id
        WHERE ${LOOSE} AND s.stock != 0`,
    )
    .all()) {
    if (!shelves.has(s.product_id)) shelves.set(s.product_id, new Map());
    shelves.get(s.product_id).set(s.branch_id, Number(s.stock) || 0);
  }
  const products = new Map(
    db.prepare(`SELECT p.id, p.name, p.sku FROM products p WHERE ${LOOSE}`).all().map((p) => [p.id, p]),
  );
  const names = new Map(db.prepare('SELECT id, name FROM branches').all().map((b) => [b.id, b.name]));

  const out = [];
  const ids = new Set([...byProduct.keys(), ...shelves.keys()]);
  for (const id of ids) {
    const product = products.get(id);
    if (!product) continue;
    const verdict = workBack(byProduct.get(id) || [], shelves.get(id) || new Map());
    for (const v of verdict) {
      if (v.unexplained === 0) continue;
      out.push({
        id: `${id}:${v.branch_id}`,
        product_id: id,
        name: product.name,
        sku: product.sku,
        branch_id: v.branch_id ?? main,
        branch_name: names.get(v.branch_id ?? main) ?? null,
        shelf: v.shelf,
        expected: v.expected,
        difference: v.unexplained,
        since: v.since,
        settled_by: v.settled_by,
      });
    }
  }
  return out.sort(
    (a, b) => Math.abs(b.difference) - Math.abs(a.difference) || a.name.localeCompare(b.name) || a.branch_id - b.branch_id,
  );
}
