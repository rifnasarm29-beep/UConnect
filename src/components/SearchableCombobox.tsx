import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search, X } from 'lucide-react';

export interface ComboboxOption<T> {
  id: string;
  primaryText: string;
  secondaryText?: string;
  searchText: string;
  data: T;
}

interface SearchableComboboxProps<T> {
  options: ComboboxOption<T>[];
  valueLabel: string;
  placeholder: string;
  disabled?: boolean;
  onSelect: (option: ComboboxOption<T>) => void;
  onClear?: () => void;
  emptyMessage?: string;
  id?: string;
  onEnterRaw?: (rawValue: string, hasFilteredMatch: boolean) => boolean | void;
}

interface DropdownRect {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

export function SearchableCombobox<T>({
  options,
  valueLabel,
  placeholder,
  disabled = false,
  onSelect,
  onClear,
  emptyMessage = 'No matching records found',
  id,
  onEnterRaw,
}: SearchableComboboxProps<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(valueLabel);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const [, setUserNavigated] = useState(false);
  const [dropdownRect, setDropdownRect] = useState<DropdownRect | null>(null);
  const navRef = useRef({ highlightIndex: 0, userNavigated: false });
  const keyboardNavScrollRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const updateNav = (nextIndex: number, nextNavigated: boolean, fromKeyboard = false) => {
    navRef.current = { highlightIndex: nextIndex, userNavigated: nextNavigated };
    keyboardNavScrollRef.current = fromKeyboard;
    setHighlightIndex(nextIndex);
    setUserNavigated(nextNavigated);
  };

  useEffect(() => {
    if (!open) {
      setQuery(valueLabel);
      navRef.current.userNavigated = false;
      setUserNavigated(false);
    }
  }, [valueLabel, open]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        !(listboxRef.current && listboxRef.current.contains(target))
      ) {
        setOpen(false);
        setQuery(valueLabel);
        navRef.current.userNavigated = false;
        setUserNavigated(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [valueLabel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options.slice(0, 60);
    const tokens = q.split(/\s+/).filter(Boolean);
    const prefixMatches: ComboboxOption<T>[] = [];
    const containsMatches: ComboboxOption<T>[] = [];
    const tokenMatches: ComboboxOption<T>[] = [];
    for (const opt of options) {
      const target = opt.searchText.toLowerCase();
      const primary = opt.primaryText.toLowerCase();
      if (target.startsWith(q) || primary.startsWith(q)) {
        prefixMatches.push(opt);
      } else if (target.includes(q) || primary.includes(q)) {
        containsMatches.push(opt);
      } else if (
        tokens.length > 1 &&
        tokens.every((tok) => target.includes(tok) || primary.includes(tok))
      ) {
        tokenMatches.push(opt);
      }
    }
    return [...prefixMatches, ...containsMatches, ...tokenMatches].slice(0, 60);
  }, [options, query]);

  useEffect(() => {
    optionRefs.current.length = filtered.length;
    updateNav(0, false, false);
  }, [filtered.length, query]);

  // Keep keyboard-highlighted option visible strictly inside the listbox container (never scroll page/table)
  useEffect(() => {
    if (!open || !keyboardNavScrollRef.current) return;
    keyboardNavScrollRef.current = false;
    const safeIdx = Math.min(highlightIndex, Math.max(0, filtered.length - 1));
    const el = optionRefs.current[safeIdx];
    const box = listboxRef.current;
    if (!el || !box) return;
    const elTop = el.offsetTop;
    const elBottom = elTop + el.offsetHeight;
    if (elTop < box.scrollTop) {
      box.scrollTop = elTop;
    } else if (elBottom > box.scrollTop + box.clientHeight) {
      box.scrollTop = elBottom - box.clientHeight;
    }
  }, [highlightIndex, open, filtered.length]);

  const recomputeDropdownRect = useCallback(() => {
    const anchor = containerRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;

    const minDesiredWidth = vw >= 640 ? 400 : 280;
    const maxAllowedWidth = Math.max(240, vw - 24);
    const width = Math.min(Math.max(rect.width, minDesiredWidth), Math.min(600, maxAllowedWidth));
    const left = Math.max(12, Math.min(rect.left, vw - width - 12));

    const spaceBelow = Math.max(0, vh - rect.bottom - 12);
    const spaceAbove = Math.max(0, rect.top - 12);
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(140, Math.min(288, openAbove ? spaceAbove : spaceBelow));
    const top = openAbove ? rect.top - 4 : rect.bottom + 4;

    setDropdownRect((prev) => {
      if (
        prev &&
        Math.abs(prev.top - top) < 0.5 &&
        Math.abs(prev.left - left) < 0.5 &&
        Math.abs(prev.width - width) < 0.5 &&
        Math.abs(prev.maxHeight - maxHeight) < 0.5 &&
        prev.placement === (openAbove ? 'top' : 'bottom')
      ) {
        return prev;
      }
      return {
        top,
        left,
        width,
        maxHeight,
        placement: openAbove ? 'top' : 'bottom',
      };
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setDropdownRect(null);
      return;
    }
    recomputeDropdownRect();

    let rafId: number | null = null;
    const scheduleReposition = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        recomputeDropdownRect();
      });
    };

    window.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
    window.addEventListener('resize', scheduleReposition, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleReposition, true);
      window.removeEventListener('resize', scheduleReposition);
    };
  }, [open, recomputeDropdownRect]);

  const commitOption = (chosen: ComboboxOption<T>) => {
    onSelect(chosen);
    setQuery(chosen.primaryText);
    setOpen(false);
    updateNav(0, false, false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    const isEnterKey = e.key === 'Enter' || e.code === 'NumpadEnter';

    if (e.key === 'Tab') {
      if (open) {
        setOpen(false);
        setQuery(valueLabel);
        navRef.current.userNavigated = false;
        setUserNavigated(false);
      }
      return;
    }

    if (isEnterKey && e.nativeEvent.isComposing) {
      return;
    }

    if (!open && (e.key === 'ArrowDown' || isEnterKey)) {
      if (isEnterKey && onEnterRaw && query.trim() && query.trim() !== valueLabel) {
        e.preventDefault();
        const handled = onEnterRaw(query.trim(), false);
        if (handled) {
          setOpen(false);
          updateNav(0, false, false);
          return;
        }
      }
      e.preventDefault();
      setOpen(true);
      updateNav(0, false, true);
      return;
    }
    if (!open) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const maxIdx = Math.max(0, filtered.length - 1);
      const nextIdx = Math.min(navRef.current.highlightIndex + 1, maxIdx);
      updateNav(nextIdx, true, true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const nextIdx = Math.max(0, navRef.current.highlightIndex - 1);
      updateNav(nextIdx, true, true);
    } else if (isEnterKey) {
      e.preventDefault();
      const safeIdx = Math.min(navRef.current.highlightIndex, Math.max(0, filtered.length - 1));
      const chosen = filtered[safeIdx];
      const trimmed = query.trim();

      // If the user explicitly highlighted an option via keyboard/hover, always select it.
      if (navRef.current.userNavigated && chosen) {
        commitOption(chosen);
        return;
      }

      // Otherwise allow exact code / alias resolution first when input text is present.
      if (onEnterRaw && trimmed) {
        const handled = onEnterRaw(trimmed, filtered.length > 0);
        if (handled) {
          setOpen(false);
          updateNav(0, false, false);
          return;
        }
      }

      // Fall back to selecting the currently highlighted dropdown option.
      if (chosen) {
        commitOption(chosen);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      setQuery(valueLabel);
      updateNav(0, false, false);
    }
  };

  const activeHighlightIndex = Math.min(highlightIndex, Math.max(0, filtered.length - 1));
  const listboxId = id ? `${id}-listbox` : undefined;

  const dropdownNode =
    open && !disabled && dropdownRect && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={listboxRef}
            id={listboxId}
            role="listbox"
            style={{
              position: 'fixed',
              left: `${dropdownRect.left}px`,
              width: `${dropdownRect.width}px`,
              maxHeight: `${dropdownRect.maxHeight}px`,
              top: dropdownRect.placement === 'bottom' ? `${dropdownRect.top}px` : undefined,
              bottom:
                dropdownRect.placement === 'top'
                  ? `${(window.innerHeight || 800) - dropdownRect.top}px`
                  : undefined,
            }}
            className="z-[90] bg-white border border-slate-200 rounded-lg shadow-xl overflow-y-auto divide-y divide-slate-100"
          >
            {filtered.length === 0 ? (
              <div className="px-3.5 py-3 text-xs text-slate-500">{emptyMessage}</div>
            ) : (
              filtered.map((opt, idx) => (
                <button
                  key={opt.id}
                  id={id ? `${id}-opt-${idx}` : undefined}
                  role="option"
                  aria-selected={idx === activeHighlightIndex}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    commitOption(opt);
                  }}
                  onClick={(e) => {
                    // Support keyboard Enter/Space activation when an option button itself has focus
                    if (e.detail === 0) {
                      commitOption(opt);
                    }
                  }}
                  onMouseEnter={() => {
                    if (navRef.current.highlightIndex !== idx || !navRef.current.userNavigated) {
                      updateNav(idx, true, false);
                    }
                  }}
                  className={`w-full text-left px-3.5 py-2.5 text-xs ${
                    idx === activeHighlightIndex
                      ? 'bg-emerald-50 text-slate-900 border-l-2 border-emerald-600'
                      : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="font-medium text-slate-900 whitespace-normal break-words leading-snug">
                    {opt.primaryText}
                  </div>
                  {opt.secondaryText && (
                    <div className="text-slate-500 whitespace-normal break-words mt-0.5">
                      {opt.secondaryText}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={
            open && filtered[activeHighlightIndex] && id
              ? `${id}-opt-${activeHighlightIndex}`
              : undefined
          }
          autoComplete="off"
          disabled={disabled}
          value={query}
          placeholder={placeholder}
          onFocus={() => {
            if (!disabled) {
              setOpen(true);
              setQuery('');
              updateNav(0, false, false);
            }
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            updateNav(0, false, false);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className="w-full pl-9 pr-10 py-2.5 text-sm border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
        />
        {onClear && valueLabel && !disabled ? (
          <button
            type="button"
            aria-label="Clear selection"
            onMouseDown={(e) => {
              e.preventDefault();
              onClear();
              setQuery('');
              setOpen(false);
              updateNav(0, false, false);
            }}
            className="p-0.5 text-slate-400 hover:text-slate-700 absolute right-2.5 top-1/2 -translate-y-1/2"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        ) : (
          <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        )}
      </div>

      {dropdownNode}
    </div>
  );
}
