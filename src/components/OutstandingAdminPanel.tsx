import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileCheck2,
  FileJson,
  History,
  Link2,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import type { User } from '../lib/awsAuthClient';
import {
  portalCreateOutstandingSchemaVersion,
  portalFetchInternalOutstandingOverview,
  portalPublishOutstandingReport,
  portalSaveOutstandingMapping,
  portalUpdateOutstandingSchemaStatus,
  portalUploadOutstandingJson,
  portalWithdrawOutstandingReport,
  type OutstandingInternalOverview,
} from '../lib/outstandingApi';
import type {
  OutstandingInvoiceRecord,
  OutstandingPublicationStatus,
  OutstandingSchemaStatus,
} from '../types';

interface OutstandingAdminPanelProps {
  staffUser: User;
}

type AdminSection = 'explorer' | 'upload' | 'issues_mappings' | 'versions' | 'schemas' | 'audit';

function formatLkr(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  return `${sign}LKR ${Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getPubStatusClasses(status: OutstandingPublicationStatus): string {
  switch (status) {
    case 'published':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'draft_validated':
      return 'bg-blue-50 text-blue-800 border-blue-200';
    case 'needs_review':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'superseded':
      return 'bg-slate-100 text-slate-700 border-slate-300';
    case 'withdrawn':
    case 'rejected':
      return 'bg-red-50 text-red-700 border-red-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

export const OutstandingAdminPanel: React.FC<OutstandingAdminPanelProps> = ({ staffUser }) => {
  const [section, setSection] = useState<AdminSection>('explorer');
  const [overview, setOverview] = useState<OutstandingInternalOverview | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Explorer filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [customerFilter, setCustomerFilter] = useState('all');

  // Upload state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadSchemaVersion, setUploadSchemaVersion] = useState('TOTAL_RECEIVABLE_V1');
  const [uploading, setUploading] = useState(false);
  const [publishingId, setPublishingId] = useState<string | null>(null);

  // Withdraw modal state
  const [withdrawTargetId, setWithdrawTargetId] = useState<string | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);

  // Customer Mapping Resolver state (keyed by normalized source name)
  const [mappingSelections, setMappingSelections] = useState<Record<string, string>>({});
  const [mappingNotes, setMappingNotes] = useState<Record<string, string>>({});
  const [savingMappingKey, setSavingMappingKey] = useState<string | null>(null);

  // Controlled New Schema Registration
  const [showNewSchemaForm, setShowNewSchemaForm] = useState(false);
  const [newSchemaVer, setNewSchemaVer] = useState('');
  const [newSchemaName, setNewSchemaName] = useState('');
  const [newSchemaDefText, setNewSchemaDefText] = useState('');
  const [savingSchema, setSavingSchema] = useState(false);

  const loadOverview = useCallback(
    async (versionId?: string) => {
      setLoading(true);
      setError(null);
      try {
        const token = await staffUser.getIdToken();
        const data = await portalFetchInternalOutstandingOverview(token, versionId);
        setOverview(data);
        if (data.activeInspectionVersion?.id) {
          setSelectedVersionId(data.activeInspectionVersion.id);
        }
        const defaultSchema = data.schemas.find((s) => s.isDefault) || data.schemas[0];
        if (defaultSchema) {
          setUploadSchemaVersion((prev) =>
            data.schemas.some((s) => s.schemaVersion === prev) ? prev : defaultSchema.schemaVersion
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load Outstanding Report overview.');
      } finally {
        setLoading(false);
      }
    },
    [staffUser]
  );

  useEffect(() => {
    void loadOverview(selectedVersionId || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staffUser]);

  const handleSelectVersion = async (verId: string) => {
    setSelectedVersionId(verId);
    await loadOverview(verId);
  };

  const handleJsonFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const text = await file.text();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        throw new Error(`"${file.name}" is not valid JSON.`);
      }
      const token = await staffUser.getIdToken();
      const res = await portalUploadOutstandingJson(token, {
        fileName: file.name,
        schemaVersion: uploadSchemaVersion,
        payload: parsedJson,
      });
      setSelectedVersionId(res.report.id);
      await loadOverview(res.report.id);
      if (res.canPublish) {
        setSuccessMsg(
          `Validated ${file.name} as v${res.report.versionNumber} (${res.report.matchedRows} matched invoice(s)). Review totals and click Publish when ready.`
        );
        setSection('explorer');
      } else {
        setError(
          `Uploaded v${res.report.versionNumber} with validation issues (${res.report.unmatchedRows} unmatched, ${res.report.duplicateInvoiceCount} duplicate, ${res.report.invalidRowCount} invalid). Publication is blocked until resolved.`
        );
        setSection('issues_mappings');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to validate uploaded JSON file.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handlePublish = async (versionId: string) => {
    setPublishingId(versionId);
    setError(null);
    setSuccessMsg(null);
    try {
      const token = await staffUser.getIdToken();
      const res = await portalPublishOutstandingReport(token, versionId);
      setSuccessMsg(
        `Published Outstanding Report v${res.report.versionNumber}. Customers can now view updated balances under My Outstanding.`
      );
      await loadOverview(res.report.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to publish report.');
    } finally {
      setPublishingId(null);
    }
  };

  const handleWithdraw = async () => {
    if (!withdrawTargetId) return;
    setWithdrawing(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const token = await staffUser.getIdToken();
      const res = await portalWithdrawOutstandingReport(token, withdrawTargetId, withdrawReason);
      setWithdrawTargetId(null);
      setWithdrawReason('');
      setSuccessMsg(`Withdrew report v${res.report.versionNumber}.`);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to withdraw report.');
    } finally {
      setWithdrawing(false);
    }
  };

  const handleSaveMapping = async (sourceCustomerName: string) => {
    const targetCode = mappingSelections[sourceCustomerName];
    if (!targetCode) {
      setError(`Select a Customer Master Dealer ID for "${sourceCustomerName}" first.`);
      return;
    }
    setSavingMappingKey(sourceCustomerName);
    setError(null);
    setSuccessMsg(null);
    try {
      const token = await staffUser.getIdToken();
      const res = await portalSaveOutstandingMapping(token, {
        sourceCustomerName,
        customerCode: targetCode,
        notes: mappingNotes[sourceCustomerName] || '',
      });
      setSuccessMsg(
        `Verified mapping saved: "${res.mapping.sourceCustomerName}" → ${res.mapping.dealerId}. Revalidated ${res.revalidatedDraftIds.length} draft version(s).`
      );
      await loadOverview(selectedVersionId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save customer mapping.');
    } finally {
      setSavingMappingKey(null);
    }
  };

  const handleSchemaStatusChange = async (
    schemaVersion: string,
    status: OutstandingSchemaStatus,
    setDefault = false
  ) => {
    setError(null);
    setSuccessMsg(null);
    try {
      const token = await staffUser.getIdToken();
      await portalUpdateOutstandingSchemaStatus(token, schemaVersion, { status, setDefault });
      setSuccessMsg(`Updated schema "${schemaVersion}" to ${status}.`);
      await loadOverview(selectedVersionId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update schema status.');
    }
  };

  const handleCreateNewSchema = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSchema(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const parsedDef = JSON.parse(newSchemaDefText);
      const token = await staffUser.getIdToken();
      await portalCreateOutstandingSchemaVersion(token, {
        schemaVersion: newSchemaVer.trim(),
        formatId: 'TOTAL_RECEIVABLE_V1',
        formatName: newSchemaName.trim(),
        schemaDefinition: parsedDef,
      });
      setShowNewSchemaForm(false);
      setNewSchemaVer('');
      setNewSchemaName('');
      setNewSchemaDefText('');
      setSuccessMsg('Registered new schema version (status: Pending Verification).');
      await loadOverview(selectedVersionId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register new schema version.');
    } finally {
      setSavingSchema(false);
    }
  };

  const canManage = Boolean(overview?.caller.canManageReports);
  const canApproveSchemas = Boolean(overview?.caller.canApproveSchemas);
  const activeReport = overview?.activeInspectionVersion || null;

  const filteredInvoices = useMemo(() => {
    const list = overview?.scopedInvoices || [];
    const q = search.trim().toLowerCase();
    return list.filter((inv) => {
      if (statusFilter !== 'all' && inv.computedStatus !== statusFilter) return false;
      if (customerFilter !== 'all' && (inv.dealerId || inv.customerCode) !== customerFilter) return false;
      if (q) {
        const hay = `${inv.customerName} ${inv.dealerId} ${inv.invoiceNumber} ${inv.salesPerson} ${inv.remarks}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [overview?.scopedInvoices, search, statusFilter, customerFilter]);

  const scopedTotals = useMemo(() => {
    return filteredInvoices.reduce(
      (acc, inv) => ({
        pending: acc.pending + inv.pendingAmount,
        collected: acc.collected + (inv.collectedAmount ?? 0),
        difference: acc.difference + inv.difference,
        overdue: acc.overdue + inv.overdueAmount,
      }),
      { pending: 0, collected: 0, difference: 0, overdue: 0 }
    );
  }, [filteredInvoices]);

  const unmatchedCustomerNames = useMemo(() => {
    const set = new Set<string>();
    for (const iss of overview?.issues || []) {
      if (
        !iss.resolved &&
        (iss.issueType === 'unmatched_customer' || iss.issueType === 'ambiguous_customer') &&
        iss.sourceCustomerName
      ) {
        set.add(iss.sourceCustomerName);
      }
    }
    return Array.from(set);
  }, [overview?.issues]);

  const canPublishActive = Boolean(
    activeReport &&
      canManage &&
      activeReport.publicationStatus === 'draft_validated' &&
      activeReport.unmatchedRows === 0 &&
      activeReport.duplicateInvoiceCount === 0 &&
      activeReport.invalidRowCount === 0 &&
      activeReport.reconciliationSummary?.reconciled !== false
  );

  const uniqueScopedCustomers = useMemo(() => {
    const map = new Map<string, string>();
    for (const inv of overview?.scopedInvoices || []) {
      const key = inv.dealerId || inv.customerCode;
      if (key && !map.has(key)) map.set(key, inv.customerName);
    }
    return Array.from(map.entries()).map(([code, name]) => ({ code, name }));
  }, [overview?.scopedInvoices]);

  return (
    <div className="space-y-4">
      {/* Header & Active Version Selector */}
      <div className="glass-panel rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold text-slate-900">Outstanding Report Management</h2>
            <span className="text-[11px] font-mono bg-blue-50 text-blue-800 border border-blue-200 px-2 py-0.5 rounded">
              TOTAL_RECEIVABLE_V1 JSON Contract
            </span>
          </div>
          <p className="text-xs text-slate-600">
            {canManage
              ? 'Upload, schema-validate, reconcile, map customers, publish versioned JSON reports, and manage schema revisions.'
              : 'Read-only customer outstanding ledger scoped strictly to your authorized regions and assigned customers.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {overview && overview.versions.length > 0 && (
            <select
              aria-label="Inspect report version"
              value={selectedVersionId || activeReport?.id || ''}
              onChange={(e) => void handleSelectVersion(e.target.value)}
              className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 max-w-[280px]"
            >
              {overview.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.versionNumber} ({v.publicationStatus}){v.isLatestPublished ? ' ★ LATEST' : ''} —{' '}
                  {v.sourceFileName}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadOverview(selectedVersionId || undefined)}
            className="px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-lg hover:bg-slate-50 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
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

      {successMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center justify-between gap-3">
          <span>{successMsg}</span>
          <button type="button" onClick={() => setSuccessMsg(null)} className="font-semibold underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200">
        {[
          { id: 'explorer' as const, label: 'Customer Balances & Invoices', icon: Database },
          ...(canManage
            ? [
                { id: 'upload' as const, label: 'Upload & Validate JSON', icon: Upload },
                {
                  id: 'issues_mappings' as const,
                  label: 'Unmatched & Issues',
                  icon: Link2,
                  badge: (overview?.issues?.filter((i) => !i.resolved).length || 0) || undefined,
                },
                { id: 'versions' as const, label: 'Version History', icon: History },
                { id: 'schemas' as const, label: 'JSON Schema Control', icon: FileJson },
                { id: 'audit' as const, label: 'Audit Trail', icon: ShieldCheck },
              ]
            : []),
        ].map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSection(tab.id)}
              className={`px-3 py-2 text-xs font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors ${
                active
                  ? 'border-blue-600 text-blue-800 font-semibold'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
              {'badge' in tab && tab.badge ? (
                <span className="px-1.5 py-0.2 text-[10px] font-bold bg-amber-100 text-amber-800 rounded-full">
                  {tab.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Active Report Summary Banner + Publish Action */}
      {activeReport && (
        <div className="glass-card rounded-2xl p-4 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono font-bold text-slate-900">
                Report v{activeReport.versionNumber} ({activeReport.id})
              </span>
              <span
                className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${getPubStatusClasses(
                  activeReport.publicationStatus
                )}`}
              >
                {activeReport.publicationStatus}
                {activeReport.isLatestPublished ? ' · LIVE IN PORTAL' : ''}
              </span>
              <span className="text-slate-500">
                Schema: <strong className="font-mono">{activeReport.schemaVersion}</strong>
              </span>
              {activeReport.reportPeriodLabel && (
                <span className="text-slate-600">· {activeReport.reportPeriodLabel}</span>
              )}
            </div>

            {canManage && (
              <div className="flex flex-wrap items-center gap-2">
                {activeReport.publicationStatus !== 'published' && (
                  <button
                    type="button"
                    disabled={!canPublishActive || publishingId === activeReport.id}
                    onClick={() => void handlePublish(activeReport.id)}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-40 inline-flex items-center gap-1.5"
                    title={
                      canPublishActive
                        ? 'Publish this validated report to Customer Portal'
                        : 'Resolve all unmatched customers, duplicate invoices, and reconciliation errors before publishing.'
                    }
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      {publishingId === activeReport.id ? 'Publishing...' : 'Publish to Customer Portal'}
                    </span>
                  </button>
                )}

                {activeReport.publicationStatus === 'published' && (
                  <button
                    type="button"
                    onClick={() => setWithdrawTargetId(activeReport.id)}
                    className="px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg inline-flex items-center gap-1.5"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>Withdraw Published Report</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5 text-xs">
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Scoped Pending</p>
              <p className="font-mono font-bold text-slate-900">{formatLkr(scopedTotals.pending)}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Scoped Collected</p>
              <p className="font-mono font-bold text-emerald-700">{formatLkr(scopedTotals.collected)}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Scoped Difference</p>
              <p className="font-mono font-bold text-blue-800">{formatLkr(scopedTotals.difference)}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Scoped Overdue</p>
              <p className="font-mono font-bold text-red-700">{formatLkr(scopedTotals.overdue)}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Matched / Total Rows</p>
              <p className="font-mono font-bold text-slate-900">
                {activeReport.matchedRows} / {activeReport.totalRows}
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-[11px] text-slate-500">Reconciliation</p>
              <p
                className={`font-semibold ${
                  activeReport.reconciliationSummary?.reconciled ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {activeReport.reconciliationSummary?.reconciled
                  ? 'Matched'
                  : `Variance ${formatLkr(activeReport.reconciliationSummary?.varianceAmount)}`}
              </p>
            </div>
          </div>

          {(activeReport.reconciliationSummary?.advisories || []).length > 0 && (
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 space-y-1">
              {activeReport.reconciliationSummary.advisories.map((adv, i) => (
                <div key={i} className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                  <span>{adv}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== SECTION 1: UPLOAD & VALIDATE JSON ==================== */}
      {section === 'upload' && canManage && (
        <div className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Upload Finance Total Receivable JSON</h3>
              <p className="text-xs text-slate-600">
                Validates structure against the selected JSON Schema Version, checks duplicate invoices, matches Dealer IDs, and reconciles totals prior to publishing.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <label className="text-xs font-medium text-slate-700">Schema:</label>
              <select
                value={uploadSchemaVersion}
                onChange={(e) => setUploadSchemaVersion(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {(overview?.schemas || [])
                  .filter((s) => s.status !== 'deprecated')
                  .map((s) => (
                    <option key={s.schemaVersion} value={s.schemaVersion}>
                      {s.schemaVersion} ({s.status})
                    </option>
                  ))}
              </select>
            </div>
          </div>

          <div className="border-2 border-dashed border-slate-300 rounded-2xl p-8 text-center space-y-3 bg-slate-50/60">
            <FileCheck2 className="w-10 h-10 text-blue-600 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-slate-900">Select JSON Outstanding Report (.json)</p>
              <p className="text-xs text-slate-500 max-w-lg mx-auto">
                Supports <span className="font-mono">TOTAL_RECEIVABLE_V1</span> payloads containing{' '}
                <span className="font-mono">titleBlock</span>, <span className="font-mono">dataTable.rows</span> /{' '}
                <span className="font-mono">rows</span>, <span className="font-mono">footerSummary</span>, and{' '}
                <span className="font-mono">sidePanel</span>. Invalid or incomplete reports are blocked from publishing.
              </p>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => void handleJsonFileSelected(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{uploading ? 'Validating JSON...' : 'Choose JSON File & Validate'}</span>
            </button>
          </div>
        </div>
      )}

      {/* ==================== SECTION 2: CUSTOMER BALANCES & INVOICE EXPLORER ==================== */}
      {section === 'explorer' && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search customer, Dealer ID, invoice #, sales person..."
                className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter by customer"
                value={customerFilter}
                onChange={(e) => setCustomerFilter(e.target.value)}
                className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white max-w-[240px]"
              >
                <option value="all">All Scoped Customers ({uniqueScopedCustomers.length})</option>
                {uniqueScopedCustomers.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name} ({c.code})
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Statuses</option>
                <option value="Overdue">Overdue</option>
                <option value="Current">Current</option>
                <option value="Paid">Paid</option>
                <option value="Credit Balance">Credit Balance</option>
              </select>
            </div>
          </div>

          {loading && !overview ? (
            <div className="p-8 space-y-2">
              {[1, 2, 3].map((n) => (
                <div key={n} className="h-10 rounded bg-slate-100 animate-pulse" />
              ))}
            </div>
          ) : !activeReport ? (
            <div className="p-10 text-center text-xs text-slate-500">
              No Outstanding Report has been uploaded yet.
              {canManage ? ' Switch to "Upload & Validate JSON" to import a report.' : ''}
            </div>
          ) : filteredInvoices.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">
              No outstanding invoice records match the active filters or your regional/customer scope.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600 font-semibold">
                    <th className="py-2.5 px-3 whitespace-nowrap">Month</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Customer / Dealer ID</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Match</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Inv. Number</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Inv. Date</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Delivery date</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Pending Amount</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Due Date</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Credit Days</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Sales Person</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Amount</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">Difference</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredInvoices.slice(0, 200).map((inv: OutstandingInvoiceRecord) => (
                    <tr key={inv.id} className="hover:bg-slate-50/60">
                      <td className="py-2 px-3 text-slate-500 whitespace-nowrap">{inv.monthGroupLabel || '—'}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">{inv.customerName}</div>
                        <div className="font-mono text-[10px] text-blue-700">
                          {inv.dealerId || inv.customerCode || 'UNMATCHED'}{' '}
                          {inv.regionCode ? `· ${inv.regionCode}` : ''}
                        </div>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                            inv.matchStatus === 'matched'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-red-50 text-red-700 border-red-200'
                          }`}
                        >
                          {inv.matchMethod}
                        </span>
                      </td>
                      <td className="py-2 px-3 font-mono font-semibold whitespace-nowrap">{inv.invoiceNumber}</td>
                      <td className="py-2 px-3 font-mono whitespace-nowrap">{inv.invoiceDateRaw || '—'}</td>
                      <td className="py-2 px-3 font-mono whitespace-nowrap">{inv.deliveryDateRaw || '—'}</td>
                      <td className="py-2 px-3 font-mono tabular-nums text-right whitespace-nowrap">
                        {formatLkr(inv.pendingAmount)}
                      </td>
                      <td className="py-2 px-3 font-mono whitespace-nowrap">{inv.dueDateRaw || '—'}</td>
                      <td className="py-2 px-3 font-mono text-right whitespace-nowrap">
                        {inv.creditPeriodDays !== null ? inv.creditPeriodDays : '—'}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">{inv.salesPerson || '—'}</td>
                      <td className="py-2 px-3 font-mono tabular-nums text-right whitespace-nowrap text-emerald-700">
                        {formatLkr(inv.collectedAmount)}
                      </td>
                      <td className="py-2 px-3 font-mono font-semibold tabular-nums text-right whitespace-nowrap">
                        {formatLkr(inv.difference)}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${
                            inv.computedStatus === 'Overdue'
                              ? 'bg-red-50 text-red-700 border-red-200'
                              : inv.computedStatus === 'Paid'
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : inv.computedStatus === 'Credit Balance'
                                  ? 'bg-sky-50 text-sky-800 border-sky-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {inv.computedStatus}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {filteredInvoices.length > 200 && (
                <div className="p-3 text-center text-[11px] text-slate-500 border-t border-slate-200">
                  Showing first 200 of {filteredInvoices.length} invoices. Narrow results using the Customer or Status filters.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ==================== SECTION 3: UNMATCHED CUSTOMERS & ISSUES ==================== */}
      {section === 'issues_mappings' && canManage && (
        <div className="space-y-4">
          {unmatchedCustomerNames.length > 0 && (
            <div className="glass-panel rounded-2xl p-4 space-y-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Unmatched Customer Exception Resolver</h3>
                <p className="text-xs text-slate-600">
                  Assign each unrecognized report customer name to a verified Customer Master Dealer ID. Verified mappings re-validate unpublished draft reports automatically.
                </p>
              </div>
              <div className="space-y-2.5">
                {unmatchedCustomerNames.map((srcName) => (
                  <div
                    key={srcName}
                    className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="space-y-0.5">
                      <p className="text-xs font-bold text-slate-900">{srcName}</p>
                      <p className="text-[11px] text-amber-900">
                        Not matched automatically (ambiguous or absent from Customer Master).
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={mappingSelections[srcName] || ''}
                        onChange={(e) =>
                          setMappingSelections((prev) => ({ ...prev, [srcName]: e.target.value }))
                        }
                        className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white max-w-[260px]"
                      >
                        <option value="">Select Customer Master Dealer ID...</option>
                        {(overview?.customerDirectory || []).map((c) => (
                          <option key={c.dealerId} value={c.dealerId}>
                            {c.dealerId} — {c.businessName || c.customerName} ({c.regionCode || '—'})
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        placeholder="Verification note (optional)"
                        value={mappingNotes[srcName] || ''}
                        onChange={(e) =>
                          setMappingNotes((prev) => ({ ...prev, [srcName]: e.target.value }))
                        }
                        className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                      />
                      <button
                        type="button"
                        disabled={savingMappingKey === srcName}
                        onClick={() => void handleSaveMapping(srcName)}
                        className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
                      >
                        {savingMappingKey === srcName ? 'Saving...' : 'Save Mapping & Revalidate'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">
                Validation Issues & Duplicate Invoices ({overview?.issues?.length || 0})
              </h3>
            </div>
            {(overview?.issues || []).length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No validation issues detected on the inspected report version.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                      <th className="py-2 px-3">Row</th>
                      <th className="py-2 px-3">Severity</th>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3">Invoice #</th>
                      <th className="py-2 px-3">Customer Name</th>
                      <th className="py-2 px-3">Message</th>
                      <th className="py-2 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {(overview?.issues || []).map((iss) => (
                      <tr key={iss.id} className={iss.resolved ? 'bg-slate-50/50 text-slate-500' : ''}>
                        <td className="py-2 px-3 font-mono">{iss.rowIndex || '—'}</td>
                        <td className="py-2 px-3">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase border ${
                              iss.severity === 'error'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-amber-50 text-amber-800 border-amber-200'
                            }`}
                          >
                            {iss.severity}
                          </span>
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px]">{iss.issueType}</td>
                        <td className="py-2 px-3 font-mono">{iss.invoiceNumber || '—'}</td>
                        <td className="py-2 px-3">{iss.sourceCustomerName || '—'}</td>
                        <td className="py-2 px-3">{iss.message}</td>
                        <td className="py-2 px-3">
                          {iss.resolved ? (
                            <span className="text-emerald-700 font-semibold">Resolved</span>
                          ) : (
                            <span className="text-red-700 font-semibold">Open</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-200">
              <h3 className="text-sm font-bold text-slate-900">
                Verified Customer Mappings ({overview?.mappings?.length || 0})
              </h3>
            </div>
            {(overview?.mappings || []).length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No manual customer mappings saved yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                      <th className="py-2 px-3">Report Customer Name</th>
                      <th className="py-2 px-3">Mapped Dealer ID</th>
                      <th className="py-2 px-3">Master Name</th>
                      <th className="py-2 px-3">Verified By</th>
                      <th className="py-2 px-3">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {(overview?.mappings || []).map((m) => (
                      <tr key={m.id}>
                        <td className="py-2 px-3 font-medium text-slate-900">{m.sourceCustomerName}</td>
                        <td className="py-2 px-3 font-mono text-blue-700">{m.dealerId}</td>
                        <td className="py-2 px-3">{m.customerName}</td>
                        <td className="py-2 px-3 text-slate-600">{m.verifiedByEmail}</td>
                        <td className="py-2 px-3 text-slate-500">{m.notes || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== SECTION 4: VERSION HISTORY ==================== */}
      {section === 'versions' && canManage && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200">
            <h3 className="text-sm font-bold text-slate-900">Report Upload & Publication History</h3>
          </div>
          {(overview?.versions || []).length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No report versions uploaded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                    <th className="py-2.5 px-3">Ver</th>
                    <th className="py-2.5 px-3">File Name</th>
                    <th className="py-2.5 px-3">Schema</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Rows (Match/Unmatch/Dup)</th>
                    <th className="py-2.5 px-3 text-right">Total Pending</th>
                    <th className="py-2.5 px-3">Uploaded By</th>
                    <th className="py-2.5 px-3">Published At</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {(overview?.versions || []).map((v) => (
                    <tr key={v.id} className={v.id === activeReport?.id ? 'bg-blue-50/40' : ''}>
                      <td className="py-2.5 px-3 font-mono font-bold">v{v.versionNumber}</td>
                      <td className="py-2.5 px-3">{v.sourceFileName}</td>
                      <td className="py-2.5 px-3 font-mono text-[11px]">{v.schemaVersion}</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${getPubStatusClasses(
                            v.publicationStatus
                          )}`}
                        >
                          {v.publicationStatus}
                          {v.isLatestPublished ? ' ★' : ''}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-right">
                        {v.totalRows} ({v.matchedRows}/{v.unmatchedRows}/{v.duplicateInvoiceCount})
                      </td>
                      <td className="py-2.5 px-3 font-mono text-right">{formatLkr(v.totalPendingAmount)}</td>
                      <td className="py-2.5 px-3 text-slate-600">{v.uploadedByEmail}</td>
                      <td className="py-2.5 px-3 text-slate-500">{formatDateTime(v.publishedAt)}</td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            void handleSelectVersion(v.id);
                            setSection('explorer');
                          }}
                          className="px-2.5 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ==================== SECTION 5: JSON SCHEMA VERSION CONTROL ==================== */}
      {section === 'schemas' && canManage && (
        <div className="space-y-4">
          <div className="glass-panel rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900">JSON Schema Version Control</h3>
              <p className="text-xs text-slate-600">
                Existing schemas are never overwritten automatically when new JSON files are uploaded. Only the Super User can approve or deprecate schemas.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowNewSchemaForm((s) => !s)}
              className="px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
            >
              {showNewSchemaForm ? 'Cancel New Schema' : 'Register Controlled Schema Revision'}
            </button>
          </div>

          {showNewSchemaForm && (
            <form onSubmit={handleCreateNewSchema} className="glass-panel rounded-2xl p-4 space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Schema Version Tag</label>
                  <input
                    required
                    value={newSchemaVer}
                    onChange={(e) => setNewSchemaVer(e.target.value)}
                    placeholder="e.g. TOTAL_RECEIVABLE_V1.2"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Format Name</label>
                  <input
                    required
                    value={newSchemaName}
                    onChange={(e) => setNewSchemaName(e.target.value)}
                    placeholder="Total Receivable Report (Approved Revision)"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Schema Definition JSON</label>
                <textarea
                  required
                  rows={5}
                  value={newSchemaDefText}
                  onChange={(e) => setNewSchemaDefText(e.target.value)}
                  placeholder='{"extendsSchema":"TOTAL_RECEIVABLE_V1","requiredRowFields":["dealerId","customerName","invoiceNumber","pendingAmount"]}'
                  className="w-full px-3 py-2 font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>
              <button
                type="submit"
                disabled={savingSchema}
                className="px-4 py-2 font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
              >
                {savingSchema ? 'Registering...' : 'Register Schema Revision'}
              </button>
            </form>
          )}

          {(overview?.schemas || []).map((sc) => (
            <div key={sc.id} className="glass-panel rounded-2xl p-4 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-sm text-slate-900">{sc.schemaVersion}</span>
                    <span
                      className={`px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${
                        sc.status === 'approved'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : sc.status === 'deprecated'
                            ? 'bg-red-50 text-red-700 border-red-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {sc.status}
                    </span>
                    {sc.isDefault && (
                      <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 text-[10px] font-semibold">
                        DEFAULT
                      </span>
                    )}
                  </div>
                  <p className="text-slate-600">
                    {sc.formatName} · Source: <span className="font-mono">{sc.sourceTemplate}</span> ({sc.sheetName})
                  </p>
                </div>

                {canApproveSchemas && (
                  <div className="flex flex-wrap items-center gap-2">
                    {sc.status !== 'approved' && (
                      <button
                        type="button"
                        onClick={() => void handleSchemaStatusChange(sc.schemaVersion, 'approved', false)}
                        className="px-2.5 py-1.5 font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100"
                      >
                        Approve Schema
                      </button>
                    )}
                    {!sc.isDefault && sc.status !== 'deprecated' && (
                      <button
                        type="button"
                        onClick={() => void handleSchemaStatusChange(sc.schemaVersion, sc.status, true)}
                        className="px-2.5 py-1.5 font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                      >
                        Set as Default
                      </button>
                    )}
                    {sc.status !== 'deprecated' && !sc.isDefault && (
                      <button
                        type="button"
                        onClick={() => void handleSchemaStatusChange(sc.schemaVersion, 'deprecated', false)}
                        className="px-2.5 py-1.5 font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100"
                      >
                        Deprecate
                      </button>
                    )}
                  </div>
                )}
              </div>

              {sc.compatibilityNotes.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-slate-200">
                  <p className="font-semibold text-slate-700">Schema Compatibility & Verification Advisories:</p>
                  {sc.compatibilityNotes.map((note, idx) => (
                    <div key={idx} className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-0.5">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        <span className="font-mono text-[11px]">{note.code}</span>
                      </div>
                      <p className="text-slate-700">{note.summary}</p>
                      {note.proposedCorrection && (
                        <p className="text-blue-800">
                          <strong>Handling / Proposed Correction:</strong> {note.proposedCorrection}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* ==================== SECTION 6: IMMUTABLE AUDIT TRAIL ==================== */}
      {section === 'audit' && canManage && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-200">
            <h3 className="text-sm font-bold text-slate-900">Immutable Outstanding Financial Audit Logs</h3>
          </div>
          {(overview?.auditLogs || []).length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No audit entries recorded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                    <th className="py-2 px-3">Timestamp</th>
                    <th className="py-2 px-3">Actor</th>
                    <th className="py-2 px-3">Action</th>
                    <th className="py-2 px-3">Summary</th>
                    <th className="py-2 px-3">Version / Customer</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {(overview?.auditLogs || []).map((log) => (
                    <tr key={log.id}>
                      <td className="py-2 px-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {formatDateTime(log.occurredAt)}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">{log.actorEmail}</div>
                        <div className="text-[10px] text-slate-500">{log.actorRole}</div>
                      </td>
                      <td className="py-2 px-3 font-mono text-[11px] whitespace-nowrap">{log.action}</td>
                      <td className="py-2 px-3">{log.summary}</td>
                      <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {[log.reportVersionId, log.targetCustomerCode].filter(Boolean).join(' · ') || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Withdraw Confirmation Modal */}
      {withdrawTargetId && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl max-w-md w-full p-5 space-y-4 text-xs">
            <div className="flex items-center gap-2 text-red-700 font-bold text-sm">
              <CheckCircle2 className="w-4 h-4" />
              <span>Withdraw Published Report</span>
            </div>
            <p className="text-slate-600">
              Withdrawing removes this version from Customer Portal live display and restores the previous published snapshot (if available). All audit history remains preserved.
            </p>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Withdrawal Reason *</label>
              <input
                type="text"
                value={withdrawReason}
                onChange={(e) => setWithdrawReason(e.target.value)}
                placeholder="e.g. Replaced by Finance revised receivable snapshot"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setWithdrawTargetId(null);
                  setWithdrawReason('');
                }}
                className="px-3 py-1.5 border border-slate-300 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={withdrawing || withdrawReason.trim().length < 3}
                onClick={() => void handleWithdraw()}
                className="px-3 py-1.5 font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-40"
              >
                {withdrawing ? 'Withdrawing...' : 'Confirm Withdraw'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
