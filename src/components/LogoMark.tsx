import React, { useState } from 'react';

/**
 * Official brand logo placement for UConnect (Ultra Aluminium Pvt Ltd).
 * Converted from the attached PDF into a crisp transparent PNG at /assets/ultra-logo.png.
 */
const CUSTOM_LOGO_SRC = '/assets/ultra-logo.png';

interface LogoMarkProps {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', { box: string; text: string; img: string }> = {
  sm: { box: 'w-12 h-10 rounded-xl', text: 'text-xs', img: 'p-1' },
  md: { box: 'w-16 h-14 rounded-2xl', text: 'text-sm', img: 'p-1.5' },
  lg: { box: 'w-20 h-16 rounded-2xl', text: 'text-base', img: 'p-1.5' },
};

export const LogoMark: React.FC<LogoMarkProps> = ({ size = 'sm', className = '' }) => {
  const [imgFailed, setImgFailed] = useState(false);
  const spec = SIZE_CLASSES[size];
  const showCustomLogo = Boolean(CUSTOM_LOGO_SRC && !imgFailed);

  return (
    <div
      data-logo-placement="uconnect-logo"
      className={`${spec.box} relative shrink-0 overflow-hidden flex items-center justify-center border border-white/90 shadow-[0_0_0_1px_rgba(57,181,74,0.22),0_6px_16px_-8px_rgba(36,129,51,0.28)] ${className}`}
      style={{
        background: showCustomLogo
          ? 'rgba(255, 255, 255, 0.92)'
          : 'linear-gradient(135deg, #248133 0%, #39b54a 60%, #00a8e1 100%)',
      }}
    >
      {showCustomLogo ? (
        <img
          src={CUSTOM_LOGO_SRC}
          alt="Ultra Aluminium — UConnect logo"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className={`w-full h-full object-contain ${spec.img}`}
        />
      ) : (
        <>
          <span
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-br from-white/35 via-transparent to-black/10 pointer-events-none"
          />
          <span
            className={`relative font-display font-bold tracking-tight text-white drop-shadow-[0_1px_1px_rgba(6,24,16,0.3)] ${spec.text}`}
          >
            UA
          </span>
        </>
      )}
    </div>
  );
};
