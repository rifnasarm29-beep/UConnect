import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import type { OrderSeries } from '../types';

interface CreateOrderMenuButtonProps {
  label?: string;
  onSelectSeries: (series: OrderSeries) => void;
  align?: 'left' | 'right';
}

export const CreateOrderMenuButton: React.FC<CreateOrderMenuButtonProps> = ({
  label = 'Create Sales Order',
  onSelectSeries,
  align = 'right',
}) => {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, []);

  const handleChoose = (series: OrderSeries) => {
    setOpen(false);
    onSelectSeries(series);
  };

  return (
    <div ref={menuRef} className="relative inline-block">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="btn-sunshine px-4 py-2 text-xs rounded-lg flex items-center gap-1.5 whitespace-nowrap shrink-0"
      >
        <Plus className="w-3.5 h-3.5" />
        <span>{label}</span>
        <ChevronDown className="w-3.5 h-3.5 ml-0.5 opacity-80" />
      </button>

      {open && (
        <div
          role="menu"
          className={`glass-panel absolute z-40 mt-1.5 w-60 rounded-xl overflow-hidden py-1 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => handleChoose('PR')}
            className="w-full text-left px-4 py-2.5 hover:bg-blue-50/70 transition-colors border-b border-slate-200/70"
          >
            <div className="text-xs font-semibold text-slate-900">PR Sales Order</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              PR series numbering &amp; PR-classified items only
            </div>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => handleChoose('NB')}
            className="w-full text-left px-4 py-2.5 hover:bg-blue-50/70 transition-colors"
          >
            <div className="text-xs font-semibold text-slate-900">NB Sales Order</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              NB series numbering &amp; NB-classified items only
            </div>
          </button>
        </div>
      )}
    </div>
  );
};
