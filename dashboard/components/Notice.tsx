'use client';

import { useEffect, useRef } from 'react';

/**
 * What just happened, after a redirect ("Endpoint deleted."). The redirect
 * loses the focus, so this takes it: a screen reader then reads it out, and the
 * next Tab goes on from here.
 */
export function Notice({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <p ref={ref} className="notice" role="status" tabIndex={-1}>
      {children}
    </p>
  );
}
