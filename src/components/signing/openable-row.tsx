import type { ReactNode } from "react";

/**
 * A row of the list of fields that opens its field when tapped, for a
 * signature or initials: their boxes on the page can be too small to hit on
 * a phone. Without onOpen the row is as it was.
 */
export function OpenableRow({
  children,
  label,
  onOpen,
}: {
  children: ReactNode;
  label: string;
  onOpen?: () => void;
}) {
  if (!onOpen) {
    return children;
  }

  return (
    <div className="relative">
      {children}
      <button
        aria-label={label}
        className="absolute inset-0 cursor-pointer rounded-xl"
        onClick={onOpen}
        type="button"
      />
    </div>
  );
}
