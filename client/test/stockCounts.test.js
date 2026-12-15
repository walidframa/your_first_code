import test from 'node:test';
import assert from 'node:assert/strict';
import { findByCode, hasVariance, keepsRow, scopeOf } from '../src/lib/stockCounts.js';

const cable = { product_id: 1, sku: 'CB-1', barcodes: ['6291100097614'], tracks_units: false, line: null };
const phone = {
  product_id: 2,
  sku: 'PH-A15',
  barcodes: [],
  tracks_units: true,
  handsets: [{ imei: '352099001761481', imei2: '352099001761499' }],
  line: { counted: 1, expected: 1, missing: [], unexpected: [] },
};
const tablet = { product_id: 3, sku: 'TB-1', barcodes: [], tracks_units: true, handsets: [], line: null };

test('a SKU or a barcode names the product, whatever the case', () => {
  assert.equal(findByCode([cable, phone], 'cb-1').item, cable);
  assert.equal(findByCode([cable, phone], ' 6291100097614 ').item, cable);
  assert.equal(findByCode([cable, phone], 'PH-A15').item, phone);
});

test('a handset number names the phone it is on, by either slot, spaces and all', () => {
  assert.deepEqual(findByCode([cable, phone], '3520 9900 1761 481'), { item: phone, imei: '352099001761481' });
  assert.deepEqual(findByCode([cable, phone], '352099001761499'), { item: phone, imei: '352099001761499' });
});

test('a number on no handset goes on the one tracked product, or asks when there are several', () => {
  assert.deepEqual(findByCode([cable, phone], '490154203237518'), {
    item: phone,
    imei: '490154203237518',
    unexpected: true,
  });
  assert.deepEqual(findByCode([cable, phone, tablet], '490154203237518'), { imei: '490154203237518', ambiguous: true });
  assert.equal(findByCode([cable], '490154203237518').ambiguous, false);
});

test('a code that names nothing is null', () => {
  assert.equal(findByCode([cable, phone], 'nothing'), null);
  assert.equal(findByCode([cable, phone], ''), null);
  assert.equal(findByCode([cable, phone], '1234'), null, 'too short to be a handset number');
});

test('the filters and the variance reading', () => {
  const short = { ...cable, line: { counted: 8, expected: 10, delta: -2 } };
  const right = { ...cable, line: { counted: 10, expected: 10, delta: 0 } };
  const missing = { ...phone, line: { ...phone.line, missing: ['352099001761481'] } };
  assert.equal(hasVariance(short), true);
  assert.equal(hasVariance(right), false);
  assert.equal(hasVariance(cable), false);
  assert.equal(hasVariance(missing), true);
  assert.equal(hasVariance(phone), false);
  assert.deepEqual([cable, short, right].filter((i) => keepsRow('remaining', i)), [cable]);
  assert.deepEqual([cable, short, right].filter((i) => keepsRow('variances', i)), [short]);
  assert.deepEqual([cable, short, right].filter((i) => keepsRow('counted', i)), [short, right]);
  assert.equal([cable, short, right].filter((i) => keepsRow('all', i)).length, 3);
});

test('the scope in words', () => {
  assert.equal(scopeOf({}), 'Everything on the shelf');
  assert.equal(scopeOf({ category_name: 'Chargers' }), 'Chargers');
  assert.equal(scopeOf({ category_name: 'Chargers', query: 'anker' }), 'Chargers · “anker”');
});
