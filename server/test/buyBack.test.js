/**
 * A phone the shop sold comes back to be sold again.
 *
 * Its number was on a row already — the row of the first sale — and for as
 * long as a number could be on one row only, buying the phone back was
 * refused as "already sold". Now each time a handset is booked in it gets a
 * row of its own: a new life, with its own cost and its own sale, and the
 * lives before it stay as the history they are. What is still refused is a
 * number that is on a shelf right now.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4707;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let token;

async function req(method, route, body) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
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

const IMEI = '352099001761481';

let phone;
let customer;
let firstLife;
let firstSale;
let secondLife;
let secondSale;

const unitsOf = async (status = null) =>
  (await req('GET', `/units/product/${phone.id}${status ? `?status=${status}` : ''}`)).json.units;

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-buy-back-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'shop.sqlite'),
    JWT_SECRET: 'buy-back-secret-long-enough-for-the-production-guard',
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
  await req('PUT', '/settings', { tax_enabled: 'false' });
  customer = (await req('POST', '/customers', { name: 'Rami Haddad', phone: '03 111 222' })).json.party;
  phone = (
    await req('POST', '/products', { name: 'iPhone 13', sku: 'BB-13', price: 450, cost: 380, tracks_units: true })
  ).json.product;

  const booked = await req('POST', `/units/product/${phone.id}`, { units: [{ imei: IMEI, cost: 380 }] });
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  [firstLife] = await unitsOf('in_stock');

  const sale = await req('POST', '/orders', {
    items: [{ productId: phone.id, quantity: 1, unitId: firstLife.id }],
    paymentMethod: 'card',
    customerId: customer.id,
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  firstSale = sale.json.order;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('a phone the shop sold can be bought back, and the first sale keeps its handset', async () => {
  const res = await req('POST', '/repairs/trade-ins', {
    productId: phone.id,
    imei: IMEI,
    paidUsd: 250,
    sellerName: 'Rami Haddad',
    note: 'Small scratch on the back',
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));

  assert.ok(res.json.boughtBack, 'the counter is told this is one of ours coming back');
  assert.equal(res.json.boughtBack.number, firstSale.order_number);
  assert.equal(res.json.boughtBack.customer_name, 'Rami Haddad');

  secondLife = res.json.unit;
  assert.notEqual(secondLife.id, firstLife.id, 'a new row, not the old one rewritten');
  assert.equal(secondLife.status, 'in_stock');
  assert.equal(secondLife.condition, 'used');
  assert.equal(secondLife.cost, 250, 'costs what the shop pays now, not what it paid the supplier');
  assert.match(secondLife.note, /Small scratch on the back/);
  assert.match(secondLife.note, new RegExp(`Bought back — sold on ${firstSale.order_number} before`));

  const shelf = await unitsOf('in_stock');
  assert.equal(shelf.length, 1, 'one phone on the shelf');
  assert.equal(shelf[0].id, secondLife.id);
  assert.equal((await req('GET', `/products/${phone.id}`)).json.product.stock, 1);

  const old = (await unitsOf()).find((u) => u.id === firstLife.id);
  assert.equal(old.status, 'sold', 'the first life is still the first sale’s');
  assert.equal(old.sold_order_id, firstSale.id);
});

test('the finder shows the current life, with the first sale underneath it', async () => {
  const found = await req('GET', `/units/find?imei=${IMEI}`);
  assert.equal(found.status, 200, JSON.stringify(found.json));
  assert.equal(found.json.unit.id, secondLife.id);
  assert.equal(found.json.unit.status, 'in_stock');
  assert.equal(found.json.available, true, 'the register may sell it');
  assert.equal(found.json.sale, null, 'this life has not sold yet');
  assert.equal(found.json.tradeIn.seller_name, 'Rami Haddad');

  assert.equal(found.json.earlier.length, 1);
  const [before] = found.json.earlier;
  assert.equal(before.id, firstLife.id);
  assert.equal(before.status, 'sold');
  assert.equal(before.sale.kind, 'order');
  assert.equal(before.sale.number, firstSale.order_number);
  assert.equal(before.sale.customer_name, 'Rami Haddad');
  assert.equal(before.cost, 380);

  const lookup = await req('GET', `/units/lookup?imei=${IMEI}`);
  assert.equal(lookup.json.unit.id, secondLife.id, 'the quick lookup answers for the current life too');
  assert.equal(lookup.json.available, true);
});

test('a phone that is on the shelf cannot be bought again', async () => {
  const res = await req('POST', '/repairs/trade-ins', { productId: phone.id, imei: IMEI, paidUsd: 100 });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /already in stock/i);
  assert.doesNotMatch(res.json.error, /sold/i, 'the refusal says what is true now');

  const again = await req('POST', `/units/product/${phone.id}`, { units: [{ imei: IMEI }] });
  assert.equal(again.status, 400, 'nor received from a supplier');
  assert.equal((await unitsOf('in_stock')).length, 1);
});

test('the trade-ins list marks it as bought back', async () => {
  const row = (await req('GET', '/repairs/trade-ins/list')).json.tradeIns.find((t) => t.imei === IMEI);
  assert.ok(row);
  assert.equal(row.bought_back, 1);
  assert.equal(row.unit_status, 'in_stock');
  assert.equal(row.paid_usd, 250);
});

test('it sells again like any other handset, at its new cost, and both sales stay on the record', async () => {
  const sale = await req('POST', '/orders', {
    items: [{ productId: phone.id, quantity: 1, unitId: secondLife.id }],
    paymentMethod: 'card',
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  secondSale = sale.json.order;
  assert.equal(sale.json.items[0].cost, 250, 'margin is against what the shop paid to buy it back');

  const found = (await req('GET', `/units/find?imei=${IMEI}`)).json;
  assert.equal(found.unit.id, secondLife.id);
  assert.equal(found.unit.status, 'sold');
  assert.equal(found.sale.number, secondSale.order_number);
  assert.equal(found.earlier.length, 1);
  assert.equal(found.earlier[0].sale.number, firstSale.order_number);
  assert.equal((await req('GET', `/products/${phone.id}`)).json.product.stock, 0);
});

test('the warranty lookup and a repair ticket go by the current life', async () => {
  const warranty = await req('GET', `/repairs/warranty/${IMEI}`);
  assert.equal(warranty.status, 200);
  assert.equal(warranty.json.unit.id, secondLife.id);
  assert.equal(warranty.json.unit.order_number, secondSale.order_number);

  const ticket = await req('POST', '/repairs', {
    customerName: 'Second Buyer',
    device: 'iPhone 13',
    fault: 'Battery',
    imei: IMEI,
  });
  assert.equal(ticket.status, 201, JSON.stringify(ticket.json));
  assert.equal(ticket.json.ticket.unit_id, secondLife.id);
});

test('refunding the first sale gives the money back without conjuring a second phone', async () => {
  const refund = await req('POST', `/orders/${firstSale.id}/refund`, {});
  assert.equal(refund.status, 200, JSON.stringify(refund.json));
  assert.equal(refund.json.order.status, 'refunded');

  const all = await unitsOf();
  const old = all.find((u) => u.id === firstLife.id);
  assert.equal(old.status, 'sold', 'the handset is with its second buyer, so the first row stays as it was');
  assert.equal(old.sold_order_id, firstSale.id, 'and still says which sale it left on');
  assert.equal((await unitsOf('in_stock')).length, 0, 'nothing appeared on the shelf');
  assert.equal((await req('GET', `/products/${phone.id}`)).json.product.stock, 0);
});

test('a phone bought back can be bought back again — a third life, and the finder lists two before it', async () => {
  const res = await req('POST', '/repairs/trade-ins', { productId: phone.id, imei: IMEI, paidUsd: 200 });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.boughtBack.number, secondSale.order_number, 'it names the most recent sale');

  const found = (await req('GET', `/units/find?imei=${IMEI}`)).json;
  assert.equal(found.unit.id, res.json.unit.id);
  assert.equal(found.available, true);
  assert.deepEqual(
    found.earlier.map((l) => l.sale.number),
    [secondSale.order_number, firstSale.order_number],
    'newest first',
  );
});

test('a legacy database loses the one-row-per-IMEI rule without losing a row', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pos-buy-back-migrate-'));
  const dbPath = path.join(dir, 'legacy.sqlite');
  try {
    // Foreign keys off: this file has the units table and nothing it points at.
    const legacy = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    legacy.exec(`
      CREATE TABLE product_units (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id),
        imei TEXT NOT NULL UNIQUE,
        condition TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new', 'used', 'refurbished')),
        cost REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'in_stock'
          CHECK (status IN ('in_stock', 'sold', 'returned', 'scrapped')),
        note TEXT,
        received_document_id INTEGER REFERENCES documents(id),
        sold_order_id INTEGER REFERENCES orders(id),
        sold_document_id INTEGER REFERENCES documents(id),
        sold_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_units_product ON product_units(product_id, status);
      CREATE INDEX idx_units_imei ON product_units(imei);
      INSERT INTO product_units (product_id, imei, condition, cost, status, note)
        VALUES (1, '351111111111111', 'new', 300, 'sold', 'went out on ORD-9'),
               (1, '352222222222222', 'used', 120, 'in_stock', NULL);
    `);
    legacy.close();

    const result = spawnSync(process.execPath, ['-e', "import('./src/db.js')"], {
      cwd: serverRoot,
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `migration failed: ${result.stderr}`);

    const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'product_units'").get().sql;
    assert.doesNotMatch(sql, /imei TEXT NOT NULL UNIQUE/, 'the column-wide rule is gone');

    const rows = db.prepare('SELECT * FROM product_units ORDER BY id').all();
    assert.equal(rows.length, 2, 'both handsets survive');
    assert.equal(rows[0].imei, '351111111111111');
    assert.equal(rows[0].status, 'sold');
    assert.equal(rows[0].note, 'went out on ORD-9');
    assert.equal(rows[1].cost, 120);

    // The sold number can come in again; the one on the shelf cannot be doubled.
    db.prepare("INSERT INTO product_units (product_id, imei, cost, status) VALUES (1, '351111111111111', 90, 'in_stock')").run();
    assert.throws(
      () => db.prepare("INSERT INTO product_units (product_id, imei, cost, status) VALUES (1, '352222222222222', 90, 'in_stock')").run(),
      /UNIQUE/,
      'two live rows with one number is what the database itself refuses',
    );
    // A second IMEI the same way.
    db.prepare("UPDATE product_units SET imei2 = '359999999999999' WHERE id = 2").run();
    assert.throws(
      () => db.prepare("INSERT INTO product_units (product_id, imei, imei2, status) VALUES (1, '353333333333333', '359999999999999', 'in_stock')").run(),
      /UNIQUE/,
    );
    db.prepare("INSERT INTO product_units (product_id, imei, imei2, status) VALUES (1, '354444444444444', '359999999999999', 'sold')").run();

    const indexes = db.prepare('PRAGMA index_list(product_units)').all();
    const byName = Object.fromEntries(indexes.map((i) => [i.name, i]));
    assert.equal(byName.idx_units_live_imei?.unique, 1);
    assert.equal(byName.idx_units_live_imei2?.unique, 1);
    assert.equal(byName.idx_units_imei2?.unique, 0, 'the second IMEI is no longer unique over the whole table');
    db.close();

    // Running the migration again must be a no-op, not a second rebuild.
    const rerun = spawnSync(process.execPath, ['-e', "import('./src/db.js')"], {
      cwd: serverRoot,
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.equal(rerun.status, 0, `re-running migration failed: ${rerun.stderr}`);
    const again = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    assert.equal(again.prepare('SELECT COUNT(*) n FROM product_units').get().n, 4, 'no rows duplicated or lost');
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
