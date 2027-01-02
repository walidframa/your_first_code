/**
 * Every way stock moves, run at the branch that is *not* the main one.
 *
 * Reported from the shop: "the quantity shown at the main branch is not
 * accurate, and moving stock to Ashrafieh is not deducting it from the main
 * branch". Every path that touches a shelf — a sale and its refund, a
 * delivery and its edit and its cancellation, a sales invoice and the two
 * returns, a part fitted to a repair, a count, a correction, the product
 * form, a CSV import, a transfer and a trade-in — is run here at the second
 * branch, and after each one both shelves and the company total are read
 * back. A path that quietly lands on the main shelf, or on both, fails here
 * by name.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4710;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let dbPath;
let admin;
let main;
let ash;
let supplier;
let customer;

async function req(method, route, body, branch = null, extraHeaders = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(admin ? { Authorization: `Bearer ${admin}` } : {}),
      ...(branch ? { 'X-Branch-Id': String(branch) } : {}),
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, json };
}

const ok = (res, want = 200) => {
  assert.equal(res.status, want, JSON.stringify(res.json));
  return res.json;
};

/** Both shelves and the total, read the way the screens read them. */
async function shelves(sku) {
  const atMain = (await req('GET', `/products/lookup?code=${sku}`, null, main.id)).json.product;
  const atAsh = (await req('GET', `/products/lookup?code=${sku}`, null, ash.id)).json.product;
  return { main: atMain.stock, ash: atAsh.stock, total: atMain.total_stock };
}

async function expectShelves(sku, want, why) {
  const got = await shelves(sku);
  assert.deepEqual(got, { ...want, total: want.main + want.ash }, `${why}: ${JSON.stringify(got)}`);
  const check = (await req('GET', '/inventory/check')).json;
  assert.equal(check.mirror.length, 0, `the company total disagrees with the shelves: ${JSON.stringify(check.mirror)}`);
  assert.equal(check.units.length, 0, `a serialised shelf disagrees with its handsets: ${JSON.stringify(check.units)}`);
  assert.equal(check.negative.length, 0, `a shelf went below zero: ${JSON.stringify(check.negative)}`);
}

let n = 0;
async function makeProduct(stock, branch, extra = {}) {
  n += 1;
  const res = await req(
    'POST',
    '/products',
    { name: `Ashrafieh thing ${n}`, sku: `ASH-${n}`, price: 10, cost: 6, stock, ...extra },
    branch,
  );
  return ok(res, 201).product;
}

async function waitForServer(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not become ready in time');
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-stock-branches-'));
  dbPath = path.join(workDir, 'shop.sqlite');
  const env = {
    ...process.env,
    DB_PATH: dbPath,
    JWT_SECRET: 'stock-branches-secret-long-enough-for-the-guard',
    PORT: String(PORT),
    NODE_ENV: 'test',
    REQUIRE_CASH_SESSION: 'false',
  };
  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);
  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();

  admin = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' })).json.token;
  await req('PUT', '/settings', { tax_enabled: 'false' });
  main = (await req('GET', '/branches')).json.branches.find((b) => b.is_main);
  ash = ok(await req('POST', '/branches', { name: 'Ashrafieh', code: 'ASH' }), 201).branch;
  supplier = ok(await req('POST', '/suppliers', { name: 'Beirut Wholesale' }), 201).party;
  customer = ok(await req('POST', '/customers', { name: 'Rami Haddad', credit_limit: 5000 }), 201).party;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------ the shelf */

test('an opening count typed at Ashrafieh is on the Ashrafieh shelf and nowhere else', async () => {
  const p = await makeProduct(20, ash.id);
  await expectShelves(p.sku, { main: 0, ash: 20 }, 'opening count at the second branch');
});

test('a delivery booked in at Ashrafieh lands there, stays there when edited from the main shop, and leaves when cancelled', async () => {
  const p = await makeProduct(5, ash.id);
  const draft = ok(
    await req(
      'POST',
      '/documents',
      { docType: 'purchase_invoice', partyId: supplier.id, items: [{ productId: p.id, quantity: 10, cost: 6, price: 6 }] },
      ash.id,
    ),
    201,
  ).document;
  ok(await req('POST', `/documents/${draft.id}/confirm`, null, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 15 }, 'the delivery arrived at Ashrafieh');

  // The owner corrects the quantity from the office PC, which is on the main branch.
  ok(
    await req(
      'PUT',
      `/documents/${draft.id}`,
      { items: [{ productId: p.id, quantity: 12, cost: 6, price: 6 }] },
      main.id,
    ),
  );
  await expectShelves(p.sku, { main: 0, ash: 17 }, 'the edit moved the Ashrafieh shelf, not the main one');

  ok(await req('POST', `/documents/${draft.id}/cancel`, null, main.id));
  await expectShelves(p.sku, { main: 0, ash: 5 }, 'cancelling took the goods back off Ashrafieh');
});

test('a sales invoice and its return move the Ashrafieh shelf; a purchase return too', async () => {
  const p = await makeProduct(10, ash.id);
  const inv = ok(
    await req(
      'POST',
      '/documents',
      { docType: 'sales_invoice', partyId: customer.id, items: [{ productId: p.id, quantity: 4, price: 10 }] },
      ash.id,
    ),
    201,
  ).document;
  ok(await req('POST', `/documents/${inv.id}/confirm`, null, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 6 }, 'invoiced out of Ashrafieh');

  const ret = ok(await req('POST', `/documents/${inv.id}/convert`, { docType: 'sales_return' }, main.id), 201).document;
  ok(await req('PUT', `/documents/${ret.id}`, { items: [{ productId: p.id, quantity: 1, price: 10 }] }, main.id));
  ok(await req('POST', `/documents/${ret.id}/confirm`, null, main.id));
  await expectShelves(p.sku, { main: 0, ash: 7 }, 'the return went back where the invoice came from, even raised from the main PC');

  const del = ok(
    await req(
      'POST',
      '/documents',
      { docType: 'purchase_invoice', partyId: supplier.id, items: [{ productId: p.id, quantity: 3, cost: 6, price: 6 }] },
      ash.id,
    ),
    201,
  ).document;
  ok(await req('POST', `/documents/${del.id}/confirm`, null, ash.id));
  const back = ok(await req('POST', `/documents/${del.id}/convert`, { docType: 'purchase_return' }, ash.id), 201).document;
  ok(await req('PUT', `/documents/${back.id}`, { items: [{ productId: p.id, quantity: 2, cost: 6, price: 6 }] }, ash.id));
  ok(await req('POST', `/documents/${back.id}/confirm`, null, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 8 }, '3 delivered, 2 sent back, all at Ashrafieh');
});

test('a register sale at Ashrafieh, a line returned, the return undone and the whole sale refunded', async () => {
  const p = await makeProduct(10, ash.id);
  const sale = ok(
    await req('POST', '/orders', { items: [{ productId: p.id, quantity: 4 }], paymentMethod: 'card' }, ash.id),
    201,
  ).order;
  await expectShelves(p.sku, { main: 0, ash: 6 }, 'sold at Ashrafieh');

  const detail = ok(await req('GET', `/orders/${sale.id}`, null, ash.id));
  const line = detail.items[0];
  ok(await req('POST', `/orders/${sale.id}/return-line`, { itemId: line.id, quantity: 1 }, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 7 }, 'one came back to Ashrafieh');

  ok(await req('POST', `/orders/${sale.id}/return-line/undo`, { itemId: line.id, quantity: 1 }, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 6 }, 'the return was undone at Ashrafieh');

  ok(await req('POST', `/orders/${sale.id}/refund`, null, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 10 }, 'the refund put everything back at Ashrafieh');
});

test('a part fitted to a repair taken in at Ashrafieh comes off that shelf, and goes back on it', async () => {
  const p = await makeProduct(3, ash.id);
  const ticket = ok(
    await req('POST', '/repairs', { customerName: 'Nour', device: 'A54', fault: 'Screen' }, ash.id),
    201,
  ).ticket;
  ok(await req('POST', `/repairs/${ticket.id}/parts`, { productId: p.id }, main.id), 201);
  await expectShelves(p.sku, { main: 0, ash: 2 }, 'fitted from the main PC, it still came off the shelf the ticket belongs to');

  const detail = ok(await req('GET', `/repairs/${ticket.id}`, null, main.id));
  ok(await req('DELETE', `/repairs/parts/${detail.parts[0].id}`, null, main.id));
  await expectShelves(p.sku, { main: 0, ash: 3 }, 'and went back on it');
});

test('a correction and a count at Ashrafieh touch only Ashrafieh — asked by header or by query', async () => {
  const p = await makeProduct(9, ash.id);
  ok(await req('POST', '/inventory/adjust', { productId: p.id, delta: -2, reason: 'damaged' }, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 7 }, 'two written off at Ashrafieh');

  // The stock picker on the inventory page asks for another branch by query, from the main PC.
  ok(await req('POST', `/inventory/adjust?branchId=${ash.id}`, { productId: p.id, setTo: 5, reason: 'count_correction' }, main.id));
  await expectShelves(p.sku, { main: 0, ash: 5 }, '"set to" landed on the shelf it was asked about');

  const count = ok(await req('POST', '/inventory/counts', { name: 'Ash evening', query: p.sku }, ash.id), 201).count;
  ok(await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: p.id, counted: 8 }, ash.id));
  ok(await req('POST', `/inventory/counts/${count.id}/apply`, {}, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 8 }, 'the count moved Ashrafieh to what was found');
});

test('the product form writes the shelf of the branch it was saved at, and only when a count was typed', async () => {
  const p = await makeProduct(6, ash.id);
  ok(await req('PUT', `/products/${p.id}`, { price: 12 }, main.id));
  await expectShelves(p.sku, { main: 0, ash: 6 }, 'a price edit from the main PC moved nothing');

  ok(await req('PUT', `/products/${p.id}`, { stock: 4 }, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 4 }, 'a count typed at Ashrafieh is Ashrafieh’s');

  ok(await req('PUT', `/products/${p.id}`, { stock: 2 }, main.id));
  await expectShelves(p.sku, { main: 2, ash: 4 }, 'a count typed at the main shop is the main shop’s');
});

test('a CSV import at Ashrafieh sets the Ashrafieh shelf', async () => {
  const p = await makeProduct(1, ash.id);
  ok(await req('POST', '/imports/commit', { csv: `name,sku,price,stock\n${p.name},${p.sku},10,14` }, ash.id));
  await expectShelves(p.sku, { main: 0, ash: 14 }, 'imported at Ashrafieh');
});

test('a transfer out of Ashrafieh leaves at once, arrives when received, and comes back if called off', async () => {
  const p = await makeProduct(10, ash.id);
  const sent = ok(
    await req('POST', '/stock-transfers', { toBranchId: main.id, items: [{ productId: p.id, quantity: 4 }] }, ash.id),
    201,
  ).transfer;
  await expectShelves(p.sku, { main: 0, ash: 6 }, 'in the car: off Ashrafieh, not yet at the main shop');
  ok(await req('POST', `/stock-transfers/${sent.id}/receive`, { counts: { [sent.items[0].id]: 3 } }, main.id));
  await expectShelves(p.sku, { main: 3, ash: 6 }, 'three arrived; the fourth is written off, not counted anywhere');

  const again = ok(
    await req('POST', '/stock-transfers', { toBranchId: main.id, items: [{ productId: p.id, quantity: 2 }] }, ash.id),
    201,
  ).transfer;
  ok(await req('POST', `/stock-transfers/${again.id}/cancel`, null, ash.id));
  await expectShelves(p.sku, { main: 3, ash: 6 }, 'called off: back on the Ashrafieh shelf');
});

test('the owner calls goods back from Ashrafieh without standing there', async () => {
  const p = await makeProduct(5, ash.id);
  // Standing at the main shop, naming Ashrafieh as where it comes from.
  const sent = ok(
    await req(
      'POST',
      '/stock-transfers',
      { fromBranchId: ash.id, toBranchId: main.id, items: [{ productId: p.id, quantity: 2 }] },
      main.id,
    ),
    201,
  ).transfer;
  assert.equal(sent.from_branch_id, ash.id);
  await expectShelves(p.sku, { main: 0, ash: 3 }, 'off Ashrafieh the moment it is sent');
  ok(await req('POST', `/stock-transfers/${sent.id}/receive`, {}, main.id));
  await expectShelves(p.sku, { main: 2, ash: 3 }, 'and on the main shelf once received there');
  // The handsets of a shop you are not standing at can be listed for the same move.
  const listed = ok(await req('GET', `/units/product/${p.id}?branch=${ash.id}`, null, main.id));
  assert.ok(Array.isArray(listed.units));
});

test('a handset bought in at Ashrafieh stands there, moves by IMEI, sells where it stands and comes back there', async () => {
  const phone = await makeProduct(0, ash.id, { tracks_units: true, price: 300, cost: 200 });
  const taken = ok(
    await req(
      'POST',
      '/repairs/trade-ins',
      { productId: phone.id, imei: '358800111122221', condition: 'used', paidUsd: 100, sellerName: 'Karim' },
      ash.id,
    ),
    201,
  );
  await expectShelves(phone.sku, { main: 0, ash: 1 }, 'the traded-in phone is at the counter that bought it');

  const sent = ok(
    await req(
      'POST',
      '/stock-transfers',
      { toBranchId: main.id, items: [{ productId: phone.id, unitId: taken.unit.id, quantity: 1 }] },
      ash.id,
    ),
    201,
  ).transfer;
  await expectShelves(phone.sku, { main: 1, ash: 0 }, 'a handset is on one shelf the moment it is sent');
  ok(await req('POST', `/stock-transfers/${sent.id}/receive`, {}, main.id));
  await expectShelves(phone.sku, { main: 1, ash: 0 }, 'receiving only confirms it');

  const refusedAtAsh = await req(
    'POST',
    '/orders',
    { items: [{ productId: phone.id, quantity: 1, unitId: taken.unit.id }], paymentMethod: 'card' },
    ash.id,
  );
  assert.equal(refusedAtAsh.status, 400, 'it cannot be sold at the counter it is not standing at');
  assert.match(refusedAtAsh.json.error, /is at Main branch/, 'and the refusal says where it is');
  await expectShelves(phone.sku, { main: 1, ash: 0 }, 'the refusal moved nothing');

  /* Nor invoiced from there: the paper says Ashrafieh, the phone is at the main shop. */
  const paper = ok(
    await req(
      'POST',
      '/documents',
      { docType: 'sales_invoice', partyId: customer.id, items: [{ productId: phone.id, quantity: 1, price: 300, imeis: '358800111122221' }] },
      ash.id,
    ),
    201,
  ).document;
  const refusedPaper = await req('POST', `/documents/${paper.id}/confirm`, null, ash.id);
  assert.equal(refusedPaper.status, 400, JSON.stringify(refusedPaper.json));
  assert.match(refusedPaper.json.error, /is at Main branch/);
  await expectShelves(phone.sku, { main: 1, ash: 0 }, 'the refused invoice moved nothing');

  const sale = ok(
    await req(
      'POST',
      '/orders',
      { items: [{ productId: phone.id, quantity: 1, unitId: taken.unit.id }], paymentMethod: 'card' },
      main.id,
    ),
    201,
  ).order;
  await expectShelves(phone.sku, { main: 0, ash: 0 }, 'sold at the main shop');
  ok(await req('POST', `/orders/${sale.id}/refund`, null, main.id));
  await expectShelves(phone.sku, { main: 1, ash: 0 }, 'refunded back onto the shelf it was sold from');
});

test('a pack sold at Ashrafieh takes its parts off Ashrafieh', async () => {
  const part = await makeProduct(10, ash.id);
  const pack = await makeProduct(0, ash.id, { price: 25 });
  ok(await req('PUT', `/products/${pack.id}/bundle`, { components: [{ productId: part.id, quantity: 2 }] }, main.id));
  ok(await req('POST', '/orders', { items: [{ productId: pack.id, quantity: 3 }], paymentMethod: 'card' }, ash.id), 201);
  await expectShelves(part.sku, { main: 0, ash: 4 }, 'six parts left the Ashrafieh shelf');
  await expectShelves(pack.sku, { main: 0, ash: 0 }, 'the pack itself has no shelf');
});

test('the main shelf is untouched by everything above: a product that only ever lived there says so', async () => {
  const p = await makeProduct(7, main.id);
  ok(await req('POST', '/orders', { items: [{ productId: p.id, quantity: 2 }], paymentMethod: 'card' }, main.id), 201);
  await expectShelves(p.sku, { main: 5, ash: 0 }, 'a main-branch sale comes off the main shelf');
  const refused = await req('POST', '/orders', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'card' }, ash.id);
  assert.equal(refused.status, 400, 'Ashrafieh cannot sell what is only at the main shop');
  await expectShelves(p.sku, { main: 5, ash: 0 }, 'and the refusal moved nothing');
});

/* ---------------------------------------------------------- the ledger */

const movementsAt = async (productId, branch) =>
  (await req('GET', `/inventory/movements?productId=${productId}&limit=50`, null, branch)).json.movements;
/* Every pile of cash in the company, added up: a refund paid twice shows here. */
const cashInHand = async () =>
  (await req('GET', '/accounts/registry?branch=all', null, main.id)).json.registry.cash.reduce(
    (sum, a) => sum + (Number(a.balance) || 0),
    0,
  );

test('every sale and refund at the register is on the shelf’s own history, with the figure it left behind', async () => {
  const p = await makeProduct(10, ash.id);
  /* A cash sale needs the drawer open at the counter taking it. */
  const opened = await req('POST', '/cash/open', { openingUsd: 0 }, ash.id);
  assert.ok([201, 400].includes(opened.status), JSON.stringify(opened.json));
  const cashBefore = await cashInHand();
  const sale = ok(
    await req(
      'POST',
      '/orders',
      { items: [{ productId: p.id, quantity: 4 }], paymentMethod: 'cash', payments: [{ currency: 'USD', amount: 40 }] },
      ash.id,
    ),
    201,
  ).order;
  assert.equal(await cashInHand(), cashBefore + 40, 'forty dollars came in');

  /* The activity feed already lists the sale from the receipt; it is not shown twice. */
  const { activity } = ok(await req('GET', `/products/${p.id}/activity`, null, ash.id));
  assert.equal(activity.filter((a) => a.quantity === -4).length, 1, 'one line for the sale, not two');

  const atAsh = await movementsAt(p.id, ash.id);
  const sold = atAsh.find((m) => m.reason === 'sale');
  assert.ok(sold, `the sale is on Ashrafieh’s history: ${JSON.stringify(atAsh.map((m) => m.reason))}`);
  assert.equal(sold.delta, -4);
  assert.equal(sold.resulting_stock, 6, 'and says what the shelf stood at afterwards');
  assert.equal(sold.note, sale.order_number, 'naming the receipt');
  assert.equal(sold.branch_id, ash.id);
  assert.ok(
    !(await movementsAt(p.id, main.id)).some((m) => m.reason === 'sale'),
    'the main shop’s history does not carry Ashrafieh’s sale',
  );

  const detail = ok(await req('GET', `/orders/${sale.id}`, null, ash.id));
  ok(await req('POST', `/orders/${sale.id}/return-line`, { itemId: detail.items[0].id, quantity: 1 }, ash.id));
  ok(await req('POST', `/orders/${sale.id}/refund`, null, ash.id));
  const after = await movementsAt(p.id, ash.id);
  const refunds = after.filter((m) => m.reason === 'refund');
  assert.deepEqual(
    refunds.map((m) => [m.delta, m.resulting_stock]).sort((a, b) => a[1] - b[1]),
    [
      [1, 7],
      [3, 10],
    ],
    'one back on the line return, the other three on the void — each with the shelf after it',
  );
  await expectShelves(p.sku, { main: 0, ash: 10 }, 'four sold, four back: the shelf is where it started, not one over');
  /* And the money the same: $10 on the line return, $30 on the void, not $10 and then $40. */
  assert.equal(await cashInHand(), cashBefore, 'everything paid back once');
});

test('a shelf that changed with nothing recorded is named, with the window and the size, until somebody accepts it', async () => {
  const p = await makeProduct(9, ash.id);
  ok(await req('POST', '/orders', { items: [{ productId: p.id, quantity: 2 }], paymentMethod: 'card' }, ash.id), 201);
  assert.equal((await req('GET', '/inventory/check')).json.gaps.length, 0, 'a sale is explained by its own line');

  /* Two walk off the shelf and nobody writes it down — the one thing the app
     cannot see happen, done here straight into the database. */
  const raw = new DatabaseSync(dbPath);
  raw.prepare('UPDATE branch_stock SET stock = stock - 2 WHERE product_id = ? AND branch_id = ?').run(p.id, ash.id);
  raw.prepare('UPDATE products SET stock = (SELECT SUM(stock) FROM branch_stock WHERE product_id = ?) WHERE id = ?').run(p.id, p.id);
  raw.close();

  /* Named once, on the history line, with the window the finer check found. */
  const named = (c) => {
    const h = c.history.find((x) => x.product_id === p.id);
    return h && { ...h, to: h.windows[0]?.to ?? null, from: h.windows[0]?.from ?? null };
  };
  let check = (await req('GET', '/inventory/check')).json;
  let gap = named(check);
  assert.ok(gap, `the shelf is named: ${JSON.stringify(check.history)}`);
  assert.equal(gap.branch_id, ash.id);
  assert.equal(gap.branch_name, 'Ashrafieh');
  assert.equal(gap.difference, -2, 'by how much');
  assert.equal(gap.to, null, 'since the last line, up to now');
  assert.equal(gap.shelf, 5);
  assert.equal(check.clean, false);

  /* A correction made on the stock screen closes the gap at the correction's
     own line — but the two that vanished before it are still unexplained. */
  ok(await req('POST', '/inventory/adjust', { productId: p.id, delta: -1, reason: 'damaged' }, ash.id));
  check = (await req('GET', '/inventory/check')).json;
  gap = named(check);
  assert.ok(gap, 'still reported');
  assert.equal(gap.difference, -2);
  assert.ok(gap.to, 'now pinned between the sale and the correction');

  const accepted = ok(await req('POST', '/inventory/check/accept-gap', { productId: p.id, branchId: ash.id }));
  assert.equal(accepted.accepted, -2);
  assert.equal(accepted.shelf, 4);
  check = (await req('GET', '/inventory/check')).json;
  assert.ok(!check.gaps.some((g) => g.product_id === p.id), 'accepted, so no longer reported');
  const line = (await movementsAt(p.id, ash.id)).find((m) => m.reason === 'reconciled');
  assert.ok(line, 'and the acceptance is on the history');
  assert.equal(line.delta, 0);
  assert.equal(line.resulting_stock, 4);
  assert.match(line.note, /-2 with nothing recorded/);

  /* Life goes on from there, and adds up. */
  ok(await req('POST', '/orders', { items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'card' }, ash.id), 201);
  check = (await req('GET', '/inventory/check')).json;
  assert.ok(!check.gaps.some((g) => g.product_id === p.id));
  const again = await req('POST', '/inventory/check/accept-gap', { productId: p.id, branchId: ash.id });
  assert.equal(again.status, 400, 'nothing to accept when everything is explained');
});

/* ------------------------------------------------- the shelf, worked back */

const feedOf = async (productId) => ok(await req('GET', `/products/${productId}/activity`, null, main.id));

test('the product’s history carries the figure after every line, and starts from nothing when everything was written down', async () => {
  const p = await makeProduct(10, ash.id);
  const sale = ok(
    await req('POST', '/orders', { items: [{ productId: p.id, quantity: 4 }], paymentMethod: 'card' }, ash.id),
    201,
  ).order;
  const detail = ok(await req('GET', `/orders/${sale.id}`, null, ash.id));
  ok(await req('POST', `/orders/${sale.id}/return-line`, { itemId: detail.items[0].id, quantity: 1 }, ash.id));
  const t = ok(
    await req('POST', '/stock-transfers', { toBranchId: main.id, items: [{ productId: p.id, quantity: 2 }] }, ash.id),
    201,
  ).transfer;
  ok(await req('POST', `/stock-transfers/${t.id}/receive`, null, main.id));
  await expectShelves(p.sku, { main: 2, ash: 5 }, 'before reading the history');

  const { activity, shelves } = await feedOf(p.id);
  const atAsh = activity.filter((a) => a.branch === 'Ashrafieh' && a.kind !== 'cost');
  const figures = atAsh.map((a) => [a.kind, a.quantity, a.after]);
  assert.deepEqual(
    figures,
    [
      ['transfer', -2, 5],
      ['refund', 1, 7],
      ['sale', -4, 6],
      ['count', 10, 10],
    ],
    `newest first, each with the shelf after it: ${JSON.stringify(figures)}`,
  );
  const atMain = activity.filter((a) => a.branch === 'Main branch' && a.kind !== 'cost');
  assert.deepEqual(atMain.map((a) => [a.kind, a.quantity, a.after]), [['transfer', 2, 2]]);
  assert.ok(!activity.some((a) => a.kind === 'unexplained'), 'nothing is unexplained');
  const ashShelf = shelves.find((s) => s.branch_name === 'Ashrafieh');
  assert.equal(ashShelf.stock, 5);
  assert.equal(ashShelf.unexplained, 0);
  assert.equal(shelves.find((s) => s.branch_name === 'Main branch').unexplained, 0);

  /* An invoice edited from two to three is one line saying one more went, not "+2, −3". */
  const inv = ok(
    await req(
      'POST',
      '/documents',
      { docType: 'sales_invoice', partyId: customer.id, items: [{ productId: p.id, quantity: 2, price: 9 }] },
      ash.id,
    ),
    201,
  ).document;
  ok(await req('POST', `/documents/${inv.id}/confirm`, null, ash.id));
  ok(
    await req(
      'PUT',
      `/documents/${inv.id}`,
      { partyId: customer.id, items: [{ productId: p.id, quantity: 3, price: 9 }] },
      ash.id,
    ),
  );
  await expectShelves(p.sku, { main: 2, ash: 2 }, 'three invoiced in all');
  const after = (await feedOf(p.id)).activity.filter((a) => a.branch === 'Ashrafieh' && a.kind !== 'cost');
  const edits = after.filter((a) => a.kind === 'edit');
  assert.equal(edits.length, 1, `one edit line: ${JSON.stringify(after.map((a) => [a.kind, a.quantity]))}`);
  assert.equal(edits[0].quantity, -1);
  assert.equal(edits[0].after, 2);
  assert.equal(edits[0].reference, inv.doc_number, 'and it opens the invoice');
  const invoiced = after.find((a) => a.kind === 'invoice');
  assert.equal(invoiced.quantity, -2, 'the confirmation line says what it moved at the time');
  assert.equal(invoiced.after, 3);
  assert.equal(invoiced.who, 'Rami Haddad');
});

test('a shelf the lines cannot account for is named on the product and in the stock check, and a count settles it', async () => {
  const p = await makeProduct(9, ash.id);
  assert.ok(!(await req('GET', '/inventory/check')).json.history.some((h) => h.product_id === p.id));

  const raw = new DatabaseSync(dbPath);
  raw.prepare('UPDATE branch_stock SET stock = stock - 2 WHERE product_id = ? AND branch_id = ?').run(p.id, ash.id);
  raw.prepare('UPDATE products SET stock = (SELECT SUM(stock) FROM branch_stock WHERE product_id = ?) WHERE id = ?').run(p.id, p.id);
  raw.close();

  const { activity, shelves } = await feedOf(p.id);
  const odd = activity.find((a) => a.kind === 'unexplained');
  assert.ok(odd, 'the product says so');
  assert.equal(odd.quantity, -2);
  assert.equal(odd.branch, 'Ashrafieh');
  assert.match(odd.detail, /2 fewer on the shelf than/);
  assert.equal(odd.after, 7, 'nine declared, two gone: seven, before anything else happened');
  assert.equal(shelves.find((s) => s.branch_name === 'Ashrafieh').unexplained, -2);

  let check = (await req('GET', '/inventory/check')).json;
  const found = check.history.find((h) => h.product_id === p.id);
  assert.ok(found, 'and the stock check lists it');
  assert.equal(found.branch_name, 'Ashrafieh');
  assert.equal(found.expected, 9);
  assert.equal(found.shelf, 7);
  assert.equal(found.difference, -2);
  assert.equal(check.clean, false);
  assert.ok(found.windows.length >= 1, 'with the window the finer check pinned it to');
  assert.ok(!check.gaps.some((g) => g.product_id === p.id), 'and not listed a second time under the windows');

  /* Somebody counts the shelf and finds seven — what the record says. The
     count is applied with nothing to move, and that is the settlement. */
  const count = ok(await req('POST', '/inventory/counts', { name: 'Ash shelf', query: p.sku }, ash.id), 201).count;
  ok(await req('PUT', `/inventory/counts/${count.id}/lines`, { productId: p.id, counted: 7 }, ash.id));
  ok(await req('POST', `/inventory/counts/${count.id}/apply`, null, ash.id));
  check = (await req('GET', '/inventory/check')).json;
  assert.ok(!check.history.some((h) => h.product_id === p.id), 'counted, so settled');
  assert.ok(!check.gaps.some((g) => g.product_id === p.id), 'the finer check too');
  assert.ok(!(await req('GET', '/inventory/check')).json.history.some((h) => h.product_id === p.id));
  const settled = await feedOf(p.id);
  assert.ok(!settled.activity.some((a) => a.kind === 'unexplained'));
  const counted = settled.activity.find((a) => a.kind === 'count' && /counted, no difference/.test(a.detail));
  assert.ok(counted, 'the count is on the history even though it moved nothing');
  assert.equal(counted.quantity, 0);
  assert.equal(counted.after, 7);

  /* Life after the count adds up from the count. */
  ok(await req('POST', '/orders', { items: [{ productId: p.id, quantity: 3 }], paymentMethod: 'card' }, ash.id), 201);
  check = (await req('GET', '/inventory/check')).json;
  assert.ok(!check.history.some((h) => h.product_id === p.id));
  assert.equal((await feedOf(p.id)).shelves.find((s) => s.branch_name === 'Ashrafieh').stock, 4);
});

test('the Import screen lists every file that set stock at the branch you were standing at', async () => {
  /*
   * Files are told apart by the silence between them — a shop never imports
   * two files at one counter within ten seconds, but this suite just did. Age
   * the earlier test's file so it reads as the separate import it was.
   */
  const earlier = new DatabaseSync(dbPath);
  earlier
    .prepare("UPDATE stock_adjustments SET created_at = datetime(created_at, '-20 minutes') WHERE note LIKE '%CSV import'")
    .run();
  earlier.close();

  const tag = Date.now().toString(36);
  const csv = ['name,sku,price,stock', `Import Cable,IMP-${tag}-A,4,12`, `Import Glass,IMP-${tag}-B,6,3`].join('\n');
  ok(await req('POST', '/imports/commit', { csv }, ash.id));

  let runs = ok(await req('GET', '/imports/history', null, ash.id)).runs;
  const file = runs[0];
  assert.equal(file.branch_name, 'Ashrafieh');
  assert.equal(file.products, 2);
  assert.equal(file.created, 2, 'both were new to the catalogue');
  assert.equal(file.added, 15);
  assert.equal(file.removed, 0);

  /* Main saw no file; the owner looking at the whole company sees it, named. */
  assert.ok(!ok(await req('GET', '/imports/history', null, main.id)).runs.some((r) => r.id === file.id));
  const whole = ok(await req('GET', '/imports/history?branch=all', null, main.id)).runs;
  assert.ok(whole.some((r) => r.id === file.id && r.branch_name === 'Ashrafieh'));

  /* Line by line, from the counter it was imported at and from no other. */
  const detail = ok(await req('GET', `/imports/history/${file.id}`, null, ash.id)).run;
  assert.deepEqual(
    detail.lines.map((l) => [l.sku, l.kind, l.delta, l.resulting_stock]).sort(),
    [
      [`IMP-${tag}-A`, 'opening', 12, 12],
      [`IMP-${tag}-B`, 'opening', 3, 3],
    ],
  );
  assert.equal((await req('GET', `/imports/history/${file.id}`, null, main.id)).status, 404);

  /* A second file, later, is its own entry and says what it set the shelf to. */
  const raw = new DatabaseSync(dbPath);
  raw
    .prepare(
      `UPDATE stock_adjustments SET created_at = datetime(created_at, '-10 minutes') WHERE id IN (${detail.lines.map((l) => l.id).join(',')})`,
    )
    .run();
  raw.close();
  ok(await req('POST', '/imports/commit', { csv: ['name,sku,price,stock', `Import Cable,IMP-${tag}-A,4,7`].join('\n') }, ash.id));
  runs = ok(await req('GET', '/imports/history', null, ash.id)).runs;
  assert.notEqual(runs[0].id, file.id, 'newest first');
  assert.equal(runs[0].products, 1);
  assert.equal(runs[0].set, 1);
  assert.equal(runs[0].removed, 5, 'twelve down to seven');
  assert.equal(runs[1].id, file.id);
  await expectShelves(`IMP-${tag}-A`, { main: 0, ash: 7 }, 'and the shelf is what the second file said');
});

test('a file imported at Ashrafieh for goods carried from Main can be turned into a move afterwards', async () => {
  const age = new DatabaseSync(dbPath);
  age.prepare("UPDATE stock_adjustments SET created_at = datetime(created_at, '-20 minutes') WHERE note LIKE '%CSV import'").run();
  age.close();

  /* Main's record: 20 cables, 1 glass, 5 chargers. The file put 12, 3 and 2 at Ashrafieh. */
  const cable = await makeProduct(20, main.id);
  const glass = await makeProduct(1, main.id);
  const charger = await makeProduct(5, main.id);
  const csv = [
    'name,sku,price,stock',
    `${cable.name},${cable.sku},4,12`,
    `${glass.name},${glass.sku},6,3`,
    `${charger.name},${charger.sku},8,2`,
  ].join('\n');
  ok(await req('POST', '/imports/commit', { csv }, ash.id));
  const file = ok(await req('GET', '/imports/history', null, ash.id)).runs[0];
  assert.equal(file.products, 3);

  /* The chargers were counted at Main after the file — four on the shelf — and that count already includes what left. */
  ok(await req('POST', '/inventory/adjust', { productId: charger.id, setTo: 4, reason: 'count_correction', note: 'Shelf counted' }, main.id));

  const plan = ok(await req('GET', `/imports/history/${file.id}/from/${main.id}`, null, ash.id));
  const line = (p) => plan.lines.find((l) => l.product_id === p.id);
  assert.equal(line(cable).take, 12);
  assert.equal(line(cable).source_stock, 20);
  assert.equal(line(glass).take, 1, 'only what the record holds');
  assert.equal(line(glass).short, true);
  assert.match(line(charger).skip, /counted at .* which already includes what left/);
  assert.equal(plan.units, 13);
  assert.equal(plan.moving, 2);

  /* It cannot have come from the shop it was imported at. */
  assert.equal((await req('GET', `/imports/history/${file.id}/from/${ash.id}`, null, ash.id)).status, 400);

  const done = ok(await req('POST', `/imports/history/${file.id}/from/${main.id}`, {}, ash.id));
  assert.equal(done.units, 13);
  await expectShelves(cable.sku, { main: 8, ash: 12 }, 'Main down by what the file put at Ashrafieh');
  await expectShelves(glass.sku, { main: 0, ash: 3 }, 'and no further than nought');
  await expectShelves(charger.sku, { main: 4, ash: 2 }, 'the counted shelf untouched');

  /* Main's history says where they went; the file says it has been done; twice takes nothing twice. */
  const feed = await feedOf(cable.id);
  const sent = feed.activity.find((a) => a.kind === 'transfer' && a.branch === main.name);
  assert.ok(sent, JSON.stringify(feed.activity));
  assert.equal(sent.quantity, -12);
  assert.match(sent.detail, /^Sent to Ashrafieh · the file imported there on/);
  assert.ok(!/\(#\d+\)/.test(sent.detail), 'the bookkeeping marker stays out of the reader’s way');
  const again = ok(await req('GET', `/imports/history/${file.id}`, null, ash.id)).run;
  assert.equal(again.moved.branch_name, main.name);
  assert.equal(again.moved.units, 13);
  assert.equal(again.moved.lines, 2);
  assert.equal((await req('POST', `/imports/history/${file.id}/from/${main.id}`, {}, ash.id)).status, 409);

  /* And every shelf still adds up from its lines. */
  const check = ok(await req('GET', '/inventory/check'));
  const ids = [cable.id, glass.id, charger.id];
  assert.ok(!check.history.some((h) => ids.includes(h.product_id)), JSON.stringify(check.history));
  assert.ok(!check.gaps.some((g) => ids.includes(g.product_id)));
});
