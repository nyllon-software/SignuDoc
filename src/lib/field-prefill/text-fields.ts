/** A text field of a template that the API can fill in by its label. */
export type TemplateTextField = {
  label: string | null;
  locked: boolean;
  prefill: string | null;
  required: boolean;
  /** The name of the role whose field it is. */
  role: string | null;
};

/**
 * A template's text fields that have a label or prefilled text. Read
 * leniently, like the role names and the field count of the list: the list
 * must still open when one template's stored contents cannot be read.
 */
export function readTextFields(
  fields: unknown,
  roles: unknown,
): TemplateTextField[] {
  if (!Array.isArray(fields)) {
    return [];
  }

  const roleNameById = new Map<string, string>();

  for (const role of Array.isArray(roles) ? (roles as unknown[]) : []) {
    if (
      typeof role === "object" &&
      role !== null &&
      "id" in role &&
      typeof role.id === "string" &&
      "name" in role &&
      typeof role.name === "string"
    ) {
      roleNameById.set(role.id, role.name);
    }
  }

  return fields.flatMap((field: unknown) => {
    if (
      typeof field !== "object" ||
      field === null ||
      !("type" in field) ||
      field.type !== "text"
    ) {
      return [];
    }

    const label =
      "label" in field && typeof field.label === "string" ? field.label : null;
    const prefill =
      "prefill" in field && typeof field.prefill === "string"
        ? field.prefill
        : null;

    // A text field with neither has nothing to show and no name to fill it
    // in by.
    if (label === null && prefill === null) {
      return [];
    }

    return [
      {
        label,
        locked: prefill !== null && "locked" in field && field.locked === true,
        prefill,
        required: !("required" in field) || field.required !== false,
        role:
          "signerId" in field && typeof field.signerId === "string"
            ? (roleNameById.get(field.signerId) ?? null)
            : null,
      },
    ];
  });
}
