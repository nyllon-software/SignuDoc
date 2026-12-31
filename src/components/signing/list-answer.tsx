import type { SigningCurrentField } from "@/lib/schemas/signing";

/** Whether the field's answer is typed or chosen, and so fits in the list. */
export function hasListAnswer(field: SigningCurrentField): boolean {
  return (
    field.type === "text" ||
    field.type === "number" ||
    field.type === "dropdown"
  );
}

/**
 * A full-size box in the list of fields for the same answer as the field's
 * box on the page, which can be too small to tap or to read on a phone. On a
 * wide screen, where the list is beside the document, it is not shown.
 */
export function ListAnswer({
  field,
  isInvalid,
  name,
  onChange,
  onFocus,
  value,
}: {
  field: SigningCurrentField;
  isInvalid: boolean;
  name: string;
  onChange: (value: string) => void;
  onFocus: () => void;
  value: string;
}) {
  const control = {
    "aria-invalid": isInvalid ? true : undefined,
    "aria-label": name,
    // 16 px: iPhones zoom the page in for anything smaller.
    className: "field-input basis-full text-base xl:hidden",
    onFocus,
    value,
  };

  if (field.type === "dropdown") {
    return (
      <select {...control} onChange={(event) => onChange(event.target.value)}>
        <option value="">{field.required ? "Choose one" : "No answer"}</option>
        {(field.options ?? []).map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }

  return (
    <input
      {...control}
      autoComplete="off"
      inputMode={field.type === "number" ? "decimal" : undefined}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
