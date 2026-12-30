/**
 * The shops.
 *
 * One company, more than one counter, and a hard line between what they share
 * and what they do not. Shared: the catalogue, prices, barcodes, customers,
 * suppliers, staff accounts, the exchange rate — everything that *describes*
 * something. Not shared: the shelf, the drawer, the day's takings, the profit —
 * everything that *is* something, in one place, belonging to one till.
 *
 * A second branch that meant a second catalogue would be two shops rather than
 * one company: the same phone entered twice, at two prices, with a stock figure
 * that adds up to nothing.
 */
import { db, transaction } from '../db.js';
import { mainBranchId } from './stock.js';

export function listBranches({ activeOnly = false } = {}) {
  return db
    .prepare(
      `SELECT b.*,
              (SELECT COUNT(*) FROM users u WHERE u.branch_id = b.id) AS staff_count,
              (SELECT COALESCE(SUM(s.stock), 0) FROM branch_stock s WHERE s.branch_id = b.id) AS units_on_hand
       FROM branches b
       WHERE (? = 0 OR b.active = 1)
       ORDER BY b.is_main DESC, b.name`,
    )
    .all(activeOnly ? 1 : 0)
    .map((b) => ({ ...b, is_main: !!b.is_main, active: !!b.active, is_warehouse: !!b.is_warehouse }));
}

export function branchById(id) {
  const row = db.prepare('SELECT * FROM branches WHERE id = ?').get(id);
  return row
    ? { ...row, is_main: !!row.is_main, active: !!row.active, is_warehouse: !!row.is_warehouse }
    : null;
}

/**
 * The warehouse, if the company has one: the first open branch marked as one.
 *
 * Null for a shop without a warehouse, which is most shops, and everything
 * that asks treats null as "there is no such shelf to mention".
 */
export function warehouseBranchId() {
  return (
    db.prepare('SELECT id FROM branches WHERE is_warehouse = 1 AND active = 1 ORDER BY id LIMIT 1').get()?.id ??
    null
  );
}

/** Whether this branch is a warehouse: a shelf with no counter. */
export function isWarehouse(branchId) {
  if (!branchId) return false;
  return !!db.prepare('SELECT is_warehouse FROM branches WHERE id = ?').get(branchId)?.is_warehouse;
}

/* Either spelling, from a form or from a script; anything else is "not said". */
function warehouseFlag(changes) {
  const raw = changes.is_warehouse ?? changes.isWarehouse;
  if (raw === undefined) return undefined;
  return raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0;
}

export function createBranch({ name, code = null, phone = null, address = null, ...rest }) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('A branch needs a name');
  const warehouse = warehouseFlag(rest) ?? 0;

  try {
    const info = db
      .prepare('INSERT INTO branches (name, code, phone, address, is_warehouse) VALUES (?, ?, ?, ?, ?)')
      .run(trimmed, code?.trim() || null, phone?.trim() || null, address?.trim() || null, warehouse);
    return branchById(info.lastInsertRowid);
  } catch {
    throw new Error(`There is already a branch called ${trimmed}`);
  }
}

export function updateBranch(id, changes) {
  const branch = branchById(id);
  if (!branch) throw new Error('That branch does not exist');

  const merged = { ...branch, ...changes };
  const name = String(merged.name || '').trim();
  if (!name) throw new Error('A branch needs a name');
  const warehouse = warehouseFlag(changes) ?? (branch.is_warehouse ? 1 : 0);
  /*
   * The main branch is where anything that names no branch belongs — sales
   * included. A warehouse that sells nothing cannot be that place.
   */
  if (warehouse && branch.is_main) {
    throw new Error('The main branch is where the shop sells — mark another branch as the warehouse');
  }

  try {
    db.prepare(
      'UPDATE branches SET name = ?, code = ?, phone = ?, address = ?, area_id = ?, is_warehouse = ? WHERE id = ?',
    ).run(
      name,
      merged.code?.trim() || null,
      merged.phone?.trim() || null,
      merged.address?.trim() || null,
      /*
       * Which area this shop is in, so that everything the till writes here can
       * carry it without anybody ticking a box. An axis that only fills in when
       * somebody remembers is an axis whose report is wrong and looks right.
       */
      merged.area_id ? Number(merged.area_id) : null,
      warehouse,
      id,
    );
  } catch {
    throw new Error(`There is already a branch called ${name}`);
  }
  return branchById(id);
}

/**
 * What stops a branch being closed: things that are physically somewhere.
 *
 * A branch closed with items on its shelf makes those items vanish from every
 * count, and they are still on a shelf. The same for money in an open drawer
 * and a box in a van on its way. Move them out first, which is what a real
 * closure involves anyway.
 */
function refuseWhileBusy(branch) {
  const id = branch.id;
  const onHand =
    db.prepare('SELECT COALESCE(SUM(stock), 0) AS n FROM branch_stock WHERE branch_id = ?').get(id)?.n ?? 0;
  if (onHand > 0) {
    throw new Error(`${branch.name} still holds ${onHand} item${onHand === 1 ? '' : 's'} — transfer them out first`);
  }

  const openTill = db
    .prepare(
      `SELECT 1 FROM cash_sessions s
       JOIN cash_accounts a ON a.id = s.account_id
       WHERE a.branch_id = ? AND s.status = 'open'`,
    )
    .get(id);
  if (openTill) throw new Error(`${branch.name} has a cashbox still open — close it first`);

  const inTransit = db
    .prepare("SELECT 1 FROM stock_transfers WHERE status = 'sent' AND (from_branch_id = ? OR to_branch_id = ?)")
    .get(id, id);
  if (inTransit) throw new Error(`${branch.name} has stock still on its way — receive or cancel it first`);
}

/**
 * Close a branch.
 *
 * Refused while it still holds stock or has an open till — see above. Its row
 * stays, because its sales are the company's history and every one of them
 * points at it; see `deleteBranch` for the one case where the row can go.
 */
export function archiveBranch(id) {
  const branch = branchById(id);
  if (!branch) throw new Error('That branch does not exist');
  if (branch.is_main) throw new Error('The main branch cannot be closed');

  refuseWhileBusy(branch);

  db.prepare('UPDATE branches SET active = 0 WHERE id = ?').run(id);
  return branchById(id);
}

/*
 * Everything that can point at a branch, and what to call it when it does.
 *
 * Singular, plural, and the count. Kept as a list rather than a join so that
 * the refusal can say "12 sales, 3 documents and 1 expense" instead of "it is
 * referenced" — the difference between a person knowing that closing is the
 * right answer and a person wondering what they did wrong.
 *
 * Tills are counted through what was done at them: the till itself is the
 * branch's own furniture and goes with it, but a sitting or a movement
 * recorded at that till is history.
 */
const HISTORY = [
  ['sale', 'sales', 'SELECT COUNT(*) AS n FROM orders WHERE branch_id = ?'],
  ['document', 'documents', 'SELECT COUNT(*) AS n FROM documents WHERE branch_id = ?'],
  ['expense', 'expenses', 'SELECT COUNT(*) AS n FROM expenses WHERE branch_id = ?'],
  /* Hand corrections only: the register's own sale and refund lines are
     counted once already, as sales. */
  [
    'stock correction',
    'stock corrections',
    "SELECT COUNT(*) AS n FROM stock_adjustments WHERE branch_id = ? AND reason NOT IN ('sale', 'refund')",
  ],
  [
    'stock transfer',
    'stock transfers',
    'SELECT COUNT(*) AS n FROM stock_transfers WHERE from_branch_id = ? OR to_branch_id = ?',
  ],
  ['handset', 'handsets', 'SELECT COUNT(*) AS n FROM product_units WHERE branch_id = ?'],
  ['parked sale', 'parked sales', 'SELECT COUNT(*) AS n FROM held_sales WHERE branch_id = ?'],
  ['repair ticket', 'repair tickets', 'SELECT COUNT(*) AS n FROM repair_tickets WHERE branch_id = ?'],
  ['account entry', 'account entries', 'SELECT COUNT(*) AS n FROM account_entries WHERE branch_id = ?'],
  ['wallet movement', 'wallet movements', 'SELECT COUNT(*) AS n FROM wallet_movements WHERE branch_id = ?'],
  ['credit transfer', 'credit transfers', 'SELECT COUNT(*) AS n FROM credit_sends WHERE branch_id = ?'],
  ['instalment plan', 'instalment plans', 'SELECT COUNT(*) AS n FROM installment_plans WHERE branch_id = ?'],
  ['journal entry', 'journal entries', 'SELECT COUNT(*) AS n FROM journal_entries WHERE branch_id = ?'],
  [
    'cashbox sitting',
    'cashbox sittings',
    `SELECT COUNT(*) AS n FROM cash_sessions s JOIN cash_accounts a ON a.id = s.account_id WHERE a.branch_id = ?`,
  ],
  [
    'cash movement',
    'cash movements',
    `SELECT COUNT(*) AS n FROM cash_movements m JOIN cash_accounts a ON a.id = m.account_id WHERE a.branch_id = ?`,
  ],
  [
    'transfer',
    'transfers',
    `SELECT COUNT(*) AS n FROM transfers t JOIN cash_accounts a ON a.id = t.account_id WHERE a.branch_id = ?`,
  ],
];

/** "12 sales, 3 documents and 1 expense" — or null when nothing was. */
export function branchHistory(id) {
  const found = [];
  for (const [one, many, sql] of HISTORY) {
    const params = (sql.match(/\?/g) || []).map(() => id);
    const n = db.prepare(sql).get(...params)?.n ?? 0;
    if (n > 0) found.push(`${n} ${n === 1 ? one : many}`);
  }
  if (found.length === 0) return null;
  if (found.length === 1) return found[0];
  return `${found.slice(0, -1).join(', ')} and ${found.at(-1)}`;
}

/**
 * Delete a branch — only one nothing ever happened at.
 *
 * Closing keeps the row because the row is what every sale, document and
 * expense made there points at: the history says "Saida" because Saida still
 * exists. A branch opened by mistake, or opened and never traded, has no such
 * history, and keeping it closed in the list for ever is clutter with a story
 * nobody needs. So a branch goes when nothing refers to it — and when
 * something does, the refusal says what, so the person knows that closed is
 * the right state for it rather than wondering what they did wrong.
 *
 * From closed, not from open. Closing already asks the physical questions —
 * is the shelf empty, is the drawer counted, is anything in a van — and asking
 * for the row to go is a separate, calmer decision made afterwards.
 */
export function deleteBranch(id) {
  const branch = branchById(id);
  if (!branch) throw new Error('That branch does not exist');
  if (branch.is_main) throw new Error('The main branch cannot be deleted');
  if (branch.active) throw new Error(`Close ${branch.name} first — a branch is deleted from closed, not from open`);

  // Reopened and restocked since, with the list not refreshed: the same guard.
  refuseWhileBusy(branch);

  const staff =
    (db.prepare('SELECT COUNT(*) AS n FROM users WHERE branch_id = ?').get(id)?.n ?? 0) +
    (db.prepare('SELECT COUNT(*) AS n FROM employees WHERE branch_id = ?').get(id)?.n ?? 0);
  if (staff > 0) {
    throw new Error(
      `${staff === 1 ? 'Somebody still works' : `${staff} people still work`} at ${branch.name} — move them to another branch first`,
    );
  }

  const history = branchHistory(id);
  if (history) {
    throw new Error(`${branch.name} has history — ${history} recorded there. Keep it closed instead.`);
  }

  try {
    transaction(() => {
      /* Its shelf rows are all at zero (checked above) and its till has never
         been sat at (counted above): furniture, not history. */
      db.prepare('DELETE FROM branch_stock WHERE branch_id = ?').run(id);
      db.prepare('DELETE FROM cash_accounts WHERE branch_id = ?').run(id);
      db.prepare('DELETE FROM branches WHERE id = ?').run(id);
    })();
  } catch (err) {
    /*
     * The database keeps the last word. A table added after this list that
     * points at branches makes the delete fail rather than leave a sale with
     * no branch — and the person is told to keep it closed, which is right.
     */
    if (/FOREIGN KEY/i.test(err.message)) {
      throw new Error(`Something recorded at ${branch.name} still refers to it. Keep it closed instead.`);
    }
    throw err;
  }
  return branch;
}

export function reopenBranch(id) {
  db.prepare('UPDATE branches SET active = 1 WHERE id = ?').run(id);
  return branchById(id);
}

/**
 * Which branch somebody is working in.
 *
 * Their own, unless they asked for another and are allowed to. A cashier is
 * pinned to their counter: letting them sell from the other shop's shelf by
 * changing a dropdown is how stock goes missing from a branch nobody was
 * standing in. Whoever holds `branches` — in practice the owner — may look at
 * any of them, because somebody has to be able to.
 */
export function branchFor(user, requested = null, { canSwitch = false } = {}) {
  const home = user?.branch_id ?? null;
  const wanted = Number(requested) || null;

  if (!wanted) return home ?? mainBranchId();
  if (wanted === home) return wanted;
  if (!canSwitch) return home ?? mainBranchId();

  const branch = branchById(wanted);
  return branch && branch.active ? wanted : home ?? mainBranchId();
}

/** Put somebody at a branch. Null means the main one. */
export function setUserBranch(userId, branchId) {
  if (branchId !== null && branchId !== undefined && !branchById(branchId)) {
    throw new Error('That branch does not exist');
  }
  db.prepare('UPDATE users SET branch_id = ? WHERE id = ?').run(branchId ?? null, userId);
}

/**
 * Give a new branch its own till.
 *
 * A branch without one cannot take a cash sale at all, and discovering that at
 * the counter on opening morning is the worst possible time. Named after the
 * branch so a list of tills reads as a list of places.
 */
export function ensureBranchTill(branchId) {
  const branch = branchById(branchId);
  if (!branch) return null;

  const existing = db.prepare('SELECT * FROM cash_accounts WHERE branch_id = ?').get(branchId);
  if (existing) return existing;

  return transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO cash_accounts (name, kind, is_default, active, branch_id)
         VALUES (?, 'drawer', 0, 1, ?)`,
      )
      .run(`${branch.name} drawer`, branchId);
    return db.prepare('SELECT * FROM cash_accounts WHERE id = ?').get(info.lastInsertRowid);
  })();
}
