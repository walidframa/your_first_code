/**
 * The shelf has to add up, and every way of changing it has to say so.
 *
 * These tests pin down the fixes made after a shop found products reading
 * "out of stock" with the goods on the shelf, and others reading more than
 * were there. The causes were quiet writes: the product form sending its stock
 * box back on every save, a CSV file with no stock column read as "zero of
 * everything", and a "set to" worked out from a figure that belonged to a
 * different branch. And then the check that finds what is left over.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4623;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let adminToken;
let mainBranch;
let tyre;

async function req(method, route, body, token = adminToken, branch = null) {
  const res = await fetch(BASE + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(branch ? { 'X-Branch-Id': String(branch) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // Some replies carry no body.
  }
  return { status: res.status, json };
}

async function waitForServer(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not become ready in time');
}

/** Straight into the file, for the things the API rightly refuses to do. */
function withDb(fn) {
  const db = new DatabaseSync(path.join(workDir, 'shop.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const product = async (sku, branch = null) =>
  (await req('GET', `/products/lookup?code=${sku}`, null, adminToken, branch)).json.product;

let n = 0;
async function makeProduct(stock, { branch = null, tracksUnits = false } = {}) {
  n += 1;
  const sku = `AUD-${n}`;
  const res = await req(
    'POST',
    '/products',
    { name: `Audited thing ${n}`, sku, price: 10, cost: 6, stock, tracks_units: tracksUnits },
    adminToken,
    branch,
  );
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.product;
}

const adjustmentsFor = (productId, note) =>
  withDb((db) =>
    db
      .prepare('SELECT * FROM stock_adjustments WHERE product_id = ? AND note = ? ORDER BY id')
      .all(productId, note),
  );

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-stock-audit-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'shop.sqlite'),
    JWT_SECRET: 'stock-audit-test-secret-long-enough-for-the-guard',
    PORT: String(PORT),
    NODE_ENV: 'test',
  };

  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);

  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();

  adminToken = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' }, null)).json.token;
  mainBranch = (await req('GET', '/branches')).json.branches.find((b) => b.is_main);
  tyre = (await req('POST', '/branches', { name: 'Tyre', code: 'TYR' })).json.branch;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

/* ------------------------------------------------------- the product form */

test('an opening count typed on the form is on the record', async () => {
  const made = await makeProduct(6);
  assert.equal(made.stock, 6);
  const [opening] = adjustmentsFor(made.id, 'Opening stock, typed on the product form');
  assert.ok(opening, 'the history starts with the opening count');
  assert.equal(opening.delta, 6);
  assert.equal(opening.resulting_stock, 6);
  assert.equal(opening.branch_id, mainBranch.id);
});

test('a save that does not type a new count leaves the shelf alone', async () => {
  const made = await makeProduct(10);

  const sale = await req('POST', '/orders', { items: [{ productId: made.id, quantity: 3 }], paymentMethod: 'card' });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  assert.equal((await product(made.sku)).stock, 7);

  // The form as it is now: nothing about stock when the box was not touched.
  const renamed = await req('PUT', `/products/${made.id}`, { name: 'Renamed, not recounted' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal((await product(made.sku)).stock, 7, 'a rename moves nothing');

  // A figure that matches the shelf is not a count either.
  await req('PUT', `/products/${made.id}`, { price: 11, stock: 7 });
  assert.equal((await product(made.sku)).stock, 7);
  assert.equal(adjustmentsFor(made.id, 'Set on the product form').length, 0, 'nothing to log');

  // A different figure is a count: written, and logged like any correction.
  await req('PUT', `/products/${made.id}`, { stock: 12 });
  assert.equal((await product(made.sku)).stock, 12);
  const [set] = adjustmentsFor(made.id, 'Set on the product form');
  assert.ok(set, 'the count is in the history');
  assert.equal(set.delta, 5);
  assert.equal(set.resulting_stock, 12);
  assert.equal(set.reason, 'count_correction');
});

/* --------------------------------------------------------------- imports */

test('an import with no stock column leaves the shelf alone', async () => {
  const made = await makeProduct(9);

  const noColumn = await req('POST', '/imports/commit', { csv: `name,sku,price\nPriced again,${made.sku},3.5` });
  assert.equal(noColumn.json.updated, 1, JSON.stringify(noColumn.json));
  let after = await product(made.sku);
  assert.equal(after.price, 3.5, 'the price came through');
  assert.equal(after.stock, 9, 'the shelf did not');

  const blankCell = await req('POST', '/imports/commit', { csv: `name,sku,price,stock\nPriced again,${made.sku},3.75,` });
  assert.equal(blankCell.json.updated, 1);
  after = await product(made.sku);
  assert.equal(after.stock, 9, 'an empty cell is no statement about the shelf');
  assert.equal(adjustmentsFor(made.id, 'Set by CSV import').length, 0, 'and nothing was logged as set');

  // A new product the file says nothing about starts at nought, quietly.
  const fresh = await req('POST', '/imports/commit', { csv: 'name,sku,price\nBrand new,AUD-NEW,2' });
  assert.equal(fresh.json.created, 1);
  const created = await product('AUD-NEW');
  assert.equal(created.stock, 0);
  assert.equal(adjustmentsFor(created.id, 'Opening stock from CSV import').length, 0);
});

test('the preview says which rows leave the shelf as it is', async () => {
  const made = await makeProduct(2);
  const res = await req('POST', '/imports/preview', { csv: `name,sku,price\nX,${made.sku},1` });
  assert.equal(res.json.rows[0].data.stock, null, 'null, not nought');
});

/* ------------------------------------------------------------- set to */

test('"set to" is worked out against the shelf it lands on', async () => {
  const made = await makeProduct(5);
  assert.equal((await product(made.sku, tyre.id)).stock, 0, 'none at Tyre yet');

  // Counting Tyre's shelf from a screen whose picker is on Tyre.
  const res = await req(
    'POST',
    `/inventory/adjust?branchId=${tyre.id}`,
    { productId: made.id, setTo: 4, reason: 'count_correction', note: 'Counted at Tyre' },
  );
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.resultingStock, 4);
  assert.equal((await product(made.sku, tyre.id)).stock, 4, 'four at Tyre');
  assert.equal((await product(made.sku, mainBranch.id)).stock, 5, 'still five here');

  const same = await req('POST', '/inventory/adjust', { productId: made.id, setTo: 5, reason: 'count_correction' });
  assert.equal(same.status, 400);
  assert.match(same.json.error, /already at 5/);

  const tracked = await makeProduct(0, { tracksUnits: true });
  const refused = await req('POST', '/inventory/adjust', { productId: tracked.id, delta: 3, reason: 'received' });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /handsets/);
});

/* --------------------------------------------------------------- the check */

test('the check finds a serialised shelf that disagrees with its handsets, and the fix recounts it', async () => {
  const phone = await makeProduct(0, { tracksUnits: true });
  const booked = await req('POST', `/units/product/${phone.id}`, { units: ['111111111111111', '222222222222222'] });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  assert.equal((await product(phone.sku)).stock, 2);

  // Break it the way nothing in the app can: straight into the file.
  withDb((db) => {
    db.prepare('UPDATE branch_stock SET stock = 5 WHERE product_id = ?').run(phone.id);
    db.prepare('UPDATE products SET stock = 9 WHERE id = ?').run(phone.id);
    // A handset booked in before branches existed carries none.
    db.prepare("UPDATE product_units SET branch_id = NULL WHERE imei = '111111111111111'").run();
  });
  assert.equal((await product(phone.sku)).stock, 5, 'the shelf now lies');

  const check = (await req('GET', '/inventory/check')).json;
  assert.equal(check.clean, false);
  const drifted = check.units.find((u) => u.product_id === phone.id);
  assert.ok(drifted, 'the serialised shelf is named');
  assert.deepEqual(
    drifted.branches.map((b) => [b.shelf, b.handsets]),
    [[5, 2]],
    'five on the shelf, two handsets — the one with no branch counted with the main shop',
  );
  assert.ok(check.mirror.some((m) => m.product_id === phone.id && m.mirror === 9 && m.shelves === 5));

  const fixed = await req('POST', '/inventory/check/repair');
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.equal(fixed.json.units, 1);

  const afterwards = await product(phone.sku);
  assert.equal(afterwards.stock, 2, 'recounted from the handsets, both of them');
  assert.equal(afterwards.total_stock, 2, 'and the company total follows');
  const [log] = adjustmentsFor(phone.id, 'Recounted from the handsets booked in');
  assert.ok(log, 'the recount is in the history');
  assert.equal(log.delta, -3);

  const again = (await req('GET', '/inventory/check')).json;
  assert.ok(!again.units.some((u) => u.product_id === phone.id));
  assert.ok(!again.mirror.some((m) => m.product_id === phone.id));
});

test('a shelf below zero is reported and left for somebody to look at', async () => {
  const made = await makeProduct(3);
  withDb((db) => db.prepare('UPDATE branch_stock SET stock = -2 WHERE product_id = ?').run(made.id));

  const check = (await req('GET', '/inventory/check')).json;
  const row = check.negative.find((r) => r.product_id === made.id);
  assert.ok(row, 'named');
  assert.equal(row.stock, -2);
  assert.equal(row.branch_name, mainBranch.name);

  await req('POST', '/inventory/check/repair');
  assert.equal(
    withDb((db) => db.prepare('SELECT stock FROM branch_stock WHERE product_id = ?').get(made.id).stock),
    -2,
    'the repair does not invent a count',
  );
  // Tidy up so the rest of the file is not reading a broken shelf.
  withDb((db) => db.prepare('UPDATE branch_stock SET stock = 3 WHERE product_id = ?').run(made.id));
});

test('an import that set everything to zero is listed, and what it removed can be put back', async () => {
  // At Tyre, so this run cannot be grouped with the main branch's imports above.
  const z1 = await makeProduct(4, { branch: tyre.id });
  const z2 = await makeProduct(5, { branch: tyre.id });
  const z3 = await makeProduct(6, { branch: tyre.id });

  const csv = ['name,sku,price,stock', `Z1,${z1.sku},1,0`, `Z2,${z2.sku},1,0`, `Z3,${z3.sku},1,0`].join('\n');
  const wiped = await req('POST', '/imports/commit', { csv }, adminToken, tyre.id);
  assert.equal(wiped.json.updated, 3, JSON.stringify(wiped.json));
  for (const z of [z1, z2, z3]) assert.equal((await product(z.sku, tyre.id)).stock, 0);

  // Somebody counted one of them since.
  const counted = await req(
    'POST',
    '/inventory/adjust',
    { productId: z3.id, delta: 2, reason: 'count_correction', note: 'Counted the shelf' },
    adminToken,
    tyre.id,
  );
  assert.equal(counted.status, 200, JSON.stringify(counted.json));

  const check = (await req('GET', '/inventory/check')).json;
  const run = check.imports.find((r) => r.rows.some((x) => x.sku === z1.sku));
  assert.ok(run, 'the zeroing import is listed');
  assert.equal(run.branch_id, tyre.id);
  assert.equal(run.branch_name, 'Tyre');
  assert.equal(run.user_name, 'Store Owner', 'who did it, by name');
  assert.equal(run.products, 3);
  assert.equal(run.units, 15);
  assert.equal(run.restorable, 2, 'two can go back');
  assert.equal(run.restorableUnits, 9);
  assert.equal(run.skipped, 1, 'the one counted since is left alone');
  assert.equal(run.rows.find((x) => x.sku === z3.sku).skip, 'counted again since');
  assert.equal(check.clean, false);

  const back = await req('POST', '/inventory/check/restore-import', { runId: run.id });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal(back.json.restored, 2);
  assert.equal(back.json.units, 9);
  assert.deepEqual(back.json.skipped, [{ name: 'Z3', why: 'counted again since' }]);

  assert.equal((await product(z1.sku, tyre.id)).stock, 4, 'four again');
  assert.equal((await product(z2.sku, tyre.id)).stock, 5, 'five again');
  assert.equal((await product(z3.sku, tyre.id)).stock, 2, 'the counted one stays counted');
  assert.equal((await product(z1.sku, mainBranch.id)).stock, 0, 'and nothing landed on the other shelf');

  const [restoredLog] = adjustmentsFor(z1.id, `Restored after a CSV import zeroed it (#${run.rows.find((x) => x.sku === z1.sku).id})`);
  assert.ok(restoredLog, 'logged against the adjustment it reverses');
  assert.equal(restoredLog.delta, 4);
  assert.equal(restoredLog.branch_id, tyre.id);

  const afterwards = (await req('GET', '/inventory/check')).json;
  const same = afterwards.imports.find((r) => r.id === run.id);
  assert.equal(same.restorable, 0, 'nothing left to put back');
  assert.equal(same.restored, 2);

  // Pressing it twice puts nothing back twice.
  const twice = await req('POST', '/inventory/check/restore-import', { runId: run.id });
  assert.equal(twice.json.restored, 0);
  assert.equal((await product(z1.sku, tyre.id)).stock, 4);
});

test('an import with a real stock column is not mistaken for a zeroing one', async () => {
  const a = await makeProduct(3);
  const b = await makeProduct(3);
  const csv = ['name,sku,price,stock', `A,${a.sku},1,0`, `B,${b.sku},1,7`].join('\n');
  await req('POST', '/imports/commit', { csv });
  const check = (await req('GET', '/inventory/check')).json;
  assert.ok(!check.imports.some((r) => r.rows.some((x) => x.sku === a.sku)), 'a mix of figures is a real count');
});

test('the check and its repairs need the inventory permission', async () => {
  const cashier = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' }, null)).json.token;
  assert.equal((await req('GET', '/inventory/check', null, cashier)).status, 403);
  assert.equal((await req('POST', '/inventory/check/repair', null, cashier)).status, 403);
});
