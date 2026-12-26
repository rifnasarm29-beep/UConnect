import React, { useMemo, useRef, useState } from 'react';
import { collection, doc, serverTimestamp, writeBatch } from '../lib/awsDbClient';
import {
  AlertCircle,
  CheckCircle2,
  List,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { buildAuditPayload, createUniqueAuditLogId } from '../lib/audit';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  formatWeight,
  getCompetitorCodesForItem,
  resolveItemCodeForOrder,
  sanitizeCompanyCode,
  validateUniqueCompanyCodes,
} from '../lib/validation';
import {
  FIELD_LIMITS,
  type ItemCodeConversionRecord,
  type ItemMasterRecord,
  type ItemSeries,
  type OrderSeries,
  type UserAccount,
} from '../types';
import { SearchableCombobox, type ComboboxOption } from './SearchableCombobox';

interface ItemCodeConversionViewProps {
  conversions: ItemCodeConversionRecord[];
  conversionsLoading: boolean;
  itemsCatalog: ItemMasterRecord[];
  userProfile: UserAccount;
  isSuperAdmin: boolean;
  canManageConversions: boolean;
}

interface ConversionEntryLine {
  lineNumber: number;
  inputCode: string;
  ultraItemCode: string;
  ultraItemName: string;
  description: string;
  itemSeries: ItemSeries;
  alumexCode: string;
  swisstekCode: string;
  matchedVia: '' | 'direct' | 'alumex' | 'swisstek' | 'conversion';
  matchedCode: string;
  quantity: number;
  masterWeight: number;
  totalWeight: number;
}

function createEmptyLine(lineNumber: number): ConversionEntryLine {
  return {
    lineNumber,
    inputCode: '',
    ultraItemCode: '',
    ultraItemName: '',
    description: '',
    itemSeries: '',
    alumexCode: '',
    swisstekCode: '',
    matchedVia: '',
    matchedCode: '',
    quantity: 0,
    masterWeight: 0,
    totalWeight: 0,
  };
}

function isEntryLineBlank(line: ConversionEntryLine): boolean {
  return !line.ultraItemCode.trim() && !line.inputCode.trim() && Number(line.quantity || 0) === 0;
}

function isEntryLineCompleted(line: ConversionEntryLine): boolean {
  return Boolean(line.ultraItemCode.trim()) && Number(line.quantity) > 0;
}

function formatMatchedLabel(
  via: ConversionEntryLine['matchedVia'],
  code: string
): string | null {
  if (!via) return null;
  if (via === 'direct') return `Matched via Ultra Code: ${code}`;
  if (via === 'alumex') return `Matched via Alumex Code: ${code}`;
  if (via === 'swisstek') return `Matched via Swisstek Code: ${code}`;
  return `Matched via Conversion Code: ${code}`;
}

export const ItemCodeConversionView: React.FC<ItemCodeConversionViewProps> = ({
  conversions,
  itemsCatalog,
  userProfile,
  canManageConversions,
}) => {
  const [viewMode, setViewMode] = useState<'entry' | 'directory'>('entry');

  // --- Conversion Entry State (Mirrors New Sales Order) ---
  const [seriesFilter, setSeriesFilter] = useState<'ALL' | OrderSeries>('ALL');
  const [lines, setLines] = useState<ConversionEntryLine[]>([createEmptyLine(1)]);
  const [lineFeedback, setLineFeedback] = useState<
    Record<number, { type: 'matched' | 'error'; message: string }>
  >({});
  const quantityRefs = useRef<Record<number, HTMLInputElement | null>>({});

  // --- Directory State ---
  const [dirSearch, setDirSearch] = useState('');
  const [dirFilter, setDirFilter] = useState<'all' | 'mapped' | 'unmapped' | 'inactive'>('all');
  const [editingItem, setEditingItem] = useState<ItemMasterRecord | null>(null);
  const [editAlumex, setEditAlumex] = useState('');
  const [editSwisstek, setEditSwisstek] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingCodes, setSavingCodes] = useState(false);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Build searchable options across Ultra, Alumex, and Swisstek codes
  const searchOptions = useMemo<
    ComboboxOption<{
      item: ItemMasterRecord;
      matchedVia: 'direct' | 'alumex' | 'swisstek' | 'conversion';
      matchedCode: string;
    }>[]
  >(() => {
    const filtered = itemsCatalog.filter((i) => {
      if (!i.isActive) return false;
      if (seriesFilter !== 'ALL' && i.itemSeries !== seriesFilter) return false;
      return true;
    });

    return filtered.map((item) => {
      const displayName = item.itemName || item.description;
      const compCodes = getCompetitorCodesForItem(item.itemCode, item, conversions);
      const codeParts = [
        `Ultra: ${item.itemCode}`,
        ...compCodes.map((c) => `${c.label}: ${c.code}`),
      ];
      const compSearchText = compCodes.map((c) => c.code).join(' ');

      return {
        id: item.itemCode,
        primaryText: `${item.itemCode} — ${displayName}`,
        secondaryText: `${codeParts.join(' · ')} · ${item.itemSeries || 'Unclassified'} · ${item.unitWeight.toFixed(3)} ${item.unitOfMeasurement || item.weightUnit}`,
        searchText: `${item.itemCode} ${compSearchText} ${displayName} ${item.description}`,
        data: {
          item,
          matchedVia: 'direct' as const,
          matchedCode: item.itemCode,
        },
      };
    });
  }, [itemsCatalog, conversions, seriesFilter]);

  const kpis = useMemo(() => {
    const totalItems = itemsCatalog.length;
    const withAlumex = itemsCatalog.filter((i) => Boolean(i.alumexCode?.trim())).length;
    const withSwisstek = itemsCatalog.filter((i) => Boolean(i.swisstekCode?.trim())).length;
    const bothMapped = itemsCatalog.filter(
      (i) => Boolean(i.alumexCode?.trim()) && Boolean(i.swisstekCode?.trim())
    ).length;
    return { totalItems, withAlumex, withSwisstek, bothMapped };
  }, [itemsCatalog]);

  const totals = useMemo(() => {
    const matchedLines = lines.filter((l) => Boolean(l.ultraItemCode));
    const completedLines = lines.filter((l) => isEntryLineCompleted(l));
    const totalQty = completedLines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
    const totalWeight = completedLines.reduce((s, l) => s + (Number(l.totalWeight) || 0), 0);
    return {
      matchedCount: matchedLines.length,
      completedCount: completedLines.length,
      totalQty,
      totalWeight,
    };
  }, [lines]);

  const focusQuantityForLine = (lineNumber: number) => {
    window.setTimeout(() => {
      const el = quantityRefs.current[lineNumber];
      if (el) {
        el.focus();
        el.select();
      }
    }, 20);
  };

  const maybeAppendAutoLine = (
    draft: ConversionEntryLine[],
    editedIdx: number
  ): ConversionEntryLine[] => {
    const isLast = editedIdx === draft.length - 1;
    if (
      isLast &&
      draft[editedIdx]?.ultraItemCode &&
      draft.length < FIELD_LIMITS.maxLineItems
    ) {
      return [...draft, createEmptyLine(draft.length + 1)];
    }
    return draft;
  };

  const applyResolvedItem = (
    lineIdx: number,
    item: ItemMasterRecord,
    matchedVia: 'direct' | 'alumex' | 'swisstek' | 'conversion',
    matchedCode: string
  ) => {
    const lineNum = lines[lineIdx]?.lineNumber;
    const displayName = item.itemName || item.description;

    setLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      const qty = Math.max(0, Number(current.quantity || 0));
      const masterWeight = Math.max(0, Number(Number(item.unitWeight || 0).toFixed(4)));
      next[lineIdx] = {
        ...current,
        inputCode: matchedCode,
        ultraItemCode: item.itemCode,
        ultraItemName: displayName,
        description: item.description,
        itemSeries: item.itemSeries || '',
        alumexCode: item.alumexCode || '',
        swisstekCode: item.swisstekCode || '',
        matchedVia,
        matchedCode,
        masterWeight,
        totalWeight: Number((qty * masterWeight).toFixed(3)),
      };
      return maybeAppendAutoLine(next, lineIdx);
    });

    if (lineNum !== undefined) {
      const label = formatMatchedLabel(matchedVia, matchedCode);
      setLineFeedback((prev) => ({
        ...prev,
        [lineNum]: {
          type: 'matched',
          message: label || `Matched ${item.itemCode}`,
        },
      }));
      focusQuantityForLine(lineNum);
    }
  };

  const handleEnterCode = (
    lineIdx: number,
    rawValue: string,
    hasFilteredMatch = false
  ): boolean => {
    const lineNum = lines[lineIdx]?.lineNumber;
    if (lineNum === undefined) return false;

    const result = resolveItemCodeForOrder({
      rawInput: rawValue,
      orderSeries: seriesFilter,
      itemsCatalog,
      conversionsCatalog: conversions,
    });

    if (!result.ok) {
      if (hasFilteredMatch) {
        return false;
      }
      setLineFeedback((prev) => ({
        ...prev,
        [lineNum]: { type: 'error', message: result.error },
      }));
      return true;
    }

    applyResolvedItem(
      lineIdx,
      result.item,
      result.matchedVia,
      result.matchedCode || result.item.itemCode
    );
    return true;
  };

  const handleUpdateQuantity = (lineIdx: number, val: number) => {
    const safeVal = Number.isFinite(val) ? Math.max(0, val) : 0;
    setLines((prev) => {
      const next = [...prev];
      const current = next[lineIdx];
      next[lineIdx] = {
        ...current,
        quantity: safeVal,
        totalWeight: Number((safeVal * current.masterWeight).toFixed(3)),
      };
      return maybeAppendAutoLine(next, lineIdx);
    });
  };

  const handleAddLine = () => {
    setLines((prev) => {
      if (prev.length >= FIELD_LIMITS.maxLineItems) return prev;
      return [...prev, createEmptyLine(prev.length + 1)];
    });
  };

  const handleRemoveLine = (lineIdx: number) => {
    setLines((prev) => {
      if (prev.length <= 1) return [createEmptyLine(1)];
      const filtered = prev.filter((_, idx) => idx !== lineIdx);
      return filtered.map((l, idx) => ({ ...l, lineNumber: idx + 1 }));
    });
  };

  const handleClearLine = (lineIdx: number) => {
    const lineNum = lines[lineIdx]?.lineNumber;
    setLines((prev) => {
      const next = [...prev];
      next[lineIdx] = createEmptyLine(next[lineIdx].lineNumber);
      return next;
    });
    if (lineNum !== undefined) {
      setLineFeedback((prev) => {
        const copy = { ...prev };
        delete copy[lineNum];
        return copy;
      });
    }
  };

  const handleResetAllLines = () => {
    setLines([createEmptyLine(1)]);
    setLineFeedback({});
  };

  // --- Directory Filters & Quick Code Edit ---
  const filteredDirectory = useMemo(() => {
    const q = dirSearch.trim().toLowerCase();
    return itemsCatalog.filter((item) => {
      if (dirFilter === 'mapped' && !item.alumexCode && !item.swisstekCode) return false;
      if (dirFilter === 'unmapped' && (item.alumexCode || item.swisstekCode)) return false;
      if (dirFilter === 'inactive' && item.isActive) return false;
      if (!q) return true;
      return (
        item.itemCode.toLowerCase().includes(q) ||
        (item.itemName || '').toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        (item.alumexCode || '').toLowerCase().includes(q) ||
        (item.swisstekCode || '').toLowerCase().includes(q)
      );
    });
  }, [itemsCatalog, dirSearch, dirFilter]);

  const openEditCodesModal = (item: ItemMasterRecord) => {
    setEditingItem(item);
    setEditAlumex(item.alumexCode || '');
    setEditSwisstek(item.swisstekCode || '');
    setEditError(null);
  };

  const handleSaveCompanyCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem || !canManageConversions) return;

    const cleanAlumex = sanitizeCompanyCode(editAlumex);
    const cleanSwisstek = sanitizeCompanyCode(editSwisstek);

    const uniqueErr = validateUniqueCompanyCodes(
      {
        itemCode: editingItem.itemCode,
        alumexCode: cleanAlumex,
        swisstekCode: cleanSwisstek,
      },
      itemsCatalog
    );
    if (uniqueErr) {
      setEditError(uniqueErr);
      return;
    }

    setSavingCodes(true);
    setEditError(null);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'itemMaster', editingItem.id), {
        alumexCode: cleanAlumex,
        swisstekCode: cleanSwisstek,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'auditLogs'), createUniqueAuditLogId()),
        buildAuditPayload({
          actorUid: userProfile.uid,
          actorEmail: userProfile.email,
          actorName: userProfile.displayName,
          action: 'ITEM_UPDATED',
          targetType: 'item',
          targetId: editingItem.id,
          fieldModified: 'Alumex / Swisstek Codes',
          previousValue: `A: ${editingItem.alumexCode || '—'} | S: ${editingItem.swisstekCode || '—'}`,
          updatedValue: `A: ${cleanAlumex || '—'} | S: ${cleanSwisstek || '—'}`,
          summary: `Updated company matching codes on ${editingItem.itemCode}`,
        })
      );
      await batch.commit();

      setBannerSuccess(`Updated Alumex & Swisstek codes for "${editingItem.itemCode}".`);
      setEditingItem(null);
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `itemMaster/${editingItem.id}`);
      } catch (wrapped) {
        setEditError(
          wrapped instanceof Error ? wrapped.message : 'Unable to update company codes.'
        );
      }
    } finally {
      setSavingCodes(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Ultra Item Master Records</p>
          <p className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {kpis.totalItems}
          </p>
          <p className="text-xs text-slate-500">Single source of truth</p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Alumex Codes Linked</p>
          <p className="text-2xl font-bold text-blue-700 font-mono tabular-nums">
            {kpis.withAlumex}
          </p>
          <p className="text-xs text-slate-500">Unique 1-to-1 Ultra mapping</p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Swisstek Codes Linked</p>
          <p className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
            {kpis.withSwisstek}
          </p>
          <p className="text-xs text-slate-500">Unique 1-to-1 Ultra mapping</p>
        </div>

        <div className="glass-card rounded-2xl p-5 space-y-1">
          <p className="text-xs font-medium text-slate-500">Full 3-Company Mapped</p>
          <p className="text-2xl font-bold text-emerald-800 font-mono tabular-nums">
            {kpis.bothMapped}
          </p>
          <p className="text-xs text-slate-500">Ultra + Alumex + Swisstek</p>
        </div>
      </div>

      {bannerSuccess && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-xs text-emerald-900">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{bannerSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerSuccess(null)}
            className="text-emerald-800 hover:text-emerald-950 font-medium"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
          <button
            type="button"
            onClick={() => setViewMode('entry')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors ${
              viewMode === 'entry'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Item Code Conversion Entry
          </button>
          <button
            type="button"
            onClick={() => setViewMode('directory')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors flex items-center gap-1.5 ${
              viewMode === 'directory'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <List className="w-3.5 h-3.5" />
            <span>3-Company Code Directory</span>
          </button>
        </div>
      </div>

      {viewMode === 'entry' ? (
        /* Sales-Order-Style Conversion Workspace */
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Multi-Company Item Code Conversion
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Enter an <span className="font-semibold text-slate-700">Ultra Aluminium</span>,{' '}
                <span className="font-semibold text-slate-700">Alumex</span>, or{' '}
                <span className="font-semibold text-slate-700">Swisstek</span> item code and press{' '}
                <kbd className="px-1 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-300 rounded">
                  Enter
                </kbd>{' '}
                to retrieve the standard Ultra Aluminium item record.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter conversion series"
                value={seriesFilter}
                onChange={(e) => setSeriesFilter(e.target.value as 'ALL' | OrderSeries)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="ALL">All Series (PR & NB)</option>
                <option value="PR">PR Series Only</option>
                <option value="NB">NB Series Only</option>
              </select>

              <button
                type="button"
                onClick={handleResetAllLines}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Clear All</span>
              </button>

              <button
                type="button"
                onClick={handleAddLine}
                disabled={lines.length >= FIELD_LIMITS.maxLineItems}
                className="px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40 flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Item Line</span>
              </button>
            </div>
          </div>

          <div className="p-6 space-y-5">
            <div className="border border-slate-200 rounded-lg overflow-visible">
              <div className="overflow-x-auto lg:overflow-x-visible overflow-y-visible">
                <table className="w-full min-w-[740px] lg:min-w-0 text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-2 w-9 text-right whitespace-nowrap">#</th>
                      <th className="py-2.5 px-2 w-[30%] xl:min-w-[220px]">
                        Enter Code (Ultra / Alumex / Swisstek)
                      </th>
                      <th className="py-2.5 px-2 w-[16%] whitespace-nowrap">
                        Ultra Item Code
                      </th>
                      <th className="py-2.5 px-2 w-[24%]">Ultra Item Name</th>
                      <th className="py-2.5 px-1.5 w-14 text-center whitespace-nowrap">Series</th>
                      <th className="py-2.5 px-2 w-24 text-right whitespace-nowrap">Quantity</th>
                      <th className="py-2.5 px-2 w-28 lg:w-32 text-right whitespace-nowrap">
                        Item Weight (kg)
                      </th>
                      <th className="py-2.5 px-1.5 w-9"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {lines.map((line, idx) => {
                      const feedback = lineFeedback[line.lineNumber];
                      const blank = isEntryLineBlank(line);
                      return (
                        <tr
                          key={line.lineNumber}
                          className={`align-top transition-colors ${
                            feedback?.type === 'error'
                              ? 'bg-red-50/40'
                              : !blank && !line.ultraItemCode
                                ? 'bg-amber-50/40'
                                : 'hover:bg-slate-50/50'
                          }`}
                        >
                          <td className="py-3.5 px-3 text-right font-mono text-xs text-slate-500 tabular-nums pt-5">
                            {line.lineNumber}
                          </td>

                          <td className="py-3 px-3 space-y-1">
                            <SearchableCombobox
                              options={searchOptions}
                              valueLabel={line.ultraItemCode || ''}
                              placeholder="Ultra, Alumex, or Swisstek code..."
                              onSelect={(opt) =>
                                applyResolvedItem(
                                  idx,
                                  opt.data.item,
                                  opt.data.matchedVia,
                                  opt.data.matchedCode
                                )
                              }
                              onEnterRaw={(raw, hasFilteredMatch) =>
                                handleEnterCode(idx, raw, hasFilteredMatch)
                              }
                              onClear={() => handleClearLine(idx)}
                              emptyMessage="No direct match — press Enter to resolve Ultra, Alumex, or Swisstek code."
                            />
                            {feedback && (
                              <p
                                className={`text-[11px] font-medium leading-snug ${
                                  feedback.type === 'error'
                                    ? 'text-red-700'
                                    : 'text-emerald-700'
                                }`}
                              >
                                {feedback.message}
                              </p>
                            )}
                          </td>

                          <td className="py-3.5 px-3 font-mono text-xs font-semibold text-slate-900 pt-4 whitespace-nowrap">
                            {line.ultraItemCode || (
                              <span className="text-slate-400 font-sans font-normal">—</span>
                            )}
                          </td>

                          <td className="py-3.5 px-3 text-xs text-slate-800 whitespace-normal break-words leading-snug pt-4">
                            {line.ultraItemName ? (
                              <div className="space-y-0.5">
                                <div className="font-medium text-slate-900">
                                  {line.ultraItemName}
                                </div>
                                {(() => {
                                  const compCodes = getCompetitorCodesForItem(
                                    line.ultraItemCode,
                                    {
                                      alumexCode: line.alumexCode,
                                      swisstekCode: line.swisstekCode,
                                    },
                                    conversions
                                  );
                                  if (compCodes.length === 0) return null;
                                  return (
                                    <div className="text-[11px] font-mono text-slate-500 flex flex-wrap gap-x-2.5 gap-y-0.5">
                                      {compCodes.map((entry) => (
                                        <span key={`${entry.label}-${entry.code}`}>
                                          <span className="text-slate-400 font-sans font-medium">
                                            {entry.label}:
                                          </span>{' '}
                                          {entry.code}
                                        </span>
                                      ))}
                                    </div>
                                  );
                                })()}
                              </div>
                            ) : (
                              <span className="text-slate-400">
                                Enter any company code to look up...
                              </span>
                            )}
                          </td>

                          <td className="py-3.5 px-3 text-center pt-4 whitespace-nowrap">
                            {line.itemSeries ? (
                              <span className="inline-flex px-2 py-0.5 text-[11px] font-mono font-semibold bg-slate-100 text-slate-800 border border-slate-300 rounded">
                                {line.itemSeries}
                              </span>
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </td>

                          <td className="py-3 px-3">
                            <input
                              ref={(el) => {
                                quantityRefs.current[line.lineNumber] = el;
                              }}
                              type="number"
                              min={0}
                              step="any"
                              max={FIELD_LIMITS.quantityMax}
                              placeholder="0"
                              value={line.quantity > 0 ? line.quantity : ''}
                              onChange={(e) =>
                                handleUpdateQuantity(
                                  idx,
                                  e.target.value === '' ? 0 : Number(e.target.value)
                                )
                              }
                              className="w-full px-3 py-2.5 text-sm text-right font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                            />
                          </td>

                          <td className="py-3.5 px-3 text-right font-mono tabular-nums pt-4 whitespace-nowrap">
                            <div className="text-sm font-medium text-slate-900">
                              {line.totalWeight.toFixed(3)} kg
                            </div>
                            <div className="text-[11px] text-slate-500">
                              Unit: {line.masterWeight.toFixed(3)} kg
                            </div>
                          </td>

                          <td className="py-3.5 px-2 text-center pt-4">
                            <button
                              type="button"
                              disabled={lines.length <= 1 && blank}
                              onClick={() => handleRemoveLine(idx)}
                              title="Remove line"
                              className="p-1.5 text-slate-400 hover:text-red-700 disabled:opacity-30"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Summary Strip (Matches Sales Order Summary) */}
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 sm:p-5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Matched Ultra Items</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {totals.matchedCount}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Total Quantity</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {totals.totalQty.toLocaleString()}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-1">
                  <p className="text-slate-500">Total Item Weight</p>
                  <p className="text-base font-semibold font-mono text-slate-900 tabular-nums">
                    {formatWeight(totals.totalWeight)}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* 3-Company Code Reference Directory (Single Item Master Source) */
        <div className="glass-panel rounded-2xl">
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5 flex-1">
              <div className="relative flex-1 min-w-0 w-full sm:min-w-[200px] sm:max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={dirSearch}
                  onChange={(e) => setDirSearch(e.target.value)}
                  placeholder="Search Ultra, Alumex, or Swisstek code..."
                  className="w-full pl-9 pr-3.5 py-2 text-xs sm:text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <select
                aria-label="Filter directory"
                value={dirFilter}
                onChange={(e) =>
                  setDirFilter(e.target.value as 'all' | 'mapped' | 'unmapped' | 'inactive')
                }
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="all">All Items ({itemsCatalog.length})</option>
                <option value="mapped">Mapped (Alumex or Swisstek)</option>
                <option value="unmapped">Not Yet Mapped</option>
                <option value="inactive">Inactive Items</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto lg:overflow-x-hidden">
            <table className="w-full lg:table-fixed text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-medium">
                  <th className="py-2.5 px-3 whitespace-nowrap">Ultra Item Code</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Ultra Item Name</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Series</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Alumex Code</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Swisstek Code</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Status</th>
                  {canManageConversions && (
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Edit Codes</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredDirectory.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-2 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {item.itemCode}
                    </td>
                    <td className="py-2 px-3 text-slate-800 max-w-[300px] truncate" title={item.itemName || item.description}>
                      {item.itemName || item.description}
                    </td>
                    <td className="py-2 px-3 font-mono whitespace-nowrap">
                      {item.itemSeries || <span className="text-amber-700">Unclassified</span>}
                    </td>
                    <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                      {item.alumexCode || <span className="text-slate-300">—</span>}
                    </td>
                    <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                      {item.swisstekCode || <span className="text-slate-300">—</span>}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span
                        className={
                          item.isActive ? 'text-emerald-700 font-medium' : 'text-slate-500'
                        }
                      >
                        {item.isActive ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    {canManageConversions && (
                      <td className="py-2 px-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openEditCodesModal(item)}
                          title="Edit Alumex / Swisstek Codes"
                          className="p-1 text-slate-500 hover:text-slate-900 rounded-md"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Quick Edit Alumex / Swisstek Codes Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-lg rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[calc(var(--app-vh,100dvh)-2rem)]">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Edit Company Matching Codes
                </h2>
                <p className="text-xs font-mono text-slate-500 mt-0.5">
                  {editingItem.itemCode} — {editingItem.itemName || editingItem.description}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveCompanyCodes(e)} className="p-6 space-y-4">
              {editError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{editError}</span>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700">
                  Ultra Aluminium Item Code (Primary)
                </label>
                <input
                  type="text"
                  readOnly
                  value={editingItem.itemCode}
                  className="w-full px-3 py-2 text-sm font-mono bg-slate-50 text-slate-700 border border-slate-300 rounded-lg"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="edit-alumex-code"
                  className="block text-xs font-medium text-slate-700"
                >
                  Alumex Code (Optional)
                </label>
                <input
                  id="edit-alumex-code"
                  type="text"
                  maxLength={60}
                  value={editAlumex}
                  onChange={(e) => setEditAlumex(e.target.value.toUpperCase())}
                  onBlur={(e) => setEditAlumex(sanitizeCompanyCode(e.target.value))}
                  placeholder="e.g. 80S-2001 BLK 21 NB"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="edit-swisstek-code"
                  className="block text-xs font-medium text-slate-700"
                >
                  Swisstek Code (Optional)
                </label>
                <input
                  id="edit-swisstek-code"
                  type="text"
                  maxLength={60}
                  value={editSwisstek}
                  onChange={(e) => setEditSwisstek(e.target.value.toUpperCase())}
                  onBlur={(e) => setEditSwisstek(sanitizeCompanyCode(e.target.value))}
                  placeholder="e.g. SW-8012 BLK 21 NB"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingItem(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingCodes}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  {savingCodes ? 'Saving...' : 'Save Codes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
