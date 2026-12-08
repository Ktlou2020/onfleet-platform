import { useEffect, useState, useMemo } from 'react';
import { RefreshCw, Plus, Copy, Eye, EyeOff, Filter, ChevronDown, ChevronUp } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api';
import { Loading, fmtDate } from '../../components/ui';

const SCOPE_LABEL = { platform: 'Platform (all orgs)', organization: 'Organisation' };

const ALERT_LABELS = {
  geofence_enter:   'Entered geofence',
  geofence_exit:    'Left geofence',
  harsh_brake:      'Harsh braking',
  harsh_accel:      'Harsh acceleration',
  harsh_cornering:  'Harsh cornering',
  idle:             'Extended idle',
  speeding:         'Speeding',
  panic:            'Panic / SOS',
  power_disconnect: 'Power disconnected',
  low_battery:      'Low battery',
  movement:         'Unauthorised movement',
  tamper:           'GPS tamper',
  device_offline:   'Device offline',
  engine_cut_auto:  'Engine cut (auto)',
  engine_restored:  'Engine restored',
  trip_start:       'Trip started',
  trip_end:         'Trip ended',
  overstay:         'Overstay',
  sos:              'SOS',
  custom:           'Custom',
};

export default function AdminWebhooks() {
  const [loading, setLoading] = useState(true);
  const [hooks, setHooks] = useState([]);
  const [orgs, setOrgs] = useState([]);
  const [alertTypes, setAlertTypes] = useState([]);
  const [orgFilter, setOrgFilter] = useState('');
  const [showRevoked, setShowRevoked] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [newSecret, setNewSecret] = useState(null);
  const [secretVisible, setSecretVisible] = useState(false);
  const [form, setForm] = useState({ name: '', url: '', scope: 'organization', organization_id: '' });
  const [saving, setSaving] = useState(false);

  // filter editing
  const [filterEditId, setFilterEditId] = useState(null);
  const [filterAllEvents, setFilterAllEvents] = useState(true);
  const [filterDraft, setFilterDraft] = useState([]);
  const [savingFilters, setSavingFilters] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [hooksRes, orgsRes] = await Promise.all([
        api.get('/admin/webhooks'),
        api.get('/admin/organizations'),
      ]);
      setHooks(hooksRes.data.webhooks || []);
      setAlertTypes(hooksRes.data.alert_types || Object.keys(ALERT_LABELS));
      setOrgs(orgsRes.data || []);
    } catch {
      toast.error('Could not load webhooks');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const [testing, setTesting] = useState({});

  const sendTest = async (hook) => {
    setTesting(t => ({ ...t, [hook.id]: true }));
    try {
      const res = await api.post(`/admin/webhooks/${hook.id}/test`);
      if (res.data.ok) {
        toast.success(`Test delivered — endpoint returned HTTP ${res.data.http_status}`);
      } else {
        toast.error(`Endpoint returned HTTP ${res.data.http_status} — check your server logs`);
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not reach endpoint');
    } finally {
      setTesting(t => ({ ...t, [hook.id]: false }));
    }
  };

  const revoke = async (hook) => {
    if (!window.confirm(`Revoke webhook "${hook.name}"? Deliveries will stop immediately.`)) return;
    try {
      await api.delete(`/admin/webhooks/${hook.id}`);
      toast.success('Webhook revoked');
      setHooks(prev => prev.map(h => h.id === hook.id ? { ...h, revoked_at: new Date().toISOString() } : h));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not revoke webhook');
    }
  };

  const create = async (e) => {
    e.preventDefault();
    const trimmedUrl = form.url.trim();
    if (!form.name.trim() || !trimmedUrl) return toast.error('Name and URL are required');
    if (!trimmedUrl.startsWith('https://')) return toast.error('URL must use HTTPS');
    if (form.scope === 'organization' && !form.organization_id) return toast.error('Select an organisation');
    setSaving(true);
    try {
      const res = await api.post('/admin/webhooks', {
        name: form.name.trim(),
        url: form.url.trim(),
        scope: form.scope,
        organization_id: form.scope === 'organization' ? form.organization_id : null,
      });
      setNewSecret(res.data.signing_secret);
      setSecretVisible(true);
      setHooks(prev => [{ ...res.data, created_at: new Date().toISOString(), created_by_name: 'You', org_name: orgs.find(o => String(o.id) === String(form.organization_id))?.name }, ...prev]);
      setForm({ name: '', url: '', scope: 'organization', organization_id: '' });
      setShowForm(false);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not create webhook');
    } finally {
      setSaving(false);
    }
  };

  const copySecret = () => {
    navigator.clipboard.writeText(newSecret).then(() => toast.success('Secret copied'));
  };

  const openFilterEdit = (hook) => {
    if (filterEditId === hook.id) { setFilterEditId(null); return; }
    const existing = hook.event_filters;
    if (existing && Array.isArray(existing) && existing.length > 0) {
      setFilterAllEvents(false);
      setFilterDraft(existing);
    } else {
      setFilterAllEvents(true);
      setFilterDraft([...alertTypes]);
    }
    setFilterEditId(hook.id);
  };

  const saveFilters = async (hookId) => {
    setSavingFilters(true);
    try {
      const event_types = filterAllEvents ? null : filterDraft;
      const res = await api.put(`/admin/webhooks/${hookId}/filters`, { event_types });
      toast.success('Event filters saved');
      setHooks(prev => prev.map(h => h.id === hookId ? { ...h, event_filters: res.data.event_filters } : h));
      setFilterEditId(null);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not save filters');
    } finally {
      setSavingFilters(false);
    }
  };

  const toggleType = (type) => {
    setFilterDraft(prev =>
      prev.includes(type) ? prev.filter(t => t !== type) : [...prev, type]
    );
  };

  const filtered = useMemo(() => hooks.filter(h => {
    if (orgFilter && String(h.organization_id) !== orgFilter) return false;
    if (!showRevoked && h.revoked_at) return false;
    return true;
  }), [hooks, orgFilter, showRevoked]);

  const active = hooks.filter(h => !h.revoked_at).length;

  if (loading) return <Loading />;

  return (
    <>
      <div className="row mb-4" style={{ justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title">Webhooks</h1>
          <p className="page-sub">{active} active endpoint{active !== 1 ? 's' : ''} — alarm push feed</p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-sm btn-secondary" onClick={load}><RefreshCw size={13} /> Refresh</button>
          <button className="btn btn-sm btn-primary" onClick={() => setShowForm(v => !v)}><Plus size={13} /> Register endpoint</button>
        </div>
      </div>

      {newSecret && (
        <div className="card mb-4" style={{ borderLeft: '4px solid var(--success)', background: 'var(--success-bg, #f0fdf4)' }}>
          <p style={{ fontWeight: 600, marginBottom: 6, color: 'var(--success)' }}>Webhook registered — save the signing secret now</p>
          <p style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>This is the only time it will be shown. Use it to verify <code>X-OnFleet-Signature</code> on incoming requests.</p>
          <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <code style={{ fontSize: 12, wordBreak: 'break-all', flex: 1 }}>
              {secretVisible ? newSecret : '•'.repeat(newSecret.length)}
            </code>
            <button className="btn btn-sm btn-secondary" onClick={() => setSecretVisible(v => !v)}>
              {secretVisible ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
            <button className="btn btn-sm btn-secondary" onClick={copySecret}><Copy size={13} /> Copy</button>
            <button className="btn btn-sm btn-secondary" onClick={() => setNewSecret(null)}>Dismiss</button>
          </div>
        </div>
      )}

      {showForm && (
        <div className="card mb-4">
          <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 16 }}>Register webhook endpoint</h3>
          <form onSubmit={create} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 500, display: 'block', marginBottom: 4 }}>Name</label>
                <input
                  className="form-input"
                  value={form.name}
                  onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Control Room"
                  required
                />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 500, display: 'block', marginBottom: 4 }}>Endpoint URL (HTTPS)</label>
                <input
                  className="form-input"
                  type="text"
                  value={form.url}
                  onChange={e => setForm(f => ({ ...f, url: e.target.value }))}
                  placeholder="https://your-system.example/webhooks/onfleet"
                  required
                />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 500, display: 'block', marginBottom: 4 }}>Scope</label>
                <select
                  className="form-input"
                  value={form.scope}
                  onChange={e => setForm(f => ({ ...f, scope: e.target.value, organization_id: '' }))}
                >
                  <option value="organization">Organisation — single fleet owner</option>
                  <option value="platform">Platform — all organisations</option>
                </select>
              </div>
              {form.scope === 'organization' && (
                <div>
                  <label style={{ fontSize: 12, fontWeight: 500, display: 'block', marginBottom: 4 }}>Organisation</label>
                  <select
                    className="form-input"
                    value={form.organization_id}
                    onChange={e => setForm(f => ({ ...f, organization_id: e.target.value }))}
                    required
                  >
                    <option value="">Select organisation…</option>
                    {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
              )}
            </div>
            <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowForm(false)}>Cancel</button>
              <button type="submit" className="btn btn-sm btn-primary" disabled={saving}>
                {saving ? 'Registering…' : 'Register & get secret'}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="row mb-3" style={{ gap: 8, flexWrap: 'wrap' }}>
        <select
          value={orgFilter}
          onChange={e => setOrgFilter(e.target.value)}
          className="btn btn-sm btn-secondary"
          style={{ fontFamily: 'inherit', cursor: 'pointer' }}
        >
          <option value="">All organisations</option>
          {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <button
          className={`btn btn-sm ${showRevoked ? 'btn-danger' : 'btn-secondary'}`}
          onClick={() => setShowRevoked(v => !v)}
        >{showRevoked ? 'Hiding revoked' : 'Show revoked'}</button>
      </div>

      <div className="card" style={{ padding: 0 }}>
        {!filtered.length ? (
          <div style={{ padding: '40px 20px', textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
            No webhooks registered yet.
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Endpoint URL</th>
                <th>Scope</th>
                <th>Organisation</th>
                <th>Secret prefix</th>
                <th>Created by</th>
                <th>Created</th>
                <th>Status</th>
                <th>Events</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(h => {
                const filters = h.event_filters;
                const hasFilter = filters && Array.isArray(filters) && filters.length > 0;
                const isOpen = filterEditId === h.id;
                return (
                  <>
                    <tr key={h.id}>
                      <td style={{ fontWeight: 500 }}>{h.name}</td>
                      <td><code style={{ fontSize: 11, wordBreak: 'break-all' }}>{h.url}</code></td>
                      <td><span style={{ fontSize: 11 }}>{SCOPE_LABEL[h.scope] || h.scope}</span></td>
                      <td className="muted text-sm">{h.scope === 'platform' ? <em>All</em> : (h.org_name || '—')}</td>
                      <td><code style={{ fontSize: 12 }}>{h.secret_prefix}…</code></td>
                      <td className="muted text-sm">{h.created_by_name || '—'}</td>
                      <td>{fmtDate(h.created_at)}</td>
                      <td>
                        {h.revoked_at
                          ? <span style={{ color: 'var(--danger)', fontSize: 12 }}>Revoked {fmtDate(h.revoked_at)}</span>
                          : <span style={{ color: 'var(--success)', fontSize: 12 }}>Active</span>}
                      </td>
                      <td>
                        {!h.revoked_at && (
                          <span style={{ fontSize: 11, color: hasFilter ? 'var(--primary)' : 'var(--muted)' }}>
                            {hasFilter ? `${filters.length} of ${alertTypes.length}` : 'All events'}
                          </span>
                        )}
                      </td>
                      <td>
                        {!h.revoked_at && (
                          <div className="row" style={{ gap: 6 }}>
                            <button
                              className={`btn btn-sm ${isOpen ? 'btn-primary' : 'btn-secondary'}`}
                              onClick={() => openFilterEdit(h)}
                              title="Configure event filters"
                            >
                              <Filter size={12} />
                              {isOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                            </button>
                            <button
                              className="btn btn-sm btn-secondary"
                              onClick={() => sendTest(h)}
                              disabled={testing[h.id]}
                            >{testing[h.id] ? 'Sending…' : 'Send test'}</button>
                            <button className="btn btn-sm btn-danger" onClick={() => revoke(h)}>Revoke</button>
                          </div>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr key={`${h.id}-filters`}>
                        <td colSpan={10} style={{ padding: 0, background: 'var(--surface-2)' }}>
                          <div style={{ padding: '16px 20px', borderTop: '2px solid var(--primary)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
                              <span style={{ fontWeight: 600, fontSize: 13 }}>Event filters — {h.name}</span>
                              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', marginLeft: 'auto' }}>
                                <input
                                  type="checkbox"
                                  checked={filterAllEvents}
                                  onChange={e => {
                                    setFilterAllEvents(e.target.checked);
                                    if (e.target.checked) setFilterDraft([...alertTypes]);
                                  }}
                                />
                                <strong>All events</strong>
                                <span style={{ color: 'var(--muted)', fontSize: 11 }}>(no filter — send everything)</span>
                              </label>
                            </div>
                            <div style={{
                              display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                              gap: '6px 16px', opacity: filterAllEvents ? 0.4 : 1,
                              pointerEvents: filterAllEvents ? 'none' : 'auto',
                            }}>
                              {alertTypes.map(type => (
                                <label key={type} style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer', padding: '3px 0' }}>
                                  <input
                                    type="checkbox"
                                    checked={filterDraft.includes(type)}
                                    onChange={() => toggleType(type)}
                                  />
                                  <span>{ALERT_LABELS[type] || type}</span>
                                  <code style={{ fontSize: 10, color: 'var(--muted)', marginLeft: 'auto' }}>{type}</code>
                                </label>
                              ))}
                            </div>
                            <div style={{ display: 'flex', gap: 8, marginTop: 14, alignItems: 'center' }}>
                              {!filterAllEvents && (
                                <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                                  {filterDraft.length} of {alertTypes.length} event types selected
                                </span>
                              )}
                              <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                                <button className="btn btn-sm btn-secondary" onClick={() => setFilterEditId(null)}>Cancel</button>
                                <button
                                  className="btn btn-sm btn-primary"
                                  onClick={() => saveFilters(h.id)}
                                  disabled={savingFilters || (!filterAllEvents && filterDraft.length === 0)}
                                >
                                  {savingFilters ? 'Saving…' : 'Save filters'}
                                </button>
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
