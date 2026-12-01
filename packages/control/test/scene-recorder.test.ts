import { describe, expect, it } from "vitest";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import { previewSetting, readSetting, writeSetting, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import { settingHandlers } from "../src/operations/registry.js";
import { FakeTransport } from "./fake-transport.js";

const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const readAny = (c: OperationContext, id: string, target: unknown) => readSetting(c, ...([id, target] as unknown as ReadArgs));
const writeAny = (c: OperationContext, id: string, target: unknown, value: unknown) =>
  writeSetting(c, ...([id, target, value] as unknown as WriteArgs));
async function failed(promise: Promise<unknown>) {
  return operationFailureOf(await promise.then(() => undefined, (error: unknown) => error));
}
async function observe(id: string, raw: string, model = "URX44", target: object = {}) {
  const transport = new FakeTransport().script("getNumeric", read(raw));
  // A read is exactly one GET: any further request shows as `calls` and fails an exact comparison.
  return readAny(new OperationContext(transport, model), id, target).then(
    (reading) =>
      transport.calls.length === 1
        ? { value: reading.value, address: transport.calls[0]?.address }
        : { value: reading.value, address: transport.calls[0]?.address, calls: transport.calls.length },
    (error: unknown) => ({ code: operationFailureOf(error)?.code, calls: transport.calls.length }),
  );
}

describe("scene references (F14-R)", () => {
  it("map all 71 references for both fields on every model, and nothing else", async () => {
    const references: [string, string][] = [
      ["32768", "initial"],
      ...Array.from({ length: 63 }, (_, i): [string, string] => [`${i}`, `user-${i + 1}`]),
      ["32769", "preset-1"],
      ["32770", "preset-2"],
      ["32771", "preset-3"],
      ["32772", "preset-4"],
      ["32773", "preset-5"],
      ["32774", "preset-6"],
      ["32775", "preset-7"],
    ];
    for (const [id, paramId] of [
      ["scene.current", 781],
      ["scene.cursor", 863],
    ] as const) {
      for (const model of ["URX22", "URX44", "URX44V"]) {
        for (const [raw, value] of references) {
          expect(await observe(id, raw, model), `${id} ${model} ${raw}`).toEqual({ value, address: { paramId, x: "0", y: "0" } });
        }
      }
      for (const raw of ["63", "32767", "32776", "-1", "101"]) {
        expect(await observe(id, raw), `${id} ${raw}`).toEqual({ code: "invalid_response", calls: 1 });
      }
      expect((await failed(writeAny(new OperationContext(new FakeTransport(), "URX44"), id, {}, "user-1")))?.code).toBe("unsupported_operation");
    }
  });
});

describe("recorder (F16-R)", () => {
  it("read state, card presence and track count strictly on URX44/V only", async () => {
    const states = ["stopped", "playing", "playback-paused", "recording", "record-standby", "recording-paused"];
    for (const [raw, value] of states.entries()) {
      expect(await observe("recorder.state", `${raw}`)).toEqual({ value, address: { paramId: 836, x: "0", y: "0" } });
    }
    expect(await observe("recorder.card-present", "1", "URX44V")).toEqual({ value: true, address: { paramId: 837, x: "0", y: "0" } });
    for (const [raw, value] of [
      ["1", 2],
      ["8", 16],
      ["4", 8],
    ] as const) {
      expect(await observe("recorder.track-count", raw)).toEqual({ value, address: { paramId: 839, x: "0", y: "0" } });
    }
    for (const [id, raw] of [
      ["recorder.state", "6"],
      ["recorder.card-present", "2"],
      ["recorder.track-count", "0"],
      ["recorder.track-count", "9"],
    ] as const) {
      expect(await observe(id, raw), `${id} ${raw}`).toEqual({ code: "invalid_response", calls: 1 });
    }
    for (const id of ["recorder.state", "recorder.card-present", "recorder.track-count"]) {
      expect(await observe(id, "0", "URX22"), id).toEqual({ code: "unsupported_operation", calls: 0 });
      expect((await failed(writeAny(new OperationContext(new FakeTransport(), "URX44"), id, {}, 1)))?.code).toBe("unsupported_operation");
    }
  });

  it("read every track's source lane once at (736, 0, N − 1), and write no track alone", async () => {
    for (let track = 1; track <= 16; track += 1) {
      expect(await observe("recorder.source", "289", "URX44", { track })).toEqual({ value: "mix-1-right", address: { paramId: 736, x: "0", y: `${track - 1}` } });
    }
    expect(await observe("recorder.source", "336", "URX44", { track: 1 })).toEqual({ value: "monitor-1-left", address: { paramId: 736, x: "0", y: "0" } });
    expect(await observe("recorder.source", `${258 + 0x80000000}`, "URX44", { track: 1 })).toEqual({ value: "stream-left", address: { paramId: 736, x: "0", y: "0" } });
    // A single track is read only: a write names a track pair, and a target the read refuses stays invalid.
    for (const [token, target, code] of [
      ["none", { track: 9 }, "unsupported_operation"],
      ["channel-1", { track: 9 }, "unsupported_operation"],
      ["stereo-left", { track: 16 }, "unsupported_operation"],
      ["monitor-2-right", { track: 1 }, "unsupported_operation"],
      ["none", { track: 17 }, "invalid_input"],
    ] as const) {
      const transport = new FakeTransport().script("setNumeric", accepted);
      expect((await failed(writeAny(new OperationContext(transport, "URX44V"), "recorder.source", target, token)))?.code, `${token} ${JSON.stringify(target)}`).toBe(code);
      expect(transport.calls, token).toEqual([]);
    }
    const plan = (value: unknown, target: object = { pair: 1 }, model = "URX44") => previewSetting(model, ...(["recorder.source-pair", target, value] as unknown as WriteArgs));
    expect(plan("stream").planned).toBe("stream");
    expect(plan("monitor-2").planned).toBe("monitor-2");
    for (const [value, code] of [
      ["channel-6", "invalid_input"],
      ["stereo-left", "invalid_input"],
      ["split", "invalid_input"],
    ] as const) {
      expect(() => plan(value), value).toThrow(new RegExp(code));
    }
    for (const target of [{ pair: 0 }, { pair: 9 }, { pair: 1.5 }, { pair: "1-2" }, { pair: 1, side: "left" }, { track: 1 }, {}]) {
      expect(() => plan("none", target), JSON.stringify(target)).toThrow(/invalid_input/);
    }
    expect(() => plan("none", { pair: 1 }, "URX22")).toThrow(/unsupported_operation/);
    for (const raw of ["12", "340", "-1"]) {
      expect(await observe("recorder.source", raw, "URX44", { track: 1 }), raw).toEqual({ code: "invalid_response", calls: 1 });
    }
  });
});

describe("scene and recorder reads expose no write path", () => {
  it("have no plan, write, validation or dry run in the public handler table", () => {
    for (const id of ["scene.current", "scene.cursor", "recorder.state", "recorder.card-present", "recorder.track-count", "recorder.source"] as const) {
      const handler = settingHandlers[id] as unknown as Record<string, unknown>;
      expect(["plan", "write", "validate", "dryRun", "writeComponent"].filter((key) => key in handler), id).toEqual([]);
      expect(typeof handler["read"], id).toBe("function");
    }
  });
});

describe("recorder sources on every track (F16-R)", () => {
  const WRITABLE: [string, string][] = [
    ["none", "4294967295"],
    ["channel-1", "0"],
    ["channel-2", "1"],
    ["channel-3", "2"],
    ["channel-4", "3"],
    ...[5, 7, 9, 11].flatMap((n, i): [string, string][] => [
      [`channel-${n}-left`, `${4 + 2 * i}`],
      [`channel-${n}-right`, `${5 + 2 * i}`],
    ]),
    ["stereo-left", "256"],
    ["stereo-right", "257"],
    ["mix-1-left", "288"],
    ["mix-1-right", "289"],
    ["mix-2-left", "290"],
    ["mix-2-right", "291"],
    // The unit takes and holds a STREAM or MONITOR lane at every track over the link.
    ["stream-left", "258"],
    ["stream-right", "259"],
    ["monitor-1-left", "336"],
    ["monitor-1-right", "337"],
    ["monitor-2-left", "338"],
    ["monitor-2-right", "339"],
  ];

  // It reads every lane at every track on both models, which on a machine whose cores are busy elsewhere can outlast
  // vitest's 5 s default.
  it("read every lane, plain or tagged, at every track on both models with one GET", async () => {
    const lanes = WRITABLE;
    expect(lanes.length).toBe(25);
    for (const model of ["URX44", "URX44V"] as const) {
      for (let track = 1; track <= 16; track += 1) {
        const at = { paramId: 736, x: "0", y: `${track - 1}` };
        for (const [token, raw] of lanes) {
          const raws = token === "none" ? [raw] : [raw, `${BigInt(raw) + 0x80000000n}`];
          for (const each of raws) {
            expect(await observe("recorder.source", each, model, { track }), `${model} ${track} ${token} ${each}`).toEqual({ value: token, address: at });
          }
        }
        expect(await observe("recorder.source", "340", model, { track }), `${model} ${track}`).toEqual({ code: "invalid_response", calls: 1 });
      }
    }
    // Every scene and recorder read with an invalid answer is one request, reported as invalid.
    for (const [id, raw] of [
      ["scene.current", "64"],
      ["scene.cursor", "32776"],
      ["recorder.state", "6"],
      ["recorder.card-present", "2"],
      ["recorder.track-count", "9"],
    ] as const) {
      for (const model of id.startsWith("scene") ? (["URX22", "URX44", "URX44V"] as const) : (["URX44", "URX44V"] as const)) {
        expect(await observe(id, raw, model), `${model} ${id}`).toEqual({ code: "invalid_response", calls: 1 });
      }
    }
  }, 30_000);

  /** Each pair a track pair takes and the raws its odd and even tracks are sent, written out apart from the catalog. */
  const PAIRS: [string, string, string][] = [
    ["none", "4294967295", "4294967295"],
    ["stereo", "256", "257"],
    ["stream", "258", "259"],
    ["mix-1", "288", "289"],
    ["mix-2", "290", "291"],
    ["monitor-1", "336", "337"],
    ["monitor-2", "338", "339"],
    ["channel-1", "0", "0"],
    ["channel-2", "1", "1"],
    ["channel-3", "2", "2"],
    ["channel-4", "3", "3"],
    ["channel-1-2", "0", "1"],
    ["channel-3-4", "2", "3"],
    ...[5, 7, 9, 11].map((n, i): [string, string, string] => [`channel-${n}`, `${4 + 2 * i}`, `${5 + 2 * i}`]),
  ];

  it("write each of the 17 pairs to both tracks of every track pair, the odd track first, on both models", async () => {
    expect(PAIRS.length).toBe(17);
    for (const model of ["URX44", "URX44V"] as const) {
      for (let pair = 1; pair <= 8; pair += 1) {
        for (const [token, odd, even] of PAIRS) {
          const transport = new FakeTransport().script("setNumeric", accepted, accepted);
          transport.timers = false;
          const result = await writeAny(new OperationContext(transport, model), "recorder.source-pair", { pair }, token);
          const label = `${model} ${pair} ${token}`;
          expect(result.planned, label).toBe(token);
          expect(transport.calls.map(({ method, address, value }) => [method, address, value]), label).toEqual([
            ["setNumeric", { paramId: 736, x: "0", y: `${2 * pair - 2}` }, odd],
            ["setNumeric", { paramId: 736, x: "0", y: `${2 * pair - 1}` }, even],
          ]);
        }
      }
    }
  });

  it("report a failed write once per track: the even track unsent after the odd one fails, the odd one kept when the even one fails", async () => {
    for (const model of ["URX44", "URX44V"] as const) {
      // A rejection or a timeout is the operation's result: no resend, no rollback.
      for (const [record, code, outcome] of [
        [{ kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } }, "device_rejected", "rejected"],
        [{ kind: "failure", failure: { kind: "cause", code: "response_timeout", phase: "response" }, evidence: { state: "unconfirmed" } }, "response_timeout", "uncertain"],
      ] as const) {
        for (const pair of [1, 2, 7, 8]) {
          const label = `${model} ${pair} ${code}`;
          const odd = new FakeTransport().script("setNumeric", record, accepted);
          const first = await failed(writeAny(new OperationContext(odd, model), "recorder.source-pair", { pair }, "mix-1"));
          expect(first?.code, label).toBe(code);
          expect((first?.progress as { steps: { outcome: string }[] }).steps.map((step) => step.outcome), label).toEqual([outcome, "not_sent"]);
          expect(odd.calls.length, label).toBe(1);
          const even = new FakeTransport().script("setNumeric", accepted, record);
          const second = await failed(writeAny(new OperationContext(even, model), "recorder.source-pair", { pair }, "mix-1"));
          expect(second?.code, label).toBe(code);
          expect((second?.progress as { steps: { outcome: string }[] }).steps.map((step) => step.outcome), label).toEqual(["accepted", outcome]);
          expect(even.calls.length, label).toBe(2);
        }
      }
    }
  });
});
