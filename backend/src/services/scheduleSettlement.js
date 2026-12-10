'use strict';

const pgDb = require('../pgDb');
const { logAudit, recalcScheduleStatuses } = require('../utils/helpersPg');

// Clearing a week that shows as overdue without recording a payment.
//
// For a rider whose arrears are not really arrears: a payment that was received
// and already counted in a hand-set balance, a week given free, a previous
// rider's debt on an agreement that changed hands, a few cents of fee shortfall.
//
// A settlement is not a payment. It writes nothing to the payments table and
// does not change the agreement's total, so the outstanding balance — the total
// less payments — is exactly what it was. What changes is the week: the amount
// settled counts as covered, so the overdue flag, the arrears figure and the
// reminders go with it. It is not money collected, and is kept apart from the
// weeks' `amount_paid` wherever collected money is added up (settled_amount).
//
// Each settlement is a row in schedule_settlements with who made it and why,
// and can be reversed. schedule rows are rebuilt from the payments table, and
// the rebuild starts every week from what has been settled against it
// (utils/helpersPg.js), so a settlement survives the next payment.
//
// The agreement's balance and its weekly rows will no longer agree by the
// amount settled: the balance still includes it and no week is left to collect
// it. That is the point of the feature as asked for, and it is shown on the
// agreement rather than hidden.

const SETTLEABLE_AGREEMENT_STATUSES = ['active', 'paused', 'defaulted'];
const MIN_REASON_LENGTH = 3;
const MAX_REASON_LENGTH = 500;
const MAX_WEEKS_PER_REQUEST = 200;

const cents = (value) => Math.round(Number(value) * 100) / 100;

class SettlementError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function cleanReason(reason) {
  const text = String(reason || '').trim();
  if (text.length < MIN_REASON_LENGTH) throw new SettlementError('A reason is required — say why these weeks are being cleared');
  if (text.length > MAX_REASON_LENGTH) throw new SettlementError(`The reason is too long (${MAX_REASON_LENGTH} characters at most)`);
  return text;
}

/**
 * Settle weeks of one agreement.
 *
 * @param items  [{ week_number, amount? }] — no amount means whatever is still
 *               outstanding on that week
 */
async function settleWeeks(agreementId, items, { reason, actorId, ip = null } = {}) {
  const why = cleanReason(reason);
  if (!Array.isArray(items) || !items.length) throw new SettlementError('Choose at least one week to settle');
  if (items.length > MAX_WEEKS_PER_REQUEST) throw new SettlementError(`Too many weeks in one request (${MAX_WEEKS_PER_REQUEST} at most)`);

  const weekNumbers = items.map((item) => Number(item?.week_number));
  if (weekNumbers.some((n) => !Number.isInteger(n) || n < 1)) throw new SettlementError('Every week needs a valid week number');
  if (new Set(weekNumbers).size !== weekNumbers.length) throw new SettlementError('The same week is listed twice');

  const today = new Date().toISOString().slice(0, 10);

  const settled = await pgDb.withTransaction(async (client) => {
    // One settlement at a time per agreement, so two people clearing the same
    // week cannot both be told it still has something outstanding.
    const { rows: agreementRows } = await client.query('SELECT id, status FROM agreements WHERE id = $1 FOR UPDATE', [agreementId]);
    const agreement = agreementRows[0];
    if (!agreement) throw new SettlementError('Agreement not found', 404);
    if (!SETTLEABLE_AGREEMENT_STATUSES.includes(agreement.status)) {
      throw new SettlementError(`An agreement that is ${agreement.status} cannot have weeks settled`);
    }

    const { rows: schedule } = await client.query(
      'SELECT * FROM payment_schedules WHERE agreement_id = $1 AND week_number = ANY($2) FOR UPDATE', [agreementId, weekNumbers]);
    const byWeek = new Map(schedule.map((row) => [Number(row.week_number), row]));

    const done = [];
    for (const item of items) {
      const weekNumber = Number(item.week_number);
      const row = byWeek.get(weekNumber);
      if (!row) throw new SettlementError(`Week ${weekNumber} is not on this agreement's schedule`);
      if (row.status === 'waived') throw new SettlementError(`Week ${weekNumber} has been waived and is not billed`);
      if (String(row.due_date).slice(0, 10) > today) {
        throw new SettlementError(`Week ${weekNumber} is not due until ${String(row.due_date).slice(0, 10)} — only weeks that have fallen due can be settled`);
      }

      const outstanding = cents(Number(row.amount_due) - Number(row.amount_paid || 0));
      if (outstanding <= 0) throw new SettlementError(`Week ${weekNumber} has nothing outstanding`);

      const asked = item.amount === undefined || item.amount === null || item.amount === '' ? outstanding : cents(item.amount);
      if (!Number.isFinite(asked) || asked <= 0) throw new SettlementError(`Week ${weekNumber}: the amount must be more than zero`);
      if (asked > outstanding + 0.001) {
        throw new SettlementError(`Week ${weekNumber} has R${outstanding.toFixed(2)} outstanding — R${asked.toFixed(2)} is more than can be settled`);
      }

      const { rows } = await client.query(
        `INSERT INTO schedule_settlements (agreement_id, week_number, amount, reason, created_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, week_number, amount`,
        [agreementId, weekNumber, asked, why, actorId || null]);
      // amount_paid and the status columns on the right of SET are the values
      // from before this statement, which is what the paid_at test wants.
      await client.query(
        `UPDATE payment_schedules
            SET amount_paid = amount_paid + $1,
                settled_amount = settled_amount + $1,
                paid_at = CASE WHEN amount_paid + $1 >= amount_due THEN COALESCE(paid_at, NOW()) ELSE paid_at END
          WHERE id = $2`, [asked, row.id]);
      done.push({ id: rows[0].id, week_number: weekNumber, amount: Number(rows[0].amount) });
    }
    await recalcScheduleStatuses(agreementId, client);
    return done;
  });

  const total = cents(settled.reduce((sum, s) => sum + s.amount, 0));
  await logAudit(actorId || null, 'agreement.schedule_settle', 'agreements', agreementId,
    { weeks: settled.map((s) => ({ week_number: s.week_number, amount: s.amount })), total, reason: why }, ip);
  return { settlements: settled, total };
}

/** Undo one settlement. The row is kept, marked with who reversed it and why. */
async function reverseSettlement(agreementId, settlementId, { reason, actorId, ip = null } = {}) {
  const why = cleanReason(reason);

  const reversed = await pgDb.withTransaction(async (client) => {
    await client.query('SELECT id FROM agreements WHERE id = $1 FOR UPDATE', [agreementId]);
    const { rows } = await client.query(
      `UPDATE schedule_settlements
          SET reversed_at = NOW(), reversed_by = $3, reversal_reason = $4
        WHERE id = $2 AND agreement_id = $1 AND reversed_at IS NULL
        RETURNING id, week_number, amount`, [agreementId, settlementId, actorId || null, why]);
    const settlement = rows[0];
    if (!settlement) throw new SettlementError('That settlement was not found, or has already been reversed', 404);

    await client.query(
      `UPDATE payment_schedules
          SET amount_paid = GREATEST(amount_paid - $3, 0),
              settled_amount = GREATEST(settled_amount - $3, 0),
              paid_at = CASE WHEN GREATEST(amount_paid - $3, 0) >= amount_due THEN paid_at ELSE NULL END
        WHERE agreement_id = $1 AND week_number = $2 AND status <> 'waived'`,
      [agreementId, settlement.week_number, Number(settlement.amount)]);
    await recalcScheduleStatuses(agreementId, client);
    return { id: settlement.id, week_number: settlement.week_number, amount: Number(settlement.amount) };
  });

  await logAudit(actorId || null, 'agreement.schedule_settle_reverse', 'agreements', agreementId,
    { settlement_id: reversed.id, week_number: reversed.week_number, amount: reversed.amount, reason: why }, ip);
  return reversed;
}

/** Every settlement on an agreement, newest first, with who made and who undid it. */
async function listSettlements(agreementId, db = pgDb) {
  const { rows } = await db.query(
    `SELECT s.id, s.week_number, s.amount, s.reason, s.created_at, s.reversed_at, s.reversal_reason,
            cu.full_name AS created_by_name, ru.full_name AS reversed_by_name
       FROM schedule_settlements s
       LEFT JOIN users cu ON cu.id = s.created_by
       LEFT JOIN users ru ON ru.id = s.reversed_by
      WHERE s.agreement_id = $1
      ORDER BY s.created_at DESC, s.id DESC`, [agreementId]);
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}

module.exports = { settleWeeks, reverseSettlement, listSettlements, SettlementError, SETTLEABLE_AGREEMENT_STATUSES };
