/**
 * Lets a wide table scroll sideways inside its own box instead of pushing the
 * whole page wider on a narrow screen (WCAG 1.4.10). A scrollable region has to
 * be reachable by keyboard, hence tabIndex and a name (2.1.1).
 */
export function TableScroll({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="table-scroll" role="region" aria-label={label} tabIndex={0}>
      {children}
    </div>
  );
}
