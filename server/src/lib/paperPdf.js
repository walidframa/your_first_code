/**
 * The shop's paperwork as files: a voucher, a receipt, a document.
 *
 * What the screen prints is here to save — the same fields in the same
 * order, so somebody holding the file against the slip finds nothing moved.
 * Drawn with the small writer in pdf.js, which has the standard fonts and
 * nothing else; see `finish` for what that means for a name in Arabic.
 */
import { createDocument } from './pdf.js';
import { DOC_TYPES } from './documents.js';
import { getSettings } from './settings.js';
import { knownZone } from './shopTime.js';

const INK = [0.1, 0.12, 0.16];
const MUTED = [0.45, 0.5, 0.56];
const RED = [0.8, 0.15, 0.15];

const usd = (n) =>
  `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const lbp = (n) => `${Math.round(Number(n) || 0).toLocaleString('en-US')} LL`;
const qty = (n) => String(Number(n) || 0);
const capitalise = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : '');

/* The same words the slip on screen uses for a voucher's reason. */
const REASONS = {
  supplier: 'Paying a supplier',
  wages: 'Wages',
  rent: 'Rent',
  utilities: 'Utilities',
  owner_draw: 'Owner took money out',
  refund: 'Refund',
  wallet_top_up: 'Buying credit',
  customer: 'Customer paying',
  transfer_agency: 'Settling with a transfer agency',
  owner_funds: "Owner's money in",
  deposit: 'Deposit',
  wallet_withdrawal: 'Credit taken back',
  bank_drop: 'Taken to the bank',
  other: 'Other',
};

/** A day, or a moment, in the reader's zone. */
function stamp(value, zone, { time = false } = {}) {
  if (!value) return '';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text.split('-').reverse().join('/');
  const at = new Date(`${text.replace(' ', 'T')}${/[zZ]$/.test(text) ? '' : 'Z'}`);
  if (Number.isNaN(at.getTime())) return text;
  if (!time) return at.toLocaleDateString('en-GB', { timeZone: zone });
  return at.toLocaleString('en-GB', {
    timeZone: zone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Who the shop is, at the top of anything a customer keeps. */
function letterhead(doc, subtitle) {
  const shop = getSettings();
  doc.text(shop.company_name || 'Front Desk POS', { size: 14, bold: true, color: INK });
  if (shop.company_tagline) doc.text(shop.company_tagline, { size: 8.5, color: MUTED });
  const details = [
    shop.company_address?.replace(/\s*\n\s*/g, ', '),
    [shop.company_phone, shop.company_phone2].filter(Boolean).join(' · '),
    shop.company_email,
    shop.company_website,
    shop.company_tax_number && `VAT / MOF: ${shop.company_tax_number}`,
  ]
    .filter(Boolean)
    .join(' · ');
  if (details) doc.text(details, { size: 8, color: MUTED });
  if (subtitle) doc.text(subtitle, { size: 8.5, color: MUTED });
  doc.rule({ above: 6, below: 10 });
  return shop;
}

/**
 * Two blocks side by side: who it is for on the left, the numbers that
 * identify it on the right — the layout every paper here shares.
 */
function facing(doc, left, right) {
  const rows = Math.max(left.length, right.length);
  for (let i = 0; i < rows; i += 1) {
    const l = left[i] || {};
    const r = right[i] || {};
    doc.row(
      [
        { text: l.text || '', bold: !!l.bold, color: l.color || INK },
        { text: r.label || '', width: 80, align: 'right', color: MUTED },
        { text: r.value || '', width: 120, align: 'right', color: INK, bold: !!r.bold },
      ],
      { size: 9.5, leading: 13 },
    );
  }
}

/** Label-and-figure lines, set to the right like the foot of an invoice. */
function figures(doc, rows) {
  const spacer = doc.contentWidth - 240;
  for (const [label, value, style = {}] of rows) {
    const bold = !!style.bold;
    doc.row(
      [
        { text: '', width: spacer },
        { text: label, width: 130, color: style.color || (bold ? INK : MUTED), bold },
        { text: value, width: 110, align: 'right', color: style.color || INK, bold },
      ],
      { size: bold ? 11 : 9.5, leading: bold ? 17 : 13 },
    );
  }
}

/** The line table: number, description, quantity, unit price, amount. */
function lines(doc, items, describe) {
  const cols = { n: 22, qty: 44, unit: 80, amount: 90 };
  doc.row(
    [
      { text: '#', width: cols.n, align: 'right' },
      { text: 'Description' },
      { text: 'Qty', width: cols.qty, align: 'right' },
      { text: 'Unit price', width: cols.unit, align: 'right' },
      { text: 'Amount', width: cols.amount, align: 'right' },
    ],
    { bold: true, size: 8.5 },
  );
  doc.rule({ above: 1, below: 2 });
  items.forEach((item, n) => {
    const unit = item.price ?? (item.quantity ? item.line_total / item.quantity : item.line_total);
    doc.row([
      { text: String(n + 1), width: cols.n, align: 'right', color: MUTED },
      { text: item.name, color: INK },
      { text: qty(item.quantity), width: cols.qty, align: 'right', color: INK },
      { text: usd(unit), width: cols.unit, align: 'right', color: INK },
      { text: usd(item.line_total), width: cols.amount, align: 'right', color: INK, bold: true },
    ]);
    const extra = describe(item);
    if (extra) doc.row([{ text: '', width: cols.n }, { text: extra, color: MUTED }], { size: 8, leading: 11 });
  });
  if (!items.length) doc.row([{ text: '', width: cols.n }, { text: 'No lines.', color: MUTED }]);
  doc.rule({ above: 3, below: 4 });
}

/**
 * Serialise, after owning up to what could not be drawn.
 *
 * The writer has Helvetica and nothing else, so a name in Arabic comes out
 * as question marks. Saying so on the page beats a reader wondering whether
 * the record is damaged.
 */
function finish(doc) {
  if (doc.unsupportedText) {
    doc.gap(10);
    doc.paragraph(
      'Some words on this paper are in letters this file cannot print, and show as "?". The screen has them in full.',
      { size: 7.5, color: MUTED },
    );
  }
  return doc.end();
}

function printedLine(doc, zone, by) {
  doc.gap(10);
  const parts = [by, `Printed ${stamp(new Date().toISOString(), zone, { time: true })}`].filter(Boolean);
  doc.text(parts.join(' · '), { size: 8, color: MUTED });
}

export function renderVoucherPdf(voucher, { timeZone = 'UTC' } = {}) {
  const zone = knownZone(timeZone);
  const paying = voucher.kind === 'payment';
  const title =
    voucher.kind === 'payment' ? 'Payment voucher' : voucher.kind === 'receipt' ? 'Receipt voucher' : 'Transfer voucher';
  const doc = createDocument({ title: `${title} ${voucher.voucher_number}` });
  letterhead(doc, title);

  doc.text(title, { size: 18, bold: true, color: INK });
  doc.text(voucher.voucher_number, { size: 13, bold: true, color: INK });
  if (voucher.status === 'cancelled') {
    doc.text('CANCELLED - the money went back the way it came', { size: 10, bold: true, color: RED });
  }
  doc.gap(8);

  const other = paying ? voucher.to_name : voucher.from_name;
  const own = paying ? voucher.from_name : voucher.to_name;
  const details = [
    ['Date', stamp(voucher.issued_on, zone)],
    [paying ? 'Paid to' : voucher.kind === 'receipt' ? 'Received from' : 'From', other, true],
    voucher.reason && ['For', REASONS[voucher.reason] || voucher.reason],
    voucher.reference && ['Reference', voucher.reference],
    [paying ? 'Out of' : voucher.kind === 'receipt' ? 'Into' : 'To', own],
    voucher.exchange_rate > 0 && ['Rate', `1 USD = ${lbp(voucher.exchange_rate)}`],
  ].filter(Boolean);
  for (const [label, value, bold] of details) {
    doc.row([{ text: label, width: 110, color: MUTED }, { text: value || '', bold: !!bold, color: INK }], {
      size: 10,
      leading: 15,
    });
  }

  doc.gap(8);
  doc.rule({ below: 8 });
  doc.text('Amount', { size: 8.5, color: MUTED });
  if (voucher.amount_usd > 0) doc.text(usd(voucher.amount_usd), { size: 22, bold: true, color: INK });
  if (voucher.amount_lbp > 0) doc.text(lbp(voucher.amount_lbp), { size: 15, bold: true, color: INK });
  if (!(voucher.amount_usd > 0) && !(voucher.amount_lbp > 0)) doc.text(usd(0), { size: 22, bold: true, color: INK });
  if (voucher.note) {
    doc.gap(6);
    doc.paragraph(voucher.note, { size: 9.5, color: INK });
  }

  /* Two lines and a pen: the point of the whole document. */
  doc.gap(34);
  const half = doc.contentWidth / 2;
  doc.row([{ text: '_'.repeat(34), width: half, color: MUTED }, { text: '_'.repeat(34), color: MUTED }], { size: 9 });
  doc.row([{ text: paying ? 'Received by' : 'Paid by', width: half, color: MUTED }, { text: 'For the shop', color: MUTED }], {
    size: 8.5,
  });
  printedLine(doc, zone, voucher.user_name && `Issued by ${voucher.user_name}`);
  return finish(doc);
}

export function renderReceiptPdf({ order, items = [], tenders = [] }, { timeZone = 'UTC' } = {}) {
  const zone = knownZone(timeZone);
  const doc = createDocument({ title: `Receipt ${order.order_number}` });
  const shop = letterhead(doc, 'Sales receipt');
  const rate = Number(order.exchange_rate) || 0;

  doc.text('Sales receipt', { size: 18, bold: true, color: INK });
  if (order.status === 'refunded') doc.text('REFUNDED', { size: 10, bold: true, color: RED });
  doc.gap(6);

  const left = [
    { text: 'Sold to', color: MUTED },
    { text: order.customer_name || order.buyer_name || 'Cash sale', bold: true },
    order.buyer_phone && !order.customer_name && { text: order.buyer_phone, color: MUTED },
    order.cashier_name && { text: `Served by ${order.cashier_name}`, color: MUTED },
    order.salesperson_name &&
      order.salesperson_name !== order.cashier_name && { text: `Sold by ${order.salesperson_name}`, color: MUTED },
  ].filter(Boolean);
  const right = [
    { label: 'Receipt', value: order.order_number, bold: true },
    { label: 'Date', value: stamp(order.created_at, zone, { time: true }) },
    rate > 0 && { label: 'Rate', value: `1 USD = ${lbp(rate)}` },
  ].filter(Boolean);
  facing(doc, left, right);
  doc.gap(8);

  lines(doc, items, (item) => {
    const extra = [];
    if (item.imei) {
      extra.push(`${item.unit_kind === 'serial' ? 'SN' : 'IMEI'} ${item.imei}${item.imei2 ? ` · ${item.imei2}` : ''}`);
    }
    if (item.returned_qty > 0) extra.push(`${qty(item.returned_qty)} returned`);
    return extra.join(' · ');
  });

  figures(
    doc,
    [
      ['Subtotal', usd(order.subtotal)],
      order.discount > 0 && ['Discount', `-${usd(order.discount)}`],
      order.tax > 0 && ['Tax', usd(order.tax)],
      ['Total', usd(order.total), { bold: true }],
      rate > 0 && ['In LBP', lbp(order.total * rate)],
    ].filter(Boolean),
  );

  doc.gap(6);
  const paid = [];
  if (tenders.length > 1) {
    for (const piece of tenders) {
      const how = [piece.amount_usd > 0 && usd(piece.amount_usd), piece.amount_lbp > 0 && lbp(piece.amount_lbp)]
        .filter(Boolean)
        .join(' + ');
      paid.push([`${capitalise(piece.method)}${piece.label ? ` · ${piece.label}` : ''}`, how]);
    }
  } else {
    paid.push(['Paid by', capitalise(order.payment_method)]);
    if (order.paid_usd > 0) paid.push(['In dollars', usd(order.paid_usd)]);
    if (order.paid_lbp > 0) paid.push(['In pounds', lbp(order.paid_lbp)]);
  }
  figures(doc, paid);

  if (shop.receipt_footer?.trim()) {
    doc.gap(14);
    for (const line of shop.receipt_footer.trim().split(/\n/)) {
      doc.text(line.trim(), { size: 8.5, color: MUTED, align: 'center' });
    }
  }
  printedLine(doc, zone, null);
  return finish(doc);
}

export function renderDocumentPdf({ document: d, items = [], charges = [] }, { timeZone = 'UTC' } = {}) {
  const zone = knownZone(timeZone);
  const type = DOC_TYPES[d.doc_type] || {};
  const label = type.label || String(d.doc_type || 'Document').replace(/_/g, ' ');
  const doc = createDocument({ title: `${label} ${d.doc_number}` });
  letterhead(doc, `${label} ${d.doc_number}`);
  const rate = Number(d.exchange_rate) || 0;
  const supplierSide = type.party === 'supplier';

  doc.text(label, { size: 18, bold: true, color: INK });
  if (d.status === 'draft') doc.text('DRAFT - not yet confirmed', { size: 10, bold: true, color: RED });
  if (d.status === 'cancelled') doc.text('CANCELLED', { size: 10, bold: true, color: RED });
  doc.gap(6);

  const left = [
    { text: supplierSide ? 'From' : 'Billed to', color: MUTED },
    { text: d.party_name || '-', bold: true },
    d.party_phone && { text: d.party_phone, color: MUTED },
    ...(d.party_address ? String(d.party_address).split(/\n/).map((t) => ({ text: t.trim(), color: MUTED })) : []),
  ].filter(Boolean);
  const right = [
    { label: 'Number', value: d.doc_number, bold: true },
    { label: 'Date', value: stamp(d.issue_date, zone) },
    d.valid_until && { label: 'Valid until', value: stamp(d.valid_until, zone) },
    rate > 0 && { label: 'Rate', value: `1 USD = ${lbp(rate)}` },
    d.converted_from_number && { label: 'From', value: d.converted_from_number },
  ].filter(Boolean);
  facing(doc, left, right);
  doc.gap(8);

  lines(doc, items, (item) => [item.sku, item.imei].filter(Boolean).join(' · '));

  const billed = charges.filter((c) => c.billed);
  const settles = /invoice$|return$/.test(d.doc_type || '');
  const foot = [
    ['Subtotal', usd(d.subtotal)],
    d.discount > 0 && ['Discount', `-${usd(d.discount)}`],
    d.tax > 0 && ['Tax', usd(d.tax)],
    ...billed.map((c) => [c.label, usd(c.amount_usd)]),
    ['Total', usd(d.total), { bold: true }],
    rate > 0 && ['In LBP', lbp(d.total * rate)],
    d.paid_total > 0 && [`Paid${d.payment_method ? ` ${d.payment_method}` : ''}`, `-${usd(d.paid_total)}`],
    settles &&
      d.status !== 'cancelled' && [
        d.outstanding > 0 ? 'Still owing' : 'Settled in full',
        usd(d.outstanding),
        { bold: true, color: d.outstanding > 0 ? INK : MUTED },
      ],
  ].filter(Boolean);
  figures(doc, foot);

  /* The shop's own costs on a purchase are the shop's business, not a customer's. */
  const separate = supplierSide ? charges.filter((c) => !c.billed) : [];
  if (separate.length) {
    doc.gap(6);
    doc.text('Paid separately by the shop', { size: 9, bold: true, color: INK });
    for (const c of separate) doc.text(`${c.label} · ${usd(c.amount_usd)}`, { size: 9, color: MUTED });
  }
  if (d.notes) {
    doc.gap(8);
    doc.text('Notes', { size: 8.5, color: MUTED });
    for (const para of String(d.notes).split(/\n/)) doc.paragraph(para.trim(), { size: 9.5, color: INK });
  }
  printedLine(doc, zone, d.user_name && `Prepared by ${d.user_name}`);
  return finish(doc);
}

/** Hand a finished PDF to the browser, to open in a tab or save. */
export function sendPdf(res, pdf, filename) {
  const safe = String(filename).replace(/[^A-Za-z0-9._-]+/g, '-');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safe}"`);
  res.setHeader('Content-Length', pdf.length);
  res.send(pdf);
}
