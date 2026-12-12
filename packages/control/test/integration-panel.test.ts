import { describe, expect, it } from "vitest";
import { MONO_CHANNELS, STEREO_CHANNELS } from "../src/catalog/channels.js";
import { INTEGRATION_RULES, KNOB_RULES } from "../src/catalog/integration-panel.js";
import { MODELS } from "../src/catalog/models.js";
import { OperationContext } from "../src/operations/context.js";
import { codecOf } from "../src/operations/rules.js";
import { operationFailureOf } from "../src/operations/failure.js";
import { dryRunSetting, dryRunSettingAfter, previewSetting, readSetting, writeSetting, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import { readStoredValues, settingHandlers, writeAddressesOf, writeStoredValues } from "../src/operations/registry.js";
import { FakeTransport } from "./fake-transport.js";

const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const rejected = {
  kind: "failure",
  failure: { kind: "cause", code: "device_rejected", phase: "response" },
  evidence: { state: "rejected", responseCode: "7" },
};
const readAny = (c: OperationContext, id: string, target: unknown) => readSetting(c, ...([id, target] as unknown as ReadArgs));
const writeAny = (c: OperationContext, id: string, target: unknown, value: unknown) =>
  writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
async function failed(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
const at = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
const MONITOR = { function: "Monitor", parameter1: "Monitor 2", parameter2: "Level" };

describe("knob assignments and bank (F12-K)", () => {
  it("check a knob's bank and knob without a device, as the read refuses them before any request", () => {
    const check = (target: object) => {
      try {
        settingHandlers["knob.assignment"].check?.("URX22", target as never);
        return null;
      } catch (error) {
        return operationFailureOf(error)?.code;
      }
    };
    expect(check({ bank: 1, knob: "a" })).toBeNull();
    expect(check({ bank: KNOB_RULES["knob.assignment"].banks, knob: "d" })).toBeNull();
    for (const target of [{ bank: 0, knob: "a" }, { bank: KNOB_RULES["knob.assignment"].banks + 1, knob: "a" }, { bank: 1.5, knob: "a" }, { bank: 1, knob: "e" }, { bank: 1 }]) {
      expect(check(target), JSON.stringify(target)).toBe("invalid_input");
    }
  });

  it("read the three components in order at every bank and knob, keeping the strings as received", async () => {
    for (const bank of [1, 2, 3, 4]) {
      for (const [index, knob] of ["a", "b", "c", "d"].entries()) {
        const y = (bank - 1) * 4 + index;
        const transport = new FakeTransport().script("getText", read("Unknown "), read(""), read(" x"));
        transport.timers = false;
        const reading = await readAny(new OperationContext(transport, "URX22"), "knob.assignment", { bank, knob });
        const value = reading.value as unknown as Record<string, { value: string; observedAt: string }>;
        expect([value["function"]?.value, value["parameter1"]?.value, value["parameter2"]?.value]).toEqual(["Unknown ", "", " x"]);
        expect(transport.calls.map(({ method, address }) => ({ method, address })), `${bank} ${knob}`).toEqual([
          { method: "getText", address: at(770, y) },
          { method: "getText", address: at(771, y) },
          { method: "getText", address: at(772, y) },
        ]);
      }
    }
    // A failing second component fails the whole read; the third is not requested.
    const partial = new FakeTransport().script("getText", read("Monitor"), read(7 as unknown as string));
    expect((await failed(readAny(new OperationContext(partial, "URX44"), "knob.assignment", { bank: 1, knob: "a" })))?.code).toBeDefined();
    expect(partial.calls.length).toBe(2);
  });

  it("write a legal triple as three ordered strings, keeping accepted steps on a later rejection", async () => {
    const transport = new FakeTransport().script("setText", accepted, accepted, accepted);
    const result = await writeAny(new OperationContext(transport, "URX44"), "knob.assignment", { bank: 2, knob: "c" }, MONITOR);
    // The addresses a write sends to, named without traffic, are the ones it sent to.
    expect(writeAddressesOf("URX44", "knob.assignment", { bank: 2, knob: "c" })).toEqual(transport.calls.map(({ address }) => address));
    expect(transport.calls.map(({ address, value }) => ({ address, value }))).toEqual([
      { address: at(770, 6), value: "Monitor" },
      { address: at(771, 6), value: "Monitor 2" },
      { address: at(772, 6), value: "Level" },
    ]);
    expect((result as { steps?: unknown }).steps).toEqual([
      { component: "function", requested: "Monitor", planned: "Monitor", outcome: "accepted" },
      { component: "parameter1", requested: "Monitor 2", planned: "Monitor 2", outcome: "accepted" },
      { component: "parameter2", requested: "Level", planned: "Level", outcome: "accepted" },
    ]);
    const empty = new FakeTransport().script("setText", accepted, accepted, accepted);
    await writeAny(new OperationContext(empty, "URX44"), "knob.assignment", { bank: 1, knob: "a" }, { function: "No Assign", parameter1: "", parameter2: "" });
    expect(empty.calls.map((call) => call.value)).toEqual(["No Assign", "", ""]);
    const partial = new FakeTransport().script("setText", accepted, rejected);
    const failure = await failed(writeAny(new OperationContext(partial, "URX44"), "knob.assignment", { bank: 1, knob: "b" }, MONITOR));
    expect(failure?.code).toBe("device_rejected");
    expect((failure?.progress as { steps: unknown }).steps).toEqual([
      { component: "function", requested: "Monitor", planned: "Monitor", outcome: "accepted" },
      { component: "parameter1", requested: "Monitor 2", planned: "Monitor 2", outcome: "rejected", responseCode: "7" },
      { component: "parameter2", requested: "Level", planned: "Level", outcome: "not_sent" },
    ]);
    expect(partial.calls.length).toBe(2);
  });

  it("let one knob's reads and writes on one connection take turns, so none lands between another's components", async () => {
    const NONE = { function: "No Assign", parameter1: "", parameter2: "" };
    const target = { bank: 1, knob: "a" };
    const addresses = writeAddressesOf("URX44", "knob.assignment", target);
    // Two writes started together; the second's target and value are changed by the caller once called.
    const writes = new FakeTransport().script("setText", ...Array.from({ length: 6 }, () => accepted));
    const moving: { bank: number; knob: string } = { ...target };
    const given = { ...MONITOR };
    const both = [writeAny(new OperationContext(writes, "URX44"), "knob.assignment", target, NONE), writeAny(new OperationContext(writes, "URX44"), "knob.assignment", moving, given)];
    moving.knob = "b";
    given.function = "No Assign";
    await Promise.all(both);
    expect(writes.calls.map(({ address, value }) => [address, value])).toEqual([
      ...addresses.map((address, index) => [address, ["No Assign", "", ""][index]]),
      ...addresses.map((address, index) => [address, ["Monitor", "Monitor 2", "Level"][index]]),
    ]);
    // A read started with a write, and a write started with a stored read, each run whole before the other.
    const mixed = new FakeTransport().script("getText", read("Monitor"), read("Monitor 2"), read("Level"), read("No Assign"), read(""), read("")).script("setText", accepted, accepted, accepted, accepted, accepted, accepted);
    const on = () => new OperationContext(mixed, "URX44");
    await Promise.all([readAny(on(), "knob.assignment", target), writeAny(on(), "knob.assignment", target, NONE)]);
    await Promise.all([writeAny(on(), "knob.assignment", target, MONITOR), readStoredValues(on(), "knob.assignment", target)]);
    expect(mixed.calls.map(({ method }) => method)).toEqual([...Array(3).fill("getText"), ...Array(6).fill("setText"), ...Array(3).fill("getText")]);
    // A stored write back started with a write: its three components, then the write's three.
    const back = new FakeTransport().script("setText", ...Array.from({ length: 6 }, () => accepted));
    const stored = ["Monitor", "Monitor 2", "Level"].map((value) => ({ kind: "text" as const, value }));
    await Promise.all([writeStoredValues(new OperationContext(back, "URX44"), "knob.assignment", target, stored), writeAny(new OperationContext(back, "URX44"), "knob.assignment", target, NONE)]);
    expect(back.calls.map(({ value }) => value)).toEqual(["Monitor", "Monitor 2", "Level", "No Assign", "", ""]);
  });

  it("refuse an illegal triple or selector before any request, and read the bank 1…4", async () => {
    const none = new FakeTransport();
    const c = new OperationContext(none, "URX44");
    for (const value of [
      { function: "Monitor", parameter1: "Monitor 3", parameter2: "Level" },
      { function: "monitor", parameter1: "Monitor 1", parameter2: "Level" },
      { function: "Brightness", parameter1: "Screen", parameter2: " " },
      { function: "Oscillator", parameter1: "Level" },
      { function: "No Assign", parameter1: "", parameter2: "", extra: "" },
    ]) {
      expect((await failed(writeAny(c, "knob.assignment", { bank: 1, knob: "a" }, value)))?.code, JSON.stringify(value)).toBe("invalid_input");
    }
    for (const target of [{ bank: 0, knob: "a" }, { bank: 5, knob: "a" }, { bank: 1.5, knob: "a" }, { bank: 1, knob: "A" }, { bank: 1 }, { knob: "a" }]) {
      expect((await failed(readAny(c, "knob.assignment", target)))?.code, JSON.stringify(target)).toBe("invalid_input");
    }
    expect(none.calls).toEqual([]);
    expect(previewSetting("URX44", "knob.assignment", { bank: 3, knob: "d" }, MONITOR)).toEqual({
      requested: MONITOR,
      planned: MONITOR,
      steps: [
        { component: "function", requested: "Monitor", planned: "Monitor", outcome: "not_sent" },
        { component: "parameter1", requested: "Monitor 2", planned: "Monitor 2", outcome: "not_sent" },
        { component: "parameter2", requested: "Level", planned: "Level", outcome: "not_sent" },
      ],
    });
    for (const [raw, value] of [
      ["0", 1],
      ["3", 4],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await readAny(new OperationContext(transport, "URX44"), "knob.bank", {})).value).toBe(value);
      expect(transport.calls[0]?.address).toEqual(at(769, 0));
    }
    for (const raw of ["4", "-1"]) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await failed(readAny(new OperationContext(transport, "URX44"), "knob.bank", {})))?.code, raw).toBe("invalid_response");
    }
    expect((await failed(writeAny(new OperationContext(new FakeTransport(), "URX44"), "knob.bank", {}, 2)))?.code).toBe("unsupported_operation");
  });
});

describe("integration and SEND display target (F12-I, F13-S)", () => {
  it("read integration status zero/nonzero, and the Post Fader Send source per FX bus", async () => {
    for (const [raw, value] of [
      ["0", false],
      ["1", true],
      ["2", true],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await readAny(new OperationContext(transport, "URX22"), "integration.active", {})).value, raw).toBe(value);
      expect(transport.calls[0]?.address).toEqual(at(816, 0));
    }
    expect((await failed(writeAny(new OperationContext(new FakeTransport(), "URX44"), "integration.active", {}, true)))?.code).toBe("unsupported_operation");
    for (const [bus, paramId] of [
      ["fx-1", 879],
      ["fx-2", 880],
    ] as const) {
      for (const [token, raw] of [
        ["mix-1", "288"],
        ["mix-2", "290"],
      ] as const) {
        const transport = new FakeTransport().script("getNumeric", read(raw)).script("setNumeric", accepted);
        const c = new OperationContext(transport, "URX44");
        expect((await readAny(c, "integration.post-fader-source", { bus })).value).toBe(token);
        await writeAny(c, "integration.post-fader-source", { bus }, token);
        expect(transport.calls.map(({ address, value }) => ({ address, value }))).toEqual([
          { address: at(paramId, 0), value: undefined },
          { address: at(paramId, 0), value: raw },
        ]);
      }
    }
    for (const raw of ["0", "256", "289", "291", "4294967295"]) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await failed(readAny(new OperationContext(transport, "URX44"), "integration.post-fader-source", { bus: "fx-1" })))?.code, raw).toBe("invalid_response");
    }
    expect((await failed(readAny(new OperationContext(new FakeTransport(), "URX44"), "integration.post-fader-source", { bus: "mix-1" })))?.code).toBe(
      "unsupported_operation",
    );
    expect(() => previewSetting("URX44", "integration.post-fader-source", { bus: "fx-1" }, "none" as never)).toThrow(/invalid_input/);
  });

  it("read and write the five SEND display targets once at 763", async () => {
    for (const [token, raw] of [
      ["stereo", "0"],
      ["fx-1", "16"],
      ["fx-2", "17"],
      ["mix-1", "32"],
      ["mix-2", "34"],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(raw)).script("setNumeric", accepted);
      const c = new OperationContext(transport, "URX22");
      expect((await readAny(c, "panel.sends-target", {})).value).toBe(token);
      await writeAny(c, "panel.sends-target", {}, token);
      expect(transport.calls.map(({ address, value }) => ({ address, value }))).toEqual([
        { address: at(763, 0), value: undefined },
        { address: at(763, 0), value: raw },
      ]);
    }
    for (const raw of ["1", "18", "33", "48"]) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await failed(readAny(new OperationContext(transport, "URX44"), "panel.sends-target", {})))?.code, raw).toBe("invalid_response");
    }
  });
});

describe("LCD selection (F13-L, F13-L-B)", () => {
  /** Each model's eight block-1 values: 256 + 2p left, 257 + 2p right, p the fixed stereo position. */
  const mapped = (model: (typeof MODELS)[number]) =>
    STEREO_CHANNELS[model].flatMap((channel, p) => [
      [`${256 + 2 * p}`, `channel-${channel}-left`],
      [`${257 + 2 * p}`, `channel-${channel}-right`],
    ]);

  /** Each model's mono channels at their positions from 0, and the buses' values (F13-L-B). */
  const elements = (model: (typeof MODELS)[number]) => [
    ...MONO_CHANNELS[model].map((channel, p) => [`${p}`, `channel-${channel}`]),
    ["768", "fx-1"],
    ["770", "fx-2"],
    ["1024", "stereo"],
    ["1026", "stream"],
    ["1280", "mix-1"],
    ["1282", "mix-2"],
  ];

  it("read each model's elements by their values, and every other value in the domain as unmapped", async () => {
    expect(mapped("URX22").map(([, token]) => token)).toEqual([
      "channel-3-left", "channel-3-right", "channel-5-left", "channel-5-right",
      "channel-7-left", "channel-7-right", "channel-9-left", "channel-9-right",
    ]);
    expect(mapped("URX44V").map(([raw, token]) => `${raw} ${token}`).slice(0, 2)).toEqual(["256 channel-5-left", "257 channel-5-right"]);
    for (const model of MODELS) {
      // The second slot of a two-channel bus, blocks 2, 6 and 7, and positions no element is at.
      const others = ["4", "255", "264", "265", "512", "769", "771", "772", "1025", "1027", "1281", "1283", "1536", "1538", "1792", "65535"];
      if (model === "URX22") others.push("2", "3");
      const cases = [...mapped(model), ...elements(model), ...others.map((raw) => [raw, "unmapped"])];
      for (const [raw, token] of cases) {
        const transport = new FakeTransport().script("getNumeric", read(raw as string));
        expect((await readAny(new OperationContext(transport, model), "panel.stereo-selection", {})).value, `${model} ${raw}`).toBe(token);
        expect(transport.calls.map(({ method, address }) => ({ method, address }))).toEqual([{ method: "getNumeric", address: at(762, 0) }]);
      }
      // Outside the packed domain: no signed reinterpretation or bit masking, no unmapped. (A fractional or
      // malformed device value never reaches here: the transport refuses it as an invalid response.)
      for (const raw of ["65536", "65792", "4294967295", "9223372036854775807", "-1", "-256", "-65280", "-9223372036854775808"]) {
        const transport = new FakeTransport().script("getNumeric", read(raw));
        expect((await failed(readAny(new OperationContext(transport, model), "panel.stereo-selection", {})))?.code, `${model} ${raw}`).toBe("invalid_response");
      }
    }
  });

  it("write each element once at 762 with no read first, on every model", async () => {
    for (const model of MODELS) {
      for (const [raw, token] of [...mapped(model), ...elements(model)]) {
        const transport = new FakeTransport().script("setNumeric", accepted);
        const result = await writeAny(new OperationContext(transport, model), "panel.stereo-selection", {}, token);
        expect([result.requested, result.planned], `${model} ${token}`).toEqual([token, token]);
        expect(transport.calls.map(({ method, address, value }) => ({ method, address, value })), `${model} ${token}`).toEqual([
          { method: "setNumeric", address: at(762, 0), value: raw },
        ]);
        expect(previewSetting(model, "panel.stereo-selection", {}, token as never).planned).toBe(token);
        const dry = new FakeTransport();
        expect((await dryRunSetting(new OperationContext(dry, model), "panel.stereo-selection", {}, token as never)).planned).toBe(token);
        expect(dry.calls).toEqual([]);
      }
    }
    // Position, not the channel number, decides the value: CH 5/6 is position 1 on URX22 and 0 on URX44/URX44V.
    for (const [model, raw] of [["URX22", "259"], ["URX44", "257"], ["URX44V", "257"]] as const) {
      const transport = new FakeTransport().script("setNumeric", accepted);
      await writeAny(new OperationContext(transport, model), "panel.stereo-selection", {}, "channel-5-right");
      expect(transport.calls.map((call) => call.value), model).toEqual([raw]);
    }
  });

  it("name a bus but no channel through a codec built for no model", () => {
    // The codec's channels are the model's; the buses are every model's alike.
    const codec = codecOf(INTEGRATION_RULES["panel.stereo-selection"].value);
    expect(["0", "256", "770"].map((raw) => codec.decode(raw))).toEqual(["unmapped", "unmapped", "fx-2"]);
    expect(["channel-1", "channel-5-left"].map((token) => codec.plan(token))).toEqual([undefined, undefined]);
    expect(codec.plan("mix-1")).toEqual({ planned: "mix-1", raw: "1280" });
  });

  it("refuse anything that names no element of the model as invalid, before any request", async () => {
    const cases: [(typeof MODELS)[number], unknown, string][] = [
      // A side on a mono channel, and a fixed stereo channel without one.
      ["URX22", "channel-1-left", "invalid_input"],
      ["URX44V", "channel-4-right", "invalid_input"],
      ["URX22", "channel-3", "invalid_input"],
      ["URX44V", "channel-5", "invalid_input"],
      // A mono channel the model lacks, and bus tokens the selection does not name.
      ["URX22", "channel-4", "invalid_input"],
      ["URX44", "fx1", "invalid_input"],
      ["URX44", "monitor-1", "invalid_input"],
      ["URX44", "mix-3", "invalid_input"],
      // A second member of a fixed stereo channel, or a channel number the model lacks.
      ["URX22", "channel-4-left", "invalid_input"],
      ["URX22", "channel-10-right", "invalid_input"],
      ["URX22", "channel-11-left", "invalid_input"],
      ["URX44", "channel-6-left", "invalid_input"],
      ["URX44V", "channel-12-right", "invalid_input"],
      ["URX44V", "channel-13-left", "invalid_input"],
      ["URX44V", "channel-0-left", "invalid_input"],
      // The read-only value, and malformed tokens.
      ["URX44", "unmapped", "invalid_input"],
      ["URX44", "channel-5-center", "invalid_input"],
      ["URX44", "channel-05-left", "invalid_input"],
      ["URX44", "channel-5-Left", "invalid_input"],
      ["URX44", "channel-5/6-left", "invalid_input"],
      ["URX44", "5", "invalid_input"],
      ["URX44", 256, "invalid_input"],
      ["URX44", { channel: 5, side: "left" }, "invalid_input"],
    ];
    for (const [model, value, code] of cases) {
      const transport = new FakeTransport();
      const label = `${model} ${JSON.stringify(value)}`;
      expect((await failed(writeAny(new OperationContext(transport, model), "panel.stereo-selection", {}, value)))?.code, label).toBe(code);
      expect(() => previewSetting(model, "panel.stereo-selection", {}, value as never), label).toThrow(new RegExp(code));
      expect(transport.calls, label).toEqual([]);
    }
    // The setting has no target: a target key is invalid for the read and the write alike.
    const none = new FakeTransport();
    expect((await failed(readAny(new OperationContext(none, "URX44"), "panel.stereo-selection", { channel: 5 })))?.code).toBe("invalid_input");
    expect((await failed(writeAny(new OperationContext(none, "URX44"), "panel.stereo-selection", { channel: 5, side: "left" }, "channel-5-left")))?.code).toBe(
      "invalid_input",
    );
    expect(none.calls).toEqual([]);
  });
});

describe("read-only settings expose no write path", () => {
  it("have no plan, write, validation or dry run in the public handler table", () => {
    for (const id of ["knob.bank", "integration.active"] as const) {
      const handler = settingHandlers[id] as unknown as Record<string, unknown>;
      expect(["plan", "write", "validate", "dryRun"].filter((key) => key in handler), id).toEqual([]);
      expect(typeof handler["read"], id).toBe("function");
    }
  });
});

async function failureOf(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}

describe("knob assignment review fixes (PR #32)", () => {
  const MON = { function: "Monitor", parameter1: "Monitor 1", parameter2: "Level" } as const;
  const failed = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
  const text = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });

  it("name the component whose read failed, and none when stopped before a component request (O12)", async () => {
    for (const [index, component] of ["function", "parameter1", "parameter2"].entries()) {
      const records = [...[0, 1, 2].slice(0, index).map(() => text("x")), failed];
      const t = new FakeTransport().script("getText", ...records);
      const failure = await failureOf(readSetting(new OperationContext(t, "URX44"), "knob.assignment", { bank: 1, knob: "a" }));
      expect([failure?.code, failure?.progress], component).toEqual(["device_rejected", { failedComponent: component }]);
      expect(t.calls.length, component).toBe(index + 1);
    }
    const stopped = new FakeTransport();
    const c = new OperationContext(stopped, "URX44");
    c.cancel("input_closed");
    const failure = await failureOf(readSetting(c, "knob.assignment", { bank: 1, knob: "a" }));
    expect([failure?.code, failure?.progress]).toEqual(["input_closed", { failedComponent: null }]);
    expect(stopped.calls).toEqual([]);
  });

  // A component's failure keeps the cancellation mark through the composite's own progress: a component the stop
  // cancelled is told apart from one that failed of its own with the stop's code.
  it("keep a component's cancellation mark in the composite's failure, read and write alike", async () => {
    const cancelled = { kind: "failure", failure: { kind: "cancelled", phase: "response" }, evidence: { state: "unconfirmed" } };
    const lost = { kind: "failure", failure: { kind: "cause", code: "connection_lost", phase: "response" }, evidence: { state: "unconfirmed" } };
    for (const [record, mark] of [
      [cancelled, true],
      [lost, undefined],
    ] as const) {
      for (const index of [0, 1, 2]) {
        // The stop comes while the component's request is out, and its record settles it.
        let context: OperationContext | undefined;
        const t = new FakeTransport().script(
          "getText",
          ...[0, 1, 2].slice(0, index).map(() => text("x")),
          {
            then(resolve: (value: unknown) => void) {
              context?.cancel("connection_lost");
              resolve(record);
            },
          },
        );
        context = new OperationContext(t, "URX44");
        const read = await failureOf(readSetting(context, "knob.assignment", { bank: 1, knob: "a" }));
        expect([read?.code, read?.cancelled], `read ${index} ${JSON.stringify(record)}`).toEqual(["connection_lost", mark]);
        let writer: OperationContext | undefined;
        const w = new FakeTransport().script(
          "setText",
          ...[0, 1, 2].slice(0, index).map(() => accepted),
          {
            then(resolve: (value: unknown) => void) {
              writer?.cancel("connection_lost");
              resolve({ ...record, evidence: { state: "unconfirmed" } });
            },
          },
        );
        writer = new OperationContext(w, "URX44");
        const write = await failureOf(writeSetting(writer, "knob.assignment", { bank: 1, knob: "a" }, MON as never));
        expect([write?.code, write?.cancelled], `write ${index} ${JSON.stringify(record)}`).toEqual(["connection_lost", mark]);
        expect((write?.progress as { steps: Array<{ outcome: string }> }).steps.slice(0, index).map((s) => s.outcome)).toEqual(
          [0, 1, 2].slice(0, index).map(() => "accepted"),
        );
      }
    }
  });

  it("keep one plan for preview, dry run and write, whatever the caller changes in its value object", async () => {
    const value: { function: string; parameter1: string; parameter2: string } = { ...MON };
    const preview = previewSetting("URX44", "knob.assignment", { bank: 1, knob: "a" }, value as never);
    const dry = await dryRunSetting(new OperationContext(new FakeTransport(), "URX44"), "knob.assignment", { bank: 1, knob: "a" }, value as never);
    expect(dry.steps?.map((s) => [s.component, s.planned, s.outcome])).toEqual([
      ["function", "Monitor", "not_sent"],
      ["parameter1", "Monitor 1", "not_sent"],
      ["parameter2", "Level", "not_sent"],
    ]);
    // The caller edits its object while the first write is pending.
    const t = new FakeTransport().script(
      "setText",
      {
        then(resolve: (record: unknown) => void) {
          Object.assign(value, { function: "Brightness", parameter1: "Screen", parameter2: "" });
          resolve(accepted);
        },
      },
      accepted,
      accepted,
    );
    const result = await writeSetting(new OperationContext(t, "URX44"), "knob.assignment", { bank: 1, knob: "a" }, value as never);
    expect(t.calls.map((call) => call.value)).toEqual(["Monitor", "Monitor 1", "Level"]);
    expect([result.requested, result.planned]).toEqual([MON, MON]);
    expect(preview.requested).toEqual(MON);
    expect(dry.planned).toEqual(MON);
    expect(Object.isFrozen(result.requested)).toBe(true);
    // The steps are typed on every preview path, a dry run after unsent writes included.
    const after = await dryRunSettingAfter(new OperationContext(new FakeTransport(), "URX44"), new Set(), "knob.assignment", { bank: 1, knob: "a" }, MON);
    const names: readonly string[] | undefined = after.steps?.map((step) => step.component);
    expect(names).toEqual(["function", "parameter1", "parameter2"]);
  });
});
