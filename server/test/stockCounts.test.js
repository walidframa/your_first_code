/**
 * Counting the shelf — see lib/stockCounts.js.
 *
 * Somebody walks the shelves writing down what is there; at the end the
 * records are put right in one go, by the difference *at the time each line
 * was counted*, so a sale rung up during the count is not undone by it.
 * Handsets are counted by their numbers and reported, never moved.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4708;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let token;
let cashierToken;

async function req(method, route, body, auth = token) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* Some responses carry no body. */
  }
  return { status: res.status, json };
}

const IMEI_A = '352099001761481';
const IMEI_B = '356938035643809';
const IMEI_STRANGER = '490154203237518';

let chargers; /* the category under count */
let cable; /* 10 on the shelf, 8 counted */
let plug; /* 5 on the shelf, 5 counted */
let powerbank; /* 3 on the shelf, 6 counted */
let screen; /* in the category, never counted */
let phone; /* tracked, two handsets, in the category */
let elsewhere; /* another category, not in this count */
let count;

const stockOf = async (id) => (await req('GET', `/products/${id}`)).json.product.stock;

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-stock-count-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'shop.sqlite'),
    JWT_SECRET: 'stock-count-secret-long-enough-for-the-production-guard',
    PORT: String(PORT),
    NODE_ENV: 'test',
    REQUIRE_CASH_SESSION: 'false',
  };
  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);
  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  token = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' })).json.token;
  cashierToken = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' })).json.token;
  await req('PUT', '/settings', { tax_enabled: 'false' });

  chargers = (await req('POST', '/products/categories', { name: 'Count chargers' })).json.category;
  const other = (await req('POST', '/products/categories', { name: 'Count other' })).json.category;
  const make = async (body) => {
    const res = await req('POST', '/products', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.product;
  };
  cable = await make({ name: 'USB-C cable', sku: 'SC-CABLE', price: 5, cost: 2, stock: 10, category_id: chargers.id });
  plug = await make({ name: 'Wall plug 20W', sku: 'SC-PLUG', price: 12, cost: 7, stock: 5, category_id: chargers.id });
  powerbank = await make({ name: 'Power bank', sku: 'SC-BANK', price: 25, cost: 15, stock: 3, category_id: chargers.id });
  screen = await make({ name: 'Screen protector', sku: 'SC-GLASS', price: 4, cost: 1, stock: 20, category_id: chargers.id });
  elsewhere = await make({ name: 'Phone case', sku: 'SC-CASE', price: 8, cost: 3, stock: 9, category_id: other.id });
  phone = await make({ name: 'Galaxy A15', sku: 'SC-A15', price: 180, cost: 150, tracks_units: true, category_id: chargers.id });
  const booked = await req('POST', `/units/product/${phone.id}`, {
    units: [
      { imei: IMEI_A, cost: 150 },
      { imei: IMEI_B, cost: 150 },
    ],
  });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('the scope is sized before anything is created, and an empty scope is refused', async () => {
  const sized = await req('GET', `/inventory/counts/scope?categoryId=${chargers.id}`);
  assert.equal(sized.status, 200);
  assert.equal(sized.json.products, 5, 'four shelf products and the phone; the case is in another category');

  const narrowed = await req('GET', `/inventory/counts/scope?categoryId=${chargers.id}&query=usb`);
  assert.equal(narrowed.json.products, 1);

  const empty = await req('POST', '/inventory/counts', { categoryId: chargers.id, query: 'nothing like this' });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /Nothing to count/);
});

test('a count is started with a reference, scoped to a category at this branch', async () => {
  const res = await req('POST', '/inventory/counts', { name: 'Charger wall', categoryId: chargers.id });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  count = res.json.count;
  assert.match(count.reference, /^SC-\d{4}$/);
  assert.equal(count.status, 'open');
  assert.equal(count.name, 'Charger wall');
  assert.equal(count.category_id, chargers.id);
  assert.ok(count.branch_id, 'a count belongs to a branch');
  assert.equal(count.started_by_name, 'Store Owner');

  const detail = (await req('GET', `/inventory/counts/${count.id}`)).json;
  assert.equal(detail.items.length, 5);
  assert.ok(!detail.items.some((i) => i.product_id === elsewhere.id), 'the other category is not in it');
  assert.equal(detail.summary.remaining, 5);
  assert.equal(detail.summary.counted, 0);
  const cableItem = detail.items.find((i) => i.product_id === cable.id);
  assert.equal(cableItem.shelf_now, 10);
  assert.equal(cableItem.line, null, 'not counted yet');
  const phoneItem = detail.items.find((i) => i.product_id === phone.id);
  assert.equal(phoneItem.tracks_units, true);
  assert.equal(phoneItem.shelf_now, 2);
  assert.deepEqual(
    phoneItem.handsets.map((h) => h.imei).sort(),
    [IMEI_A, IMEI_B].sort(),
  );
});

test('a cashier cannot count', async () => {
  const res = await req('GET', `/inventory/counts/${count.id}`, null, cashierToken);
  assert.equal(res.status, 403);
});

test('lines are written down with the shelf as it was, and the variance worked out', async () => {
  const short = await req('PUT', `/inventory/counts/${count.id}/lines`, {
    productId: cable.id,
    counted: 8,
    note: 'Two loose ones missing from the hook',
  });
  assert.equal(short.status, 200, JSON.stringify(short.json));
  assert.equal(short.json.item.line.expected, 10);
  assert.equal(short.json.item.line.counted, 8);
  assert.equal(short.json.item.line.delta, -2);
  assert.equal(short.json.item.line.counted_by_name, 'Store Owner');
  assert.equal(short.json.item.line.note, 'Two loose ones missing from the hook');

  const same = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: plug.id, counted: 5 });
  assert.equal(same.json.item.line.delta, 0);

  const over = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: powerbank.id, counted: 6 });
  assert.equal(over.json.item.line.delta, 3);

  const detail = (await req('GET', `/inventory/counts/${count.id}`)).json;
  assert.equal(detail.summary.counted, 3);
  assert.equal(detail.summary.remaining, 2);
  assert.equal(detail.summary.variances, 2, 'the plug counted right is not a variance');
  assert.equal(detail.summary.short_units, 2);
  assert.equal(detail.summary.over_units, 3);
  assert.equal(detail.summary.short_cost, 4, 'two cables at $2');
  assert.equal(detail.summary.over_cost, 45, 'three power banks at $15');
});

test('a product outside the count, a negative figure and a fraction are refused', async () => {
  const outside = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: elsewhere.id, counted: 1 });
  assert.equal(outside.status, 404);
  assert.match(outside.json.error, /not in this count/);

  const negative = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: cable.id, counted: -1 });
  assert.equal(negative.status, 400);
  const fraction = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: cable.id, counted: 1.5 });
  assert.equal(fraction.status, 400);
});

test('a line can be counted again, or taken away', async () => {
  const again = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: powerbank.id, counted: 4 });
  assert.equal(again.json.item.line.counted, 4);
  assert.equal(again.json.item.line.delta, 1);

  const gone = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: screen.id, counted: 19 });
  assert.equal(gone.json.item.line.counted, 19);
  const removed = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: screen.id, counted: null });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.item.line, null, 'the line is gone — "I did not count that after all"');
  const detail = (await req('GET', `/inventory/counts/${count.id}`)).json;
  assert.equal(detail.summary.remaining, 2);
});

test('handsets are counted by scanning, and the report names what is missing and what should not be there', async () => {
  const res = await req('PUT', `/inventory/counts/${count.id}/lines`, {
    productId: phone.id,
    counted: 2,
    /* Scanned twice, typed with the spaces off the box, and one that is not ours. */
    imeis: [IMEI_A, `${IMEI_A.slice(0, 8)} ${IMEI_A.slice(8)}`, IMEI_STRANGER],
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const line = res.json.item.line;
  assert.equal(line.counted, 2, 'two distinct numbers scanned — the repeat does not count twice');
  assert.equal(line.expected, 2);
  assert.equal(line.found, 1, 'one of the two on record was seen');
  assert.deepEqual(line.missing, [IMEI_B]);
  assert.equal(line.unexpected.length, 1);
  assert.equal(line.unexpected[0].imei, IMEI_STRANGER);
  assert.match(line.unexpected[0].where, /not in the shop/);
  assert.deepEqual(line.imeis.sort(), [IMEI_A, IMEI_STRANGER].sort());

  const detail = (await req('GET', `/inventory/counts/${count.id}`)).json;
  assert.equal(detail.summary.handsets_missing, 1);
  assert.equal(detail.summary.handsets_unexpected, 1);
  assert.equal(detail.summary.variances, 3, 'the phone line counts as a variance');
});

test('a sale during the count moves the shelf, and the line says so without changing its difference', async () => {
  const sale = await req('POST', '/orders', {
    items: [{ productId: cable.id, quantity: 3 }],
    paymentMethod: 'card',
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  assert.equal(await stockOf(cable.id), 7);

  const detail = (await req('GET', `/inventory/counts/${count.id}`)).json;
  const item = detail.items.find((i) => i.product_id === cable.id);
  assert.equal(item.shelf_now, 7);
  assert.equal(item.line.expected, 10, 'the shelf as it was when counted');
  assert.equal(item.line.delta, -2, 'the difference found is still the difference');
  assert.equal(item.line.moved_since, true);
});

test('the list shows every count with its progress', async () => {
  const res = await req('GET', '/inventory/counts');
  assert.equal(res.status, 200);
  const row = res.json.counts.find((c) => c.id === count.id);
  assert.ok(row);
  assert.equal(row.status, 'open');
  assert.equal(row.products, 5);
  assert.equal(row.counted, 4);
  assert.equal(row.variances, 2, 'the list counts figures, not handset findings');
  assert.ok(row.branch_name);
});

test('applying moves each shelf by the difference found, logs it, and leaves handsets and the uncounted alone', async () => {
  const res = await req('POST', `/inventory/counts/${count.id}/apply`, { note: 'Evening count, both of us' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.count.status, 'applied');
  assert.equal(res.json.count.note, 'Evening count, both of us');
  assert.equal(res.json.count.finished_by_name, 'Store Owner');
  assert.ok(res.json.count.finished_at);
  assert.equal(res.json.applied, 2, 'the cable and the power bank moved; the plug and the phone did not');

  assert.equal(await stockOf(cable.id), 5, '7 on the shelf after the sale, less the 2 the count found missing');
  assert.equal(await stockOf(plug.id), 5);
  assert.equal(await stockOf(powerbank.id), 4);
  assert.equal(await stockOf(screen.id), 20, 'never counted, never touched');
  assert.equal(await stockOf(elsewhere.id), 9);
  assert.equal(await stockOf(phone.id), 2, 'handsets are reported, not moved');

  const lines = Object.fromEntries(res.json.items.filter((i) => i.line).map((i) => [i.product_id, i.line]));
  assert.equal(lines[cable.id].applied_delta, -2);
  assert.equal(lines[plug.id].applied_delta, 0);
  assert.equal(lines[powerbank.id].applied_delta, 1);
  assert.equal(lines[phone.id].applied_delta, 0);

  const moves = (await req('GET', `/inventory/movements?productId=${cable.id}&limit=5`)).json.movements;
  const correction = moves.find((m) => m.reason === 'count_correction' && m.note?.includes(count.reference));
  assert.ok(correction, 'logged as a count correction');
  assert.equal(correction.delta, -2);
  assert.equal(correction.resulting_stock, 5);
  assert.match(correction.note, new RegExp(`Stock count ${count.reference}`));
  assert.match(correction.note, /Two loose ones missing/);
  assert.equal(correction.branch_id, count.branch_id);

  /* Opening stock typed on the product form is logged as a correction too, so
     the count's own entries are told apart by the reference in their note. */
  const ofCount = (m) => m.reason === 'count_correction' && m.note?.includes(count.reference);
  const bankMoves = (await req('GET', `/inventory/movements?productId=${powerbank.id}&limit=5`)).json.movements;
  assert.equal(bankMoves.filter(ofCount).length, 1);
  /* Counted and found right is written down too, moving nothing: it is the
     point the shelf's history is settled at (see lib/shelfLedger.js). */
  const plugMoves = (await req('GET', `/inventory/movements?productId=${plug.id}&limit=5`)).json.movements;
  const plugLines = plugMoves.filter(ofCount);
  assert.equal(plugLines.length, 1, 'nothing to correct, but the count is on record');
  assert.equal(plugLines[0].delta, 0);
  assert.match(plugLines[0].note, /counted, no difference/);
});

test('an applied count is closed: no more lines, no second apply, no cancel', async () => {
  const line = await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: screen.id, counted: 20 });
  assert.equal(line.status, 400);
  assert.match(line.json.error, /applied/);
  const again = await req('POST', `/inventory/counts/${count.id}/apply`);
  assert.equal(again.status, 400);
  const cancel = await req('POST', `/inventory/counts/${count.id}/cancel`);
  assert.equal(cancel.status, 400);
});

test('a shelf that sold out under the count stops at zero, and the line says what was applied', async () => {
  const started = await req('POST', '/inventory/counts', { query: 'screen protector' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const c = started.json.count;
  assert.equal(c.query, 'screen protector');

  /* Counted 15 of 20 — five short — and then 18 walk out the door. */
  await req('PUT', `/inventory/counts/${c.id}/lines`, { productId: screen.id, counted: 15 });
  const sale = await req('POST', '/orders', { items: [{ productId: screen.id, quantity: 18 }], paymentMethod: 'card' });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  assert.equal(await stockOf(screen.id), 2);

  const applied = await req('POST', `/inventory/counts/${c.id}/apply`);
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  assert.equal(await stockOf(screen.id), 0, 'two on the shelf, five found missing: it stops at nothing');
  const line = applied.json.items.find((i) => i.product_id === screen.id).line;
  assert.equal(line.applied_delta, -2);
  const moves = (await req('GET', `/inventory/movements?productId=${screen.id}&limit=5`)).json.movements;
  const correction = moves.find((m) => m.reason === 'count_correction' && m.note?.includes(c.reference));
  assert.match(correction.note, /stopped at zero \(count said -5\)/);
});

test('a count with nothing counted cannot be applied, and can be cancelled', async () => {
  const started = await req('POST', '/inventory/counts', { categoryId: chargers.id });
  const c = started.json.count;
  const applied = await req('POST', `/inventory/counts/${c.id}/apply`);
  assert.equal(applied.status, 400);
  assert.match(applied.json.error, /Nothing has been counted/);

  const cancelled = await req('POST', `/inventory/counts/${c.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.count.status, 'cancelled');
  assert.equal(cancelled.json.count.finished_by_name, 'Store Owner');

  const open = (await req('GET', '/inventory/counts?status=open')).json.counts;
  assert.ok(!open.some((x) => x.id === c.id));
  assert.ok(!open.some((x) => x.id === count.id));
});

test('the whole shop can be counted, wallets and services left out', async () => {
  const sized = (await req('GET', '/inventory/counts/scope')).json.products;
  assert.ok(sized >= 6, `everything on a shelf: ${sized}`);
  const started = await req('POST', '/inventory/counts', { name: 'Everything' });
  assert.equal(started.status, 201);
  const detail = (await req('GET', `/inventory/counts/${started.json.count.id}`)).json;
  assert.equal(detail.items.length, sized);
  assert.ok(detail.items.every((i) => !i.is_service && !i.wallet_id));
  await req('POST', `/inventory/counts/${started.json.count.id}/cancel`);
});
