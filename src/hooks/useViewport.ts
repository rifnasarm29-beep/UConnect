import React, { createContext, useContext, useEffect, useState } from 'react';

export type ViewportMode = 'mobile' | 'tablet-portrait' | 'tablet-landscape' | 'desktop';

export interface ViewportInfo {
  width: number;
  height: number;
  mode: ViewportMode;
  isMobile: boolean;
  isTabletPortrait: boolean;
  isTabletLandscape: boolean;
  isDesktop: boolean;
  isPortrait: boolean;
  isLandscape: boolean;
  /** Number of rows covering ~2x visible window height for WhatsApp-style initial lazy load */
  initialBatchSize: number;
  /** Incremental batch size loaded automatically as user scrolls */
  pageBatchSize: number;
}

function computeViewport(width: number, height: number): ViewportInfo {
  const safeW = Math.max(320, width || 1280);
  const safeH = Math.max(360, height || 800);
  const isLandscape = safeW >= safeH;
  const isPortrait = !isLandscape;

  let mode: ViewportMode;
  if (safeW < 640) {
    mode = 'mobile';
  } else if (safeW < 1024 && isPortrait) {
    mode = 'tablet-portrait';
  } else if (safeW < 1024 && isLandscape) {
    // Small landscape tablets / wide phones behave like compact tablet landscape
    mode = 'tablet-landscape';
  } else if (safeW >= 1024 && (safeW < 1368 && (safeH <= 900 || safeW < 1280))) {
    // Typical iPad / Android tablet landscape (1024x768, 1180x820, 1280x800, 1366x768)
    mode = 'tablet-landscape';
  } else {
    mode = 'desktop';
  }

  // Reserve approximate chrome height (sticky header + KPI cards + filter toolbar)
  const chromeHeight = mode === 'mobile' ? 280 : mode === 'tablet-landscape' ? 205 : 230;
  const usableHeight = Math.max(320, safeH - chromeHeight);
  // Estimated rendered height per data row by mode
  const rowHeight = mode === 'mobile' ? 68 : mode === 'tablet-landscape' ? 40 : 44;

  // Initial load ≈ 2x visible viewport height (WhatsApp-style eager buffer)
  const initialBatchSize = Math.max(18, Math.min(80, Math.ceil((usableHeight * 2) / rowHeight)));
  // Subsequent scroll batch ≈ 1x visible viewport height
  const pageBatchSize = Math.max(14, Math.min(50, Math.ceil(usableHeight / rowHeight)));

  return {
    width: safeW,
    height: safeH,
    mode,
    isMobile: mode === 'mobile',
    isTabletPortrait: mode === 'tablet-portrait',
    isTabletLandscape: mode === 'tablet-landscape',
    isDesktop: mode === 'desktop',
    isPortrait,
    isLandscape,
    initialBatchSize,
    pageBatchSize,
  };
}

function readWindowSize(): { width: number; height: number } {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800 };
  }
  const vv = window.visualViewport;
  return {
    width: Math.round(vv?.width || window.innerWidth || document.documentElement.clientWidth || 1280),
    height: Math.round(vv?.height || window.innerHeight || document.documentElement.clientHeight || 800),
  };
}

function applyRootViewportVars(info: ViewportInfo) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.viewportMode = info.mode;
  root.dataset.orientation = info.isLandscape ? 'landscape' : 'portrait';
  root.style.setProperty('--app-vw', `${info.width}px`);
  root.style.setProperty('--app-vh', `${info.height}px`);
}

const DEFAULT_VIEWPORT = computeViewport(1280, 800);
const ViewportContext = createContext<ViewportInfo>(DEFAULT_VIEWPORT);

export const ViewportProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [viewport, setViewport] = useState<ViewportInfo>(() => {
    const { width, height } = readWindowSize();
    const info = computeViewport(width, height);
    applyRootViewportVars(info);
    return info;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let rafId: number | null = null;
    let orientationTimer: number | null = null;

    const update = () => {
      rafId = null;
      const { width, height } = readWindowSize();
      const next = computeViewport(width, height);
      applyRootViewportVars(next);
      setViewport((prev) => {
        if (
          prev.width === next.width &&
          prev.height === next.height &&
          prev.mode === next.mode &&
          prev.isLandscape === next.isLandscape
        ) {
          return prev;
        }
        return next;
      });
    };

    const scheduleUpdate = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(update);
    };

    const onOrientationChange = () => {
      scheduleUpdate();
      // iOS/Android often finalize visualViewport dimensions 120-260ms after rotating
      if (orientationTimer !== null) window.clearTimeout(orientationTimer);
      orientationTimer = window.setTimeout(scheduleUpdate, 180);
    };

    update();
    window.addEventListener('resize', scheduleUpdate, { passive: true });
    window.addEventListener('orientationchange', onOrientationChange, { passive: true });
    window.visualViewport?.addEventListener('resize', scheduleUpdate, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (orientationTimer !== null) window.clearTimeout(orientationTimer);
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('orientationchange', onOrientationChange);
      window.visualViewport?.removeEventListener('resize', scheduleUpdate);
    };
  }, []);

  return React.createElement(ViewportContext.Provider, { value: viewport }, children);
};

export function useViewport(): ViewportInfo {
  return useContext(ViewportContext);
}
