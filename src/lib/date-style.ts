// How dates are written for people: day or month first, and in which time
// zone when there is no reader's own to use, as in an email. An
// administrator chooses under Settings, Organization.
//
// Certificates, audit exports and the public verification page do not
// follow this. They are evidence, read the same way everywhere, in UTC.

export const DATE_ORDERS = ["month_first", "day_first"] as const;

export type DateOrder = (typeof DATE_ORDERS)[number];

export type DateStyle = {
  order: DateOrder;
  /** An IANA name, such as "Australia/Sydney". */
  timeZone: string;
};

export const DEFAULT_DATE_STYLE: DateStyle = {
  order: "month_first",
  timeZone: "UTC",
};

/** The locale whose English dates have the parts in this order. */
export function dateLocale(order: DateOrder): string {
  return order === "day_first" ? "en-AU" : "en-US";
}

/** Whether the server knows the time zone by this name. */
export function isTimeZone(value: string): boolean {
  // Offsets such as "+10:00" are left out: they do not follow daylight
  // saving, which is the reason to name a place.
  if (!/^[A-Za-z]/.test(value)) {
    return false;
  }

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });

    return true;
  } catch {
    return false;
  }
}
