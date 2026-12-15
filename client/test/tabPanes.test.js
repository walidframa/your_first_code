import test from 'node:test';
import assert from 'node:assert/strict';
import { panesToKeep, touch } from '../src/lib/tabPanes.js';

const tabs = (...paths) => paths.map((path) => ({ path, title: path }));

test('only tabs that have been looked at get a screen, in tab order', () => {
  const open = tabs('/', '/admin/products', '/admin/inventory', '/admin/orders');
  const recent = ['/admin/inventory', '/admin/products'];
  assert.deepEqual(panesToKeep(open, recent, '/admin/inventory'), ['/admin/products', '/admin/inventory']);
});

test('the active tab is always kept, even before it is in the recent list', () => {
  const open = tabs('/', '/admin/products');
  assert.deepEqual(panesToKeep(open, [], '/admin/products'), ['/admin/products']);
});

test('a tab that was closed is let go, even if it was looked at recently', () => {
  const open = tabs('/', '/admin/products');
  const recent = ['/admin/inventory', '/admin/products', '/'];
  assert.deepEqual(panesToKeep(open, recent, '/'), ['/', '/admin/products']);
});

test('past the cap, the ones looked at longest ago are let go first', () => {
  const paths = ['/', '/a', '/b', '/c', '/d'];
  const open = tabs(...paths);
  const recent = ['/d', '/c', '/b', '/a', '/'];
  assert.deepEqual(panesToKeep(open, recent, '/d', 3), ['/b', '/c', '/d']);
});

test('the active one counts against the cap but is never the one dropped', () => {
  const open = tabs('/a', '/b', '/c');
  const recent = ['/b', '/c'];
  assert.deepEqual(panesToKeep(open, recent, '/a', 2), ['/a', '/b']);
});

test('looking at a tab moves it to the front of the recent list', () => {
  assert.deepEqual(touch(['/a', '/b', '/c'], '/c'), ['/c', '/a', '/b']);
  assert.deepEqual(touch(['/a'], '/z'), ['/z', '/a']);
});
