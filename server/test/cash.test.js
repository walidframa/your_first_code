/**
 * The cash drawer.
 *
 * The point of a session is that the drawer can be counted at the end and the
 * count checked, so these tests move money the ways a real shift does and then
 * check the arithmetic the close depends on.
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4598;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let adminToken;
let cashierToken;

async function req(method, route, body, token, headers = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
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

const product = async (sku) =>
  (await req('GET', `/products/lookup?code=${sku}`, null, adminToken)).json.product;

/** Shut whatever is open, so each test starts from a known drawer. */
async function reset() {
  const { json } = await req('GET', '/cash/current', null, adminToken);
  if (json.session) {
    await req('POST', '/cash/close', { countedUsd: 0, countedLbp: 0 }, adminToken);
  }
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-cash-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'cash.sqlite'),
    JWT_SECRET: 'cash-test-secret-long-enough-for-the-guard',
    PORT: String(PORT),
    NODE_ENV: 'test',
  };

  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);

  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();

  adminToken = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' })).json.token;

  /*
   * The figures below are an eight-per-cent shop's. Said out loud, because tax
   * is now the shop's own setting and it is off until somebody turns it on —
   * these tests should assert what they set up rather than lean on a default.
   */
  await req('PUT', '/settings', { tax_enabled: 'true', tax_percent: 8 }, adminToken);

  cashierToken = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' })).json
    .token;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

beforeEach(reset);

test('opening records the float as money in the drawer', async () => {
  const res = await req('POST', '/cash/open', { openingUsd: 100, openingLbp: 2_000_000 }, adminToken);
  assert.equal(res.status, 201);
  assert.equal(res.json.session.status, 'open');
  assert.equal(res.json.session.opening_usd, 100);

  const current = await req('GET', '/cash/current', null, adminToken);
  assert.deepEqual(current.json.expected, { usd: 100, lbp: 2_000_000 });
});

test('only one drawer can be open at a time', async () => {
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  const second = await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  assert.equal(second.status, 400);
  assert.match(second.json.error, /already open/i);
});

test('a cash sale cannot be taken with the drawer shut', async () => {
  const item = await product('BEV-001');
  const res = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'USD', amount: 20 }],
    },
    cashierToken,
  );
  assert.equal(res.status, 400);
  assert.match(res.json.error, /cashbox is closed/i);
});

test('a card sale is unaffected by a shut drawer', async () => {
  const item = await product('BEV-001');
  const res = await req(
    'POST',
    '/orders',
    { items: [{ productId: item.id, quantity: 1 }], paymentMethod: 'card' },
    cashierToken,
  );
  assert.equal(res.status, 201, 'card takings never touch the till');
});

test('a cash sale adds what stayed in the drawer, not what was handed over', async () => {
  await req('POST', '/cash/open', { openingUsd: 100, openingLbp: 1_000_000 }, adminToken);
  const item = await product('BEV-001');

  // $7.56 due, paid with a $20 note, change given in dollars.
  const sale = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 2 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'USD', amount: 20 }],
      changeCurrency: 'USD',
    },
    cashierToken,
  );
  assert.equal(sale.status, 201);

  const { expected } = (await req('GET', '/cash/current', null, adminToken)).json;
  assert.equal(expected.usd, 107.56, 'the drawer gains the sale, not the note');
  assert.equal(expected.lbp, 1_000_000);
});

test('change given in pounds leaves the drawer heavier in one currency and lighter in the other', async () => {
  const opening = { usd: 100, lbp: 5_000_000 };
  await req('POST', '/cash/open', { openingUsd: opening.usd, openingLbp: opening.lbp }, adminToken);
  const item = await product('BEV-001');

  const sale = (
    await req(
      'POST',
      '/orders',
      {
        items: [{ productId: item.id, quantity: 2 }],
        paymentMethod: 'cash',
        payments: [{ currency: 'USD', amount: 20 }],
        changeCurrency: 'LBP',
      },
      cashierToken,
    )
  ).json.order;

  const { expected } = (await req('GET', '/cash/current', null, adminToken)).json;
  assert.equal(expected.usd, opening.usd + 20, 'the whole note went in');
  assert.equal(expected.lbp, opening.lbp - sale.change_lbp, 'and the change came out in pounds');
});

test('change split across currencies comes out of both piles', async () => {
  const opening = { usd: 100, lbp: 5_000_000 };
  await req('POST', '/cash/open', { openingUsd: opening.usd, openingLbp: opening.lbp }, adminToken);
  const item = await product('BEV-001');

  const sale = (
    await req(
      'POST',
      '/orders',
      {
        items: [{ productId: item.id, quantity: 2 }],
        paymentMethod: 'cash',
        payments: [{ currency: 'USD', amount: 20 }],
        changeCurrency: 'SPLIT',
        changeUsd: 5,
        changeLbp: 500000,
      },
      cashierToken,
    )
  ).json.order;

  assert.equal(sale.change_usd, 5);
  assert.equal(sale.change_lbp, 500000, 'the pounds are the notes the cashier chose');

  const { expected } = (await req('GET', '/cash/current', null, adminToken)).json;
  assert.equal(expected.usd, opening.usd + 20 - 5, 'the note went in, five dollars came back out');
  assert.equal(expected.lbp, opening.lbp - sale.change_lbp, 'and so did the pounds half');
});

/** What the register page says with every request — see api.js. */
const AT_REGISTER = { 'X-At-Register': '1' };

/** The shop's main cash, as the Accounts screen reads it: null until it exists. */
async function mainCash() {
  const { registry } = (await req('GET', '/accounts/registry', null, adminToken)).json;
  return registry.cash.find((a) => a.name === 'Main cash') ?? null;
}

test('refunding a cash sale takes the money back out', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  const item = await product('SNK-001');

  const order = (
    await req(
      'POST',
      '/orders',
      {
        items: [{ productId: item.id, quantity: 1 }],
        paymentMethod: 'cash',
        payments: [{ currency: 'USD', amount: 50 }],
        changeCurrency: 'USD',
      },
      cashierToken,
    )
  ).json.order;

  const afterSale = (await req('GET', '/cash/current', null, adminToken)).json.expected.usd;
  // Refunded at the register, with the till open — so it comes out of the till.
  await req('POST', `/orders/${order.id}/refund`, null, adminToken, AT_REGISTER);

  const afterRefund = (await req('GET', '/cash/current', null, adminToken)).json.expected.usd;
  assert.equal(afterRefund, 100, 'the drawer is back where it started');
  assert.ok(afterSale > afterRefund);
});

test('a sale rung up by mistake is voided with the cash undone exactly as taken', async () => {
  await req('POST', '/cash/open', { openingUsd: 100, openingLbp: 500000 }, adminToken);
  const item = await product('SNK-001');

  /*
   * The typo: three hundred thousand dollars for a few dollars of goods, the
   * change in pounds. Refunding the total from that would leave the drawer
   * heavy by the whole figure in dollars and light by billions of pounds.
   */
  const sale = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'USD', amount: 300000 }],
      changeCurrency: 'LBP',
    },
    cashierToken,
  );
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  const order = sale.json.order;
  assert.ok(order.change_lbp > 0, 'the change was given in pounds');

  const heavy = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(heavy.usd, 300100, 'the drawer took the whole typo');
  assert.ok(heavy.lbp < 0, 'and gave more pounds than it had');

  const voided = await req(
    'POST',
    `/orders/${order.id}/refund`,
    { undoTender: true },
    adminToken,
    AT_REGISTER,
  );
  assert.equal(voided.status, 200, JSON.stringify(voided.json));

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(after.usd, 100, 'the dollars are back where they started');
  assert.equal(after.lbp, 500000, 'and so are the pounds');
});

test('money can be put in and taken out by hand, with a reason', async () => {
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);

  const topUp = await req(
    'POST',
    '/cash/movements',
    { direction: 'in', amountUsd: 100, reason: 'petty_cash', note: 'Float top-up' },
    adminToken,
  );
  assert.equal(topUp.status, 201);

  const paidOut = await req(
    'POST',
    '/cash/movements',
    { direction: 'out', amountUsd: 30, reason: 'expense', note: 'Milk and cleaning' },
    adminToken,
  );
  assert.equal(paidOut.status, 201);

  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 120);
});

test('a reason is required, and must be one the reports can add up', async () => {
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);

  const noReason = await req('POST', '/cash/movements', { direction: 'out', amountUsd: 5 }, adminToken);
  assert.equal(noReason.status, 400);
  assert.match(noReason.json.error, /reason/i);

  const madeUp = await req(
    'POST',
    '/cash/movements',
    { direction: 'out', amountUsd: 5, reason: 'because' },
    adminToken,
  );
  assert.equal(madeUp.status, 400);
});

test('taking out more than the drawer holds is recorded, and warned about', async () => {
  await req('POST', '/cash/open', { openingUsd: 20 }, adminToken);
  const res = await req(
    'POST',
    '/cash/movements',
    { direction: 'out', amountUsd: 100, reason: 'expense' },
    adminToken,
  );

  assert.equal(res.status, 201, 'the money left, so it is written down');
  assert.match(res.json.warning, /more than the drawer holds/i);
  assert.equal(res.json.expected.usd, -80, 'and the till says so');

  // And it keeps saying so on reload — a warning shown once is a warning missed.
  const current = await req('GET', '/cash/current', null, adminToken);
  assert.equal(current.json.short, true);
});

test('a cashier is told the drawer is short without being told the figure', async () => {
  await req('POST', '/cash/open', { openingUsd: 20 }, adminToken);
  await req('POST', '/cash/movements', { direction: 'out', amountUsd: 100, reason: 'expense' }, cashierToken);

  const current = await req('GET', '/cash/current', null, cashierToken);
  assert.equal(current.json.short, true, 'told that it is short');
  assert.equal(current.json.expected, null, 'but still counts blind');
});

test('closing reports over and short against the count', async () => {
  await req('POST', '/cash/open', { openingUsd: 100, openingLbp: 1_000_000 }, adminToken);
  await req('POST', '/cash/movements', { direction: 'in', amountUsd: 50, reason: 'owner_funds' }, adminToken);

  // $145 counted where $150 was expected: five dollars short.
  const closed = await req(
    'POST',
    '/cash/close',
    { countedUsd: 145, countedLbp: 1_000_000, note: 'End of day' },
    adminToken,
  );
  assert.equal(closed.status, 200);

  const { session } = closed.json;
  assert.equal(session.status, 'closed');
  assert.equal(session.expected_usd, 150);
  assert.equal(session.counted_usd, 145);
  assert.equal(session.over_short_usd, -5);
  assert.equal(session.over_short_lbp, 0);
});

test('an over count is reported as over, not silently ignored', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  const closed = await req('POST', '/cash/close', { countedUsd: 112.5 }, adminToken);
  assert.equal(closed.json.session.over_short_usd, 12.5);
});

test('what is carried forward stays and the rest is banked', async () => {
  await req('POST', '/cash/open', { openingUsd: 500, openingLbp: 10_000_000 }, adminToken);

  const closed = await req(
    'POST',
    '/cash/close',
    { countedUsd: 500, countedLbp: 10_000_000, carriedUsd: 200, carriedLbp: 2_000_000 },
    adminToken,
  );

  const banked = closed.json.movements.find((m) => m.kind === 'bank_drop');
  assert.equal(banked.amount_usd, -300, 'the rest left for the bank');
  assert.equal(banked.amount_lbp, -8_000_000);

  const summary = await req('GET', `/cash/sessions/${closed.json.session.id}`, null, adminToken);
  assert.equal(summary.json.expected.usd, 200, 'and the drawer is left holding the new float');
});

test('more cannot be carried forward than was counted', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  const res = await req('POST', '/cash/close', { countedUsd: 80, carriedUsd: 120 }, adminToken);
  assert.equal(res.status, 400);
  assert.match(res.json.error, /carry forward/i);
});

test('a cashier counts blind — the expected figure is withheld until it is closed', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);

  const asCashier = await req('GET', '/cash/current', null, cashierToken);
  assert.equal(asCashier.json.session.status, 'open');
  assert.equal(asCashier.json.expected, null, 'a cashier cannot see what to make the count match');

  const asAdmin = await req('GET', '/cash/current', null, adminToken);
  assert.equal(asAdmin.json.expected.usd, 100);
});

test('the shift report totals sales by how they were paid', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  const item = await product('BAK-002');

  await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'USD', amount: 20 }],
      changeCurrency: 'USD',
    },
    cashierToken,
  );
  await req(
    'POST',
    '/orders',
    { items: [{ productId: item.id, quantity: 2 }], paymentMethod: 'card' },
    cashierToken,
  );

  const closed = await req('POST', '/cash/close', { countedUsd: 0 }, adminToken);
  const summary = (await req('GET', `/cash/sessions/${closed.json.session.id}`, null, adminToken)).json;

  const methods = summary.sales.map((s) => s.payment_method).sort();
  assert.deepEqual(methods, ['card', 'cash']);
  assert.ok(summary.salesTotal > 0);
  assert.ok(summary.byKind.some((k) => k.kind === 'sale'));
});

test('the close says how much came in by card and on Whish, sales and repairs together', async () => {
  /*
   * Asked for from the counter: "when closing the cashbox, show how much are
   * the Card payments and the Whish payments". None of it is in the drawer;
   * it is the figure the shop checks its Whish app against at the end of the
   * day, and a repair paid on Whish is in that same balance.
   */
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  const item = await product('BAK-002');
  const sell = (tenders) =>
    req('POST', '/orders', { items: [{ productId: item.id, quantity: 1 }], tenders }, cashierToken);

  const whish = await sell([{ method: 'card', amountUsd: 60, label: 'Whish' }]);
  assert.equal(whish.status, 201, JSON.stringify(whish.json));
  const bank = await sell([{ method: 'card', amountUsd: 25 }]);
  assert.equal(bank.status, 201, JSON.stringify(bank.json));
  const notes = await sell([{ method: 'cash', amountUsd: 10 }]);
  assert.equal(notes.status, 201, JSON.stringify(notes.json));

  const ticket = (
    await req('POST', '/repairs', { customerName: 'Whish Payer', device: 'A54', fault: 'Glass', quoted: 40 }, adminToken)
  ).json.ticket;
  const paid = await req(
    'POST',
    `/repairs/${ticket.id}/payment`,
    { payments: [{ currency: 'USD', amount: 20, method: 'whish' }] },
    adminToken,
  );
  assert.equal(paid.status, 201, JSON.stringify(paid.json));

  // Before the count, on the panel the close dialog reads from.
  const open = (await req('GET', '/cash/current', null, cashierToken)).json;
  const byApp = Object.fromEntries(open.byApp.map((a) => [a.label, a]));
  assert.equal(byApp.Whish.total, 80, 'the sale and the repair, both on Whish');
  assert.equal(byApp.Whish.sales.count, 1);
  assert.equal(byApp.Whish.repairs.count, 1);
  assert.equal(byApp.Whish.repairs.total, 20);
  assert.equal(byApp.Card.total, 25, 'a bank card with no app named');
  assert.ok(!('cash' in byApp) && !('Cash' in byApp), 'the notes are in the drawer, not here');
  assert.equal(open.byApp[0].label, 'Whish', 'the biggest app first');

  // After it, on the summary the close hands back and on the report.
  const closed = await req('POST', '/cash/close', { countedUsd: 60 }, adminToken);
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.deepEqual(
    closed.json.byApp.map((a) => [a.label, a.total]),
    [['Whish', 80], ['Card', 25]],
  );
  const report = (await req('GET', `/cash/sessions/${closed.json.session.id}/report`, null, adminToken)).json
    .report;
  assert.deepEqual(
    report.byApp.map((a) => [a.label, a.total]),
    [['Whish', 80], ['Card', 25]],
  );

  // A sitting opened afterwards starts from nothing — the money was the last
  // one's. Sittings are timed to the second, so let the clock tick first.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await req('POST', '/cash/open', { openingUsd: 0 }, adminToken);
  const next = (await req('GET', '/cash/current', null, adminToken)).json;
  assert.deepEqual(next.byApp, []);
  await req('POST', '/cash/close', { countedUsd: 0 }, adminToken);
});

test('a customer settling their account at the register fills the drawer', async () => {
  await req('POST', '/cash/open', { openingUsd: 0 }, adminToken);
  const customer = (
    await req('POST', '/customers', { name: 'Pays In Cash', credit_limit: 500 }, adminToken)
  ).json.party;
  await req('POST', `/customers/${customer.id}/charges`, { amount: 40, note: 'Old balance' }, adminToken);

  await req(
    'POST',
    `/customers/${customer.id}/payments`,
    { payments: [{ currency: 'USD', amount: 40 }] },
    adminToken,
    { 'X-At-Register': '1' },
  );

  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 40);
});

test('a payment recorded from the customers screen goes to the main cash, not the drawer', async () => {
  /*
   * Reported from the shop: a payment taken at the desk was landing in the
   * register's box, and the count at close was over by money the cashier
   * never touched. The customers screen is a desk — the same rule as an
   * expense or a supplier bill paid from it.
   */
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  const drawerBefore = (await req('GET', '/cash/current', null, adminToken)).json.expected?.usd ?? 0;
  const customer = (
    await req('POST', '/customers', { name: 'Pays At The Desk', credit_limit: 500 }, adminToken)
  ).json.party;
  await req('POST', `/customers/${customer.id}/charges`, { amount: 34.27, note: 'Old balance' }, adminToken);

  const registry = async () => (await req('GET', '/accounts/registry', null, adminToken)).json.registry.cash;
  const mainBefore = (await registry()).find((a) => a.name === 'Main cash')?.balance ?? 0;

  const paid = await req(
    'POST',
    `/customers/${customer.id}/payments`,
    { payments: [{ currency: 'USD', amount: 34.27 }] },
    adminToken,
  );
  assert.equal(paid.status, 201, JSON.stringify(paid.json));

  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected?.usd ?? 0, drawerBefore, 'the drawer is untouched');
  const mainAfter = (await registry()).find((a) => a.name === 'Main cash')?.balance ?? 0;
  assert.equal(Math.round((mainAfter - mainBefore) * 100) / 100, 34.27, 'the main cash took it');
});

test('paying a supplier from the register empties the drawer', async () => {
  await req('POST', '/cash/open', { openingUsd: 300 }, adminToken);
  const supplier = (await req('POST', '/suppliers', { name: 'Paid From Till' }, adminToken)).json.party;
  await req('POST', `/suppliers/${supplier.id}/charges`, { amount: 120, note: 'Delivery' }, adminToken);

  await req(
    'POST',
    `/suppliers/${supplier.id}/payments`,
    { payments: [{ currency: 'USD', amount: 120 }] },
    adminToken,
    { 'X-At-Register': '1' },
  );

  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 180);
});

test('a payment that never touched the till is left out of it', async () => {
  await req('POST', '/cash/open', { openingUsd: 300 }, adminToken);
  const supplier = (await req('POST', '/suppliers', { name: 'Paid By Transfer' }, adminToken)).json.party;
  await req('POST', `/suppliers/${supplier.id}/charges`, { amount: 90 }, adminToken);

  await req(
    'POST',
    `/suppliers/${supplier.id}/payments`,
    { payments: [{ currency: 'USD', amount: 90 }], inCash: false },
    adminToken,
  );

  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 300);
});

test('a purchase invoice paid in cash comes out of the main cash, not the drawer', async () => {
  /*
   * The drawer is the register's. A supplier paid from the documents screen
   * is paid from the shop's own cash, whether or not a cashier happens to
   * have the till open at the time.
   */
  await req('POST', '/cash/open', { openingUsd: 500 }, adminToken);
  const officeBefore = (await mainCash())?.balance ?? 0;
  const supplier = (await req('POST', '/suppliers', { name: 'Cash Delivery' }, adminToken)).json.party;
  const item = await product('SNK-001');

  const doc = (
    await req(
      'POST',
      '/documents',
      {
        docType: 'purchase_invoice',
        partyId: supplier.id,
        items: [{ productId: item.id, quantity: 5, price: 2 }],
        payments: [{ currency: 'USD', amount: 10.8 }],
        paymentMethod: 'cash',
      },
      adminToken,
    )
  ).json.document;

  // Nothing leaves the drawer until the document is real.
  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 500);

  await req('POST', `/documents/${doc.id}/confirm`, null, adminToken);
  assert.equal((await req('GET', '/cash/current', null, adminToken)).json.expected.usd, 500, 'the drawer is untouched');
  assert.equal((await mainCash()).balance, Math.round((officeBefore - 10.8) * 100) / 100, 'the main cash paid it');
});

test('deleting a cash-paid document keeps the money it moved on the record', async () => {
  await req('POST', '/cash/open', { openingUsd: 500 }, adminToken);
  const officeBefore = (await mainCash())?.balance ?? 0;
  const supplier = (await req('POST', '/suppliers', { name: 'Then Deleted' }, adminToken)).json.party;
  const item = await product('SNK-001');

  const doc = (
    await req(
      'POST',
      '/documents',
      {
        docType: 'purchase_invoice',
        partyId: supplier.id,
        items: [{ productId: item.id, quantity: 2, price: 5 }],
        payments: [{ currency: 'USD', amount: 10.8 }],
        paymentMethod: 'cash',
      },
      adminToken,
    )
  ).json.document;
  await req('POST', `/documents/${doc.id}/confirm`, null, adminToken);
  const office = await mainCash();
  assert.equal(office.balance, Math.round((officeBefore - 10.8) * 100) / 100);

  // The document can go; the cash's history of it cannot.
  const deleted = await req('DELETE', `/documents/${doc.id}`, null, adminToken);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.equal((await mainCash()).balance, officeBefore, 'the cash comes back with the document');

  const { movements } = (await req('GET', `/cash/current?accountId=${office.id}`, null, adminToken)).json;
  const forDoc = movements.filter((m) => (m.note || '').includes(doc.doc_number));
  assert.equal(forDoc.length, 2, 'both the payment and its reversal are still listed');
});

test('sessions are listed with what each one was out by', async () => {
  await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  await req('POST', '/cash/close', { countedUsd: 99 }, adminToken);

  const { sessions } = (await req('GET', '/cash/sessions', null, adminToken)).json;
  assert.ok(sessions.length > 0);
  assert.equal(sessions[0].over_short_usd, -1);
  assert.ok(sessions[0].opened_by_name);
});

test('cashiers cannot read the shift history', async () => {
  assert.equal((await req('GET', '/cash/sessions', null, cashierToken)).status, 403);
});

/* ------------------------------------------------ what the strip is about */

/**
 * The panel on the register answers a question about the register.
 *
 * It used to answer one about the shop: the sitting's profit counted invoices
 * written in the back office, and the drawer counted their cash, because a
 * document with no till named fell to the shop's default one — which is the
 * counter. An owner who had rung up nothing and been shown a profit was looking
 * at somebody else's paperwork.
 *
 * Measured as differences rather than totals: these run against a database the
 * tests above have already traded on, and the point is what each event moves.
 */
const drawer = async (accountId = null) => {
  const { json } = await req(
    'GET',
    `/cash/current${accountId ? `?accountId=${accountId}` : ''}`,
    null,
    adminToken,
  );
  return json;
};

test('the register’s profit is this counter’s own trade, not the day’s invoices', async () => {
  // A sitting of its own, whatever the tests above left behind.
  await req('POST', '/cash/close', { countedUsd: 0 }, adminToken);
  await req('POST', '/cash/open', { openingUsd: 0 }, adminToken);

  const product = (
    await req('POST', '/products', { name: 'Lamp', sku: 'LMP-1', price: 50, cost: 20, stock: 10 }, adminToken)
  ).json.product;
  // With room on their account, or confirming the invoice below is refused and
  // the test would pass by proving nothing.
  const customer = (
    await req('POST', '/customers', { name: 'Nadia', credit_limit: 5000 }, adminToken)
  ).json.party;

  await req(
    'POST',
    '/orders',
    {
      items: [{ productId: product.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'USD', amount: 60 }],
    },
    adminToken,
  );

  const atCounter = (await drawer()).profit;
  assert.ok(atCounter.grossProfit > 0, 'the counter sold something');
  assert.ok(atCounter.fromRegister > 0);

  // And an invoice on account, which is trade the counter never saw.
  const doc = (
    await req(
      'POST',
      '/documents',
      {
        docType: 'sales_invoice',
        partyId: customer.id,
        items: [{ productId: product.id, quantity: 2, price: 50 }],
      },
      adminToken,
    )
  ).json.document;
  const confirmed = await req('POST', `/documents/${doc.id}/confirm`, null, adminToken);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));

  const after = (await drawer()).profit;
  assert.equal(
    after.grossProfit,
    atCounter.grossProfit,
    'the counter did not sell any more than it had',
  );
  assert.equal(after.fromRegister, atCounter.fromRegister);
  // Still reported, so nothing has gone missing — it has stopped being added in.
  assert.ok(after.fromInvoices >= 100, 'the invoice is named beside the figure');
});

test('an invoice settled at another till stays out of the counter’s drawer', async () => {
  // Its own sitting at the counter, so what lands there is only what this test
  // puts there.
  await req('POST', '/cash/open', { openingUsd: 0 }, adminToken);
  const before = (await drawer()).expected.usd;

  const office = (await req('POST', '/accounts/cash', { name: 'Office float', kind: 'safe' }, adminToken))
    .json.account;
  await req('POST', '/cash/open', { accountId: office.id, openingUsd: 0 }, adminToken);

  const product = (
    await req('POST', '/products', { name: 'Cable', sku: 'CBL-1', price: 8, cost: 3, stock: 20 }, adminToken)
  ).json.product;
  /* Room for the tax, which is the part the $8 handed over does not cover. */
  const customer = (
    await req('POST', '/customers', { name: 'Ziad', credit_limit: 100 }, adminToken)
  ).json.party;

  const doc = (
    await req(
      'POST',
      '/documents',
      {
        docType: 'sales_invoice',
        partyId: customer.id,
        items: [{ productId: product.id, quantity: 1, price: 8 }],
        payments: [{ currency: 'USD', amount: 8 }],
        paymentMethod: 'cash',
      },
      adminToken,
    )
  ).json.document;
  const confirmed = await req(
    'POST',
    `/documents/${doc.id}/confirm`,
    { accountId: office.id },
    adminToken,
  );
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));

  assert.equal((await drawer()).expected.usd, before, 'the counter never took that money');
  assert.equal((await drawer(office.id)).expected.usd, 8, 'the office did');
});

/*
 * Reported from the counter: "$7.78 · 700,000 LL", 700,000 LL handed over,
 * "$0.00 still due" on the screen — and the button stayed grey. The pounds
 * asked for are rounded to the shop's step, and 700,000 LL at the rate came to
 * $7.7778, a fraction of a cent under the dollar total.
 */
test('paying exactly the pounds the screen asked for is not short', async () => {
  await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  const was = (await req('GET', '/settings', null, adminToken)).json.settings;
  // No tax on this one: the odd figure has to be the total itself.
  await req('PUT', '/settings', { exchange_rate: 90000, lbp_rounding: 5000, tax_enabled: 'false' }, adminToken);
  const item = (
    await req('POST', '/products', { name: 'Odd priced', sku: 'ODD-778', price: 7.78, cost: 3, stock: 5 }, adminToken)
  ).json.product;

  // 7.78 × 90,000 = 700,200, which the shop shows as 700,000 LL.
  const sale = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'LBP', amount: 700000 }],
      changeCurrency: 'LBP',
    },
    cashierToken,
    AT_REGISTER,
  );
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  assert.equal(sale.json.order.change_due, 0, 'and no change is owed either way');

  // Genuinely short is still short: a whole note under.
  const short = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: item.id, quantity: 1 }],
      paymentMethod: 'cash',
      payments: [{ currency: 'LBP', amount: 600000 }],
      changeCurrency: 'LBP',
    },
    cashierToken,
    AT_REGISTER,
  );
  assert.equal(short.status, 400);
  assert.match(short.json.error, /less than/);

  await req(
    'PUT',
    '/settings',
    { exchange_rate: was.exchange_rate, lbp_rounding: was.lbp_rounding, tax_enabled: was.tax_enabled },
    adminToken,
  );
});

/*
 * The salesman who pays the water man out of the drawer has to be able to
 * write that down where he is standing, or the drawer is short at the count
 * and nobody can say why.
 */
test('a cashier records an expense from the register, and it comes out of the drawer', async () => {
  await req('POST', '/cash/open', { openingUsd: 60 }, adminToken);
  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected.usd;

  const paid = await req(
    'POST',
    '/expenses',
    { category: 'supplies', amountUsd: 4, paidWith: 'cash', note: 'Water for the counter' },
    cashierToken,
    AT_REGISTER,
  );
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  assert.equal(paid.json.expense.category, 'supplies');

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected.usd;
  assert.equal(Math.round((before - after) * 100) / 100, 4, 'out of the drawer in front of them');

  // Away from the register the cashier has no business with expenses.
  const elsewhere = await req(
    'POST',
    '/expenses',
    { category: 'supplies', amountUsd: 4, paidWith: 'cash' },
    cashierToken,
  );
  assert.equal(elsewhere.status, 403);
  // And they still cannot read the list.
  assert.equal((await req('GET', '/expenses', null, cashierToken)).status, 403);
});
