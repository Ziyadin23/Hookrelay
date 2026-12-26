'use client';

import { useState, type ReactNode } from 'react';

/**
 * Keeps the numbers on screen when asking for newer ones fails: numbers a few
 * minutes old, which say their time, help more than an error. `children` is
 * what the server sent this time; `problem` is set when that isn't numbers
 * but why there are none.
 */
export function KeepLastGood({
  problem,
  children,
}: {
  problem?: string;
  children: ReactNode;
}) {
  // The last numbers the server sent, for as long as this stays on screen.
  const [good, setGood] = useState(problem ? null : children);
  if (!problem && good !== children) setGood(children);
  const stale = problem !== undefined && good !== null;
  return (
    <>
      {/* Always there, so that a screen reader notices when it fills. */}
      <div role="status">
        {stale && <p className="hint">{`Couldn’t update: ${problem}`}</p>}
      </div>
      {stale ? good : children}
    </>
  );
}
