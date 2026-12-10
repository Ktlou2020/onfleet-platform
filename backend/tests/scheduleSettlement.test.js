import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
import buildApp from '../src/app.js';
import {
  pgDb, resetAllPgTables, createPgOrg, createPgUser, createPgBike, createPgAgreement, createPgPaymentSchedule, authHeader,
} from './helpers/testPgDb.js';

const load = createRequire(import.meta.url);
const { rebuildScheduleAllocations, recalcScheduleStatuses } = load('../src/utils/helpersPg.js');
const poolFinance = load('../src/services/poolFinance.js');
const { collectDailyReport } = load('../src/services/dailyAdminReport.js');
const app = buildApp();

const DAY = 86_400_000;
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

// Clearing a week that shows as overdue without recording a payment. The rider
// is not paying anything: the week stops counting against them, the balance
// does not move, and it survives the next payment being recorded.
describe.skipIf(!process.env.DATABASE_URL)('settling overdue weeks', () => {
  let superadmin, admin, rider, bike, agreement;
  const WEEKLY = 850;

  // Ten weeks: 1-8 are overdue, 9 falls due today (not overdue yet), 10 is still to come.
  async function setUp({ weeks = 10, status = 'active', organizationId = null } = {}) {
    rider = (await createPgUser({ role: 'rider', full_name: 'Test Rider', phone: '0820000000', organization_id: organizationId })).user;
    bike = await createPgBike({ organization_id: organizationId });
    agreement = await createPgAgreement({
      user_id: rider.id, bike_id: bike.id, weekly_amount: WEEKLY, total_weeks: weeks, total_amount: WEEKLY * weeks, status,
    });
    for (let w = 1; w <= weeks; w += 1) {
      await createPgPaymentSchedule({ agreement_id: agreement.id, week_number: w, due_date: isoDay((w - 9) * 7), amount_due: WEEKLY });
    }
    await recalcScheduleStatuses(agreement.id);
    return agreement;
  }

  const pay = (amount, { paidAt = new Date().toISOString() } = {}) => pgDb.query(
    `INSERT INTO payments (agreement_id, user_id, amount, net_amount, method, reference, status, paid_at)
     VALUES ($1,$2,$3,$3,'eft',$4,'success',$5)`,
    [agreement.id, rider.id, amount, `ref-${Math.random().toString(36).slice(2)}`, paidAt]);

  const week = async (n) => (await pgDb.query('SELECT * FROM payment_schedules WHERE agreement_id=$1 AND week_number=$2', [agreement.id, n])).rows[0];
  const settle = (weeks, reason = 'Paid in cash, already counted in the balance', who = superadmin) =>
    request(app).post(`/api/agreements/${agreement.id}/settlements`).set(authHeader(who.user || who)).send({ weeks, reason });
  const detail = (who = superadmin) => request(app).get(`/api/agreements/${agreement.id}`).set(authHeader(who.user || who));
  const arrears = async () => Number((await pgDb.query(
    `SELECT COALESCE(SUM(amount_due - amount_paid),0) AS s FROM payment_schedules WHERE agreement_id=$1 AND status='overdue'`, [agreement.id])).rows[0].s);

  beforeEach(async () => {
    await resetAllPgTables();
    superadmin = await createPgUser({ role: 'superadmin' });
    admin = await createPgUser({ role: 'admin' });
  });

  describe('clearing a week', () => {
    it('takes it out of arrears and leaves the balance and the payments alone', async () => {
      await setUp();
      await pay(850);
      await rebuildScheduleAllocations(agreement.id);
      const before = (await detail()).body;
      const arrearsBefore = await arrears();
      expect(arrearsBefore).toBe(850 * 7);

      const res = await settle([{ week_number: 2 }, { week_number: 3 }]);
      expect(res.status).toBe(201);
      expect(res.body.total).toBe(1700);

      expect(await arrears()).toBe(850 * 5);
      const after = (await detail()).body;
      expect(after.summary.remaining).toBe(before.summary.remaining);
      expect(after.summary.total_paid).toBe(before.summary.total_paid);
      expect(Number(after.agreement.total_amount)).toBe(Number(before.agreement.total_amount));
      expect(after.payments).toHaveLength(1);
      expect(after.summary.settled_total).toBe(1700);
      expect(after.summary.overdue).toBe(before.summary.overdue - 1700);
    });

    it('shows the week as paid by settlement, dated, and not as money received', async () => {
      await setUp();
      await settle([{ week_number: 1 }]);
      const w = await week(1);
      expect(w.status).toBe('paid');
      expect(Number(w.amount_paid)).toBe(850);
      expect(Number(w.settled_amount)).toBe(850);
      expect(w.paid_at).not.toBeNull();
      expect((await pgDb.query('SELECT COUNT(*)::int AS n FROM payments WHERE agreement_id=$1', [agreement.id])).rows[0].n).toBe(0);
    });

    it('can clear part of a week, leaving the rest overdue', async () => {
      await setUp();
      // 847.86 of 850 received: R2.14 short, as when a fee is taken out of a payment.
      await pgDb.query('UPDATE payment_schedules SET amount_paid = 847.86 WHERE agreement_id=$1 AND week_number=1', [agreement.id]);
      await recalcScheduleStatuses(agreement.id);
      const res = await settle([{ week_number: 1, amount: 2.13 }]);
      expect(res.status).toBe(201);
      const w = await week(1);
      expect(Number(w.settled_amount)).toBe(2.13);
      expect(w.status).toBe('overdue');
      expect(+(Number(w.amount_due) - Number(w.amount_paid)).toFixed(2)).toBe(0.01);
    });

    it('records who, when and why, and logs it', async () => {
      await setUp();
      await settle([{ week_number: 4 }], 'First week free for Uber riders');
      const detailBody = (await detail()).body;
      expect(detailBody.settlements).toHaveLength(1);
      expect(detailBody.settlements[0]).toMatchObject({ week_number: 4, amount: 850, reason: 'First week free for Uber riders', created_by_name: superadmin.user.full_name });
      const { rows } = await pgDb.query(`SELECT metadata FROM audit_logs WHERE action = 'agreement.schedule_settle'`);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].metadata)).toMatchObject({ total: 850, reason: 'First week free for Uber riders' });
    });

    it('moves the next due week past the ones that were settled', async () => {
      await setUp();
      const weeks = Array.from({ length: 9 }, (_, i) => ({ week_number: i + 1 }));
      await settle(weeks);
      const body = (await detail()).body;
      expect(body.summary.next_due.week_number).toBe(10);
      expect(body.summary.overdue).toBe(0);
    });
  });

  describe('a re-priced schedule', () => {
    // The weeks bill R806.41 while the agreement's headline weekly amount is R850:
    // what a hand-set balance leaves behind. Weeks times R850 would still show a
    // remainder after every overdue week had been cleared.
    it('shows nothing overdue once every overdue week is settled', async () => {
      await setUp();
      await pgDb.query('UPDATE payment_schedules SET amount_due = 806.41 WHERE agreement_id = $1', [agreement.id]);
      await recalcScheduleStatuses(agreement.id);
      // Weeks 1-8 are overdue and week 9 falls due today, which the tile counts as due.
      const weeks = Array.from({ length: 9 }, (_, i) => ({ week_number: i + 1 }));
      expect((await detail()).body.summary.overdue).toBeGreaterThan(0);

      await settle(weeks);
      expect(await arrears()).toBe(0);
      expect((await detail()).body.summary.overdue).toBe(0);
      const report = (await collectDailyReport(new Date())).agreements.inArrears.find((a) => a.id === agreement.id);
      expect(report).toBeUndefined();
    });
  });

  describe('what it will not do', () => {
    beforeEach(async () => { await setUp(); });

    it('without a reason', async () => {
      const res = await settle([{ week_number: 1 }], '  ');
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/reason/i);
      expect(await arrears()).toBe(850 * 8);
    });

    it('for more than the week has outstanding', async () => {
      const res = await settle([{ week_number: 1, amount: 900 }]);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/more than can be settled/);
    });

    it('for a week that has not fallen due', async () => {
      const res = await settle([{ week_number: 10 }]);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not due until/);
    });

    it('for a week that is already covered', async () => {
      await settle([{ week_number: 1 }]);
      const again = await settle([{ week_number: 1 }]);
      expect(again.status).toBe(400);
      expect(again.body.error).toMatch(/nothing outstanding/);
    });

    it('for a waived week, or one that is not on the schedule', async () => {
      await pgDb.query(`UPDATE payment_schedules SET status='waived' WHERE agreement_id=$1 AND week_number=2`, [agreement.id]);
      expect((await settle([{ week_number: 2 }])).status).toBe(400);
      expect((await settle([{ week_number: 99 }])).status).toBe(400);
    });

    it('for nothing, for the same week twice, or with a bad amount', async () => {
      expect((await settle([])).status).toBe(400);
      expect((await settle([{ week_number: 1 }, { week_number: 1 }])).status).toBe(400);
      expect((await settle([{ week_number: 1, amount: -5 }])).status).toBe(400);
    });

    it('all or nothing: one bad week stops the rest', async () => {
      const res = await settle([{ week_number: 1 }, { week_number: 10 }]);
      expect(res.status).toBe(400);
      expect(Number((await week(1)).settled_amount)).toBe(0);
      expect((await pgDb.query('SELECT COUNT(*)::int AS n FROM schedule_settlements')).rows[0].n).toBe(0);
    });

    it('on an agreement that has been discontinued', async () => {
      await pgDb.query(`UPDATE agreements SET status='discontinued' WHERE id=$1`, [agreement.id]);
      const res = await settle([{ week_number: 1 }]);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/discontinued/);
    });
  });

  describe('who may', () => {
    beforeEach(async () => { await setUp(); });

    it('an admin may not, and neither may the rider', async () => {
      expect((await settle([{ week_number: 1 }], 'x reason', admin)).status).toBe(403);
      expect((await settle([{ week_number: 1 }], 'x reason', { user: rider })).status).toBe(403);
      expect(await arrears()).toBe(850 * 8);
    });

    it('nobody can without signing in', async () => {
      const res = await request(app).post(`/api/agreements/${agreement.id}/settlements`).send({ weeks: [{ week_number: 1 }], reason: 'x reason' });
      expect(res.status).toBe(401);
    });

    it('an agreement that belongs to a fleet owner is not reachable here', async () => {
      await resetAllPgTables();
      superadmin = await createPgUser({ role: 'superadmin' });
      const org = await createPgOrg();
      await setUp({ organizationId: org.id });
      const res = await settle([{ week_number: 1 }]);
      expect(res.status).toBe(404);
    });

    it('the rider is not shown the settlements, only the week as paid', async () => {
      await settle([{ week_number: 1 }], 'Previous rider\'s arrears');
      const asRider = (await detail({ user: rider })).body;
      expect(asRider.settlements).toBeUndefined();
      expect(JSON.stringify(asRider)).not.toContain('Previous rider');
      expect(asRider.schedule.find((w) => w.week_number === 1).status).toBe('paid');
    });
  });

  describe('it lasts', () => {
    beforeEach(async () => { await setUp(); });

    it('through a rebuild of the schedule from the payments', async () => {
      await settle([{ week_number: 1 }, { week_number: 2 }]);
      await rebuildScheduleAllocations(agreement.id);
      expect((await week(1)).status).toBe('paid');
      expect(Number((await week(2)).settled_amount)).toBe(850);
      expect(await arrears()).toBe(850 * 6);
    });

    it('and a payment made afterwards goes to the next unpaid week, not to a settled one', async () => {
      await settle([{ week_number: 1 }, { week_number: 2 }]);
      await pay(850);
      await rebuildScheduleAllocations(agreement.id);
      expect(Number((await week(1)).amount_paid)).toBe(850);
      expect(Number((await week(1)).settled_amount)).toBe(850);
      const w3 = await week(3);
      expect(w3.status).toBe('paid');
      expect(Number(w3.settled_amount)).toBe(0);
      expect(Number((await week(4)).amount_paid)).toBe(0);
    });

    it('through a change of the balance, which re-spreads only the weeks still open', async () => {
      await settle([{ week_number: 1 }]);
      const { updateAgreementBalance } = load('../src/utils/helpersPg.js');
      await updateAgreementBalance(agreement.id, 4000);
      const w1 = await week(1);
      expect(Number(w1.settled_amount)).toBe(850);
      expect(Number(w1.amount_due)).toBe(850);
      expect(w1.status).toBe('paid');
    });
  });

  describe('undoing it', () => {
    beforeEach(async () => { await setUp(); });

    const undo = (settlementId, reason = 'Entered against the wrong week', who = superadmin) =>
      request(app).delete(`/api/agreements/${agreement.id}/settlements/${settlementId}`).set(authHeader(who.user || who)).send({ reason });

    it('puts the week back to overdue, keeps the record, and logs it', async () => {
      const made = await settle([{ week_number: 1 }]);
      const id = made.body.settlements[0].id;
      const res = await undo(id);
      expect(res.status).toBe(200);

      const w = await week(1);
      expect(w.status).toBe('overdue');
      expect(Number(w.settled_amount)).toBe(0);
      expect(Number(w.amount_paid)).toBe(0);
      expect(w.paid_at).toBeNull();
      expect(await arrears()).toBe(850 * 8);

      const list = (await detail()).body.settlements;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ reversal_reason: 'Entered against the wrong week', reversed_by_name: superadmin.user.full_name });
      expect((await pgDb.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE action='agreement.schedule_settle_reverse'`)).rows[0].n).toBe(1);
    });

    it('only once, and only with a reason', async () => {
      const id = (await settle([{ week_number: 1 }])).body.settlements[0].id;
      expect((await undo(id, '')).status).toBe(400);
      expect((await undo(id)).status).toBe(200);
      expect((await undo(id)).status).toBe(404);
    });

    it('and a rebuild afterwards does not bring it back', async () => {
      const id = (await settle([{ week_number: 1 }])).body.settlements[0].id;
      await undo(id);
      await rebuildScheduleAllocations(agreement.id);
      expect((await week(1)).status).toBe('overdue');
    });

    it('not by an admin, and not another agreement\'s settlement', async () => {
      const id = (await settle([{ week_number: 1 }])).body.settlements[0].id;
      expect((await undo(id, 'x reason', admin)).status).toBe(403);

      const other = await createPgAgreement({ user_id: rider.id, bike_id: (await createPgBike()).id, status: 'active' });
      const res = await request(app).delete(`/api/agreements/${other.id}/settlements/${id}`).set(authHeader(superadmin.user)).send({ reason: 'wrong agreement' });
      expect(res.status).toBe(404);
      expect((await week(1)).status).toBe('paid');
    });
  });

  describe('in the reports', () => {
    it('is not counted as money collected, and the pool figures still add up', async () => {
      await setUp();
      await pay(850);
      await rebuildScheduleAllocations(agreement.id);
      await settle([{ week_number: 2 }, { week_number: 3 }]);

      const { rows: pools } = await pgDb.query(
        `INSERT INTO bike_pools (name, funder, created_by) VALUES ('Tranche 1','SV Capital',$1) RETURNING id`, [superadmin.user.id]);
      await pgDb.query('UPDATE bikes SET pool_id = $1 WHERE id = $2', [pools[0].id, bike.id]);

      const rows = await poolFinance.bikePositions(pools[0].id);
      const summary = poolFinance.summarise(rows, { capital_advanced: null });
      // Weeks 1-9 have fallen due. One was paid, two settled, six are arrears.
      expect(summary.billed_to_date).toBe(850 * 9);
      expect(summary.collected_against_billed).toBe(850);
      expect(summary.settled_against_billed).toBe(1700);
      expect(summary.arrears_total).toBe(850 * 6);
      expect(summary.billed_to_date).toBe(summary.collected_against_billed + summary.settled_against_billed + summary.arrears_total);
      // The age buckets leave the settled weeks out too. They only hold weeks past
      // their due date, so the week due today (billed, not yet late) is not in them.
      const aged = summary.arrears_by_age.days_1_30 + summary.arrears_by_age.days_31_60 + summary.arrears_by_age.days_61_90 + summary.arrears_by_age.days_90_plus;
      expect(aged).toBe(850 * 5);
      expect(summary.collected_allocated).toBe(850);
      expect(summary.unallocated_cash).toBe(0);
    });

    it('comes off the arrears in the morning report', async () => {
      await setUp();
      const now = new Date();
      const before = (await collectDailyReport(now)).agreements.inArrears.find((a) => a.id === agreement.id);
      expect(before.arrears).toBe(850 * 8);
      await settle([{ week_number: 1 }, { week_number: 2 }, { week_number: 3 }]);
      const after = (await collectDailyReport(now)).agreements.inArrears.find((a) => a.id === agreement.id);
      expect(after.arrears).toBe(850 * 5);
    });
  });
});
