/**
 * Warranty, repair jobs and handsets bought back.
 *
 * The thread through all three: a phone the shop is responsible for, and money
 * that has to end up in the right place.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Taken: 4595 units, 4596 profit, 4598 cash, 4599 api.
const PORT = 4594;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let adminToken;
let cashierToken;
let phone;
let part;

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

/* Two decimals, so a float comparison is about the money and not about IEEE. */
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

let n = 0;
async function sellOne(warrantyMonths) {
  const imei = `35990000000${String(++n).padStart(4, '0')}`;
  await req('POST', `/units/product/${phone.id}`, { units: [{ imei, cost: 300 }] }, adminToken);
  const unit = (await req('GET', `/units/lookup?imei=${imei}`, null, adminToken)).json.unit;
  if (warrantyMonths !== undefined) {
    await req('PUT', `/products/${phone.id}`, { warranty_months: warrantyMonths }, adminToken);
  }
  const sale = await req(
    'POST',
    '/orders',
    {
      items: [{ productId: phone.id, quantity: 1, unitId: unit.id }],
      paymentMethod: 'card',
      buyerName: 'Nadia Khoury',
      buyerPhone: '03 111 222',
    },
    cashierToken,
  );
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  return imei;
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-repairs-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'repairs.sqlite'),
    JWT_SECRET: 'repairs-test-secret-long-enough-for-guard',
    ACCOUNT_SECRET: 'repairs-account-secret-long-enough-32',
    PORT: String(PORT),
    NODE_ENV: 'test',
    REQUIRE_CASH_SESSION: 'false',
  };

  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);

  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();

  adminToken = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' })).json.token;
  cashierToken = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' })).json
    .token;

  phone = (
    await req(
      'POST',
      '/products',
      { name: 'Galaxy S22', sku: 'PH-S22', price: 550, cost: 300, tracks_units: true, warranty_months: 6 },
      adminToken,
    )
  ).json.product;

  part = (
    await req(
      'POST',
      '/products',
      { name: 'S22 Screen', sku: 'PART-S22-SCR', price: 90, cost: 55, stock: 4 },
      adminToken,
    )
  ).json.product;
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------- warranty */

test('selling a phone starts its warranty, from the shop’s policy', async () => {
  const imei = await sellOne();
  const res = await req('GET', `/repairs/warranty/${imei}`, null, cashierToken);

  assert.equal(res.status, 200);
  assert.equal(res.json.warranty.months, 6);
  assert.equal(res.json.warranty.active, true);
  assert.ok(res.json.warranty.ends > res.json.warranty.starts, 'it ends after it starts');
});

test('changing the policy does not shorten a warranty already given', async () => {
  const imei = await sellOne();
  await req('PUT', `/products/${phone.id}`, { warranty_months: 1 }, adminToken);

  const res = await req('GET', `/repairs/warranty/${imei}`, null, cashierToken);
  assert.equal(res.json.warranty.months, 6, 'the figure was copied onto the handset when it sold');

  await req('PUT', `/products/${phone.id}`, { warranty_months: 6 }, adminToken);
});

test('a phone sold with no warranty has none, which is not the same as expired', async () => {
  await req('PUT', `/products/${phone.id}`, { warranty_months: 0 }, adminToken);
  const imei = await sellOne();
  const res = await req('GET', `/repairs/warranty/${imei}`, null, cashierToken);

  assert.equal(res.json.warranty.months, 0);
  assert.equal(res.json.warranty.ends, null);
  assert.equal(res.json.warranty.active, false);

  await req('PUT', `/products/${phone.id}`, { warranty_months: 6 }, adminToken);
});

/* --------------------------------------------------------------- repairs */

test('taking a phone in links it to the handset the shop sold', async () => {
  const imei = await sellOne();
  const res = await req(
    'POST',
    '/repairs',
    {
      imei,
      customerName: 'Nadia Khoury',
      customerPhone: '03 111 222',
      fault: 'Screen cracked',
      conditionNote: 'Back glass fine, small scuff on frame',
      passcode: '4471',
    },
    cashierToken,
  );

  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.match(res.json.ticket.ticket_number, /^REP-\d{5}$/);
  assert.ok(res.json.ticket.unit_id, 'it is one of ours');
  assert.equal(res.json.ticket.under_warranty, 1, 'and still covered');
  assert.equal(res.json.ticket.device, 'Galaxy S22', 'the device names itself from the record');
  assert.equal(res.json.events.length, 1, 'intake is on the history');
});

test('a phone the shop never sold is still taken in, by description', async () => {
  const res = await req(
    'POST',
    '/repairs',
    { customerName: 'Walk-in', device: 'Huawei P30', fault: 'Will not charge' },
    cashierToken,
  );

  assert.equal(res.status, 201);
  assert.equal(res.json.ticket.unit_id, null);
  assert.equal(res.json.ticket.under_warranty, 0);
});

test('the board says which branch each phone is at', async () => {
  const main = (await req('GET', '/branches', null, adminToken)).json.branches.find((b) => b.is_main);
  const { tickets } = (await req('GET', '/repairs', null, adminToken)).json;
  assert.ok(tickets.length > 0);
  assert.ok(tickets.every((t) => t.branch_name === main.name), 'every ticket so far was taken in at the main shop');
});

test('a ticket needs a name, a device and a fault', async () => {
  for (const body of [
    { device: 'X', fault: 'Y' },
    { customerName: 'A', fault: 'Y' },
    { customerName: 'A', device: 'X' },
  ]) {
    const res = await req('POST', '/repairs', body, cashierToken);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});

test('a ticket taken in at the counter keeps everything the slip needs', async () => {
  // Exactly the fields the register's form collects, and nothing else.
  const res = await req(
    'POST',
    '/repairs',
    {
      customerName: 'Rami Haddad',
      customerPhone: '03 123 456',
      device: 'iPhone 12 Pro, black',
      fault: 'Screen cracked, touch dead at the top',
      passcode: '4417',
      quoted: 85,
    },
    cashierToken,
  );

  assert.equal(res.status, 201);
  const { ticket } = res.json;
  assert.match(ticket.ticket_number, /^REP-\d+/, 'the number is what the customer comes back with');
  assert.equal(ticket.customer_name, 'Rami Haddad');
  assert.equal(ticket.customer_phone, '03 123 456');
  assert.equal(ticket.device, 'iPhone 12 Pro, black');
  assert.equal(ticket.quoted, 85);
  assert.equal(ticket.status, 'received');

  // The passcode is a credential: stored, but never handed back with the ticket
  // that gets printed and put in a customer's pocket.
  assert.equal(ticket.passcode, undefined);
  assert.ok(ticket.branch_id, 'and it belongs to the shop that has the phone');
});

test('the passcode is kept back from the list and shown only to an admin', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, cashierToken)).json.tickets.find(
    (t) => t.fault === 'Screen cracked',
  );
  assert.equal(ticket.passcode, undefined);

  const asCashier = await req('GET', `/repairs/${ticket.id}/passcode`, null, cashierToken);
  assert.equal(asCashier.status, 403);

  const asAdmin = await req('GET', `/repairs/${ticket.id}/passcode`, null, adminToken);
  assert.equal(asAdmin.json.passcode, '4471');
});

test('fitting a part takes it out of stock there and then', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, adminToken)).json.tickets.find(
    (t) => t.fault === 'Screen cracked',
  );
  const before = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;

  const res = await req('POST', `/repairs/${ticket.id}/parts`, { productId: part.id }, adminToken);
  assert.equal(res.status, 201);
  assert.equal(res.json.partsTotal, 90);

  const after = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;
  assert.equal(after, before - 1, 'the screen left the drawer when it was fitted');
});

test('taking a part back off the job returns it to stock', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, adminToken)).json.tickets.find(
    (t) => t.fault === 'Screen cracked',
  );
  const detail = (await req('GET', `/repairs/${ticket.id}`, null, adminToken)).json;
  const before = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;

  const res = await req('DELETE', `/repairs/parts/${detail.parts[0].id}`, null, adminToken);
  assert.equal(res.status, 200);

  const after = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;
  assert.equal(after, before + 1);
});

test('a whole handset is not a spare part', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, adminToken)).json.tickets[0];
  const res = await req('POST', `/repairs/${ticket.id}/parts`, { productId: phone.id }, adminToken);
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not a spare part/i);
});

test('the job moves through statuses, and each move is on the record', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, adminToken)).json.tickets.find(
    (t) => t.fault === 'Screen cracked',
  );

  for (const status of ['diagnosed', 'awaiting_parts', 'repairing', 'ready']) {
    const res = await req('PATCH', `/repairs/${ticket.id}`, { status, note: `now ${status}` }, adminToken);
    assert.equal(res.status, 200, `${status}: ${JSON.stringify(res.json)}`);
  }

  const detail = (await req('GET', `/repairs/${ticket.id}`, null, adminToken)).json;
  assert.equal(detail.ticket.status, 'ready');
  assert.equal(detail.events.length, 5, 'intake plus four moves');
});

test('handing the phone back is its own action, not a status to type', async () => {
  const ticket = (await req('GET', '/repairs?status=ready', null, adminToken)).json.tickets[0];
  const res = await req('PATCH', `/repairs/${ticket.id}`, { status: 'collected' }, adminToken);
  assert.equal(res.status, 400);
  assert.match(res.json.error, /hand it back/i);
});

test('a warranty job is collected at nothing to pay', async () => {
  const ticket = (await req('GET', '/repairs?status=ready', null, adminToken)).json.tickets[0];
  assert.equal(ticket.under_warranty, 1);

  const charged = await req('POST', `/repairs/${ticket.id}/collect`, { charged: 40 }, adminToken);
  assert.equal(charged.status, 400);
  assert.match(charged.json.error, /under warranty/i);

  const free = await req('POST', `/repairs/${ticket.id}/collect`, { charged: 0 }, adminToken);
  assert.equal(free.status, 200);
  assert.equal(free.json.ticket.status, 'collected');
  assert.equal(free.json.ticket.charged, 0);
});

/*
 * The phone that comes straight back through the door.
 *
 * Collected used to be the end of the line, which made sense while collecting
 * and paying were the same act. They are not, and a job that cannot be moved
 * once the money is in is a job the shop has to re-take-in under a new number.
 */
test('a collected ticket goes back on the bench, and the date it left is cleared', async () => {
  const collected = (await req('GET', '/repairs?status=collected', null, adminToken)).json.tickets[0];
  assert.ok(collected.collected_at, 'it left the shop at some point');

  const res = await req('PATCH', `/repairs/${collected.id}`, { status: 'repairing' }, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ticket.status, 'repairing');
  assert.equal(res.json.ticket.collected_at, null, 'it is not collected any more');

  const back = res.json.events.at(-1);
  assert.match(back.note, /back on the bench/i);
});

/*
 * The case the shop actually asked for: paid at the counter on the way in, and
 * worked on for the rest of the week.
 */
test('money can be taken while the phone is still on the bench', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const ticket = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Pays Up Front', device: 'Nokia G21', fault: 'Charging port', quoted: 30 },
      adminToken,
    )
  ).json.ticket;

  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;

  const paid = await req(
    'POST',
    `/repairs/${ticket.id}/payment`,
    { charged: 30, payments: [{ currency: 'USD', amount: 30 }] },
    adminToken,
  );
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  assert.equal(paid.json.ticket.paid_usd, 30);
  assert.equal(paid.json.outstanding, 0, 'nothing left to pay');
  // The money is in, and the phone has not moved an inch.
  assert.equal(paid.json.ticket.status, 'received');
  assert.equal(paid.json.ticket.collected_at, null);

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(Math.round((after.usd - before.usd) * 100) / 100, 30);

  // And the job carries on being a job.
  for (const status of ['awaiting_parts', 'repairing', 'ready']) {
    const moved = await req('PATCH', `/repairs/${ticket.id}`, { status }, adminToken);
    assert.equal(moved.status, 200, `${status}: ${JSON.stringify(moved.json)}`);
    assert.equal(moved.json.ticket.paid_usd, 30, 'the money stays paid');
  }

  // Handed back with nothing owing — and the drawer must not take the 30 twice.
  const drawerBefore = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const handed = await req('POST', `/repairs/${ticket.id}/collect`, { charged: 30 }, adminToken);
  assert.equal(handed.status, 200, JSON.stringify(handed.json));
  assert.equal(handed.json.ticket.status, 'collected');
  assert.equal(handed.json.ticket.paid_usd, 30);

  const drawerAfter = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(drawerAfter.usd, drawerBefore.usd, 'paid once, not twice');
});

test('several of a part are fitted at once, and come back off together', async () => {
  const ticket = (await req('GET', '/repairs?status=open', null, adminToken)).json.tickets.find(
    (t) => t.fault === 'Screen cracked',
  );
  const before = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;

  const res = await req(
    'POST',
    `/repairs/${ticket.id}/parts`,
    { productId: part.id, quantity: 2 },
    adminToken,
  );
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const fitted = res.json.parts.find((p) => p.product_id === part.id);
  assert.equal(fitted.quantity, 2);
  assert.equal(res.json.partsTotal, 180, 'two screens at 90');

  const during = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;
  assert.equal(during, before - 2, 'both screens left the drawer');

  // More than the shelf holds is refused, with the figures.
  const tooMany = await req(
    'POST',
    `/repairs/${ticket.id}/parts`,
    { productId: part.id, quantity: during + 1 },
    adminToken,
  );
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.json.error, /not enough/i);

  const off = await req('DELETE', `/repairs/parts/${fitted.id}`, null, adminToken);
  assert.equal(off.status, 200);
  const after = (await req('GET', `/products/${part.id}`, null, adminToken)).json.product.stock;
  assert.equal(after, before, 'both came back');
});

test('the facts on a ticket can be put right after it was opened', async () => {
  const opened = await req(
    'POST',
    '/repairs',
    { customerName: 'Walid Typo', customerPhone: '03 000 000', device: 'Galaxy A15', fault: 'No charge' },
    adminToken,
  );
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const id = opened.json.ticket.id;

  const res = await req(
    'PATCH',
    `/repairs/${id}`,
    {
      customerName: 'Walid Ramadan',
      customerPhone: '03 123 456',
      device: 'Galaxy A25',
      fault: 'No charge, port loose',
      conditionNote: 'Cracked back',
    },
    adminToken,
  );
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ticket.customer_name, 'Walid Ramadan');
  assert.equal(res.json.ticket.customer_phone, '03 123 456');
  assert.equal(res.json.ticket.device, 'Galaxy A25');
  assert.equal(res.json.ticket.fault, 'No charge, port loose');
  assert.equal(res.json.ticket.condition_note, 'Cracked back');
  // The ticket number, the date and the history are untouched — it is the
  // same job, put right, not a new one.
  assert.equal(res.json.ticket.ticket_number, opened.json.ticket.ticket_number);
  const edit = res.json.events.find((e) => e.status === 'edited');
  assert.ok(edit, 'the edit is on the record');
  assert.match(edit.note, /name/);
  assert.match(edit.note, /device/);

  // A blank name or device is not an edit, it is a mistake.
  const blank = await req('PATCH', `/repairs/${id}`, { customerName: '  ' }, adminToken);
  assert.equal(blank.status, 400);
  assert.match(blank.json.error, /name/i);
  const noDevice = await req('PATCH', `/repairs/${id}`, { device: '' }, adminToken);
  assert.equal(noDevice.status, 400);

  // The board shows the new name, and finds it by the new one.
  const found = (await req('GET', '/repairs?q=Ramadan', null, adminToken)).json.tickets;
  assert.ok(found.some((t) => t.id === id));
});

test('a ticket can be moved onto a customer account, and off it again', async () => {
  const created = await req('POST', '/customers', { name: 'Late Regular', phone: '70 555 444' }, adminToken);
  const customer = created.json.party;
  const opened = await req(
    'POST',
    '/repairs',
    { customerName: 'Late Reg', device: 'iPhone 12', fault: 'Battery' },
    adminToken,
  );
  const id = opened.json.ticket.id;

  // Onto the account: the name and phone come off it.
  const on = await req('PATCH', `/repairs/${id}`, { customerId: customer.id }, adminToken);
  assert.equal(on.status, 200, JSON.stringify(on.json));
  assert.equal(on.json.ticket.customer_id, customer.id);
  assert.equal(on.json.ticket.customer_name, 'Late Regular');
  assert.equal(on.json.ticket.customer_phone, '70 555 444');
  assert.equal(on.json.ticket.account_name, 'Late Regular');

  // A name typed with the account keeps the account and takes the name.
  const renamed = await req(
    'PATCH',
    `/repairs/${id}`,
    { customerId: customer.id, customerName: 'Late Regular (brother)' },
    adminToken,
  );
  assert.equal(renamed.json.ticket.customer_id, customer.id);
  assert.equal(renamed.json.ticket.customer_name, 'Late Regular (brother)');

  // And off it: a walk-in again, name kept.
  const off = await req('PATCH', `/repairs/${id}`, { customerId: null }, adminToken);
  assert.equal(off.status, 200);
  assert.equal(off.json.ticket.customer_id, null);
  assert.equal(off.json.ticket.customer_name, 'Late Regular (brother)');

  const unknown = await req('PATCH', `/repairs/${id}`, { customerId: 999_999 }, adminToken);
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /does not exist/i);
});

test('a corrected IMEI relinks the ticket to the handset the shop sold', async () => {
  const imei = await sellOne(6);
  const opened = await req(
    'POST',
    '/repairs',
    { customerName: 'Box Reader', device: 'Galaxy S22', fault: 'Speaker', imei: '000000000000000' },
    adminToken,
  );
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  assert.equal(opened.json.ticket.unit_id, null);
  assert.equal(opened.json.ticket.under_warranty, 0);

  const fixed = await req('PATCH', `/repairs/${opened.json.ticket.id}`, { imei }, adminToken);
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.ok(fixed.json.ticket.unit_id, 'joined to the handset');
  assert.equal(fixed.json.ticket.under_warranty, 1);
  assert.equal(fixed.json.warranty?.active, true);
});

test('a repair can be put on a customer from the list', async () => {
  const created = await req(
    'POST',
    '/customers',
    { name: 'Repair Regular', phone: '03 999 111' },
    adminToken,
  );
  assert.equal(created.status, 201);
  const customer = created.json.party;

  // Only the id: the name and the phone come off the account, which is the
  // point of picking one rather than typing it again.
  const res = await req(
    'POST',
    '/repairs',
    { customerId: customer.id, device: 'iPhone 13', fault: 'Back glass' },
    adminToken,
  );
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.ticket.customer_id, customer.id);
  assert.equal(res.json.ticket.customer_name, 'Repair Regular');
  assert.equal(res.json.ticket.customer_phone, '03 999 111');

  const unknown = await req(
    'POST',
    '/repairs',
    { customerId: 999_999, device: 'iPhone 13', fault: 'Back glass' },
    adminToken,
  );
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /does not exist/i);
});

test('a repair for a regular can go on their account instead of across the counter', async () => {
  const made = await req('POST', '/customers', { name: 'Slate Regular', phone: '03 777 888', credit_limit: 5000 }, adminToken);
  const customer = made.json.party;
  const balanceOf = async () =>
    (await req('GET', '/accounts/registry', null, adminToken)).json.registry.customer.find((p) => p.id === customer.id)
      .balance;
  const before = await balanceOf();

  const opened = await req(
    'POST',
    '/repairs',
    { customerId: customer.id, device: 'Galaxy A15', fault: 'Screen', quoted: 60 },
    adminToken,
  );
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const id = opened.json.ticket.id;

  // Part of it on the account while the phone is still on the bench.
  const part = await req('POST', `/repairs/${id}/payment`, { onAccount: true, amount: 20, charged: 60 }, adminToken);
  assert.equal(part.status, 200, JSON.stringify(part.json));
  assert.equal(part.json.ticket.on_account_usd, 20);
  assert.equal(part.json.ticket.paid_usd, 0, 'no cash crossed the counter');
  assert.equal(part.json.outstanding, 40);
  assert.equal(await balanceOf(), round(before + 20), 'the account owes it');
  assert.ok(part.json.events.some((e) => e.status === 'payment' && /on the customer/.test(e.note)));

  // The rest onto the account when the phone goes home.
  const home = await req('POST', `/repairs/${id}/collect`, { charged: 60, outsideCost: 0, onAccount: true }, adminToken);
  assert.equal(home.status, 200, JSON.stringify(home.json));
  assert.equal(home.json.ticket.status, 'collected');
  assert.equal(home.json.ticket.on_account_usd, 60);
  assert.equal(home.json.outstanding, 0, 'nothing left on the ticket');
  assert.equal(await balanceOf(), round(before + 60));

  // A walk-in has no account to put anything on.
  const walkIn = await req('POST', '/repairs', { customerName: 'Walk In', device: 'A15', fault: 'Port' }, adminToken);
  const refused = await req('POST', `/repairs/${walkIn.json.ticket.id}/payment`, { onAccount: true, amount: 10 }, adminToken);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /not on a customer account/);
});

test('the board narrows to one branch when asked', async () => {
  const branches = (await req('GET', '/branches', null, adminToken)).json.branches;
  const main = branches[0];
  const all = (await req('GET', '/repairs?branch=all', null, adminToken)).json.tickets;
  const mine = (await req('GET', `/repairs?branchId=${main.id}`, null, adminToken)).json.tickets;
  assert.ok(mine.length > 0);
  assert.ok(mine.every((t) => t.branch_id === main.id || t.branch_id === null));
  const nowhere = (await req('GET', '/repairs?branchId=999999', null, adminToken)).json.tickets;
  assert.equal(nowhere.length, 0);
  assert.ok(all.length >= mine.length);
});

test('a paid repair puts the money in the drawer', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 50 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const t = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Paid Job', device: 'Redmi 9', fault: 'Battery' },
      cashierToken,
    )
  ).json.ticket;
  await req('PATCH', `/repairs/${t.id}`, { status: 'ready' }, adminToken);

  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const res = await req(
    'POST',
    `/repairs/${t.id}/collect`,
    { charged: 35, payments: [{ currency: 'USD', amount: 35 }] },
    adminToken,
  );

  assert.equal(res.status, 200);
  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(after.usd, before.usd + 35, 'the repair was paid into the till');
});

test('a repair paid by card or on Whish leaves the drawer alone, and the ticket says how it was paid', async () => {
  const t = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Whish Payer', device: 'Pixel 7', fault: 'Back glass', quoted: 60 },
      adminToken,
    )
  ).json.ticket;

  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;

  // Part of it on Whish while the phone is on the bench.
  const part = await req(
    'POST',
    `/repairs/${t.id}/payment`,
    { charged: 60, payments: [{ currency: 'USD', amount: 20, method: 'whish' }] },
    adminToken,
  );
  assert.equal(part.status, 201, JSON.stringify(part.json));
  assert.equal(part.json.ticket.paid_usd, 20);
  assert.equal(part.json.outstanding, 40);
  assert.deepEqual(
    part.json.payments.map((p) => [p.method, p.label, p.amount_usd]),
    [['card', 'Whish', 20]],
    'Whish is card with its name on it, as at the register',
  );
  assert.ok(
    part.json.events.some((e) => e.status === 'payment' && /\$20\.00 on Whish/.test(e.note || '')),
    'the history says how it came',
  );

  // The rest by card when it is handed back.
  const handed = await req(
    'POST',
    `/repairs/${t.id}/collect`,
    { charged: 60, outsideCost: 0, payments: [{ currency: 'USD', amount: 40, method: 'card' }] },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));
  assert.equal(handed.json.ticket.status, 'collected');
  assert.equal(handed.json.ticket.paid_usd, 60);
  assert.equal(handed.json.outstanding, 0);
  assert.deepEqual(
    handed.json.payments.map((p) => [p.method, p.label, p.amount_usd]),
    [
      ['card', 'Whish', 20],
      ['card', null, 40],
    ],
  );

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(after.usd, before.usd, 'none of it went through the drawer');

  // And the Whish figure reaches the dashboard's by-app breakdown.
  const summary = (await req('GET', '/reports/summary', null, adminToken)).json;
  const whish = (summary.paymentApps || []).find((a) => a.label === 'Whish');
  assert.ok(whish && whish.revenue >= 20, `Whish is counted by app: ${JSON.stringify(summary.paymentApps)}`);

  // Something that is not a way to pay is refused before anything moves.
  const odd = await req(
    'POST',
    `/repairs/${t.id}/payment`,
    { payments: [{ currency: 'USD', amount: 5, method: 'cheque' }] },
    adminToken,
  );
  assert.equal(odd.status, 400);
});

test('cash and a card on one hand-back: only the cash goes into the drawer', async () => {
  const t = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Split Payer', device: 'Galaxy A34', fault: 'Speaker', quoted: 50 },
      adminToken,
    )
  ).json.ticket;
  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const handed = await req(
    'POST',
    `/repairs/${t.id}/collect`,
    {
      charged: 50,
      outsideCost: 0,
      payments: [
        { currency: 'USD', amount: 30, method: 'cash' },
        { currency: 'USD', amount: 20, method: 'card' },
      ],
    },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));
  assert.equal(handed.json.ticket.paid_usd, 50);
  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(Math.round((after.usd - before.usd) * 100) / 100, 30, 'the drawer took the cash and only the cash');
  assert.ok(
    handed.json.events.some((e) => e.status === 'collected' && /\$30\.00 in cash, \$20\.00 by card/.test(e.note || '')),
    'the hand-back says what came and how',
  );
});

test('handed back at less than the quote, the till takes what was charged, not what was quoted', async () => {
  const t = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Talked Down', device: 'Samsung A12', fault: 'Screen', quoted: 100 },
      adminToken,
    )
  ).json.ticket;

  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const res = await req('POST', `/repairs/${t.id}/collect`, { charged: 80, takeBalance: true }, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ticket.charged, 80);
  assert.equal(res.json.ticket.paid_usd, 80, 'what was taken is what was charged');
  assert.equal(res.json.outstanding, 0);

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(Math.round((after.usd - before.usd) * 100) / 100, 80, 'and that is what went into the drawer');
});

test('the charge and the money taken can be put right after the phone has gone home', async () => {
  const t = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Typed Wrong', device: 'Oppo A54', fault: 'Battery', quoted: 60 },
      adminToken,
    )
  ).json.ticket;
  const handed = await req(
    'POST',
    `/repairs/${t.id}/collect`,
    { charged: 60, payments: [{ currency: 'USD', amount: 60 }] },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));

  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  // It was really $50, and the customer paid $50.
  const fixed = await req('PATCH', `/repairs/${t.id}`, { charged: 50, paidUsd: 50 }, adminToken);
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.equal(fixed.json.ticket.charged, 50);
  assert.equal(fixed.json.ticket.paid_usd, 50);
  assert.equal(fixed.json.ticket.status, 'collected', 'still handed back');
  assert.ok(
    fixed.json.events.some((e) => e.status === 'correction' && /\$60\.00 → \$50\.00/.test(e.note || '')),
    'the correction is on the record',
  );

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(Math.round((after.usd - before.usd) * 100) / 100, -10, 'the ten dollars never taken leave the drawer');

  const today = new Date().toISOString().slice(0, 10);
  const profit = (await req('GET', `/repairs/profit?from=${today}&to=${today}`, null, adminToken)).json;
  assert.ok(profit.revenue >= 50, 'the report reads the corrected charge');

  const noNegatives = await req('PATCH', `/repairs/${t.id}`, { paidUsd: -5 }, adminToken);
  assert.equal(noNegatives.status, 400);
});

/* ------------------------------------------------------------- trade-ins */

/** The shop's main cash, as the Accounts screen reads it. */
async function mainCashUsd() {
  const { registry } = (await req('GET', '/accounts/registry', null, adminToken)).json;
  return registry.cash.find((a) => a.name === 'Main cash')?.balance ?? 0;
}

test('buying a phone puts it on the shelf and takes cash out of the main cash', async () => {
  /*
   * Bought from the trade-ins screen, which is a desk: the money comes out of
   * the shop's own cash, and the drawer's count is left to the register.
   */
  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const cashBefore = await mainCashUsd();

  const res = await req(
    'POST',
    '/repairs/trade-ins',
    {
      productId: phone.id,
      imei: '35 8800 1111 2222 1',
      condition: 'used',
      paidUsd: 120,
      sellerName: 'Karim',
      sellerPhone: '70 999 888',
    },
    adminToken,
  );

  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.cost, 120, 'the handset cost what was paid for it');
  assert.equal(res.json.unit.condition, 'used');

  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(after.usd, before.usd, 'the drawer is untouched');
  assert.equal(await mainCashUsd(), cashBefore - 120, 'the money left the main cash');

  const found = await req('GET', '/units/lookup?imei=358800111122221', null, adminToken);
  assert.equal(found.json.available, true, 'and it can be sold on');
});

test('bought at the register with the till open, the money comes out of the drawer', async () => {
  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  const res = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '35 8800 1111 2222 9', condition: 'used', paidUsd: 90, sellerName: 'Hadi' },
    adminToken,
    { 'X-At-Register': '1' },
  );
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const after = (await req('GET', '/cash/current', null, adminToken)).json.expected;
  assert.equal(after.usd, before.usd - 90, 'the money left the till');
});

test('a traded-in phone sells like any other, at its own cost', async () => {
  const unit = (await req('GET', '/units/lookup?imei=358800111122221', null, adminToken)).json.unit;
  const sale = await req(
    'POST',
    '/orders',
    { items: [{ productId: phone.id, quantity: 1, unitId: unit.id }], paymentMethod: 'card' },
    cashierToken,
  );

  assert.equal(sale.status, 201);
  assert.equal(sale.json.items[0].cost, 120, 'margin is against what the shop actually paid');
});

test('a trade-in of an IMEI already on the shelf is refused', async () => {
  const res = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '358800111122229', paidUsd: 50 },
    adminToken,
  );
  assert.equal(res.status, 400);
  assert.match(res.json.error, /already in stock/i);
});

test('a trade-in against a quantity product is refused', async () => {
  const res = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: part.id, imei: '358800111133331', paidUsd: 10 },
    adminToken,
  );
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not tracked by IMEI/i);
});

/* ---------------------------------------------------------- the seller's ID */

/*
 * A real 2×2 PNG. Small enough to keep the test honest about the plumbing
 * rather than about image encoding, and genuinely decodable so nothing here
 * passes on a string that only looks like a picture.
 */
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

let idTradeIn;

test('a phone bought in can have the seller’s ID photographed with it', async () => {
  const res = await req(
    'POST',
    '/repairs/trade-ins',
    {
      productId: phone.id,
      imei: '358800111144441',
      paidUsd: 60,
      sellerName: 'Nadim',
      idPhoto: TINY_PNG,
    },
    adminToken,
  );

  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.hasIdPhoto, true);
  idTradeIn = res.json.tradeInId;
  assert.ok(idTradeIn, 'and the purchase says which row to find it under');
});

test('the list says which purchases are documented, without sending the photos', async () => {
  const res = await req('GET', '/repairs/trade-ins/list', null, adminToken);
  assert.equal(res.status, 200);

  const documented = res.json.tradeIns.find((t) => t.id === idTradeIn);
  assert.equal(documented.has_id_photo, 1);
  assert.ok(
    res.json.tradeIns.some((t) => !t.has_id_photo),
    'and the ones without an ID are visible as such — that is the row worth finding',
  );

  /*
   * The point of keeping the bytes in a table of their own. A shop with two
   * hundred purchases should not download two hundred photographs to draw a
   * list of names and prices.
   */
  const serialised = JSON.stringify(res.json);
  assert.ok(!serialised.includes('iVBOR'), 'no image data anywhere in the list');
  assert.ok(serialised.length < 60_000, 'and the list stays small');
});

test('the ID comes back as an image to whoever may reveal saved passwords', async () => {
  const res = await fetch(`${BASE}/repairs/trade-ins/${idTradeIn}/id-photo`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  // Never in a shared cache: it is somebody's identity document.
  assert.match(res.headers.get('cache-control'), /no-store/);

  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(
    bytes,
    Buffer.from(TINY_PNG.split(',')[1], 'base64'),
    'byte for byte what was photographed',
  );
});

test('a cashier can take an ID but cannot open one', async () => {
  // Taking one is counter work, and the cashier is who is at the counter.
  const taken = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '358800111155551', paidUsd: 10, idPhoto: TINY_PNG },
    cashierToken,
  );
  assert.equal(taken.status, 201, JSON.stringify(taken.json));

  // Reading one back is not. Nobody needs to page through a year of other
  // people's identity documents because they once had the till open.
  const peek = await req('GET', `/repairs/trade-ins/${taken.json.tradeInId}/id-photo`, null, cashierToken);
  assert.equal(peek.status, 403);

  // And destroying the record that a purchase was documented is not either.
  const wipe = await req(
    'DELETE',
    `/repairs/trade-ins/${taken.json.tradeInId}/id-photo`,
    null,
    cashierToken,
  );
  assert.equal(wipe.status, 403);
});

test('an ID can be attached after the fact, because the queue does not wait', async () => {
  const taken = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '358800111166661', paidUsd: 15 },
    adminToken,
  );
  assert.equal(taken.json.hasIdPhoto, false);

  const attached = await req(
    'POST',
    `/repairs/trade-ins/${taken.json.tradeInId}/id-photo`,
    { idPhoto: TINY_PNG },
    adminToken,
  );
  assert.equal(attached.status, 201);

  const list = (await req('GET', '/repairs/trade-ins/list', null, adminToken)).json.tradeIns;
  assert.equal(list.find((t) => t.id === taken.json.tradeInId).has_id_photo, 1);
});

test('a second photo replaces the first rather than piling up', async () => {
  const other =
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

  await req('POST', `/repairs/trade-ins/${idTradeIn}/id-photo`, { idPhoto: other }, adminToken);

  const res = await fetch(`${BASE}/repairs/trade-ins/${idTradeIn}/id-photo`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(res.headers.get('content-type'), 'image/jpeg', 'the newer one is what is on file');
});

test('anything that is not a photograph is refused', async () => {
  for (const junk of [
    'not a data url',
    'data:application/pdf;base64,JVBERi0xLjQK',
    'data:text/html;base64,PGgxPmhpPC9oMT4=',
  ]) {
    const res = await req(
      'POST',
      `/repairs/trade-ins/${idTradeIn}/id-photo`,
      { idPhoto: junk },
      adminToken,
    );
    assert.equal(res.status, 400, `${junk} should be refused`);
  }
});

test('a photo too big to be worth keeping is refused, with the size in the message', async () => {
  // Just over the 2MB cap. Base64 is 4 bytes per 3, hence the ratio.
  const huge = `data:image/jpeg;base64,${'A'.repeat(Math.ceil((2 * 1024 * 1024 + 1024) / 3) * 4)}`;
  const res = await req(
    'POST',
    `/repairs/trade-ins/${idTradeIn}/id-photo`,
    { idPhoto: huge },
    adminToken,
  );

  assert.equal(res.status, 400);
  assert.match(res.json.error, /under 2MB/i);
});

test('a rejected photo takes the whole purchase with it', async () => {
  const before = (await req('GET', '/cash/current', null, adminToken)).json.expected.usd;

  const res = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '358800111177771', paidUsd: 40, idPhoto: 'data:text/plain;base64,aGk=' },
    adminToken,
  );
  assert.equal(res.status, 400);

  /*
   * The situation this avoids: a shop holding a handset it has no record of
   * buying, which is exactly what the ID exists to prevent.
   */
  const found = await req('GET', '/units/lookup?imei=358800111177771', null, adminToken);
  assert.notEqual(found.status, 200, 'the handset never joined the shelf');
  assert.equal(
    (await req('GET', '/cash/current', null, adminToken)).json.expected.usd,
    before,
    'and the money never left the till',
  );
});

test('the ID can be deleted, and the purchase stays', async () => {
  const gone = await req('DELETE', `/repairs/trade-ins/${idTradeIn}/id-photo`, null, adminToken);
  assert.equal(gone.status, 200);

  const again = await req('GET', `/repairs/trade-ins/${idTradeIn}/id-photo`, null, adminToken);
  assert.equal(again.status, 404);

  const list = (await req('GET', '/repairs/trade-ins/list', null, adminToken)).json.tradeIns;
  assert.ok(list.find((t) => t.id === idTradeIn), 'the purchase itself is untouched');
});

test('a handset bought by mistake comes off the shelf, and the money goes back', async () => {
  const cashBefore = await mainCashUsd();
  const bought = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '35 8800 1111 2222 5', condition: 'used', paidUsd: 75, sellerName: 'Oops' },
    adminToken,
  );
  assert.equal(bought.status, 201, JSON.stringify(bought.json));
  assert.equal(await mainCashUsd(), cashBefore - 75);

  const undone = await req('DELETE', `/repairs/trade-ins/${bought.json.tradeInId}`, null, adminToken);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(undone.json.returnedUsd, 75);

  assert.equal(await mainCashUsd(), cashBefore, 'the money is back where it came from');
  const found = await req('GET', '/units/lookup?imei=358800111122225', null, adminToken);
  assert.notEqual(found.status, 200, 'the handset is gone from the shelf');
  const list = (await req('GET', '/repairs/trade-ins/list', null, adminToken)).json.tradeIns;
  assert.ok(!list.find((t) => t.id === bought.json.tradeInId), 'and off the list');
});

test('a purchase can be put right afterwards, and the till follows the money', async () => {
  const cashBefore = await mainCashUsd();
  const bought = await req(
    'POST',
    '/repairs/trade-ins',
    { productId: phone.id, imei: '35 8800 1111 2222 6', condition: 'used', paidUsd: 75, sellerName: 'Karm' },
    adminToken,
  );
  assert.equal(bought.status, 201, JSON.stringify(bought.json));

  const fixed = await req(
    'PUT',
    `/repairs/trade-ins/${bought.json.tradeInId}`,
    { sellerName: 'Karim', sellerPhone: '03 111 222', paidUsd: 60, condition: 'refurbished', imei: '35 8800 1111 2222 7' },
    adminToken,
  );
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.equal(fixed.json.tradeIn.seller_name, 'Karim');
  assert.equal(fixed.json.tradeIn.paid_usd, 60);
  assert.equal(fixed.json.tradeIn.condition, 'refurbished');
  assert.equal(fixed.json.tradeIn.imei, '358800111122227');

  assert.equal(await mainCashUsd(), cashBefore - 60, 'fifteen dollars never left came back');
  const unit = (await req('GET', '/units/lookup?imei=358800111122227', null, adminToken)).json.unit;
  assert.equal(unit.cost, 60, 'the handset now costs what was really paid');

  const clash = await req('PUT', `/repairs/trade-ins/${bought.json.tradeInId}`, { imei: '358800111122229' }, adminToken);
  assert.equal(clash.status, 400, 'an IMEI on the shelf already is refused');
});

test('a handset already sold on cannot be undone — the sale is the way back', async () => {
  const sold = (await req('GET', '/repairs/trade-ins/list', null, adminToken)).json.tradeIns.find(
    (t) => t.imei === '358800111122221',
  );
  assert.ok(sold, 'the phone sold earlier is on the list');
  assert.equal(sold.unit_status, 'sold');

  const refused = await req('DELETE', `/repairs/trade-ins/${sold.id}`, null, adminToken);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /sold on/);
});

/* ------------------------------------------------------- what the bench made */

/*
 * A repair takes money and finishes on two different days, so the bench has two
 * honest figures and neither is the other. Profit belongs to the day the phone
 * went home; the drawer was filled on the day it was paid.
 */
test('the bench reports what it made, and what it took', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const part = (
    await req(
      'POST',
      '/products',
      { name: 'Screen A15', sku: 'RP-SCR', price: 40, cost: 25, stock: 5 },
      adminToken,
    )
  ).json.product;

  const ticket = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Profit Job', device: 'Galaxy A15', fault: 'Cracked screen' },
      adminToken,
    )
  ).json.ticket;

  // A screen off the shelf at 25, charged out at 90.
  const fitted = await req('POST', `/repairs/${ticket.id}/parts`, { productId: part.id }, adminToken);
  assert.equal(fitted.status, 201, JSON.stringify(fitted.json));

  const before = (await req('GET', '/repairs/profit', null, adminToken)).json;

  const handed = await req(
    'POST',
    `/repairs/${ticket.id}/collect`,
    { charged: 90, payments: [{ currency: 'USD', amount: 90 }] },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));

  const after = (await req('GET', '/repairs/profit', null, adminToken)).json;
  assert.equal(round(after.revenue - before.revenue), 90);
  assert.equal(round(after.partsCost - before.partsCost), 25);
  assert.equal(round(after.profit - before.profit), 65, '90 charged less a 25 screen');
  assert.equal(round(after.taken.total - before.taken.total), 90);
});

/*
 * The cost of the promise, said out loud. A warranty job is charged nothing and
 * its parts cost real money; a report that hid that would be hiding what the
 * warranty costs to honour.
 */
test('a warranty job shows as the loss it is', async () => {
  const before = (await req('GET', '/repairs/profit', null, adminToken)).json;

  const imei = await sellOne(12);
  const ticket = (
    await req(
      'POST',
      '/repairs',
      { imei, customerName: 'Under Cover', device: 'Galaxy S22', fault: 'Dead battery' },
      adminToken,
    )
  ).json.ticket;

  const battery = (
    await req(
      'POST',
      '/products',
      { name: 'Battery S22', sku: 'RP-BAT', price: 30, cost: 18, stock: 3 },
      adminToken,
    )
  ).json.product;
  await req('POST', `/repairs/${ticket.id}/parts`, { productId: battery.id }, adminToken);
  await req('POST', `/repairs/${ticket.id}/collect`, { charged: 0 }, adminToken);

  const after = (await req('GET', '/repairs/profit', null, adminToken)).json;
  assert.equal(round(after.revenue - before.revenue), 0, 'nothing was charged');
  assert.equal(round(after.partsCost - before.partsCost), 18, 'the battery still cost 18');
  assert.equal(round(after.profit - before.profit), -18);
  assert.ok(after.warrantyJobs > before.warrantyJobs, 'and it is counted as a warranty job');
});

test('a period with nothing in it reports nothing, not everything', async () => {
  const res = await req('GET', '/repairs/profit?from=1999-01-01&to=1999-12-31', null, adminToken);
  assert.equal(res.status, 200);
  assert.equal(res.json.jobs, 0);
  assert.equal(res.json.revenue, 0);
  assert.equal(res.json.profit, 0);
});

test('the profit figure is the owner’s, not the counter’s', async () => {
  const res = await req('GET', '/repairs/profit', null, cashierToken);
  assert.equal(res.status, 403);
});

/*
 * The board is capped at the newest two hundred. Narrowing those by date in the
 * browser meant asking for a month and being shown however much of it fell
 * inside the cap, with nothing on screen to say the rest had been dropped.
 */
test('the board is dated by the server, not by the browser', async () => {
  const future = await req('GET', '/repairs?status=&from=2999-01-01&to=2999-12-31', null, adminToken);
  assert.equal(future.status, 200);
  assert.equal(future.json.tickets.length, 0, 'nothing was taken in the year 2999');

  const everything = await req('GET', '/repairs?status=', null, adminToken);
  assert.ok(everything.json.tickets.length > 0, 'and without a period, the board is the board');
});

/* ------------------------------------------------- what the job cost outside */

/*
 * Most of this bench's work is not done at this bench: the phone goes to a
 * technician across the road, or a screen is bought in for the one job. That
 * money was nowhere, so a job charged at $50 that cost $30 to have done was $50
 * of profit — here, on the register's profit bar, and in the month's report.
 */
test('what the shop paid outside comes off the bench’s profit', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const taken = await req(
    'POST',
    '/repairs',
    { customerName: 'Sent Across The Road', device: 'Oppo A54', fault: 'Board', outsideCost: 12 },
    adminToken,
  );
  assert.equal(taken.status, 201, JSON.stringify(taken.json));
  assert.equal(taken.json.ticket.outside_cost, 12, 'known at intake, kept at intake');

  const before = (await req('GET', '/repairs/profit', null, adminToken)).json;
  const handed = await req(
    'POST',
    `/repairs/${taken.json.ticket.id}/collect`,
    { charged: 50, outsideCost: 30, payments: [{ currency: 'USD', amount: 50 }] },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));
  assert.equal(handed.json.ticket.outside_cost, 30, 'corrected when the phone came back');
  assert.ok(
    handed.json.events.some((e) => e.status === 'cost' && /30\.00/.test(e.note)),
    'and the correction is on the record',
  );

  const after = (await req('GET', '/repairs/profit', null, adminToken)).json;
  assert.equal(round(after.revenue - before.revenue), 50);
  assert.equal(round(after.outsideCost - before.outsideCost), 30);
  assert.equal(round(after.profit - before.profit), 20, '50 charged less the 30 it cost');
});

test('the cost can be written down after the phone has gone home', async () => {
  const ticket = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Bill Came Later', device: 'Vivo Y21', fault: 'Charging' },
      adminToken,
    )
  ).json.ticket;
  await req('POST', `/repairs/${ticket.id}/collect`, { charged: 40, payments: [{ currency: 'USD', amount: 40 }] }, adminToken);

  const before = (await req('GET', '/repairs/profit', null, adminToken)).json;
  const later = await req('PATCH', `/repairs/${ticket.id}`, { outsideCost: 25 }, adminToken);
  assert.equal(later.status, 200, JSON.stringify(later.json));
  assert.equal(later.json.ticket.outside_cost, 25);
  assert.equal(later.json.ticket.status, 'collected', 'writing the cost down did not move the job');

  const after = (await req('GET', '/repairs/profit', null, adminToken)).json;
  assert.equal(round(after.profit - before.profit), -25);

  const nonsense = await req('PATCH', `/repairs/${ticket.id}`, { outsideCost: -5 }, adminToken);
  assert.equal(nonsense.status, 400);
  assert.match(nonsense.json.error, /less than nothing/);
});

test('a repair handed back is in the shop’s profit, and on the register’s bar', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const shopBefore = (await req('GET', '/expenses/profit?branch=all', null, adminToken)).json;
  const tillBefore = (await req('GET', '/cash/current', null, adminToken)).json;

  const ticket = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'On The Bar', device: 'Realme C55', fault: 'Screen' },
      adminToken,
    )
  ).json.ticket;
  const handed = await req(
    'POST',
    `/repairs/${ticket.id}/collect`,
    { charged: 60, outsideCost: 35, payments: [{ currency: 'USD', amount: 60 }] },
    adminToken,
  );
  assert.equal(handed.status, 200, JSON.stringify(handed.json));

  // The month's report: revenue, cost and the day-by-day column all carry it.
  const shopAfter = (await req('GET', '/expenses/profit?branch=all', null, adminToken)).json;
  assert.equal(round(shopAfter.revenue - shopBefore.revenue), 60);
  assert.equal(round(shopAfter.cost - shopBefore.cost), 35);
  assert.equal(round(shopAfter.grossProfit - shopBefore.grossProfit), 25);
  assert.equal(shopAfter.repairs.jobs - shopBefore.repairs.jobs, 1);
  const days = shopAfter.byDay.reduce((n, d) => round(n + d.revenue), 0);
  assert.equal(days, shopAfter.revenue, 'the days still add up to the total');
  const dayCost = shopAfter.byDay.reduce((n, d) => round(n + d.cost), 0);
  assert.equal(dayCost, shopAfter.cost, 'and so does the cost');

  // The register's own bar: the cash is in this drawer, so the profit is here.
  const tillAfter = (await req('GET', '/cash/current', null, adminToken)).json;
  assert.equal(round(tillAfter.expected.usd - tillBefore.expected.usd), 60, 'cash on hand');
  assert.equal(round(tillAfter.profit.grossProfit - tillBefore.profit.grossProfit), 25);
  assert.equal(round(tillAfter.profit.fromRepairs - tillBefore.profit.fromRepairs), 60);
  assert.equal(round(tillAfter.profit.repairCost - tillBefore.profit.repairCost), 35);
});

/* ------------------------------------------------- the profit, cut by period */

test('the bench’s profit can be read by day, week and month, and the rows add up', async () => {
  const today = new Date().toISOString().slice(0, 10);

  const byDay = await req('GET', '/repairs/profit?preset=month&groupBy=day', null, adminToken);
  assert.equal(byDay.status, 200, JSON.stringify(byDay.json));
  assert.ok(byDay.json.from && byDay.json.to, 'the named period comes back as dates');
  assert.ok(byDay.json.byPeriod.length >= 1);
  const todayRow = byDay.json.byPeriod.find((r) => r.period === today);
  assert.ok(todayRow, 'today has a row, because jobs went home today');
  assert.ok(todayRow.jobs >= 3);
  assert.equal(round(todayRow.revenue - todayRow.partsCost - todayRow.outsideCost), todayRow.profit);

  const sum = (rows, key) => rows.reduce((n, r) => round(n + r[key]), 0);
  for (const groupBy of ['day', 'week', 'month']) {
    const res = await req('GET', `/repairs/profit?preset=month&groupBy=${groupBy}`, null, adminToken);
    assert.equal(res.status, 200);
    assert.equal(sum(res.json.byPeriod, 'profit'), res.json.profit, `${groupBy}: profit adds up`);
    assert.equal(sum(res.json.byPeriod, 'revenue'), res.json.revenue, `${groupBy}: revenue adds up`);
    assert.equal(sum(res.json.byPeriod, 'outsideCost'), res.json.outsideCost, `${groupBy}: outside cost adds up`);
    assert.equal(
      res.json.byPeriod.reduce((n, r) => n + r.jobs, 0),
      res.json.jobs,
      `${groupBy}: every job is in exactly one row`,
    );
  }

  const byWeek = (await req('GET', '/repairs/profit?preset=month&groupBy=week', null, adminToken)).json;
  for (const r of byWeek.byPeriod) {
    assert.equal(new Date(`${r.period}T00:00:00Z`).getUTCDay(), 1, `${r.period} is a Monday`);
  }
  const byMonth = (await req('GET', '/repairs/profit?preset=year&groupBy=month', null, adminToken)).json;
  assert.ok(byMonth.byPeriod.every((r) => r.period.endsWith('-01')), 'a month is named by its first day');

  const nonsense = await req('GET', '/repairs/profit?groupBy=fortnight', null, adminToken);
  assert.equal(nonsense.status, 400);
  assert.match(nonsense.json.error, /day, week, month/);
});

test('the cost is not taken out of the drawer — only the money in goes through it', async () => {
  const opened = await req('POST', '/cash/open', { openingUsd: 100 }, adminToken);
  assert.ok([201, 400].includes(opened.status));

  const before = (await req('GET', '/cash/current', null, adminToken)).json;
  const ticket = (
    await req(
      'POST',
      '/repairs',
      { customerName: 'Paid From The Safe', device: 'Huawei P30', fault: 'Glass' },
      adminToken,
    )
  ).json.ticket;
  await req(
    'POST',
    `/repairs/${ticket.id}/collect`,
    { charged: 80, outsideCost: 45, payments: [{ currency: 'USD', amount: 80 }] },
    adminToken,
  );
  const after = (await req('GET', '/cash/current', null, adminToken)).json;

  // The whole 80 is in the drawer; the 45 was paid from the shop's own cash,
  // not out of this till, so it is not a movement here.
  assert.equal(round(after.expected.usd - before.expected.usd), 80);
  // And the bar rose by what was made: 80 charged less the 45 it cost.
  assert.equal(round(after.profit.grossProfit - before.profit.grossProfit), 35);
  const moves = (await req('GET', '/cash/current', null, adminToken)).json.movements || [];
  assert.ok(
    !moves.some((m) => Number(m.amount_usd) === -45),
    'nothing went out of the drawer for the cost',
  );
});
