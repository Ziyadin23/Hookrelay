'use client';

import Link, { useLinkStatus } from 'next/link';
import type { ComponentProps } from 'react';

/**
 * A link to another page of the dashboard that shows when that page is on its
 * way: until the server has answered, which takes as long as the API does,
 * nothing else on screen changes. globals.css dims the link after a moment, so
 * a quick answer shows nothing. Without JavaScript it is a plain link.
 */
export function PageLink({ children, ...props }: ComponentProps<typeof Link>) {
  return (
    <Link {...props}>
      {children}
      <Waiting />
    </Link>
  );
}

/** `useLinkStatus` works only inside its `Link`, so this is a component. */
function Waiting() {
  const { pending } = useLinkStatus();
  return pending ? <span className="link-waiting" hidden /> : null;
}
