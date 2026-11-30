// The values stored at the addresses a write sends to, read and written back
// as the unit returns them (readStoredValues, writeStoredValues): the same
// addresses as writeAddressesOf, each with the kind of value its read takes;
// the setting's own read or write prerequisites first, refusing as they do,
// then one request per address, nothing decoded or planned and nothing sent
// once the operation has stopped; every value checked and copied by the
// handler before any request, a name's numeric preset index refused as the
// unit refuses it, and the accepted steps kept when a later one fails.

import { describe, expect, it } from "vitest";
import { FX_RETURN_RULES } from "../src/catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES } from "../src/catalog/insert-fx.js";
import { MODELS } from "../src/catalog/models.js";
import type { FxParameterRule, InsertParameterRule } from "../src/catalog/rules.js";
import { settingDefinitions, type SettingDefinitionBase, type SettingId } from "../src/catalog/settings.js";
import { insertParameterOrder } from "../src/composition/order.js";
import { targetsOf } from "../src/composition/targets.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import * as operations from "../src/operations/index.js";
import { readSetting, readStoredValues, settingHandlers, writeAddressesOf, writeSetting, writeStoredValues, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import type { StoredAddress, StoredValue } from "../src/operations/rules.js";
import { FakeTransport } from "./fake-transport.js";

const read = (value: unknown) => ({ kind: "success", value, evidence: { state: "read" } });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "400" } };
const at = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
const numeric = (value: string): StoredValue => ({ kind: "numeric", value });
const text = (value: string): StoredValue => ({ kind: "text", value });
const NAMES: readonly SettingId[] = ["channel.name", "bus.name"];
const FX: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
const NONE = "4294967295";
const refusal = (run: () => unknown) => {
  try {
    run();
    return null;
  } catch (error) {
    return operationFailureOf(error)?.code ?? "thrown";
  }
};
async function failed(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => operationFailureOf(error)?.code ?? "thrown");
const storedAddresses = (model: string, id: SettingId, target: unknown): readonly StoredAddress[] =>
  (settingHandlers[id] as unknown as { storedAddresses: (model: string, target: unknown) => readonly StoredAddress[] }).storedAddresses(model, target);

/** A unit answering each numeric read from `values` by "paramId:y" (the Insert-FX selectors none, the rest 0) and accepting every write. */
class Unit extends FakeTransport {
  constructor(readonly values: Readonly<Record<string, string>> = {}) {
    super();
    this.timers = false;
  }
  override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
    this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
    return Promise.resolve(read(this.values[`${address.paramId}:${address.y}`] ?? ([135, 578, 671].includes(address.paramId) ? NONE : "0")));
  }
  override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
    this.calls.push({ method: "setNumeric", address: address as never, value, ticket: request.requestTicket });
    return Promise.resolve(accepted);
  }
}
const trace = (unit: FakeTransport) => unit.calls.map(({ method, address, value }) => `${method} ${address.paramId}:${address.x}:${address.y}${value === undefined ? "" : ` ${value}`}`);
const reads = (unit: FakeTransport) => trace(unit).filter((call) => call.startsWith("get"));
const sets = (unit: FakeTransport) => trace(unit).filter((call) => call.startsWith("set"));

/** Every writable setting's targets on `model`: its enumerated ones, and each FX-return and Insert-FX parameter of each effect. */
function* writableTargets(model: string): Generator<[SettingId, object]> {
  for (const [id, definition] of Object.entries(settingDefinitions) as [SettingId, SettingDefinitionBase][]) {
    if (!definition.writable) continue;
    for (const target of targetsOf(definition.rule, model as never)) yield [id, target];
  }
  for (const [bus, address] of Object.entries(FX.buses)) {
    for (const [effect, rule] of Object.entries(FX.effects)) {
      if (address === undefined || rule?.selector[bus] === undefined) continue;
      for (const parameter of Object.keys(rule.parameters)) yield ["bus.fx.parameter", { bus, effect, parameter }];
    }
  }
  for (const [setting, holder] of [
    ["channel.insert-fx.parameter", { channel: 1 }],
    ["bus.insert-fx.parameter", { bus: "stereo" }],
  ] as const) {
    const rule: InsertParameterRule = INSERT_FX_PARAMETER_RULES[setting];
    for (const effect of Object.keys(rule.effects)) {
      for (const { parameter, band } of insertParameterOrder(setting, effect)) yield [setting, { ...holder, effect, parameter, ...(band === undefined ? {} : { band }) }];
    }
  }
}

/** The FX-return selector of `effect` at `bus`, by its "paramId:y". */
function selected(bus: string, effect: string): Record<string, string> {
  const selector = (FX.buses[bus] as { selector: number }).selector;
  return { [`${selector}:0`]: (FX.effects[effect] as { selector: Record<string, string> }).selector[bus] as string };
}

describe("the values stored where a write sends (readStoredValues, writeStoredValues)", () => {
  it("are public from ./operations", () => {
    expect(operations.readStoredValues).toBe(readStoredValues);
    expect(operations.writeStoredValues).toBe(writeStoredValues);
  });

  it("are stored at the addresses a write sends to, in its order and after its checks, each of the kind its read takes", () => {
    let named = 0;
    for (const model of MODELS) {
      for (const [id, target] of writableTargets(model)) {
        const label = `${model} ${id} ${JSON.stringify(target)}`;
        const refused = refusal(() => writeAddressesOf(model, id, target));
        expect(refusal(() => storedAddresses(model, id, target)), label).toBe(refused);
        if (refused !== null) continue;
        const stored = storedAddresses(model, id, target);
        expect(stored.map(({ at: address }) => address), label).toEqual(writeAddressesOf(model, id, target));
        // A name, a string (a knob component, a text-index such as an SSMCS preset), or a number.
        const locate = (settingHandlers[id] as { locate?: (model: string, target: unknown) => { text: boolean } }).locate;
        const kind = NAMES.includes(id) ? "name" : id === "knob.assignment" || locate?.(model, target).text === true ? "text" : "numeric";
        expect(new Set(stored.map((each) => each.kind)), label).toEqual(new Set([kind]));
        named += 1;
      }
    }
    expect(named).toBeGreaterThan(2000);
  });

  it("read each address as the unit returns it, undecoded", async () => {
    // A selection the write cannot give back reads as its number.
    const panel = new FakeTransport().script("getNumeric", read("0"));
    expect(await readStoredValues(new OperationContext(panel, "URX44V"), "panel.stereo-selection", {})).toEqual([numeric("0")]);
    expect(panel.calls.map(({ method, address }) => ({ method, address }))).toEqual([{ method: "getNumeric", address: at(762, 0) }]);
    // A name: its text, or its numeric preset index as a number.
    const names = new FakeTransport().script("getName", read({ kind: "text", value: " 5/ 6" }), read({ kind: "integer", value: "9223372036854775807" }));
    expect(await readStoredValues(new OperationContext(names, "URX44"), "channel.name", { channel: 5 })).toEqual([text(" 5/ 6")]);
    expect(await readStoredValues(new OperationContext(names, "URX44"), "channel.name", { channel: 1 })).toEqual([numeric("9223372036854775807")]);
    expect(names.calls.every(({ method }) => method === "getName")).toBe(true);
    // A knob assignment: its three strings, a triple the write does not list included.
    const knob = new FakeTransport().script("getText", read("No Assign"), read("Screen"), read(""));
    const values = await readStoredValues(new OperationContext(knob, "URX44"), "knob.assignment", { bank: 1, knob: "c" });
    expect(values).toEqual([text("No Assign"), text("Screen"), text("")]);
    expect(Object.isFrozen(values) && values.every((value) => Object.isFrozen(value))).toBe(true);
    expect(knob.calls.map(({ address }) => address)).toEqual(writeAddressesOf("URX44", "knob.assignment", { bank: 1, knob: "c" }));
    // A delay HPF raw read as THRU is kept as stored, after the selector check its read makes.
    const delay = new Unit({ ...selected("fx-2", "mono-delay"), "685:9": "3" });
    expect(await readStoredValues(new OperationContext(delay, "URX44V"), "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" })).toEqual([numeric("3")]);
  });

  it("make the requests the setting's own read and write make before their leaf, and refuse where they refuse, with no write", async () => {
    const delay = { bus: "fx-2", effect: "mono-delay", parameter: "hpf" };
    const time = { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" };
    const compander = { channel: 1, effect: "compander-s", parameter: "attack" };
    const geqOn = { bus: "mix-1", side: "left" };
    const gain = { bus: "mix-1", side: "left", band: "1000" };
    const cases: [string, string, SettingId, object, unknown, readonly StoredValue[], Record<string, string>, string | null][] = [
      ["an FX-return parameter of the effect selected", "URX44V", "bus.fx.parameter", delay, "thru", [numeric("3")], selected("fx-2", "mono-delay"), null],
      ["an FX-return parameter of another effect", "URX44V", "bus.fx.parameter", delay, "thru", [numeric("3")], selected("fx-2", "rev-r3-hall"), "precondition_failed"],
      ["a REV-X time, its Room Size read first", "URX44", "bus.fx.parameter", time, 2.51, [numeric("22")], selected("fx-1", "rev-x-hall"), null],
      ["an Insert-FX parameter of the effect held", "URX44", "channel.insert-fx.parameter", compander, 1, [numeric("1")], { "135:0": "1794" }, null],
      ["an Insert-FX parameter of an effect not held", "URX44", "channel.insert-fx.parameter", compander, 1, [numeric("1")], {}, "precondition_failed"],
      ["a GEQ switch with the GEQ selected", "URX44", "bus.geq.on", geqOn, true, [numeric("1")], { "590:0": "2" }, null],
      ["a GEQ switch with the PEQ selected", "URX44", "bus.geq.on", geqOn, true, [numeric("1")], { "590:0": "0" }, "precondition_failed"],
      ["a GEQ gain within the Limit", "URX44", "bus.geq.gain", gain, 3, [numeric("300")], { "590:0": "2", "894:0": "0" }, null],
      ["a GEQ gain with the PEQ selected", "URX44", "bus.geq.gain", gain, 3, [numeric("300")], { "590:0": "0" }, "precondition_failed"],
      ["a sample rate while Follow USB is off", "URX44", "device.sample-rate", {}, 48000, [numeric("1")], { "848:0": "0", "836:0": "0", "766:0": "48000" }, null],
      ["a sample rate while Follow USB is on", "URX44", "device.sample-rate", {}, 48000, [numeric("1")], { "848:0": "1", "836:0": "0", "766:0": "48000" }, "precondition_failed"],
      ["a Follow USB while the recorder records", "URX44", "device.follow-usb", {}, true, [numeric("1")], { "836:0": "3" }, null],
    ];
    for (const [label, model, id, target, value, stored, values, refused] of cases) {
      const own = new Unit(values);
      const raw = new Unit(values);
      expect(await codeOf(readStoredValues(new OperationContext(raw, model), id, target)), label).toBe(await codeOf(readSetting(new OperationContext(own, model), ...([id, target] as unknown as ReadArgs))));
      expect(trace(raw), label).toEqual(trace(own));
      const ownWrite = new Unit(values);
      const rawWrite = new Unit(values);
      expect(await codeOf(writeSetting(new OperationContext(ownWrite, model), ...([id, target, value] as unknown as WriteArgs))), label).toBe(refused);
      expect(await codeOf(writeStoredValues(new OperationContext(rawWrite, model), id, target, stored)), label).toBe(refused);
      expect(reads(rawWrite), label).toEqual(reads(ownWrite));
      const [leaf] = writeAddressesOf(model, id, target);
      expect(sets(rawWrite), label).toEqual(refused === null ? [`setNumeric ${leaf?.paramId}:${leaf?.x}:${leaf?.y} ${stored[0]?.value}`] : []);
    }
  });

  it("refuse a GEQ gain the side's current Limit does not allow, with no write, and keep one off the grid", async () => {
    const target = { bus: "mix-1", side: "left", band: "1000" };
    const [leaf] = writeAddressesOf("URX44", "bus.geq.gain", target);
    for (const [raw, limit, code] of [
      ["1600", "0", "invalid_input"],
      ["700", "2", "invalid_input"],
      ["-650", "2", "invalid_input"],
      ["125", "2", null],
    ] as const) {
      const unit = new Unit({ "590:0": "2", "894:0": limit });
      expect(await codeOf(writeStoredValues(new OperationContext(unit, "URX44"), "bus.geq.gain", target, [numeric(raw)])), raw).toBe(code);
      expect(sets(unit), raw).toEqual(code === null ? [`setNumeric ${leaf?.paramId}:${leaf?.x}:${leaf?.y} ${raw}`] : []);
    }
  });

  it("fail a knob read whole with its own cause at the component that failed, reading nothing after it, and blame none when stopped between", async () => {
    for (const [index, component] of ["function", "parameter1", "parameter2"].entries()) {
      const unit = new FakeTransport().script("getText", ...[read("No Assign"), read("Screen")].slice(0, index), rejected);
      const failure = await failed(readStoredValues(new OperationContext(unit, "URX44"), "knob.assignment", { bank: 1, knob: "a" }));
      expect(failure?.code).toBe("device_rejected");
      expect(failure?.progress).toEqual({ failedComponent: component });
      expect(unit.calls.length).toBe(index + 1);
    }
    for (const after of [0, 1, 2]) {
      const unit = new FakeTransport();
      const context = new OperationContext(unit, "URX44");
      let answered = 0;
      unit.getText = (address, request) => {
        unit.calls.push({ method: "getText", address, ticket: request.requestTicket });
        answered += 1;
        if (answered === after) context.cancel("interrupted");
        return Promise.resolve(read("No Assign"));
      };
      if (after === 0) context.cancel("interrupted");
      const failure = await failed(readStoredValues(context, "knob.assignment", { bank: 1, knob: "a" }));
      expect(failure?.code).toBe("interrupted");
      expect(failure?.cancelled).toBe(true);
      expect(failure?.progress).toEqual({ failedComponent: null });
      expect(unit.calls.length).toBe(after);
    }
    // A MIX name or color reads both instances as one composite (F03-G, O12): the same failures, by instance.
    for (const [id, method, value] of [
      ["bus.name", "getName", { kind: "success", value: { kind: "text", value: "MIX1" }, evidence: { state: "read" } }],
      ["bus.color", "getNumeric", read("3")],
    ] as const) {
      for (const [index, component] of ["instance-1", "instance-2"].entries()) {
        const unit = new FakeTransport().script(method, ...[value].slice(0, index), rejected);
        const failure = await failed(readStoredValues(new OperationContext(unit, "URX22"), id, { bus: "mix-2" }));
        expect([failure?.code, failure?.progress], `${id} ${component}`).toEqual(["device_rejected", { failedComponent: component }]);
        expect(unit.calls.map((call) => call.address.y), `${id} ${component}`).toEqual(["2", "3"].slice(0, index + 1));
      }
      for (const after of [0, 1]) {
        const unit = new FakeTransport();
        const context = new OperationContext(unit, "URX22");
        let answered = 0;
        unit[method] = (address, request) => {
          unit.calls.push({ method, address, ticket: request.requestTicket });
          answered += 1;
          if (answered === after) context.cancel("interrupted");
          return Promise.resolve(value);
        };
        if (after === 0) context.cancel("interrupted");
        const failure = await failed(readStoredValues(context, id, { bus: "mix-1" }));
        expect([failure?.code, failure?.cancelled, failure?.progress], `${id} after ${after}`).toEqual(["interrupted", true, { failedComponent: null }]);
        expect(unit.calls.length, `${id} after ${after}`).toBe(after);
      }
    }
    expect((await failed(readStoredValues(new OperationContext(new FakeTransport(), "URX44"), "recorder.state", {})))?.code).toBe("unsupported_operation");
    expect((await failed(readStoredValues(new OperationContext(new FakeTransport(), "URX44"), "channel.fader", { channel: 99 })))?.code).toBe("invalid_input");
  });

  it("write each value back as given, one request per address in order, with no plan", async () => {
    const panel = new FakeTransport().script("setNumeric", accepted);
    const stored = [numeric("0")];
    const result = await writeStoredValues(new OperationContext(panel, "URX44V"), "panel.stereo-selection", {}, stored);
    expect(panel.calls.map(({ method, address, value }) => ({ method, address, value }))).toEqual([{ method: "setNumeric", address: at(762, 0), value: "0" }]);
    expect(result).toEqual({ requested: stored, planned: stored, outcome: "accepted" });
    // The values sent are a copy: a later edit of the caller's array changes nothing.
    expect(Object.isFrozen(result.planned)).toBe(true);
    // A name's text as text, unchanged: an empty name and spaces included.
    const name = new FakeTransport().script("setText", accepted, accepted);
    await writeStoredValues(new OperationContext(name, "URX44"), "channel.name", { channel: 5 }, [text(" 5/ 6")]);
    await writeStoredValues(new OperationContext(name, "URX44"), "bus.name", { bus: "stereo" }, [text("")]);
    expect(name.calls.map(({ method, value }) => ({ method, value }))).toEqual([
      { method: "setText", value: " 5/ 6" },
      { method: "setText", value: "" },
    ]);
    // A knob assignment the write does not list: its three strings in order, each a step named by its component.
    const knob = new FakeTransport().script("setText", accepted, accepted, accepted);
    const triple = [text("No Assign"), text("Screen"), text("")];
    const written = await writeStoredValues(new OperationContext(knob, "URX44"), "knob.assignment", { bank: 1, knob: "c" }, triple);
    expect(knob.calls.map(({ address, value }) => ({ address, value }))).toEqual([
      { address: at(770, 2), value: "No Assign" },
      { address: at(771, 2), value: "Screen" },
      { address: at(772, 2), value: "" },
    ]);
    expect(written.steps).toEqual([
      { component: "function", requested: "No Assign", planned: "No Assign", outcome: "accepted" },
      { component: "parameter1", requested: "Screen", planned: "Screen", outcome: "accepted" },
      { component: "parameter2", requested: "", planned: "", outcome: "accepted" },
    ]);
  });

  it("refuse before any request a value of another kind or count, and a name's numeric preset index as unsupported", async () => {
    const none = new FakeTransport();
    const context = new OperationContext(none, "URX44");
    const fader = { channel: 1 };
    for (const [stored, code] of [
      [[], "invalid_input"],
      [[numeric("1"), numeric("2")], "invalid_input"],
      [[text("1")], "invalid_input"],
      [[{ kind: "numeric", value: "1.5" }], "invalid_input"],
      [[{ kind: "numeric", value: 1 }], "invalid_input"],
      [[{ kind: "numeric", value: "1", extra: true }], "invalid_input"],
      [[{ kind: "other", value: "1" }], "invalid_input"],
      [[null], "invalid_input"],
      ["0", "invalid_input"],
    ] as const) {
      expect((await failed(writeStoredValues(context, "channel.fader", fader, stored as never)))?.code, JSON.stringify(stored)).toBe(code);
    }
    expect((await failed(writeStoredValues(context, "channel.name", { channel: 1 }, [numeric("0")])))?.code).toBe("unsupported_operation");
    expect((await failed(writeStoredValues(context, "knob.assignment", { bank: 1, knob: "a" }, [text("No Assign"), numeric("0"), text("")])))?.code).toBe("invalid_input");
    expect((await failed(writeStoredValues(context, "recorder.state", {}, [numeric("0")])))?.code).toBe("unsupported_operation");
    // A value is checked before the prerequisites: no selector read either.
    expect((await failed(writeStoredValues(context, "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" }, [text("3")])))?.code).toBe("invalid_input");
    expect(none.calls).toEqual([]);
  });

  it("check and copy the values in the handler itself before any request, through either entry", async () => {
    const write = (id: SettingId) => (settingHandlers[id] as unknown as { writeStored: (context: OperationContext, target: unknown, stored: unknown) => Promise<unknown> }).writeStored;
    const cases: [SettingId, object, unknown, string][] = [
      ["channel.name", { channel: 1 }, [numeric("0")], "unsupported_operation"],
      ["bus.name", { bus: "stereo" }, [numeric("0")], "unsupported_operation"],
      ["channel.fader", { channel: 1 }, [text("0")], "invalid_input"],
      ["channel.fader", { channel: 1 }, [{ kind: "numeric", value: "1.5" }], "invalid_input"],
      ["channel.fader", { channel: 1 }, [numeric("1"), numeric("2")], "invalid_input"],
      ["channel.fader", { channel: 1 }, [], "invalid_input"],
      ["knob.assignment", { bank: 1, knob: "a" }, [text("No Assign"), numeric("0"), text("")], "invalid_input"],
      ["bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" }, [text("3")], "invalid_input"],
      ["bus.geq.on", { bus: "mix-1", side: "left" }, [text("1")], "invalid_input"],
      ["bus.geq.gain", { bus: "mix-1", side: "left", band: "1000" }, [text("1")], "invalid_input"],
      ["device.sample-rate", {}, [text("1")], "invalid_input"],
    ];
    for (const [id, target, stored, code] of cases) {
      for (const entry of [(context: OperationContext) => write(id).call(settingHandlers[id], context, target, stored), (context: OperationContext) => writeStoredValues(context, id, target, stored as never)]) {
        const unit = new Unit();
        expect(await codeOf(entry(new OperationContext(unit, "URX44V"))), `${id} ${JSON.stringify(stored)}`).toBe(code);
        expect(unit.calls, `${id} ${JSON.stringify(stored)}`).toEqual([]);
      }
    }
    // The values are fixed when the write is called: a later edit of the caller's values changes neither what is sent nor what is reported.
    const knob = new Unit();
    const stored: { kind: "text"; value: string }[] = [{ kind: "text", value: "No Assign" }, { kind: "text", value: "Screen" }, { kind: "text", value: "C" }];
    knob.setText = (address, value, request) => {
      knob.calls.push({ method: "setText", address, value, ticket: request.requestTicket });
      (stored[2] as { value: string }).value = "changed";
      return Promise.resolve(accepted);
    };
    const written = (await write("knob.assignment").call(settingHandlers["knob.assignment"], new OperationContext(knob, "URX44"), { bank: 1, knob: "c" }, stored)) as { steps: { planned: string }[] };
    expect(knob.calls.map((call) => call.value)).toEqual(["No Assign", "Screen", "C"]);
    expect(written.steps.map((step) => step.planned)).toEqual(["No Assign", "Screen", "C"]);
    const rate = new Unit({ "848:0": "0", "836:0": "0" });
    const rates = [numeric("1")];
    const pending = writeStoredValues(new OperationContext(rate, "URX44"), "device.sample-rate", {}, rates);
    (rates as StoredValue[])[0] = numeric("3");
    await pending;
    expect(sets(rate)).toEqual(["setNumeric 766:0:0 1"]);
  });

  it("send no request once the operation has stopped, a prerequisite read included, and keep the first stopping cause", async () => {
    const cases: [string, string, SettingId, object, Record<string, string>, number][] = [
      ["a fader", "URX44", "channel.fader", { channel: 1 }, {}, 1],
      ["an FX-return parameter", "URX44V", "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" }, selected("fx-2", "mono-delay"), 2],
      ["a REV-X time", "URX44", "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" }, selected("fx-1", "rev-x-hall"), 3],
      ["an Insert-FX parameter", "URX44", "channel.insert-fx.parameter", { channel: 1, effect: "compander-s", parameter: "attack" }, { "135:0": "1794" }, 5],
    ];
    for (const [label, model, id, target, values, requests] of cases) {
      // Stopped before the first request, and after each one the read makes.
      for (let after = 0; after < requests; after += 1) {
        const unit = new Unit(values);
        const context = new OperationContext(unit, model);
        const answer = unit.getNumeric.bind(unit);
        unit.getNumeric = (address, request) => {
          const answered = answer(address, request);
          if (unit.calls.length === after) context.cancel("interrupted");
          return answered;
        };
        if (after === 0) context.cancel("interrupted");
        const failure = await failed(readStoredValues(context, id, target));
        expect({ code: failure?.code, cancelled: failure?.cancelled }, `${label} after ${after}`).toEqual({ code: "interrupted", cancelled: true });
        expect(unit.calls.length, `${label} after ${after}`).toBe(after);
      }
      // Unstopped, the read makes exactly those requests.
      const unit = new Unit(values);
      await readStoredValues(new OperationContext(unit, model), id, target);
      expect(unit.calls.length, label).toBe(requests);
    }
    // A write back's prerequisite read is not made either once stopped, a guard's latched stop included: each a cancellation.
    const delay = { bus: "fx-2", effect: "mono-delay", parameter: "hpf" };
    for (const stop of [(context: OperationContext) => context.cancel("interrupted"), (context: OperationContext) => context.latch("precondition_failed")]) {
      const unit = new Unit(selected("fx-2", "mono-delay"));
      const context = new OperationContext(unit, "URX44V");
      stop(context);
      const failure = await failed(writeStoredValues(context, "bus.fx.parameter", delay, [numeric("3")]));
      expect(failure?.cancelled).toBe(true);
      expect(unit.calls).toEqual([]);
    }
    // A refusal of the setting's own is no cancellation: another effect selected, or the unit's own rejection.
    const other = await failed(writeStoredValues(new OperationContext(new Unit(selected("fx-2", "rev-r3-hall")), "URX44V"), "bus.fx.parameter", delay, [numeric("3")]));
    expect({ code: other?.code, cancelled: other?.cancelled }).toEqual({ code: "precondition_failed", cancelled: undefined });
    const refused = new FakeTransport().script("getNumeric", rejected);
    const own = await failed(readStoredValues(new OperationContext(refused, "URX44V"), "panel.stereo-selection", {}));
    expect({ code: own?.code, cancelled: own?.cancelled }).toEqual({ code: "device_rejected", cancelled: undefined });
  });

  it("mark a write a guard stops at its send boundary as the cancellation, after a prerequisite read and between steps, and keep the steps accepted", async () => {
    const guard = () => {
      let stop: "precondition_failed" | undefined;
      return { guard: { get stop() { return stop; } }, latch: () => { stop = "precondition_failed"; } };
    };
    // After the FX selector read, through the stored write back, the handler and the ordinary write alike.
    const delay = { bus: "fx-2", effect: "mono-delay", parameter: "hpf" };
    const entries = [
      (context: OperationContext) => writeStoredValues(context, "bus.fx.parameter", delay, [numeric("3")]),
      (context: OperationContext) => (settingHandlers["bus.fx.parameter"] as unknown as { writeStored: (c: OperationContext, t: unknown, s: unknown) => Promise<unknown> }).writeStored(context, delay, [numeric("3")]),
      (context: OperationContext) => writeSetting(context, ...(["bus.fx.parameter", delay, "thru"] as unknown as WriteArgs)),
    ];
    for (const entry of entries) {
      const unit = new Unit(selected("fx-2", "mono-delay"));
      const context = new OperationContext(unit, "URX44V");
      const { guard: own, latch } = guard();
      context.guardWrites(own);
      const answer = unit.getNumeric.bind(unit);
      unit.getNumeric = (address, request) => {
        latch();
        return answer(address, request);
      };
      const failure = await failed(entry(context));
      expect({ code: failure?.code, cancelled: failure?.cancelled, outcome: (failure?.progress as { outcome?: string } | null)?.outcome }).toEqual({ code: "precondition_failed", cancelled: true, outcome: "not_sent" });
      expect([reads(unit).length, sets(unit).length]).toEqual([1, 0]);
    }
    // Before a numeric and a text write with no prerequisite read.
    for (const [id, target, stored] of [
      ["device.auto-power-off", {}, [numeric("1")]],
      ["channel.name", { channel: 1 }, [text("Lead")]],
    ] as const) {
      const unit = new Unit();
      const context = new OperationContext(unit, "URX44V");
      context.guardWrites({ stop: "precondition_failed" });
      const failure = await failed(writeStoredValues(context, id, target, stored));
      expect({ code: failure?.code, cancelled: failure?.cancelled }, id).toEqual({ code: "precondition_failed", cancelled: true });
      expect(unit.calls, id).toEqual([]);
    }
    // Before each knob component: the steps accepted before it kept, the rest unsent.
    for (const before of [0, 1, 2]) {
      const unit = new FakeTransport();
      const context = new OperationContext(unit, "URX44");
      const { guard: own, latch } = guard();
      context.guardWrites(own);
      unit.setText = (address, value, request) => {
        unit.calls.push({ method: "setText", address, value, ticket: request.requestTicket });
        if (unit.calls.length === before) latch();
        return Promise.resolve(accepted);
      };
      if (before === 0) latch();
      const failure = await failed(writeStoredValues(context, "knob.assignment", { bank: 1, knob: "a" }, [text("No Assign"), text("Screen"), text("")]));
      expect(failure?.cancelled, `${before}`).toBe(true);
      expect((failure?.progress as { steps: { outcome: string }[] }).steps.map((step) => step.outcome), `${before}`).toEqual(["accepted", "accepted", "accepted"].map((outcome, index) => (index < before ? outcome : "not_sent")));
      expect(unit.calls.length, `${before}`).toBe(before);
    }
    // The transport's own refusal before sending is no cancellation.
    const refusing = new FakeTransport().script("setNumeric", { kind: "failure", failure: { kind: "cause", code: "precondition_failed", phase: "admission" }, evidence: { state: "not_sent" } });
    const own = await failed(writeStoredValues(new OperationContext(refusing, "URX44V"), "device.auto-power-off", {}, [numeric("1")]));
    expect({ code: own?.code, cancelled: own?.cancelled }).toEqual({ code: "precondition_failed", cancelled: undefined });
  });

  it("fix the address and the values of a device setting's write back at the call, before its prerequisite reads", async () => {
    for (const model of MODELS) {
      for (const id of ["device.sample-rate", "device.follow-usb"] as const) {
        const unit = new Unit({ "848:0": "0", "836:0": "0" });
        const target: Record<string, unknown> = {};
        const pending = writeStoredValues(new OperationContext(unit, model), id, target, [numeric("1")]);
        // The caller takes the object for another setting while the write back reads its prerequisites.
        target["channel"] = 1;
        expect(await codeOf(pending), `${model} ${id}`).toBeNull();
        const [leaf] = writeAddressesOf(model, id, {});
        expect(sets(unit), `${model} ${id}`).toEqual([`setNumeric ${leaf?.paramId}:${leaf?.x}:${leaf?.y} 1`]);
      }
    }
  });

  it("keep the steps accepted before a failed one, leave the rest unsent, and send nothing once a guard stops the write", async () => {
    const partial = new FakeTransport().script("setText", accepted, rejected);
    const failure = await failed(writeStoredValues(new OperationContext(partial, "URX44"), "knob.assignment", { bank: 1, knob: "b" }, [text("No Assign"), text("Screen"), text("")]));
    expect(failure?.code).toBe("device_rejected");
    const progress = failure?.progress as { outcome: string; steps: { component: string; outcome: string; responseCode?: string }[] };
    expect(progress.outcome).toBe("rejected");
    expect(progress.steps.map(({ component, outcome, responseCode }) => ({ component, outcome, responseCode }))).toEqual([
      { component: "function", outcome: "accepted", responseCode: undefined },
      { component: "parameter1", outcome: "rejected", responseCode: "400" },
      { component: "parameter2", outcome: "not_sent", responseCode: undefined },
    ]);
    expect(partial.calls.length).toBe(2);
    // A step whose answer cannot be read may have been taken: uncertain, with no code of the unit's.
    const unreadable = new FakeTransport().script("setText", accepted, { kind: "nonsense" });
    const uncertain = await failed(writeStoredValues(new OperationContext(unreadable, "URX44"), "knob.assignment", { bank: 1, knob: "b" }, [text("No Assign"), text("Screen"), text("")]));
    expect((uncertain?.progress as { steps: { outcome: string; responseCode?: string }[] }).steps.map(({ outcome, responseCode }) => ({ outcome, responseCode }))).toEqual([
      { outcome: "accepted", responseCode: undefined },
      { outcome: "uncertain", responseCode: undefined },
      { outcome: "not_sent", responseCode: undefined },
    ]);
    const single = new FakeTransport().script("setNumeric", rejected);
    const own = await failed(writeStoredValues(new OperationContext(single, "URX44V"), "panel.stereo-selection", {}, [numeric("0")]));
    expect(own?.code).toBe("device_rejected");
    expect((own?.progress as { outcome: string }).outcome).toBe("rejected");
    const guarded = new FakeTransport();
    const context = new OperationContext(guarded, "URX44V");
    context.guardWrites({ stop: "precondition_failed" });
    const stopped = await failed(writeStoredValues(context, "panel.stereo-selection", {}, [numeric("0")]));
    expect(stopped?.code).toBe("precondition_failed");
    expect((stopped?.progress as { outcome: string }).outcome).toBe("not_sent");
    expect(guarded.calls).toEqual([]);
  });
});
