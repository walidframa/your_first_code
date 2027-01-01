/*
 * Papers dated by the shop, not by the clock.
 *
 * A document takes the date written on it, behind or ahead, and the books go
 * by that date. An expense can be dated ahead and is still in this month's
 * and this year's view. Paying wages runs the month, so the salary is an
 * expense the moment it is paid. And the register's "Sold by" list is the
 * sales staff, not the whole payroll.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4712;
const BASE = `http://127.0.0.1:${PORT}/api`;

let child;
let workDir;
let adminToken;
let cashierToken;

async function req(method, route, body, token = adminToken) {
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

const today = new Date();
const thisYear = today.getUTCFullYear();
const thisPeriod = today.toISOString().slice(0, 7);
// A month well behind: the one before last, so it is never this month.
const behind = new Date(Date.UTC(thisYear, today.getUTCMonth() - 2, 15));
const behindDay = behind.toISOString().slice(0, 10);
const behindFrom = `${behindDay.slice(0, 7)}-01`;
const behindTo = `${behindDay.slice(0, 7)}-28`;

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'pos-dated-'));
  const env = {
    ...process.env,
    DB_PATH: path.join(workDir, 'dated.sqlite'),
    JWT_SECRET: 'dated-test-secret-long-enough-guard-it',
    ACCOUNT_SECRET: 'dated-account-secret-long-enough-32ch',
    PORT: String(PORT),
    NODE_ENV: 'test',
    REQUIRE_CASH_SESSION: 'false',
  };
  const seed = spawnSync(process.execPath, ['src/seed.js'], { cwd: serverRoot, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`);
  child = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: 'ignore' });
  await waitForServer();
  adminToken = (await req('POST', '/auth/login', { username: 'admin', password: 'admin123' }, null)).json.token;
  cashierToken = (await req('POST', '/auth/login', { username: 'cashier', password: 'cashier123' }, null)).json
    .token;
  await req('POST', '/cash/open', { openingUsd: 2000 });
});

after(() => {
  child?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('a document takes the date written on it, and the statement reads that date', async () => {
  const customer = (await req('POST', '/customers', { name: 'Dated Customer', credit_limit: 5000 })).json.party;
  const product = (
    await req('POST', '/products', { name: 'Dated cable', sku: 'DTD-CBL', price: 30, cost: 10, stock: 20 })
  ).json.product;

  const refused = await req('POST', '/documents', {
    docType: 'sales_invoice',
    partyType: 'customer',
    partyId: customer.id,
    items: [{ productId: product.id, quantity: 1 }],
    paymentMethod: 'account',
    issueDate: '15/11/2026',
  });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /YYYY-MM-DD/);

  const made = await req('POST', '/documents', {
    docType: 'sales_invoice',
    partyType: 'customer',
    partyId: customer.id,
    items: [{ productId: product.id, quantity: 2 }],
    paymentMethod: 'account',
    issueDate: behindDay,
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const doc = made.json.document;
  assert.equal(doc.issue_date, behindDay, 'the paper carries the day it was given');

  // And the date can be moved while it is a draft.
  const ahead = `${thisYear + 1}-03-01`;
  const edited = await req('PUT', `/documents/${doc.id}`, { issueDate: ahead });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.document.issue_date, ahead);
  const back = await req('PUT', `/documents/${doc.id}`, { issueDate: behindDay });
  assert.equal(back.json.document.issue_date, behindDay);

  const confirmed = await req('POST', `/documents/${doc.id}/confirm`, {});
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));

  // On the customer's statement it sits in the month it says, not this one.
  const statement = await req('GET', `/customers/${customer.id}/statement?from=${behindFrom}&to=${behindTo}`);
  assert.equal(statement.status, 200);
  const s = statement.json.statement ?? statement.json;
  assert.ok(
    s.lines.some((l) => String(l.reference || l.note || '').includes(doc.doc_number) && l.charge === 60),
    `the invoice is charged in its own month: ${JSON.stringify(s.lines)}`,
  );
  assert.equal(s.totals.charged, 60);

  // And the profit report counts it in its own month, not this one.
  const profit = await req('GET', `/expenses/profit?from=${behindFrom}&to=${behindTo}`);
  assert.equal(profit.status, 200);
  assert.ok(profit.json.invoices.revenue >= 60, `the invoice is in its month's profit: ${JSON.stringify(profit.json.invoices)}`);

  // A paper dated today is dated now, to the minute, like everything else.
  const nowDoc = await req('POST', '/documents', {
    docType: 'quotation',
    partyType: 'customer',
    partyId: customer.id,
    items: [{ productId: product.id, quantity: 1 }],
  });
  assert.equal(nowDoc.status, 201);
  assert.match(nowDoc.json.document.issue_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(nowDoc.json.document.effective_at, null, 'today’s paper keeps its real minute');
});

test('an expense can be dated ahead, and this year still shows it', async () => {
  const dec31 = `${thisYear}-12-31`;
  const made = await req('POST', '/expenses', {
    spentOn: dec31,
    category: 'rent',
    amountUsd: 450,
    paidWith: 'bank',
    note: 'Rent for the last month of the year',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));

  const year = await req('GET', '/expenses?preset=year');
  assert.equal(year.status, 200);
  assert.equal(year.json.period.to, dec31, 'this year runs to its last day, not to today');
  assert.ok(
    year.json.expenses.some((e) => e.spent_on === dec31 && e.amount_usd === 450),
    'the rent dated ahead is in view',
  );

  const month = await req('GET', '/expenses?preset=month');
  assert.match(month.json.period.to, /-(28|29|30|31)$/, 'this month runs to its last day');

  const bad = await req('POST', '/expenses', { spentOn: 'tomorrow', category: 'rent', amountUsd: 1, paidWith: 'bank' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /YYYY-MM-DD/);
});

test('paying wages runs the month, so the salary is an expense the moment it is paid', async () => {
  const hired = await req('POST', '/employees', { name: 'Paid Monthly', monthlySalary: 300 });
  assert.equal(hired.status, 201, JSON.stringify(hired.json));
  const employee = hired.json.employee;

  const paid = await req('POST', `/employees/${employee.id}/payments`, { amountUsd: 300, period: thisPeriod });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  assert.match(paid.json.voucher.voucher_number, /^PV-/);
  assert.equal(paid.json.salary.period, thisPeriod);
  assert.equal(paid.json.salary.amountUsd, 300);
  assert.equal(paid.json.employee.balance, 0, 'the month earned and the month paid cancel out');

  const expenses = await req('GET', `/expenses?from=${thisPeriod}-01&to=${thisPeriod}-01`);
  const wage = expenses.json.expenses.find((e) => e.category === 'wages' && e.note?.includes('Paid Monthly'));
  assert.ok(wage, 'the wage is in the expenses');
  assert.equal(wage.amount_usd, 300);

  // The same month again is refused rather than paid twice.
  const again = await req('POST', `/employees/${employee.id}/payments`, { amountUsd: 300, period: thisPeriod });
  assert.equal(again.status, 400);
  assert.match(again.json.error, /already been run/);

  // Without a month it is an advance: the balance moves, the expenses do not.
  const advance = await req('POST', `/employees/${employee.id}/payments`, { amountUsd: 50 });
  assert.equal(advance.status, 201, JSON.stringify(advance.json));
  assert.equal(advance.json.salary, null);
  assert.equal(advance.json.employee.owedToShop, 50);
});

test('the register is offered the sales staff, not the whole payroll', async () => {
  const seller = (await req('POST', '/employees', { name: 'Floor Seller', monthlySalary: 400, commissionRate: 4 })).json
    .employee;
  const backOffice = (await req('POST', '/employees', { name: 'Back Office', monthlySalary: 400 })).json.employee;

  const offered = await req('GET', '/employees/salespeople', null, cashierToken);
  assert.equal(offered.status, 200);
  const ids = offered.json.salespeople.map((s) => s.id);
  assert.ok(ids.includes(seller.id), 'somebody on a rate is offered');
  assert.ok(!ids.includes(backOffice.id), 'somebody with no rate is not');

  // Taking the rate away takes them off the list.
  await req('PUT', `/employees/${seller.id}`, { commissionRate: 0 });
  const after = await req('GET', '/employees/salespeople', null, cashierToken);
  assert.ok(!after.json.salespeople.some((s) => s.id === seller.id));
});
