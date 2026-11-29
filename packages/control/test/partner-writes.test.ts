// F03-G writes whose partner instance follows natively: measured on URX22
// and URX44V, with URX44 taken to behave as URX44V, so a write is one request
// at the representative on every model. STEREO EQ Type and EQ On have one
// instance and write it once. A MIX name or color write does not move its
// partner, so it stays unbound on every model. The sends are covered,
// family by family, in sends.test.ts.

import { describe, expect, it } from "vitest";
import { MODELS, PARTNER_FOLLOWS } from "../src/catalog/models.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import { writeSetting, type WriteArgs } from "../src/operations/registry.js";
import { FakeTransport } from "./fake-transport.js";

const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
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

/** Writes whose partner does not follow: refused everywhere before any request. */
const UNBOUND: [string, object, unknown][] = mixes.flatMap(([bus]): [string, object, unknown][] => [
  ["bus.name", { bus }, "AB"],
  ["bus.color", { bus }, "red"],
]);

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

  it("keep the MIX name and color writes unbound on every model", async () => {
    for (const model of MODELS) {
      for (const [id, target, value] of UNBOUND) {
        const transport = new FakeTransport();
        const label = `${model} ${id} ${JSON.stringify(target)}`;
        expect((await failureOf(writeAny(new OperationContext(transport, model), id, target, value)))?.code, label).toBe(
          "unsupported_operation",
        );
        expect(transport.calls, label).toEqual([]);
      }
    }
  });
});
