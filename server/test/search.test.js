/**
 * Find anything — see routes/search.js.
 *
 * One query, every kind of thing the shop keeps, each behind the permission
 * of the screen it opens on.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4709;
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

const find = (q, auth = token) => req('GET', `/search?q=${encodeURIComponent(q)}`, null, auth);

let bagel;
let customer;
let supplier;
let invoice;
let sale;
let ticket;

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-search-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'shop.sqlite'),
    JWT_SECRET: 'search-secret-long-enough-for-the-production-guard',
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

  bagel = (await req('GET', '/products/lookup?code=BAK-002')).json.product;
  customer = (await req('POST', '/customers', { name: 'Rami Haddad', phone: '70123456' })).json.party;
  supplier = (await req('POST', '/suppliers', { name: 'Corner Bakehouse', phone: '01987654' })).json.party;
  invoice = (
    await req('POST', '/documents', {
      docType: 'purchase_invoice',
      partyId: supplier.id,
      items: [{ productId: bagel.id, quantity: 10, price: 1 }],
    })
  ).json.document;
  sale = (
    await req('POST', '/orders', {
      items: [{ productId: bagel.id, quantity: 1 }],
      paymentMethod: 'card',
      customerId: customer.id,
    })
  ).json.order;
  ticket = (
    await req('POST', '/repairs', {
      customerName: 'Nour Khoury',
      customerPhone: '76555444',
      device: 'Redmi Note 13',
      fault: 'Cracked screen',
    })
  ).json.ticket;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('a product is found by its name, its code or a barcode', async () => {
  for (const q of ['bagel', 'BAK-002', 'bak 002']) {
    const r = await find(q);
    assert.equal(r.status, 200, q);
    assert.ok(r.json.products.some((p) => p.id === bagel.id), `"${q}" did not find the bagel`);
  }
  const code = (await req('GET', '/products/lookup?code=BAK-002')).json.product.barcodes?.[0];
  if (code) {
    const r = await find(code);
    assert.ok(r.json.products.some((p) => p.id === bagel.id), 'the barcode did not find it');
  }
});

test('customers and suppliers are found by name or phone, and say which they are', async () => {
  const byName = await find('rami');
  assert.ok(byName.json.customers.some((c) => c.id === customer.id));
  assert.ok(!byName.json.suppliers.some((s) => s.name === 'Rami Haddad'));
  const byPhone = await find('70123');
  assert.ok(byPhone.json.customers.some((c) => c.id === customer.id));
  const sup = await find('corner bake');
  assert.ok(sup.json.suppliers.some((s) => s.id === supplier.id));
});

test('a paper, a sale and a repair are found by their numbers, and by who they were for', async () => {
  const paper = await find(invoice.doc_number);
  assert.ok(paper.json.documents.some((d) => d.id === invoice.id));
  assert.equal(paper.json.documents.find((d) => d.id === invoice.id).party_name, 'Corner Bakehouse');

  const byParty = await find('bakehouse');
  assert.ok(byParty.json.documents.some((d) => d.id === invoice.id));

  const theSale = await find(sale.order_number);
  assert.ok(theSale.json.orders.some((o) => o.id === sale.id));
  assert.equal(theSale.json.orders.find((o) => o.id === sale.id).customer_name, 'Rami Haddad');
  const saleByCustomer = await find('haddad');
  assert.ok(saleByCustomer.json.orders.some((o) => o.id === sale.id));

  const job = await find(ticket.ticket_number);
  assert.ok(job.json.repairs.some((r) => r.id === ticket.id));
  const byDevice = await find('redmi');
  assert.ok(byDevice.json.repairs.some((r) => r.id === ticket.id));
  const byPhone = await find('76555');
  assert.ok(byPhone.json.repairs.some((r) => r.id === ticket.id));
});

test('somebody without the permission is not shown the kind at all', async () => {
  const r = await find('rami', cashierToken);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.products), 'products are counter work and are always answered');
  assert.equal(r.json.customers, undefined);
  assert.equal(r.json.suppliers, undefined);
  assert.equal(r.json.documents, undefined);
  assert.equal(r.json.orders, undefined);
  assert.equal(r.json.repairs, undefined);
});

test('nothing typed is nothing found, and wildcards are letters', async () => {
  const empty = await find('   ');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.products, []);
  const wild = await find('%');
  assert.equal(wild.status, 200);
  assert.deepEqual(wild.json.products, []);
  const under = await find('_');
  assert.deepEqual(under.json.products, []);
});

test('it needs a sign-in', async () => {
  assert.equal((await find('bagel', null)).status, 401);
});
