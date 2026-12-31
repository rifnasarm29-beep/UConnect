import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Download,
  History,
  KeyRound,
  RefreshCw,
  Search,
  ShieldCheck,
  User as UserIcon,
  X,
} from 'lucide-react';
import {
  downloadAuthAuditHistoryExcel,
  fetchAuthAuditHistory,
  type AuthAuditFilters,
  type AuthAuditLogViewItem,
} from '../lib/awsAuthClient';
import { AUTH_ACTIVITY_LABELS, AUTH_ACTIVITY_TYPES } from '../lib/passwordPolicy';

export const AuthHistoryPanel: React.FC = () => {
  const [logs, setLogs] = useState<AuthAuditLogViewItem[]>([]);
  const [total, setTotal] = useState(0);
  const [kpis, setKpis] = useState({
    totalSuccessfulLogins: 0,
    totalFailedLogins: 0,
    totalPasswordResets: 0,
  });
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [activityType, setActivityType] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'Success' | 'Failed'>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selectedUser, setSelectedUser] = useState<{
    userId: string;
    userName: string;
    email: string;
  } | null>(null);
  const [userHistoryLogs, setUserHistoryLogs] = useState<AuthAuditLogViewItem[]>([]);
  const [userHistoryLoading, setUserHistoryLoading] = useState(false);

  const currentFilters: AuthAuditFilters = {
    search: search.trim() || undefined,
    activityType: activityType || undefined,
    status: statusFilter || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    limit: 200,
    offset: 0,
  };

  const loadLogs = useCallback(async (filters: AuthAuditFilters) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAuthAuditHistory(filters);
      setLogs(res.logs);
      setTotal(res.total);
      setKpis(res.kpis);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load authentication history.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadLogs({
        search: search.trim() || undefined,
        activityType: activityType || undefined,
        status: statusFilter || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        limit: 200,
        offset: 0,
      });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [search, activityType, statusFilter, dateFrom, dateTo, loadLogs]);

  const handleClearFilters = () => {
    setSearch('');
    setActivityType('');
    setStatusFilter('');
    setDateFrom('');
    setDateTo('');
  };

  const handleExportExcel = async () => {
    setExporting(true);
    setError(null);
    try {
      await downloadAuthAuditHistoryExcel(currentFilters);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export authentication history.');
    } finally {
      setExporting(false);
    }
  };

  const openUserHistory = async (row: AuthAuditLogViewItem) => {
    if (!row.userId) return;
    setSelectedUser({
      userId: row.userId,
      userName: row.userName || row.email || row.userId,
      email: row.email || '',
    });
    setUserHistoryLoading(true);
    try {
      const res = await fetchAuthAuditHistory({ userId: row.userId, limit: 100 });
      setUserHistoryLogs(res.logs);
    } catch {
      setUserHistoryLogs([]);
    } finally {
      setUserHistoryLoading(false);
    }
  };

  const hasActiveFilters = Boolean(search.trim() || activityType || statusFilter || dateFrom || dateTo);

  return (
    <div className="glass-panel rounded-2xl overflow-hidden">
      <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-700" />
            <span>Authentication &amp; Password Recovery History</span>
          </h2>
          <p className="text-xs text-slate-500">
            Immutable, read-only security trail of sign-ins, two-step OTP events, lockouts, password resets, and session invalidations. Displayed in Sri Lanka time (UTC+05:30).
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadLogs(currentFilters)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={exporting || total === 0}
            onClick={() => void handleExportExcel()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{exporting ? 'Exporting...' : 'Export Excel (.xlsx)'}</span>
          </button>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-4 border-b border-slate-200 bg-slate-50/40">
        <div className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-center justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium text-slate-500">Total Successful Logins</p>
            <p className="text-xl font-bold text-emerald-700 font-mono tabular-nums mt-0.5">
              {kpis.totalSuccessfulLogins.toLocaleString()}
            </p>
          </div>
          <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-4 h-4" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-center justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium text-slate-500">Failed Login Attempts</p>
            <p className="text-xl font-bold text-red-700 font-mono tabular-nums mt-0.5">
              {kpis.totalFailedLogins.toLocaleString()}
            </p>
          </div>
          <div className="w-9 h-9 rounded-lg bg-red-50 text-red-700 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-center justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium text-slate-500">Password Reset Activities</p>
            <p className="text-xl font-bold text-blue-700 font-mono tabular-nums mt-0.5">
              {kpis.totalPasswordResets.toLocaleString()}
            </p>
          </div>
          <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
            <KeyRound className="w-4 h-4" />
          </div>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="p-4 border-b border-slate-200 grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
        <div className="md:col-span-4 space-y-1">
          <label className="block text-[11px] font-medium text-slate-600">Search User / Email / ID</label>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Name, email, User ID, or remark..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
        </div>

        <div className="md:col-span-3 space-y-1">
          <label className="block text-[11px] font-medium text-slate-600">Activity Type</label>
          <select
            value={activityType}
            onChange={(e) => setActivityType(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">All activity types</option>
            {AUTH_ACTIVITY_TYPES.map((typeKey) => (
              <option key={typeKey} value={typeKey}>
                {AUTH_ACTIVITY_LABELS[typeKey]}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-1 space-y-1">
          <label className="block text-[11px] font-medium text-slate-600">Status</label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as '' | 'Success' | 'Failed')}
            className="w-full px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">All</option>
            <option value="Success">Success</option>
            <option value="Failed">Failed</option>
          </select>
        </div>

        <div className="md:col-span-2 space-y-1">
          <label className="block text-[11px] font-medium text-slate-600">From (SL Date)</label>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-full px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
        </div>

        <div className="md:col-span-2 space-y-1">
          <label className="block text-[11px] font-medium text-slate-600">To (SL Date)</label>
          <div className="flex items-center gap-1.5">
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-full px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                title="Clear filters"
                className="p-1.5 text-slate-500 hover:text-slate-900 border border-slate-300 rounded-lg bg-white shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
          {error}
        </div>
      )}

      {/* Read-only Audit History Table */}
      {loading && logs.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500">
          Loading authentication &amp; password recovery history...
        </div>
      ) : logs.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500">
          No authentication or password recovery events match the current filters.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                <th className="py-2.5 px-3 whitespace-nowrap">User ID</th>
                <th className="py-2.5 px-3 whitespace-nowrap">User Name</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Email</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Auth Method</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Activity Type</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Date (SL)</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Time (SL)</th>
                <th className="py-2.5 px-3 whitespace-nowrap">IP Address</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Device / Browser</th>
                <th className="py-2.5 px-3">Remarks</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {logs.map((row) => (
                <tr key={row.id} className="hover:bg-slate-50/70">
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                    {row.userId ? (
                      <button
                        type="button"
                        onClick={() => void openUserHistory(row)}
                        className="text-blue-700 hover:underline font-mono"
                        title="View this user's authentication history"
                      >
                        {row.userId.length > 16 ? `${row.userId.slice(0, 14)}…` : row.userId}
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="py-2 px-3 font-medium text-slate-900 whitespace-nowrap">
                    {row.userName || '—'}
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                    {row.email || '—'}
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    {row.authMethod ? (
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${
                          row.authMethod === 'AUTHENTICATOR'
                            ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                            : 'bg-blue-50 text-blue-700 border border-blue-200'
                        }`}
                      >
                        {row.authMethod}
                      </span>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span className="font-medium text-slate-800">{row.activityLabel}</span>
                  </td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${
                        row.activityStatus === 'Success'
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-red-50 text-red-700 border border-red-200'
                      }`}
                    >
                      {row.activityStatus}
                    </span>
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                    {row.dateSriLanka}
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                    {row.timeSriLanka}
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                    {row.ipAddress || 'unknown'}
                  </td>
                  <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                    {row.deviceBrowser || 'Unknown device'}
                  </td>
                  <td className="py-2 px-3 text-slate-700 min-w-[220px]">{row.remarks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/50 flex items-center justify-between text-[11px] text-slate-500">
        <span>
          Showing {logs.length} of {total.toLocaleString()} events (sorted newest first)
        </span>
        <span className="font-mono">Stored UTC · Shown Asia/Colombo (UTC+05:30)</span>
      </div>

      {/* Individual User Authentication History Modal */}
      {selectedUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Individual user authentication history"
        >
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-4xl w-full max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                  <UserIcon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-slate-900 truncate">
                    {selectedUser.userName}
                  </h3>
                  <p className="text-xs font-mono text-slate-500 truncate">
                    {selectedUser.email || selectedUser.userId}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedUser(null)}
                aria-label="Close user authentication history"
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1">
              {userHistoryLoading ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  Loading user authentication history...
                </div>
              ) : userHistoryLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  No authentication events found for this user.
                </div>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <tr>
                      <th className="py-2 px-3 whitespace-nowrap">Date (SL)</th>
                      <th className="py-2 px-3 whitespace-nowrap">Time (SL)</th>
                      <th className="py-2 px-3 whitespace-nowrap">Method</th>
                      <th className="py-2 px-3 whitespace-nowrap">Activity</th>
                      <th className="py-2 px-3 whitespace-nowrap">Status</th>
                      <th className="py-2 px-3 whitespace-nowrap">IP / Device</th>
                      <th className="py-2 px-3">Remarks</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {userHistoryLogs.map((entry) => (
                      <tr key={entry.id}>
                        <td className="py-2 px-3 font-mono text-[11px] whitespace-nowrap">{entry.dateSriLanka}</td>
                        <td className="py-2 px-3 font-mono text-[11px] whitespace-nowrap">{entry.timeSriLanka}</td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          {entry.authMethod ? (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                entry.authMethod === 'AUTHENTICATOR'
                                  ? 'bg-indigo-50 text-indigo-700'
                                  : 'bg-blue-50 text-blue-700'
                              }`}
                            >
                              {entry.authMethod}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2 px-3 font-medium whitespace-nowrap">{entry.activityLabel}</td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                              entry.activityStatus === 'Success'
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-red-50 text-red-700'
                            }`}
                          >
                            {entry.activityStatus}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-[11px] text-slate-600 whitespace-nowrap">
                          <div className="font-mono">{entry.ipAddress}</div>
                          <div className="text-slate-400">{entry.deviceBrowser}</div>
                        </td>
                        <td className="py-2 px-3 text-slate-700">{entry.remarks}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-500">
              <span className="inline-flex items-center gap-1.5">
                <History className="w-3.5 h-3.5" />
                <span>{userHistoryLogs.length} events shown (read-only)</span>
              </span>
              <button
                type="button"
                onClick={() => setSelectedUser(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
