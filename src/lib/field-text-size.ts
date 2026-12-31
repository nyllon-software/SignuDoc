import { type EnvSource, readEnv } from "./utils/env.ts";

// The largest size a typed value is drawn at on the finished document. A
// value grows with its box, so a short address in a box made for a long one
// is drawn much larger than the text around it. FIELD_TEXT_MAX_SIZE stops
// that. Anything but a number of at least 4 is ignored, and values grow with
// their boxes, rather than stopping the app.

const SMALLEST_FIELD_TEXT_MAX_SIZE = 4;

/** In points, or null when the install sets none. */
export function getFieldTextMaxSize(
  env: EnvSource = process.env,
): number | null {
  const size = Number(readEnv(env, "FIELD_TEXT_MAX_SIZE") ?? Number.NaN);

  return Number.isFinite(size) && size >= SMALLEST_FIELD_TEXT_MAX_SIZE
    ? size
    : null;
}
