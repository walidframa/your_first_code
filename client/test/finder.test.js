/**
 * Finding a place in the app by what it is called — see lib/finder.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankPlaces } from '../src/lib/finder.js';

const PLACES = [
  { to: '/', label: 'Register', group: 'Counter', keywords: 'till checkout sell pos' },
  { to: '/admin/orders', label: 'Sales', group: 'Selling', keywords: 'history receipts refunds' },
  { to: '/admin/documents/sales-invoices', label: 'Sales invoices', group: 'Documents', keywords: 'invoice bill' },
  { to: '/admin/stock-counts', label: 'Stock count', group: 'Stock', keywords: 'stocktake count shelf' },
  { to: '/admin/inventory', label: 'Inventory', group: 'Stock', keywords: 'stock levels reorder' },
  { to: '/admin/settings#rate', label: 'Exchange rate', group: 'Settings', keywords: 'dollar lbp lira' },
  { to: '/admin/settings', label: 'Settings', group: 'Setup', keywords: 'preferences' },
];

const paths = (list) => list.map((p) => p.to);

test('nothing typed finds nothing, rather than everything', () => {
  assert.deepEqual(rankPlaces(PLACES, ''), []);
  assert.deepEqual(rankPlaces(PLACES, '   '), []);
});

test('the screen whose name is what was typed comes first', () => {
  assert.equal(paths(rankPlaces(PLACES, 'sales'))[0], '/admin/orders');
  // Both are found; the exact one is ahead of the longer one.
  assert.deepEqual(paths(rankPlaces(PLACES, 'sales')).slice(0, 2), ['/admin/orders', '/admin/documents/sales-invoices']);
});

test('a word nobody printed on the screen still finds it', () => {
  assert.equal(paths(rankPlaces(PLACES, 'till'))[0], '/');
  assert.equal(paths(rankPlaces(PLACES, 'stocktake'))[0], '/admin/stock-counts');
  assert.equal(paths(rankPlaces(PLACES, 'lira'))[0], '/admin/settings#rate');
});

test('every word has to match, in any order', () => {
  assert.deepEqual(paths(rankPlaces(PLACES, 'count stock')), ['/admin/stock-counts']);
  assert.deepEqual(paths(rankPlaces(PLACES, 'stock banana')), []);
});

test('the heading a screen sits under counts, but for less', () => {
  const found = paths(rankPlaces(PLACES, 'stock'));
  assert.ok(found.includes('/admin/stock-counts'));
  assert.ok(found.includes('/admin/inventory'));
  // Named "Stock count" beats merely being under the Stock heading.
  assert.equal(found[0], '/admin/stock-counts');
});

test('the translated name is searched too', () => {
  const ar = { Register: 'البيع', 'Stock count': 'عدّ المخزون' };
  const t = (s) => ar[s] || s;
  assert.equal(paths(rankPlaces(PLACES, 'عدّ', t))[0], '/admin/stock-counts');
  // And the English still works for whoever types it on an Arabic screen.
  assert.equal(paths(rankPlaces(PLACES, 'register', t))[0], '/');
});

test('the list is cut to the limit asked for', () => {
  assert.equal(rankPlaces(PLACES, 's', (s) => s, 3).length, 3);
});
