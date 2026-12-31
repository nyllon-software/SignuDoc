import type { CSSProperties } from "react";

import { fitFieldTextSize } from "@/lib/field-text-fit";
import type { SigningCurrentField } from "@/lib/schemas/signing";
import { storedPrefill } from "@/lib/field-prefill/prefill";

/**
 * What the text fields hold when the page opens: the text the sender typed
 * in advance, where there is any. The signer changes or clears it like
 * anything they typed themselves, unless the field is locked.
 */
export function getPrefilledTextValues(
  fields: readonly SigningCurrentField[],
): Record<string, string> {
  return Object.fromEntries(
    fields.flatMap((field) => {
      const { prefill } = storedPrefill(field);

      return prefill === null ? [] : [[field.id, prefill] as const];
    }),
  );
}

/**
 * Whether the signer typed anything of their own. Prefilled text they have
 * not touched is the sender's, and comes back when the page is opened again.
 */
export function hasOwnTextEntry(
  fields: readonly SigningCurrentField[],
  textValues: Readonly<Record<string, string>>,
): boolean {
  return fields.some(
    (field) =>
      (textValues[field.id] ?? "").trim() !==
      (storedPrefill(field).prefill ?? ""),
  );
}

/**
 * The sender's text, which this signer signs with as it is. All of it can
 * be read: it wraps, and scrolls when the box is too small for it. A box with
 * no room for two lines has it on one, made to fit, so that no part of it is
 * out of sight. It cannot be changed, and the server takes the stored text
 * whatever the page sends.
 */
export function LockedPrefillField({
  fieldId,
  frame,
  label,
  text,
}: {
  fieldId: string;
  frame: CSSProperties;
  label: string;
  text: string;
}) {
  return (
    <div
      aria-label={`${label} (filled in by the sender, cannot be changed)`}
      aria-readonly="true"
      className="field-box absolute z-2 flex items-center-safe overflow-y-auto rounded-[0.375rem] bg-white/92 px-2 text-(--fg) ring-1 ring-(--border-strong) pointer-coarse:px-1 max-[768px]:px-1"
      data-signing-field="true"
      id={`signing-field-${fieldId}`}
      role="textbox"
      style={frame}
      tabIndex={0}
      title={text}
    >
      <span
        className="block w-full text-sm leading-5 font-semibold wrap-anywhere [@container_(max-height:39px)]:text-(length:--one-line) [@container_(max-height:39px)]:leading-none [@container_(max-height:39px)]:whitespace-nowrap"
        style={{ "--one-line": fitFieldTextSize(text, 14) } as CSSProperties}
      >
        {text}
      </span>
    </div>
  );
}
