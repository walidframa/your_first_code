import {
  Building2,
  Clock,
  Database,
  FilePlus2,
  Globe,
  Images,
  KeyRound,
  LifeBuoy,
  MessageSquare,
  MonitorDown,
  PackagePlus,
  Palette,
  Percent,
  CircleDollarSign,
  Type,
} from 'lucide-react';
import { ADMIN_NAV, COUNTER_NAV } from './nav';

/**
 * Everywhere in the app that can be *found*, as one flat list.
 *
 * The rail and the menu page know the screens. The search box wants more
 * than screens: the card on the settings page where the exchange rate lives,
 * the button that starts a new product, the kind of paper you came to write.
 * Somebody who types "exchange rate" into a box that promises to find
 * anything, and is told nothing was found, has been told the box lies.
 *
 * So this is the screens from `lib/nav.js` — the same table, so a screen
 * added there is found here without anybody remembering to say so — plus the
 * places inside screens that are worth landing on, each with the other words
 * a shopkeeper might use for it. "Till" is not on any label in this app, and
 * it is what half of them call the register.
 *
 * Each entry carries the same `permission` / `module` / `adminOnly` as the
 * nav rows, so `allowedItems` decides who sees what, exactly as it does for
 * the menu.
 */

/*
 * What else each screen is called. English only: the Arabic label is matched
 * through the translation of the label itself, and a shop that works in
 * Arabic types the word that is on the screen.
 */
const KEYWORDS = {
  '/': 'till checkout sell pos cashier sale counter scan',
  '/transfers': 'omt whish money transfer agency send receive',
  '/vouchers': 'voucher book receipt slip payment',
  '/orders': 'today shift receipts my orders sales',
  '/sold': 'lines today sold items',
  '/lookup': 'find price stock check item barcode imei lookup product',
  '/accounts': 'icloud google apple account logins passwords customer',
  '/admin/orders': 'history receipts refunds orders invoices sales pos',
  '/admin/repairs': 'repair ticket fix phone screen board workshop',
  '/admin/trade-ins': 'trade in buy back used phone second hand',
  '/admin/customers': 'client debtor customer account balance owing debts',
  '/admin/employees': 'staff wages salary payroll employee',
  '/admin/incentives': 'incentive commission salesperson bonus percentage sold by',
  '/admin/installments': 'instalment installment plan monthly payments',
  '/admin/suppliers': 'vendor supplier distributor wholesaler',
  '/admin/documents/purchase-invoices': 'buy purchase bill supplier invoice paper',
  '/admin/documents/sales-invoices': 'invoice sell sale bill paper',
  '/admin/documents/quotations': 'quote quotation estimate offer price',
  '/admin/documents/sales-orders': 'order reserve sales order',
  '/admin/documents/sales-returns': 'return refund credit note',
  '/admin/documents/purchase-returns': 'return supplier debit note',
  '/admin': 'home overview charts dashboard revenue summary figures',
  '/admin/accounts': 'bank cash accounts balances money wallet',
  '/admin/cashbox': 'drawer till cash session open close count float',
  '/admin/expenses': 'spend expense cost bill rent electricity',
  '/admin/profit': 'margin profit earnings',
  '/admin/capital': 'equity worth capital owner',
  '/admin/chart-of-accounts': 'ledger accounts chart',
  '/admin/journal': 'ledger entries journal posting',
  '/admin/trial-balance': 'balance ledger',
  '/admin/statements': 'balance sheet income statement financial statements',
  '/admin/vat': 'vat tax return',
  '/admin/revaluation': 'exchange rate differences revaluation fx',
  '/admin/closing': 'year end close period closing',
  '/admin/housekeeping': 'records fix data check housekeeping repair',
  '/admin/cost-centres': 'cost centre center department',
  '/admin/areas': 'area region location',
  '/admin/products': 'catalogue catalog items prices product sku barcode',
  '/admin/inventory': 'stock levels reorder adjust inventory on hand',
  '/admin/stock-counts': 'stocktake count shelf inventory check adjustment audit',
  '/admin/stock-transfers': 'move stock between branches transfer',
  '/admin/sims': 'sim card line number alfa touch',
  '/admin/cards': 'recharge cards prepaid scratch',
  '/admin/labels': 'print labels barcode stickers tags',
  '/admin/import': 'import csv upload excel',
  '/admin/shopify': 'shopify online store sync',
  '/admin/branches': 'branch shop location store',
  '/admin/users': 'staff users cashiers permissions passwords',
  '/admin/settings': 'settings preferences options setup',
};

/* A card on the settings page. All of them are behind the settings permission. */
const setting = (anchor, label, icon, keywords) => ({
  to: `/admin/settings#${anchor}`,
  label,
  icon,
  group: 'Settings',
  keywords,
  permission: 'settings',
});

/*
 * Places inside screens, and things to do. Each `to` is an address the
 * destination screen already understands — see Settings.jsx for the anchors,
 * Products.jsx for `?new=1`, and the document form for `/new/<kind>`.
 */
const EXTRA_PLACES = [
  setting('company', 'Your company', Building2, 'company shop name address phone logo receipt header details'),
  setting('language', 'Language', Globe, 'arabic english عربي لغة'),
  setting('theme', 'Theme', Palette, 'colours colors dark light appearance'),
  setting('text-size', 'Text size', Type, 'font bigger smaller larger zoom'),
  setting('telegram', 'Notifications on your phone', MessageSquare, 'telegram alerts messages notify'),
  setting('photos', 'Product pictures', Images, 'images photos pictures photo source'),
  setting('install', 'Install the app', MonitorDown, 'install desktop home screen shortcut pwa computer'),
  setting('password', 'Your password', KeyRound, 'change password sign in'),
  setting('rate', 'Exchange rate', CircleDollarSign, 'dollar lbp lira pounds rate rounding currency'),
  setting('backups', 'Backups', Database, 'backup restore copy database export download'),
  setting('tax', 'Tax', Percent, 'vat tax rate'),
  setting('clock', 'The shop’s day', Clock, 'clock time zone day starts shop day'),
  setting('support', 'Support visits', LifeBuoy, 'support access remote help'),
  {
    to: '/admin/products?new=1',
    label: 'New product',
    icon: PackagePlus,
    group: 'Products',
    keywords: 'add create product item',
    permission: 'catalogue',
  },
  {
    to: '/admin/documents/new/purchase-invoices',
    label: 'New purchase invoice',
    icon: FilePlus2,
    group: 'Documents',
    keywords: 'add create buy purchase bill supplier delivery',
    permission: 'documents',
    module: 'documents',
  },
  {
    to: '/admin/documents/new/sales-invoices',
    label: 'New sales invoice',
    icon: FilePlus2,
    group: 'Documents',
    keywords: 'add create sell sale bill invoice',
    permission: 'documents',
    module: 'documents',
  },
  {
    to: '/admin/documents/new/quotations',
    label: 'New quotation',
    icon: FilePlus2,
    group: 'Documents',
    keywords: 'add create quote estimate offer',
    permission: 'documents',
    module: 'documents',
  },
];

/**
 * The whole list, screens first in menu order, then the places inside them.
 *
 * Built once: none of it depends on who is asking. Who may see each entry is
 * decided afterwards, with `allowedItems`.
 */
export const PLACES = [
  ...COUNTER_NAV.map((item) => ({ ...item, group: 'Counter', keywords: KEYWORDS[item.to] || '' })),
  ...ADMIN_NAV.flatMap((group) =>
    group.items.map((item) => ({ ...item, group: group.heading, keywords: KEYWORDS[item.to] || '' })),
  ),
  ...EXTRA_PLACES,
];
