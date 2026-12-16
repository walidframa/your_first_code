import { Router } from 'express';
import { db, transaction } from '../db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { decryptSecret } from '../lib/secrets.js';
import { normaliseImei } from '../lib/units.js';
import { getSettings } from '../lib/settings.js';
import { dayEndUtc, dayStartUtc } from '../lib/shopTime.js';
import { recordMovement, registerAccountId, registerSession, requiresSession, tillFor } from '../lib/cash.js';
import {
  REPAIR_STATUSES,
  addPart,
  editTicket,
  hasDetailEdits,
  putOnAccount,
  openTicket,
  removePart,
  repairProfit,
  repairProfitByPeriod,
  setOutsideCost,
  setStatus,
  takePayment,
  takeTradeIn,
  ticketWithDetail,
  warrantyOf,
  undoTradeIn,
  outstandingOn,
  correctMoney,
  editTradeIn,
  readRepairTenders,
  cashTender,
  recordRepairPayments,
  describePayments,
} from '../lib/repairs.js';
import { repairMessage, sendable } from '../lib/whatsapp.js';
import { branchScope } from '../lib/branchScope.js';
import { presetRange } from '../lib/profit.js';
import { getIdPhoto, removeIdPhoto, setIdPhoto } from '../lib/idPhotos.js';
import { notify } from '../lib/telegram.js';
import { deletedText } from '../lib/notifyText.js';

const router = Router();

router.get('/statuses', requireAuth, (req, res) => {
  res.json({ statuses: REPAIR_STATUSES });
});

/**
 * What the bench made.
 *
 * Behind `reports` rather than `repairs`, like every other profit figure in
 * this app: taking a phone in and knowing what the bench earns last month are
 * different jobs, and the second is the owner's.
 *
 * Declared above `/:id` because Express matches in order and "profit" is a
 * perfectly good id as far as a route pattern is concerned.
 */
router.get('/profit', requireAuth, requirePermission('reports'), (req, res) => {
  const { preset, groupBy } = req.query;
  /* A named period — "this week", "last month" — on the shop's own calendar,
     the same names the Profit page answers to. */
  const range = preset
    ? presetRange(preset)
    : { from: req.query.from || null, to: req.query.to || null };
  // The whole company's bench when asked for and allowed; this counter's otherwise.
  const scope = { ...range, branchId: branchScope(req) };

  try {
    const report = repairProfit(scope);
    /* Cut by day, week or month when asked: the rows add up to the figures
       above them, which is what makes them worth having. */
    if (groupBy) report.byPeriod = repairProfitByPeriod({ ...scope, groupBy });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** The workshop board: what is in, and what is waiting on whom. */
router.get('/', requireAuth, (req, res) => {
  const { status, q, from = null, to = null } = req.query;
  const clauses = [];
  const params = [];

  /*
   * One shop's bench, when asked. The board shows every branch by default —
   * a phone left at the other shop is still a phone the company has — and
   * narrows to one when the filter says so.
   */
  if (req.query.branchId) {
    clauses.push('t.branch_id = ?');
    params.push(Number(req.query.branchId));
  }

  if (status && status !== 'open') {
    if (!REPAIR_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${REPAIR_STATUSES.join(', ')}` });
    }
    clauses.push('t.status = ?');
    params.push(status);
  } else if (status === 'open') {
    // The default view is work still on the bench; collected jobs pile up fast.
    clauses.push("t.status NOT IN ('collected', 'cancelled')");
  }

  /*
   * Dated here rather than filtered in the browser.
   *
   * The list is capped at the newest 200, and the screen used to narrow *those*
   * by date — so asking for March on a busy bench showed however much of March
   * happened to fall inside the most recent two hundred tickets, silently. The
   * cap is still there; it now applies to the period asked for.
   */
  /* Cut where every other report cuts the day — see lib/shopTime.js. */
  if (from) {
    clauses.push('t.created_at >= ?');
    params.push(dayStartUtc(from));
  }
  if (to) {
    clauses.push('t.created_at <= ?');
    params.push(dayEndUtc(to));
  }

  if (q) {
    const like = `%${String(q).toLowerCase()}%`;
    clauses.push(
      '(LOWER(t.ticket_number) LIKE ? OR LOWER(t.customer_name) LIKE ? OR LOWER(t.customer_phone) LIKE ? OR t.imei = ?)',
    );
    params.push(like, like, like, normaliseImei(q));
  }

  const tickets = db
    .prepare(
      `SELECT t.*, u.name AS taken_by_name, b.name AS branch_name, b.code AS branch_code,
              (SELECT COUNT(*) FROM repair_parts p WHERE p.ticket_id = t.id) AS part_count,
              (SELECT COALESCE(SUM(p.price * p.quantity), 0) FROM repair_parts p WHERE p.ticket_id = t.id)
                AS parts_total
       FROM repair_tickets t
       LEFT JOIN users u ON u.id = t.taken_by
       LEFT JOIN branches b ON b.id = t.branch_id
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 200`,
    )
    .all(...params);

  res.json({ tickets });
});

router.get('/:id', requireAuth, (req, res) => {
  const detail = ticketWithDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: 'Ticket not found' });
  res.json(detail);
});

/**
 * The ticket as a WhatsApp message, so the customer has the number on their
 * phone as well as on the slip they will probably lose.
 *
 * Open to anyone who can see the ticket, which is the same people who can take
 * one in. The passcode is not in the message — see repairMessage.
 */
router.get('/:id/whatsapp', requireAuth, (req, res) => {
  const message = repairMessage(req.params.id);
  if (!message) return res.status(404).json({ error: 'Ticket not found' });
  res.json(sendable(message, req.query.phone || null));
});

/**
 * The passcode the customer handed over.
 *
 * Admin only and one at a time, like any other credential the shop holds. A
 * technician who needs it can be given it; a screen listing every phone in the
 * shop should not also list how to unlock them.
 */
router.get('/:id/passcode', requireAuth, requirePermission('secrets'), (req, res) => {
  const ticket = db.prepare('SELECT * FROM repair_tickets WHERE id = ?').get(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  res.json({ passcode: decryptSecret(ticket.passcode_enc) });
});

router.post('/', requireAuth, (req, res) => {
  try {
    const id = transaction(() => openTicket(req.body || {}, req.user.id, req.branchId))();
    res.status(201).json(ticketWithDetail(id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id', requireAuth, (req, res) => {
  const { status, note, quoted, outsideCost, charged, paidUsd, paidLbp } = req.body || {};
  try {
    transaction(() => {
      // The facts of the job — whose phone, which phone, what is wrong with
      // it — put right after the ticket was opened. See editTicket.
      if (hasDetailEdits(req.body)) editTicket(req.params.id, req.body, req.user.id);
      // What the job cost the shop outside. Settable on its own, and on a
      // closed job, because the technician's bill arrives when it arrives.
      if (outsideCost !== undefined) setOutsideCost(req.params.id, outsideCost, req.user.id);
      // What it was charged and what was paid, put right after the fact — the
      // till moves by the difference, see correctMoney.
      if (charged !== undefined || paidUsd !== undefined || paidLbp !== undefined) {
        correctMoney(req.params.id, { charged, paidUsd, paidLbp }, req.user.id);
      }
      if (quoted !== undefined) {
        db.prepare(`UPDATE repair_tickets SET quoted = ?, updated_at = datetime('now') WHERE id = ?`).run(
          quoted === null ? null : Number(quoted),
          req.params.id,
        );
      }
      if (status) setStatus(req.params.id, status, note, req.user.id);
    })();
    res.json(ticketWithDetail(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:id/parts', requireAuth, (req, res) => {
  try {
    const detail = transaction(() => addPart(req.params.id, req.body || {}, req.user.id))();
    res.status(201).json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/parts/:partId', requireAuth, (req, res) => {
  try {
    const detail = transaction(() => removePart(req.params.partId, req.user.id))();
    res.json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Take money on a job that is still on the bench.
 *
 * The common case, and until now the app had no way to say it: the customer
 * hands over the phone and pays the agreed price on the spot, then comes back
 * on Thursday. The cash goes into the drawer the moment it is taken, because it
 * is in the drawer, and the ticket carries on being a ticket. Card and Whish
 * money is written on the ticket and nowhere near the drawer — see
 * readRepairTenders.
 */
router.post('/:id/payment', requireAuth, (req, res) => {
  const { charged = null, payments = [], note, outsideCost, onAccount = false, amount = null } = req.body || {};

  /*
   * On the customer's account rather than across the counter — see
   * putOnAccount. The charge and the outside cost are written in the same
   * breath, as with cash.
   */
  if (onAccount) {
    try {
      const detail = transaction(() => {
        setOutsideCost(req.params.id, outsideCost, req.user.id);
        return putOnAccount(req.params.id, { amountUsd: amount, charged, note }, req.user.id);
      })();
      return res.json(detail);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  try {
    const detail = transaction(() => {
      const ticket = db.prepare('SELECT * FROM repair_tickets WHERE id = ?').get(req.params.id);
      if (!ticket) throw new Error('Ticket not found');

      const tender = readRepairTenders(payments);
      // Only the cash needs a drawer to go into; a card or a Whish transfer
      // does not touch it, and refusing those would stop the bench for no reason.
      if ((tender.cashUsd > 0 || tender.cashLbp > 0) && requiresSession() && !registerSession(ticket.branch_id)) {
        throw new Error('The cashbox is closed — open it before taking cash');
      }
      recordMovement({
        kind: 'sale',
        amountUsd: tender.cashUsd,
        amountLbp: tender.cashLbp,
        note: `Repair ${ticket.ticket_number}`,
        userId: req.user.id,
        // The counter drawer, not the shop's default account: a repair is paid
        // for at the same till the sales are rung up on.
        accountId: registerAccountId(ticket.branch_id),
      });

      return takePayment(
        ticket.id,
        { charged, paidUsd: tender.paidUsd, paidLbp: tender.paidLbp, note, outsideCost, lines: tender.lines },
        req.user.id,
      );
    })();

    res.status(201).json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Hand the phone back, and take whatever is left to pay.
 *
 * Cash goes into the drawer the same way a sale's does, so the close still
 * balances. A warranty job is collected at nothing to pay, which is the whole
 * point of having recorded the warranty.
 *
 * A job already paid for is collected at nothing to pay too, and that is the
 * change worth naming: this route used to be the only way money could be
 * recorded against a repair, which is why it was also the only way a ticket
 * could reach its last status. Now it is only the handing back.
 */
router.post('/:id/collect', requireAuth, (req, res) => {
  const { charged = null, payments = [], note, outsideCost, takeBalance = false, onAccount = false } =
    req.body || {};

  try {
    const detail = transaction(() => {
      const ticket = db.prepare('SELECT * FROM repair_tickets WHERE id = ?').get(req.params.id);
      if (!ticket) throw new Error('Ticket not found');
      if (ticket.status === 'collected') {
        throw new Error(`${ticket.ticket_number} has already been handed back`);
      }
      if (ticket.status === 'cancelled') {
        throw new Error(`${ticket.ticket_number} was cancelled — put it back on the bench first`);
      }

      const amount = charged === null ? Number(ticket.charged ?? 0) || 0 : Math.max(0, Number(charged) || 0);
      if (ticket.under_warranty && amount > 0 && !req.body.chargeAnyway) {
        throw new Error(
          'This phone is under warranty — collect at nothing to pay, or send chargeAnyway to override',
        );
      }

      /*
       * `takeBalance` takes whatever is still owing at the charge being handed
       * in now, worked out here rather than on the screen. The screen used to
       * send what it had been told was outstanding when it opened — a figure
       * built on the quote — so a job quoted at $100 and handed back at $80
       * took $100 out of the customer's hand.
       */
      const tender = takeBalance
        ? cashTender(outstandingOn({ ...ticket, charged: amount }, getSettings().exchange_rate))
        : readRepairTenders(payments);
      const { paidUsd, paidLbp } = tender;

      // What it cost the shop, written down in the same breath as what it was
      // charged: this is the moment the profit on the job becomes real.
      setOutsideCost(ticket.id, outsideCost, req.user.id);

      // The cash part goes into the drawer; a card or a Whish transfer is
      // written on the ticket and nowhere near it.
      if (tender.cashUsd > 0 || tender.cashLbp > 0) {
        if (requiresSession() && !registerSession(ticket.branch_id)) {
          throw new Error('The cashbox is closed — open it before taking cash');
        }
        recordMovement({
          kind: 'sale',
          amountUsd: tender.cashUsd,
          amountLbp: tender.cashLbp,
          note: `Repair ${ticket.ticket_number}`,
          userId: req.user.id,
          accountId: registerAccountId(ticket.branch_id),
        });
      }
      recordRepairPayments(ticket.id, tender.lines, req.user.id);

      db.prepare(
        `UPDATE repair_tickets
         SET status = 'collected', charged = ?,
             paid_usd = paid_usd + ?, paid_lbp = paid_lbp + ?,
             paid_at = CASE WHEN ? > 0 OR ? > 0 THEN COALESCE(paid_at, datetime('now')) ELSE paid_at END,
             collected_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ?`,
      ).run(amount, paidUsd, paidLbp, paidUsd, paidLbp, ticket.id);

      /*
       * Whatever is still owing at the charge handed in, onto the customer's
       * account — after the cash above, so a part paid now and the rest on
       * the slate is one hand-back, not two.
       */
      if (onAccount) {
        const after = db.prepare('SELECT * FROM repair_tickets WHERE id = ?').get(ticket.id);
        const owing = outstandingOn(after, getSettings().exchange_rate);
        if (owing > 0) putOnAccount(ticket.id, { amountUsd: owing }, req.user.id);
      }
      db.prepare(
        `INSERT INTO repair_events (ticket_id, status, note, user_id) VALUES (?, 'collected', ?, ?)`,
      ).run(ticket.id, note || (tender.lines.length ? describePayments(tender.lines) : null), req.user.id);

      return ticketWithDetail(ticket.id);
    })();

    res.json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* --------------------------------------------------------------- trade-ins */

router.post('/trade-ins', requireAuth, (req, res) => {
  try {
    const { exchange_rate: exchangeRate } = getSettings();

    const result = transaction(() => {
      const taken = takeTradeIn({ ...req.body, exchangeRate }, req.user.id, req.branchId);

      /*
       * Buying a phone is money out, recorded so the pile it came from agrees
       * with what is actually in it. Out of the drawer when the phone is
       * bought at the register with the till open; out of the shop's main
       * cash when it is bought from the trade-ins screen, or with the drawer
       * closed — see `tillFor`.
       */
      const paidUsd = Number(req.body.paidUsd) || 0;
      const paidLbp = Number(req.body.paidLbp) || 0;
      if (paidUsd > 0 || paidLbp > 0) {
        const movementId = recordMovement({
          kind: 'cash_out',
          amountUsd: -paidUsd,
          amountLbp: -paidLbp,
          reason: 'supplier',
          note: `Traded in ${taken.unit.imei}`,
          userId: req.user.id,
          accountId: tillFor({ atRegister: req.atRegister, branchId: req.branchId }),
        });
        // Remembered on the purchase, so undoing it knows which pile to refill.
        if (movementId) {
          db.prepare('UPDATE trade_ins SET cash_movement_id = ? WHERE id = ?').run(movementId, taken.tradeInId);
        }
      }

      return taken;
    })();

    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * A handset bought in by mistake.
 *
 * Only one still on the shelf: a sold one belongs to a sale now, and the way
 * back from that is a refund. The money goes back where it came from.
 */
/** Put a purchase right: who sold it, the IMEI, the model, what was paid. */
router.put('/trade-ins/:id', requireAuth, requirePermission('repairs'), (req, res) => {
  try {
    res.json({ tradeIn: editTradeIn(Number(req.params.id), req.body || {}, req.user.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/trade-ins/:id', requireAuth, requirePermission('repairs'), (req, res) => {
  try {
    const result = undoTradeIn(Number(req.params.id), req.user.id);
    res.json(result);
    notify(
      'delete',
      deletedText({
        what: 'trade-in',
        detail: `${result.imei} · ${result.returnedUsd.toFixed(2)} USD back`,
        user: req.user.name,
      }),
    );
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/trade-ins/list', requireAuth, requirePermission('repairs'), (req, res) => {
  const rows = db
    .prepare(
      /*
       * Whether an ID is on file, not the ID itself. A shop checking that its
       * purchases are documented is asking a yes/no question about two hundred
       * rows, and answering it should not mean sending two hundred photographs
       * to draw a table of names and prices.
       */
      `SELECT ti.*, u.imei, u.imei2, u.status AS unit_status, p.name AS product_name, us.name AS user_name,
              EXISTS (SELECT 1 FROM id_photos i
                        WHERE i.subject_type = 'trade_in' AND i.subject_id = ti.id) AS has_id_photo,
              EXISTS (SELECT 1 FROM product_units x
                        WHERE (x.imei = u.imei OR x.imei2 = u.imei) AND x.id < u.id) AS bought_back
       FROM trade_ins ti
       JOIN product_units u ON u.id = ti.unit_id
       JOIN products p ON p.id = u.product_id
       LEFT JOIN users us ON us.id = ti.user_id
       ORDER BY ti.created_at DESC LIMIT 200`,
    )
    .all();
  res.json({ tradeIns: rows });
});

/* ------------------------------------------------------- the seller's ID */

/**
 * Attach or replace the photographed ID after the fact.
 *
 * Because the queue does not wait. A phone gets bought while three people are
 * standing there and the ID gets photographed a minute later; without this the
 * only way to attach it would be to undo the purchase and start again, so it
 * would simply never get attached.
 */
router.post('/trade-ins/:id/id-photo', requireAuth, requirePermission('repairs'), (req, res) => {
  const tradeIn = db.prepare('SELECT id FROM trade_ins WHERE id = ?').get(req.params.id);
  if (!tradeIn) return res.status(404).json({ error: 'Trade-in not found' });

  try {
    const saved = setIdPhoto('trade_in', tradeIn.id, req.body?.idPhoto, req.user.id);
    res.status(201).json({ ...saved, tradeInId: tradeIn.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * The photograph itself — behind `secrets`, the same permission as revealing a
 * customer's saved password.
 *
 * Taking somebody's ID and being able to look at it later are different jobs. A
 * cashier has to be able to do the first, at the counter, with the seller
 * watching. Nobody needs to be able to sit and page through a year of other
 * people's identity documents, so that is a permission of its own rather than a
 * consequence of having had the till open once.
 */
router.get('/trade-ins/:id/id-photo', requireAuth, requirePermission('secrets'), (req, res) => {
  const photo = getIdPhoto('trade_in', req.params.id);
  if (!photo) return res.status(404).json({ error: 'No ID on file for that purchase' });

  res.setHeader('Content-Type', photo.mime);
  res.setHeader('Content-Length', photo.byteSize);
  // Somebody's identity document has no business in a shared cache, and a
  // browser holding it after the shop signs out is the same problem.
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(photo.bytes);
});

/**
 * Remove it. Behind `secrets` rather than `repairs`, because destroying the
 * evidence that a purchase was documented is not a counter task.
 */
router.delete('/trade-ins/:id/id-photo', requireAuth, requirePermission('secrets'), (req, res) => {
  if (!removeIdPhoto('trade_in', req.params.id)) {
    return res.status(404).json({ error: 'No ID on file for that purchase' });
  }
  res.json({ removed: true });
});

/* --------------------------------------------------------------- warranty */

/** What cover a handset has, by either of its IMEIs. */
router.get('/warranty/:imei', requireAuth, (req, res) => {
  const imei = normaliseImei(req.params.imei);
  const unit = db
    .prepare(
      `SELECT u.*, p.name AS product_name, o.order_number, o.buyer_name, o.buyer_phone
       FROM product_units u
       JOIN products p ON p.id = u.product_id
       LEFT JOIN orders o ON o.id = u.sold_order_id
       WHERE u.imei = ? OR u.imei2 = ?
       ORDER BY u.id DESC LIMIT 1`,
    )
    .get(imei, imei);

  if (!unit) return res.status(404).json({ error: `Nothing in the shop's records for ${imei}` });
  res.json({ unit, warranty: warrantyOf(unit) });
});

export default router;
