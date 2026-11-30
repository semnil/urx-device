// The values stored at the addresses a write sends to, read and written back
// as the unit returns them (readStoredValues, writeStoredValues): the same
// addresses as writeAddressesOf, each with the kind of value it stores; one
// request per address, nothing decoded or planned and no prerequisite read;
// every value checked before any is sent, a name's numeric preset index
// refused as the unit refuses it, and the accepted steps kept when a later
// one fails.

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
import { readStoredValues, settingHandlers, writeAddressesOf, writeStoredValues } from "../src/operations/registry.js";
import type { StoredAddress, StoredValue } from "../src/operations/rules.js";
import { FakeTransport } from "./fake-transport.js";

const read = (value: unknown) => ({ kind: "success", value, evidence: { state: "read" } });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "400" } };
const at = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
const numeric = (value: string): StoredValue => ({ kind: "numeric", value });
const text = (value: string): StoredValue => ({ kind: "text", value });
const NAMES: readonly SettingId[] = ["channel.name", "bus.name"];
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
const storedAddresses = (model: string, id: SettingId, target: unknown): readonly StoredAddress[] =>
  (settingHandlers[id] as unknown as { storedAddresses: (model: string, target: unknown) => readonly StoredAddress[] }).storedAddresses(model, target);

/** Every writable setting's targets on `model`: its enumerated ones, and each FX-return and Insert-FX parameter of each effect. */
function* writableTargets(model: string): Generator<[SettingId, object]> {
  for (const [id, definition] of Object.entries(settingDefinitions) as [SettingId, SettingDefinitionBase][]) {
    if (!definition.writable) continue;
    for (const target of targetsOf(definition.rule, model as never)) yield [id, target];
  }
  const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
  for (const [bus, address] of Object.entries(fx.buses)) {
    for (const [effect, rule] of Object.entries(fx.effects)) {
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

describe("the values stored where a write sends (readStoredValues, writeStoredValues)", () => {
  it("are public from ./operations", () => {
    expect(operations.readStoredValues).toBe(readStoredValues);
    expect(operations.writeStoredValues).toBe(writeStoredValues);
  });

  it("are stored at the addresses a write sends to, in its order and after its checks, a name as a name, a knob component as a string and every other as a number", () => {
    let named = 0;
    for (const model of MODELS) {
      for (const [id, target] of writableTargets(model)) {
        const label = `${model} ${id} ${JSON.stringify(target)}`;
        const refused = refusal(() => writeAddressesOf(model, id, target));
        expect(refusal(() => storedAddresses(model, id, target)), label).toBe(refused);
        if (refused !== null) continue;
        const stored = storedAddresses(model, id, target);
        expect(stored.map(({ at: address }) => address), label).toEqual(writeAddressesOf(model, id, target));
        // The kind its read takes: a name, a string (a knob component, a text-index such as an SSMCS preset), or a number.
        const locate = (settingHandlers[id] as { locate?: (model: string, target: unknown) => { text: boolean } }).locate;
        const kind = NAMES.includes(id) ? "name" : id === "knob.assignment" || locate?.(model, target).text === true ? "text" : "numeric";
        expect(new Set(stored.map((each) => each.kind)), label).toEqual(new Set([kind]));
        named += 1;
      }
    }
    expect(named).toBeGreaterThan(2000);
  });

  it("read each address once as the unit returns it, undecoded, with no prerequisite read", async () => {
    // A selection the write cannot give back reads as its number.
    const panel = new FakeTransport().script("getNumeric", read("0"));
    expect(await readStoredValues(new OperationContext(panel, "URX44V"), "panel.stereo-selection", {})).toEqual([numeric("0")]);
    expect(panel.calls.map(({ method, address }) => ({ method, address }))).toEqual([{ method: "getNumeric", address: at(762, 0) }]);
    // An FX-return parameter: its slot only, without the selector read its own read and write make first; raw 3 reads as THRU.
    const delay = new FakeTransport().script("getNumeric", read("3"));
    expect(await readStoredValues(new OperationContext(delay, "URX44V"), "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" })).toEqual([numeric("3")]);
    expect(delay.calls.map(({ address }) => address)).toEqual(writeAddressesOf("URX44V", "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" }));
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
  });

  it("fail a read with its own cause, read nothing after it, and read nothing once stopped", async () => {
    const partial = new FakeTransport().script("getText", read("No Assign"), rejected);
    expect((await failed(readStoredValues(new OperationContext(partial, "URX44"), "knob.assignment", { bank: 1, knob: "a" })))?.code).toBe("device_rejected");
    expect(partial.calls.length).toBe(2);
    const stopped = new FakeTransport();
    const context = new OperationContext(stopped, "URX44");
    context.cancel("interrupted");
    expect((await failed(readStoredValues(context, "channel.fader", { channel: 1 })))?.code).toBe("interrupted");
    expect(stopped.calls).toEqual([]);
    expect((await failed(readStoredValues(new OperationContext(new FakeTransport(), "URX44"), "recorder.state", {})))?.code).toBe("unsupported_operation");
    expect((await failed(readStoredValues(new OperationContext(new FakeTransport(), "URX44"), "channel.fader", { channel: 99 })))?.code).toBe("invalid_input");
  });

  it("write each value back as given, one request per address in order, with no plan and no prerequisite read", async () => {
    const panel = new FakeTransport().script("setNumeric", accepted);
    const stored = [numeric("0")];
    const result = await writeStoredValues(new OperationContext(panel, "URX44V"), "panel.stereo-selection", {}, stored);
    expect(panel.calls.map(({ method, address, value }) => ({ method, address, value }))).toEqual([{ method: "setNumeric", address: at(762, 0), value: "0" }]);
    expect(result).toEqual({ requested: stored, planned: stored, outcome: "accepted" });
    // The values sent are a copy: a later edit of the caller's array changes nothing.
    expect(Object.isFrozen(result.planned)).toBe(true);
    const delay = new FakeTransport().script("setNumeric", accepted);
    await writeStoredValues(new OperationContext(delay, "URX44V"), "bus.fx.parameter", { bus: "fx-2", effect: "mono-delay", parameter: "hpf" }, [numeric("3")]);
    expect(delay.calls.map(({ method, value }) => ({ method, value }))).toEqual([{ method: "setNumeric", value: "3" }]);
    // A name's text as text, unchanged: an empty name and spaces included.
    const name = new FakeTransport().script("setText", accepted, accepted);
    await writeStoredValues(new OperationContext(name, "URX44"), "channel.name", { channel: 5 }, [text(" 5/ 6")]);
    await writeStoredValues(new OperationContext(name, "URX44"), "bus.name", { bus: "stereo" }, [text("")]);
    expect(name.calls.map(({ method, value }) => ({ method, value }))).toEqual([
      { method: "setText", value: " 5/ 6" },
      { method: "setText", value: "" },
    ]);
    // A knob assignment the write does not list: its three strings in order, each a step.
    const knob = new FakeTransport().script("setText", accepted, accepted, accepted);
    const triple = [text("No Assign"), text("Screen"), text("")];
    const written = await writeStoredValues(new OperationContext(knob, "URX44"), "knob.assignment", { bank: 1, knob: "c" }, triple);
    expect(knob.calls.map(({ address, value }) => ({ address, value }))).toEqual([
      { address: at(770, 2), value: "No Assign" },
      { address: at(771, 2), value: "Screen" },
      { address: at(772, 2), value: "" },
    ]);
    expect(written.steps?.map(({ requested, outcome }) => ({ requested, outcome }))).toEqual([
      { requested: "No Assign", outcome: "accepted" },
      { requested: "Screen", outcome: "accepted" },
      { requested: "", outcome: "accepted" },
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
    expect(none.calls).toEqual([]);
  });

  it("keep the steps accepted before a failed one, leave the rest unsent, and send nothing once a guard stops the write", async () => {
    const partial = new FakeTransport().script("setText", accepted, rejected);
    const failure = await failed(writeStoredValues(new OperationContext(partial, "URX44"), "knob.assignment", { bank: 1, knob: "b" }, [text("No Assign"), text("Screen"), text("")]));
    expect(failure?.code).toBe("device_rejected");
    const progress = failure?.progress as { outcome: string; steps: { outcome: string; responseCode?: string }[] };
    expect(progress.outcome).toBe("rejected");
    expect(progress.steps.map(({ outcome, responseCode }) => ({ outcome, responseCode }))).toEqual([
      { outcome: "accepted", responseCode: undefined },
      { outcome: "rejected", responseCode: "400" },
      { outcome: "not_sent", responseCode: undefined },
    ]);
    expect(partial.calls.length).toBe(2);
    // A step whose answer cannot be read may have been taken: uncertain, with no code of the unit's.
    const unreadable = new FakeTransport().script("setText", accepted, { kind: "nonsense" });
    const uncertain = await failed(writeStoredValues(new OperationContext(unreadable, "URX44"), "knob.assignment", { bank: 1, knob: "b" }, [text("No Assign"), text("Screen"), text("")]));
    expect((uncertain?.progress as { outcome: string; steps: { outcome: string; responseCode?: string }[] }).steps.map(({ outcome, responseCode }) => ({ outcome, responseCode }))).toEqual([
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
