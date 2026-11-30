import { describe, expect, it } from "vitest";
import { settingDefinitions } from "../src/catalog/settings.js";
import { EXCLUDED } from "../src/composition/coverage.js";
import { targetsOf } from "../src/composition/targets.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import { decodeFileSetting, dryRunSetting, previewSetting, readSetting, readStoredValues, settingHandlers, storedValueDecoder, writeSetting, writeStoredValues, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import type { ParameterAddress, TransportRequest } from "../src/operations/transport.js";
import { FakeTransport } from "./fake-transport.js";

/** A unit that holds one selection: reads answer what it holds now, writes take effect in the order they arrive. */
class HeldSelection extends FakeTransport {
  held: string;
  constructor(initial: string) {
    super();
    this.held = initial;
  }
  override getNumeric(address: ParameterAddress, request: TransportRequest): Promise<unknown> {
    this.script("getNumeric", read(this.held));
    return super.getNumeric(address, request);
  }
  override setNumeric(address: ParameterAddress, value: string, request: TransportRequest): Promise<unknown> {
    this.held = value;
    this.script("setNumeric", accepted);
    return super.setNumeric(address, value, request);
  }
}

/** One adapter of several over `unit`'s connection: its requests reach `unit`, and it names the connection. */
class SharedAdapter extends FakeTransport {
  readonly #unit: HeldSelection;
  constructor(unit: HeldSelection, readonly connection: object | undefined) {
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
const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "400" } };
const readAny = (c: OperationContext, id: string, target: unknown) => readSetting(c, ...([id, target] as unknown as ReadArgs));
const writeAny = (c: OperationContext, id: string, target: unknown, value: unknown) => writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
async function failureOf(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
const at = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });

describe("Recall Safe (F14-S)", () => {
  it("read a column of a row's selection from one read: on, off or partial", async () => {
    for (const [raw, value] of [
      ["4080", "on"],
      ["0", "off"],
      ["16", "partial"],
      ["4294967295", "on"],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      const reading = await readAny(new OperationContext(transport, "URX44V"), "recall-safe.item", { channel: 3, item: "to-mix" });
      expect(reading.value, raw).toBe(value);
      expect(transport.calls.map((call) => [call.method, call.address])).toEqual([["getNumeric", at(745, 2)]]);
    }
  });

  it("address each row by its kind: a mono channel, a stereo channel by its first channel, and each bus", async () => {
    for (const [model, target, paramId, y] of [
      ["URX22", { channel: 2 }, 745, 1],
      ["URX22", { channel: 3 }, 747, 0],
      ["URX44V", { channel: 11 }, 747, 3],
      ["URX44V", { bus: "fx-2" }, 749, 1],
      ["URX44V", { bus: "stereo" }, 753, 0],
      ["URX44V", { bus: "mix-2" }, 755, 2],
      ["URX44V", { bus: "stream" }, 757, 0],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read("0"));
      await readAny(new OperationContext(transport, model), "recall-safe.selection", target);
      expect(transport.calls[0]?.address, `${model} ${JSON.stringify(target)}`).toEqual(at(paramId, y));
    }
  });

  it("write a column by reading the selection, setting or clearing its bits, and keeping every other bit, unknown ones included", async () => {
    // Name and a bit no column names (bit 30) set; CH ON on, then Name off.
    const held = 0x100000 | 0x40000000;
    for (const [requested, item, sent] of [
      ["on", "ch-on", held | 0x2],
      ["off", "name", 0x40000000],
      ["on", "name", held],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(`${held}`)).script("setNumeric", accepted);
      const result = await writeAny(new OperationContext(transport, "URX44V"), "recall-safe.item", { channel: 1, item }, requested);
      expect(result).toMatchObject({ requested, planned: requested, outcome: "accepted" });
      expect(transport.calls.map((call) => [call.method, call.address, call.value])).toEqual([
        ["getNumeric", at(745, 0), undefined],
        ["setNumeric", at(745, 0), `${sent}`],
      ]);
    }
  });

  it("send no write when the selection's read fails or answers out of range, and refuse a partial write before any request", async () => {
    const refused = new FakeTransport().script("getNumeric", rejected);
    expect((await failureOf(writeAny(new OperationContext(refused, "URX44V"), "recall-safe.item", { bus: "mix-1", item: "name" }, "on")))?.code).toBe("device_rejected");
    expect(refused.calls.map((call) => call.method)).toEqual(["getNumeric"]);
    for (const raw of ["-1", "4294967296"]) {
      const odd = new FakeTransport().script("getNumeric", read(raw));
      expect((await failureOf(writeAny(new OperationContext(odd, "URX44V"), "recall-safe.item", { bus: "mix-1", item: "name" }, "on")))?.code, raw).toBe("invalid_response");
      expect(odd.calls.map((call) => call.method), raw).toEqual(["getNumeric"]);
    }
    const none = new FakeTransport();
    expect((await failureOf(writeAny(new OperationContext(none, "URX44V"), "recall-safe.item", { channel: 1, item: "name" }, "partial")))?.code).toBe("invalid_input");
    expect(none.calls).toEqual([]);
  });

  it("refuse a column the row has no button for as unsupported, and an unknown column, row or extra key as invalid, before any request", async () => {
    for (const [target, code] of [
      [{ bus: "stream", item: "ch-on" }, "unsupported_operation"],
      [{ bus: "fx-1", item: "rec-point" }, "unsupported_operation"],
      [{ channel: 1, item: "pan" }, "invalid_input"],
      [{ channel: 6, item: "name" }, "invalid_input"],
      [{ bus: "monitor-1", item: "name" }, "invalid_input"],
      [{ channel: 1, bus: "stereo", item: "name" }, "invalid_input"],
      [{ channel: 1 }, "invalid_input"],
    ] as const) {
      const transport = new FakeTransport();
      expect((await failureOf(readAny(new OperationContext(transport, "URX44V"), "recall-safe.item", target)))?.code, JSON.stringify(target)).toBe(code);
      expect(transport.calls).toEqual([]);
    }
  });

  it("dry-run a column with the selection's read and no write, and refuse a plan with no traffic, as the value sent depends on that read", async () => {
    const transport = new FakeTransport().script("getNumeric", read("0"));
    const plan = await dryRunSetting(new OperationContext(transport, "URX44V"), ...(["recall-safe.item", { channel: 1, item: "name" }, "on"] as unknown as WriteArgs));
    expect(plan).toMatchObject({ requested: "on", planned: "on", unverified: [] });
    expect(transport.calls.map((call) => call.method)).toEqual(["getNumeric"]);
    const preview = () => previewSetting("URX44V", ...(["recall-safe.item", { channel: 1, item: "name" }, "off"] as unknown as WriteArgs));
    expect(operationFailureOf((() => { try { preview(); } catch (error) { return error; } })())?.code).toBe("invalid_input");
    expect(settingHandlers["recall-safe.item"].validate?.("URX44V", { channel: 1, item: "name" }, "off")).toBeUndefined();
  });

  it("write a whole selection as given with no read first, and read it as an integer", async () => {
    const transport = new FakeTransport().script("setNumeric", accepted).script("getNumeric", read("1048578"));
    const c = new OperationContext(transport, "URX22");
    expect(await writeAny(c, "recall-safe.selection", { channel: 1 }, 1048578)).toMatchObject({ requested: 1048578, planned: 1048578, outcome: "accepted" });
    expect((await readAny(c, "recall-safe.selection", { channel: 1 })).value).toBe(1048578);
    expect(transport.calls.map((call) => [call.method, call.address, call.value])).toEqual([
      ["setNumeric", at(745, 0), "1048578"],
      ["getNumeric", at(745, 0), undefined],
    ]);
    for (const value of [-1, 4294967296, 1.5, "abc"]) {
      expect((await failureOf(writeAny(new OperationContext(new FakeTransport(), "URX22"), "recall-safe.selection", { channel: 1 }, value)))?.code, String(value)).toBe("invalid_input");
    }
  });

  it("run two changes of one row on one connection one after the other, so neither undoes the other", async () => {
    for (const [initial, changes, final] of [
      ["0", [["ch-level", "on"], ["ch-on", "on"]], "3"],
      ["3", [["ch-level", "off"], ["ch-on", "off"]], "0"],
      ["1", [["ch-level", "off"], ["ch-on", "on"]], "2"],
    ] as const) {
      const transport = new HeldSelection(initial);
      await Promise.all(changes.map(([item, value]) => writeAny(new OperationContext(transport, "URX44V"), "recall-safe.item", { channel: 1, item }, value)));
      expect(transport.held, JSON.stringify(changes)).toBe(final);
      expect(transport.calls.map((call) => call.method), JSON.stringify(changes)).toEqual(["getNumeric", "setNumeric", "getNumeric", "setNumeric"]);
    }
    // A whole-selection write and a stored write back take their turn too.
    const transport = new HeldSelection("0");
    await Promise.all([
      writeAny(new OperationContext(transport, "URX44V"), "recall-safe.item", { channel: 1, item: "ch-on" }, "on"),
      writeAny(new OperationContext(transport, "URX44V"), "recall-safe.selection", { channel: 1 }, 8),
      writeStoredValues(new OperationContext(transport, "URX44V"), "recall-safe.selection", { channel: 1 }, [{ kind: "numeric", value: "16" }]),
    ]);
    expect(transport.calls.map((call) => [call.method, call.value])).toEqual([
      ["getNumeric", undefined],
      ["setNumeric", "2"],
      ["setNumeric", "8"],
      ["setNumeric", "16"],
    ]);
  });

  it("queue the writes of one row by the connection the adapters name, though each operation has an adapter of its own", async () => {
    const connection = {};
    const unit = new HeldSelection("0");
    await Promise.all(
      (["ch-level", "ch-on"] as const).map((item) => writeAny(new OperationContext(new SharedAdapter(unit, connection), "URX44V"), "recall-safe.item", { channel: 1, item }, "on")),
    );
    expect(unit.held).toBe("3");
    expect(unit.calls.map((call) => call.method)).toEqual(["getNumeric", "setNumeric", "getNumeric", "setNumeric"]);
  });

  it("take a whole selection as a number or a decimal, answering a decimal with its canonical form", async () => {
    for (const requested of [17, { decimal: "17" }, { decimal: "17.0" }] as const) {
      const transport = new FakeTransport().script("setNumeric", accepted);
      const result = await writeAny(new OperationContext(transport, "URX44V"), "recall-safe.selection", { bus: "stereo" }, requested);
      expect(transport.calls.map((call) => call.value), JSON.stringify(requested)).toEqual(["17"]);
      expect(result.planned, JSON.stringify(requested)).toEqual(typeof requested === "number" ? 17 : { decimal: "17" });
    }
    for (const requested of [{ decimal: "1.5" }, { decimal: "4294967296" }, { decimal: "-1" }, "17"]) {
      expect((await failureOf(writeAny(new OperationContext(new FakeTransport(), "URX44V"), "recall-safe.selection", { bus: "stereo" }, requested)))?.code, JSON.stringify(requested)).toBe("invalid_input");
    }
  });

  it("decode a stored selection and [Safe] from a file or a notification as a read does, with no traffic", () => {
    // A CURRENT chunk with CH 3's selection (745 y 2), MIX 2's selection (755 y 2) and MIX 2's [Safe] (754 y 2).
    const chunk = { name: "CURRENT", label: "", params: new Map<number, readonly number[]>([[745, [0, 0, 16]], [755, [0, 0, 1048578]], [754, [0, 0, 1]]]) };
    const fileValue = (id: string, target: object) => decodeFileSetting(chunk, "URX44V", ...([id, target] as unknown as ReadArgs));
    expect(fileValue("recall-safe.item", { channel: 3, item: "to-mix" })).toBe("partial");
    expect(fileValue("recall-safe.selection", { bus: "mix-2" })).toBe(1048578);
    expect(fileValue("recall-safe.safe", { bus: "mix-2" })).toBe(true);
    expect(storedValueDecoder("URX44V", "recall-safe.item", { channel: 1, item: "name" })?.({ kind: "numeric", value: "1048576" })).toBe("on");
    expect(storedValueDecoder("URX44V", "recall-safe.selection", { channel: 1 })?.({ kind: "numeric", value: "4294967296" })).toBeUndefined();
    expect(storedValueDecoder("URX44V", "recall-safe.safe", { channel: 1 })?.({ kind: "numeric", value: "0" })).toBe(false);
  });

  it("read a row's selection as stored and write it back as given, for a column and for the whole row", async () => {
    for (const id of ["recall-safe.item", "recall-safe.selection"] as const) {
      const target = id === "recall-safe.item" ? { bus: "stereo", item: "name" } : { bus: "stereo" };
      const transport = new FakeTransport().script("getNumeric", read("1048580")).script("setNumeric", accepted);
      const c = new OperationContext(transport, "URX44V");
      const stored = await readStoredValues(c, id, target);
      expect(stored, id).toEqual([{ kind: "numeric", value: "1048580" }]);
      expect(await writeStoredValues(c, id, target, stored), id).toMatchObject({ outcome: "accepted" });
      expect(transport.calls.map((call) => [call.method, call.address, call.value]), id).toEqual([
        ["getNumeric", at(753, 0), undefined],
        ["setNumeric", at(753, 0), "1048580"],
      ]);
    }
  });

  it("check each setting's target with no traffic, and decode no stored value that is not an integer", () => {
    expect(() => settingHandlers["recall-safe.item"].check?.("URX44V", { channel: 5, item: "processing" })).not.toThrow();
    expect(() => settingHandlers["recall-safe.selection"].check?.("URX44V", { bus: "fx-2" })).not.toThrow();
    expect(() => settingHandlers["recall-safe.safe"].check?.("URX44V", { bus: "stream" })).not.toThrow();
    for (const id of ["recall-safe.selection", "recall-safe.safe"] as const) {
      expect(operationFailureOf((() => { try { settingHandlers[id].check?.("URX22", { channel: 11 }); } catch (error) { return error; } })())?.code, id).toBe("invalid_input");
    }
    expect(storedValueDecoder("URX44V", "recall-safe.item", { channel: 1, item: "name" })?.({ kind: "numeric", value: "1.5" })).toBeUndefined();
    expect(storedValueDecoder("URX44V", "recall-safe.safe", { channel: 1 })?.({ kind: "numeric", value: "x" })).toBeUndefined();
    expect(storedValueDecoder("URX44V", "recall-safe.safe", { channel: 1 })?.({ kind: "text", value: "1" })).toBeUndefined();
  });

  it("read a row's [Safe] and expose no write path for it", async () => {
    for (const [raw, value] of [
      ["0", false],
      ["1", true],
    ] as const) {
      const transport = new FakeTransport().script("getNumeric", read(raw));
      expect((await readAny(new OperationContext(transport, "URX44V"), "recall-safe.safe", { bus: "mix-2" })).value).toBe(value);
      expect(transport.calls[0]?.address).toEqual(at(754, 2));
    }
    expect(settingDefinitions["recall-safe.safe"].writable).toBe(false);
    expect("write" in settingHandlers["recall-safe.safe"]).toBe(false);
  });

  it("enumerate every row and column of each model, and leave them out of a settings application", () => {
    const rows = targetsOf(settingDefinitions["recall-safe.safe"].rule, "URX22");
    expect(rows).toEqual([1, 2, 3, 5, 7, 9].map((channel) => ({ channel })).concat(["stereo", "mix-1", "mix-2", "fx-1", "fx-2", "stream"].map((bus) => ({ bus })) as never[]));
    const items = targetsOf(settingDefinitions["recall-safe.item"].rule, "URX44V") as { channel?: number; bus?: string; item: string }[];
    expect(items.filter((each) => each.channel === 1).map((each) => each.item)).toEqual(["ch-level", "ch-on", "to-st", "to-mix", "to-fx", "source", "ha", "name", "rec-point", "processing"]);
    expect(items.filter((each) => each.bus === "stream").map((each) => each.item)).toEqual(["source", "name", "processing"]);
    for (const id of ["recall-safe.item", "recall-safe.selection", "recall-safe.safe"] as const) expect(EXCLUDED[id], id).toBe("excluded_by_scope");
  });
});

describe("the Guitar engine's On with no holder (F06-G-B)", () => {
  it("read and write 697 y 1 once on URX44 and URX44V, and refuse it on URX22 before any request", async () => {
    for (const model of ["URX44", "URX44V"] as const) {
      const transport = new FakeTransport().script("getNumeric", read("1")).script("setNumeric", accepted);
      const c = new OperationContext(transport, model);
      expect((await readAny(c, "insert-fx.guitar-engine.on", {})).value).toBe(true);
      expect(await writeAny(c, "insert-fx.guitar-engine.on", {}, false)).toMatchObject({ planned: false, outcome: "accepted" });
      expect(transport.calls.map((call) => [call.method, call.address, call.value])).toEqual([
        ["getNumeric", at(697, 1), undefined],
        ["setNumeric", at(697, 1), "0"],
      ]);
    }
    const none = new FakeTransport();
    expect((await failureOf(readAny(new OperationContext(none, "URX22"), "insert-fx.guitar-engine.on", {})))?.code).toBe("unsupported_operation");
    expect(none.calls).toEqual([]);
    expect(EXCLUDED["insert-fx.guitar-engine.on"]).toBe("device_controlled");
  });
});
