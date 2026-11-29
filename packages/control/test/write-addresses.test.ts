// The addresses a write sends to, named without traffic (writeAddressesOf):
// the setting's one address where its handler locates one, an effect
// parameter's engine or FX array slot, a knob assignment's three components;
// the write's own target checks refuse first. The write traces that compare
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
import { operationFailureOf } from "../src/operations/failure.js";
import * as operations from "../src/operations/index.js";
import { settingHandlers, writeAddressesOf } from "../src/operations/registry.js";

const address = (paramId: number, y: number) => ({ paramId, x: "0", y: `${y}` });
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

  it("name a located setting's one address, at every target of every writable setting on every model", () => {
    let checked = 0;
    for (const model of MODELS) {
      for (const [id, definition] of Object.entries(settingDefinitions) as [SettingId, SettingDefinitionBase][]) {
        const locate = (settingHandlers[id] as { locate?: (model: string, target: unknown) => { at: unknown } }).locate;
        if (!definition.writable || locate === undefined) continue;
        for (const target of targetsOf(definition.rule, model)) {
          // A target the model reads but writes nothing to is refused as the write refuses it.
          const located = locate(model, target).at;
          const named = refusal(() => writeAddressesOf(model, id, target));
          if (named === null) {
            expect(writeAddressesOf(model, id, target), `${model} ${id} ${JSON.stringify(target)}`).toEqual([located]);
            checked += 1;
          } else {
            expect(named, `${model} ${id} ${JSON.stringify(target)}`).toBe("unsupported_operation");
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(2000);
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
