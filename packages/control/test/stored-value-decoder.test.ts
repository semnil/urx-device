// The decoding of a stored value as a notification of a setting's read
// address carries it, without traffic (storedValueDecoder): the same value a
// read of that stored value gives, for every located setting (a name's text
// and its numeric preset index apart), every FX-return parameter (a REV-X
// time by its Room Size) and every Insert-FX parameter; a value of the kind
// the read does not take decodes to nothing, and a target the read refuses
// is refused alike.

import { describe, expect, it } from "vitest";
import { MONO_CHANNELS } from "../src/catalog/channels.js";
import { FX_RETURN_RULES } from "../src/catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES, INSERT_FX_RULES } from "../src/catalog/insert-fx.js";
import { MODELS } from "../src/catalog/models.js";
import { settingDefinitions, type SettingDefinitionBase, type SettingId } from "../src/catalog/settings.js";
import { targetsOf } from "../src/composition/targets.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import * as operations from "../src/operations/index.js";
import { readSetting, settingHandlers, storedValueDecoder, type ReadArgs } from "../src/operations/registry.js";
import type { StoredValue } from "../src/operations/rules.js";
import { FakeTransport } from "./fake-transport.js";

const CANDIDATES = ["0", "1", "2", "3", "4", "6", "24", "50", "57", "60", "92", "93", "100", "200", "256", "288", "512", "768", "1000", "1024", "1792", "32768", "4294967295", "-600", "-1000", "-5400", "48000"];
const TEXTS = ["Name", "0001", "001", "01", "1", ""];
const NONE = "4294967295";
/** The settings whose read takes a name: received text, or a numeric preset index. */
const NAMES: readonly SettingId[] = ["channel.name", "bus.name"];

/** A unit answering each numeric read from `values` by "paramId:y", the rest with `fallback(paramId)`. */
class Unit extends FakeTransport {
  constructor(
    readonly values: Readonly<Record<string, string>>,
    readonly fallback: (paramId: number) => string = () => "0",
  ) {
    super();
    this.timers = false;
  }
  override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
    this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
    return Promise.resolve({ kind: "success", value: this.values[`${address.paramId}:${address.y}`] ?? this.fallback(address.paramId), evidence: { state: "read" } });
  }
}

/** The value a read gives on `unit`, or undefined where the read refuses what it read. */
async function readValue(unit: FakeTransport, model: string, id: SettingId, target: object): Promise<unknown> {
  return readSetting(new OperationContext(unit, model), ...([id, target] as unknown as ReadArgs)).then(
    (reading) => reading.value,
    (error: unknown) => {
      expect(operationFailureOf(error)?.code).toBe("invalid_response");
      return undefined;
    },
  );
}

const refusal = (run: () => unknown) => {
  try {
    run();
    return null;
  } catch (error) {
    return operationFailureOf(error)?.code ?? "thrown";
  }
};

describe("the decoding of a stored value (storedValueDecoder)", () => {
  it("is public from ./operations", () => {
    expect(operations.storedValueDecoder).toBe(storedValueDecoder);
  });

  it("decode a stored value of the kind the read takes as the setting's own locate does, and nothing of the other kind, at every target of every located setting but a name on every model", () => {
    let compared = 0;
    for (const model of MODELS) {
      for (const [id, definition] of Object.entries(settingDefinitions) as [SettingId, SettingDefinitionBase][]) {
        const locate = (settingHandlers[id] as { locate?: (model: string, target: unknown) => { text: boolean; decode: (raw: string) => unknown } }).locate;
        if (locate === undefined || NAMES.includes(id)) continue;
        for (const target of targetsOf(definition.rule, model)) {
          let own: ReturnType<typeof locate> | undefined;
          const refused = refusal(() => (own = locate(model, target)));
          if (refused !== null || own === undefined) {
            expect(refusal(() => storedValueDecoder(model, id, target)), `${model} ${id} ${JSON.stringify(target)}`).toBe(refused);
            continue;
          }
          const decode = storedValueDecoder(model, id, target) as (stored: StoredValue) => unknown;
          const kind = own.text ? "text" : "numeric";
          for (const raw of own.text ? TEXTS : CANDIDATES) {
            expect(decode({ kind, value: raw }), `${model} ${id} ${JSON.stringify(target)} ${raw}`).toEqual(own.decode(raw));
            expect(decode({ kind: own.text ? "numeric" : "text", value: raw }), `${model} ${id} ${JSON.stringify(target)} ${raw} as the other kind`).toBeUndefined();
          }
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });

  // Every parameter of every effect, each value read through the fake transport: about a second here, more on a loaded machine.
  it("decode a name's text as received and a numeric value as a preset index, as its read does, at every target on every model", async () => {
    let compared = 0;
    for (const model of MODELS) {
      for (const id of NAMES) {
        for (const target of targetsOf(settingDefinitions[id].rule, model)) {
          const label = `${model} ${id} ${JSON.stringify(target)}`;
          const decode = storedValueDecoder(model, id, target) as (stored: StoredValue) => unknown;
          for (const [kind, read] of [
            ["numeric", { kind: "integer", value: "3" }],
            ["text", { kind: "text", value: "3" }],
            ["text", { kind: "text", value: "Vocal " }],
          ] as const) {
            const unit = new FakeTransport().script("getName", { kind: "success", value: read, evidence: { state: "read" } });
            unit.timers = false;
            const reading = await readSetting(new OperationContext(unit, model), ...([id, target] as unknown as ReadArgs));
            expect(decode({ kind, value: read.value }), `${label} ${kind} ${read.value}`).toEqual(reading.value);
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it("decode an FX-return parameter's stored value as its read does, a REV-X time by the Room Size held", { timeout: 30_000 }, async () => {
    const rule = FX_RETURN_RULES["bus.fx.parameter"];
    let compared = 0;
    let byRoom = 0;
    for (const [bus, at] of Object.entries(rule.buses)) {
      if (at === undefined) continue;
      for (const [effect, effectRule] of Object.entries(rule.effects)) {
        const selector = effectRule?.selector[bus];
        if (effectRule === undefined || selector === undefined) continue;
        for (const [parameter, field] of Object.entries(effectRule.parameters)) {
          if (field === undefined) continue;
          const target = { bus, effect, parameter };
          const context = field.value.kind === "context-stops" ? field.value.contextSlot : undefined;
          const room = Object.entries(effectRule.parameters).find(([, each]) => each?.slot === context)?.[0];
          for (const roomRaw of context === undefined ? [undefined] : ["0", "1", "2"]) {
            const values = { [`${at.selector}:0`]: selector, ...(context === undefined ? {} : { [`${at.array}:${context}`]: roomRaw as string }) };
            // The Room Size as a read of it gives, in the form a write takes.
            const roomValue = room === undefined ? undefined : await readValue(new Unit(values), "URX44", "bus.fx.parameter", { bus, effect, parameter: room });
            const held = (id: string, of: object) => (id === "bus.fx.parameter" && JSON.stringify(of) === JSON.stringify({ bus, effect, parameter: room }) ? (typeof roomValue === "number" ? { decimal: `${roomValue}` } : roomValue) : undefined);
            const decode = storedValueDecoder("URX44", "bus.fx.parameter", target, held);
            if (room !== undefined && roomValue === undefined) {
              expect(decode, `${bus} ${effect} ${parameter} room ${roomRaw}`).toBeUndefined();
              continue;
            }
            expect(decode, `${bus} ${effect} ${parameter}`).toBeDefined();
            for (const raw of CANDIDATES) {
              const read = await readValue(new Unit({ ...values, [`${at.array}:${field.slot}`]: raw }), "URX44", "bus.fx.parameter", target);
              expect(decode?.({ kind: "numeric", value: raw }), `${bus} ${effect} ${parameter} room ${roomRaw} ${raw}`).toEqual(read);
              expect(decode?.({ kind: "text", value: raw }), `${bus} ${effect} ${parameter} ${raw} as text`).toBeUndefined();
              compared += 1;
              if (room !== undefined) byRoom += 1;
            }
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(500);
    expect(byRoom).toBeGreaterThan(50);
    // Every time that depends on a Room Size has one, a parameter of its effect at its context slot of a value of its own, and its tables.
    for (const [effect, effectRule] of Object.entries(rule.effects)) {
      for (const field of Object.values(effectRule?.parameters ?? {})) {
        if (field?.value.kind !== "context-stops") continue;
        const context = field.value.contextSlot;
        expect(Object.values(effectRule?.parameters ?? {}).find((each) => each?.slot === context)?.value.kind, effect).toMatch(/^(?!context-stops$)/);
        expect(field.value.contexts[effect]?.length, effect).toBeGreaterThan(0);
      }
    }
    // Without the Room Size, a REV-X time has no decoding; a bus without FX returns is refused as its read is.
    expect(storedValueDecoder("URX44", "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" })).toBeUndefined();
    const stereo = { bus: "stereo", effect: "rev-x-hall", parameter: "reverb-time" };
    const check = (settingHandlers["bus.fx.parameter"] as unknown as { check: (model: string, target: unknown) => void }).check;
    expect(refusal(() => check("URX44", stereo))).not.toBeNull();
    expect(refusal(() => storedValueDecoder("URX44", "bus.fx.parameter", stereo))).toBe(refusal(() => check("URX44", stereo)));
  });

  it("decode an Insert-FX parameter's stored value as its read does, at the first holder of each domain", { timeout: 30_000 }, async () => {
    let compared = 0;
    for (const model of MODELS) {
      for (const [id, type, holder] of [
        ["channel.insert-fx.parameter", "channel.insert-fx.type", { channel: MONO_CHANNELS[model][0] as number }],
        ["bus.insert-fx.parameter", "bus.insert-fx.type", { bus: "stereo" }],
      ] as const) {
        const selector = (settingHandlers[type] as unknown as { locate: (model: string, target: unknown) => { at: { paramId: number; y: string } } }).locate(model, holder).at;
        const choices = INSERT_FX_RULES[type].value.choices;
        for (const [effect, effectRule] of Object.entries(INSERT_FX_PARAMETER_RULES[id].effects)) {
          const raw = choices.find((choice) => choice.token === effect)?.raw;
          if (effectRule === undefined || raw === undefined) continue;
          for (const [parameter, field] of Object.entries(effectRule.parameters)) {
            if (field === undefined) continue;
            for (const [band, slot] of "bands" in field ? Object.entries(field.bands) : [[undefined, field.slot] as const]) {
              const target = { ...holder, effect, parameter, ...(band === undefined ? {} : { band }) };
              const label = `${model} ${id} ${JSON.stringify(target)}`;
              const read = (stored: string) =>
                readValue(new Unit({ [`${selector.paramId}:${selector.y}`]: raw, [`${effectRule.engine}:${slot}`]: stored }, (paramId) => ([135, 578, 671].includes(paramId) ? NONE : "0")), model, id, target);
              let decode: ((stored: StoredValue) => unknown) | undefined;
              const refused = refusal(() => (decode = storedValueDecoder(model, id, target)));
              if (refused !== null) {
                expect(refused, label).toBe("unsupported_operation");
                continue;
              }
              for (const stored of CANDIDATES) {
                expect(decode?.({ kind: "numeric", value: stored }), `${label} ${stored}`).toEqual(await read(stored));
                expect(decode?.({ kind: "text", value: stored }), `${label} ${stored} as text`).toBeUndefined();
                compared += 1;
              }
            }
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(500);
  });

  it("have no decoding for a knob assignment, whose read is three strings, and refuse an unknown setting", () => {
    expect(storedValueDecoder("URX44", "knob.assignment", targetsOf(settingDefinitions["knob.assignment"].rule, "URX44")[0])).toBeUndefined();
    expect(refusal(() => storedValueDecoder("URX44", "no.such.setting" as SettingId, {}))).toBe("invalid_input");
  });
});
