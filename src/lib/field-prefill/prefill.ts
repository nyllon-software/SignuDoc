// Prefilled text: what the sender typed into a text field in advance, and
// whether the signer may change it. This file runs in the browser too, so it
// only holds what needs nothing from the server.

import { toWellFormedText } from "../whole-characters.ts";

/** As long as the longest answer a signer may type into a text field. */
export const MAX_FIELD_PREFILL_LENGTH = 5000;

// Line breaks, tabs and the other control characters. A text field is one
// line on the signing page, so its prefilled text is one line too.
const CONTROL_CHARACTER = /\p{Cc}/u;
const CONTROL_CHARACTER_RUNS = /\p{Cc}+/gu;

export function hasControlCharacters(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

/**
 * What the field keeps of the text typed into the editor's "Prefilled text"
 * box: one line, without the spaces around it, or nothing when it is empty.
 */
export function tidyPrefillText(typedText: string): string | undefined {
  return (
    toWellFormedText(typedText).replace(CONTROL_CHARACTER_RUNS, " ").trim() ||
    undefined
  );
}

type PrefillableField = {
  locked?: boolean | null;
  prefill?: string | null;
  type: string;
};

/**
 * What a field's row stores of its prefilled text. Only a text field has
 * any, and only a field with prefilled text can be locked, so a field that
 * stops being either does not keep a lock no one can see.
 */
export function storedPrefill(field: PrefillableField): {
  locked: boolean;
  prefill: string | null;
} {
  const prefill = field.type === "text" ? (field.prefill ?? null) : null;

  return { locked: prefill !== null && field.locked === true, prefill };
}

/** Whether the signer of this field is shown its text and cannot change it. */
export function isLockedPrefill(field: PrefillableField): boolean {
  return storedPrefill(field).locked;
}

/**
 * A field's prefilled text and its lock, left out where there is none: what
 * the signing page, the editor and a template are given of them.
 */
export function prefillOf(field: PrefillableField): {
  locked?: true;
  prefill?: string;
} {
  const { locked, prefill } = storedPrefill(field);

  return {
    ...(locked ? { locked: true as const } : {}),
    ...(prefill === null ? {} : { prefill }),
  };
}

/** What the editor writes in a text field's box: its text, or its label. */
export function describeTextField(field: {
  label?: string;
  prefill?: string;
  type: string;
}): string | undefined {
  return field.type === "text" ? (field.prefill ?? field.label) : undefined;
}

/** How a prefilled field is named to the sender when something is wrong. */
export function describePrefilledField(field: {
  label?: string | null;
}): string {
  return field.label
    ? `The prefilled text of the field "${field.label}"`
    : "The prefilled text of a text field";
}

/**
 * Sets the prefilled text of a template's text fields by their label, for a
 * caller of the API that fills in a template for one document. A label that
 * several text fields share sets all of them. A field keeps its lock.
 * `unknownLabels` are the labels no text field has; when there are any,
 * nothing should be made from the result.
 */
export function applyPrefillByLabel<
  Field extends { label?: string; prefill?: string; type: string },
>(
  fields: readonly Field[],
  prefillByLabel: Readonly<Record<string, string>>,
): { fields: Field[]; unknownLabels: string[] } {
  const wanted = new Map(Object.entries(prefillByLabel));
  const found = new Set<string>();
  const filled = fields.map((field) => {
    if (field.type !== "text" || field.label === undefined) {
      return field;
    }

    const prefill = wanted.get(field.label);

    if (prefill === undefined) {
      return field;
    }

    found.add(field.label);

    return { ...field, prefill };
  });

  return {
    fields: filled,
    unknownLabels: [...wanted.keys()].filter((label) => !found.has(label)),
  };
}
