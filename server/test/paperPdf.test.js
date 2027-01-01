/*
 * The shop's paperwork as files.
 *
 * A voucher, a receipt and a document each come down as a real PDF, to the
 * people allowed to see them on screen and nobody else — and with the token
 * on the link when the browser cannot send a header.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4711;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let adminToken;
let cashierToken;

async function req(method, route, body, token) {
  const res = await fetch(BASE + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // Some responses legitimately carry no body.
  }
  return { status: res.status, json };
}

/** Fetch a file and say what came back: status, type, and whether it is a PDF. */
async function file(route, token) {
  const res = await fetch(BASE + route, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    type: res.headers.get('content-type') || '',
    disposition: res.headers.get('content-disposition') || '',
    isPdf: bytes.subarray(0, 4).toString() === '%PDF',
    size: bytes.length,
    text: bytes.toString('latin1'),
  };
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

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-paper-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'paper.sqlite'),
    JWT_SECRET: 'paper-test-secret-long-enough-guard-it',
    ACCOUNT_SECRET: 'paper-account-secret-long-enough-32ch',
    PORT: String(PORT),
    NODE_ENV: 'test',
    REQUIRE_CASH_SESSION: 'false',
  };
  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);
  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();
  adminToken = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' })).json.token;
  cashierToken = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' })).json.token;
  await req('POST', '/cash/open', { openingUsd: 500 }, adminToken);
  await req('PUT', '/settings', { company_name: 'Paper Test Shop', receipt_footer: 'Thank you for shopping' }, adminToken);
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

let product;
let order;

test('a receipt comes down as a PDF, to whoever may see the sale', async () => {
  product = (
    await req('POST', '/products', { name: 'Paper charger', sku: 'PPR-CHG', price: 15, cost: 9, stock: 10 }, adminToken)
  ).json.product;
  const sold = await req(
    'POST',
    '/orders',
    { items: [{ productId: product.id, quantity: 2 }], paymentMethod: 'card' },
    cashierToken,
  );
  assert.equal(sold.status, 201, JSON.stringify(sold.json));
  order = sold.json.order;

  assert.equal((await file(`/orders/${order.id}/receipt.pdf`)).status, 401, 'nothing without a token');

  const got = await file(`/orders/${order.id}/receipt.pdf`, adminToken);
  assert.equal(got.status, 200);
  assert.match(got.type, /application\/pdf/);
  assert.ok(got.isPdf, 'a real PDF, not an error page');
  assert.match(got.disposition, new RegExp(order.order_number));
  // The shop's name and the receipt number are drawn on the page.
  assert.match(got.text, /Paper Test Shop/);
  assert.match(got.text, new RegExp(order.order_number));
  assert.match(got.text, /Thank you for shopping/);

  // The cashier who rang it up may have it; the link form works for them too.
  const own = await file(`/orders/${order.id}/receipt.pdf?token=${encodeURIComponent(cashierToken)}&tz=Asia/Beirut`);
  assert.equal(own.status, 200);
  assert.ok(own.isPdf);
});

test('a voucher comes down as a PDF, to the desk and not to a stranger', async () => {
  const till = (await req('GET', '/vouchers/meta', null, adminToken)).json.accounts.cash[0];
  const customer = (await req('POST', '/customers', { name: 'Paper Customer', phone: '70111222' }, adminToken)).json
    .party;
  const made = await req(
    'POST',
    '/vouchers',
    { fromType: 'customer', fromId: customer.id, toType: 'cash', toId: till.id, amountUsd: 120, reason: 'customer' },
    adminToken,
  );
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const voucher = made.json.voucher;

  const got = await file(`/vouchers/${voucher.id}/voucher.pdf`, adminToken);
  assert.equal(got.status, 200, got.text.slice(0, 200));
  assert.ok(got.isPdf);
  assert.match(got.disposition, new RegExp(voucher.voucher_number));
  assert.match(got.text, /Receipt voucher/);
  assert.match(got.text, /Paper Customer/);
  assert.match(got.text, /\$120\.00/);

  // Vouchers are a permission; the seeded cashier does not have it.
  const stranger = await file(`/vouchers/${voucher.id}/voucher.pdf`, cashierToken);
  assert.equal(stranger.status, 403);
  assert.equal((await file('/vouchers/99999/voucher.pdf', adminToken)).status, 404);
});

test('a document comes down as a PDF, with its number and its party on the page', async () => {
  const customer = (await req('POST', '/customers', { name: 'Quoted Customer' }, adminToken)).json.party;
  const made = await req(
    'POST',
    '/documents',
    {
      docType: 'quotation',
      partyType: 'customer',
      partyId: customer.id,
      items: [{ productId: product.id, quantity: 3, price: 14 }],
      notes: 'Valid for a week',
    },
    adminToken,
  );
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const doc = made.json.document;

  const got = await file(`/documents/${doc.id}/document.pdf`, adminToken);
  assert.equal(got.status, 200, got.text.slice(0, 200));
  assert.ok(got.isPdf);
  assert.match(got.disposition, new RegExp(doc.doc_number));
  assert.match(got.text, /Quotation/);
  assert.match(got.text, /Quoted Customer/);
  assert.match(got.text, /Valid for a week/);
  assert.match(got.text, /\$42\.00/);
  assert.equal((await file('/documents/99999/document.pdf', adminToken)).status, 404);
});
