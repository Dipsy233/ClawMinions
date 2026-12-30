import React from 'react';
import brandMarkUrl from '../assets/brand-mark.svg';

export interface BrandLogoProps {
  className?: string;
}

/** Theme-tinted collaboration network mark, shared by navigation and About. */
export function BrandLogo({ className }: BrandLogoProps) {
  return (
    <span
      className={className ? `brand-mark ${className}` : 'brand-mark'}
      style={{
        WebkitMaskImage: `url("${brandMarkUrl}")`,
        maskImage: `url("${brandMarkUrl}")`,
      }}
      aria-hidden="true"
    />
  );
}
