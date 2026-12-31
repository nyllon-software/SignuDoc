"use client";

import { useId, useState } from "react";

import { labelTextToShow } from "@/lib/field-choices";
import { toWellFormedText } from "@/lib/whole-characters";
import {
  isLockedPrefill,
  MAX_FIELD_PREFILL_LENGTH,
  tidyPrefillText,
} from "@/lib/field-prefill/prefill";

// As long as a field's label may be (fieldPlacementSchema).
const MAX_FIELD_LABEL_LENGTH = 120;

export type PrefillPatch = {
  label?: string;
  locked?: boolean;
  prefill?: string;
};

/**
 * What the editor asks about a text field: its label, the text the sender
 * fills in, and whether the signer may change it. Keyed by field, like the
 * editor it is in, so what is being typed starts again for each one.
 */
export function PrefillSettings({
  field,
  onChange,
}: {
  field: PrefillPatch & { type: string };
  onChange: (patch: PrefillPatch) => void;
}) {
  // Kept as typed, like the editor's other boxes: the field holds the tidied
  // text, and the editor is on the page twice, so each box shows its own
  // text only while that still stands for the saved value.
  const [labelDraft, setLabelDraft] = useState(field.label ?? "");
  const [prefillDraft, setPrefillDraft] = useState(field.prefill ?? "");
  const editorId = useId();
  const labelId = `${editorId}-label`;
  const prefillId = `${editorId}-prefill`;

  return (
    <>
      <div>
        <label
          className="block px-1 text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={labelId}
        >
          Label
        </label>
        <input
          aria-describedby={`${labelId}-help`}
          className="field-input mt-2"
          id={labelId}
          maxLength={MAX_FIELD_LABEL_LENGTH}
          onChange={(event) => {
            setLabelDraft(event.target.value);
            onChange({
              label: toWellFormedText(event.target.value).trim() || undefined,
            });
          }}
          placeholder="Company name"
          value={labelTextToShow(labelDraft, field.label)}
        />
        <p
          className="mt-1.5 px-1 text-xs leading-5 text-(--tertiary)"
          id={`${labelId}-help`}
        >
          What goes in this field. The signer sees it in the empty box.
        </p>
      </div>
      <div>
        <label
          className="block px-1 text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={prefillId}
        >
          Prefilled text
        </label>
        <input
          aria-describedby={`${prefillId}-help`}
          className="field-input mt-2"
          id={prefillId}
          maxLength={MAX_FIELD_PREFILL_LENGTH}
          onChange={(event) => {
            const prefill = tidyPrefillText(event.target.value);

            setPrefillDraft(event.target.value);
            // A field with no text left in it has nothing to lock.
            onChange(
              prefill === undefined ? { locked: false, prefill } : { prefill },
            );
          }}
          value={labelTextToShow(prefillDraft, field.prefill)}
        />
        <label
          className={`mt-2.5 flex items-center gap-2 px-1 text-[0.8125rem] font-semibold ${
            field.prefill ? "text-(--secondary)" : "text-(--tertiary)"
          }`}
        >
          <input
            checked={isLockedPrefill(field)}
            className="size-4 shrink-0 cursor-pointer accent-(--accent) disabled:cursor-not-allowed"
            disabled={!field.prefill}
            onChange={(event) => onChange({ locked: event.target.checked })}
            type="checkbox"
          />
          The signer can&apos;t change it
        </label>
        <p
          className="mt-1.5 px-1 text-xs leading-5 text-(--tertiary)"
          id={`${prefillId}-help`}
        >
          {!field.prefill
            ? "Leave empty for the signer to fill in."
            : isLockedPrefill(field)
              ? "The signer sees this text and signs with it as it is."
              : "The field starts with this text. The signer can change it."}
        </p>
      </div>
    </>
  );
}
