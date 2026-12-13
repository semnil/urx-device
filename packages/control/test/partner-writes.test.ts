// F03-G writes whose partner instance follows natively: measured on URX22
// and URX44V, with URX44 taken to behave as URX44V, so a write is one request
// at the representative on every model. STEREO EQ Type and EQ On have one
// instance and write it once. A MIX name or color write does not move its
// partner, so it writes the representative and then the partner on every
// model, as O11 `instance-N` steps. The sends are covered, family by family,
// in sends.test.ts.

import { describe, expect, it } from "vitest";
import { MODELS, PARTNER_FOLLOWS } from "../src/catalog/models.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import {
  previewSetting,
  readSetting,
  readStoredValues,
  writeAddressesOf,
  writeComponentsOf,
  writeSetting,
  writeSettingComponent,
  writeSettingComponentHeld,
  writeStoredValues,
  type ReadArgs,
  type WriteArgs,
} from "../src/operations/registry.js";
import { holdTurn, keyOf } from "../src/operations/setting-io.js";
import { FakeTransport } from "./fake-transport.js";

const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
const late = { kind: "failure", failure: { kind: "cause", code: "response_timeout", phase: "response" }, evidence: { state: "unconfirmed" } };
const writeAny = (c: OperationContext, id: string, target: unknown, value: unknown) =>
  writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
async function failureOf(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}

type Case = [id: string, target: object, value: unknown, paramId: number, y: number, raw: string, method?: "setText"];

const mixes = [
  ["mix-1", 0],
  ["mix-2", 2],
] as const;
const BANDS = [
  ["low", 596],
  ["low-mid", 601],
  ["high-mid", 606],
  ["high", 611],
] as const;

/** Every write with a partner instance, with the representative address and raw value it sends. */
const PARTNER_LINKED: Case[] = [
  ...mixes.flatMap(([bus, y]): Case[] => [
    ["bus.on", { bus }, false, 675, y, "0"],
    ["bus.fader", { bus }, -10, 674, y, "-1000"],
    ["bus.balance", { bus }, 10, 676, y, "10"],
    ["bus.type", { bus }, "fixed", 587, y, "1"],
    ["bus.insert-fx.type", { bus }, "none", 671, y, "4294967295"],
    ["bus.insert-fx.type", { bus }, "multi-band-comp", 671, y, "1792"],
    ["bus.insert-fx.on", { bus }, true, 670, y, "1"],
    ["bus.eq.type", { bus }, "flex12-geq", 590, y, "2"],
    ["bus.eq.on", { bus }, false, 591, y, "0"],
    ...BANDS.flatMap(([band, base]): Case[] => [
      ["bus.peq.band.on", { bus, band }, false, base, y, "0"],
      ["bus.peq.band.q", { bus, band }, 2, base + 2, y, "200"],
      ["bus.peq.band.frequency", { bus, band }, 500, base + 3, y, "5000"],
      ["bus.peq.band.gain", { bus, band }, -3, base + 4, y, "-300"],
      // The 1-knob's base gain: the gain slot of the second band bank, 20 after the first (F07-P-B; a y=0 write
      // moved y=1 on the URX44V).
      ["bus.peq.one-knob.base-gain", { bus, band }, -3, base + 24, y, "-300"],
    ]),
    ["bus.peq.band.type", { bus, band: "low" }, "peaking", 597, y, "0"],
    ["bus.peq.band.type", { bus, band: "high" }, "peaking", 612, y, "0"],
    ["bus.peq.one-knob.on", { bus }, true, 593, y, "1"],
    ["bus.peq.one-knob.type", { bus }, "vocal", 594, y, "1"],
    ["bus.peq.one-knob.level", { bus }, 20, 595, y, "20"],
  ]),
  ["bus.name", { bus: "stream" }, "AB", 702, 0, "AB", "setText"],
  ["bus.color", { bus: "stream" }, "red", 704, 0, "6"],
];

/** STEREO's single-instance EQ writes. */
const SINGLE: Case[] = [
  ["bus.eq.type", { bus: "stereo" }, "peq", 497, 0, "0"],
  ["bus.eq.type", { bus: "stereo" }, "flex12-geq", 497, 0, "2"],
  ["bus.eq.on", { bus: "stereo" }, true, 498, 0, "1"],
];

type Instances = [id: string, target: object, value: string, paramId: number, ys: readonly [number, number], raw: string, method: "setText" | "setNumeric"];

/** Writes whose partner does not follow: the representative, then the partner, on every model. */
const TWO_INSTANCES: Instances[] = mixes.flatMap(([bus, y]): Instances[] => [
  ["bus.name", { bus }, "AB", 584, [y, y + 1], "AB", "setText"],
  ["bus.color", { bus }, "red", 586, [y, y + 1], "6", "setNumeric"],
]);

/** The two O11 steps of such a write, with these outcomes. */
const steps = (value: string, ...outcomes: string[]) =>
  outcomes.map((outcome, index) => ({ component: `instance-${index + 1}`, requested: value, planned: value, outcome, ...(outcome === "rejected" ? { responseCode: "9" } : {}) }));

describe("F03-G writes whose partner follows natively", () => {
  it("send one request at the representative on every model", async () => {
    expect([...PARTNER_FOLLOWS]).toEqual([...MODELS]);
    for (const model of MODELS) {
      for (const [id, target, value, paramId, y, raw, method] of [...PARTNER_LINKED, ...SINGLE]) {
        const label = `${model} ${id} ${JSON.stringify(target)} ${JSON.stringify(value)}`;
        const transport = new FakeTransport().script("setNumeric", accepted).script("setText", accepted);
        await writeAny(new OperationContext(transport, model), id, target, value).catch((error: unknown) => {
          throw new Error(`${label}: ${String(error)}`);
        });
        expect(transport.calls.length, label).toBe(1);
        const [call] = transport.calls;
        expect(call?.address, label).toEqual({ paramId, x: "0", y: `${y}` });
        expect([call?.method, call?.value], label).toEqual([method ?? "setNumeric", raw]);
      }
    }
  });

  it("write a MIX name or color at its representative and then its partner on every model, as two steps", async () => {
    for (const model of MODELS) {
      for (const [id, target, value, paramId, ys, raw, method] of TWO_INSTANCES) {
        const label = `${model} ${id} ${JSON.stringify(target)}`;
        const transport = new FakeTransport().script(method, accepted, accepted);
        expect(await writeAny(new OperationContext(transport, model), id, target, value), label).toEqual({
          requested: value,
          planned: value,
          outcome: "accepted",
          steps: steps(value, "accepted", "accepted"),
        });
        expect(
          transport.calls.map((call) => [call.method, call.address, call.value]),
          label,
        ).toEqual(ys.map((y) => [method, { paramId, x: "0", y: `${y}` }, raw]));
        // The plan, the addresses and the components name the same two instances, before any request.
        expect(previewSetting(model, ...([id, target, value] as unknown as WriteArgs)), label).toEqual({
          requested: value,
          planned: value,
          steps: steps(value, "not_sent", "not_sent"),
        });
        expect(writeAddressesOf(model, id as never, target), label).toEqual(ys.map((y) => ({ paramId, x: "0", y: `${y}` })));
        expect(writeComponentsOf(model, id as never, target), label).toEqual(["instance-1", "instance-2"]);
      }
    }
  });

  it("keep the first instance accepted when the second fails, and send no second after the first fails", async () => {
    for (const [id, target, value, , , , method] of TWO_INSTANCES) {
      const cases = [
        [[accepted, rejected], "device_rejected", "rejected", ["accepted", "rejected"]],
        [[rejected], "device_rejected", "rejected", ["rejected", "not_sent"]],
        [[late], "response_timeout", "uncertain", ["uncertain", "not_sent"]],
      ] as const;
      for (const [records, code, outcome, outcomes] of cases) {
        const label = `${id} ${JSON.stringify(target)} ${outcomes.join(" ")}`;
        const transport = new FakeTransport().script(method, ...records);
        const failure = await failureOf(writeAny(new OperationContext(transport, "URX44V"), id, target, value));
        expect(failure?.code, label).toBe(code);
        expect(failure?.progress, label).toEqual({ requested: value, planned: value, outcome, steps: steps(value, ...outcomes) });
        expect(transport.calls.length, label).toBe(records.length);
      }
    }
  });

  it("write one instance alone as a CURRENT step does, and both for no component", async () => {
    for (const [id, target, value, paramId, ys, raw, method] of TWO_INSTANCES) {
      const args = [id, target, value] as unknown as WriteArgs;
      for (const [index, component] of ["instance-1", "instance-2"].entries()) {
        const transport = new FakeTransport().script(method, accepted);
        expect(await writeSettingComponent(new OperationContext(transport, "URX22"), component, ...args)).toEqual({ requested: value, planned: value, outcome: "accepted" });
        expect(transport.calls.map((call) => [call.method, call.address, call.value])).toEqual([[method, { paramId, x: "0", y: `${ys[index]}` }, raw]]);
      }
      const none = new FakeTransport();
      expect((await failureOf(writeSettingComponent(new OperationContext(none, "URX22"), "instance-3", ...args)))?.code).toBe("invalid_input");
      // A setting of one write, and one written by its own composite (a knob assignment), have no instance components.
      for (const other of [
        ["bus.name", { bus: "stereo" }, "AB"],
        ["knob.assignment", { bank: 1, knob: "a" }, { function: "Monitor", parameter1: "Monitor 2", parameter2: "Level" }],
      ] as const) {
        expect((await failureOf(writeSettingComponent(new OperationContext(none, "URX22"), "instance-1", ...(other as unknown as WriteArgs))))?.code, other[0]).toBe("invalid_input");
      }
      expect(none.calls).toEqual([]);
      const both = new FakeTransport().script(method, accepted, accepted);
      expect((await writeSettingComponent(new OperationContext(both, "URX22"), null, ...args)).steps).toEqual(steps(value, "accepted", "accepted"));
    }
  });

  it("let one MIX name's or color's instance writes on one connection take turns, so none lands between another's instances", async () => {
    for (const [id, target, value, paramId, ys, , method] of TWO_INSTANCES) {
      const at = ys.map((y) => ({ paramId, x: "0", y: `${y}` }));
      const transport = new FakeTransport().script(method, ...Array.from({ length: 11 }, () => accepted));
      const on = () => new OperationContext(transport, "URX44");
      const args = [id, target, value] as unknown as WriteArgs;
      // Two writes, then a write with a public write of its second instance alone, then a stored write back with a write.
      await Promise.all([writeAny(on(), id, target, value), writeAny(on(), id, target, value)]);
      await Promise.all([writeAny(on(), id, target, value), writeSettingComponent(on(), "instance-2", ...args)]);
      const stored = writeAddressesOf("URX44", id as never, target).map(() => ({ kind: method === "setText" ? "text" : "numeric", value: method === "setText" ? "AB" : "6" }));
      await Promise.all([writeStoredValues(on(), id as never, target, stored as never), writeAny(on(), id, target, value)]);
      expect(transport.calls.map((call) => call.address), id).toEqual([at[0], at[1], at[0], at[1], at[0], at[1], at[1], at[0], at[1], at[0], at[1]]);
      // A stored read started with a write reads both instances before the write sends either.
      const text = method === "setText";
      const mixed = new FakeTransport()
        .script(text ? "getName" : "getNumeric", ...(text ? ["M1", "M2"].map((name) => ({ kind: "success", value: { kind: "text", value: name }, evidence: { state: "read" } })) : ["3", "4"].map((raw) => ({ kind: "success", value: raw, evidence: { state: "read" } }))))
        .script(method, accepted, accepted);
      await Promise.all([readStoredValues(new OperationContext(mixed, "URX44"), id as never, target), writeAny(new OperationContext(mixed, "URX44"), id, target, value)]);
      expect(mixed.calls.map((call) => [call.method, call.address]), id).toEqual([
        [text ? "getName" : "getNumeric", at[0]],
        [text ? "getName" : "getNumeric", at[1]],
        [method, at[0]],
        [method, at[1]],
      ]);
    }
  });

  it("send an instance alone under a held turn only: a turn not held, released or of another setting is refused before any request", async () => {
    const [[id, target, value, , , , method], [otherId, otherTarget]] = TWO_INSTANCES as [Instances, Instances];
    const args = [id, target, value] as unknown as WriteArgs;
    const key = (setting: string, to: object) => writeAddressesOf("URX44", setting as never, to).map(keyOf).join("|");
    const transport = new FakeTransport().script(method, accepted);
    const context = new OperationContext(transport, "URX44");
    const turn = await holdTurn(context, key(id, target));
    const other = await holdTurn(context, key(otherId, otherTarget));
    expect((await writeSettingComponentHeld(turn, context, "instance-2", ...args)).outcome).toBe("accepted");
    expect((await failureOf(writeSettingComponentHeld(other, context, "instance-2", ...args)))?.code).toBe("invalid_input");
    expect((await failureOf(writeSettingComponentHeld({ key: key(id, target), release: () => undefined }, context, "instance-2", ...args)))?.code).toBe("invalid_input");
    turn.release();
    other.release();
    expect((await failureOf(writeSettingComponentHeld(turn, context, "instance-2", ...args)))?.code).toBe("invalid_input");
    expect(transport.calls).toHaveLength(1);
  });

  it("read a MIX name or color after a write started before it, not ahead of the write's instances", async () => {
    for (const [id, target, value, paramId, ys, , method] of TWO_INSTANCES) {
      const text = method === "setText";
      const transport = new FakeTransport()
        .script(method, accepted, accepted)
        .script(text ? "getName" : "getNumeric", text ? { kind: "success", value: { kind: "text", value: "AB" }, evidence: { state: "read" } } : { kind: "success", value: "6", evidence: { state: "read" } });
      await Promise.all([writeAny(new OperationContext(transport, "URX44"), id, target, value), readSetting(new OperationContext(transport, "URX44"), ...([id, target] as unknown as ReadArgs))]);
      expect(transport.calls.map((call) => [call.method, call.address]), id).toEqual([
        [method, { paramId, x: "0", y: `${ys[0]}` }],
        [method, { paramId, x: "0", y: `${ys[1]}` }],
        [text ? "getName" : "getNumeric", { paramId, x: "0", y: `${ys[0]}` }],
      ]);
    }
  });

  it("read and write back the values stored at both instances, in order", async () => {
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    for (const [id, target, , paramId, ys, , method] of TWO_INSTANCES) {
      const text = method === "setText";
      const own = new FakeTransport().script(text ? "getName" : "getNumeric", ...(text ? [{ kind: "success", value: { kind: "text", value: "M1" }, evidence: { state: "read" } }, { kind: "success", value: { kind: "text", value: "M2" }, evidence: { state: "read" } }] : [read("3"), read("4")]));
      const stored = await readStoredValues(new OperationContext(own, "URX44"), id as never, target);
      expect(stored).toEqual(text ? [{ kind: "text", value: "M1" }, { kind: "text", value: "M2" }] : [{ kind: "numeric", value: "3" }, { kind: "numeric", value: "4" }]);
      expect(own.calls.map((call) => call.address)).toEqual(ys.map((y) => ({ paramId, x: "0", y: `${y}` })));
      // The partner's write back rejected: the representative's kept, as a write's.
      const half = new FakeTransport().script(method, accepted, rejected);
      const failure = await failureOf(writeStoredValues(new OperationContext(half, "URX44"), id as never, target, stored));
      expect(failure?.code).toBe("device_rejected");
      expect((failure?.progress as { steps: { outcome: string }[] }).steps.map((step) => step.outcome)).toEqual(["accepted", "rejected"]);
      const back = new FakeTransport().script(method, accepted, accepted);
      const written = await writeStoredValues(new OperationContext(back, "URX44"), id as never, target, stored);
      expect(written.steps?.map((step) => [step.component, step.requested, step.outcome])).toEqual([
        ["instance-1", (stored[0] as { value: string }).value, "accepted"],
        ["instance-2", (stored[1] as { value: string }).value, "accepted"],
      ]);
      expect(back.calls.map((call) => [call.address.y, call.value])).toEqual([
        [`${ys[0]}`, (stored[0] as { value: string }).value],
        [`${ys[1]}`, (stored[1] as { value: string }).value],
      ]);
    }
  });
});
