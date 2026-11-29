// The Guitar, Pitch Fix and Multi-band compressor parameter catalogs
// (F06-G-A, F06-T-A, F06-M-A) on the Insert-FX parameter access (F06-P-A):
// names, slots, codecs, the band argument and the Guitar layouts.

import { describe, expect, it } from "vitest";
import { FX2_FREQUENCY_DECIHZ } from "../src/catalog/fx-return-tables.js";
import { INSERT_FX_PARAMETER_RULES, PITCH_CLASSES } from "../src/catalog/insert-fx.js";
import { GUITAR_OUTPUT_DECIDB, MBC_GAIN_DB } from "../src/catalog/insert-fx-tables.js";
import type { InsertEffectRule } from "../src/catalog/rules.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import { readSetting, writeSetting, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import { FakeTransport } from "./fake-transport.js";

const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const NONE = "4294967295";
const SELECTOR = { clean: "256", crunch: "257", lead: "258", drive: "259", "pitch-fix": "512", "compander-h": "1793", "multi-band-comp": "1792" } as const;
const ENGINE = { clean: 697, crunch: 697, lead: 697, drive: 697, "pitch-fix": 701, "multi-band-comp": 693 } as const;
type Effect = keyof typeof ENGINE;

class Unit extends FakeTransport {
  constructor(readonly values: Record<string, unknown>) {
    super();
    this.script("setNumeric", accepted);
  }
  override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
    this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
    const value = this.values[`${address.paramId}:${address.y}`] ?? ([135, 578, 671].includes(address.paramId) ? NONE : "0");
    return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
  }
}
async function failed(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
/** CH 1 on URX44V holding `effect`, or STEREO holding the Multi-band compressor. */
const target = (effect: Effect, parameter: string, band?: string) =>
  effect === "multi-band-comp"
    ? (["bus.insert-fx.parameter", { bus: "stereo", effect, parameter, ...(band === undefined ? {} : { band }) }, "578:0"] as const)
    : (["channel.insert-fx.parameter", { channel: 1, effect, parameter }, "135:0"] as const);
async function read(effect: Effect, parameter: string, slot: number, raw: string, band?: string) {
  const [id, at, selector] = target(effect, parameter, band);
  const unit = new Unit({ [selector]: SELECTOR[effect], [`${ENGINE[effect]}:${slot}`]: raw });
  const result = readSetting(new OperationContext(unit, "URX44V"), ...([id, at] as unknown as ReadArgs));
  return result.then(
    (reading) => ({ value: reading.value, leaf: unit.calls.at(-1)?.address }),
    (error: unknown) => ({ code: operationFailureOf(error)?.code }),
  );
}
async function write(effect: Effect, parameter: string, value: unknown, band?: string) {
  const [id, at, selector] = target(effect, parameter, band);
  const unit = new Unit({ [selector]: SELECTOR[effect] });
  return writeSetting(new OperationContext(unit, "URX44V"), ...([id, at, value] as unknown as WriteArgs)).then(
    (result) => ({ planned: result.planned, sent: `${unit.calls.at(-1)?.address.paramId}:${unit.calls.at(-1)?.address.y} ${unit.calls.at(-1)?.value}` }),
    (error: unknown) => ({ code: operationFailureOf(error)?.code, sent: unit.calls.filter((call) => call.value !== undefined).length }),
  );
}
const slotsOf = (effect: string, domain: "channel.insert-fx.parameter" | "bus.insert-fx.parameter") => {
  const effects: { readonly [effect: string]: InsertEffectRule | undefined } = INSERT_FX_PARAMETER_RULES[domain].effects;
  return Object.fromEntries(
    Object.entries(effects[effect]?.parameters ?? {}).map(([name, field]) => [name, field === undefined ? undefined : "bands" in field ? field.bands : field.slot]),
  );
};

describe("Insert-FX parameter catalogs (F06-G-A, F06-T-A, F06-M-A)", () => {
  it("name each effect's parameters at their slots, and nothing else", () => {
    const shared = { bass: 9, middle: 10, treble: 11, presence: 12, output: 14, "speaker-type": 16, "mic-position": 18, gate: 24, "gate-level": 25 };
    const input = "channel.insert-fx.parameter";
    expect(slotsOf("clean", input)).toEqual({ ...shared, volume: 7, blend: 6, distortion: 8, modulation: 19, "mod-speed": 20, "mod-depth": 21 });
    expect(slotsOf("crunch", input)).toEqual({ ...shared, gain: 7, type: 6 });
    expect(slotsOf("lead", input)).toEqual({ ...shared, gain: 7, type: 6, master: 13 });
    expect(slotsOf("drive", input)).toEqual({ ...shared, gain: 7, master: 13, "amp-type": 6 });
    expect(Object.keys(slotsOf("clean", input)).length).toBe(15);
    expect(Object.keys(slotsOf("crunch", input)).length).toBe(11);
    expect(Object.keys(slotsOf("lead", input)).length).toBe(12);
    expect(Object.keys(slotsOf("drive", input)).length).toBe(12);
    const pitch = slotsOf("pitch-fix", input);
    expect(pitch).toEqual({
      coarse: 6,
      fine: 7,
      formant: 8,
      correction: 13,
      mix: 14,
      key: 15,
      scale: 16,
      speed: 18,
      tolerance: 19,
      "limit-low": 20,
      "limit-high": 21,
      ...Object.fromEntries(PITCH_CLASSES.map((pitchClass, index) => [`note-${pitchClass}`, 22 + index])),
      "midi-enable": 34,
      "midi-realtime": 35,
    });
    expect(Object.keys(pitch).length).toBe(25);
    expect(pitch).not.toHaveProperty("midi-mode");
    const mbc = slotsOf("multi-band-comp", "bus.insert-fx.parameter");
    expect(mbc).toEqual({
      attack: { low: 8, mid: 13, high: 18 },
      threshold: { low: 9, mid: 14, high: 19 },
      ratio: { low: 10, mid: 15, high: 20 },
      gain: { low: 11, mid: 16, high: 21 },
      bypass: { low: 12, mid: 17, high: 22 },
      "xover-low-mid": 23,
      "xover-mid-high": 24,
      release: 25,
      "out-gain": 26,
      "one-knob-on": 6,
      "one-knob-level": 7,
    });
    // 21 parameters per bus: five per band, six global.
    expect(Object.values(mbc).reduce((count: number, slot) => count + (typeof slot === "number" ? 1 : 3), 0)).toBe(21);
  });

  it("read and write the Guitar knobs, enums and switches exactly, and refuse what each effect lacks", async () => {
    // Knobs: raw 0…100 in tenths, no unit; nearest tenth with lower ties.
    expect(await read("clean", "volume", 7, "0")).toMatchObject({ value: 0, leaf: { paramId: 697, y: "7" } });
    expect(await read("lead", "master", 13, "100")).toMatchObject({ value: 10 });
    expect(await read("drive", "presence", 12, "37")).toMatchObject({ value: 3.7 });
    expect(await read("crunch", "gain", 7, "101")).toEqual({ code: "invalid_response" });
    expect(await write("crunch", "gain", 5.05)).toEqual({ planned: 5, sent: "697:7 50" });
    expect(await write("clean", "mod-depth", 10)).toEqual({ planned: 10, sent: "697:21 100" });
    expect(await write("clean", "gate-level", 10.1)).toMatchObject({ code: "invalid_input", sent: 0 });
    // Cabinets at raw 1…8; raw 0 names none.
    expect(await read("clean", "speaker-type", 16, "1")).toMatchObject({ value: "bs-4x12" });
    expect(await read("clean", "speaker-type", 16, "8")).toMatchObject({ value: "jc-2x12" });
    for (const raw of ["0", "9"]) expect(await read("clean", "speaker-type", 16, raw), raw).toEqual({ code: "invalid_response" });
    expect(await write("lead", "speaker-type", "yc-4x12")).toEqual({ planned: "yc-4x12", sent: "697:16 7" });
    expect(await write("lead", "speaker-type", "BS-4X12")).toMatchObject({ code: "invalid_input" });
    // Enums in raw order, and switches.
    expect(await write("clean", "modulation", "vib")).toEqual({ planned: "vib", sent: "697:19 2" });
    expect(await read("clean", "modulation", 19, "0")).toMatchObject({ value: "cho" });
    expect(await write("clean", "mic-position", "edge")).toEqual({ planned: "edge", sent: "697:18 1" });
    expect(await write("crunch", "type", "bright")).toEqual({ planned: "bright", sent: "697:6 1" });
    expect(await write("lead", "type", "low")).toEqual({ planned: "low", sent: "697:6 1" });
    expect(await write("lead", "type", "bright")).toMatchObject({ code: "invalid_input" });
    expect(await write("drive", "amp-type", "modern-2")).toEqual({ planned: "modern-2", sent: "697:6 5" });
    expect(await read("drive", "amp-type", 6, "6")).toEqual({ code: "invalid_response" });
    expect(await write("drive", "gate", true)).toEqual({ planned: true, sent: "697:24 1" });
    expect(await read("drive", "gate", 24, "2")).toEqual({ code: "invalid_response" });
    // No alias: Clean has no gain, the others no volume; only Lead and Drive have a master.
    for (const [effect, parameter] of [
      ["clean", "gain"],
      ["crunch", "volume"],
      ["crunch", "master"],
      ["clean", "type"],
      ["drive", "modulation"],
    ] as const) {
      expect(await write(effect, parameter, 5), `${effect} ${parameter}`).toEqual({ code: "unsupported_operation", sent: 0 });
    }
  });

  it("map every Guitar Output raw to its nominal stop and back, with raw 0 as −∞ only", async () => {
    // 127 distinct increasing stops, −84.2…0 dB, raw 64 at −11.9 dB, from the nominal formula.
    expect(GUITAR_OUTPUT_DECIDB.length).toBe(127);
    expect(GUITAR_OUTPUT_DECIDB.every((stop, index) => stop === Math.round(Number((40 * Math.log10((index + 1) / 127)).toFixed(1)) * 10))).toBe(true);
    expect(GUITAR_OUTPUT_DECIDB.every((stop, index) => index === 0 || stop > (GUITAR_OUTPUT_DECIDB[index - 1] as number))).toBe(true);
    expect([GUITAR_OUTPUT_DECIDB[0], GUITAR_OUTPUT_DECIDB[63], GUITAR_OUTPUT_DECIDB[126]]).toEqual([-842, -119, 0]);
    expect(await read("crunch", "output", 14, "0")).toMatchObject({ value: "-inf" });
    for (let raw = 1; raw <= 127; raw += 1) {
      const value = (GUITAR_OUTPUT_DECIDB[raw - 1] as number) / 10;
      expect(await read("crunch", "output", 14, `${raw}`), `${raw}`).toMatchObject({ value });
      expect(await write("crunch", "output", value), `${raw}`).toEqual({ planned: value, sent: `697:14 ${raw}` });
    }
    for (const raw of ["128", "-1"]) expect(await read("crunch", "output", 14, raw), raw).toEqual({ code: "invalid_response" });
    expect(await write("crunch", "output", "-inf")).toEqual({ planned: "-inf", sent: "697:14 0" });
    // Between two stops the lower one on a tie: −84.2 and −72.1 meet at −78.15.
    expect(await write("crunch", "output", -78.15)).toEqual({ planned: -84.2, sent: "697:14 1" });
    expect(await write("crunch", "output", -78.1)).toEqual({ planned: -72.1, sent: "697:14 2" });
    for (const value of [-84.3, 0.1, -1000, "inf"]) expect(await write("crunch", "output", value), `${value}`).toMatchObject({ code: "invalid_input", sent: 0 });
  });

  it("read and write the Pitch Fix fields in their own units, with notes as absolute pitch classes", async () => {
    expect(await write("pitch-fix", "coarse", -12)).toEqual({ planned: -12, sent: "701:6 -12" });
    expect(await write("pitch-fix", "coarse", 12.5)).toMatchObject({ code: "invalid_input" });
    expect(await write("pitch-fix", "coarse", 3.5)).toEqual({ planned: 3, sent: "701:6 3" });
    expect(await write("pitch-fix", "fine", 50)).toEqual({ planned: 50, sent: "701:7 50" });
    // Formant: raw = value + 64, raw 2…126.
    expect(await read("pitch-fix", "formant", 8, "2")).toMatchObject({ value: -62 });
    expect(await read("pitch-fix", "formant", 8, "126")).toMatchObject({ value: 62 });
    for (const raw of ["1", "127"]) expect(await read("pitch-fix", "formant", 8, raw), raw).toEqual({ code: "invalid_response" });
    expect(await write("pitch-fix", "formant", 0)).toEqual({ planned: 0, sent: "701:8 64" });
    expect(await write("pitch-fix", "mix", 126)).toEqual({ planned: 126, sent: "701:14 126" });
    expect(await write("pitch-fix", "speed", 101)).toMatchObject({ code: "invalid_input" });
    // Key and Scale tokens in index order.
    expect(await write("pitch-fix", "key", "f-sharp")).toEqual({ planned: "f-sharp", sent: "701:15 6" });
    expect(await read("pitch-fix", "key", 15, "11")).toMatchObject({ value: "b" });
    for (const value of ["F#", "gb", "C", 0]) expect(await write("pitch-fix", "key", value), `${value}`).toMatchObject({ code: "invalid_input" });
    expect(await write("pitch-fix", "scale", "chromatic")).toEqual({ planned: "chromatic", sent: "701:16 7" });
    expect(await read("pitch-fix", "scale", 16, "0")).toMatchObject({ value: "custom" });
    expect(await read("pitch-fix", "scale", 16, "8")).toEqual({ code: "invalid_response" });
    // MIDI notes are exact identifiers: a fraction is refused, not rounded.
    expect(await write("pitch-fix", "limit-low", 0)).toEqual({ planned: 0, sent: "701:20 0" });
    expect(await write("pitch-fix", "limit-high", 127)).toEqual({ planned: 127, sent: "701:21 127" });
    for (const value of [60.5, 128, -1]) expect(await write("pitch-fix", "limit-low", value), `${value}`).toMatchObject({ code: "invalid_input" });
    expect(await read("pitch-fix", "limit-high", 21, "128")).toEqual({ code: "invalid_response" });
    // Notes: note-c is slot 22 whatever the Key, note-b slot 33; each bit alone.
    expect(await write("pitch-fix", "note-c", true)).toEqual({ planned: true, sent: "701:22 1" });
    expect(await write("pitch-fix", "note-b", false)).toEqual({ planned: false, sent: "701:33 0" });
    expect(await write("pitch-fix", "correction", true)).toEqual({ planned: true, sent: "701:13 1" });
    // MIDI Control: two bits, each set on its own; there is no mode parameter.
    expect(await write("pitch-fix", "midi-enable", true)).toEqual({ planned: true, sent: "701:34 1" });
    expect(await write("pitch-fix", "midi-realtime", true)).toEqual({ planned: true, sent: "701:35 1" });
    expect(await write("pitch-fix", "midi-mode", "setting")).toMatchObject({ code: "invalid_input", sent: 0 });
    for (const name of ["note-c-sharp", "note-db", "note-1"]) {
      expect(await write("pitch-fix", name, true), name).toMatchObject(name === "note-c-sharp" ? { planned: true, sent: "701:23 1" } : { code: "invalid_input" });
    }
  });

  it("read and write the Multi-band compressor's band and global fields, a band parameter needing exactly one band", async () => {
    const band = async (parameter: string, value: unknown, which = "mid") => write("multi-band-comp", parameter, value, which);
    expect(await band("attack", 11, "low")).toEqual({ planned: 10, sent: "693:8 9" });
    expect(await band("attack", 200, "high")).toEqual({ planned: 200, sent: "693:18 29" });
    expect(await band("threshold", -54, "low")).toEqual({ planned: -54, sent: "693:9 73" });
    expect(await band("threshold", -6)).toEqual({ planned: -6, sent: "693:14 121" });
    expect(await band("threshold", -5)).toMatchObject({ code: "invalid_input" });
    expect(await band("ratio", 20, "high")).toEqual({ planned: 20, sent: "693:20 7" });
    expect(await band("ratio", 1.2)).toEqual({ planned: 1, sent: "693:15 0" });
    // Band Gain: 3 dB steps to −24 dB, then 1 dB steps; −∞ only as "-inf".
    expect(MBC_GAIN_DB.slice(0, 2).concat(MBC_GAIN_DB.slice(11, 13), MBC_GAIN_DB.slice(-1))).toEqual([-60, -57, -27, -24, 18]);
    expect(await band("gain", -58.5)).toEqual({ planned: -60, sent: "693:16 1" });
    expect(await band("gain", -24)).toEqual({ planned: -24, sent: "693:16 13" });
    expect(await band("gain", 18)).toEqual({ planned: 18, sent: "693:16 55" });
    expect(await band("gain", "-inf", "low")).toEqual({ planned: "-inf", sent: "693:11 0" });
    for (const value of [-61, 19]) expect(await band("gain", value), `${value}`).toMatchObject({ code: "invalid_input" });
    expect(await read("multi-band-comp", "gain", 21, "0", "high")).toMatchObject({ value: "-inf" });
    expect(await read("multi-band-comp", "gain", 21, "12", "high")).toMatchObject({ value: -27 });
    expect(await read("multi-band-comp", "gain", 21, "56", "high")).toEqual({ code: "invalid_response" });
    expect(await band("bypass", true, "high")).toEqual({ planned: true, sent: "693:22 1" });
    // Globals: crossovers in their own R40 windows, Release on its stops, Out Gain raw = dB + 64, 1-knob.
    const global = async (parameter: string, value: unknown) => write("multi-band-comp", parameter, value);
    expect(await read("multi-band-comp", "xover-low-mid", 23, "6")).toMatchObject({ value: 21.2 });
    expect(await read("multi-band-comp", "xover-low-mid", 23, "97")).toMatchObject({ value: 4000 });
    expect(await read("multi-band-comp", "xover-mid-high", 24, "18")).toMatchObject({ value: 42.5 });
    expect(await read("multi-band-comp", "xover-mid-high", 24, "109")).toMatchObject({ value: 8000 });
    for (const [parameter, slot, raw] of [
      ["xover-low-mid", 23, "5"],
      ["xover-low-mid", 23, "98"],
      ["xover-mid-high", 24, "17"],
      ["xover-mid-high", 24, "110"],
    ] as const) {
      expect(await read("multi-band-comp", parameter, slot, raw), `${parameter} ${raw}`).toEqual({ code: "invalid_response" });
    }
    expect([FX2_FREQUENCY_DECIHZ[0], FX2_FREQUENCY_DECIHZ[91], FX2_FREQUENCY_DECIHZ[12], FX2_FREQUENCY_DECIHZ[103]]).toEqual([212, 40000, 425, 80000]);
    expect(await global("xover-low-mid", 1000)).toEqual({ planned: 1000, sent: "693:23 73" });
    expect(await global("xover-mid-high", 21.2)).toMatchObject({ code: "invalid_input" });
    expect(await global("release", 3000)).toEqual({ planned: 3000, sent: "693:25 23" });
    expect(await global("release", 12.5)).toEqual({ planned: 10, sent: "693:25 0" });
    expect(await global("out-gain", -12)).toEqual({ planned: -12, sent: "693:26 52" });
    expect(await global("out-gain", 12)).toEqual({ planned: 12, sent: "693:26 76" });
    expect(await read("multi-band-comp", "out-gain", 26, "77")).toEqual({ code: "invalid_response" });
    expect(await global("one-knob-on", true)).toEqual({ planned: true, sent: "693:6 1" });
    expect(await global("one-knob-level", 48)).toEqual({ planned: 48, sent: "693:7 48" });
    expect(await global("one-knob-level", 49)).toMatchObject({ code: "invalid_input" });
    // The band argument: required by a band parameter, refused by a global one.
    for (const [parameter, value, which] of [
      ["attack", 10, undefined],
      ["attack", 10, "side"],
      ["attack", 10, "Low"],
      ["release", 100, "low"],
      ["out-gain", 0, "mid"],
    ] as const) {
      expect(await write("multi-band-comp", parameter, value, which), `${parameter} ${which}`).toMatchObject({ code: "invalid_input", sent: 0 });
    }
  });

  it("let only the same Guitar variant share the amp engine, and the Multi-band compressor only another of its own on 693", async () => {
    const access = async (id: string, at: object, values: Record<string, string>, model = "URX44V") => {
      const unit = new Unit(values);
      const code = await failed(readSetting(new OperationContext(unit, model), ...([id, at] as unknown as ReadArgs)));
      return { code: code?.code ?? "ok", reads: unit.calls.length };
    };
    const ch1 = { channel: 1, effect: "clean", parameter: "bass" };
    expect(await access("channel.insert-fx.parameter", ch1, { "135:0": SELECTOR.clean, "135:1": SELECTOR.clean })).toEqual({ code: "ok", reads: 5 });
    for (const other of [SELECTOR.crunch, SELECTOR.lead, SELECTOR.drive]) {
      expect(await access("channel.insert-fx.parameter", ch1, { "135:0": SELECTOR.clean, "135:2": other }), other).toEqual({ code: "precondition_failed", reads: 3 });
    }
    expect(await access("channel.insert-fx.parameter", ch1, { "135:0": SELECTOR.clean, "135:1": SELECTOR["pitch-fix"], "135:3": SELECTOR["compander-h"] })).toEqual({ code: "ok", reads: 5 });
    const pitch = { channel: 2, effect: "pitch-fix", parameter: "coarse" };
    expect(await access("channel.insert-fx.parameter", pitch, { "135:1": SELECTOR["pitch-fix"], "135:0": SELECTOR["pitch-fix"] }, "URX22")).toEqual({ code: "ok", reads: 3 });
    const mbc = { bus: "mix-1", effect: "multi-band-comp", parameter: "release" };
    expect(await access("bus.insert-fx.parameter", mbc, { "671:0": SELECTOR["multi-band-comp"], "671:2": SELECTOR["multi-band-comp"] })).toEqual({ code: "ok", reads: 4 });
    expect(await access("bus.insert-fx.parameter", mbc, { "671:0": SELECTOR["multi-band-comp"], "578:0": SELECTOR["compander-h"] })).toEqual({ code: "precondition_failed", reads: 2 });
  });
});
