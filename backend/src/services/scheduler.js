const cron = require('node-cron');
const pgDb = require('../pgDb');
// Postgres versions — see each *Pg module's header comment for why it's a
// separate file from the SQLite original (other, not-yet-migrated routes
// still depend on those).
const { sendNotification } = require('./notifierPg');
const { recalcScheduleStatuses } = require('../utils/helpersPg');
const { brand } = require('../brand');
const nightLock = require('./nightLock');
const applicationDocumentChaser = require('./applicationDocumentChaser');
const momo = require('./momo/payments');

function creditedAmount(payment) {
  return Number(payment?.amount ?? payment?.net_amount ?? 0);
}

function startOfUtcDay(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`);
}

function monthRange(monthKey) {
  const start = new Date(`${monthKey}-01T00:00:00Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  end.setUTCDate(0);
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
}

function previousMonthKey() {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function notificationExistsForPeriod(userId, type, periodLabel) {
  const { rows } = await pgDb.query(`SELECT id FROM notifications
    WHERE user_id = $1 AND type = $2 AND title = $3
    LIMIT 1`, [userId, type, periodLabel]);
  return rows[0];
}

// This notice used to go out every single day for as long as an agreement was
// behind, with no ceiling. Riders were receiving "URGENT: pay immediately to
// avoid agreement default" daily for 118 consecutive days. Someone who cannot
// pay this week does not need telling again tomorrow, and a message that
// arrives every day for four months stops being read at all — which costs the
// business the one channel it has when the rider CAN pay. It matters more than
// it looks: WhatsApp and SMS have no provider wired up yet, so this currently
// lands in-app, but the day one is connected this becomes a daily message to
// every rider in arrears, at cost, on their phone.
//
// Back off as the debt ages. collectionsActions escalates separately at 7, 14
// and 21 days (services/dunningService.js), so nothing is lost by easing off
// here — the serious contact still happens, through the path built for it.
function shouldSendOverdueToday(daysOverdue) {
  if (daysOverdue <= 7) return true;                 // first week: daily, they may have simply missed one
  if (daysOverdue <= 30) return daysOverdue % 3 === 0; // then every third day
  return daysOverdue % 7 === 0;                      // beyond a month: weekly
}

// Was this exact reminder already sent in the last N days? Service reminders
// repeat weekly at most, so a rider who can't book today isn't told daily.
async function notificationExistsWithin(userId, type, title, days) {
  const { rows } = await pgDb.query(`SELECT id FROM notifications
    WHERE user_id = $1 AND type = $2 AND title = $3 AND created_at >= NOW() - ($4 || ' days')::interval
    LIMIT 1`, [userId, type, title, String(days)]);
  return !!rows[0];
}

async function notificationExistsToday(userId, type, title) {
  const { rows } = await pgDb.query(`SELECT id FROM notifications
    WHERE user_id = $1 AND type = $2 AND title = $3
      AND (COALESCE(sent_at, created_at))::date = CURRENT_DATE
    LIMIT 1`, [userId, type, title]);
  return rows[0];
}

async function buildAgreementStatementSnapshot(agreementId, monthKey) {
  const { rows: agreementRows } = await pgDb.query(`SELECT a.*, u.full_name, u.email,
      b.make, b.model, b.registration, b.vin, b.license_disc_expiry
    FROM agreements a
    JOIN users u ON u.id = a.user_id
    JOIN bikes b ON b.id = a.bike_id
    WHERE a.id = $1`, [agreementId]);
  const agreement = agreementRows[0];
  if (!agreement) return null;

  const { end } = monthRange(monthKey);
  const { rows: payments } = await pgDb.query(`SELECT * FROM payments WHERE agreement_id = $1 AND status = 'success'
    ORDER BY COALESCE(paid_at, created_at) ASC`, [agreementId]);
  const monthPayments = payments.filter((payment) => String(payment.paid_at || payment.created_at || '').slice(0, 7) === monthKey);
  const totalPaid = payments
    .filter((payment) => new Date(payment.paid_at || payment.created_at) <= end)
    .reduce((sum, payment) => sum + creditedAmount(payment), 0);
  const paidThisMonth = monthPayments.reduce((sum, payment) => sum + creditedAmount(payment), 0);
  const remaining = Math.max(0, Number(agreement.total_amount || 0) - totalPaid);
  const { rows: nextDueRows } = await pgDb.query(`SELECT due_date, amount_due, amount_paid, status
    FROM payment_schedules
    WHERE agreement_id = $1 AND status NOT IN ('paid','waived')
    ORDER BY due_date ASC
    LIMIT 1`, [agreementId]);

  return {
    agreement,
    totalPaid: +totalPaid.toFixed(2),
    paidThisMonth: +paidThisMonth.toFixed(2),
    remaining: +remaining.toFixed(2),
    nextDue: nextDueRows[0],
    paymentCount: monthPayments.length,
    monthKey
  };
}

async function runMonthlyStatements(statementMonth = previousMonthKey()) {
  const { rows: agreements } = await pgDb.query(`SELECT id, user_id FROM agreements WHERE status = 'active'`);
  for (const agreementRow of agreements) {
    const snapshot = await buildAgreementStatementSnapshot(agreementRow.id, statementMonth);
    if (!snapshot) continue;
    const title = `Monthly statement · ${statementMonth}`;
    if (await notificationExistsForPeriod(snapshot.agreement.user_id, 'monthly_statement', title)) continue;

    const firstName = String(snapshot.agreement.full_name || 'Rider').split(' ')[0];
    const bikeName = [snapshot.agreement.make, snapshot.agreement.model].filter(Boolean).join(' ') || 'Bike';
    const bikeRef = snapshot.agreement.registration || snapshot.agreement.vin;
    const nextDueLine = snapshot.nextDue
      ? `Next instalment: R${Number(snapshot.nextDue.amount_due - snapshot.nextDue.amount_paid).toFixed(2)} due on ${snapshot.nextDue.due_date}.`
      : 'There is no upcoming instalment currently due.';
    const message = [
      `Hi ${firstName},`,
      '',
      `Your ${brand.name} monthly statement for ${statementMonth} is ready.`,
      `Bike: ${bikeName} (${bikeRef})`,
      `Agreement: ${snapshot.agreement.agreement_no}`,
      `Paid this month: R${snapshot.paidThisMonth.toFixed(2)} (${snapshot.paymentCount} payment${snapshot.paymentCount === 1 ? '' : 's'})`,
      `Total paid to date: R${snapshot.totalPaid.toFixed(2)}`,
      `Outstanding balance: R${snapshot.remaining.toFixed(2)}`,
      `Weekly rental: R${Number(snapshot.agreement.weekly_amount || 0).toFixed(2)}`,
      nextDueLine,
      '',
      'You can also open the app to view or download the full rider statement.'
    ].join('\n');

    try {
      await sendNotification({ userId: snapshot.agreement.user_id, channel: 'in_app', type: 'monthly_statement', title, message });
      await sendNotification({ userId: snapshot.agreement.user_id, channel: 'email', type: 'monthly_statement', title, message });
    } catch (err) {
      console.error(`[monthly-statement] notify failed for agreement ${agreementRow.id}:`, err.message);
    }
  }
}

async function runLicenseDiscAlerts() {
  const { rows: platformAdmins } = await pgDb.query(`SELECT id FROM users
    WHERE role IN ('admin','superadmin') AND status = 'active' AND deleted_at IS NULL`);

  const { rows: bikes } = await pgDb.query(`SELECT id, make, model, registration, vin, license_disc_no, license_disc_expiry, organization_id
    FROM bikes
    WHERE license_disc_expiry IS NOT NULL AND license_disc_expiry <= CURRENT_DATE + 30
    ORDER BY license_disc_expiry ASC`);

  const today = startOfUtcDay(new Date().toISOString().slice(0, 10));
  for (const bike of bikes) {
    const expiry = startOfUtcDay(bike.license_disc_expiry);
    const daysRemaining = Math.round((expiry - today) / 86400000);
    if (daysRemaining > 30) continue;
    const title = daysRemaining < 0 ? 'License disc expired' : 'License disc expiring';
    const ref = bike.registration || bike.vin;
    const ageText = daysRemaining < 0
      ? `expired ${Math.abs(daysRemaining)} day${Math.abs(daysRemaining) === 1 ? '' : 's'} ago`
      : daysRemaining === 0
        ? 'expires today'
        : `expires in ${daysRemaining} day${daysRemaining === 1 ? '' : 's'}`;
    const message = `Bike ${bike.make} ${bike.model} (${ref}) has a license disc that ${ageText}. Expiry date: ${bike.license_disc_expiry}.${bike.license_disc_no ? ` Disc no: ${bike.license_disc_no}.` : ''} Update the fleet record once renewed.`;

    // Notify platform admins (in-app)
    for (const admin of platformAdmins) {
      if (await notificationExistsToday(admin.id, 'license_disc_expiry', `${title} · ${ref}`)) continue;
      try {
        await sendNotification({ userId: admin.id, channel: 'in_app', type: 'license_disc_expiry', title: `${title} · ${ref}`, message });
      } catch (err) {
        console.error(`[license-disc] platform notify failed for bike ${ref}:`, err.message);
      }
    }

    // Notify fleet owner admins/ops for their org's bike (email)
    if (bike.organization_id) {
      const { rows: fleetAdmins } = await pgDb.query(
        `SELECT id, full_name FROM users WHERE organization_id = $1 AND role IN ('fleet_owner_admin','fleet_owner_ops') AND status = 'active' AND deleted_at IS NULL`,
        [bike.organization_id]
      );
      for (const admin of fleetAdmins) {
        if (await notificationExistsToday(admin.id, 'license_disc_expiry', `${title} · ${ref}`)) continue;
        try {
          await sendNotification({
            userId: admin.id,
            channel: 'email',
            type: 'license_disc_expiry',
            title: `${title} · ${ref}`,
            message: `Hi ${admin.full_name.split(' ')[0]}, ${message}`
          });
        } catch (err) {
          console.error(`[license-disc] fleet notify failed for bike ${ref}:`, err.message);
        }
      }
    }
  }
}

async function runDailyReminders() {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { rows: due } = await pgDb.query(`
    SELECT s.*, a.user_id, a.agreement_no, u.full_name FROM payment_schedules s
    JOIN agreements a ON a.id = s.agreement_id AND a.status = 'active'
    JOIN users u ON u.id = a.user_id AND u.status = 'active'
    WHERE s.due_date = $1 AND s.status IN ('pending','partial')`, [tomorrow]);

  for (const d of due) {
    if (!d.amount_due || !Number.isFinite(Number(d.amount_due))) continue;
    const title = `Payment due tomorrow · ${d.agreement_no}`;
    if (await notificationExistsToday(d.user_id, 'payment_reminder', title)) continue;
    const msg = `Hi ${d.full_name.split(' ')[0]}, your weekly ${brand.name} payment of R${Number(d.amount_due).toFixed(2)} for agreement ${d.agreement_no} is due tomorrow (${d.due_date}). Pay via the app to keep your rent-to-own on track.`;
    try {
      await sendNotification({
        userId: d.user_id, channel: 'whatsapp', type: 'payment_reminder', title, message: msg,
        templateValues: {
          first_name: d.full_name.split(' ')[0],
          amount: Number(d.amount_due).toFixed(2),
          agreement_no: d.agreement_no,
          due_date: d.due_date,
        },
      });
      await sendNotification({ userId: d.user_id, channel: 'sms', type: 'payment_reminder', message: msg });
      await sendNotification({ userId: d.user_id, channel: 'email', type: 'payment_reminder', title: `${brand.name} payment due tomorrow`, message: msg });
    } catch (err) {
      console.error(`[daily-reminder] due-tomorrow failed for ${d.agreement_no}:`, err.message);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const { rows: overdueRows } = await pgDb.query(`
    SELECT s.id, s.agreement_id, s.due_date, s.amount_due, s.amount_paid,
           a.user_id, a.agreement_no, u.full_name FROM payment_schedules s
    JOIN agreements a ON a.id = s.agreement_id AND a.status = 'active'
    JOIN users u ON u.id = a.user_id AND u.status = 'active'
    WHERE s.due_date < $1 AND s.status = 'overdue'`, [today]);

  // Group by agreement — send at most one WhatsApp per agreement per day
  const byAgreement = {};
  for (const row of overdueRows) {
    if (!byAgreement[row.agreement_id]) {
      byAgreement[row.agreement_id] = { ...row, overdueWeeks: 0, totalOwed: 0, oldestDue: row.due_date };
    }
    const entry = byAgreement[row.agreement_id];
    entry.overdueWeeks++;
    entry.totalOwed += (Number(row.amount_due) - Number(row.amount_paid));
    if (row.due_date < entry.oldestDue) entry.oldestDue = row.due_date;
  }

  for (const entry of Object.values(byAgreement)) {
    const daysOverdue = Math.floor((Date.now() - new Date(`${entry.oldestDue}T00:00:00Z`).getTime()) / 86400000);
    if (!shouldSendOverdueToday(daysOverdue)) continue;

    const title = `Overdue payment · ${entry.agreement_no}`;
    if (await notificationExistsToday(entry.user_id, 'payment_overdue', title)) continue;
    const owed = Number(entry.totalOwed).toFixed(2);
    const weeksText = entry.overdueWeeks > 1 ? ` (${entry.overdueWeeks} weeks overdue)` : '';
    const msg = `URGENT: ${brand.name} payment of R${owed}${weeksText} for ${entry.agreement_no} is overdue. Please pay immediately to avoid agreement default.`;
    try {
      await sendNotification({
        userId: entry.user_id, channel: 'whatsapp', type: 'payment_overdue', title, message: msg,
        templateValues: {
          first_name: entry.full_name.split(' ')[0],
          amount: owed,
          agreement_no: entry.agreement_no,
          weeks_note: entry.overdueWeeks > 1 ? ` (${entry.overdueWeeks} weeks)` : '',
        },
      });
    } catch (err) {
      console.error(`[daily-reminder] overdue notify failed for ${entry.agreement_no}:`, err.message);
    }
  }

  // A bike is due when its distance says so as well as when its date does: the
  // trackers credit every trip to the odometer, and a rider doing 90 km a day
  // reaches the next service interval weeks before the date on the card.
  // This used to fire every day for the whole week before the date, with no
  // guard at all — one message is a reminder, seven is noise.
  const { bikesDueForService, describe } = require('./serviceDue');
  const dueBikes = (await bikesDueForService()).filter((b) => b.rider_id);
  for (const bike of dueBikes) {
    const title = `service_due_${bike.id}_${bike.state}`;
    try {
      if (await notificationExistsToday(bike.rider_id, 'service_reminder', title)) continue;
      if (await notificationExistsWithin(bike.rider_id, 'service_reminder', title, 7)) continue;
      const lead = bike.state === 'overdue'
        ? `Your ${bike.make} ${bike.model} is overdue for its service`
        : `Your ${bike.make} ${bike.model} is due for its free service soon`;
      await sendNotification({
        userId: bike.rider_id,
        channel: 'sms',
        type: 'service_reminder',
        title,
        message: `${lead} (${describe(bike)}). Open Book service in the app to pick a slot.`
      });
    } catch (err) {
      console.error(`[daily-reminder] service reminder failed for bike ${bike.registration || bike.id}:`, err.message);
    }
  }

  runLicenseDiscAlerts().catch((error) => console.error('license disc alerts failed', error));
  runFleetServiceReminders().catch((error) => console.error('fleet service reminders failed', error));
}

async function runFleetServiceReminders() {
  // Due by distance or by date — see services/serviceDue.js. Date alone missed
  // every hard-working bike that reaches its service interval early.
  const { bikesDueForService, describe } = require('./serviceDue');
  const bikes = (await bikesDueForService()).filter((b) => b.organization_id);
  if (!bikes.length) return;

  // Group by organisation
  const byOrg = {};
  for (const bike of bikes) {
    if (!byOrg[bike.organization_id]) byOrg[bike.organization_id] = [];
    byOrg[bike.organization_id].push(bike);
  }

  for (const [orgId, orgBikes] of Object.entries(byOrg)) {
    const orgName = orgBikes[0].organization_name;
    const { rows: admins } = await pgDb.query(`
      SELECT id, full_name, email FROM users
      WHERE organization_id = $1 AND role IN ('fleet_owner_admin','fleet_owner_ops')
        AND status = 'active' AND deleted_at IS NULL
    `, [Number(orgId)]);

    if (!admins.length) continue;

    const overdue = orgBikes.filter((b) => b.state === 'overdue');
    const title = `Service due — ${orgBikes.length} bike${orgBikes.length !== 1 ? 's' : ''} (${orgName})`;

    const bikeLines = orgBikes.map((b) => {
      const label = b.registration || `Bike #${b.id}`;
      const flag = b.state === 'overdue' ? ' ⚠ OVERDUE' : '';
      return `  • ${label} (${b.make} ${b.model}) — ${describe(b)}${flag}`;
    }).join('\n');

    const body = `Hi [name],\n\n${orgName} has ${orgBikes.length} bike${orgBikes.length !== 1 ? 's' : ''} due for service${overdue.length ? ` (${overdue.length} overdue)` : ''}:\n\n${bikeLines}\n\nBasic service is R275 per bike. Please contact us to book your service appointments.\n\n${brand.fullName} Workshop`;

    for (const admin of admins) {
      if (await notificationExistsToday(admin.id, 'fleet_service_reminder', title)) continue;
      const personalised = body.replace('[name]', admin.full_name.split(' ')[0]);
      try {
        await sendNotification({
          userId: admin.id,
          channel: 'email',
          type: 'fleet_service_reminder',
          title,
          message: personalised
        });
        await sendNotification({
          userId: admin.id,
          channel: 'in_app',
          type: 'fleet_service_reminder',
          title,
          message: `${orgBikes.length} bike${orgBikes.length !== 1 ? 's' : ''} due for service${overdue.length ? ` (${overdue.length} overdue)` : ''}. Basic service R275.`
        });
      } catch (err) {
        console.error(`[fleet-service-reminder] failed for ${orgName}:`, err.message);
      }
    }
  }
}

async function runScheduleRecalc() {
  const { rows: ags } = await pgDb.query(`SELECT id FROM agreements WHERE status = 'active'`);
  for (const a of ags) await recalcScheduleStatuses(a.id);
}

function start() {
  cron.schedule('0 6 * * *', () => runDailyReminders().catch((error) => console.error('daily reminders failed', error)));

  // Bringing our view of MoMo into line with MTN's.
  //
  // The backstop to the callbacks, not a replacement for them. MTN's
  // callbacks are unsigned and best-effort, and the failure they leave behind
  // is the worst one this integration has: a rider's money taken and their
  // bike still immobilised. Five minutes is the longest anybody should stand
  // next to a bike that will not start after they have paid for it.
  cron.schedule('*/5 * * * *', () => {
    momo.reconcile().catch((error) => console.error('momo reconcile failed', error));
  });

  // Asking applicants for the documents they still owe us.
  //
  // Quarter-hourly rather than daily, because the point is to reach somebody
  // while they still remember applying. The sweep itself is one indexed query
  // over the open queue and sends nothing until an application has been quiet
  // for an hour, so running it often costs nothing and waiting until tomorrow
  // morning would cost the day.
  cron.schedule('*/15 * * * *', () => {
    applicationDocumentChaser.run().catch((error) =>
      console.error('application document chaser failed', error));
  });
  cron.schedule('5 0 * * *', () => runScheduleRecalc().catch((error) => console.error('schedule recalc failed', error)));

  // The overnight fleet lock, in Johannesburg time rather than the
  // container's. Every other job here runs on the container clock, which is
  // fine for a daily report an hour either way. It is not fine for this: a
  // UTC container would lock the fleet at 02:00 SAST and wake it at 06:00,
  // which is two hours of bikes that should have been working.
  const SAST = { timezone: 'Africa/Johannesburg' };
  cron.schedule('0 0 * * *', () => {
    nightLock.lockAll().catch((error) => console.error('night lock failed', error));
  }, SAST);
  // Twice, ten minutes apart. The sweep that wakes the fleet is the one
  // failure that keeps riders off the road in the morning, so it gets a
  // second go before anybody notices — and the bikes themselves release on
  // their first daylight report if both somehow miss.
  cron.schedule('0 4 * * *', () => {
    nightLock.unlockAll().catch((error) => console.error('night unlock failed', error));
  }, SAST);
  cron.schedule('10 4 * * *', () => {
    nightLock.unlockAll().catch((error) => console.error('night unlock retry failed', error));
  }, SAST);
  cron.schedule('30 6 1 * *', () => runMonthlyStatements().catch((error) => console.error('monthly statements failed', error)));

  // Pool finance pushed to the funders who paid for the bikes.
  //
  // The payment sweep is deliberately repetitive rather than hooked into each
  // of the five places a payment can become successful: re-queueing an
  // already-delivered payment is a no-op on the dedup index, and a path added
  // later is covered without anybody remembering to wire it.
  //
  // The daily summary is on Johannesburg time for the same reason the night
  // lock is — "the position on the 5th" must mean the same thing to us and to
  // the funder reading it, and a UTC container would send it at 08:00 SAST
  // one half of the year and 09:00 the other.
  const poolWebhooks = require('./poolWebhooks');
  setInterval(() => {
    poolWebhooks.sweepPayments().catch((e) => console.error('[pool-webhooks] payment sweep failed:', e.message));
  }, 60_000).unref();
  cron.schedule('0 6 * * *', () => {
    poolWebhooks.sendDailySummaries().catch((e) => console.error('[pool-webhooks] daily summary failed:', e.message));
  }, SAST);

  // Device offline detection — runs every 5 minutes
  const { checkOfflineDevices, closeStaleTrips } = require('./tripService');
  const runOfflineCheck = () => checkOfflineDevices().catch(e => console.error('[offline-check]', e.message));
  setInterval(runOfflineCheck, 5 * 60_000);
  setTimeout(runOfflineCheck, 15_000); // initial check shortly after boot

  // Close trips whose tracker went silent mid-ride, so a bike doesn't read as
  // "driving" indefinitely. Runs on a slower cadence than the offline check —
  // nothing here is urgent, and the timeout it enforces is measured in hours.
  const runStaleTripSweep = () => closeStaleTrips().catch(e => console.error('[stale-trips]', e.message));
  setInterval(runStaleTripSweep, 15 * 60_000);
  // Runs after hydrateOpenTrips() has restored in-memory state, so a trip
  // closed here is also evicted from that map rather than lingering in it.
  setTimeout(runStaleTripSweep, 30_000);

  // Critical-alert escalation — chases panic/tamper/theft-risk/etc. alerts
  // nobody has acknowledged, in rounds at 5, 15, 30 and 60 minutes. Runs every
  // two minutes so the first round is close to its five-minute mark.
  const { checkUnacknowledgedCriticalAlerts } = require('./alertEscalationService');
  const runEscalationCheck = () => checkUnacknowledgedCriticalAlerts().catch(e => console.error('[alert-escalation]', e.message));
  setInterval(runEscalationCheck, 2 * 60_000);
  setTimeout(runEscalationCheck, 20_000); // initial check shortly after boot

  // AI risk-profile baseline rebuild — nightly at 02:30, plus a warmup shortly after boot
  const { rebuildAllBaselines } = require('./riskService');
  const runBaselineRebuild = () => rebuildAllBaselines().catch(e => console.error('[risk-baseline]', e.message));
  cron.schedule('30 2 * * *', runBaselineRebuild);
  setTimeout(runBaselineRebuild, 30_000);

  // Dormant-bike check — daily at 06:10, alongside the other daily fleet checks
  const { checkDormantBikes } = require('./tripService');
  cron.schedule('10 6 * * *', () => checkDormantBikes().catch(e => console.error('[dormancy-check]', e.message)));

  // Address verification — daily at 06:20 (after dormancy check, so it doesn't
  // compete with it for the same overnight gps_pings window)
  const { runAddressVerification } = require('./addressVerification');
  cron.schedule('20 6 * * *', () => runAddressVerification().catch(e => console.error('[address-verification]', e.message)));

  // Battery-decline check — daily at 06:30, after the other overnight fleet checks
  const { runBatteryHealthCheck } = require('./batteryHealthService');
  cron.schedule('30 6 * * *', () => runBatteryHealthCheck().catch(e => console.error('[battery-health]', e.message)));

  // Postgres backup — daily at 03:00 (quiet hours, before the 06:00 daily-reminders wave)
  const { runScheduledBackup } = require('./backupService');
  cron.schedule('0 3 * * *', () => runScheduledBackup().catch(e => console.error('[backup]', e.message)));

  // Position history older than the retention period — nightly at 23:30 UTC
  // (01:30 in Johannesburg), when the fleet is parked and inserts are at their
  // lowest, and clear of the 02:30 baseline rebuild and the 03:00 backup that
  // read the same table. Not run at boot: the first run has months to clear
  // and a deploy in the middle of the day is no time to start it.
  const { prunePings } = require('./pingRetention');
  cron.schedule('30 23 * * *', () => prunePings()
    .then((r) => console.log(r.skipped
      ? `[ping-retention] ${r.skipped}`
      : `[ping-retention] deleted ${r.deleted} positions older than ${r.cutoff} from ${r.bikesPruned} of ${r.bikesChecked} bikes`
        + `${r.finished ? '' : ' — out of time, continues tomorrow night'}`))
    .catch((e) => console.error('[ping-retention]', e.message)));

  // Automated collections escalation — daily at 07:00, after the daily reminders
  // wave so today's fresh reminders aren't double-counted as "still overdue"
  const { runAutomatedDunning } = require('./dunningService');
  cron.schedule('0 7 * * *', () => runAutomatedDunning().catch(e => console.error('[dunning]', e.message)));

  // Morning report to every admin — 08:00 in Johannesburg. The server clock is
  // UTC, so the timezone is explicit rather than writing '0 6' and having it
  // drift if the host's zone ever changes.
  const { sendDailyAdminReport } = require('./dailyAdminReport');
  cron.schedule('0 8 * * *', () => sendDailyAdminReport()
    .then((r) => console.log('[daily-report]', r.skipped || `sent to ${r.sent.length}, failed ${r.failed.length}`))
    .catch(e => console.error('[daily-report]', e.message)), { timezone: 'Africa/Johannesburg' });

  // Subscription billing — 06:00 every morning, Johannesburg time. Per-bike
  // pricing means the amount is worked out at charge time rather than being a
  // fixed Paystack plan, so this is the thing that actually takes the money.
  //
  // Daily rather than monthly, because a card declined on the 1st used to wait
  // until the 1st of the following month for its next attempt — a whole month
  // of unpaid service, and the fleet was never told. The run itself decides
  // who is actually due: a fleet is charged on its billing date, a fleet being
  // chased only on the retry days its schedule sets, and nobody twice for one
  // period — that is claimed in the database before any card is touched.
  const { runBillingRun } = require('./subscriptionBilling');
  cron.schedule('0 6 * * *', () => runBillingRun()
    .then(({ charges, suspended, chasedEft = [] }) => {
      const paid = charges.filter((x) => x.charged).length;
      const awaitingEft = charges.filter((x) => x.awaiting_eft).length;
      const failed = charges.filter((x) => x.charged === false && !x.awaiting_eft).length;
      console.log(`[billing] ${paid} charged, ${failed} failed, ${charges.length - paid - failed - awaitingEft} skipped`
        + `${awaitingEft ? `, ${awaitingEft} invoiced for EFT` : ''}`
        + `${chasedEft.length ? `, ${chasedEft.length} EFT overdue` : ''}`
        + `${suspended.length ? `, ${suspended.length} suspended` : ''}`);
    })
    .catch(e => console.error('[billing]', e.message)), { timezone: 'Africa/Johannesburg' });

  console.log('🕒 Scheduler started');
}

module.exports = {
  start,
  shouldSendOverdueToday,
  runDailyReminders,
  runScheduleRecalc,
  runMonthlyStatements,
  runLicenseDiscAlerts,
  runFleetServiceReminders,
  buildAgreementStatementSnapshot
};
