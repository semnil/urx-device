import { describe, expect, it } from "vitest";
import { settingDefinitions } from "../src/catalog/index.js";
import { nearestStopIndex, nearestStopIndexExact } from "../src/catalog/codecs.js";
import { add, compare, constant, divide, subtract, type Exact } from "../src/catalog/decimal.js";

/** Every stop table used by a setting, including each Room Size's contextual table. */
function tables(): { stops: readonly number[]; scale: number }[] {
  const found: { stops: readonly number[]; scale: number }[] = [];
  const seen = new Set<object>();
  function visit(value: unknown): void {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    const rule = value as { kind?: string; stops?: readonly number[]; scale?: number; contexts?: Record<string, readonly (readonly number[])[]> };
    if (rule.kind === "stops") found.push({ stops: rule.stops!, scale: rule.scale! });
    if (rule.kind === "context-stops") {
      for (const rows of Object.values(rule.contexts!)) for (const stops of rows) found.push({ stops, scale: rule.scale! });
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(settingDefinitions);
  return found;
}

/** An independent linear search over exact distances; the first equally near stop wins. */
function nearestByDistance(stops: readonly Exact[], requested: Exact): number {
  let best = 0;
  let distance: Exact | undefined;
  for (let i = 0; i < stops.length; i++) {
    const delta = subtract(requested, stops[i]!);
    const absolute = { n: delta.n < 0n ? -delta.n : delta.n, d: delta.d };
    if (distance === undefined || compare(absolute, distance) < 0) { best = i; distance = absolute; }
  }
  return best;
}

describe("exact nearest stops", () => {
  const entries = tables();
  it("visits the catalog's fixed and contextual stop tables", () => {
    expect(entries.length).toBeGreaterThan(100);
  });
  it.each(entries.map((entry, index) => ({ ...entry, index })))("matches exact distances for catalog table $index", ({ stops, scale }) => {
    expect(stops.length).toBeGreaterThan(0);
    const exactStops = stops.map((stop) => divide(constant(stop), constant(scale)));
    const values = [subtract(exactStops[0]!, constant(1)), add(exactStops[exactStops.length - 1]!, constant(1))];
    for (let i = 0; i < stops.length; i++) {
      values.push(exactStops[i]!);
      if (i + 1 === stops.length) continue;
      expect(stops[i]!).toBeLessThanOrEqual(stops[i + 1]!);
      const midpoint = divide(add(exactStops[i]!, exactStops[i + 1]!), constant(2));
      values.push(midpoint, add(midpoint, constant(0.0000001)), subtract(midpoint, constant(0.0000001)));
    }
    for (const value of values) expect(nearestStopIndexExact(stops, scale, value)).toBe(nearestByDistance(exactStops, value));
  });
  it("keeps decimal display units exact before summing adjacent stops", () => {
    expect(nearestStopIndex([0.1, 0.2], 1, 0.15)).toBe(0);
    expect(nearestStopIndex([0.1, 0.2], 1, 0.15000000000000002)).toBe(1);
    expect(nearestStopIndex([-0.2, -0.1], 1, -0.15)).toBe(0);
    expect(nearestStopIndex([], 1, 0)).toBe(0);
    expect(nearestStopIndex([7], 1, -100)).toBe(0);
    for (const invalid of [NaN, Infinity, -Infinity]) expect(() => nearestStopIndex([0, 1], 1, invalid)).toThrow(RangeError);
  });
  it("bounds table accesses logarithmically at the lower, middle and upper ends", () => {
    for (const value of [0, 2048, 4095]) {
      let reads = 0;
      const stops = new Proxy(Array.from({ length: 4096 }, (_, i) => i), {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      expect(nearestStopIndex(stops, 1, value)).toBe(value);
      expect(reads).toBeLessThanOrEqual(24);
    }
  });
});
