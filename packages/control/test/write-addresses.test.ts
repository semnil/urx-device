// The addresses a write sends to, named without traffic (writeAddressesOf):
// the setting's one address, an effect parameter's engine or FX array slot, a
// knob assignment's three components; a target the write refuses is refused
// alike. The write traces that compare
// these with the requests a write sends are in integration-panel.test.ts,
// fx-return.test.ts and insert-fx-parameters.test.ts.

import { describe, expect, it } from "vitest";
import { FX_RETURN_RULES } from "../src/catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES } from "../src/catalog/insert-fx.js";
import { KNOB_RULES } from "../src/catalog/integration-panel.js";
import { MODELS, type Model } from "../src/catalog/models.js";
import type { FxParameterRule, InsertParameterRule } from "../src/catalog/rules.js";
import { settingDefinitions, type SettingDefinitionBase, type SettingId } from "../src/catalog/settings.js";
import { insertParameterOrder } from "../src/composition/order.js";
import { targetsOf } from "../src/composition/targets.js";
import { OperationContext } from "../src/operations/context.js";
import { operationFailureOf } from "../src/operations/failure.js";
import * as operations from "../src/operations/index.js";
import { previewSetting, settingHandlers, validateSetting, writeAddressesOf, writeComponentsOf, writeSetting, type WriteArgs } from "../src/operations/registry.js";
import { FakeTransport } from "./fake-transport.js";

const address = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
const CANDIDATES = [0, 1, 2, 3, 4, 6, 24, 50, 57, 60, 92, 93, 100, 200, 256, 288, 512, 768, 1024, 1792, 32768, 4294967295, -600, -1000, -5400, 48000];
const refusal = (run: () => unknown) => {
  try {
    run();
    return null;
  } catch (error) {
    return operationFailureOf(error)?.code ?? "thrown";
  }
};

describe("the addresses a write sends to (writeAddressesOf)", () => {
  it("is public from ./operations", () => {
    expect(operations.writeAddressesOf).toBe(writeAddressesOf);
  });

  // Every target of every setting on every model, each written through the fake transport: about 3 seconds here, more on a loaded machine.
  it("refuse every target its write refuses, and name the address every other write sends to, at every target of every writable setting on every model", { timeout: 30_000 }, async () => {
    // A value no codec takes: a write refuses it as invalid_input, after refusing a target its write does not bind as unsupported.
    const probe = Symbol("probe");
    let refused = 0;
    let traced = 0;
    for (const model of MODELS) {
      for (const [id, definition] of Object.entries(settingDefinitions) as [SettingId, SettingDefinitionBase][]) {
        const locate = (settingHandlers[id] as { locate?: (model: string, target: unknown) => { decode: (raw: string) => unknown } }).locate;
        if (!definition.writable || locate === undefined) continue;
        for (const target of targetsOf(definition.rule, model)) {
          const label = `${model} ${id} ${JSON.stringify(target)}`;
          if (refusal(() => validateSetting(model, ...([id, target, probe] as unknown as WriteArgs))) === "unsupported_operation") {
            expect(refusal(() => writeAddressesOf(model, id, target)), label).toBe("unsupported_operation");
            expect(refusal(() => writeComponentsOf(model, id, target)), label).toBe("unsupported_operation");
            refused += 1;
            continue;
          }
          const addresses = writeAddressesOf(model, id, target);
          // Instance components only where a write sends more than one required instance (F03-G, O11).
          const instances = (id === "bus.name" || id === "bus.color") && (target as { bus: string }).bus.startsWith("mix-");
          expect(writeComponentsOf(model, id, target), label).toEqual(instances ? ["instance-1", "instance-2"] : []);
          // A value the write plans without device state, from a stored value its read decodes; a write that needs state is traced elsewhere.
          const value = CANDIDATES.map((raw) => locate(model, target).decode(`${raw}`))
            .map((decoded) => (typeof decoded === "object" && decoded !== null && (decoded as { kind?: string }).kind === "text" ? (decoded as { text: string }).text : decoded))
            .find((decoded) => decoded !== undefined && refusal(() => previewSetting(model, ...([id, target, decoded] as unknown as WriteArgs))) === null);
          if (value === undefined) continue;
          // Two accepted records each: a write of two required instances sends both (F03-G).
          const transport = new FakeTransport().script("setNumeric", accepted, accepted).script("setText", accepted, accepted);
          await writeSetting(new OperationContext(transport, model), ...([id, target, value] as unknown as WriteArgs));
          expect(transport.calls.map(({ address }) => address), label).toEqual(addresses);
          traced += 1;
        }
      }
    }
    expect(refused).toBeGreaterThan(200);
    expect(traced).toBeGreaterThan(1500);
  });

  it("refuse the components of a write as its addresses refuse, for a setting written by its own operation too", () => {
    for (const id of ["channel.insert-fx.parameter", "bus.insert-fx.parameter", "bus.fx.parameter", "bus.geq.gain", "knob.assignment"] as const) {
      expect(refusal(() => writeComponentsOf("URX22", id, {})), id).toBe(refusal(() => writeAddressesOf("URX22", id, {})));
      expect(refusal(() => writeComponentsOf("URX22", id, {})), id).toBe("invalid_input");
    }
    expect(refusal(() => writeComponentsOf("URX22", "bus.geq.gain", { bus: "stereo", side: "left", band: "25" }))).toBe("unsupported_operation");
    expect(refusal(() => writeComponentsOf("UNKNOWN", "knob.assignment", { bank: 1, knob: "a" }))).toBe("unsupported_operation");
    // A knob assignment's three components are its own (O11), not instances.
    expect(writeComponentsOf("URX22", "knob.assignment", { bank: 1, knob: "a" })).toEqual([]);
  });

  it("name an effect parameter's engine or FX array slot, and a knob assignment's three components", () => {
    const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
    for (const [bus, at] of Object.entries(fx.buses)) {
      for (const [effect, rule] of Object.entries(fx.effects)) {
        if (at === undefined || rule?.selector[bus] === undefined) continue;
        for (const [parameter, field] of Object.entries(rule.parameters)) {
          if (field === undefined) continue;
          expect(writeAddressesOf("URX44", "bus.fx.parameter", { bus, effect, parameter }), `${bus} ${effect} ${parameter}`).toEqual([address(at.array, field.slot)]);
        }
      }
    }
    const model: Model = "URX44";
    for (const [setting, holder] of [
      ["channel.insert-fx.parameter", { channel: 1 }],
      ["bus.insert-fx.parameter", { bus: "stereo" }],
    ] as const) {
      const rule: InsertParameterRule = INSERT_FX_PARAMETER_RULES[setting];
      for (const [effect, engine] of Object.entries(rule.effects)) {
        if (engine === undefined) continue;
        for (const { parameter, band, slot } of insertParameterOrder(setting, effect)) {
          const target = { ...holder, effect, parameter, ...(band === undefined ? {} : { band }) };
          expect(writeAddressesOf(model, setting, target), JSON.stringify(target)).toEqual([address(engine.engine, slot)]);
        }
      }
    }
    const knob = KNOB_RULES["knob.assignment"];
    expect(writeAddressesOf(model, "knob.assignment", { bank: 4, knob: "d" })).toEqual(knob.components.map((component) => address(component.paramId, 15)));
  });

  it("refuse as the write's own checks do: a setting without a write, an invalid or unsupported target", () => {
    expect(refusal(() => writeAddressesOf("URX44", "recorder.state", {}))).toBe("unsupported_operation");
    expect(refusal(() => writeAddressesOf("URX44", "knob.assignment", { bank: 0, knob: "a" }))).toBe("invalid_input");
    expect(refusal(() => writeAddressesOf("URX44", "bus.fx.parameter", { bus: "fx-1", effect: "no-such-effect", parameter: "hpf" }))).toBe("invalid_input");
    expect(refusal(() => writeAddressesOf("URX44", "channel.fader", { channel: 99 }))).toBe("invalid_input");
    expect(refusal(() => writeAddressesOf("URX22", "channel.insert-fx.parameter", { channel: 3, effect: "clean", parameter: "gain" }))).toBe("unsupported_operation");
  });
});
