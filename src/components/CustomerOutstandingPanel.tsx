import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  CreditCard,
  FileText,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { portalFetchMyOutstanding } from '../lib/outstandingApi';
import type {
  CustomerOutstandingResponse,
  OutstandingInvoiceRecord,
  OutstandingInvoiceStatus,
} from '../types';

interface CustomerOutstandingPanelProps {
  sessionToken: string;
  onSessionExpired?: (err: unknown, fallback: string) => void;
}

function formatLkr(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}LKR ${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDisplayDate(rawDisplay: string, iso: string | null): string {
  if (rawDisplay) return rawDisplay;
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

function getInvoiceStatusBadge(status: OutstandingInvoiceStatus): string {
  switch (status) {
    case 'Overdue':
      return 'bg-red-50 text-red-700 border-red-200';
    case 'Paid':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'Credit Balance':
      return 'bg-sky-50 text-sky-800 border-sky-200';
    case 'Current':
    default:
      return 'bg-amber-50 text-amber-800 border-amber-200';
  }
}

export const CustomerOutstandingPanel: React.FC<CustomerOutstandingPanelProps> = ({
  sessionToken,
  onSessionExpired,
}) => {
  const [data, setData] = useState<CustomerOutstandingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filters & sorting
  const [selectedVersionId, setSelectedVersionId] = useState<string>('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | OutstandingInvoiceStatus>('all');
  const [invoiceDateFrom, setInvoiceDateFrom] = useState('');
  const [invoiceDateTo, setInvoiceDateTo] = useState('');
  const [dueDateFrom, setDueDateFrom] = useState('');
  const [dueDateTo, setDueDateTo] = useState('');
  const [sortBy, setSortBy] = useState<'dueDate' | 'invoiceDate' | 'pendingAmount' | 'difference' | 'invoiceNumber'>('dueDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);

  const fetchData = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await portalFetchMyOutstanding(sessionToken, {
          versionId: selectedVersionId || undefined,
          q: search,
          status: statusFilter,
          invoiceDateFrom,
          invoiceDateTo,
          dueDateFrom,
          dueDateTo,
          sortBy,
          sortDir,
          page,
          pageSize: 25,
        });
        setData(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to load outstanding details.';
        setError(msg);
        if (msg.toLowerCase().includes('session') && onSessionExpired) {
          onSessionExpired(err, msg);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      sessionToken,
      selectedVersionId,
      search,
      statusFilter,
      invoiceDateFrom,
      invoiceDateTo,
      dueDateFrom,
      dueDateTo,
      sortBy,
      sortDir,
      page,
      onSessionExpired,
    ]
  );

  useEffect(() => {
    void fetchData(false);
  }, [fetchData]);

  // Automatic background refresh so newly published reports appear without re-login
  useEffect(() => {
    const timer = window.setInterval(() => {
      void fetchData(true);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [fetchData]);

  const hasActiveFilters = Boolean(
    search.trim() ||
      statusFilter !== 'all' ||
      invoiceDateFrom ||
      invoiceDateTo ||
      dueDateFrom ||
      dueDateTo
  );

  const isTrulyEmpty =
    !loading &&
    data &&
    (!data.hasPublishedReport ||
      (!hasActiveFilters &&
        data.pagination.totalItems === 0 &&
        data.kpis.totalOutstandingBalance === 0 &&
        data.kpis.totalPendingAmount === 0));

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="glass-panel rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-bold text-slate-900">My Outstanding</h1>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              Read-Only Official Finance Statement
            </span>
          </div>
          <p className="text-xs text-slate-600">
            Account:{' '}
            <strong className="text-slate-900">
              {data?.customer.companyName || data?.customer.customerName || 'Verified Dealer'}
            </strong>{' '}
            <span className="font-mono text-blue-700">({data?.customer.dealerId || '—'})</span>
            {data?.reportVersion && (
              <>
                {' '}
                · Report Version <strong className="font-mono">v{data.reportVersion.versionNumber}</strong>
                {data.reportVersion.reportPeriodLabel ? ` (${data.reportVersion.reportPeriodLabel})` : ''}
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {data && data.historicalVersions.length > 1 && (
            <select
              aria-label="Select published report version"
              value={selectedVersionId || data.reportVersion?.id || ''}
              onChange={(e) => {
                setSelectedVersionId(e.target.value);
                setPage(1);
              }}
              className="px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
            >
              {data.historicalVersions.map((ver) => (
                <option key={ver.id} value={ver.id}>
                  v{ver.versionNumber} {ver.isLatestPublished ? '(Latest)' : ''} —{' '}
                  {ver.reportRunDate ? formatDisplayDate('', ver.reportRunDate) : ver.reportPeriodLabel || ver.id}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void fetchData(true)}
            className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="font-semibold underline">
            Dismiss
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="glass-panel rounded-2xl p-6 space-y-3">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            {[1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="h-20 rounded-xl bg-slate-100 animate-pulse" />
            ))}
          </div>
          <div className="h-44 rounded-xl bg-slate-100 animate-pulse" />
        </div>
      ) : isTrulyEmpty ? (
        <div className="glass-panel rounded-2xl p-12 text-center space-y-3">
          <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
          <h2 className="text-base font-semibold text-slate-900">
            No outstanding balance is currently available for your account.
          </h2>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Your account has no open receivable balances in the latest published Finance statement.
          </p>
        </div>
      ) : (
        <>
          {/* Summary Dashboard KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="glass-card rounded-2xl p-4 space-y-1">
              <div className="flex items-center justify-between text-xs font-medium text-slate-600">
                <span>Net Outstanding Balance</span>
                <CreditCard className="w-4 h-4 text-blue-600" />
              </div>
              <p
                className={`text-xl font-bold font-mono tabular-nums ${
                  (data?.kpis.totalOutstandingBalance || 0) < 0 ? 'text-sky-700' : 'text-slate-900'
                }`}
              >
                {formatLkr(data?.kpis.totalOutstandingBalance)}
              </p>
              <p className="text-[11px] text-slate-500">Difference (Pending − Collected)</p>
            </div>

            <div className="glass-card rounded-2xl p-4 space-y-1">
              <div className="flex items-center justify-between text-xs font-medium text-red-700">
                <span>Total Overdue Amount</span>
                <AlertTriangle className="w-4 h-4 text-red-600" />
              </div>
              <p className="text-xl font-bold font-mono tabular-nums text-red-700">
                {formatLkr(data?.kpis.totalOverdueAmount)}
              </p>
              <p className="text-[11px] text-slate-500">
                {data?.kpis.overdueInvoiceCount || 0} overdue invoice(s)
              </p>
            </div>

            <div className="glass-card rounded-2xl p-4 space-y-1">
              <div className="flex items-center justify-between text-xs font-medium text-slate-600">
                <span>Pending / Collected</span>
                <FileText className="w-4 h-4 text-emerald-600" />
              </div>
              <p className="text-base font-bold font-mono tabular-nums text-slate-900">
                {formatLkr(data?.kpis.totalPendingAmount)}
              </p>
              <p className="text-[11px] font-mono text-emerald-700">
                Collected: {formatLkr(data?.kpis.totalCollectedAmount)}
              </p>
            </div>

            <div className="glass-card rounded-2xl p-4 space-y-1">
              <p className="text-xs font-medium text-slate-600">Outstanding Invoices</p>
              <p className="text-xl font-bold font-mono tabular-nums text-slate-900">
                {data?.kpis.outstandingInvoiceCount || 0}
              </p>
              <p className="text-[11px] text-slate-500">
                Paid: {data?.kpis.paidInvoiceCount || 0}
                {(data?.kpis.creditBalanceTotal || 0) < 0
                  ? ` · Credit: ${formatLkr(data?.kpis.creditBalanceTotal)}`
                  : ''}
              </p>
            </div>

            <div className="glass-card rounded-2xl p-4 space-y-1">
              <div className="flex items-center justify-between text-xs font-medium text-slate-600">
                <span>Latest Report Date</span>
                <Calendar className="w-4 h-4 text-slate-500" />
              </div>
              <p className="text-base font-bold font-mono text-slate-900">
                {formatDisplayDate('', data?.kpis.latestReportDate || null)}
              </p>
              <p className="text-[11px] text-slate-500 truncate">
                {data?.kpis.publishedAt
                  ? `Published ${new Date(data.kpis.publishedAt).toLocaleDateString()}`
                  : data?.kpis.reportPeriodLabel || 'Official Finance Snapshot'}
              </p>
            </div>
          </div>

          {/* Filter & Search Toolbar */}
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 space-y-3">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="relative flex-1 max-w-md">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(1);
                    }}
                    placeholder="Search invoice number, sales person, remarks, collection note..."
                    className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter by invoice status"
                    value={statusFilter}
                    onChange={(e) => {
                      setStatusFilter(e.target.value as 'all' | OutstandingInvoiceStatus);
                      setPage(1);
                    }}
                    className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="all">All Statuses</option>
                    <option value="Overdue">Overdue</option>
                    <option value="Current">Current</option>
                    <option value="Paid">Paid</option>
                    <option value="Credit Balance">Credit Balance</option>
                  </select>

                  <select
                    aria-label="Sort invoices by"
                    value={sortBy}
                    onChange={(e) =>
                      setSortBy(
                        e.target.value as
                          | 'dueDate'
                          | 'invoiceDate'
                          | 'pendingAmount'
                          | 'difference'
                          | 'invoiceNumber'
                      )
                    }
                    className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="dueDate">Sort: Due Date</option>
                    <option value="invoiceDate">Sort: Inv. Date</option>
                    <option value="pendingAmount">Sort: Pending Amount</option>
                    <option value="difference">Sort: Difference</option>
                    <option value="invoiceNumber">Sort: Inv. Number</option>
                  </select>

                  <button
                    type="button"
                    onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
                    className="px-2.5 py-2 text-xs font-medium border border-slate-300 rounded-lg bg-white hover:bg-slate-50"
                  >
                    {sortDir === 'asc' ? 'Asc ↑' : 'Desc ↓'}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
                <div className="flex items-center gap-1.5">
                  <span>Inv. Date:</span>
                  <input
                    type="date"
                    aria-label="Invoice date from"
                    value={invoiceDateFrom}
                    onChange={(e) => {
                      setInvoiceDateFrom(e.target.value);
                      setPage(1);
                    }}
                    className="px-2 py-1 border border-slate-300 rounded bg-white"
                  />
                  <span>to</span>
                  <input
                    type="date"
                    aria-label="Invoice date to"
                    value={invoiceDateTo}
                    onChange={(e) => {
                      setInvoiceDateTo(e.target.value);
                      setPage(1);
                    }}
                    className="px-2 py-1 border border-slate-300 rounded bg-white"
                  />
                </div>

                <div className="flex items-center gap-1.5">
                  <span>Due Date:</span>
                  <input
                    type="date"
                    aria-label="Due date from"
                    value={dueDateFrom}
                    onChange={(e) => {
                      setDueDateFrom(e.target.value);
                      setPage(1);
                    }}
                    className="px-2 py-1 border border-slate-300 rounded bg-white"
                  />
                  <span>to</span>
                  <input
                    type="date"
                    aria-label="Due date to"
                    value={dueDateTo}
                    onChange={(e) => {
                      setDueDateTo(e.target.value);
                      setPage(1);
                    }}
                    className="px-2 py-1 border border-slate-300 rounded bg-white"
                  />
                </div>

                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      setStatusFilter('all');
                      setInvoiceDateFrom('');
                      setInvoiceDateTo('');
                      setDueDateFrom('');
                      setDueDateTo('');
                      setPage(1);
                    }}
                    className="text-blue-700 font-semibold hover:underline"
                  >
                    Clear Filters
                  </button>
                )}
              </div>
            </div>

            {!data || data.invoices.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No invoices match the selected filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600 font-semibold">
                      <th className="py-2.5 px-3 whitespace-nowrap">Month</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Dealer ID / Customer Name</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Inv. Number</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Inv. Date</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Delivery date</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Pending Amount</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Collection Date Given by Sales Team</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Due Date</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Days from Delivery</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Credit Period (Days)</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Sales Person</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Remarks</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Amount (Collected)</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Difference</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {data.invoices.map((inv: OutstandingInvoiceRecord) => (
                      <tr key={inv.id} className="hover:bg-slate-50/70">
                        <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                          {inv.monthGroupLabel || '—'}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="font-medium text-slate-900">{inv.customerName}</div>
                          <div className="font-mono text-[10px] text-blue-700">{inv.dealerId || inv.customerCode}</div>
                        </td>
                        <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                          {inv.invoiceNumber}
                        </td>
                        <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                          {formatDisplayDate(inv.invoiceDateRaw, inv.invoiceDate)}
                        </td>
                        <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                          {formatDisplayDate(inv.deliveryDateRaw, inv.deliveryDate)}
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-right whitespace-nowrap">
                          {formatLkr(inv.pendingAmount)}
                        </td>
                        <td className="py-2.5 px-3 text-slate-700 max-w-[200px]">
                          {inv.collectionDateGivenBySalesTeam || '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                          {formatDisplayDate(inv.dueDateRaw, inv.dueDate)}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-right whitespace-nowrap">
                          {inv.daysFromDeliveryDate !== null ? inv.daysFromDeliveryDate : '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-right whitespace-nowrap">
                          {inv.creditPeriodDays !== null ? inv.creditPeriodDays : '—'}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap text-slate-700">
                          {inv.salesPerson || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 max-w-[180px]">
                          {inv.remarks || '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-right whitespace-nowrap text-emerald-700">
                          {formatLkr(inv.collectedAmount)}
                        </td>
                        <td
                          className={`py-2.5 px-3 font-mono font-semibold tabular-nums text-right whitespace-nowrap ${
                            inv.difference < 0
                              ? 'text-sky-700'
                              : inv.computedStatus === 'Overdue'
                                ? 'text-red-700'
                                : 'text-slate-900'
                          }`}
                        >
                          {formatLkr(inv.difference)}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${getInvoiceStatusBadge(
                              inv.computedStatus
                            )}`}
                          >
                            {inv.computedStatus}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {data && data.pagination.totalPages > 1 && (
              <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
                <span>
                  Page <strong>{data.pagination.page}</strong> of{' '}
                  <strong>{data.pagination.totalPages}</strong> ({data.pagination.totalItems} invoice(s))
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1 border border-slate-300 rounded bg-white disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={page >= data.pagination.totalPages}
                    onClick={() => setPage((p) => p + 1)}
                    className="px-3 py-1 border border-slate-300 rounded bg-white disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
