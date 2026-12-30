import React from 'react';
import brandFlagUrl from '../assets/brand-flag.png';
import brandShipUrl from '../assets/brand-ship.png';

export interface BrandLogoProps {
  variant?: 'ship' | 'flag';
  className?: string;
}

/** ClawMinions brand emblems: theme-tinted CSS mask ship for NavDock, full-color flag PNG for AboutModal. */
export function BrandLogo({ variant = 'ship', className }: BrandLogoProps) {
  if (variant === 'flag') {
    return (
      <img
        src={brandFlagUrl}
        alt=""
        className={className ? `brand-flag-img ${className}` : 'brand-flag-img'}
        aria-hidden="true"
        draggable={false}
      />
    );
  }

  return (
    <span
      className={className ? `brand-ship-mask ${className}` : 'brand-ship-mask'}
      style={{
        WebkitMaskImage: `url("${brandShipUrl}")`,
        maskImage: `url("${brandShipUrl}")`,
      }}
      aria-hidden="true"
    />
  );
}
