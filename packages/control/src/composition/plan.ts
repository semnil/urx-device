// The CURRENT application plan (K36, F18): from one parsed file and the
// connected model, the ordered write steps and the omission records, built
// before any setting write. Values are decoded strictly from the CURRENT chunk
// and planned with each setting's own validation and rounding (F18-V); a
// missing or invalid included value refuses the whole plan.

import { settingDefinitions, type SettingDefinitionBase, type SettingId } from "../catalog/settings.js";
import type { Model } from "../catalog/models.js";
import { urxfValue, type UrxfChunk, type UrxfFile } from "../catalog/urxf.js";
import { MONO_CHANNELS } from "../catalog/channels.js";
import { FX_RETURN_RULES } from "../catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES } from "../catalog/insert-fx.js";
import { OUTPUT_EQ_RULES } from "../catalog/output-eq.js";
import type { FxParameterRule, InsertEffectRule } from "../catalog/rules.js";
import { OperationFailureError, operationFailureOf } from "../operations/failure.js";
import { decodeFileSetting, previewSetting, validateSetting, writeComponentsOf, type ReadArgs, type WriteArgs } from "../operations/registry.js";
import { codecOf } from "../operations/rules.js";
import { EXCLUDED, PHASES, type OmissionReason } from "./coverage.js";
import { deviceDriven, fxParameterOrder, insertParameterOrder, k36Order } from "./order.js";
import { targetsOf } from "./targets.js";

/** The combined bound on steps and omissions of one apply (F18-Q). */
export const PLAN_ITEM_LIMIT = 16_384;

export interface PlannedStep {
  readonly phase: number;
  readonly setting: SettingId;
  readonly target: object;
  readonly component: string | null;
  readonly requested: unknown;
  /** The planned value, or null when it depends on a live prerequisite read (O13). */
  readonly planned: unknown;
}

export interface Omission {
  readonly setting: SettingId;
  readonly target: object;
  readonly component: string | null;
  readonly reason: OmissionReason;
}

export interface CurrentPlan {
  /** The model the plan was built for; applying it to another is refused before any request. */
  readonly model: Model;
  /** The file's sample rate, checked when the plan was built (L3); the device must report it before any write. */
  readonly fileRate: number;
  readonly steps: readonly PlannedStep[];
  readonly omissions: readonly Omission[];
}

/**
 * The write value a decoded file value stands for: a name's text; a numeric
 * preset name is not converted into a label (K36) and refuses the file.
 */
function writeValueOf(decoded: unknown): unknown {
  if (typeof decoded === "object" && decoded !== null && "kind" in decoded) {
    const name = decoded as { kind: string; text?: string };
    return name.kind === "text" ? name.text : invalid();
  }
  return decoded;
}

/** The Flex12GEQ bank settings, applied only where the file's EQ Type is Flex12GEQ (F18-G-A). */
const GEQ_BANK: ReadonlySet<SettingId> = new Set<SettingId>(["bus.geq.on", "bus.geq.link", "bus.geq.limit", "bus.geq.gain"]);

/** The Insert-FX On switches, sent only for a holder whose file selector selects an effect (F18-X-A). */
const INSERT_ON: ReadonlySet<SettingId> = new Set<SettingId>(["channel.insert-fx.on", "bus.insert-fx.on"]);

/** Settings whose plan needs a live prerequisite read (F07-G, F06-F): planned at execution, checked statically here. */
const LIVE: ReadonlySet<SettingId> = new Set<SettingId>(["bus.geq.on", "bus.geq.link", "bus.geq.limit", "bus.geq.gain", "bus.fx.parameter"]);

function invalid(): never {
  throw new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null });
}

/** Builds the plan, refusing the whole file before any write on a missing or invalid value or an over-limit plan. */
export function planCurrent(file: UrxfFile, model: Model, limit: number = PLAN_ITEM_LIMIT): CurrentPlan {
  const chunk = file.current;
  const steps: PlannedStep[] = [];
  const omissions: Omission[] = [];
  const room = () => {
    if (steps.length + omissions.length >= limit) {
      invalid();
    }
  };
  const omit = (setting: SettingId, target: object, reason: OmissionReason, component: string | null = null) => {
    room();
    omissions.push({ setting, target, component, reason });
  };
  const value = (setting: SettingId, target: object) => writeValueOf(decodeFileSetting(chunk, model, ...([setting, target] as unknown as ReadArgs)));
  // F18-O: decided from the strictly decoded file values only.
  const driven = deviceDriven((setting, target) => decodeFileSetting(chunk, model, ...([setting, target] as unknown as ReadArgs)));
  // The file's rate is part of the plan: a missing or invalid one refuses the file here (L3).
  const fileRate = value("device.sample-rate", {}) as number;

  // F18-G-A: each STEREO/MIX bus's file EQ Type selects its GEQ bank; a selected bank above its rate limit refuses the file.
  const eqType = OUTPUT_EQ_RULES["bus.eq.type"];
  const geqSelected = new Set<string>();
  for (const target of targetsOf(eqType, model) as { bus: string }[]) {
    const type = value("bus.eq.type", target) as string;
    const maxRateHz = eqType.value.limits?.[type]?.maxRateHz ?? null;
    if (maxRateHz !== null && fileRate > maxRateHz) {
      invalid();
    }
    if (type === "flex12-geq") {
      geqSelected.add(target.bus);
    }
  }

  for (const { phase, settings } of PHASES) {
    for (const setting of settings) {
      if (setting === "bus.fx.parameter") {
        planFxParameters(chunk, model, phase, steps, omit, room);
        continue;
      }
      if (setting === "channel.insert-fx.parameter" || setting === "bus.insert-fx.parameter") {
        planInsertParameters(chunk, model, setting, phase, steps, omit, room);
        continue;
      }
      const rule = (settingDefinitions as Record<string, SettingDefinitionBase>)[setting]?.rule;
      if (rule === undefined) {
        continue;
      }
      for (const target of targetsOf(rule, model)) {
        // An unselected GEQ bank is not part of the required file values (F18-G-A): one reason, not writable first.
        if (GEQ_BANK.has(setting) && !geqSelected.has((target as { bus: string }).bus)) {
          omit(setting, target, geqWritable(setting, target) ? "inactive_bank" : "not_writable");
          continue;
        }
        // A holder whose file selector is none takes no On/Off: its stored switch is neither required nor sent (F18-X-A).
        if (INSERT_ON.has(setting) && value(setting === "channel.insert-fx.on" ? "channel.insert-fx.type" : "bus.insert-fx.type", target) === "none") {
          continue;
        }
        const requested = value(setting, target);
        const args = [setting, target, requested] as unknown as WriteArgs;
        let planned: unknown = null;
        try {
          if (LIVE.has(setting)) {
            // The static checks now; the plan itself needs the live prerequisite reads at execution.
            validateSetting(model, ...args);
          } else {
            planned = previewSetting(model, ...args).planned;
          }
        } catch (error) {
          // A known write this target lacks (an unbound or read-only one) is an omission; a refused value refuses the file.
          if (operationFailureOf(error)?.code === "unsupported_operation") {
            omit(setting, target, "not_writable");
            continue;
          }
          throw error;
        }
        // A write of more than one required instance is one step per instance, in order, and an omission of it one
        // record per instance, with the same components (O11, F03-G).
        const components = writeComponentsOf(model, setting, target);
        const each = components.length === 0 ? [null] : components;
        // One reason per omission, in F18-R-A's precedence: not writable, then the bank rule (above), then device control.
        if (driven(setting, target)) {
          for (const component of each) {
            omit(setting, target, "device_controlled", component);
          }
          continue;
        }
        for (const component of each) {
          room();
          steps.push({ phase, setting, target, component, requested, planned });
        }
      }
    }
  }
  steps.splice(0, steps.length, ...k36Order(steps, (step) => step.requested));
  // Scope exclusions present in the catalog for this model, in catalog order.
  for (const [setting, reason] of Object.entries(EXCLUDED) as [SettingId, OmissionReason][]) {
    const rule = (settingDefinitions as Record<string, SettingDefinitionBase>)[setting]?.rule;
    for (const target of rule === undefined ? [] : targetsOf(rule, model)) {
      omit(setting, target, reason);
    }
  }
  return { model, fileRate, steps, omissions };
}

/** Whether a GEQ bank write is bound for `target`: STEREO keeps its gains' software-write exclusion (L2). */
function geqWritable(setting: SettingId, target: object): boolean {
  if (setting !== "bus.geq.gain") {
    return true;
  }
  const { bus, band } = target as { bus: "stereo" | "mix-1" | "mix-2"; band: string };
  return (OUTPUT_EQ_RULES["bus.geq.gain"].address[bus].writableBands as readonly string[]).includes(band);
}

/**
 * FX-return parameters (K36 phase 7, F18-R): each FX bus's parameters of its
 * file-selected type, REV-X Room Size before Reverb Time, the time decoded
 * with the file's type and Room Size. No rows for the types not selected.
 */
function planFxParameters(
  chunk: UrxfChunk,
  model: Model,
  phase: number,
  steps: PlannedStep[],
  omit: (setting: SettingId, target: object, reason: OmissionReason) => void,
  room: () => void,
): void {
  const rule: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
  for (const bus of ["fx-1", "fx-2"] as const) {
    const effect = decodeFileSetting(chunk, model, ...(["bus.fx.type", { bus }] as unknown as ReadArgs)) as string;
    const at = rule.buses[bus];
    const effectRule = rule.effects[effect];
    if (at === undefined || effectRule === undefined) {
      return invalid();
    }
    const raw = (slot: number) => {
      const stored = urxfValue(chunk, at.array, 0, slot);
      return typeof stored === "number" ? `${stored}` : invalid();
    };
    // The file's own values of the effect's parameters, which drive a Delay Time (F18-D-A).
    const decoded = (parameter: string) => {
      const field = effectRule.parameters[parameter];
      return field === undefined || field.value.kind === "context-stops" ? undefined : codecOf(field.value).decode(raw(field.slot));
    };
    // deviceDriven asks only for the Delay Time's own effect's Sync.
    const driven = deviceDriven((_setting, target) => decoded((target as { parameter: string }).parameter));
    for (const parameter of fxParameterOrder(effect)) {
      const field = effectRule.parameters[parameter];
      if (field === undefined) {
        continue;
      }
      let requested: unknown;
      if (field.value.kind === "context-stops") {
        const roomSize = Number(raw(12));
        const table = field.value.contexts[effect]?.[roomSize];
        requested = table === undefined ? invalid() : codecOf({ kind: "stops", unit: field.value.unit, stops: table, scale: field.value.scale, ordinal: 0 }).decode(raw(field.slot));
      } else {
        requested = codecOf(field.value).decode(raw(field.slot));
      }
      if (requested === undefined) {
        invalid();
      }
      const target = { bus, effect, parameter };
      // Every stored value is checked before any write, an omitted Delay Time included (F18-D-A, F18-V).
      validateSetting(model, ...(["bus.fx.parameter", target, requested] as unknown as WriteArgs));
      if (driven("bus.fx.parameter", target)) {
        omit("bus.fx.parameter", target, "device_controlled");
        continue;
      }
      room();
      steps.push({ phase, setting: "bus.fx.parameter", target, component: null, requested, planned: null });
    }
  }
}

/**
 * Insert-FX parameters (K36 phase 6, F18-X-A, F18-N-A): each engine a file
 * selector of the domain includes, once, at the first holder that selects it
 * in canonical order with that holder's exact type, every catalog value of
 * the layout decoded and checked even where omitted. Holders of one engine
 * with different layouts refuse the file. Catalog slot order, except: the
 * Multi-band compressor sends 1-knob On, then Level, then its manual
 * parameters, which 1-knob On omits; Pitch Fix sends MIDI Enable, MIDI
 * Realtime, Key and Scale first, then the twelve notes only with MIDI Enable
 * Off and Scale Custom (the unit drives them otherwise), then the rest.
 */
function planInsertParameters(
  chunk: UrxfChunk,
  model: Model,
  setting: "channel.insert-fx.parameter" | "bus.insert-fx.parameter",
  phase: number,
  steps: PlannedStep[],
  omit: (setting: SettingId, target: object, reason: OmissionReason) => void,
  room: () => void,
): void {
  const rule = INSERT_FX_PARAMETER_RULES[setting];
  const effects: { readonly [effect: string]: InsertEffectRule | undefined } = rule.effects;
  const channels = setting === "channel.insert-fx.parameter";
  const holders: object[] = channels ? MONO_CHANNELS[model].map((channel) => ({ channel })) : ["stereo", "mix-1", "mix-2"].map((bus) => ({ bus }));
  const type = channels ? "channel.insert-fx.type" : "bus.insert-fx.type";
  // Each engine the file's selectors include, at its first holder, in canonical holder order.
  const engines = new Map<number, { holder: object; effect: string; rule: InsertEffectRule }>();
  for (const holder of holders) {
    const effect = decodeFileSetting(chunk, model, ...([type, holder] as unknown as ReadArgs)) as string;
    if (effect === "none") {
      continue;
    }
    const effectRule = (Object.hasOwn(effects, effect) ? effects[effect] : undefined) ?? invalid();
    const first = engines.get(effectRule.engine);
    if (first === undefined) {
      engines.set(effectRule.engine, { holder, effect, rule: effectRule });
    } else if (first.rule.layout !== effectRule.layout) {
      // An incompatible layout on one engine is not resolved by any selection (F18-X-A).
      invalid();
    }
  }
  for (const { holder, effect, rule: effectRule } of engines.values()) {
    const raw = (slot: number) => {
      const stored = urxfValue(chunk, effectRule.engine, 0, slot);
      return typeof stored === "number" ? `${stored}` : invalid();
    };
    // Every field, a band parameter once per band, in K36 order, each decoded strictly and checked.
    const fields = insertParameterOrder(setting, effect).map((field) => {
      const requested = codecOf(field.value).decode(raw(field.slot)) ?? invalid();
      const target = { ...holder, effect, parameter: field.parameter, ...(field.band === undefined ? {} : { band: field.band }) };
      validateSetting(model, ...([setting, target, requested] as unknown as WriteArgs));
      return { ...field, requested, target };
    });
    // The file's own values of the layout, which drive the 1-knob's manual parameters and Pitch Fix's notes (F18-X-A, F18-N-A).
    const named = (parameter: string) => fields.find((field) => field.parameter === parameter && field.band === undefined)?.requested;
    // deviceDriven asks only for parameters of the same effect at the same holder.
    const driven = deviceDriven((_setting, target) => named((target as { parameter: string }).parameter));
    for (const field of fields) {
      if (driven(setting, field.target)) {
        omit(setting, field.target, "device_controlled");
        continue;
      }
      room();
      steps.push({ phase, setting, target: field.target, component: null, requested: field.requested, planned: null });
    }
  }
}
