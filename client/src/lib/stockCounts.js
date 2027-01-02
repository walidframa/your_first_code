/**
 * The stock count screens' shared reading of a count — see the server's
 * lib/stockCounts.js for the thing itself.
 */

export const STATUS_TONES = { open: 'warning', applied: 'good', cancelled: 'neutral' };
export const STATUS_LABELS = { open: 'Counting', applied: 'Applied', cancelled: 'Cancelled' };

/** What a count covered, in words: the category, the words typed, or the whole shop. */
export function scopeOf(count) {
  const parts = [];
  if (count.category_name) parts.push(count.category_name);
  if (count.query) parts.push(`“${count.query}”`);
  return parts.length ? parts.join(' · ') : 'Everything on the shelf';
}

/** A number as printed on a box or read by a scanner: spaces and dashes off, upper case. */
export const normaliseImei = (value) =>
  String(value ?? '')
    .replace(/[\s-]/g, '')
    .toUpperCase();

/** Could this be a handset's number rather than a product code? */
export const looksLikeImei = (code) => /^\d{8,}$/.test(normaliseImei(code));

/**
 * What a scanned or typed code names, among the products of a count.
 *
 * A SKU or barcode names a product — `{ item }`. A handset's number names the
 * phone it is stamped on — `{ item, imei }` — matched on either slot of a
 * dual-SIM. A number of the right shape that is on no handset in this count
 * is still a handset, just not one on record: when the count has exactly one
 * tracked product it goes on that one as a finding, otherwise the caller has
 * to ask. Null when the code names nothing here.
 */
export function findByCode(items, code) {
  const typed = String(code ?? '').trim();
  if (!typed) return null;
  const lower = typed.toLowerCase();
  const product = items.find(
    (it) => it.sku?.toLowerCase() === lower || (it.barcodes || []).some((b) => String(b).toLowerCase() === lower),
  );
  if (product) return { item: product };

  const imei = normaliseImei(typed);
  if (!looksLikeImei(imei)) return null;
  const tracked = items.filter((it) => it.tracks_units);
  const onShelf = tracked.find((it) => (it.handsets || []).some((h) => h.imei === imei || h.imei2 === imei));
  if (onShelf) return { item: onShelf, imei };
  if (tracked.length === 1) return { item: tracked[0], imei, unexpected: true };
  return { imei, ambiguous: tracked.length > 1 };
}

/** The rows a filter keeps: everything, the uncounted, the ones with a difference, or the counted. */
export function keepsRow(filter, item) {
  if (filter === 'remaining') return !item.line;
  if (filter === 'counted') return Boolean(item.line);
  if (filter === 'variances') return hasVariance(item);
  return true;
}

/**
 * A row the records say is empty and nobody has counted yet.
 *
 * Most of a long count is these: products the shop has not stocked for
 * months, listed because they are in the category. Hiding them is a switch on
 * the count screen, and it hides only the uncounted ones — a product the
 * records had at nothing that turns up on the shelf is counted, gets a line,
 * and stays in view.
 */
export function emptyOnRecord(item) {
  return !item.line && Number(item.shelf_now) <= 0;
}

export function hasVariance(item) {
  if (!item.line) return false;
  if (item.tracks_units) return item.line.missing?.length > 0 || item.line.unexpected?.length > 0;
  return item.line.delta !== 0;
}
