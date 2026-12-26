import React, { useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { formatTimestamp } from '../lib/validation';
import type { AuditLogRecord } from '../types';

interface AuditLogsViewProps {
  logs: AuditLogRecord[];
  loading: boolean;
  isSuperAdmin: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onRefresh?: () => void;
}

export const AuditLogsView: React.FC<AuditLogsViewProps> = ({
  logs,
  loading,
  isSuperAdmin,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onRefresh,
}) => {
  const [searchQuery, setSearchQuery] = useState('');

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (log) =>
        (log.actorEmail || '').toLowerCase().includes(q) ||
        (log.actorName || '').toLowerCase().includes(q) ||
        (log.dealerId || '').toLowerCase().includes(q) ||
        (log.dealerName || '').toLowerCase().includes(q) ||
        (log.action || '').toLowerCase().includes(q) ||
        (log.summary || '').toLowerCase().includes(q)
    );
  }, [logs, searchQuery]);

  return (
    <div className="glass-panel rounded-2xl">
      <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            {isSuperAdmin ? 'Organization Governance & Order Audit Trail' : 'Personal Activity Log'}
          </h2>
          <p className="text-xs text-slate-500">
            Immutable record of account verifications, Customer Master field changes, role updates, and order lifecycle mutations.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:min-w-[220px] max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter logs by actor, dealer ID, summary..."
              className="w-full pl-9 pr-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
          {onRefresh && (
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="p-6 space-y-3">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-12 text-center space-y-1">
          <p className="text-sm font-medium text-slate-900">No audit events recorded</p>
          <p className="text-xs text-slate-500">
            Security, Customer Master, and order lifecycle events appear here automatically.
          </p>
        </div>
      ) : (
        <>
          <div className="overflow-x-auto lg:overflow-x-hidden">
            <table className="w-full lg:table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-3 whitespace-nowrap">Timestamp</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Actor</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Event Type</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs">
                {filtered.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-2.5 px-3 font-mono text-slate-500 tabular-nums whitespace-nowrap">
                      {formatTimestamp(log.createdAt)}
                    </td>
                    <td className="py-2.5 px-3 text-slate-800 whitespace-nowrap">
                      {log.actorName && <div className="font-medium text-slate-900">{log.actorName}</div>}
                      <div className="font-mono text-slate-600">{log.actorEmail}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="py-2.5 px-3 text-slate-700">
                      <div>{log.summary}</div>
                      {log.fieldModified && (log.previousValue || log.updatedValue) && (
                        <div className="text-[11px] text-slate-500 mt-0.5 font-mono">
                          [{log.dealerId || log.targetId}] {log.fieldModified}: {log.previousValue || '—'} → {log.updatedValue || '—'}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {hasMore && onLoadMore && (
            <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/50 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-500 font-mono tabular-nums">
                Showing {logs.length} loaded events
              </span>
              <button
                type="button"
                disabled={loadingMore}
                onClick={onLoadMore}
                className="px-3.5 py-1.5 font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
              >
                {loadingMore ? 'Loading more...' : 'Load Older Events'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
