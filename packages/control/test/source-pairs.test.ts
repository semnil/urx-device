// Source pairs (F07-R, F08-M, F16-R): one source written to both halves of an
// output, of STREAMING or a MONITOR, or of a recorder track pair, the left
// half (odd track) first, as one operation of two steps (O11), and both
// halves read as one composite read (O12) that names the pair they form or
// `split`. The expected tokens, addresses and raws are written out here,
// apart from the catalog they are derived from.

import { describe, expect, it } from "vitest";
import type { UrxfChunk } from "../src/catalog/urxf.js";
import { settingDefinitions } from "../src/catalog/settings.js";
import { targetsOf } from "../src/composition/targets.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import {
  decodeFileSetting,
  previewSetting,
  readSetting,
  readStoredValues,
  settingHandlers,
  storedValueDecoder,
  writeAddressesOf,
  writeComponentsOf,
  writeSetting,
  writeSettingComponent,
  writeStoredValues,
  type ReadArgs,
  type WriteArgs,
} from "../src/operations/registry.js";
import type { ParameterAddress, TransportRequest } from "../src/operations/transport.js";
import { FakeTransport } from "./fake-transport.js";

/** A unit that holds what each address was last written: reads answer what it holds now, writes take effect in the order they arrive. */
class HeldHalves extends FakeTransport {
  readonly held = new Map<string, string>();
  override getNumeric(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    this.script("getNumeric", read(this.held.get(`${address.paramId}:${address.y}`) ?? "0"));
    return super.getNumeric(address, request);
  }
  override setNumeric(address: ParameterAddress, value: string, request: TransportRequest): Promise<unknown> {
    this.held.set(`${address.paramId}:${address.y}`, value);
    this.script("setNumeric", accepted);
    return super.setNumeric(address, value, request);
  }
}

/** One adapter of several over `unit`'s connection: its requests reach `unit`, and it names the connection. */
class SharedAdapter extends FakeTransport {
  readonly #unit: HeldHalves;
  constructor(unit: HeldHalves, readonly connection: object) {
    super();
    this.#unit = unit;
  }
  override getNumeric(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    return this.#unit.getNumeric(address, request);
  }
  override setNumeric(address: ParameterAddress, value: string, request: TransportRequest): Promise<unknown> {
    return this.#unit.setNumeric(address, value, request);
  }
}

const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
const NONE = "4294967295";
const TAG = 0x80000000;
const at = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
const readAny = (c: OperationContext, id: string, target: unknown) => readSetting(c, ...([id, target] as unknown as ReadArgs));
const writeAny = (c: OperationContext, id: string, target: unknown, value: unknown) => writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
const plan = (model: string, id: string, target: object, value: unknown) => previewSetting(model, ...([id, target, value] as unknown as WriteArgs));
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
const trace = (unit: FakeTransport) => unit.calls.map(({ method, address, value }) => [method, address, value]);

/** Each model's pair tokens and the two untagged raws a write sends, left first. */
const BUSES: [string, number, number][] = [
  ["none", Number(NONE), Number(NONE)],
  ["stereo", 256, 257],
  ["stream", 258, 259],
  ["mix-1", 288, 289],
  ["mix-2", 290, 291],
  ["monitor-1", 336, 337],
  ["monitor-2", 338, 339],
];
const PAIRS: Record<string, [string, number, number][]> = {
  // URX22: CH1 and CH2 mono, CH3/4, 5/6, 7/8 and 9/10 fixed stereo.
  URX22: [
    ...BUSES,
    ["channel-1", 0, 0],
    ["channel-2", 1, 1],
    ["channel-1-2", 0, 1],
    ["channel-3", 2, 3],
    ["channel-5", 4, 5],
    ["channel-7", 6, 7],
    ["channel-9", 8, 9],
  ],
  // URX44 and URX44V: CH1…4 mono, CH5/6, 7/8, 9/10 and 11/12 fixed stereo.
  URX44: [
    ...BUSES,
    ["channel-1", 0, 0],
    ["channel-2", 1, 1],
    ["channel-3", 2, 2],
    ["channel-4", 3, 3],
    ["channel-1-2", 0, 1],
    ["channel-3-4", 2, 3],
    ["channel-5", 4, 5],
    ["channel-7", 6, 7],
    ["channel-9", 8, 9],
    ["channel-11", 10, 11],
  ],
};
PAIRS["URX44V"] = PAIRS["URX44"] as [string, number, number][];
const MODELS = ["URX22", "URX44", "URX44V"] as const;

/** Each destination: its setting, target, the two addresses, and the tokens it writes (null: every pair of the model). */
const OUTPUTS = { main: 730, line: 731, "usb-main-a": 732, "usb-main-b": 733, "usb-main-c": 734, "usb-sub": 735 } as const;
function destinations(model: (typeof MODELS)[number]) {
  const rows: { id: string; target: object; halves: [ReturnType<typeof at>, ReturnType<typeof at>]; writes: string[] | null; tagged: boolean }[] = [];
  for (const [output, paramId] of Object.entries(OUTPUTS)) {
    if (output === "line" && model === "URX22") continue;
    rows.push({ id: "output.source-pair", target: { output }, halves: [at(paramId, 0), at(paramId, 1)], writes: null, tagged: false });
  }
  rows.push({ id: "bus.source-pair", target: { bus: "stream" }, halves: [at(705, 0), at(706, 0)], writes: ["stereo", "mix-1", "mix-2"], tagged: true });
  // A MONITOR's own lanes stay out: they route its output back into itself.
  const all = (PAIRS[model] ?? []).map(([token]) => token);
  rows.push({ id: "bus.source-pair", target: { bus: "monitor-1" }, halves: [at(719, 0), at(720, 0)], writes: all.filter((token) => token !== "monitor-1"), tagged: false });
  rows.push({ id: "bus.source-pair", target: { bus: "monitor-2" }, halves: [at(719, 1), at(720, 1)], writes: all.filter((token) => token !== "monitor-2"), tagged: false });
  if (model !== "URX22") {
    for (let pair = 1; pair <= 8; pair += 1) {
      rows.push({ id: "recorder.source-pair", target: { pair }, halves: [at(736, 2 * pair - 2), at(736, 2 * pair - 1)], writes: null, tagged: false });
    }
  }
  return rows;
}

describe("source pairs (F07-R, F08-M, F16-R)", () => {
  it("enumerate each destination a model has: the outputs, STREAMING and the MONITORs, and the eight track pairs on a recorder", () => {
    for (const model of MODELS) {
      const of = (id: "output.source-pair" | "bus.source-pair" | "recorder.source-pair") => targetsOf(settingDefinitions[id].rule, model);
      const expected = destinations(model);
      expect([...of("output.source-pair"), ...of("bus.source-pair"), ...of("recorder.source-pair")], model).toEqual(expected.map((row) => row.target));
    }
  });

  it("write each pair a destination takes as its two halves, left first, with no read, each half's raw as its side plans it", async () => {
    let traced = 0;
    for (const model of MODELS) {
      for (const { id, target, halves, writes, tagged } of destinations(model)) {
        expect(writeAddressesOf(model, id as never, target), `${model} ${id} ${JSON.stringify(target)}`).toEqual(halves);
        // One whole write: no component of its own a step could send alone.
        expect(writeComponentsOf(model, id as never, target)).toEqual([]);
        for (const [token, left, right] of PAIRS[model] ?? []) {
          const label = `${model} ${id} ${JSON.stringify(target)} ${token}`;
          const unit = new FakeTransport().script("setNumeric", accepted, accepted);
          unit.timers = false;
          if (writes !== null && !writes.includes(token)) {
            expect(await failed(writeAny(new OperationContext(unit, model), id, target, token)), label).toMatchObject({ code: "unsupported_operation", progress: null });
            expect(unit.calls, label).toEqual([]);
            continue;
          }
          const raw = (value: number) => `${tagged && value !== Number(NONE) ? value + TAG : value}`;
          const result = await writeAny(new OperationContext(unit, model), id, target, token);
          expect(trace(unit), label).toEqual([
            ["setNumeric", halves[0], raw(left)],
            ["setNumeric", halves[1], raw(right)],
          ]);
          const lanes = (PAIRS[model] ?? []).find(([each]) => each === token);
          expect(lanes, label).toBeDefined();
          expect(result.requested, label).toBe(token);
          expect(result.planned, label).toBe(token);
          expect(result.outcome, label).toBe("accepted");
          expect(result.steps?.map(({ component, outcome }) => [component, outcome]), label).toEqual([
            ["left", "accepted"],
            ["right", "accepted"],
          ]);
          traced += 1;
        }
      }
    }
    expect(traced).toBeGreaterThan(400);
  });

  it("name each half's lane in its step, and preview the same plan with nothing sent", () => {
    const cases: [string, string, object, string, string, string][] = [
      ["URX44", "output.source-pair", { output: "main" }, "stereo", "stereo-left", "stereo-right"],
      ["URX44", "output.source-pair", { output: "usb-sub" }, "channel-3-4", "channel-3", "channel-4"],
      ["URX22", "output.source-pair", { output: "main" }, "channel-3", "channel-3-left", "channel-3-right"],
      ["URX44V", "bus.source-pair", { bus: "monitor-2" }, "channel-2", "channel-2", "channel-2"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "mix-2", "mix-2-left", "mix-2-right"],
      ["URX44", "recorder.source-pair", { pair: 8 }, "none", "none", "none"],
    ];
    for (const [model, id, target, token, left, right] of cases) {
      expect(plan(model, id, target, token), `${model} ${id} ${token}`).toEqual({
        requested: token,
        planned: token,
        steps: [
          { component: "left", requested: left, planned: left, outcome: "not_sent" },
          { component: "right", requested: right, planned: right, outcome: "not_sent" },
        ],
      });
    }
  });

  it("refuse a value or target the write does not take, with no request: unsupported where some model or destination has it, invalid otherwise", async () => {
    const cases: [string, string, object, unknown, string][] = [
      // A token no model has, a lane, a half, a pair out of order or not a MONO IN pair, and the read-only `split`.
      ...["stereo-left", "channel-5-left", "channel-6", "channel-2-3", "channel-1-3", "channel-2-1", "channel-0", "fx-1", "split", "", "Stereo"].map(
        (value): [string, string, object, unknown, string] => ["URX44", "output.source-pair", { output: "main" }, value, "invalid_input"],
      ),
      ...[1, null, undefined, true, { token: "stereo" }, ["stereo"]].map((value): [string, string, object, unknown, string] => ["URX44", "output.source-pair", { output: "main" }, value, "invalid_input"]),
      // A token another model has: URX22 numbers its channels differently.
      ["URX22", "output.source-pair", { output: "main" }, "channel-11", "unsupported_operation"],
      ["URX22", "output.source-pair", { output: "main" }, "channel-4", "unsupported_operation"],
      ["URX22", "output.source-pair", { output: "main" }, "channel-3-4", "unsupported_operation"],
      ["URX22", "bus.source-pair", { bus: "monitor-1" }, "channel-3-4", "unsupported_operation"],
      // A pair outside a destination's write list.
      ["URX44", "bus.source-pair", { bus: "stream" }, "none", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "stream", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "monitor-1", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "channel-1", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "channel-1-2", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "channel-5", "unsupported_operation"],
      ["URX44V", "bus.source-pair", { bus: "monitor-1" }, "monitor-1", "unsupported_operation"],
      ["URX22", "bus.source-pair", { bus: "monitor-2" }, "monitor-2", "unsupported_operation"],
      // A destination a model or the setting lacks, and targets the setting does not take.
      ["URX22", "output.source-pair", { output: "line" }, "stereo", "unsupported_operation"],
      ["URX44", "output.source-pair", { output: "phones-1" }, "stereo", "unsupported_operation"],
      ["URX44", "output.source-pair", { output: "phones" }, "stereo", "invalid_input"],
      ["URX44", "output.source-pair", { output: "main", side: "left" }, "stereo", "invalid_input"],
      ["URX44", "output.source-pair", { output: "main", side: undefined }, "stereo", "invalid_input"],
      ["URX44", "output.source-pair", {}, "stereo", "invalid_input"],
      ["URX44", "bus.source-pair", { bus: "mix-1" }, "stereo", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "stereo" }, "stereo", "unsupported_operation"],
      ["URX44", "bus.source-pair", { bus: "monitor-3" }, "stereo", "invalid_input"],
      ["URX44", "bus.source-pair", { bus: "stream", side: "left" }, "stereo", "invalid_input"],
      ["URX22", "recorder.source-pair", { pair: 1 }, "stereo", "unsupported_operation"],
      ...[{ pair: 0 }, { pair: 9 }, { pair: 1.5 }, { pair: "1" }, { pair: -1 }, { track: 1 }, { pair: 1, track: 1 }, {}].map(
        (target): [string, string, object, unknown, string] => ["URX44", "recorder.source-pair", target, "stereo", "invalid_input"],
      ),
      ["URX99", "output.source-pair", { output: "main" }, "stereo", "unsupported_operation"],
    ];
    for (const [model, id, target, value, code] of cases) {
      const label = `${model} ${id} ${JSON.stringify(target)} ${JSON.stringify(value)}`;
      const unit = new FakeTransport();
      expect(refusal(() => plan(model, id, target, value)), label).toBe(code);
      expect((await failed(writeAny(new OperationContext(unit, model), id, target, value)))?.code, label).toBe(code);
      expect(unit.calls, label).toEqual([]);
    }
  });

  it("keep the left half when the right one fails, report each step, and send nothing after a failed left half", async () => {
    const target = { output: "usb-main-b" };
    const partial = new FakeTransport().script("setNumeric", accepted, rejected);
    const failure = await failed(writeAny(new OperationContext(partial, "URX44"), "output.source-pair", target, "mix-1"));
    expect(failure?.code).toBe("device_rejected");
    expect(failure?.progress).toEqual({
      requested: "mix-1",
      planned: "mix-1",
      outcome: "rejected",
      steps: [
        { component: "left", requested: "mix-1-left", planned: "mix-1-left", outcome: "accepted" },
        { component: "right", requested: "mix-1-right", planned: "mix-1-right", outcome: "rejected", responseCode: "9" },
      ],
    });
    // Each half sent once: no retry, no rollback of the accepted one.
    expect(trace(partial)).toEqual([
      ["setNumeric", at(733, 0), "288"],
      ["setNumeric", at(733, 1), "289"],
    ]);
    const first = new FakeTransport().script("setNumeric", rejected, accepted);
    const stopped = await failed(writeAny(new OperationContext(first, "URX44V"), "recorder.source-pair", { pair: 3 }, "channel-3-4"));
    expect(stopped?.code).toBe("device_rejected");
    expect((stopped?.progress as { steps: { component: string; outcome: string }[] }).steps.map(({ component, outcome }) => [component, outcome])).toEqual([
      ["left", "rejected"],
      ["right", "not_sent"],
    ]);
    expect(trace(first)).toEqual([["setNumeric", at(736, 4), "2"]]);
    // An answer that cannot be read may have been taken: uncertain, and the right half unsent.
    const unreadable = new FakeTransport().script("setNumeric", { kind: "nonsense" });
    const uncertain = await failed(writeAny(new OperationContext(unreadable, "URX44"), "bus.source-pair", { bus: "monitor-1" }, "stream"));
    expect((uncertain?.progress as { outcome: string; steps: { outcome: string }[] }).steps.map(({ outcome }) => outcome)).toEqual(["uncertain", "not_sent"]);
    // A guard that stops the write sends nothing.
    const guarded = new FakeTransport();
    const context = new OperationContext(guarded, "URX44");
    context.guardWrites({ stop: "precondition_failed" });
    const refused = await failed(writeAny(context, "output.source-pair", { output: "main" }, "stereo"));
    expect(refused?.code).toBe("precondition_failed");
    expect((refused?.progress as { steps: { outcome: string }[] }).steps.map(({ outcome }) => outcome)).toEqual(["not_sent", "not_sent"]);
    expect(guarded.calls).toEqual([]);
  });

  it("write a pair only as a whole: no half is written alone, through a component or a side setting", async () => {
    const unit = new FakeTransport();
    for (const component of ["left", "right", "instance-1"]) {
      const code = (await failed(writeSettingComponent(new OperationContext(unit, "URX44"), component, ...(["output.source-pair", { output: "main" }, "stereo"] as unknown as WriteArgs))))?.code;
      expect(code, component).toBe("invalid_input");
    }
    for (const [id, target, value] of [
      ["output.source", { output: "main", side: "left" }, "stereo-left"],
      ["bus.source", { bus: "stream", side: "right" }, "mix-1-right"],
      ["bus.source", { bus: "monitor-1", side: "left" }, "channel-1"],
      ["recorder.source", { track: 1 }, "channel-1"],
    ] as const) {
      expect((await failed(writeAny(new OperationContext(unit, "URX44"), id, target, value)))?.code, id).toBe("unsupported_operation");
      expect(refusal(() => plan("URX44", id, target, value)), id).toBe("unsupported_operation");
      expect(refusal(() => writeAddressesOf("URX44", id, target)), id).toBe("unsupported_operation");
      expect((await failed(writeStoredValues(new OperationContext(unit, "URX44"), id, target, [{ kind: "numeric", value: "0" }])))?.code, id).toBe("unsupported_operation");
      const handler = settingHandlers[id] as unknown as Record<string, unknown>;
      expect(
        ["plan", "write", "validate", "dryRun", "writeAddresses", "storedAddresses", "readStored", "writeStored", "writeComponents", "writeComponent"].filter((key) => key in handler),
        id,
      ).toEqual([]);
      expect(typeof handler["read"], id).toBe("function");
    }
    // A malformed side target is still invalid, ahead of the missing write.
    expect((await failed(writeAny(new OperationContext(unit, "URX44"), "output.source", { output: "main" }, "stereo-left")))?.code).toBe("invalid_input");
    expect(unit.calls).toEqual([]);
  });

  it("read both halves, left first, as the pair they form, and `split` where they form none", async () => {
    const cases: [string, string, object, string, string, string][] = [
      ["URX44", "output.source-pair", { output: "main" }, NONE, NONE, "none"],
      ["URX44", "output.source-pair", { output: "main" }, "256", "257", "stereo"],
      // A tagged lane reads as its plain one.
      ["URX44", "output.source-pair", { output: "main" }, `${256 + TAG}`, `${257 + TAG}`, "stereo"],
      ["URX44", "output.source-pair", { output: "main" }, "0", "0", "channel-1"],
      ["URX44", "output.source-pair", { output: "main" }, "0", "1", "channel-1-2"],
      ["URX44", "output.source-pair", { output: "main" }, "2", "3", "channel-3-4"],
      ["URX22", "output.source-pair", { output: "main" }, "2", "3", "channel-3"],
      ["URX44", "output.source-pair", { output: "main" }, "4", "5", "channel-5"],
      // Two halves another tool set apart: swapped, mixed, one half cleared, a stereo side on both, a pair out of order.
      ["URX44", "output.source-pair", { output: "main" }, "257", "256", "split"],
      ["URX44", "output.source-pair", { output: "main" }, "256", "289", "split"],
      ["URX44", "output.source-pair", { output: "main" }, NONE, "257", "split"],
      ["URX44", "output.source-pair", { output: "main" }, "0", NONE, "split"],
      ["URX44", "output.source-pair", { output: "main" }, "4", "4", "split"],
      ["URX44", "output.source-pair", { output: "main" }, "5", "4", "split"],
      ["URX44", "output.source-pair", { output: "main" }, "1", "0", "split"],
      ["URX44", "output.source-pair", { output: "main" }, "1", "2", "split"],
      ["URX22", "output.source-pair", { output: "main" }, "2", "2", "split"],
      // A pair the destination's write does not take still reads as itself.
      ["URX44", "bus.source-pair", { bus: "stream" }, NONE, NONE, "none"],
      ["URX44", "bus.source-pair", { bus: "stream" }, "0", "0", "channel-1"],
      ["URX44", "bus.source-pair", { bus: "monitor-1" }, "336", "337", "monitor-1"],
      ["URX44V", "recorder.source-pair", { pair: 5 }, "338", "339", "monitor-2"],
      ["URX44V", "recorder.source-pair", { pair: 5 }, "339", "338", "split"],
    ];
    for (const [model, id, target, left, right, value] of cases) {
      const label = `${model} ${id} ${JSON.stringify(target)} ${left} ${right}`;
      const unit = new FakeTransport().script("getNumeric", read(left), read(right));
      const reading = await readAny(new OperationContext(unit, model), id, target);
      expect(reading.value, label).toBe(value);
      expect(typeof reading.observedAt, label).toBe("string");
      expect(trace(unit), label).toEqual(writeAddressesOf(model, id as never, target).map((address) => ["getNumeric", address, undefined]));
    }
    // The tracks of each pair, odd first.
    for (let pair = 1; pair <= 8; pair += 1) {
      const unit = new FakeTransport().script("getNumeric", read("288"), read("289"));
      expect((await readAny(new OperationContext(unit, "URX44"), "recorder.source-pair", { pair })).value).toBe("mix-1");
      expect(unit.calls.map(({ address }) => address)).toEqual([at(736, 2 * pair - 2), at(736, 2 * pair - 1)]);
    }
  });

  it("fail a read whole at the half that failed, reading nothing after it", async () => {
    const target = { output: "main" };
    const invalidRight = new FakeTransport().script("getNumeric", read("256"), read("340"));
    const right = await failed(readAny(new OperationContext(invalidRight, "URX44"), "output.source-pair", target));
    expect([right?.code, right?.progress]).toEqual(["invalid_response", { failedComponent: "right" }]);
    expect(invalidRight.calls.length).toBe(2);
    const rejectedLeft = new FakeTransport().script("getNumeric", rejected, read("257"));
    const left = await failed(readAny(new OperationContext(rejectedLeft, "URX44"), "output.source-pair", target));
    expect([left?.code, left?.progress]).toEqual(["device_rejected", { failedComponent: "left" }]);
    expect(rejectedLeft.calls.length).toBe(1);
    // A target the read refuses is refused with no request.
    const none = new FakeTransport();
    expect((await failed(readAny(new OperationContext(none, "URX22"), "recorder.source-pair", { pair: 1 })))?.code).toBe("unsupported_operation");
    expect((await failed(readAny(new OperationContext(none, "URX44"), "bus.source-pair", { bus: "mix-1" })))?.code).toBe("unsupported_operation");
    expect(none.calls).toEqual([]);
    // Each half still reads alone, as its side setting.
    const side = new FakeTransport().script("getNumeric", read("289"));
    expect((await readAny(new OperationContext(side, "URX44"), "output.source", { output: "main", side: "right" })).value).toBe("mix-1-right");
  });

  it("read both halves' stored values, and write back only a pair the setting's own write sends, left first", async () => {
    const numeric = (value: string) => ({ kind: "numeric" as const, value });
    const target = { bus: "monitor-2" } as const;
    const reads = new FakeTransport().script("getNumeric", read("256"), read("291"));
    const stored = await readStoredValues(new OperationContext(reads, "URX44"), "bus.source-pair", target);
    expect(stored).toEqual([numeric("256"), numeric("291")]);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(trace(reads)).toEqual([
      ["getNumeric", at(719, 1), undefined],
      ["getNumeric", at(720, 1), undefined],
    ]);
    const handler = settingHandlers["bus.source-pair"];
    expect(handler.storedAddresses("URX44", target)).toEqual([
      { at: at(719, 1), kind: "numeric" },
      { at: at(720, 1), kind: "numeric" },
    ]);
    // The raws the setting's own write sends for a pair: written back as stored, one step each.
    const rawsOf = async (id: string, to: unknown, token: string) => {
      const sent = new FakeTransport().script("setNumeric", accepted, accepted);
      await writeAny(new OperationContext(sent, "URX44"), id, to, token);
      return trace(sent).map((call) => numeric(String(call[2])));
    };
    const back = await rawsOf("bus.source-pair", target, "stereo");
    const [left, right] = back.map(({ value }) => value) as [string, string];
    const writes = new FakeTransport().script("setNumeric", accepted, accepted);
    const result = await writeStoredValues(new OperationContext(writes, "URX44"), "bus.source-pair", target, back);
    expect(trace(writes)).toEqual([
      ["setNumeric", at(719, 1), left],
      ["setNumeric", at(720, 1), right],
    ]);
    expect(result).toEqual({
      requested: back,
      planned: back,
      outcome: "accepted",
      steps: [
        { component: "left", requested: left, planned: left, outcome: "accepted" },
        { component: "right", requested: right, planned: right, outcome: "accepted" },
      ],
    });
    // Refused before any request: a split (the halves swapped; one half from another source), and a pair the
    // destination's write does not take (a MONITOR's own lanes), so no write of a source pair sets the halves apart.
    const own = await rawsOf("output.source-pair", { output: "main" }, "monitor-2");
    const refusedBack = new FakeTransport();
    for (const bad of [[back[1], back[0]], [back[0], numeric("339")], own]) {
      expect((await failed(writeStoredValues(new OperationContext(refusedBack, "URX44"), "bus.source-pair", target, bad as never)))?.code, JSON.stringify(bad)).toBe("unsupported_operation");
    }
    expect(refusedBack.calls).toEqual([]);
    // The left kept when the right fails; a value of another kind or count refused before any request.
    const partial = new FakeTransport().script("setNumeric", accepted, rejected);
    const failure = await failed(writeStoredValues(new OperationContext(partial, "URX44"), "output.source-pair", { output: "main" }, back));
    expect((failure?.progress as { steps: { outcome: string }[] }).steps.map(({ outcome }) => outcome)).toEqual(["accepted", "rejected"]);
    const none = new FakeTransport();
    for (const bad of [[numeric("256")], [numeric("256"), { kind: "text", value: "257" }], [numeric("256"), numeric("257"), numeric("258")]]) {
      expect((await failed(writeStoredValues(new OperationContext(none, "URX44"), "output.source-pair", { output: "main" }, bad as never)))?.code, JSON.stringify(bad)).toBe("invalid_input");
    }
    expect(none.calls).toEqual([]);
    // A failed read of the right half fails the whole read, naming it.
    const broken = new FakeTransport().script("getNumeric", read("256"), rejected);
    const readFailure = await failed(readStoredValues(new OperationContext(broken, "URX44"), "recorder.source-pair", { pair: 1 }));
    expect([readFailure?.code, readFailure?.progress]).toEqual(["device_rejected", { failedComponent: "right" }]);
  });

  it("let one pair's reads and writes on one connection take turns, so none lands between another's two halves", async () => {
    const target = { output: "main" } as const;
    const unit = new HeldHalves();
    const on = () => new OperationContext(unit, "URX44");
    // Two writes started together: the second starts after the first's right half.
    await Promise.all([writeAny(on(), "output.source-pair", target, "mix-1"), writeAny(on(), "output.source-pair", target, "mix-2")]);
    expect((await readAny(on(), "output.source-pair", target)).value).toBe("mix-2");
    const [first, second] = [unit.calls.slice(0, 2), unit.calls.slice(2, 4)].map((halves) => halves.map(({ method, address }) => [method, address]));
    expect(first).toEqual(second);
    expect(first).toEqual([
      ["setNumeric", at(730, 0)],
      ["setNumeric", at(730, 1)],
    ]);
    // A read started with a write reads the pair before or after it, never one half of each; a stored write back takes its turn too.
    const before = await readStoredValues(on(), "output.source-pair", target);
    const [during] = await Promise.all([readAny(on(), "output.source-pair", target), writeAny(on(), "output.source-pair", target, "stereo")]);
    expect(during.value).toBe("mix-2");
    const [, after] = await Promise.all([writeStoredValues(on(), "output.source-pair", target, before), readAny(on(), "output.source-pair", target)]);
    expect(after.value).toBe("mix-2");
    const [storedDuring] = await Promise.all([readStoredValues(on(), "output.source-pair", target), writeAny(on(), "output.source-pair", target, "mix-1")]);
    expect(storedDuring).toEqual(before);
    const [, storedAfter] = await Promise.all([writeAny(on(), "output.source-pair", target, "mix-2"), readStoredValues(on(), "output.source-pair", target)]);
    expect(storedAfter).toEqual(before);
    await writeAny(on(), "output.source-pair", target, "mix-1");
    const mix1 = await readStoredValues(on(), "output.source-pair", target);
    const sent = unit.calls.length;
    await Promise.all([writeStoredValues(on(), "output.source-pair", target, mix1), writeStoredValues(on(), "output.source-pair", target, before)]);
    expect(unit.calls.slice(sent).map(({ address, value }) => [address, value])).toEqual([
      [at(730, 0), mix1[0]?.value],
      [at(730, 1), mix1[1]?.value],
      [at(730, 0), before[0]?.value],
      [at(730, 1), before[1]?.value],
    ]);
    expect((await readAny(on(), "output.source-pair", target)).value).toBe("mix-2");
    // Adapters that name one connection share its turns; another connection does not wait.
    const connection = {};
    const shared = new HeldHalves();
    await Promise.all(
      (["mix-1", "mix-2"] as const).map((token) => writeAny(new OperationContext(new SharedAdapter(shared, connection), "URX44"), "output.source-pair", target, token)),
    );
    expect((await readAny(new OperationContext(shared, "URX44"), "output.source-pair", target)).value).toBe("mix-2");
    // A failed operation does not hold the next one back.
    const failing = new FakeTransport().script("setNumeric", rejected);
    await Promise.all([
      failed(writeAny(new OperationContext(failing, "URX44"), "output.source-pair", target, "mix-1")),
      writeAny(new OperationContext(failing, "URX44"), "output.source-pair", target, "mix-2").then(
        () => "accepted",
        () => "failed",
      ),
    ]).then(([failure, next]) => {
      expect(failure?.code).toBe("device_rejected");
      expect(next).toBe("failed");
    });
    expect(failing.calls.map(({ method }) => method)).toEqual(["setNumeric", "setNumeric"]);
  });

  it("use the destination and the values given when called, whatever the caller changes while the call waits its turn", async () => {
    const unit = new HeldHalves();
    const on = () => new OperationContext(unit, "URX44");
    await writeAny(on(), "output.source-pair", { output: "main" }, "mix-1");
    const mix1 = await readStoredValues(on(), "output.source-pair", { output: "main" });
    await writeAny(on(), "output.source-pair", { output: "main" }, "mix-2");
    const mix2 = await readStoredValues(on(), "output.source-pair", { output: "main" });
    const sent = unit.calls.length;
    // Each call waits behind the one before it; the caller then points its target elsewhere and changes the values it gave.
    const moving = { output: "main" };
    const given = mix1.map((stored) => ({ ...stored }));
    const calls = [
      writeAny(on(), "output.source-pair", { output: "main" }, "stereo"),
      writeAny(on(), "output.source-pair", moving, "mix-2"),
      readAny(on(), "output.source-pair", moving),
      readStoredValues(on(), "output.source-pair", moving),
      writeStoredValues(on(), "output.source-pair", moving, given),
    ];
    moving.output = "line";
    given[0] = { kind: "numeric", value: NONE };
    (given[1] as { value: string }).value = NONE;
    const [, , read, stored] = (await Promise.all(calls)) as [unknown, unknown, { value: string }, readonly unknown[]];
    expect(unit.calls.slice(sent).every(({ address }) => address?.paramId === 730)).toBe(true);
    expect(read.value).toBe("mix-2");
    expect(stored).toEqual(mix2);
    expect((await readAny(on(), "output.source-pair", { output: "main" })).value).toBe("mix-1");
  });

  it("decode a settings file's two halves as the pair they form, and give no decoding of a notification of one half", () => {
    const chunk = (values: Record<number, (number | string)[]>): UrxfChunk => ({ name: "CURRENT", label: "", params: new Map(Object.entries(values).map(([id, each]) => [Number(id), each])) as unknown as UrxfChunk["params"] });
    const decode = (values: Record<number, (number | string)[]>, model: string, id: string, target: object) =>
      (() => {
        try {
          return decodeFileSetting(chunk(values), model, ...([id, target] as unknown as ReadArgs));
        } catch (error) {
          return operationFailureOf(error)?.code;
        }
      })();
    expect(decode({ 730: [288, 289] }, "URX44", "output.source-pair", { output: "main" })).toBe("mix-1");
    expect(decode({ 730: [288 + TAG, 289] }, "URX44", "output.source-pair", { output: "main" })).toBe("mix-1");
    expect(decode({ 730: [256, 289] }, "URX44", "output.source-pair", { output: "main" })).toBe("split");
    expect(decode({ 705: [256], 706: [257] }, "URX44", "bus.source-pair", { bus: "stream" })).toBe("stereo");
    expect(decode({ 736: [0, 0, 2, 3] }, "URX44V", "recorder.source-pair", { pair: 2 })).toBe("channel-3-4");
    expect(decode({ 730: [2, 3] }, "URX22", "output.source-pair", { output: "main" })).toBe("channel-3");
    // A missing half, a half of another type, or a lane no model has refuses the value.
    expect(decode({ 730: [288] }, "URX44", "output.source-pair", { output: "main" })).toBe("invalid_input");
    expect(decode({ 730: ["288", 289] }, "URX44", "output.source-pair", { output: "main" })).toBe("invalid_input");
    expect(decode({ 730: [288, 340] }, "URX44", "output.source-pair", { output: "main" })).toBe("invalid_input");
    expect(decode({ 736: [0, 0] }, "URX22", "recorder.source-pair", { pair: 1 })).toBe("unsupported_operation");
    // Each half alone still decodes through its side setting.
    expect(decode({ 730: [256, 289] }, "URX44", "output.source", { output: "main", side: "right" })).toBe("mix-1-right");
    // One half's notification decodes no pair; a target the read refuses is refused alike.
    expect(storedValueDecoder("URX44", "output.source-pair", { output: "main" })).toBeUndefined();
    expect(refusal(() => storedValueDecoder("URX44", "output.source-pair", { output: "main", side: "left" }))).toBe("invalid_input");
    expect(storedValueDecoder("URX44", "output.source", { output: "main", side: "left" })?.({ kind: "numeric", value: "256" })).toBe("stereo-left");
  });

  it("decode no pair from a stored value set of another length, and decode no file setting a read cannot locate", () => {
    const located = settingHandlers["output.source-pair"].locateAll?.("URX44", { output: "main" });
    if (located === undefined) throw new Error("output.source-pair locates no address set");
    expect(located.at).toHaveLength(2);
    expect(located.decode(["0"])).toBeUndefined();
    expect(located.decode(["0", "0", "0"])).toBeUndefined();
    // A setting with no single address and no address set: its file value is not one this package decodes.
    expect(refusal(() => decodeFileSetting({ params: [] } as unknown as UrxfChunk, "URX44", ...(["knob.assignment", { bank: 1, knob: "a" }] as unknown as ReadArgs)))).toBe("unsupported_operation");
  });

  it("publish each model's pairs and every known token from the halves' lanes, `split` among neither", () => {
    const value = settingDefinitions["output.source-pair"].rule.value;
    expect(settingDefinitions["bus.source-pair"].rule.value).toBe(value);
    expect(settingDefinitions["recorder.source-pair"].rule.value).toBe(value);
    expect(value.split).toBe("split");
    for (const model of MODELS) {
      expect(value.byModel[model]?.map((pair) => pair.token), model).toEqual(expect.arrayContaining((PAIRS[model] ?? []).map(([token]) => token)));
      expect(value.byModel[model]?.length, model).toBe(PAIRS[model]?.length);
    }
    expect(new Set(value.known)).toEqual(new Set([...(PAIRS["URX22"] ?? []), ...(PAIRS["URX44"] ?? [])].map(([token]) => token)));
    expect(value.known).not.toContain("split");
    for (const id of ["output.source-pair", "bus.source-pair", "recorder.source-pair"] as const) {
      expect(settingDefinitions[id].writable, id).toBe(true);
    }
    for (const id of ["output.source", "bus.source", "recorder.source"] as const) {
      expect(settingDefinitions[id].writable, id).toBe(false);
    }
  });
});
