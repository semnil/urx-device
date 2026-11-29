// Insert-FX effect parameters (F06-P-A) with the Compander catalog (F06-G-A):
// the domain's selectors read in order before one engine request, the shared
// layout check, the static refusals before any request, and the dry runs.

import { describe, expect, it } from "vitest";
import { MONO_CHANNELS } from "../src/catalog/channels.js";
import { INSERT_FX_PARAMETER_RULES, INSERT_FX_RULES } from "../src/catalog/insert-fx.js";
import { MODELS } from "../src/catalog/models.js";
import { PendingEffects } from "../src/composition/effects.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import {
  dryRunSetting,
  dryRunSettingAfter,
  previewSetting,
  readSetting,
  validateSetting,
  writeAddressesOf,
  writeSetting,
  type ReadArgs,
  type WriteArgs,
} from "../src/operations/registry.js";
import type { AffectedConditions } from "../src/operations/results.js";
import { FakeTransport } from "./fake-transport.js";

const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const NONE = "4294967295";
const RAW = { "compander-h": "1793", "compander-s": "1794", "multi-band-comp": "1792", clean: "256", drive: "259", "pitch-fix": "512" } as const;
type Id = "channel.insert-fx.parameter" | "bus.insert-fx.parameter";

/** A unit answering each numeric read from `values` by "paramId:y" (the rest none, or 0 at an engine). */
class Unit extends FakeTransport {
  constructor(readonly values: Record<string, unknown>) {
    super();
    this.script("setNumeric", accepted);
  }
  override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
    this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
    const value = this.values[`${address.paramId}:${address.y}`] ?? ([135, 578, 671].includes(address.paramId) ? NONE : "0");
    return Promise.resolve(typeof value === "string" ? { kind: "success", value, evidence: { state: "read" } } : value);
  }
}
const at = (paramId: number, y: number) => `${paramId}:${y}`;
const trace = (unit: FakeTransport) => unit.calls.map(({ method, address, value }) => `${method === "getNumeric" ? "get" : "set"} ${address.paramId}:${address.y}${value === undefined ? "" : ` ${value}`}`);
const readAny = (c: OperationContext, id: Id, target: object) => readSetting(c, ...([id, target] as unknown as ReadArgs));
const writeAny = (c: OperationContext, id: Id, target: object, value: unknown) => writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
async function failed(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return operationFailureOf(error)?.code;
  }
  return "planned";
}

/** The six Compander parameters: slot, a raw read and its value, a request and the raw it sends. */
const COMPANDER = [
  ["threshold", 6, "-2350", -23.5, -12.3, "-1230"],
  ["ratio", 7, "250", 2.5, 4.5, "450"],
  ["attack", 8, "15000", 15, 30, "30000"],
  ["release", 9, "1234", 123.4, 12, "120"],
  ["gain", 10, "-600", -6, -3.3, "-330"],
  ["width", 11, "1500", 15, 30, "3000"],
] as const;

/** Each holder domain on a model: the setting, its targets with their selector, and the engine. */
const domains = (model: (typeof MODELS)[number]) => [
  {
    id: "channel.insert-fx.parameter" as const,
    engine: 689,
    holders: MONO_CHANNELS[model].map((channel) => ({ target: { channel }, selector: at(135, channel - 1) })),
  },
  {
    id: "bus.insert-fx.parameter" as const,
    engine: 693,
    holders: [
      { target: { bus: "stereo" }, selector: at(578, 0) },
      { target: { bus: "mix-1" }, selector: at(671, 0) },
      { target: { bus: "mix-2" }, selector: at(671, 2) },
    ],
  },
];

describe("Insert-FX effect parameters (F06-P-A)", () => {
  it("cover every effect a selector offers, each with the engine and layout of its family", () => {
    for (const [id, type] of [
      ["channel.insert-fx.parameter", "channel.insert-fx.type"],
      ["bus.insert-fx.parameter", "bus.insert-fx.type"],
    ] as const) {
      const offered = INSERT_FX_RULES[type].value.choices.map((choice) => choice.token);
      expect(Object.keys(INSERT_FX_PARAMETER_RULES[id].effects).sort(), id).toEqual([...offered].sort());
    }
    const input = INSERT_FX_PARAMETER_RULES["channel.insert-fx.parameter"].effects;
    const output = INSERT_FX_PARAMETER_RULES["bus.insert-fx.parameter"].effects;
    expect(Object.fromEntries(Object.entries(input).map(([token, rule]) => [token, `${rule.engine} ${rule.layout}`]))).toEqual({
      clean: "697 clean",
      crunch: "697 crunch",
      lead: "697 lead",
      drive: "697 drive",
      "pitch-fix": "701 pitch-fix",
      "compander-h": "689 compander",
      "compander-s": "689 compander",
    });
    expect(Object.fromEntries(Object.entries(output).map(([token, rule]) => [token, `${rule.engine} ${rule.layout}`]))).toEqual({
      "compander-h": "693 compander",
      "compander-s": "693 compander",
      "multi-band-comp": "693 multi-band-comp",
    });
  });

  it("read every holder's selector in order, the target's first, then make one engine request, on every model", async () => {
    for (const model of MODELS) {
      for (const { id, engine, holders } of domains(model)) {
        for (const [index, { target, selector }] of holders.entries()) {
          for (const effect of ["compander-h", "compander-s"] as const) {
            for (const [parameter, slot, raw, value, request, wire] of COMPANDER) {
              const label = `${model} ${JSON.stringify(target)} ${effect} ${parameter}`;
              const others = holders.filter((_, each) => each !== index).map((each) => `get ${each.selector}`);
              const reading = new Unit({ [selector]: RAW[effect], [at(engine, slot)]: raw });
              expect((await readAny(new OperationContext(reading, model), id, { ...target, effect, parameter })).value, label).toBe(value);
              expect(trace(reading), label).toEqual([`get ${selector}`, ...others, `get ${engine}:${slot}`]);
              const writing = new Unit({ [selector]: RAW[effect] });
              const result = await writeAny(new OperationContext(writing, model), id, { ...target, effect, parameter }, request);
              expect([result.requested, result.planned], label).toEqual([request, request]);
              expect(trace(writing), label).toEqual([`get ${selector}`, ...others, `set ${engine}:${slot} ${wire}`]);
              // The address the write sent to, named without traffic.
              expect(writeAddressesOf(model, id, { ...target, effect, parameter }).map(({ paramId, x, y }) => `${x === "0" ? "" : `${x}+`}${at(paramId, Number(y))}`), label).toEqual([at(engine, slot)]);
            }
          }
        }
      }
    }
    // The selector reads per access: 2 on URX22's inputs, 4 on URX44/URX44V's, 3 on the outputs.
    expect(MODELS.map((model) => domains(model).map((domain) => domain.holders.length))).toEqual([
      [2, 3],
      [4, 3],
      [4, 3],
    ]);
  });

  it("read each Compander parameter's integer bounds exactly, off-step values included, and refuse a raw outside them", async () => {
    const bounds: Record<string, [string, number, string, number, string, string]> = {
      threshold: ["-5400", -54, "0", 0, "-5401", "1"],
      ratio: ["100", 1, "2000", 20, "99", "2001"],
      attack: ["0", 0, "120000", 120, "-1", "120001"],
      release: ["50", 5, "423000", 42300, "49", "423001"],
      gain: ["-1800", -18, "0", 0, "-1801", "1"],
      width: ["100", 1, "9000", 90, "99", "9001"],
    };
    const offStep: Record<string, [string, number]> = {
      threshold: ["-5399", -53.99],
      ratio: ["101", 1.01],
      attack: ["1", 0.001],
      release: ["51", 5.1],
      gain: ["-1", -0.01],
      width: ["101", 1.01],
    };
    for (const [parameter, [low, lowValue, high, highValue, under, over]] of Object.entries(bounds)) {
      const read = (raw: string) => readAny(new OperationContext(new Unit({ "135:0": RAW["compander-h"], [at(689, COMPANDER.find((p) => p[0] === parameter)?.[1] as number)]: raw }), "URX44V"), "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter });
      expect((await read(low)).value, parameter).toBe(lowValue);
      expect((await read(high)).value, parameter).toBe(highValue);
      expect((await read((offStep[parameter] as [string, number])[0])).value, parameter).toBe((offStep[parameter] as [string, number])[1]);
      for (const raw of [under, over]) {
        expect((await failed(read(raw)))?.code, `${parameter} ${raw}`).toBe("invalid_response");
      }
    }
  });

  it("write each Compander parameter on its step, nearest with lower ties, and refuse a value outside its range or an infinity", async () => {
    const write = async (parameter: string, value: unknown) => {
      const unit = new Unit({ "578:0": RAW["compander-s"] });
      const result = await writeAny(new OperationContext(unit, "URX22"), "bus.insert-fx.parameter", { bus: "stereo", effect: "compander-s", parameter }, value);
      return [result.planned, unit.calls.at(-1)?.value];
    };
    for (const [parameter, value, planned, raw] of [
      ["release", 12, 12, "120"],
      ["release", 12.5, 12, "120"],
      ["release", 12.6, 13, "130"],
      ["release", 5, 5, "50"],
      ["release", 42300, 42300, "423000"],
      ["threshold", -54, -54, "-5400"],
      ["threshold", -53.95, -54, "-5400"],
      ["threshold", -0.04, 0, "0"],
      ["threshold", -0.05, -0.1, "-10"],
      ["ratio", 1, 1, "100"],
      ["ratio", 20, 20, "2000"],
      ["ratio", 2.25, 2.2, "220"],
      ["attack", 0, 0, "0"],
      ["attack", 0.5, 0, "0"],
      ["attack", 120, 120, "120000"],
      ["gain", -18, -18, "-1800"],
      ["gain", 0, 0, "0"],
      ["width", 1.5, 1, "100"],
      ["width", 90, 90, "9000"],
    ] as const) {
      expect(await write(parameter, value), `${parameter} ${value}`).toEqual([planned, raw]);
    }
    for (const [parameter, value] of [
      ["release", 4.9],
      ["release", 42300.5],
      ["threshold", -54.1],
      ["threshold", 0.1],
      ["ratio", 0.9],
      ["ratio", 20.1],
      ["attack", -0.1],
      ["gain", 0.1],
      ["width", 0.9],
      ["width", 91],
      ["ratio", "inf"],
      ["gain", "-inf"],
      ["threshold", Number.NEGATIVE_INFINITY],
      ["width", Number.NaN],
      ["release", "12 ms"],
      ["attack", true],
    ] as const) {
      const unit = new Unit({});
      const label = `${parameter} ${String(value)}`;
      expect((await failed(writeAny(new OperationContext(unit, "URX22"), "bus.insert-fx.parameter", { bus: "stereo", effect: "compander-s", parameter }, value)))?.code, label).toBe(
        "invalid_input",
      );
      expect(unit.calls, label).toEqual([]);
    }
  });

  it("stop at the target's selector when it holds none, another effect or an invalid value", async () => {
    for (const [held, code] of [
      [NONE, "precondition_failed"],
      [RAW["compander-s"], "precondition_failed"],
      [RAW.clean, "precondition_failed"],
      [RAW["pitch-fix"], "precondition_failed"],
      ["1", "invalid_response"],
      ["-1", "invalid_response"],
      [{ kind: "failure", failure: { kind: "cause", code: "response_timeout", phase: "response" }, evidence: { state: "unconfirmed" } }, "response_timeout"],
    ] as const) {
      for (const access of ["read", "write"] as const) {
        const unit = new Unit({ "135:1": held });
        const target = { channel: 2, effect: "compander-h", parameter: "gain" };
        const c = new OperationContext(unit, "URX44");
        const result = access === "read" ? readAny(c, "channel.insert-fx.parameter", target) : writeAny(c, "channel.insert-fx.parameter", target, -3);
        expect((await failed(result))?.code, `${access} ${JSON.stringify(held)}`).toBe(code);
        // No other selector, and no engine request.
        expect(trace(unit), `${access} ${JSON.stringify(held)}`).toEqual(["get 135:1"]);
      }
    }
  });

  it("share an engine with holders of the same layout, ignore other engines' holders, and stop at a conflicting or invalid one", async () => {
    // Inputs: the H and S Companders share a layout; Guitar and Pitch Fix hold other engines.
    for (const others of [
      { "135:0": RAW["compander-s"], "135:2": RAW["compander-h"], "135:3": RAW["compander-s"] },
      { "135:0": RAW.clean, "135:2": RAW["pitch-fix"], "135:3": RAW.drive },
    ]) {
      const unit = new Unit({ "135:1": RAW["compander-h"], ...others, [at(689, 10)]: "-300" });
      expect((await readAny(new OperationContext(unit, "URX44V"), "channel.insert-fx.parameter", { channel: 2, effect: "compander-h", parameter: "gain" })).value).toBe(-3);
      expect(trace(unit)).toEqual(["get 135:1", "get 135:0", "get 135:2", "get 135:3", "get 689:10"]);
    }
    // Outputs: a Compander and the Multi-band compressor conflict on 693; the check stops at the first conflict.
    const conflict = new Unit({ "671:2": RAW["compander-h"], "578:0": RAW["multi-band-comp"] });
    expect((await failed(writeAny(new OperationContext(conflict, "URX22"), "bus.insert-fx.parameter", { bus: "mix-2", effect: "compander-h", parameter: "gain" }, -3)))?.code).toBe(
      "precondition_failed",
    );
    expect(trace(conflict)).toEqual(["get 671:2", "get 578:0"]);
    const shared = new Unit({ "671:0": RAW["compander-s"], "578:0": RAW["compander-h"], "671:2": RAW["compander-h"] });
    await writeAny(new OperationContext(shared, "URX22"), "bus.insert-fx.parameter", { bus: "mix-1", effect: "compander-s", parameter: "ratio" }, 2);
    expect(trace(shared)).toEqual(["get 671:0", "get 578:0", "get 671:2", "set 693:7 200"]);
    // Another holder's invalid value or failed read stops it with that error.
    for (const [held, code] of [
      ["7", "invalid_response"],
      [{ kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "7" } }, "device_rejected"],
    ] as const) {
      const unit = new Unit({ "578:0": RAW["compander-h"], "671:0": held });
      expect((await failed(readAny(new OperationContext(unit, "URX44"), "bus.insert-fx.parameter", { bus: "stereo", effect: "compander-h", parameter: "width" })))?.code).toBe(code);
      expect(trace(unit)).toEqual(["get 578:0", "get 671:0"]);
    }
  });

  it("refuse a holder, effect, parameter, band or value the catalog does not take before any request", async () => {
    const cases: [string, Id, object, unknown, string][] = [
      // Holders.
      ["URX44", "channel.insert-fx.parameter", { channel: 5, effect: "compander-h", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX22", "channel.insert-fx.parameter", { channel: 3, effect: "compander-h", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX22", "channel.insert-fx.parameter", { channel: 4, effect: "compander-h", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 13, effect: "compander-h", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: "1", effect: "compander-h", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "fx-1", effect: "compander-h", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "stream", effect: "compander-h", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "monitor-1", effect: "compander-h", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "mix", effect: "compander-h", parameter: "gain" }, -3, "invalid_input"],
      // Effects: the exact non-none token, and one the domain takes.
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "none", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "Compander-H", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander", parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "multi-band-comp", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "stereo", effect: "clean", parameter: "gain" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "stereo", effect: "pitch-fix", parameter: "gain" }, -3, "unsupported_operation"],
      // Parameters: a known name the effect lacks, and an unknown one.
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "threshold" }, -3, "unsupported_operation"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "stereo", effect: "multi-band-comp", parameter: "width" }, 3, "unsupported_operation"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter: "level" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter: 6 }, -3, "invalid_input"],
      // Bands: none on a channel, none on a parameter without bands.
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter: "gain", band: "low" }, -3, "invalid_input"],
      ["URX44V", "bus.insert-fx.parameter", { bus: "stereo", effect: "compander-h", parameter: "gain", band: "low" }, -3, "invalid_input"],
      // Missing and extra target keys.
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, parameter: "gain" }, -3, "invalid_input"],
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter: "gain", side: "left" }, -3, "invalid_input"],
      // The value.
      ["URX44V", "channel.insert-fx.parameter", { channel: 1, effect: "compander-h", parameter: "gain" }, "abc", "invalid_input"],
    ];
    for (const [model, id, target, value, code] of cases) {
      const label = `${model} ${id} ${JSON.stringify(target)} ${JSON.stringify(value)}`;
      const unit = new Unit({});
      const c = new OperationContext(unit, model);
      expect((await failed(writeAny(c, id, target, value)))?.code, label).toBe(code);
      expect(refusal(() => validateSetting(model, ...([id, target, value] as unknown as WriteArgs))), label).toBe(code);
      expect(refusal(() => previewSetting(model, ...([id, target, value] as unknown as WriteArgs))), label).toBe(code);
      // A refusal of the value is the write's alone; the read refuses its target the same way otherwise.
      if (value !== "abc") {
        expect((await failed(readAny(c, id, target)))?.code, label).toBe(code);
      }
      expect(unit.calls, label).toEqual([]);
    }
  });

  it("check a valid request without a device, but leave the plan to a dry run, which reads the selectors and sends nothing", async () => {
    const target = { channel: 1, effect: "compander-s", parameter: "release" };
    const args = ["channel.insert-fx.parameter", target, 12.5] as unknown as WriteArgs;
    expect(refusal(() => validateSetting("URX22", ...args))).toBe("planned");
    // The plan needs the live selectors: a connection-free preview refuses it after the static checks.
    expect(refusal(() => previewSetting("URX22", ...args))).toBe("invalid_input");
    const unit = new Unit({ "135:0": RAW["compander-s"] });
    const dry = await dryRunSetting(new OperationContext(unit, "URX22"), ...args);
    expect([dry.requested, dry.planned]).toEqual([12.5, 12]);
    expect(trace(unit)).toEqual(["get 135:0", "get 135:1"]);
    // A mismatch the dry run can check still stops it.
    const other = new Unit({ "135:0": RAW["compander-h"] });
    expect((await failed(dryRunSetting(new OperationContext(other, "URX22"), ...args)))?.code).toBe("precondition_failed");
    expect(trace(other)).toEqual(["get 135:0"]);
  });

  it("leave an affected check unverified after unsent writes, still reading every selector, and fail an unaffected one (O13)", async () => {
    const run = async (values: Record<string, unknown>, affected: (AffectedConditions extends ReadonlySet<infer E> ? E : never)[]) => {
      const unit = new Unit(values);
      const result = await dryRunSettingAfter(
        new OperationContext(unit, "URX44V"),
        new Set(affected),
        ...(["bus.insert-fx.parameter", { bus: "mix-1", effect: "compander-h", parameter: "gain" }, -6] as unknown as WriteArgs),
      ).then(
        (plan) => ({ planned: plan.planned, unverified: plan.unverified }),
        (error: unknown) => ({ code: operationFailureOf(error)?.code }),
      );
      return { result, trace: trace(unit) };
    };
    const all = ["get 671:0", "get 578:0", "get 671:2"];
    // The target's own selector holds none now, but an earlier write can change it.
    expect(await run({ "671:0": NONE }, ["insert_type_matches"])).toEqual({ result: { planned: -6, unverified: ["insert_type_matches"] }, trace: all });
    // Another holder conflicts now, but an earlier write can change it (the set names it).
    expect(await run({ "671:0": RAW["compander-h"], "578:0": RAW["multi-band-comp"] }, ["insert_layout_compatible", "insert-holder output stereo"])).toEqual({
      result: { planned: -6, unverified: ["insert_layout_compatible"] },
      trace: all,
    });
    expect(
      await run({ "671:0": RAW["multi-band-comp"], "578:0": RAW["multi-band-comp"] }, [
        "insert_type_matches",
        "insert_layout_compatible",
        "insert-holder output mix-1",
        "insert-holder output stereo",
      ]),
    ).toEqual({ result: { planned: -6, unverified: ["insert_type_matches", "insert_layout_compatible"] }, trace: all });
    expect(await run({ "671:0": RAW["compander-h"], "671:2": RAW["multi-band-comp"] }, ["insert_layout_compatible", "insert-holder output *"])).toEqual({
      result: { planned: -6, unverified: ["insert_layout_compatible"] },
      trace: all,
    });
    // A conflict at a holder the set does not name still fails: none named, or another one named.
    expect(await run({ "671:0": RAW["compander-h"], "578:0": RAW["multi-band-comp"] }, ["insert_layout_compatible"])).toEqual({
      result: { code: "precondition_failed" },
      trace: ["get 671:0", "get 578:0"],
    });
    expect(await run({ "671:0": RAW["compander-h"], "578:0": RAW["multi-band-comp"] }, ["insert_layout_compatible", "insert-holder output mix-2"])).toEqual({
      result: { code: "precondition_failed" },
      trace: ["get 671:0", "get 578:0"],
    });
    // An affected check that holds now is still unverified; an unaffected mismatch still fails.
    expect(await run({ "671:0": RAW["compander-h"] }, ["insert_layout_compatible"])).toEqual({
      result: { planned: -6, unverified: ["insert_layout_compatible"] },
      trace: all,
    });
    expect(await run({ "671:0": NONE }, ["insert_layout_compatible"])).toEqual({ result: { code: "precondition_failed" }, trace: ["get 671:0"] });
    expect(await run({ "671:0": RAW["compander-h"], "578:0": RAW["multi-band-comp"] }, ["insert_type_matches"])).toEqual({
      result: { code: "precondition_failed" },
      trace: ["get 671:0", "get 578:0"],
    });
    // An invalid selector is an error, affected or not.
    expect(await run({ "671:0": RAW["compander-h"], "578:0": "5" }, ["insert_type_matches", "insert_layout_compatible"])).toEqual({
      result: { code: "invalid_response" },
      trace: ["get 671:0", "get 578:0"],
    });
  });

  it("stop a dry run at a conflict no earlier write can change, in any reading order, and leave one it can change unverified (O13)", async () => {
    const BUSES = ["stereo", "mix-1", "mix-2"] as const;
    const SELECTOR = { stereo: "578:0", "mix-1": "671:0", "mix-2": "671:2" } as const;
    const orders = BUSES.flatMap((target) => BUSES.filter((bus) => bus !== target).map((changed) => [target, changed, BUSES.find((bus) => bus !== target && bus !== changed) as (typeof BUSES)[number]] as const));
    expect(orders.length).toBe(6);
    for (const model of MODELS) {
      for (const [target, changed, remaining] of orders) {
        // An earlier unsent line sets `changed`'s type; the dry run then plans `target`'s Compander gain.
        const pending = new PendingEffects();
        pending.add({ setting: "bus.insert-fx.type", target: { bus: changed } });
        const step = { setting: "bus.insert-fx.parameter", target: { bus: target, effect: "compander-h", parameter: "gain" } };
        const affected = pending.affecting(step);
        expect([...affected], `${target} after ${changed}`).toEqual(["insert_layout_compatible", `insert-holder output ${changed}`]);
        // The set as PendingEffects gives it, and copies of it: the holders it names are its elements.
        const forms = [affected, new Set(affected), structuredClone(affected), new Set([...affected].reverse())];
        const run = async (conflicting: readonly string[]) => {
          const results = new Set<string>();
          for (const form of forms) results.add(await runWith(form, conflicting));
          expect(results.size, `${model} ${target} after ${changed} ${conflicting.join(",")}`).toBe(1);
          return [...results][0];
        };
        const runWith = async (form: AffectedConditions, conflicting: readonly string[]) => {
          const unit = new Unit({
            [SELECTOR[target]]: RAW["compander-h"],
            ...Object.fromEntries(conflicting.map((bus) => [SELECTOR[bus as (typeof BUSES)[number]], RAW["multi-band-comp"]])),
          });
          const result = await dryRunSettingAfter(new OperationContext(unit, model), form, ...([step.setting, step.target, -6] as unknown as WriteArgs)).then(
            (plan) => `planned ${plan.planned} ${plan.unverified.join(",")}`,
            (error: unknown) => `${operationFailureOf(error)?.code}`,
          );
          expect(unit.calls.filter((call) => call.value !== undefined), model).toEqual([]);
          return result;
        };
        const label = `${model} ${target} after ${changed}, ${remaining} unchanged`;
        expect(await run([remaining]), label).toBe("precondition_failed");
        expect(await run([remaining, changed]), label).toBe("precondition_failed");
        expect(await run([changed]), label).toBe("planned -6 insert_layout_compatible");
        expect(await run([]), label).toBe("planned -6 insert_layout_compatible");
      }
    }
    // A rate change can change every holder: any conflict is then unverified.
    const pending = new PendingEffects();
    pending.add({ setting: "device.sample-rate", target: {} });
    const step = { setting: "bus.insert-fx.parameter", target: { bus: "stereo", effect: "compander-h", parameter: "gain" } };
    const unit = new Unit({ "578:0": RAW["compander-h"], "671:2": RAW["multi-band-comp"] });
    const plan = await dryRunSettingAfter(new OperationContext(unit, "URX22"), pending.affecting(step), ...([step.setting, step.target, -6] as unknown as WriteArgs));
    expect([plan.planned, plan.unverified]).toEqual([-6, ["insert_type_matches", "insert_layout_compatible"]]);
  });

  it("mark a holder's type, and the other holders' layout, after the writes that can change a selector (O13, W4)", () => {
    const affecting = (writes: { setting: string; target: object | null; requested?: unknown }[], step: { setting: string; target: object }) => {
      const pending = new PendingEffects();
      for (const write of writes) pending.add(write);
      return [...pending.affecting(step)];
    };
    const conditions = (...args: Parameters<typeof affecting>) => affecting(...args).filter((each) => !each.startsWith("insert-holder "));
    const holders = (...args: Parameters<typeof affecting>) => affecting(...args).filter((each) => each.startsWith("insert-holder "));
    const ch = (channel: number) => ({ setting: "channel.insert-fx.parameter", target: { channel, effect: "compander-h", parameter: "gain" } });
    const bus = (name: string) => ({ setting: "bus.insert-fx.parameter", target: { bus: name, effect: "compander-h", parameter: "gain" } });
    const type = "insert_type_matches";
    const layout = "insert_layout_compatible";
    expect(conditions([], ch(1))).toEqual([]);
    expect(conditions([{ setting: "channel.insert-fx.type", target: { channel: 1 } }], ch(1))).toEqual([type]);
    expect(conditions([{ setting: "channel.insert-fx.type", target: { channel: 2 } }], ch(1))).toEqual([layout]);
    expect(conditions([{ setting: "channel.insert-fx.type", target: { channel: 1 } }, { setting: "channel.insert-fx.type", target: { channel: 3 } }], ch(1))).toEqual([type, layout]);
    // The domain's holders a write can change come with the conditions.
    expect(holders([{ setting: "channel.insert-fx.type", target: { channel: 1 } }, { setting: "channel.insert-fx.type", target: { channel: 3 } }], ch(1))).toEqual([
      "insert-holder input 1",
      "insert-holder input 3",
    ]);
    expect(holders([{ setting: "bus.insert-fx.type", target: { bus: "mix-1" } }, { setting: "channel.insert-fx.type", target: { channel: 2 } }], bus("stereo"))).toEqual([
      "insert-holder output mix-1",
    ]);
    expect(holders([{ setting: "device.sample-rate", target: {} }], bus("mix-2"))).toEqual(["insert-holder output *"]);
    // A stereo link clears or copies both members' selections.
    expect(conditions([{ setting: "channel.stereo-link", target: { channel: 3 } }], ch(4))).toEqual([type, layout]);
    expect(conditions([{ setting: "channel.stereo-link", target: { channel: 3 } }], ch(1))).toEqual([layout]);
    // The input and output domains are separate.
    expect(conditions([{ setting: "channel.insert-fx.type", target: { channel: 1 } }], bus("stereo"))).toEqual([]);
    expect(conditions([{ setting: "bus.insert-fx.type", target: { bus: "mix-1" } }], bus("mix-1"))).toEqual([type]);
    expect(conditions([{ setting: "bus.insert-fx.type", target: { bus: "mix-1" } }], bus("stereo"))).toEqual([layout]);
    expect(conditions([{ setting: "bus.insert-fx.type", target: { bus: "mix-1" } }], ch(1))).toEqual([]);
    // A rate change can deselect any holder's effect; a Follow USB write that requests Off cannot change the rate.
    expect(conditions([{ setting: "device.sample-rate", target: {} }], ch(2))).toEqual([type, layout]);
    expect(conditions([{ setting: "device.sample-rate", target: {} }], bus("mix-2"))).toEqual([type, layout]);
    expect(conditions([{ setting: "device.follow-usb", target: {} }], bus("stereo"))).toEqual([type, layout]);
    expect(conditions([{ setting: "device.follow-usb", target: {}, requested: false }], bus("stereo"))).toEqual([]);
    // An unrelated write, or one to the parameter itself, changes no selector.
    expect(conditions([{ setting: "channel.name", target: { channel: 1 } }, ch(1)], ch(1))).toEqual([]);
    expect(conditions([{ setting: "channel.insert-fx.on", target: { channel: 1 } }], ch(1))).toEqual([]);
  });
});
