import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import api from '../../api';
import toast from 'react-hot-toast';
import { Loading, Badge, Stat, Modal, fmt, fmtDate, fmtDateTime } from '../../components/ui';
import { useAuth } from '../../auth';

const creditedAmount = (payment) => Number(payment?.net_amount) || Number(payment?.amount) || 0;
const feeAmount = (payment) => Number(payment?.fee_amount || 0);
const grossAmount = (payment) => Number(payment?.amount || 0);

// What a week still owes, and what an administrator has cleared on it without
// a payment. amount_paid counts both, so the money received is the difference.
const outstandingOn = (row) => Math.max(+(Number(row.amount_due) - Number(row.amount_paid || 0)).toFixed(2), 0);
const settledOn = (row) => Number(row.settled_amount || 0);
const SETTLEABLE_STATUSES = ['active', 'paused', 'defaulted'];

// A schedule can be re-priced mid-term: an admin sets a remaining balance and it
// re-spreads across the open weeks, which leaves the agreement's headline weekly
// amount describing the debit order rather than the instalment now being billed.
// Without this, a rider paying R850 every week against re-priced R809.52 weeks
// reads as "regular payments, yet OVERDUE" with nothing on screen to explain it.
function ScheduleSummary({ schedule, agreement }) {
  const open = schedule.filter((r) => r.status !== 'waived' && Number(r.amount_due) > Number(r.amount_paid));
  if (!open.length) return null;

  const instalment = Number(open[0].amount_due);
  const headline = Number(agreement.weekly_amount || 0);
  // 'overdue' is the backend's own past-due flag, so this total always agrees
  // with the badges in the rows below rather than re-deriving the cutoff date.
  const arrears = schedule
    .filter((r) => r.status === 'overdue')
    .reduce((sum, r) => sum + Math.max(Number(r.amount_due) - Number(r.amount_paid), 0), 0);
  const repriced = Math.abs(instalment - headline) > 0.01;

  return (
    <div className="mb-3" style={{ fontSize: 13 }}>
      <div className="flex-between">
        <span className="muted">Current instalment</span><strong>{fmt(instalment)}</strong>
      </div>
      <div className="flex-between">
        <span className="muted">Arrears to date</span>
        <strong style={{ color: arrears > 0.01 ? 'var(--danger)' : 'var(--success)' }}>{fmt(arrears)}</strong>
      </div>
      {repriced && (
        <div className="muted" style={{ marginTop: 8, lineHeight: 1.45 }}>
          This schedule was re-priced after a balance adjustment, so each week bills {fmt(instalment)}
          {' '}while the agreement&rsquo;s weekly amount &mdash; what the debit order collects &mdash; is still {fmt(headline)}.
        </div>
      )}
    </div>
  );
}

export default function AdminAgreementDetail() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [showPay, setShowPay] = useState(false);
  const [pay, setPay] = useState({ amount: '', method: 'eft', reference: '', notes: '' });
  const [busyAction, setBusyAction] = useState('');
  const [subAmount, setSubAmount] = useState('');
  const [subLink, setSubLink] = useState(null);
  const [showBalanceEdit, setShowBalanceEdit] = useState(false);
  const [newBalance, setNewBalance] = useState('');
  const [showScheduleEdit, setShowScheduleEdit] = useState(false);
  const [newTotalWeeks, setNewTotalWeeks] = useState('');
  const [showCancel, setShowCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const { user } = useAuth();
  const isSuperadmin = user?.role === 'superadmin';
  const [selectedWeeks, setSelectedWeeks] = useState([]);
  const [showSettle, setShowSettle] = useState(false);
  const [settleReason, setSettleReason] = useState('');
  const [settleAmount, setSettleAmount] = useState('');
  const [undoTarget, setUndoTarget] = useState(null);
  const [undoReason, setUndoReason] = useState('');

  const load = () => api.get(`/agreements/${id}`).then((response) => {
    setData(response.data);
    setPay((current) => ({ ...current, amount: response.data.agreement.weekly_amount }));
  });

  useEffect(() => { load(); }, [id]);
  if (!data) return <Loading />;

  const { agreement, schedule, payments, summary, settlements = [], application_documents: applicationDocuments = [] } = data;
  const isDiscontinued = agreement.status === 'discontinued';
  const totalReceived = payments.filter(p => p.status === 'success').reduce((sum, p) => sum + creditedAmount(p), 0);
  const remaining = Math.max(0, +(agreement.total_amount - totalReceived).toFixed(2));
  const canReinstate = isDiscontinued && agreement.discontinued_reason === 'bike_stolen';
  const bikeStillStolen = agreement.bike_status === 'stolen';

  const recordPayment = async () => {
    try {
      await api.post('/payments/manual', { agreement_id: Number(id), ...pay, amount: Number(pay.amount) });
      toast.success('Payment recorded');
      setShowPay(false);
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed');
    }
  };

  const cancelAgreement = async () => {
    try {
      setBusyAction('cancel');
      const { data: result } = await api.post(`/agreements/${id}/cancel`, { reason: cancelReason.trim() });
      toast.success(`Agreement cancelled${result.waived_rows ? `, ${result.waived_rows} unpaid weeks waived` : ''}`);
      setShowCancel(false);
      setCancelReason('');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not cancel the agreement');
    } finally {
      setBusyAction('');
    }
  };

  // Weeks that can be settled: already due, something still owing, not waived.
  const today = new Date().toISOString().slice(0, 10);
  const canSettle = isSuperadmin && SETTLEABLE_STATUSES.includes(agreement.status);
  const settleable = (row) => canSettle && row.status !== 'waived' && String(row.due_date).slice(0, 10) <= today && outstandingOn(row) > 0;
  const settleableWeeks = schedule.filter(settleable);
  const chosenRows = schedule.filter((row) => selectedWeeks.includes(row.week_number) && settleable(row));
  const singleChosen = chosenRows.length === 1 ? chosenRows[0] : null;
  const amountFor = (row) => (singleChosen && settleAmount !== '' ? Number(settleAmount) : outstandingOn(row));
  const settleTotal = +chosenRows.reduce((sum, row) => sum + amountFor(row), 0).toFixed(2);
  const toggleWeek = (week) => setSelectedWeeks((current) => (current.includes(week) ? current.filter((w) => w !== week) : [...current, week]));
  const closeSettle = () => { setShowSettle(false); setSettleReason(''); setSettleAmount(''); };

  const settleChosen = async () => {
    if (settleReason.trim().length < 3) return toast.error('Say why these weeks are being cleared');
    if (singleChosen && settleAmount !== '' && !(Number(settleAmount) > 0)) return toast.error('Enter an amount above zero');
    try {
      setBusyAction('settle');
      const weeks = chosenRows.map((row) => ({ week_number: row.week_number, ...(singleChosen && settleAmount !== '' ? { amount: Number(settleAmount) } : {}) }));
      const { data: result } = await api.post(`/agreements/${id}/settlements`, { weeks, reason: settleReason.trim() });
      toast.success(`${result.settlements.length} week${result.settlements.length === 1 ? '' : 's'} settled · ${fmt(result.total)}`);
      closeSettle();
      setSelectedWeeks([]);
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not settle these weeks');
    } finally {
      setBusyAction('');
    }
  };

  const undoSettlement = async () => {
    if (undoReason.trim().length < 3) return toast.error('Say why this is being undone');
    try {
      setBusyAction('undo');
      await api.delete(`/agreements/${id}/settlements/${undoTarget.id}`, { data: { reason: undoReason.trim() } });
      toast.success('Settlement undone');
      setUndoTarget(null);
      setUndoReason('');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not undo the settlement');
    } finally {
      setBusyAction('');
    }
  };

  const updateStatus = async (status) => {
    if (!window.confirm(`Change status to ${status}?`)) return;
    try {
      setBusyAction(status);
      await api.post(`/agreements/${id}/status`, { status });
      toast.success('Status updated');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not update agreement status');
    } finally {
      setBusyAction('');
    }
  };

  const generateSubLink = async () => {
    try {
      setBusyAction('sub_link');
      const body = subAmount ? { plan_amount: Number(subAmount) } : {};
      const response = await api.post(`/agreements/${id}/subscription/init`, body);
      setSubLink(response.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not generate payment link');
    } finally {
      setBusyAction('');
    }
  };

  const reinstate = async () => {
    if (!window.confirm('Reinstate this discontinued contract and resume future payments from today onward?')) return;
    try {
      setBusyAction('reinstate');
      await api.post(`/agreements/${id}/reinstate`);
      toast.success('Agreement reinstated');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not reinstate this agreement');
    } finally {
      setBusyAction('');
    }
  };

  const rebuildSchedule = async () => {
    if (!window.confirm('Rebuild the payment schedule from the recorded payments? This resets all week statuses and replays every payment in order.')) return;
    try {
      setBusyAction('rebuild');
      await api.post(`/agreements/${id}/rebuild-schedule`);
      toast.success('Schedule rebuilt from payment records');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not rebuild schedule');
    } finally {
      setBusyAction('');
    }
  };

  const editSchedule = async () => {
    const weeks = parseInt(newTotalWeeks, 10);
    if (!Number.isInteger(weeks) || weeks < 1) return toast.error('Enter a valid number of payments (whole number, 1 or more)');
    try {
      setBusyAction('schedule');
      await api.put(`/agreements/${id}/schedule`, { total_weeks: weeks });
      toast.success('Payment schedule updated');
      setShowScheduleEdit(false);
      setNewTotalWeeks('');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not update schedule');
    } finally {
      setBusyAction('');
    }
  };

  const editBalance = async () => {
    const val = parseFloat(String(newBalance).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(val) || val < 0) return toast.error('Enter a valid balance amount (0 or greater)');
    try {
      setBusyAction('balance');
      await api.put(`/agreements/${id}/balance`, { remaining_balance: val });
      toast.success('Balance updated');
      setShowBalanceEdit(false);
      setNewBalance('');
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not update balance');
    } finally {
      setBusyAction('');
    }
  };

  return (
    <>
      <Link to="/admin/agreements" className="muted text-sm">← Back</Link>
      <div className="flex-between mt-2 mb-4">
        <div>
          <h1 className="page-title">{agreement.agreement_no}</h1>
          <div className="muted">{agreement.full_name} · {agreement.make} {agreement.model}</div>
        </div>
        <Badge status={agreement.status} />
      </div>

      {isDiscontinued && (
        <div className="card mb-4" style={{ border: '1px solid var(--danger)', background: 'rgba(239,68,68,0.08)' }}>
          <div style={{ fontWeight: 700, marginBottom: 6, color: 'var(--danger)' }}>Agreement discontinued</div>
          <div className="muted text-sm" style={{ marginBottom: 12 }}>
            This contract was discontinued because the bike was marked stolen. No further payment is required while the agreement stays discontinued.
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <div className="badge badge-muted">Bike status: {agreement.bike_status || '—'}</div>
            {agreement.discontinued_at && <div className="badge badge-muted">Stopped {fmtDateTime(agreement.discontinued_at)}</div>}
            {agreement.reinstated_at && <div className="badge badge-muted">Previously reinstated {fmtDateTime(agreement.reinstated_at)}</div>}
          </div>
          {canReinstate && (
            <div className="row mt-3" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button className="btn" onClick={reinstate} disabled={busyAction === 'reinstate' || bikeStillStolen}>
                {busyAction === 'reinstate' ? 'Reinstating…' : 'Reinstate contract'}
              </button>
              {bikeStillStolen && <div className="muted text-sm">Recover the bike from stolen status first, then reinstate the contract.</div>}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-4 mb-4">
        <Stat label="Total contract" value={fmt(agreement.total_amount)} />
        <Stat label="Received" value={fmt(totalReceived)} accent="var(--success)" />
        <div style={{ position: 'relative' }}>
          <Stat label="Remaining" value={fmt(remaining)} accent="var(--accent)" />
          {!isDiscontinued && (
            <button
              className="btn btn-sm btn-secondary"
              style={{ position: 'absolute', top: 8, right: 8, fontSize: 11, padding: '2px 8px' }}
              onClick={() => { setNewBalance(remaining ?? ''); setShowBalanceEdit(true); }}
            >Edit</button>
          )}
        </div>
        <Stat label="Overdue" value={fmt(summary.overdue)} accent="var(--danger)" />
      </div>

      <div className="card mb-4">
        <div className="flex-between mb-3" style={{ gap: 16, flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: 12, alignItems: 'center' }}>
            <h3 style={{ margin: 0 }}>Progress to ownership · {summary.progress_pct}%</h3>
            {!isDiscontinued && (
              <button
                className="btn btn-sm btn-secondary"
                style={{ fontSize: 11, padding: '2px 8px' }}
                onClick={() => { setNewTotalWeeks(agreement.total_weeks); setShowScheduleEdit(true); }}
              >Edit payments</button>
            )}
            <button
              className="btn btn-sm btn-secondary"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={rebuildSchedule}
              disabled={busyAction === 'rebuild'}
              title="Sync week statuses to match actual payment records"
            >{busyAction === 'rebuild' ? 'Rebuilding…' : 'Rebuild'}</button>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {!isDiscontinued && <button className="btn btn-sm" onClick={() => setShowPay(true)}>+ Record manual payment</button>}
            {agreement.contract_file_path && <a className="btn btn-sm btn-secondary" href={agreement.contract_file_path} target="_blank" rel="noreferrer">Contract</a>}
            {agreement.signed_contract_path && <a className="btn btn-sm btn-secondary" href={agreement.signed_contract_path} target="_blank" rel="noreferrer">Signed copy</a>}
            {agreement.status === 'active' && <button className="btn btn-sm btn-secondary" onClick={() => updateStatus('paused')} disabled={busyAction === 'paused'}>Pause</button>}
            {agreement.status === 'paused' && <button className="btn btn-sm btn-secondary" onClick={() => updateStatus('active')} disabled={busyAction === 'active'}>Resume</button>}
            {!['completed', 'discontinued', 'cancelled'].includes(agreement.status) && <button className="btn btn-sm btn-success" onClick={() => updateStatus('completed')} disabled={busyAction === 'completed'}>Mark completed</button>}
            {agreement.status === 'active' && <button className="btn btn-sm btn-danger" onClick={() => updateStatus('defaulted')} disabled={busyAction === 'defaulted'}>Default</button>}
            {['active', 'paused', 'defaulted'].includes(agreement.status) && <button className="btn btn-sm btn-secondary" onClick={() => setShowCancel(true)}>Cancel agreement</button>}
          </div>
        </div>

        <div className="progress-bar"><div className="progress-fill" style={{ width: `${summary.progress_pct}%` }} /></div>
        <div className="flex-between mt-3 text-sm muted">
          <div>Start {fmtDate(agreement.start_date)}</div>
          <div>{summary.weeks_paid} / {summary.weeks_total} weeks</div>
          <div>End {fmtDate(agreement.end_date)}</div>
        </div>
      </div>

      <div className="card mb-4">
        <h3 className="mb-3">Recurring payment link</h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="label">Weekly amount (ZAR)</label>
            <select value={subAmount} onChange={(e) => { setSubAmount(e.target.value); setSubLink(null); }}>
              <option value="">Use agreement default (R{agreement.weekly_amount})</option>
              <option value="500">R500</option>
              <option value="650">R650</option>
              <option value="700">R700</option>
              <option value="750">R750</option>
              <option value="800">R800</option>
              <option value="850">R850</option>
              <option value="1000">R1000</option>
              <option value="1200">R1200</option>
            </select>
          </div>
          <button className="btn btn-sm" onClick={generateSubLink} disabled={busyAction === 'sub_link'}>
            {busyAction === 'sub_link' ? 'Generating…' : 'Generate payment link'}
          </button>
        </div>
        {subLink && (
          <div className="mt-3">
            <div className="muted text-sm mb-1">Send this link to {subLink.rider_name} ({subLink.rider_email}) · R{subLink.weekly_amount}/week</div>
            <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input readOnly value={subLink.authorization_url} style={{ flex: 1, minWidth: 200 }} onClick={(e) => e.target.select()} />
              <button className="btn btn-sm btn-secondary" onClick={() => { navigator.clipboard.writeText(subLink.authorization_url); toast.success('Copied!'); }}>Copy</button>
              <a className="btn btn-sm btn-secondary" href={subLink.authorization_url} target="_blank" rel="noreferrer">Open</a>
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-2 mb-4">
        <div className="card">
          <h3 className="mb-3">Payment schedule</h3>
          <ScheduleSummary schedule={schedule} agreement={agreement} />
          {Number(summary.settled_total) > 0 && (
            <div className="muted text-sm mb-3" style={{ lineHeight: 1.45 }}>
              {fmt(summary.settled_total)} of this schedule has been settled by an administrator rather than paid. The outstanding balance
              still includes it, and no week is left to collect it.
            </div>
          )}
          {canSettle && settleableWeeks.length > 0 && (
            <div className="row mb-3" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-sm btn-secondary" onClick={() => setSelectedWeeks(settleableWeeks.map((row) => row.week_number))}>
                Select all {settleableWeeks.length} overdue
              </button>
              {selectedWeeks.length > 0 && <button className="btn btn-sm btn-secondary" onClick={() => setSelectedWeeks([])}>Clear</button>}
              <button className="btn btn-sm" disabled={!chosenRows.length} onClick={() => { setSettleAmount(''); setShowSettle(true); }}>
                Settle selected{chosenRows.length ? ` (${chosenRows.length})` : ''}
              </button>
            </div>
          )}
          <div style={{ maxHeight: 420, overflowY: 'auto' }}>
            <table className="table">
              <thead><tr>{canSettle && <th></th>}<th>#</th><th>Due</th><th>Paid</th><th>Status</th></tr></thead>
              <tbody>
                {schedule.map((row) => (
                  <tr key={row.id}>
                    {canSettle && (
                      <td>{settleable(row) && <input type="checkbox" checked={selectedWeeks.includes(row.week_number)} onChange={() => toggleWeek(row.week_number)} aria-label={`Select week ${row.week_number}`} />}</td>
                    )}
                    <td>{row.week_number}</td>
                    <td>{fmtDate(row.due_date)}</td>
                    <td>
                      {fmt(Number(row.amount_paid) - settledOn(row))} / {fmt(row.amount_due)}
                      {settledOn(row) > 0 && <div className="text-xs muted">+ {fmt(settledOn(row))} settled</div>}
                    </td>
                    <td>{row.status === 'paid' && settledOn(row) > 0 ? <Badge status="paid">settled</Badge> : <Badge status={row.status} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {settlements.length > 0 && (
            <div className="mt-3">
              <h4 className="mb-2" style={{ fontSize: 14 }}>Settlements</h4>
              <table className="table">
                <thead><tr><th>When</th><th>Week</th><th>Amount</th><th>Reason</th><th></th></tr></thead>
                <tbody>
                  {settlements.map((s) => (
                    <tr key={s.id} style={s.reversed_at ? { opacity: 0.55 } : undefined}>
                      <td className="text-xs">{fmtDateTime(s.created_at)}<div className="muted">{s.created_by_name || '—'}</div></td>
                      <td>{s.week_number}</td>
                      <td>{fmt(s.amount)}</td>
                      <td className="text-xs">
                        {s.reason}
                        {s.reversed_at && <div className="muted">Undone {fmtDateTime(s.reversed_at)} by {s.reversed_by_name || '—'}{s.reversal_reason ? `: ${s.reversal_reason}` : ''}</div>}
                      </td>
                      <td>{isSuperadmin && !s.reversed_at && <button className="btn btn-sm btn-secondary" onClick={() => { setUndoTarget(s); setUndoReason(''); }}>Undo</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="card">
          <h3 className="mb-3">Payment history</h3>
          <table className="table">
            <thead><tr><th>Date</th><th>Method</th><th>Ref</th><th>Status</th><th>Rental</th><th>Fee</th><th>Gross</th></tr></thead>
            <tbody>
              {payments.map((payment) => (
                <tr key={payment.id}>
                  <td>{fmtDateTime(payment.paid_at || payment.created_at)}</td>
                  <td>{payment.method}</td>
                  <td className="text-xs muted">{payment.reference}</td>
                  <td><Badge status={payment.status} /></td>
                  <td><strong>{fmt(creditedAmount(payment))}</strong></td>
                  <td>{feeAmount(payment) > 0 ? fmt(feeAmount(payment)) : '—'}</td>
                  <td>{fmt(grossAmount(payment))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h3 className="mb-3">Application documents linked to this agreement</h3>
        <table className="table">
          <thead><tr><th>Type</th><th>File</th><th>Uploaded</th><th></th></tr></thead>
          <tbody>
            {applicationDocuments.map((doc) => (
              <tr key={doc.id}>
                <td>{doc.doc_type.replace(/_/g, ' ')}</td>
                <td>{doc.original_name}</td>
                <td>{fmtDate(doc.uploaded_at)}</td>
                <td><a className="btn btn-sm btn-secondary" href={doc.file_path} target="_blank" rel="noreferrer">Open</a></td>
              </tr>
            ))}
          </tbody>
        </table>
        {!applicationDocuments.length && <div className="muted text-sm">No linked application documents.</div>}
      </div>

      {showPay && (
        <Modal title="Record manual payment" onClose={() => setShowPay(false)}>
          <div className="grid grid-2">
            <div className="field"><label className="label">Amount</label><input type="number" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></div>
            <div className="field"><label className="label">Method</label>
              <select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
                <option value="eft">EFT</option><option value="cash">Cash</option><option value="card">Card</option><option value="other">Other</option>
              </select></div>
          </div>
          <div className="field"><label className="label">Reference</label><input value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></div>
          <div className="field"><label className="label">Notes</label><textarea rows={3} value={pay.notes} onChange={(e) => setPay({ ...pay, notes: e.target.value })} /></div>
          <div className="row"><button className="btn" onClick={recordPayment}>Record</button><button className="btn btn-secondary" onClick={() => setShowPay(false)}>Cancel</button></div>
        </Modal>
      )}

      {showScheduleEdit && (
        <Modal title="Edit number of payments" onClose={() => { setShowScheduleEdit(false); setNewTotalWeeks(''); }}>
          <p className="muted text-sm mb-3">
            Changes how many weekly payments make up this contract. Unpaid rows beyond the new total are removed; new rows are added if you increase the count. Already-paid weeks cannot be removed.
          </p>
          <div className="grid grid-2">
            <div className="field">
              <label className="label">Number of payments (weeks)</label>
              <input
                type="number"
                min="1"
                step="1"
                value={newTotalWeeks}
                onChange={(e) => setNewTotalWeeks(e.target.value)}
                autoFocus
              />
            </div>
            <div className="field">
              <label className="label">Weekly amount</label>
              <input readOnly value={`R${agreement.weekly_amount}`} style={{ background: 'var(--surface-2)' }} />
            </div>
          </div>
          <div className="muted text-sm mb-3">
            Current: {agreement.total_weeks} payments · New total: {fmt((parseInt(newTotalWeeks, 10) || 0) * agreement.weekly_amount)}
            {parseInt(newTotalWeeks, 10) > 0 && parseInt(newTotalWeeks, 10) !== agreement.total_weeks && (
              <span style={{ marginLeft: 8, color: parseInt(newTotalWeeks, 10) > agreement.total_weeks ? 'var(--success)' : 'var(--danger)' }}>
                ({parseInt(newTotalWeeks, 10) > agreement.total_weeks ? '+' : ''}{parseInt(newTotalWeeks, 10) - agreement.total_weeks} weeks)
              </span>
            )}
          </div>
          <div className="row">
            <button className="btn" onClick={editSchedule} disabled={busyAction === 'schedule'}>{busyAction === 'schedule' ? 'Saving…' : 'Save'}</button>
            <button className="btn btn-secondary" onClick={() => { setShowScheduleEdit(false); setNewTotalWeeks(''); }}>Cancel</button>
          </div>
        </Modal>
      )}

      {showCancel && (
        <Modal title="Cancel agreement" onClose={() => { setShowCancel(false); setCancelReason(''); }}>
          <p className="muted text-sm mb-3">
            Use this for an agreement that shouldn't exist: test data, a duplicate, or one opened on the wrong rider or bike.
            Every unpaid week is waived so nothing more is billed, and payments already recorded stay as they are.
            The bike's status is <strong>not</strong> changed. To end a real rider's agreement, use Mark completed or Default instead.
          </p>
          <p className="muted text-sm mb-3">
            This doesn't stop a Paystack debit order. If the rider has one, cancel it on the Paystack subscriptions page.
          </p>
          <div className="field">
            <label className="label">Reason</label>
            <textarea
              rows={3}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="e.g. Test agreement, not a real rider"
              maxLength={500}
              autoFocus
            />
          </div>
          <div className="row">
            <button className="btn btn-danger" onClick={cancelAgreement} disabled={busyAction === 'cancel' || cancelReason.trim().length < 5}>
              {busyAction === 'cancel' ? 'Cancelling…' : 'Cancel agreement'}
            </button>
            <button className="btn btn-secondary" onClick={() => { setShowCancel(false); setCancelReason(''); }}>Keep it</button>
          </div>
        </Modal>
      )}

      {showSettle && (
        <Modal title="Settle overdue weeks" onClose={closeSettle}>
          <p className="muted text-sm mb-3" style={{ lineHeight: 1.45 }}>
            This clears the weeks below from arrears. It does <strong>not</strong> record a payment and does <strong>not</strong> change
            the outstanding balance ({fmt(remaining)}), so no week will be left to collect the amount settled.
          </p>
          <table className="table mb-3">
            <thead><tr><th>Week</th><th>Due</th><th>Outstanding</th><th>Settle</th></tr></thead>
            <tbody>
              {chosenRows.map((row) => (
                <tr key={row.id}>
                  <td>{row.week_number}</td>
                  <td>{fmtDate(row.due_date)}</td>
                  <td>{fmt(outstandingOn(row))}</td>
                  <td>
                    {singleChosen
                      ? <input type="number" min="0.01" max={outstandingOn(row)} step="0.01" style={{ width: 110 }} value={settleAmount} placeholder={String(outstandingOn(row))} onChange={(e) => setSettleAmount(e.target.value)} />
                      : fmt(outstandingOn(row))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="field">
            <label className="label">Reason (kept with the settlement)</label>
            <textarea rows={3} value={settleReason} onChange={(e) => setSettleReason(e.target.value)} placeholder="e.g. Paid every two weeks — received and already counted in the balance" autoFocus />
          </div>
          <div className="row">
            <button className="btn" onClick={settleChosen} disabled={busyAction === 'settle' || settleTotal <= 0}>{busyAction === 'settle' ? 'Settling…' : `Settle ${fmt(settleTotal)}`}</button>
            <button className="btn btn-secondary" onClick={closeSettle}>Cancel</button>
          </div>
        </Modal>
      )}

      {undoTarget && (
        <Modal title="Undo settlement" onClose={() => { setUndoTarget(null); setUndoReason(''); }}>
          <p className="muted text-sm mb-3">
            Week {undoTarget.week_number} goes back to owing {fmt(undoTarget.amount)} and shows as overdue again if it has fallen due.
          </p>
          <div className="field">
            <label className="label">Reason</label>
            <textarea rows={2} value={undoReason} onChange={(e) => setUndoReason(e.target.value)} autoFocus />
          </div>
          <div className="row">
            <button className="btn" onClick={undoSettlement} disabled={busyAction === 'undo'}>{busyAction === 'undo' ? 'Undoing…' : 'Undo settlement'}</button>
            <button className="btn btn-secondary" onClick={() => { setUndoTarget(null); setUndoReason(''); }}>Cancel</button>
          </div>
        </Modal>
      )}

      {showBalanceEdit && (
        <Modal title="Edit outstanding balance" onClose={() => { setShowBalanceEdit(false); setNewBalance(''); }}>
          <p className="muted text-sm mb-3">
            Sets the new remaining balance. The total contract value is adjusted to <strong>amount paid so far + new remaining</strong>, and the unpaid schedule rows are re-scaled proportionally.
          </p>
          <div className="field">
            <label className="label">New remaining balance (ZAR)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={newBalance}
              onChange={(e) => setNewBalance(e.target.value)}
              placeholder={fmt(remaining)}
              autoFocus
            />
          </div>
          <div className="muted text-sm mb-3">
            Current: {fmt(remaining)} · Paid: {fmt(totalReceived)} · New total: {fmt((totalReceived || 0) + (parseFloat(newBalance) || 0))}
          </div>
          <div className="row">
            <button className="btn" onClick={editBalance} disabled={busyAction === 'balance'}>{busyAction === 'balance' ? 'Saving…' : 'Save balance'}</button>
            <button className="btn btn-secondary" onClick={() => { setShowBalanceEdit(false); setNewBalance(''); }}>Cancel</button>
          </div>
        </Modal>
      )}
    </>
  );
}
