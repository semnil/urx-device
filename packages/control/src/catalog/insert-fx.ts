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
import { FX2_FREQUENCY_DECIHZ } from "./fx-return-tables.js";
import { GUITAR_OUTPUT_DECIDB, MBC_ATTACK_MS, MBC_GAIN_DB, MBC_RATIO_TENTHS, MBC_RELEASE_MS } from "./insert-fx-tables.js";
import { PARTNER_FOLLOWS } from "./models.js";
import type {
  BusSettingRule,
  ChannelSettingRule,
  InsertEffectRule,
  InsertParameterRule,
  SelectorLimits,
  SelectorRule,
  StopsRule,
  ValueRule,
  ValueUnit,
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

const grid = (unit: ValueUnit, min: number, max: number, scale: number, step?: number, offset?: number): ValueRule => ({
  kind: "grid",
  unit,
  min,
  max,
  scale,
  ...(step === undefined ? {} : { step }),
  ...(offset === undefined ? {} : { offset }),
});
const SWITCH: ValueRule = { kind: "switch" };
const choice = (...choices: string[]): ValueRule => ({ kind: "choice", choices });
/** A table read only at its own raw values, `first` and up. */
const table = (unit: ValueUnit, stops: readonly number[], scale: number, first: number, sentinel?: StopsRule["sentinel"]): StopsRule => ({
  kind: "stops",
  unit,
  stops,
  scale,
  ordinal: first,
  ...(sentinel === undefined ? {} : { sentinel }),
});
const MINUS_INFINITY = { value: "-inf", raw: "0" } as const;

/** A Guitar knob 0…10: raw 0…100, tenths, no unit. */
const KNOB = grid(null, 0, 10, 10);
/** Cabinet tokens at raw 1…8; raw 0 is no cabinet. */
const SPEAKERS = ["bs-4x12", "ac-2x12", "ac-1x12", "ac-4x10", "bc-2x12", "am-4x12", "yc-4x12", "jc-2x12"];
const SPEAKER: SelectorRule = { kind: "selector", known: SPEAKERS, choices: SPEAKERS.map((token, index) => ({ token, raw: `${index + 1}` })) };

/** The Guitar parameters every variant has (F06-G-A). */
const GUITAR = {
  bass: { slot: 9, value: KNOB },
  middle: { slot: 10, value: KNOB },
  treble: { slot: 11, value: KNOB },
  presence: { slot: 12, value: KNOB },
  // Nominal dB stops for raw 1…127; raw 0 is −∞, written only as "-inf".
  output: { slot: 14, value: table("dB", GUITAR_OUTPUT_DECIDB, 10, 1, MINUS_INFINITY) },
  "speaker-type": { slot: 16, value: SPEAKER },
  "mic-position": { slot: 18, value: choice("center", "edge") },
  gate: { slot: 24, value: SWITCH },
  "gate-level": { slot: 25, value: KNOB },
} as const;

const CLEAN = {
  ...GUITAR,
  volume: { slot: 7, value: KNOB },
  blend: { slot: 6, value: KNOB },
  distortion: { slot: 8, value: KNOB },
  // Speed and Depth act on vibrato (`vib`); each stores its own value in every mode.
  modulation: { slot: 19, value: choice("cho", "off", "vib") },
  "mod-speed": { slot: 20, value: KNOB },
  "mod-depth": { slot: 21, value: KNOB },
} as const;
const CRUNCH = { ...GUITAR, gain: { slot: 7, value: KNOB }, type: { slot: 6, value: choice("normal", "bright") } } as const;
const LEAD = { ...GUITAR, gain: { slot: 7, value: KNOB }, type: { slot: 6, value: choice("high", "low") }, master: { slot: 13, value: KNOB } } as const;
const DRIVE = {
  ...GUITAR,
  gain: { slot: 7, value: KNOB },
  master: { slot: 13, value: KNOB },
  "amp-type": { slot: 6, value: choice("raw-1", "raw-2", "vintage-1", "vintage-2", "modern-1", "modern-2") },
} as const;

/** Pitch classes in index order, for Key values and the absolute note names. */
export const PITCH_CLASSES = frozen(["c", "c-sharp", "d", "d-sharp", "e", "f", "f-sharp", "g", "g-sharp", "a", "a-sharp", "b"] as const);
/** A MIDI note number 0…127, exactly: an identifier, never rounded. */
const MIDI_NOTE: ValueRule = { kind: "numeric-set", unit: "midi-note", values: Array.from({ length: 128 }, (_, note) => note) };

/**
 * The Pitch Fix parameters (F06-T-A). Coarse, Fine and Formant write their
 * slot alone: a write there moves the second slot the unit keeps for each
 * (9, 10, 11), measured on URX22 and URX44V at System 1.5.0.1. MIDI Control
 * is its two bits, each set on its own.
 */
const PITCH = {
  coarse: { slot: 6, value: grid("semitone", -12, 12, 1) },
  fine: { slot: 7, value: grid("cent", -50, 50, 1) },
  formant: { slot: 8, value: grid(null, -62, 62, 1, undefined, 64) },
  correction: { slot: 13, value: SWITCH },
  mix: { slot: 14, value: grid(null, 0, 126, 1) },
  key: { slot: 15, value: choice(...PITCH_CLASSES) },
  scale: { slot: 16, value: choice("custom", "single", "major", "natural-minor", "harmonic-minor", "melodic-minor", "pentatonic", "chromatic") },
  speed: { slot: 18, value: grid(null, 0, 100, 1) },
  tolerance: { slot: 19, value: grid(null, 0, 100, 1) },
  "limit-low": { slot: 20, value: MIDI_NOTE },
  "limit-high": { slot: 21, value: MIDI_NOTE },
  // Absolute pitch classes: note-c is slot 22 whatever the Key.
  ...Object.fromEntries(PITCH_CLASSES.map((pitch, index) => [`note-${pitch}`, { slot: 22 + index, value: SWITCH }])),
  "midi-enable": { slot: 34, value: SWITCH },
  "midi-realtime": { slot: 35, value: SWITCH },
} as const;

/** A band parameter's slot per band (F06-M-A): low, mid, high. */
const bands = (low: number) => ({ low, mid: low + 5, high: low + 10 });

/** The Multi-band compressor parameters (F06-M-A): five per band, six global. */
const MULTI_BAND = {
  attack: { bands: bands(8), value: table("ms", MBC_ATTACK_MS, 1, 0) },
  // raw = dB + 127.
  threshold: { bands: bands(9), value: grid("dB", -54, -6, 1, undefined, 127) },
  ratio: { bands: bands(10), value: table("ratio", MBC_RATIO_TENTHS, 10, 0) },
  gain: { bands: bands(11), value: table("dB", MBC_GAIN_DB, 1, 1, MINUS_INFINITY) },
  // On bypasses the band's compressor; it neither mutes the band nor bypasses the insert.
  bypass: { bands: bands(12), value: SWITCH },
  // The R40 grades, each crossover in its own raw window: 21.2 Hz…4 kHz at raw 6…97, 42.5 Hz…8 kHz at raw 18…109.
  "xover-low-mid": { slot: 23, value: table("Hz", FX2_FREQUENCY_DECIHZ.slice(0, 92), 10, 6) },
  "xover-mid-high": { slot: 24, value: table("Hz", FX2_FREQUENCY_DECIHZ.slice(12, 104), 10, 18) },
  release: { slot: 25, value: table("ms", MBC_RELEASE_MS, 1, 0) },
  // raw = dB + 64.
  "out-gain": { slot: 26, value: grid("dB", -12, 12, 1, undefined, 64) },
  "one-knob-on": { slot: 6, value: SWITCH },
  "one-knob-level": { slot: 7, value: grid(null, 0, 48, 1) },
} as const;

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
  clean: effect(697, "clean", CLEAN),
  crunch: effect(697, "crunch", CRUNCH),
  lead: effect(697, "lead", LEAD),
  drive: effect(697, "drive", DRIVE),
  "pitch-fix": effect(701, "pitch-fix", PITCH),
  "compander-h": effect(689, "compander", COMPANDER),
  "compander-s": effect(689, "compander", COMPANDER),
} as const;

/** The output effects, all on 693: the Companders share a layout, the Multi-band compressor has its own. */
const OUTPUT_EFFECTS = {
  "compander-h": effect(693, "compander", COMPANDER),
  "compander-s": effect(693, "compander", COMPANDER),
  "multi-band-comp": effect(693, "multi-band-comp", MULTI_BAND),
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
