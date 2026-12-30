import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { can } from '../lib/permissions.js';
import {
  archiveBranch,
  branchById,
  createBranch,
  deleteBranch,
  ensureBranchTill,
  listBranches,
  reopenBranch,
  updateBranch,
  warehouseBranchId,
} from '../lib/branches.js';
import { stockByBranch } from '../lib/stock.js';
import { incomingCount } from '../lib/stockTransfers.js';

const router = Router();

/** `{ id, name }` of the warehouse, or null when the company has none. */
function warehouseBranch() {
  const id = warehouseBranchId();
  if (!id) return null;
  const b = branchById(id);
  return b ? { id: b.id, name: b.name, code: b.code } : null;
}
const setup = [requireAuth, requirePermission('branches')];

/**
 * Which branches exist, and which one the caller is in.
 *
 * Open to any signed-in user, because the app has to be able to say where you
 * are working — but `canSwitch` is what decides whether the picker is a choice
 * or a label.
 */
router.get('/', requireAuth, (req, res) => {
  const canSwitch = can(req.user, 'branches');
  const all = listBranches({ activeOnly: !canSwitch });

  res.json({
    branches: canSwitch ? all : all.filter((b) => b.id === req.branchId),
    current: req.branchId,
    home: req.user.branch_id ?? null,
    canSwitch,
    /*
     * How many shops there are, as distinct from how many this person may see.
     *
     * Somebody pinned to a counter is sent one branch — their own — so the app
     * could not tell "a shop with one branch" from "a cashier at one of three",
     * and hid the branch name in both cases. The first is right: a shop with
     * one counter should never be told which counter. The second left a clerk
     * at Saida with nothing on screen saying so, which matters the moment
     * somebody has to check they are ringing up against the right shelf.
     */
    total: listBranches({ activeOnly: true }).length,
    incoming: incomingCount(req.branchId),
    /* Named even for somebody who cannot see the whole list: the Move stock
       screen offers to pull from it, and a cashier with no branch permission
       still needs to know where "the warehouse" is. */
    warehouse: warehouseBranch(),
  });
});

router.get('/:id', ...setup, (req, res) => {
  const branch = branchById(Number(req.params.id));
  if (!branch) return res.status(404).json({ error: 'That branch does not exist' });
  res.json({ branch });
});

/**
 * Open a second shop.
 *
 * It gets a till of its own straight away — a branch that cannot take a cash
 * sale is not open, and finding that out at the counter on the first morning is
 * the worst possible time.
 */
router.post('/', ...setup, (req, res) => {
  try {
    const branch = createBranch(req.body || {});
    // A warehouse takes no money, so it gets no drawer to count.
    if (!branch.is_warehouse) ensureBranchTill(branch.id);
    res.status(201).json({ branch });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/:id', ...setup, (req, res) => {
  try {
    res.json({ branch: updateBranch(Number(req.params.id), req.body || {}) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/:id', ...setup, (req, res) => {
  try {
    res.json({ branch: archiveBranch(Number(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:id/reopen', ...setup, (req, res) => {
  res.json({ branch: reopenBranch(Number(req.params.id)) });
});

/**
 * Gone for good — a closed branch nothing was ever recorded at.
 *
 * Its own verb rather than a change of meaning for DELETE above: the phone
 * app carries its own copy of the screens, and a Close button built against
 * the old meaning must go on closing, not start deleting.
 */
router.post('/:id/delete', ...setup, (req, res) => {
  try {
    res.json({ branch: deleteBranch(Number(req.params.id)), deleted: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** Where one product is, across every shop. */
router.get('/stock/:productId', requireAuth, (req, res) => {
  res.json({ branches: stockByBranch(Number(req.params.productId)) });
});

export default router;
