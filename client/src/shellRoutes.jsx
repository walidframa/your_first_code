import { Link, Navigate, Route } from 'react-router';
import { Warehouse } from 'lucide-react';
import { useBranch } from './context/BranchContext';
import MenuPage from './pages/Menu';
import ProtectedRoute from './components/ProtectedRoute';
import Transfers from './pages/Transfers';
import Vouchers from './pages/Vouchers';
import { useAuth } from './context/AuthContext';
import Checkout from './pages/Checkout';
import MyOrders from './pages/MyOrders';
import ItemsSold from './pages/ItemsSold';
import AdminDashboard from './pages/admin/Dashboard';
import AdminProducts from './pages/admin/Products';
import AdminInventory from './pages/admin/Inventory';
import AdminImport from './pages/admin/Import';
import AdminOrders from './pages/admin/Orders';
import AdminInstallments from './pages/admin/Installments';
import AdminEmployees from './pages/admin/Employees';
import AdminIncentives from './pages/admin/Incentives';
import AdminUsers from './pages/admin/Users';
import AdminBranches from './pages/admin/Branches';
import AdminStockTransfers from './pages/admin/StockTransfers';
import AdminStockCounts from './pages/admin/StockCounts';
import AdminStockCount from './pages/admin/StockCount';
import AdminSims from './pages/admin/Sims';
import AdminSettings from './pages/admin/Settings';
import AdminParties from './pages/admin/Parties';
import AdminDocuments from './pages/admin/Documents';
import { DocumentNew } from './pages/admin/Documents';
import AdminCapital from './pages/admin/Capital';
import AdminChartOfAccounts from './pages/admin/ChartOfAccounts';
import AdminJournal from './pages/admin/Journal';
import AdminTrialBalance from './pages/admin/TrialBalance';
import AdminStatements from './pages/admin/Statements';
import AdminHousekeeping from './pages/admin/Housekeeping';
import AdminVat from './pages/admin/Vat';
import AdminRevaluation from './pages/admin/Revaluation';
import AdminClosing from './pages/admin/Closing';
import { Areas as AdminAreas, CostCentres as AdminCostCentres } from './pages/admin/Dimensions';
import AdminLabels from './pages/admin/Labels';
import AdminShopify from './pages/admin/Shopify';
import AdminCashSessions from './pages/admin/CashSessions';
import AdminExpenses from './pages/admin/Expenses';
import AdminRepairs from './pages/admin/Repairs';
import AdminRepairProfit from './pages/admin/RepairProfit';
import AdminTradeIns from './pages/admin/TradeIns';
import HeldAccounts from './pages/admin/HeldAccounts';
import AdminProfit from './pages/admin/Profit';
import AdminCards from './pages/admin/Cards';
import AdminAccounts from './pages/admin/Accounts';

/*
 * Where signing in actually lands you.
 *
 * The register is the front door for almost everyone, but somebody hired to run
 * only the transfer desk would arrive at a till they are not allowed to use and
 * conclude the app was broken. So the first screen is the first one they can
 * work on.
 */
const HOME_ORDER = [
  ['register', '/'],
  ['transfers', '/transfers'],
  ['vouchers', '/vouchers'],
  ['cashbox', '/admin/accounts'],
  ['repairs', '/admin/repairs'],
  ['reports', '/admin'],
  ['documents', '/admin/documents'],
  ['catalogue', '/admin/products'],
  ['inventory', '/admin/inventory'],
  ['transfer_stock', '/admin/stock-transfers'],
  ['branches', '/admin/branches'],
  ['users', '/admin/users'],
];

/**
 * Standing at the warehouse: there is no register to show, because nothing is
 * sold there. What there is to do is said plainly, with the way to each.
 */
function WarehouseHome({ branch }) {
  const { can } = useAuth();
  const ways = [
    can('transfer_stock') && ['/admin/stock-transfers', 'Move stock', 'Send stock to a shop, or receive a delivery'],
    can('inventory') && ['/admin/inventory', 'Inventory', 'What is on these shelves'],
    can('documents') && ['/admin/documents', 'Documents', 'Book a purchase invoice in here'],
  ].filter(Boolean);
  return (
    <div className="flex h-full items-center justify-center p-8" data-warehouse-home="">
      <div className="w-full max-w-md text-center">
        <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-50 text-brand-700">
          <Warehouse size={24} />
        </span>
        <h1 className="mt-4 text-lg font-semibold text-slate-900">{branch?.name} is the warehouse</h1>
        <p className="mt-1 text-sm text-slate-500">
          Nothing is sold here, so there is no register. Stock leaves on a transfer to a shop and is
          sold there.
        </p>
        {ways.length > 0 && (
          <ul className="mt-6 space-y-2 text-left">
            {ways.map(([to, label, hint]) => (
              <li key={to}>
                <Link
                  to={to}
                  className="block rounded-xl bg-white px-4 py-3 ring-1 ring-edge transition hover:bg-slate-50"
                >
                  <span className="block text-sm font-medium text-slate-800">{label}</span>
                  <span className="block text-xs text-slate-500">{hint}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Landing() {
  const { can } = useAuth();
  const { atWarehouse, branch } = useBranch();
  if (atWarehouse) return <WarehouseHome branch={branch} />;
  if (can('register')) return <Checkout />;

  const target = HOME_ORDER.find(([permission]) => permission !== 'register' && can(permission));
  if (target) return <Navigate to={target[1]} replace />;

  return (
    <div className="flex h-full items-center justify-center p-8 text-center text-slate-500">
      <p className="max-w-sm text-sm">
        Your account has no sections assigned yet. Ask whoever runs the shop to give you access.
      </p>
    </div>
  );
}

/**
 * Every screen inside the shell, as routes.
 *
 * Declared once, here, because they are rendered more than once: each open
 * tab keeps its own screen mounted (see components/TabPanes.jsx), and each of
 * those is a `<Routes>` of its own, matched against the tab's address rather
 * than the browser's. A fragment rather than an array so it reads like the
 * route table it is.
 */
export const SHELL_ROUTES = (
  <>
    <Route path="/" element={<Landing />} />
    {/* Reachable by everyone: it is the whole menu on a small screen, and
        it only ever shows the screens this person may open. */}
    <Route path="/menu" element={<MenuPage />} />
    <Route path="/orders" element={<MyOrders />} />
    <Route path="/sold" element={<ItemsSold />} />
    <Route path="/accounts" element={<HeldAccounts />} />
    <Route
      path="/transfers"
      element={
        <ProtectedRoute permission="transfers">
          <Transfers />
        </ProtectedRoute>
      }
    />
    <Route
      path="/vouchers"
      element={
        <ProtectedRoute permission="vouchers">
          <Vouchers />
        </ProtectedRoute>
      }
    />

    <Route
      path="/admin"
      element={
        <ProtectedRoute permission="reports">
          <AdminDashboard />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/products"
      element={
        <ProtectedRoute permission="catalogue">
          <AdminProducts />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/inventory"
      element={
        <ProtectedRoute permission="inventory">
          <AdminInventory />
        </ProtectedRoute>
      }
    />
    {/* Counting the shelf: the list of counts, and one count being walked. */}
    <Route
      path="/admin/stock-counts"
      element={
        <ProtectedRoute permission="inventory">
          <AdminStockCounts />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/stock-counts/:id"
      element={
        <ProtectedRoute permission="inventory">
          <AdminStockCount />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/cards"
      element={
        <ProtectedRoute permission="cards">
          <AdminCards />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/import"
      element={
        <ProtectedRoute permission="imports">
          <AdminImport />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/documents"
      element={
        <ProtectedRoute permission="documents">
          <AdminDocuments />
        </ProtectedRoute>
      }
    />
    {/*
      * Raising one is a screen, not a dialog. Static segments outrank the
      * `:kind` route below, so `/new` cannot be mistaken for a kind.
      */}
    <Route
      path="/admin/documents/new"
      element={
        <ProtectedRoute permission="documents">
          <DocumentNew />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/documents/new/:kind"
      element={
        <ProtectedRoute permission="documents">
          <DocumentNew />
        </ProtectedRoute>
      }
    />
    {/* One kind of paperwork at a time — the rail links straight to each,
        and the screen is the same one with its filter already set. */}
    <Route
      path="/admin/documents/:kind"
      element={
        <ProtectedRoute permission="documents">
          <AdminDocuments />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/capital"
      element={
        <ProtectedRoute permission="reports">
          <AdminCapital />
        </ProtectedRoute>
      }
    />
    {/* The books. Behind their own permission: a bookkeeper needs them and
        a cashier who can see the day's takings has no business in them. */}
    <Route
      path="/admin/chart-of-accounts"
      element={
        <ProtectedRoute permission="ledger">
          <AdminChartOfAccounts />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/journal"
      element={
        <ProtectedRoute permission="ledger">
          <AdminJournal />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/housekeeping"
      element={
        <ProtectedRoute permission="ledger">
          <AdminHousekeeping />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/statements"
      element={
        <ProtectedRoute permission="ledger">
          <AdminStatements />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/trial-balance"
      element={
        <ProtectedRoute permission="ledger">
          <AdminTrialBalance />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/vat"
      element={
        <ProtectedRoute permission="ledger">
          <AdminVat />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/revaluation"
      element={
        <ProtectedRoute permission="ledger">
          <AdminRevaluation />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/closing"
      element={
        <ProtectedRoute permission="ledger">
          <AdminClosing />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/cost-centres"
      element={
        <ProtectedRoute permission="ledger">
          <AdminCostCentres />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/areas"
      element={
        <ProtectedRoute permission="ledger">
          <AdminAreas />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/labels"
      element={
        <ProtectedRoute permission="catalogue">
          <AdminLabels />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/repairs"
      element={
        <ProtectedRoute permission="repairs">
          <AdminRepairs />
        </ProtectedRoute>
      }
    />
    {/* The bench's profit by day, week or month — the owner's figure, so
        behind `reports` like every other profit screen. */}
    <Route
      path="/admin/repairs/profit"
      element={
        <ProtectedRoute permission="reports">
          <AdminRepairProfit />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/trade-ins"
      element={
        <ProtectedRoute permission="repairs">
          <AdminTradeIns />
        </ProtectedRoute>
      }
    />
    {/* SIMs sit with stock rather than with repairs: they are bought from a
        supplier, held, and sold like anything else on the shelf. */}
    <Route
      path="/admin/sims"
      element={
        <ProtectedRoute permission="inventory">
          <AdminSims />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/expenses"
      element={
        <ProtectedRoute permission="expenses">
          <AdminExpenses />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/profit"
      element={
        <ProtectedRoute permission="reports">
          <AdminProfit />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/accounts"
      element={
        <ProtectedRoute permission="cashbox">
          <AdminAccounts />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/cashbox"
      element={
        <ProtectedRoute permission="cashbox">
          <AdminCashSessions />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/shopify"
      element={
        <ProtectedRoute permission="imports">
          <AdminShopify />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/installments"
      element={
        <ProtectedRoute permission="parties">
          <AdminInstallments />
        </ProtectedRoute>
      }
    />
    {/*
      * Wages are the owner's, not a permission anybody can be given — see
      * lib/nav.js, which hides the door for the same reason.
      */}
    <Route
      path="/admin/employees"
      element={
        <ProtectedRoute roles={['admin']}>
          <AdminEmployees />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/incentives"
      element={
        <ProtectedRoute roles={['admin']}>
          <AdminIncentives />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/customers"
      element={
        <ProtectedRoute permission="parties">
          <AdminParties type="customer" />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/suppliers"
      element={
        <ProtectedRoute permission="parties">
          <AdminParties type="supplier" />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/orders"
      element={
        <ProtectedRoute permission="reports">
          <AdminOrders />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/settings"
      element={
        <ProtectedRoute permission="settings">
          <AdminSettings />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/stock-transfers"
      element={
        <ProtectedRoute permission="transfer_stock">
          <AdminStockTransfers />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/branches"
      element={
        <ProtectedRoute permission="branches">
          <AdminBranches />
        </ProtectedRoute>
      }
    />
    <Route
      path="/admin/users"
      element={
        <ProtectedRoute permission="users">
          <AdminUsers />
        </ProtectedRoute>
      }
    />
  </>
);
