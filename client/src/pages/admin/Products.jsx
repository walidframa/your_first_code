import { matchesSearch } from '../../lib/search';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  Archive,
  ArchiveRestore,
  Eye,
  EyeOff,
  History,
  Package,
  Pencil,
  Plus,
  Search,
  Smartphone,
  Tag,
  Tags,
  Upload,
  Images,
  Download,
} from 'lucide-react';
import api from '../../api';
import { useLive } from '../../lib/live';
import BarcodeField from '../../components/BarcodeField';
import MoneyInput from '../../components/MoneyInput';
import PageHeader from '../../components/PageHeader';
import { useNarrow } from '../../lib/screen';
import PhotoFinder from '../../components/PhotoFinder';
import ItemActivity from '../../components/ItemActivity';
import CategoryManager from '../../components/CategoryManager';
import ProductImageField from '../../components/ProductImageField';
import BundleEditor from '../../components/BundleEditor';
import ExportList from '../../components/ExportList';
import HandsetFinder, { looksLikeImei } from '../../components/HandsetFinder';
import StockScope, { stockScopeParams } from '../../components/StockScope';
import { useBranch } from '../../context/BranchContext';
import ColumnPicker from '../../components/ColumnPicker';
import OverflowMenu from '../../components/OverflowMenu';
import { useColumns } from '../../lib/tableColumns';
import { useWindowedRows } from '../../lib/windowedRows';
import { useRevalidate } from '../../lib/revalidate';
import UnitsPanel from '../../components/UnitsPanel';
import { useSettings, lbp } from '../../context/SettingsContext';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  ModalActions,
  ProductThumb,
  Select,
  Skeleton,
  StockBadge,
  cx,
  money,
  useToast,
} from '../../components/ui';
import { useNavigate } from 'react-router';
import BarcodeScanner, { ScanButton, canScan } from '../../components/BarcodeScanner';

/* The last option in the category list, which opens a box rather than picking. */
const NEW_CATEGORY = '__new__';

const emptyForm = {
  name: '',
  sku: '',
  barcodes: [],
  price: '',
  cost: '',
  wholesale_price: '',
  stock: '',
  reorder_point: '5',
  category_id: '',
  supplier: '',
  image_url: '',
  image_source: '',
  tracks_units: false,
  unit_kind: 'imei',
  is_sim: false,
  is_service: false,
  price_lbp: null,
  cost_lbp: null,
};

function ProductModal({ product, categories, allProducts, onClose, onSaved, onCategories }) {
  const navigate = useNavigate();
  const toast = useToast();
  const [form, setForm] = useState(
    product
      ? {
          name: product.name,
          sku: product.sku,
          barcodes: product.barcodes || (product.barcode ? [product.barcode] : []),
          price: product.price,
          cost: product.cost,
          // The figures as they were set in pounds, when they were — see the
          // money input. Null means dollars, following the rate.
          price_lbp: product.price_lbp ?? null,
          cost_lbp: product.cost_lbp ?? null,
          // Null is "no trade price", and the box for it is empty rather than
          // showing a zero the shop never typed.
          wholesale_price: product.wholesale_price ?? '',
          stock: product.stock,
          reorder_point: product.reorder_point ?? 5,
          category_id: product.category_id || '',
          supplier: product.supplier || '',
          image_url: product.image_url || '',
          image_source: product.image_source || '',
          tracks_units: Boolean(product.tracks_units),
          unit_kind: product.unit_kind === 'serial' ? 'serial' : 'imei',
          is_sim: Boolean(product.is_sim),
          is_service: Boolean(product.is_service),
        }
      : emptyForm,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmConvert, setConfirmConvert] = useState(null);

  /*
   * The stock box is a count of *this* branch's shelf, and it is only sent
   * when somebody has typed a new one.
   *
   * The row this form opened from came off a list that may have been showing
   * another branch's shelf, or every branch added together — and the form used
   * to send that figure back on every save, where the server wrote it onto
   * this branch. A price edit made with "Stock at all branches" on quietly set
   * one shop's shelf to the company's total; one made with the picker on the
   * other shop copied that shop's count across; and even on this branch, a
   * sale rung up between opening the form and pressing Save was undone by it.
   *
   * So the shelf is read fresh for the branch the app is standing at, and the
   * box goes back to the server only if it was touched and differs from what
   * it was loaded with. Everything else on the form is saved as before.
   */
  const { branch: standingAt, total: branchCount, viewingAll } = useBranch();
  const stockTouched = useRef(false);
  const [loadedStock, setLoadedStock] = useState(product ? product.stock : null);
  /*
   * Each branch's own count, for when the app is on "All branches". The box
   * then shows the company total, and a figure typed over a total landed on
   * one shop's shelf — the owner reading "10" across two branches, typing 9
   * after a sale, and setting the main shop to nine when it held six. With the
   * whole company on screen the box is read-only and says what each shelf
   * holds; a count is typed standing at the branch it is a count of.
   */
  const [shelves, setShelves] = useState([]);
  const stockLocked = Boolean(product) && viewingAll && branchCount > 1;
  useEffect(() => {
    if (!product?.id) return undefined;
    let cancelled = false;
    api
      .get(`/products/${product.id}`)
      .then((res) => {
        if (cancelled) return;
        const here = res.data.product.stock;
        setLoadedStock(here);
        setShelves(res.data.branches || []);
        if (!stockTouched.current) setForm((f) => ({ ...f, stock: here }));
      })
      .catch(() => {
        /* The figure the row carried stands; it is not sent back unless typed over. */
      });
    return () => {
      cancelled = true;
    };
  }, [product?.id]);

  /*
   * Naming a new shelf, from inside the product going onto it.
   *
   * `null` is "not asking"; a string is the name being typed, empty included —
   * which is why it is not simply falsy-checked.
   */
  const [namingCategory, setNamingCategory] = useState(null);
  const [addingCategory, setAddingCategory] = useState(false);

  async function addCategory() {
    const name = namingCategory.trim();
    if (!name) return;
    setAddingCategory(true);
    try {
      const { data } = await api.post('/products/categories', { name });
      // Straight onto the product, because that is what it was made for.
      setForm((f) => ({ ...f, category_id: String(data.category.id) }));
      setNamingCategory(null);
      onCategories?.();
      toast(`${data.category.name} added`);
    } catch (err) {
      /*
       * The commonest answer by far is that it already exists — said here
       * rather than as a red banner over the whole form, because it is about
       * this one box and the fix is to pick the existing one.
       */
      toast(err.response?.data?.error || 'Could not add that category', 'error');
    } finally {
      setAddingCategory(false);
    }
  }

  async function convertAndSave() {
    setConfirmConvert(null);
    setSaving(true);
    try {
      await api.put(`/products/${product.id}`, {
        ...form,
        price: Number(form.price),
        cost: Number(form.cost) || 0,
        reorder_point: Number(form.reorder_point) || 0,
        category_id: form.category_id || null,
        tracks_units: true,
        convertStock: true,
      });
      toast('Now tracked by IMEI — book the handsets in next');
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  /*
   * The SKU follows the name as it is typed, the way the quick-create on a
   * delivery suggests one, so the box is rarely typed by hand. For a new
   * product only, and only until somebody types a SKU of their own — from
   * then on theirs stays. Done on every keystroke rather than when the name
   * box is left, because a suggestion that lands as the next box is being
   * typed into overwrites what was typed.
   */
  const [skuTyped, setSkuTyped] = useState(Boolean(product));
  /* One suffix per dialog, so the suggestion does not flicker with every letter. */
  const [skuSuffix] = useState(() => Math.floor(Math.random() * 900 + 100));
  const suggestedSku = (name) => {
    const slug = String(name || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 12);
    return slug ? `${slug}-${skuSuffix}` : '';
  };
  const setName = (e) => {
    const name = e.target.value;
    setForm((f) => ({ ...f, name, ...(skuTyped ? {} : { sku: suggestedSku(name) }) }));
  };
  const setSku = (e) => {
    setSkuTyped(true);
    setForm((f) => ({ ...f, sku: e.target.value }));
  };

  /*
   * What this product is made of, if anything. Held beside the form rather
   * than inside it because it is saved through its own endpoint — the recipe
   * is a relationship between products, not a column on one.
   */
  const [bundle, setBundle] = useState([]);

  /**
   * Saving, and what happens next.
   *
   * `andLabel` is the reason a product is usually being created at all: a box
   * arrived, it is going on the shelf, and the things in it need labels before
   * they get there. The count carries over — what was typed into the stock box
   * is how many are on the bench — and is editable on the label screen, because
   * what came in and what goes on the shelf are not always the same number.
   */
  async function submit(e, andLabel = false) {
    e.preventDefault();
    setError('');
    setSaving(true);
    const payload = {
      ...form,
      price: Number(form.price),
      cost: Number(form.cost) || 0,
      wholesale_price: form.wholesale_price === '' ? null : Number(form.wholesale_price),
      stock: Number(form.stock) || 0,
      reorder_point: Number(form.reorder_point) || 0,
      category_id: form.category_id || null,
      tracks_units: form.tracks_units,
      // What the number on each one is — only meaningful when tracked.
      unit_kind: form.tracks_units ? form.unit_kind : 'imei',
      // A product that is not serialised cannot be a SIM.
      is_sim: form.tracks_units && form.is_sim,
      is_service: form.is_service,
      // Nothing to count and nothing to reorder. Sent as zero rather than left
      // as whatever was in the box before the switch was flicked, so a service
      // does not carry a phantom shelf around with it.
      ...(form.is_service ? { stock: 0, reorder_point: 0 } : {}),
    };
    /*
     * A count that was not typed is not a count — see the note above the
     * stock box. A new product's opening figure is always sent.
     */
    const stockTyped =
      !product || (stockTouched.current && Number(form.stock) !== Number(loadedStock));
    if (product && (!stockTyped || stockLocked) && !form.is_service) delete payload.stock;
    try {
      const res = product
        ? (await api.put(`/products/${product.id}`, payload)).data
        : (await api.post('/products', payload)).data;
      const saved = res.product;

      /*
       * The recipe goes second, and only when there is one or there was one —
       * a brand-new ordinary product has no need of an empty PUT, and an
       * existing bundle emptied on screen has to be told it is empty now.
       */
      const id = saved?.id ?? product?.id;
      if (id && (bundle.length > 0 || product)) {
        await api.put(`/products/${id}/bundle`, {
          components: bundle.map((c) => ({
            productId: c.productId,
            quantity: Number(c.quantity) || 0,
          })),
        });
      }
      /*
       * A cost changed on a serialised product reaches the handsets on the
       * shelf, and the owner is told so — and told when some kept a figure of
       * their own, which is the case they would otherwise not see.
       */
      const followed = res.units_recosted || 0;
      const kept = res.units_kept || 0;
      toast(
        !product
          ? 'Product created'
          : followed || kept
            ? `Product updated · ${followed} on the shelf take the new cost${
                kept ? `, ${kept} keep their own` : ''
              }`
            : 'Product updated',
      );
      onSaved();
      if (andLabel && id) navigate(`/admin/labels?product=${id}&qty=${Number(form.stock) || 1}`);
    } catch (err) {
      /*
       * Switching an existing product to IMEI tracking clears its stock count,
       * because a quantity has no handsets behind it. The server refuses until
       * that is confirmed rather than destroying a count on a click.
       */
      if (err.response?.data?.needsConvert) {
        setConfirmConvert(err.response.data);
      } else {
        setError(err.response?.data?.error || 'Save failed');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={product ? 'Edit product' : 'New product'} size="full">
      {confirmConvert && (
        <div className="mb-3 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-amber-200">
          <p className="text-sm font-medium text-amber-900">
            {confirmConvert.stock} in stock — that count will be cleared
          </p>
          <p className="mt-1 text-sm text-amber-800">
            A quantity has no handsets behind it. Clear it, then book the phones in by their IMEIs so
            the stock is the actual devices on the shelf.
          </p>
          <div className="mt-2.5 flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmConvert(null)}>
              Keep it as a quantity
            </Button>
            <Button size="sm" onClick={convertAndSave} loading={saving}>
              Clear it and track by IMEI
            </Button>
          </div>
        </div>
      )}
      <form onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <Input label="Name" value={form.name} onChange={setName} required autoFocus className="col-span-2" />
          <Input
            label="SKU"
            value={form.sku}
            onChange={setSku}
            required
            hint={product || skuTyped ? undefined : 'Follows the name until you type one'}
          />
          <div className="col-span-2">
            <BarcodeField
              value={form.barcodes}
              onChange={(barcodes) => setForm((f) => ({ ...f, barcodes }))}
            />
          </div>
          {/* Either currency: a supplier quotes in pounds as often as in
              dollars, and the division belongs here rather than in somebody's
              head at the counter. Dollars are still what gets stored. */}
          <MoneyInput
            label="Price"
            name="price"
            value={form.price}
            onChange={(v) => setForm((f) => ({ ...f, price: v }))}
            pounds={form.price_lbp}
            onPounds={(v) => setForm((f) => ({ ...f, price_lbp: v }))}
          />
          <MoneyInput
            label="Cost"
            name="cost"
            value={form.cost}
            onChange={(v) => setForm((f) => ({ ...f, cost: v }))}
            pounds={form.cost_lbp}
            onPounds={(v) => setForm((f) => ({ ...f, cost_lbp: v }))}
          />
          {/*
            * What the trade pays, for the shops that buy from this one.
            *
            * Left blank for most of a catalogue, which is what "there isn't a
            * trade price" looks like. Not a percentage off the shelf price: a
            * fixed markup is exactly what it is not — some lines carry the shop
            * and some go out at barely over cost to keep a customer.
            */}
          <MoneyInput
            label="Wholesale price"
            name="wholesale_price"
            value={form.wholesale_price}
            onChange={(v) => setForm((f) => ({ ...f, wholesale_price: v }))}
            hint="What another shop pays. Leave empty if there is no wholesale price."
          />
          <Input
            label="Stock on hand"
            type="number"
            step="1"
            value={form.tracks_units || form.is_service || stockLocked ? '' : form.stock}
            onChange={(e) => {
              stockTouched.current = true;
              set('stock')(e);
            }}
            disabled={form.tracks_units || form.is_service || stockLocked}
            hint={
              form.is_service
                ? 'A service has no shelf'
                : form.tracks_units
                  ? 'Counted from the handsets booked in'
                  : stockLocked
                    ? `${shelves.map((b) => `${b.branch_name} ${b.stock}`).join(' · ') || 'Looking at all branches'} — switch to a branch to set its count`
                    : branchCount > 1
                      ? `The shelf at ${standingAt?.name || 'this branch'}`
                      : undefined
            }
          />
          <Input
            label="Reorder point"
            type="number"
            step="1"
            min="0"
            value={form.is_service ? '' : form.reorder_point}
            onChange={set('reorder_point')}
            disabled={form.is_service}
            hint={form.is_service ? 'Nothing to reorder' : 'Flag as low at or below this'}
          />
          {/*
            * The shelf this goes on, and a way to name a new one without
            * leaving the product.
            *
            * A shop typing in its first delivery of a thing it has never
            * stocked meets both at once — the product and the shelf it belongs
            * on — and sending them to another screen to make the shelf means
            * abandoning the half-typed product and starting again. The last
            * option in the list opens a box instead.
            */}
          <div>
            <Select
              id="category_id"
              label="Category"
              value={form.category_id}
              onChange={(e) => {
                if (e.target.value === NEW_CATEGORY) {
                  setNamingCategory('');
                  return;
                }
                const picked = categories.find((c) => String(c.id) === e.target.value);
                /*
                 * Filing something on the handset shelf ticks IMEI tracking, so
                 * the decision the shop made once about the shelf is the
                 * starting position here rather than something to remember.
                 */
                setForm((f) => ({
                  ...f,
                  category_id: e.target.value,
                  tracks_units: f.is_service ? f.tracks_units : Boolean(picked?.tracks_units),
                }));
              }}
            >
              <option value="">No category</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value={NEW_CATEGORY}>+ New category…</option>
            </Select>

            {namingCategory !== null && (
              <div className="mt-2 flex items-end gap-2">
                <Input
                  label="New category"
                  value={namingCategory}
                  onChange={(e) => setNamingCategory(e.target.value)}
                  autoFocus
                  placeholder="Chargers"
                  /* Enter makes the category, and must never submit the
                     half-filled product behind it. */
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addCategory();
                    }
                    if (e.key === 'Escape') setNamingCategory(null);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  className="mb-0.5"
                  loading={addingCategory}
                  disabled={!namingCategory.trim()}
                  onClick={addCategory}
                >
                  Add
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="mb-0.5"
                  onClick={() => setNamingCategory(null)}
                >
                  Cancel
                </Button>
              </div>
            )}
          </div>
          {/*
            * Something the shop does, rather than something it has.
            *
            * Fitting a screen protector, unlocking a handset, an hour of
            * labour, a delivery charge. Before this a shop wanting to charge
            * for one had to invent a product and keep topping its stock up for
            * ever, because the register greys a tile out at zero and the sale
            * is refused with "Not enough stock".
            */}
          <label className="col-span-2 flex items-start gap-2.5 rounded-xl bg-slate-50 px-3 py-2.5 ring-1 ring-slate-200">
            <input
              type="checkbox"
              checked={form.is_service}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  is_service: e.target.checked,
                  // The two are opposites: one is a thing with a serial on it,
                  // the other is not a thing at all.
                  tracks_units: e.target.checked ? false : f.tracks_units,
                  is_sim: e.target.checked ? false : f.is_sim,
                }))
              }
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-brand-600"
            />
            <span>
              <span className="block text-sm font-medium text-slate-800">This is a service</span>
              <span className="block text-xs text-slate-500">
                Labour, a fitting, a delivery charge. It sells and invoices like anything else and
                never runs out. Leave the cost at zero unless somebody is paid for it.
              </span>
            </span>
          </label>

          {/*
            * Phones are sold one identified handset at a time; screen
            * protectors are not. The choice is per product so both live in one
            * catalogue.
            */}
          <label className="col-span-2 flex items-start gap-2.5 rounded-xl bg-slate-50 px-3 py-2.5 ring-1 ring-slate-200">
            <input
              type="checkbox"
              checked={form.tracks_units}
              disabled={form.is_service}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  tracks_units: e.target.checked,
                  // A SIM that is not counted one at a time is not a SIM.
                  is_sim: e.target.checked ? f.is_sim : false,
                }))
              }
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-brand-600"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-slate-800">Track each one by its number</span>
              <span className="block text-xs text-slate-500">
                For phones and anything with a serial. Stock is then the units booked in, and each
                carries its own cost.
              </span>
              {/*
                * Which number. A phone has an IMEI, fifteen digits and maybe a
                * second for a dual-SIM; a laptop or a router has one serial
                * with letters in it. The screens that ask for, show and search
                * the number read this, so a shop booking in laptops is not
                * asked for "IMEI 2".
                */}
              {form.tracks_units && !form.is_sim && (
                <span className="mt-2 flex flex-wrap gap-2" data-unit-kind>
                  {[
                    ['imei', 'IMEI', 'Phones — 15 digits, dual-SIM has two'],
                    ['serial', 'Serial number', 'One per item, letters allowed'],
                  ].map(([value, title, hint]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, unit_kind: value }))}
                      aria-pressed={form.unit_kind === value}
                      className={cx(
                        'rounded-lg px-2.5 py-1.5 text-left text-xs ring-1 transition',
                        form.unit_kind === value
                          ? 'bg-brand-600 text-white ring-brand-600'
                          : 'bg-white text-slate-700 ring-slate-200 hover:bg-slate-50',
                      )}
                    >
                      <span className="block font-medium">{title}</span>
                      <span className={cx('block', form.unit_kind === value ? 'text-brand-100' : 'text-slate-400')}>
                        {hint}
                      </span>
                    </button>
                  ))}
                </span>
              )}
            </span>
          </label>

          {/*
            * Always offered, and it turns IMEI tracking on by itself.
            *
            * A SIM is a serialised thing by definition — there is no such thing
            * as "four SIMs" without saying which four numbers — so this used to
            * appear only once the box above was ticked. That made it invisible
            * to anybody who did not already know that a SIM is a kind of
            * serialised product, which is everybody: the SIM screen says "tick
            * Sold as a SIM" and there was no such tick to be found.
            */}
          <label className="col-span-2 flex items-start gap-2.5 rounded-xl bg-slate-50 px-3 py-2.5 ring-1 ring-slate-200">
            <input
              type="checkbox"
              checked={form.is_sim}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  is_sim: e.target.checked,
                  // Ticking this makes it serialised, because it is.
                  tracks_units: e.target.checked ? true : f.tracks_units,
                }))
              }
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-brand-600"
            />
            <span>
              <span className="block text-sm font-medium text-slate-800">Sold as a SIM</span>
              <span className="block text-xs text-slate-500">
                Booked in and sold by the phone number on the card, from the SIM cards screen and the
                register. Ticking this counts them one by one, the same as IMEI.
              </span>
            </span>
          </label>

          <Input label="Supplier" value={form.supplier} onChange={set('supplier')} />
          <ProductImageField
            value={form.image_url}
            source={form.image_source}
            /* The name is what a search has to go on, so it is read live from
               the form rather than from the saved product — a product being
               typed in for the first time has no saved name yet. */
            name={form.name}
            onChange={(v, foundAt = '') =>
              setForm((f) => ({ ...f, image_url: v, image_source: foundAt }))
            }
            className="col-span-2"
          />

          {/* Serialised products are one identified handset each — a recipe
              made of them would have to say which IMEI, which it cannot. */}
          {!form.tracks_units && (
            <BundleEditor
              productId={product?.id}
              value={bundle}
              onChange={setBundle}
              products={allProducts}
            />
          )}
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}

        <ModalActions className="flex-wrap">
          <Button type="button" variant="secondary" onClick={onClose} className="flex-1">
            Cancel
          </Button>
          {/* Straight from here to the labels, with the count already on it. */}
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            loading={saving}
            onClick={(e) => submit(e, true)}
            title="Save, then print labels for the quantity in stock"
          >
            <Tag size={15} /> Save &amp; label
          </Button>
          <Button type="submit" className="flex-1" loading={saving}>
            {product ? 'Save changes' : 'Create product'}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

export default function Products() {
  const toast = useToast();
  const { rate, toLbp } = useSettings();
  const [products, setProducts] = useState(null);
  const [categories, setCategories] = useState([]);
  const [managingCategories, setManagingCategories] = useState(false);
  const [findingPhotos, setFindingPhotos] = useState(false);
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  /*
   * Costs, on or off with one press.
   *
   * The Cost column can be ticked in the column picker, but that is a desk
   * setting three clicks deep, and on a phone there is no picker at all. The
   * owner wants to glance at what the shelf cost and then put it away again
   * before turning the screen round — so it is one button, remembered on the
   * device, and it shows the costs in the rows and adds them up at the top.
   */
  const [exporting, setExporting] = useState(false);
  /* Where is this handset — the finder, and the IMEI it was opened with. */
  const [finding, setFinding] = useState(null);
  const [showCosts, setShowCosts] = useState(() => {
    try {
      return globalThis.localStorage?.getItem('pos_products_costs') === '1';
    } catch {
      return false;
    }
  });
  const toggleCosts = () =>
    setShowCosts((on) => {
      try {
        globalThis.localStorage?.setItem('pos_products_costs', on ? '0' : '1');
      } catch {
        /* Private browsing: the choice lasts the session. */
      }
      return !on;
    });
  /*
   * Which slice of the shelf.
   *
   * A catalogue is read for one of a few reasons — what is running out, what
   * has run out, what a supplier's delivery should include, what is in one
   * category — and each of them was a scroll down two thousand rows with the
   * eye on one column. "No cost" is here because the profit figure now says
   * when products were sold without one, and this is where those get fixed.
   */
  const [stockFilter, setStockFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [editing, setEditing] = useState(undefined);
  const [activityFor, setActivityFor] = useState(null);
  const [scanning, setScanning] = useState(false);
  const navigate = useNavigate();
  const [unitsFor, setUnitsFor] = useState(null);

  const loadCategories = useCallback(async () => {
    const { data } = await api.get('/products/categories');
    setCategories(data.categories);
  }, []);

  /* Whose shelf the quantities are for — see StockScope. */
  const [stockScope, setStockScope] = useState('here');
  const load = useCallback(async () => {
    const [productsRes, categoriesRes] = await Promise.all([
      api.get('/products', { params: stockScopeParams(stockScope) }),
      api.get('/products/categories'),
    ]);
    setProducts(productsRes.data.products);
    setCategories(categoriesRes.data.categories);
  }, [stockScope]);

  useEffect(() => {
    load();
  }, [load]);
  useLive(load);

  /* And again, quietly, whenever this screen is looked at afresh — see
     lib/revalidate.js. */
  useRevalidate(load);

  /*
   * Arrived here pointing at one product, or asking for a new one.
   *
   * `?product=<id>` is how the find-anything box hands over the product it
   * found; `?new=1` is its "New product". Read once, on arrival, and taken
   * off the address so that closing the editor does not reopen it — the
   * address is where you came from, not a standing instruction. The editor
   * waits for the list, and asks for the product by itself when it is not in
   * it (archived, or on another shelf's scope).
   */
  const [params, setParams] = useSearchParams();
  const arrival = useRef({ product: params.get('product'), fresh: params.get('new') });
  useEffect(() => {
    const { product: wanted, fresh } = arrival.current;
    if (!wanted && !fresh) return;
    if (wanted && !products) return;
    arrival.current = {};
    if (fresh) setEditing(null);
    else {
      const here = products.find((p) => String(p.id) === wanted);
      if (here) setEditing(here);
      else api.get(`/products/${wanted}`).then((res) => setEditing(res.data.product)).catch(() => {});
    }
    const next = new URLSearchParams(params);
    next.delete('product');
    next.delete('new');
    setParams(next, { replace: true });
  }, [products, params, setParams]);

  async function toggleArchive(product) {
    if (product.active) await api.delete(`/products/${product.id}`);
    else await api.put(`/products/${product.id}`, { active: true });
    toast(product.active ? `${product.name} archived` : `${product.name} restored`);
    load();
  }

  /*
   * The columns, and what each one puts in a cell.
   *
   * Declared in one list rather than as matching rows of <th> and <td>, because
   * the two drifting apart is how a table ends up with the margin under the
   * heading for stock. The reader picks which of them to show — see
   * lib/tableColumns for why that is kept on the device.
   *
   * `fixed` is for the two nobody may hide: the product itself, and the buttons
   * that act on it. A table of prices with no names against them is not a table
   * of anything.
   */
  const COLUMNS = [
    {
      key: 'product',
      band: 'Item',
      label: 'Product',
      fixed: true,
      pad: true,
      /*
       * Capped, because a table lays itself out by giving the slack to whatever
       * can use it and a product name can always use more. Left to itself the
       * name took a third of the window and pushed stock and margin off the
       * right-hand edge — the two figures somebody opens this screen to read.
       * The numbers cannot wrap; the name can, and does.
       *
       * It used to be cut off with an ellipsis instead, which turned "ACEFAST
       * D18 CAR WIRELESS CHARGER MAGNETIC HOLDER WITH FAST CHARGE 15W" into
       * "ACEFAST D18 CAR WIRELESS C…" — and a shop that stocks six ACEFAST car
       * chargers cannot tell them apart by their first four words. A long name
       * takes a second line; the windowing measures each row for exactly that.
       *
       * `min-w` as well as `w`, because a table that is asked to fit its
       * container takes the room from whichever column can give it up — and
       * a column whose text can wrap can give up nearly all of it. Without the
       * floor, a wide catalogue squeezed the name to 220 pixels and wrapped
       * "COVER SOLAR BATTERY" while the number columns kept every pixel.
       */
      width: 'w-[17rem] min-w-[17rem] max-w-[17rem]',
      cell: (p) => (
        <div className="flex items-center gap-2 sm:gap-3">
          <ProductThumb product={p} size="sm" />
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-2 font-medium text-slate-800 wrap-anywhere">
              {p.name}
              {!p.active && <Badge tone="neutral">Archived</Badge>}
            </p>
            <p className="text-xs text-slate-400 wrap-anywhere">
              {p.sku}
              {p.supplier ? ` · ${p.supplier}` : ''}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: 'category',
      band: 'Item',
      label: 'Category',
      width: 'w-32',
      cell: (p) => <span className="text-slate-500">{p.category_name || '—'}</span>,
    },
    /*
     * How many are here, read before any of the money.
     *
     * It was the last column, and last is where a wide table clips: on a laptop
     * the five price columns pushed stock off the right-hand edge, so the one
     * figure somebody opens the catalogue to check was the one they had to
     * scroll for. The money is detail — it belongs after the count, not in
     * front of it.
     */
    {
      key: 'stock',
      width: 'whitespace-nowrap',
      band: 'Stock',
      label: 'Stock',
      cell: (p) =>
        /* Neither a card nor a service can be out of stock, and saying so on
           every one of them would bury the products that genuinely are. */
        p.is_service ? (
          <Badge tone="neutral">Service</Badge>
        ) : p.wallet_id ? (
          <Badge tone="brand">Card · {p.wallet_name}</Badge>
        ) : (
          <StockBadge
            stock={p.stock}
            reorderPoint={p.reorder_point}
            byBranch={p.stock_by_branch}
            warehouse={p.warehouse_stock}
          />
        ),
    },
    {
      key: 'price',
      width: 'whitespace-nowrap',
      band: 'Prices',
      label: 'Price',
      align: 'right',
      /*
       * The pound figure beside the dollar rather than beneath it. Stacked, it
       * wrapped — "9,612,000 LL" does not fit a price column — and every row in
       * the catalogue became two rows tall to carry a number nobody prices in.
       * `whitespace-nowrap` is the point: it may push the column wider, it may
       * not fold the row.
       */
      cell: (p) => (
        <span className="whitespace-nowrap">
          <span className="font-medium text-slate-800">{money(p.price)}</span>
          {rate > 0 && <span className="ml-1.5 text-xs text-slate-400">{lbp(toLbp(p.price))}</span>}
        </span>
      ),
    },
    {
      key: 'wholesale',
      width: 'whitespace-nowrap',
      band: 'Prices',
      label: 'Wholesale',
      align: 'right',
      // Blank rather than a dash-and-a-zero: most of a catalogue has no
      // wholesale price, and a column of dashes reads as a column of missing data.
      cell: (p) =>
        p.wholesale_price === null || p.wholesale_price === undefined ? (
          <span className="text-slate-300">—</span>
        ) : (
          <span className="text-slate-700">{money(p.wholesale_price)}</span>
        ),
    },
    {
      key: 'cost',
      width: 'whitespace-nowrap',
      band: 'Prices',
      label: 'Cost',
      align: 'right',
      cell: (p) => <span className="text-slate-600">{money(p.cost)}</span>,
    },
    {
      key: 'avgCost',
      width: 'whitespace-nowrap',
      band: 'Prices',
      label: 'Average cost',
      align: 'right',
      /*
       * What the shelf actually cost, across every delivery — $10 one month and
       * $9 the next is $9.50 a unit, and that is the figure a margin means
       * anything against. Blank when nothing has been received on a purchase
       * invoice, because a number called "average" that nobody averaged is
       * worse than nothing.
       */
      cell: (p) =>
        p.avg_cost === null || p.avg_cost === undefined ? (
          <span className="text-slate-300" title="Nothing received on a purchase invoice yet">
            —
          </span>
        ) : (
          <span
            className={cx(
              'font-medium',
              // Worth a glance: the last delivery cost more than the shelf
              // average, so the margin is thinner than the catalogue says.
              p.last_cost > p.avg_cost ? 'text-amber-700' : 'text-slate-700',
            )}
            title={
              p.last_cost
                ? `Last paid ${money(p.last_cost)}${p.last_cost_ref ? ` on ${p.last_cost_ref}` : ''}`
                : undefined
            }
          >
            {money(p.avg_cost)}
          </span>
        ),
    },
    {
      key: 'margin',
      width: 'whitespace-nowrap',
      band: 'Prices',
      label: 'Margin',
      align: 'right',
      /*
       * Against the average where there is one, and against the typed cost
       * otherwise. A margin worked out from what somebody last typed, while
       * stock bought at two prices is still on the shelf, is a number that
       * flatters or frightens for no reason.
       */
      cell: (p) => {
        const basis = p.avg_cost ?? p.cost;
        const margin = p.price > 0 ? ((p.price - basis) / p.price) * 100 : 0;
        return (
          <span className="text-slate-500" title={p.avg_cost ? 'Against the average cost' : undefined}>
            {margin.toFixed(0)}%
          </span>
        );
      },
    },
    {
      key: 'actions',
      band: null,
      label: 'Actions',
      fixed: true,
      pad: true,
      align: 'right',
      /*
       * Icons alone, and the labels moved into `title` and `aria-label`.
       *
       * Four buttons with words on them were a fifth of the window, and the
       * columns they pushed off the right-hand edge — average cost, margin —
       * are the ones somebody opens this screen to compare. A row of icons at
       * the end of a table row is the one place a shopkeeper does not need
       * words: they are in the same order on every row, and they are the only
       * things here that can be pressed.
       */
      cell: (p) => (
        <div className="flex justify-end gap-0.5">
          {/* Serialised products are managed by handset, so the shortcut goes
              where the work actually is. */}
          {p.tracks_units ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setUnitsFor(p)}
              aria-label={`Units of ${p.name}`}
              title={p.unit_kind === 'serial' ? 'Book in and track each serial number' : 'Book in and track each IMEI'}
            >
              <Smartphone size={15} />
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setActivityFor(p.id)}
            aria-label={`Activity for ${p.name}`}
            title="Sales, deliveries and cost changes"
          >
            <History size={15} />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setEditing(p)}
            aria-label={`Edit ${p.name}`}
            title="Edit this product"
          >
            <Pencil size={15} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => toggleArchive(p)}
            aria-label={p.active ? `Archive ${p.name}` : `Restore ${p.name}`}
          >
            {p.active ? <Archive size={14} /> : <ArchiveRestore size={14} />}
          </Button>
        </div>
      ),
    },
  ];

  /*
   * The catalogue on a phone.
   *
   * Eleven columns is a table, and this app turns tables into cards on a narrow
   * screen — one card, eleven lines of "label · value". For a document of a
   * dozen rows that is exactly right. For a catalogue it is a disaster: one
   * product filled the screen, so searching meant typing a word and then
   * scrolling past a wall of Category / Stock / Price / Wholesale / Average
   * cost to find out whether the second result was the one. With the keyboard
   * up there was room for a *fraction* of one product, which is what the shop
   * reported: "the items are not shown well, things are messy".
   *
   * So on a phone a product is two lines, and they are the two a shopkeeper is
   * actually looking for: what it is called and what it sells for, then how to
   * tell it apart and how many are left. Everything else is a tap away in the
   * product itself, which is where it was going to be read properly anyway.
   *
   * Still a `<tr>`, so the windowing above keeps working — a catalogue is
   * thousands of rows and rendering them all is how a phone locks up.
   */
  const PHONE_COLUMN = {
    key: 'phone',
    label: 'Product',
    cell: (p) => (
      <button
        type="button"
        onClick={() => setEditing(p)}
        className="flex w-full items-start justify-between gap-3 text-start"
      >
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-slate-800 wrap-anywhere">{p.name}</span>
          <span className="block text-xs text-slate-500 wrap-anywhere">
            {[p.sku, p.category_name].filter(Boolean).join(' · ') || '—'}
          </span>
        </span>
        <span className="shrink-0 text-end">
          <span className="tnum block font-semibold text-slate-800">{money(p.price)}</span>
          {showCosts && !p.is_service && (
            <span className="tnum block text-xs text-slate-500" data-phone-cost>
              {money(p.cost)} cost
            </span>
          )}
          <span className="block text-xs">
            {p.is_service ? (
              <span className="text-slate-400">service</span>
            ) : p.wallet_id ? (
              <span className="text-brand-700">card</span>
            ) : p.stock_by_branch?.length > 1 ? (
              /* All branches: each shelf's own count, never their sum. */
              <span className="tnum text-slate-500">
                {p.stock_by_branch.map((b) => `${b.branch_code || b.branch_name} ${b.stock}`).join(' · ')}
              </span>
            ) : p.stock <= 0 ? (
              <span className="font-medium text-red-600">out of stock</span>
            ) : (
              <span
                className={cx(
                  'tnum',
                  p.stock <= (p.reorder_point ?? 0) ? 'font-medium text-amber-700' : 'text-slate-500',
                )}
              >
                {p.stock} left
              </span>
            )}
          </span>
        </span>
      </button>
    ),
  };

  const cols = useColumns('products', COLUMNS);
  const narrow = useNarrow();
  /* The reader's own column choices are a desk decision; on a phone there is
     one column and the picker that sets them is hidden with it. */
  /* With costs switched on, the two cost columns show whatever the picker says. */
  const desktopShown = showCosts
    ? COLUMNS.filter((c) => cols.visible.includes(c) || c.key === 'cost' || c.key === 'avgCost')
    : cols.visible;
  const shown = narrow ? [PHONE_COLUMN] : desktopShown;

  /*
   * The heading bands, worked out from whichever columns are actually showing.
   *
   * Derived rather than declared, because the reader can hide any column that
   * is not fixed — a band written down as three columns wide is a band that
   * spans the wrong things the moment somebody hides one of them, and the
   * heading silently stops sitting over its own numbers.
   */
  const bands = [];
  (narrow ? [] : desktopShown).forEach((c, i) => {
    const previous = i > 0 ? desktopShown[i - 1].band ?? null : undefined;
    const band = c.band ?? null;
    if (band !== previous) {
      bands.push({ name: band, span: 1 });
      /* Marks the column a rule is drawn down, so the two heading rows and the
         body all break in the same places. */
      c.bandStart = i > 0;
    } else {
      bands[bands.length - 1].span += 1;
      c.bandStart = false;
    }
  });

  const STOCK_FILTERS = [
    ['all', 'All'],
    ['in', 'In stock'],
    ['low', 'Low'],
    ['out', 'Out of stock'],
    ['nocost', 'No cost'],
  ];

  /* Services and cards have no shelf, so a question about the shelf leaves
     them out rather than filing them under "out of stock". */
  const onShelf = (p) => !p.is_service && !p.wallet_id;
  const passesStock = (p) => {
    switch (stockFilter) {
      case 'in':
        return onShelf(p) && p.stock > 0;
      case 'low':
        return onShelf(p) && p.stock > 0 && p.stock <= (p.reorder_point ?? 0);
      case 'out':
        return onShelf(p) && p.stock <= 0;
      case 'nocost':
        return !p.is_service && !(Number(p.cost) > 0);
      default:
        return true;
    }
  };

  const visible = (products || []).filter((p) => {
    const term = search.trim().toLowerCase();
    /* Words in any order, across every code the product answers to — see
       lib/search.js. */
    return (
      matchesSearch(term, p.name, p.sku, p.barcodes) &&
      (showArchived ? true : p.active) &&
      passesStock(p) &&
      (!categoryFilter || String(p.category_id ?? '') === categoryFilter)
    );
  });
  const filtering = stockFilter !== 'all' || categoryFilter !== '';

  /*
   * Only the rows in the window get rendered. A catalogue this size is tens of
   * thousands of elements otherwise, and the screen goes sticky under the
   * scroll. See lib/windowedRows.js.
   */
  const rows = useWindowedRows({ keys: visible.map((p) => p.id) });

  /*
   * The search's own totals. Worked out from the rows on screen rather than
   * asked of the server, so it can never disagree with the list underneath it.
   */
  const found = (() => {
    let units = 0;
    let cost = 0;
    let retail = 0;
    let noCost = 0;
    for (const p of visible) {
      const stock = Number(p.stock) || 0;
      units += stock;
      retail += (Number(p.price) || 0) * stock;
      /* Nought is a blank, not a price — `products.cost` is NOT NULL DEFAULT 0,
         so the null check alone never fired and every uncosted shelf was
         quietly valued at nothing. Same rule as the profit report (#193). */
      if (!(Number(p.cost) > 0) && !p.is_service && stock > 0) noCost += 1;
      cost += (Number(p.cost) || 0) * stock;
    }
    const round2 = (n) => Math.round(n * 100) / 100;
    return { units, cost: round2(cost), retail: round2(retail), noCost };
  })();

  return (
    <div className="flex h-full flex-col">
      {/*
        * While a search is running on a phone, the title and the set-up buttons
        * step aside.
        *
        * They are worth their space on a monitor and worth nothing at all in
        * the moment somebody is typing a product name with the keyboard up —
        * that is the moment the shop reported, and the moment the screen had
        * least to give. Clearing the box brings them straight back, so nothing
        * is hidden behind a gesture nobody would guess at.
        */}
      {!(narrow && search.trim()) && (
      <PageHeader
        title="Products"
        /* "Your catalog" is a caption on a screen titled Products. At a desk it
           costs nothing; on a phone it is a line of the screen that the
           catalogue itself could have had. */
        subtitle={narrow ? null : 'Your catalog'}
        actions={
          <>
            {/*
              * On a phone these are icons, and the words go into the label a
              * screen reader gets.
              *
              * Four buttons with words on them wrapped onto two rows and took
              * a third of a handset's screen before the search box — which is
              * the only thing anybody opens this page to use. They are set-up
              * jobs done once a month; the catalogue underneath is read every
              * day, and it was getting whatever was left.
              */}
            {narrow ? (
              <OverflowMenu
                label="More"
                items={[
                  { label: 'Categories', icon: Tags, onClick: () => setManagingCategories(true) },
                  { label: 'Find pictures', icon: Images, onClick: () => setFindingPhotos(true) },
                  { label: 'Import a catalogue', icon: Upload, onClick: () => navigate('/admin/import') },
                  { label: 'Export this list', icon: Download, onClick: () => setExporting(true) },
                  { label: 'Find a handset', icon: Smartphone, onClick: () => setFinding('') },
                ]}
              />
            ) : (
              <>
                <Button
                  variant="secondary"
                  onClick={() => setManagingCategories(true)}
                  aria-label="Categories"
                  title="Categories"
                >
                  <Tags size={16} /> <span className="hidden sm:inline">Categories</span>
                </Button>
                {/* Beside Import for the same reason Categories is: this is the
                    other way a catalogue gets filled in without typing. */}
                <Button
                  variant="secondary"
                  onClick={() => setFindingPhotos(true)}
                  aria-label="Find pictures"
                  title="Find pictures"
                >
                  <Images size={16} /> <span className="hidden sm:inline">Find pictures</span>
                </Button>
                <Link to="/admin/import">
                  <Button variant="secondary" aria-label="Import" title="Import a catalogue">
                    <Upload size={16} /> <span className="hidden sm:inline">Import</span>
                  </Button>
                </Link>
                {/* The list as it stands — search, filters and all — taken away as a file. */}
                <Button
                  variant="secondary"
                  onClick={() => setExporting(true)}
                  aria-label="Export"
                  title="Export this list as Excel or PDF"
                  data-export-products
                >
                  <Download size={16} /> <span className="hidden sm:inline">Export</span>
                </Button>
                {/* One box for "where is this phone" — see HandsetFinder. */}
                <Button
                  variant="secondary"
                  onClick={() => setFinding('')}
                  aria-label="Find a handset"
                  title="Where is this handset? Type or scan an IMEI"
                  data-find-handset
                >
                  <Smartphone size={16} /> <span className="hidden sm:inline">Find a handset</span>
                </Button>
              </>
            )}
            {/* The one that keeps its word, because it is the one that gets
                pressed and an icon alone would be a guess. */}
            <Button onClick={() => setEditing(null)}>
              <Plus size={16} /> {narrow ? 'New' : 'New product'}
            </Button>
          </>
        }
      />
      )}

      {/*
        * The table gets the window.
        *
        * The page used to scroll as a whole, which meant the search box and the
        * filters scrolled off the top and the screen wasted its last inch on
        * padding below a list that had already run out of room. Now the card
        * fills the height, the controls stay put, and the only thing that
        * scrolls is the rows — which is the only thing there is more of.
        */}
      <div className="min-h-0 flex-1 p-4 sm:p-6">
        <Card className="flex h-full flex-col overflow-hidden">
          {/*
            * One line on a phone. It wrapped onto two — the search box, then
            * the scanner and "Show archived" underneath — which is fifty
            * pixels of a screen that has already spent most of itself before
            * the first product.
            */}
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2.5 sm:gap-3 sm:px-5 sm:py-3">
            {/* Free to shrink on a phone: a 12rem floor plus the scanner
                plus the archived switch came to three pixels more than the
                card is wide, so the switch dropped onto a line of its own. */}
            <div className="relative min-w-0 flex-1 sm:min-w-[12rem]">
              <Search
                size={16}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400"
              />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by name, SKU or barcode…"
                /*
                 * The size of the thing on a phone: a full-width pill the
                 * thumb finds first, the way every phone app draws its
                 * search. On a desk the compact box it always was.
                 */
                className="h-11 w-full rounded-full bg-slate-100 pr-3 pl-10 text-base ring-1 ring-transparent transition focus:bg-white focus:ring-brand-600 focus:outline-none sm:h-9 sm:rounded-lg sm:pl-9 sm:text-sm"
              />
            </div>
            {/* A long run of digits in the product search is an IMEI, not a
                name — offer the finder rather than an empty list. */}
            {looksLikeImei(search) && (
              <Button variant="secondary" size="sm" onClick={() => setFinding(search.trim())} data-find-handset-chip>
                <Smartphone size={14} /> Look up this IMEI
              </Button>
            )}

            {/* Walking the shelves with a phone: point it at the box rather
                than typing thirteen digits off it. */}
            {canScan() && <ScanButton onClick={() => setScanning(true)} />}
            {/*
              * On a phone the two switches live behind one button, and the
              * search box gets the width they were taking. On a desk they
              * stay where a glance finds them.
              */}
            {narrow && (
              <OverflowMenu
                label="Filters"
                items={[
                  { label: 'Show archived', icon: Archive, checked: showArchived, onClick: () => setShowArchived((v) => !v) },
                  { label: 'Show costs', icon: showCosts ? EyeOff : Eye, checked: showCosts, onClick: toggleCosts },
                ]}
              />
            )}
            {/* "Show archived" is four words for a switch that is off all but
                twice a year. On a phone it is the word that matters. */}
            {!narrow && (
            <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm text-slate-600">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-brand-600"
              />
              <span className="sm:hidden">Archived</span>
              <span className="hidden sm:inline">Show archived</span>
            </label>
            )}

            {!narrow && (
            <button
              type="button"
              onClick={toggleCosts}
              aria-pressed={showCosts}
              data-show-costs
              className={cx(
                'flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ring-1 transition',
                showCosts
                  ? 'bg-brand-50 text-brand-800 ring-brand-200 hover:bg-brand-100'
                  : 'bg-white text-slate-600 ring-edge hover:bg-slate-50',
              )}
            >
              {showCosts ? <EyeOff size={14} /> : <Eye size={14} />}
              {showCosts ? 'Hide costs' : 'Show costs'}
            </button>
            )}

            {/* Beside the search rather than in the header: it is a choice
                about the table underneath, made while looking at it. */}
            {!narrow && (
              <ColumnPicker
                table="products"
                columns={COLUMNS}
                hidden={cols.hidden}
                onChange={cols.setHidden}
              />
            )}
          </div>

          {/*
            * What the search just added up to.
            *
            * "How many batteries have I got, and what are they worth?" is a
            * stocktaking question, and the answer was a column of numbers to
            * add up by eye — or an export. Typing the word is already the
            * whole query; this is just the total of what came back.
            *
            * Cost, not price: what is on the shelf is money the shop has spent
            * and not yet got back, which is the figure a stocktake is about.
            * A product with no cost recorded is counted in the quantity and
            * said out loud below, rather than quietly valued at nothing.
            */}
          <div className="flex items-center gap-2 overflow-x-auto border-b border-slate-100 px-4 py-2 sm:px-5">
            {/*
              * A strip that scrolls sideways on a phone rather than wrapping.
              * Five chips and a category box wrapped to three rows on a
              * handset, which is the screen this page has just been made to
              * stop wasting.
              */}
            <div className="flex shrink-0 items-center gap-1 rounded-lg bg-slate-100 p-0.5">
              {STOCK_FILTERS.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStockFilter(key)}
                  aria-pressed={stockFilter === key}
                  data-stock-filter={key}
                  className={cx(
                    'rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition sm:px-2.5 sm:py-1 sm:text-xs',
                    stockFilter === key
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-800',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Filter by category"
              className="h-8 shrink-0 rounded-lg bg-slate-100 px-2 text-xs font-medium text-slate-700 ring-1 ring-transparent focus:bg-white focus:ring-brand-600 focus:outline-none"
            >
              <option value="">Every category</option>
              {categories.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </select>
            <StockScope value={stockScope} onChange={setStockScope} />
            {filtering && (
              <button
                type="button"
                onClick={() => {
                  setStockFilter('all');
                  setCategoryFilter('');
                }}
                className="shrink-0 text-xs font-medium text-brand-700 hover:underline"
              >
                Clear
              </button>
            )}
          </div>

          {products &&
            (search.trim() || showCosts) &&
            visible.length > 0 &&
            /*
              * Five phrases across the top of a monitor; on a phone they wrapped
              * to four lines and pushed the results themselves off the screen.
              * The same facts, said in the shortest form that still means them,
              * on one line that does not wrap.
              */
            (narrow ? (
              <div className="flex items-baseline gap-x-3 overflow-hidden border-b border-slate-100 bg-slate-50 px-4 py-1.5 text-xs whitespace-nowrap text-slate-500">
                <span className="tnum font-semibold text-slate-800">{visible.length}</span>
                <span className="tnum">{found.units} in stock</span>
                <span className="tnum">{money(found.cost)} at cost</span>
                {found.noCost > 0 && <span className="tnum text-amber-700">{found.noCost} uncosted</span>}
              </div>
            ) : (
              <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 border-b border-slate-100 bg-slate-50 px-5 py-2.5 text-sm">
                <span className="text-slate-500">
                  <span className="tnum font-semibold text-slate-800">{visible.length}</span>{' '}
                  {visible.length === 1 ? 'product' : 'products'}
                  {search.trim() ? ` matching “${search.trim()}”` : ' shown'}
                </span>
                <span className="text-slate-500">
                  <span className="tnum font-semibold text-slate-800">{found.units}</span> in stock
                </span>
                <span className="text-slate-500">
                  worth <span className="tnum font-semibold text-slate-800">{money(found.cost)}</span>{' '}
                  at cost
                </span>
                {found.retail > 0 && (
                  <span className="text-slate-400">· {money(found.retail)} at the shelf price</span>
                )}
                {found.noCost > 0 && (
                  <span className="text-amber-700">
                    · {found.noCost} with no cost recorded, so the value is short
                  </span>
                )}
              </div>
            ))}

          {!products ? (
            <div className="space-y-2 p-5">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-12" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <EmptyState
              icon={Package}
              title="No products"
              description={
                search || filtering
                  ? 'Nothing matches your search and filters.'
                  : 'Add a product or import your catalog.'
              }
              action={
                <Link to="/admin/import">
                  <Button variant="secondary">
                    <Upload size={16} /> Import a CSV
                  </Button>
                </Link>
              }
            />
          ) : (
            <div ref={rows.scrollRef} className="min-h-0 flex-1 overflow-auto">
              {/*
                * `table-fixed` on a phone: the one column is the screen's
                * width and the names wrap inside it. Left to size itself the
                * table grew to whatever the longest name measured on one
                * line — 664 pixels on a 390-pixel screen — and the whole
                * catalogue had to be dragged sideways to read a price.
                */}
              <table className={cx('w-full text-sm', narrow && 'no-cards table-fixed')}>
                {/*
                  * Two rows of heading, because the columns are three different
                  * kinds of fact about one product and reading them as one flat
                  * row means working that out afresh every time. What it is,
                  * what it costs and sells for, how many are here — said once
                  * across the top, so the eye can go to the band it wants and
                  * then to the column.
                  *
                  * Sticky, because a catalogue is two thousand rows and a
                  * heading that scrolls away leaves a wall of numbers with
                  * nothing to say which is the cost and which is the margin.
                  */}
                {/*
                  * Both rows are pinned, not the `thead`.
                  *
                  * Sticky on the section works in some browsers and quietly
                  * does not in others, and the way it fails is a row of the
                  * catalogue sliding up *between* the two heading rows —
                  * legible enough to look deliberate and wrong enough to make
                  * the column above it mean nothing. Pinning the cells is the
                  * form that holds everywhere. The band row is a fixed height
                  * so the row beneath it knows exactly where to stop.
                  */}
                {/* A heading row naming one column "Product" is a line of
                    the screen spent saying what is obvious. */}
                <thead className={cx('z-10 text-left text-xs text-slate-500', narrow && 'hidden')}>
                  <tr className="border-b border-slate-100">
                    {bands.map((b, i) => (
                      <th
                        key={b.name ?? `gap-${i}`}
                        colSpan={b.span}
                        className={cx(
                          'sticky top-0 z-20 h-7 bg-white px-2.5 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-slate-400 uppercase',
                          b.name === null && 'right-0 z-30',
                          /* A rule between bands, not around them: it separates
                             without drawing a box the data does not live in. */
                          i > 0 && 'border-l border-slate-100',
                        )}
                      >
                        {b.name}
                      </th>
                    ))}
                  </tr>
                  <tr className="border-b border-slate-200">
                    {shown.map((c) => (
                      <th
                        key={c.key}
                        className={cx(
                          'sticky top-7 z-20 bg-white px-2.5 pt-0.5 pb-2 font-medium',
                          c.width,
                          c.align === 'right' && 'text-right',
                          c.pad && 'sm:pl-5',
                          c.bandStart && 'border-l border-slate-100',
                          c.key === 'actions' && 'right-0 z-30',
                        )}
                      >
                        {c.head ?? c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule">
                  {/*
                    * Two spacers holding open the rows that are not rendered,
                    * so the scrollbar is the length of the whole catalogue and
                    * the position in it means what it looks like it means.
                    */}
                  {rows.padTop > 0 && (
                    <tr aria-hidden="true" style={{ height: rows.padTop }}>
                      <td colSpan={shown.length} />
                    </tr>
                  )}
                  {visible.slice(rows.start, rows.end).map((p) => (
                    <tr
                      key={p.id}
                      /* The hook measures each row by this key — see
                         lib/windowedRows.js. */
                      data-row={p.id}
                      className={cx('group/row hover:bg-slate-50/60', !p.active && 'opacity-55')}
                    >
                      {shown.map((c) => (
                        <td
                          key={c.key}
                          /* Tighter than it was: a catalogue is read by
                             scanning down it, and every row that does not fit
                             is a row somebody has to scroll for. */
                          className={cx(
                            'px-2.5 py-1.5',
                            c.width,
                            c.align === 'right' && 'tnum text-right',
                            c.pad && 'sm:pl-5',
                            c.bandStart && 'border-l border-slate-100',
                            /* Pinned to the right edge. A wide catalogue scrolls
                               sideways, and buttons that scroll out of the
                               window are buttons nobody can press without first
                               working out that the table moves. */
                            c.key === 'actions' &&
                              'sticky right-0 bg-white shadow-[-8px_0_8px_-8px_rgba(15,23,42,0.15)] group-hover/row:bg-slate-50',
                          )}
                        >
                          {c.cell(p)}
                        </td>
                      ))}
                    </tr>
                  ))}
                  {rows.padBottom > 0 && (
                    <tr aria-hidden="true" style={{ height: rows.padBottom }}>
                      <td colSpan={shown.length} />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {editing !== undefined && (
        <ProductModal
          product={editing}
          categories={categories}
          allProducts={products || []}
          onClose={() => setEditing(undefined)}
          /* Just the shelves, not the whole catalogue: a category named inside
             the dialog must appear in its list without the products behind it
             reloading under the form somebody is still filling in. */
          onCategories={loadCategories}
          onSaved={() => {
            setEditing(undefined);
            load();
          }}
        />
      )}

      <PhotoFinder
        open={findingPhotos}
        onClose={() => setFindingPhotos(false)}
        /* Only when it actually changed something: a product list carrying a
           picture per row is not a cheap thing to fetch twice for nothing. */
        onChanged={load}
      />

      {scanning && (
        <BarcodeScanner
          onCancel={() => setScanning(false)}
          onScanned={(code) => {
            setScanning(false);
            // Into the box, which already matches on barcode as well as name
            // and SKU — so a scan narrows the list the way typing would.
            setSearch(code);
          }}
        />
      )}

      {activityFor && (
        <ItemActivity
          productId={activityFor}
          onClose={() => setActivityFor(null)}
          /* An invoice is opened where it can be read, printed and corrected —
             the documents screen already does all three, and lands on the one
             asked for by number. */
          onOpenDocument={(row) =>
            navigate(`/admin/documents?number=${encodeURIComponent(row.reference)}`)
          }
          /* Only reached when the server did not send the sale's id — the
             Sales screen finds it by the number on the row. */
          onOpenSale={(row) => navigate(`/admin/orders?number=${encodeURIComponent(row.reference)}`)}
        />
      )}

      {managingCategories && (
        <CategoryManager onClose={() => setManagingCategories(false)} onChanged={load} />
      )}

      <HandsetFinder open={finding !== null} initialImei={finding || ''} onClose={() => setFinding(null)} />

      {/*
        * The rows are the ones on screen right now — the search, the stock
        * filter and the category all apply — and the columns are whatever the
        * owner ticks; costs are offered only to somebody allowed to see them.
        */}
      <ExportList
        open={exporting}
        onClose={() => setExporting(false)}
        title="Products"
        subtitle={[search.trim() && `search “${search.trim()}”`, stockFilter !== 'all' && stockFilter.replace('_', ' '), showArchived && 'including archived'].filter(Boolean).join(' · ') || null}
        filename="Products"
        storageKey="pos_export_products"
        rows={visible}
        columns={[
          { key: 'name', label: 'Name', get: (p) => p.name },
          { key: 'sku', label: 'SKU', get: (p) => p.sku || '' },
          { key: 'barcode', label: 'Barcode', get: (p) => (p.barcodes || []).join(' ') || p.barcode || '' },
          { key: 'category', label: 'Category', get: (p) => p.category_name || '' },
          { key: 'supplier', label: 'Supplier', get: (p) => p.supplier || '', default: false },
          { key: 'stock', label: 'Stock', align: 'right', get: (p) => (p.wallet_id || p.is_service ? '' : Number(p.stock) || 0) },
          { key: 'price', label: 'Price (USD)', align: 'right', get: (p) => Number(p.price) || 0 },
          { key: 'price_lbp', label: 'Price (LL)', align: 'right', get: (p) => (p.price_lbp ?? (rate > 0 ? toLbp(p.price) : '')) },
          { key: 'wholesale', label: 'Wholesale (USD)', align: 'right', get: (p) => (p.wholesale_price === null || p.wholesale_price === undefined ? '' : Number(p.wholesale_price)), default: false },
          /* The costs are offered whenever the page is — the column picker
             already shows them to whoever can open it, whatever the Show
             costs button happens to be set to. */
          { key: 'cost', label: 'Cost (USD)', align: 'right', get: (p) => Number(p.cost) || 0 },
          { key: 'avg_cost', label: 'Average cost (USD)', align: 'right', get: (p) => (p.avg_cost === null || p.avg_cost === undefined ? '' : Number(p.avg_cost)), default: false },
          { key: 'margin', label: 'Margin %', align: 'right', get: (p) => (p.price > 0 ? Math.round(((p.price - (p.avg_cost ?? p.cost)) / p.price) * 100) : ''), default: false },
          { key: 'reorder', label: 'Reorder point', align: 'right', get: (p) => p.reorder_point ?? '', default: false },
          { key: 'active', label: 'Active', get: (p) => (p.active ? 'yes' : 'archived'), default: false },
        ]}
      />

      {unitsFor && (
        <Modal
          open
          onClose={() => setUnitsFor(null)}
          title={unitsFor.name}
          subtitle="Each handset, and what became of it"
          size="lg"
        >
          <UnitsPanel product={unitsFor} onChanged={load} />
        </Modal>
      )}
    </div>
  );
}
