'use strict';

// Clearing a week that is flagged overdue without recording a payment.
//
// A schedule week's `amount_paid` is rebuilt from the payments table every time
// one is recorded or corrected, so a week marked paid by hand would be undone
// by the next payment. A settlement is kept as its own record instead, and the
// rebuild starts each week from what has been settled against it.
//
// This is not a payment and never touches the payments table or the agreement's
// total, so the outstanding balance (total less payments) does not move. It is
// not money collected either, and the reports that add up collected money take
// it out. Each settlement says who made it and why, and can be reversed; a
// reversal keeps the original row and records who undid it.
//
// Keyed on (agreement_id, week_number) rather than on the schedule row's id, so
// that a schedule which is rebuilt row by row — as an import or a change of term
// does — does not lose the settlements made against it.

exports.up = (pgm) => {
  pgm.createTable('schedule_settlements', {
    id: 'id',
    agreement_id: { type: 'integer', notNull: true, references: 'agreements', onDelete: 'CASCADE' },
    week_number: { type: 'integer', notNull: true },
    amount: { type: 'numeric(12,2)', notNull: true, check: 'amount > 0' },
    reason: { type: 'text', notNull: true },
    created_by: { type: 'integer', references: 'users', onDelete: 'SET NULL' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
    reversed_at: { type: 'timestamptz' },
    reversed_by: { type: 'integer', references: 'users', onDelete: 'SET NULL' },
    reversal_reason: { type: 'text' },
  });
  pgm.createIndex('schedule_settlements', ['agreement_id', 'week_number'], {
    name: 'idx_schedule_settlements_live',
    where: 'reversed_at IS NULL',
  });

  pgm.addColumns('payment_schedules', {
    settled_amount: {
      type: 'numeric(12,2)', notNull: true, default: 0,
      comment: 'Part of amount_paid that was settled by an administrator, not received. A cache of the live rows in schedule_settlements.',
    },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('payment_schedules', ['settled_amount']);
  pgm.dropTable('schedule_settlements');
};
