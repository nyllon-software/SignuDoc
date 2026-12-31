import { storedPrefill } from "./prefill.ts";

/**
 * What a signature records of one field the sender had filled in: which
 * field, whether the signer could change it, and whether they did. The text
 * itself is on the document and is not repeated in the audit trail.
 */
export type SignedPrefill = {
  changed: boolean;
  label: string | null;
  locked: boolean;
  page: number;
};

export function describeSignedPrefills(
  fields: ReadonlyArray<
    Parameters<typeof storedPrefill>[0] & {
      id?: string;
      label?: string;
      page: number;
    }
  >,
  answers: ReadonlyMap<string, { value: string | null }>,
): SignedPrefill[] {
  return fields.flatMap((field) => {
    const { locked, prefill } = storedPrefill(field);

    if (prefill === null || field.id === undefined) {
      return [];
    }

    return [
      {
        changed: (answers.get(field.id)?.value ?? "") !== prefill,
        label: field.label ?? null,
        locked,
        page: field.page,
      },
    ];
  });
}

function readSignedPrefills(value: unknown): SignedPrefill[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is SignedPrefill =>
          typeof item === "object" && item !== null && "page" in item,
      )
    : [];
}

/** The certificate's lines about them, under the signer who signed them. */
export function describePrefillEvidence(value: unknown): string[] {
  const prefills = readSignedPrefills(value);
  const list = (chosen: SignedPrefill[]) =>
    chosen
      .map(({ label, page }) =>
        label
          ? `"${label}" (page ${String(page)})`
          : `a text field on page ${String(page)}`,
      )
      .join(", ");
  const groups = [
    {
      chosen: prefills.filter(({ locked }) => locked),
      title: "Filled in by the sender, and could not be changed",
    },
    {
      chosen: prefills.filter(({ changed, locked }) => !locked && !changed),
      title: "Filled in by the sender, and left as it was",
    },
    {
      chosen: prefills.filter(({ changed, locked }) => !locked && changed),
      title: "Filled in by the sender, and changed by the signer",
    },
  ];

  return groups.flatMap(({ chosen, title }) =>
    chosen.length > 0 ? [`${title}: ${list(chosen)}`] : [],
  );
}
