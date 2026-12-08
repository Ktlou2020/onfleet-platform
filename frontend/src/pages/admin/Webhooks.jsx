import { useEffect, useState, useMemo } from 'react';
import { RefreshCw, Plus, Copy, Eye, EyeOff } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api';
import { Loading, fmtDate } from '../../components/ui';

const SCOPE_LABEL = { platform: 'Platform (all orgs)', organization: 'Organisation' };

export default function AdminWebhooks() {
  const [loading, setLoading] = useState(true);
  const [hooks, setHooks] = useState([]);
  const [orgs, setOrgs] = useState([]);
  const [orgFilter, setOrgFilter] = useState('');
  const [showRevoked, setShowRevoked] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [newSecret, setNewSecret] = useState(null);
  const [secretVisible, setSecretVisible] = useState(false);
  const [form, setForm] = useState({ name: '', url: '', scope: 'organization', organization_id: '' });
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [hooksRes, orgsRes] = await Promise.all([
        api.get('/admin/webhooks'),
        api.get('/admin/organizations'),
      ]);
      setHooks(hooksRes.data.webhooks || []);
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
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(h => (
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
                      <div className="row" style={{ gap: 6 }}>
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
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
