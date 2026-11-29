// Insert-FX selector and on rules (F06-I): mono input channels (135 / 134,
// y N − 1), STEREO (578 / 577, y 0) and MIX 1/2 (671 / 670, y 0 or 2). The
// MIX selector and on have a partner instance: each writes the representative
// once on the models in PARTNER_FOLLOWS (F03-G). Each selector carries F06-I's
// definition limits (rate ceiling, mono only, shared slot) for help; no
// operation reads the state they depend on.
//
// Effect parameters (F06-P): each effect family's engine array (Guitar 697,
// Pitch Fix 701, input Compander 689, the output dynamics 693), x 0 and y the
// parameter's slot, with no channel axis. Every holder of an engine shares
// its values: on URX22 and URX44V at System 1.5.0.1, with two holders of one
// engine selected, the engine processed one of them and fed its result to
// both. Holders of one engine are compatible when their layouts are equal:
// the four Guitar variants each have their own, the H and S Companders
// share one, and an output Compander and the Multi-band compressor conflict.
// A Compander-H and a Compander-S on the input engine together shared it on
// URX44V, and left both channels silent after the insert on URX22.

import { byToken, frozen } from "./frozen.js";
import { BUS_TOKENS } from "./buses.js";
import { PARTNER_FOLLOWS } from "./models.js";
import type {
  BusSettingRule,
  ChannelSettingRule,
  InsertEffectRule,
  InsertParameterRule,
  SelectorLimits,
  SelectorRule,
  ValueRule,
  WriteGate,
} from "./rules.js";

const NONE = { value: "none", raw: "4294967295" } as const;

export const INSERT_FX_EFFECTS = frozen([
  "clean",
  "crunch",
  "lead",
  "drive",
  "pitch-fix",
  "compander-h",
  "compander-s",
  "multi-band-comp",
] as const);

/** F06-I's definition limits: the user guide's effect list, not a measurement. */
const limit = (maxRateHz: number | null, slot: string | null, monoOnly = false): SelectorLimits => ({ maxRateHz, monoOnly, slot });
const NO_LIMIT = limit(null, null);
const AMP = limit(96000, "input-amp", true);

const INPUT: SelectorRule = {
  kind: "selector",
  none: NONE,
  known: INSERT_FX_EFFECTS,
  choices: [
    { token: "clean", raw: "256" },
    { token: "crunch", raw: "257" },
    { token: "lead", raw: "258" },
    { token: "drive", raw: "259" },
    { token: "pitch-fix", raw: "512" },
    { token: "compander-h", raw: "1793" },
    { token: "compander-s", raw: "1794" },
  ],
  limits: byToken({
    none: NO_LIMIT,
    clean: AMP,
    crunch: AMP,
    lead: AMP,
    drive: AMP,
    "pitch-fix": limit(48000, "input-pitch", true),
    "compander-h": limit(96000, "input-compander"),
    "compander-s": limit(96000, "input-compander"),
  }),
};

const OUTPUT_DYNAMICS = limit(96000, "output-dynamics");

const OUTPUT: SelectorRule = {
  kind: "selector",
  none: NONE,
  known: INSERT_FX_EFFECTS,
  choices: [
    { token: "compander-h", raw: "1793" },
    { token: "compander-s", raw: "1794" },
    { token: "multi-band-comp", raw: "1792" },
  ],
  limits: byToken({
    none: NO_LIMIT,
    "compander-h": OUTPUT_DYNAMICS,
    "compander-s": OUTPUT_DYNAMICS,
    "multi-band-comp": OUTPUT_DYNAMICS,
  }),
};

const outputs = (stereo: number, mix: number, mixWrite: WriteGate): BusSettingRule["address"] => ({
  stereo: { paramId: stereo, y: 0, write: true },
  "mix-1": { paramId: mix, y: 0, write: mixWrite },
  "mix-2": { paramId: mix, y: 2, write: mixWrite },
});

export const INSERT_FX_RULES = frozen({
  "channel.insert-fx.type": { target: "channel", address: { mono: 135 }, value: INPUT },
  "channel.insert-fx.on": { target: "channel", address: { mono: 134 }, value: { kind: "switch" } },
  "bus.insert-fx.type": { target: "bus", known: BUS_TOKENS, address: outputs(578, 671, PARTNER_FOLLOWS), value: OUTPUT },
  "bus.insert-fx.on": { target: "bus", known: BUS_TOKENS, address: outputs(577, 670, PARTNER_FOLLOWS), value: { kind: "switch" } },
} as const satisfies Record<string, ChannelSettingRule | BusSettingRule>);

const grid = (unit: "dB" | "ms" | "ratio", min: number, max: number, scale: number, step: number): ValueRule => ({ kind: "grid", unit, min, max, scale, step });

/**
 * The Compander parameters (F06-G-A), the same for H and S: linear integers,
 * each read exactly within its bounds and written on its own step.
 */
const COMPANDER = {
  threshold: { slot: 6, value: grid("dB", -54, 0, 100, 0.1) },
  ratio: { slot: 7, value: grid("ratio", 1, 20, 100, 0.1) },
  attack: { slot: 8, value: grid("ms", 0, 120, 1000, 1) },
  release: { slot: 9, value: grid("ms", 5, 42300, 10, 1) },
  gain: { slot: 10, value: grid("dB", -18, 0, 100, 0.1) },
  width: { slot: 11, value: grid("dB", 1, 90, 100, 1) },
} as const;

const effect = (engine: number, layout: string, parameters: InsertEffectRule["parameters"] = {}): InsertEffectRule => ({ engine, layout, parameters });

/** The input effects: each Guitar variant its own layout on 697, Pitch Fix on 701, the Companders on 689. */
const INPUT_EFFECTS = {
  clean: effect(697, "clean"),
  crunch: effect(697, "crunch"),
  lead: effect(697, "lead"),
  drive: effect(697, "drive"),
  "pitch-fix": effect(701, "pitch-fix"),
  "compander-h": effect(689, "compander", COMPANDER),
  "compander-s": effect(689, "compander", COMPANDER),
} as const;

/** The output effects, all on 693: the Companders share a layout, the Multi-band compressor has its own. */
const OUTPUT_EFFECTS = {
  "compander-h": effect(693, "compander", COMPANDER),
  "compander-s": effect(693, "compander", COMPANDER),
  "multi-band-comp": effect(693, "multi-band-comp"),
} as const;

const names = (...groups: readonly { readonly [effect: string]: InsertEffectRule }[]) => [
  ...new Set(groups.flatMap((group) => Object.values(group).flatMap((each) => Object.keys(each.parameters)))),
];

/** Each output's selector at its representative instance, as the type setting reads it. */
const OUTPUT_SELECTORS = Object.fromEntries(
  (["stereo", "mix-1", "mix-2"] as const).map((bus) => {
    // The type rule addresses every one of these buses.
    const { paramId, y } = INSERT_FX_RULES["bus.insert-fx.type"].address[bus] as { paramId: number; y: number };
    return [bus, { paramId, y }];
  }),
);

/** Band tokens of a band parameter (F06-M-A). */
export const INSERT_FX_BANDS = frozen(["low", "mid", "high"] as const);

export const INSERT_FX_PARAMETER_RULES = frozen({
  "channel.insert-fx.parameter": {
    target: "insert-parameter",
    holders: { kind: "channel", selector: INSERT_FX_RULES["channel.insert-fx.type"].address.mono },
    selector: INPUT,
    effects: INPUT_EFFECTS,
    knownEffects: INSERT_FX_EFFECTS,
    knownParameters: names(INPUT_EFFECTS, OUTPUT_EFFECTS),
    bands: INSERT_FX_BANDS,
  },
  "bus.insert-fx.parameter": {
    target: "insert-parameter",
    holders: { kind: "bus", known: BUS_TOKENS, selectors: OUTPUT_SELECTORS },
    selector: OUTPUT,
    effects: OUTPUT_EFFECTS,
    knownEffects: INSERT_FX_EFFECTS,
    knownParameters: names(INPUT_EFFECTS, OUTPUT_EFFECTS),
    bands: INSERT_FX_BANDS,
  },
} as const satisfies Record<string, InsertParameterRule>);
