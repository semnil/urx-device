// Raw value codecs shared by setting definitions (K7, W2). Reads decode the
// actual raw value without rounding or clamping; writes validate, then
// quantize, then encode exactly.

import { add, compare, constant, divide, exactOfNumber, integer, multiply, nearestUnits, toNumber, type Exact } from "./decimal.js";
import { formatI64, parseI64, type I64Text } from "./i64.js";

/**
 * The dB value of raw centi-dB within [minDb, maxDb], unrounded; undefined
 * when the raw value is outside that range (a malformed observation).
 */
export function decodeCentiDb(raw: I64Text, minDb: number, maxDb: number): number | undefined {
  const value = parseI64(raw);
  if (value === undefined || value < BigInt(minDb * 100) || value > BigInt(maxDb * 100)) {
    return undefined;
  }
  return Number(value) / 100;
}

/**
 * The planned whole-dB value for a requested one: finite and within
 * [minDb, maxDb] before rounding, then the nearest whole dB with ties toward
 * the lower value (W2). Undefined when the request is not admissible.
 */
export function planWholeDb(requested: number, minDb: number, maxDb: number): number | undefined {
  return planOnGrid(requested, minDb, maxDb, 1);
}

/** Raw centi-dB text of a whole-dB value. */
export function encodeCentiDb(db: number): I64Text {
  const text = formatI64(BigInt(db) * 100n);
  if (text === undefined) {
    throw new RangeError("centi-dB outside the i64 range");
  }
  return text;
}

/** A switch's raw value: exactly 0 or 1, nothing else. */
export function decodeSwitch(raw: I64Text): boolean | undefined {
  return raw === "1" ? true : raw === "0" ? false : undefined;
}

export function encodeSwitch(on: boolean): I64Text {
  return on ? "1" : "0";
}

/**
 * The planned value of `requested` on a grid of `unitsPerOne` steps per
 * public unit: range checked first, then the nearest grid value with ties
 * toward the lower one (W2), all on exact values.
 */
export function planOnGridExact(requested: Exact, min: Exact, max: Exact, unitsPerOne: Exact): Exact | undefined {
  if (compare(requested, min) < 0 || compare(requested, max) > 0) {
    return undefined;
  }
  return divide(integer(nearestUnits(requested, unitsPerOne)), unitsPerOne);
}

/**
 * `planOnGridExact` for a number, read as the decimal it prints as: finite
 * and within [min, max] before rounding, or undefined. A bound may be
 * infinite, leaving that side open, and the grid's step need have no finite
 * decimal expansion: the planned value is the number nearest to the grid
 * value chosen exactly. `unitsPerOne` is a positive finite number.
 */
export function planOnGrid(requested: number, min: number, max: number, unitsPerOne: number): number | undefined {
  const exact = exactOfNumber(requested);
  if (exact === undefined || below(exact, min) || above(exact, max) || !(unitsPerOne > 0) || !Number.isFinite(unitsPerOne)) {
    return undefined;
  }
  const perUnit = constant(unitsPerOne);
  return toNumber(divide(integer(nearestUnits(exact, perUnit)), perUnit));
}

/** Whether `value` lies below the number `bound`; nothing lies below negative infinity. */
function below(value: Exact, bound: number): boolean {
  return bound === Infinity || (Number.isFinite(bound) && compare(value, constant(bound)) < 0);
}

/** Whether `value` lies above the number `bound`; nothing lies above infinity. */
function above(value: Exact, bound: number): boolean {
  return bound === -Infinity || (Number.isFinite(bound) && compare(value, constant(bound)) > 0);
}

/** The integer of raw text within [min, max], or undefined. */
export function decodeInteger(raw: I64Text, min: number, max: number): number | undefined {
  const value = parseI64(raw);
  return value === undefined || value < BigInt(min) || value > BigInt(max) ? undefined : Number(value);
}

/**
 * The index of the stop nearest to `requested`, the stops given in units of
 * 1 / `scale` and increasing; a tie goes to the lower stop. Binary search compares
 * exact midpoints, so decimal steps carry no binary noise.
 */
export function nearestStopIndexExact(stops: readonly number[], scale: number, requested: Exact): number {
  const scaled = multiply(requested, multiply(constant(scale), integer(2n)));
  let low = 0;
  let high = Math.max(0, stops.length - 1);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const sum = add(constant(stops[mid] as number), constant(stops[mid + 1] as number));
    if (compare(scaled, sum) <= 0) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** `nearestStopIndexExact` for a finite number, read as the decimal it prints as. */
export function nearestStopIndex(stops: readonly number[], scale: number, requested: number): number {
  const exact = exactOfNumber(requested);
  if (exact === undefined) {
    throw new RangeError("a stop request is not finite");
  }
  return nearestStopIndexExact(stops, scale, exact);
}
