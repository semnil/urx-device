// The K36 order of setting writes, the K36 order of an effect's parameters,
// and the settings the unit drives by another setting's value (F18-O,
// F18-D-A, F18-X-A, F18-N-A). The CURRENT plan is built with these; an
// application that writes the same settings in the same order, or leaves the
// same ones unwritten, takes them from here.

import { BUS_TOKENS } from "../catalog/buses.js";
import { FX_RETURN_RULES } from "../catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES, PITCH_CLASSES } from "../catalog/insert-fx.js";
import { SOURCE_TOKENS } from "../catalog/inputs.js";
import { OUTPUT_TOKENS } from "../catalog/output-routing.js";
import type { FxParameterRule, InsertEffectRule, ValueRule } from "../catalog/rules.js";
import { settingDefinitions, type SettingId } from "../catalog/settings.js";
import { PHASES } from "./coverage.js";

/** A setting's K36 phase number and its place in the phase; a setting no phase lists comes after every phase. */
function phaseOf(setting: string): { phase: number; place: number } {
  for (const { phase, settings } of PHASES) {
    const place = (settings as readonly string[]).indexOf(setting);
    if (place >= 0) {
      return { phase, place };
    }
  }
  return { phase: Number.POSITIVE_INFINITY, place: 0 };
}

/**
 * A target's kind and its position in the kind's canonical order (K36): a
 * jack, a channel, a send route, a source, a bus, an output, a track, or a
 * track pair at its first track.
 */
function entityOf(target: object): { kind: string; position: number } {
  const own = target as { input?: number; channel?: number; source?: string; destination?: string; bus?: string; output?: string; track?: number; pair?: number };
  if (own.destination !== undefined) {
    // Sources by C12 number, then FX 1/2; destinations MIX 1/2, FX 1/2 within each (targetsOf).
    const source = own.source?.startsWith("channel-") === true ? Number(own.source.slice(8)) : 1000 + ["fx-1", "fx-2"].indexOf(own.source ?? "");
    return { kind: "send", position: source * 10 + ["mix-1", "mix-2", "fx-1", "fx-2"].indexOf(own.destination) };
  }
  if (own.input !== undefined) return { kind: "input", position: own.input };
  if (own.channel !== undefined) return { kind: "channel", position: own.channel };
  if (own.source !== undefined) return { kind: "source", position: (SOURCE_TOKENS as readonly string[]).indexOf(own.source) };
  if (own.bus !== undefined) return { kind: "bus", position: (BUS_TOKENS as readonly string[]).indexOf(own.bus) };
  if (own.output !== undefined) return { kind: "output", position: (OUTPUT_TOKENS as readonly string[]).indexOf(own.output) };
  if (own.track !== undefined) return { kind: "track", position: own.track };
  if (own.pair !== undefined) return { kind: "track", position: 2 * own.pair - 1 };
  return { kind: "device", position: 0 };
}

/** The kind of target a setting's target syntax names, as `entityOf` names its targets' kind. */
function kindOfSetting(setting: string): string {
  const syntax = (settingDefinitions as Readonly<Record<string, { readonly rule?: { readonly target?: string } } | undefined>>)[setting]?.rule?.target;
  switch (syntax) {
    case "input":
    case "source":
    case "send":
    case "track":
      return syntax;
    case "track-pair":
      return "track";
    case "channel":
    case "channel-band":
    case "channel-side":
    case "pair":
      return "channel";
    case "bus":
    case "bus-side":
    case "bus-pair":
    case "bus-band":
    case "bus-side-band":
    case "fx-parameter":
      return "bus";
    case "output":
    case "output-side":
    case "output-pair":
      return "output";
    case "insert-parameter":
      return setting.startsWith("bus.") ? "bus" : "channel";
    default:
      return "device";
  }
}

/** Per phase, each target kind's rank: the order the kinds first appear in the phase's settings, whichever items are ordered. */
const KIND_RANKS: ReadonlyMap<number, ReadonlyMap<string, number>> = new Map(
  PHASES.map(({ phase, settings }) => {
    const ranks = new Map<string, number>();
    for (const setting of settings) {
      const kind = kindOfSetting(setting);
      if (!ranks.has(kind)) ranks.set(kind, ranks.size);
    }
    return [phase, ranks] as const;
  }),
);

/** The phase of the Insert-FX settings, which K36 orders setting by setting. */
const INSERT_PHASE = 6;
/** The phase of the output EQ settings, whose sided GEQ settings go left, then right. */
const GEQ_PHASE = 5;
/** The phase of the jacks, whose phantom and HI-Z switches go Off before On. */
const JACK_PHASE = 3;
/** The listening controls' phase, which ends with the oscillator's settings in their listed order (K36-6). */
const LISTENING_PHASE = 8;

/**
 * `items` in K36 order: phase by phase. Within a phase, its targets in
 * their canonical order (target kinds as they first appear among the
 * phase's settings, whichever of them `items` holds; targets of a kind as
 * the catalog orders them: channels by C12 number,
 * buses STEREO, MIX 1/2, FX 1/2, STREAMING, MONITOR 1/2, outputs in their
 * published order, jacks, tracks and track pairs ascending), each target's
 * settings in the phase's order. Phase 6 is the exception: every Insert-FX type, then
 * the engines' values, then every On. Within a bus in phase 5, the sided
 * GEQ settings go left, then right, after the bus's other settings (F18-G).
 * Within a jack in phase 3, the phantom and HI-Z switches go Off requests
 * before On, phantom before HI-Z within each (F18-IN-B), Off where
 * `requested` gives no value; then the jack's other settings. Items that
 * tie, and the settings no phase lists, which come last, keep the order they
 * are given in.
 */
export function k36Order<T extends { readonly setting: SettingId; readonly target: object }>(items: readonly T[], requested: (item: T) => unknown = () => undefined): T[] {
  const placed = items.map((item, index) => ({ item, index, ...phaseOf(item.setting) })).sort((a, b) => a.phase - b.phase || a.place - b.place || a.index - b.index);
  const rank = (phase: number, item: T) => {
    if (phase === GEQ_PHASE) {
      const side = (item.target as { side?: string }).side;
      return side === "left" ? 1 : side === "right" ? 2 : 0;
    }
    if (phase === JACK_PHASE && (item.setting === "input.phantom" || item.setting === "input.hi-z")) {
      return (requested(item) === true ? 2 : 0) + (item.setting === "input.hi-z" ? 1 : 0);
    }
    return phase === JACK_PHASE ? 4 : 0;
  };
  const keyed = placed.map(({ item, phase, place }, order) => {
    if (phase === INSERT_PHASE || phase === Number.POSITIVE_INFINITY) {
      return { item, phase, entity: 0, rank: 0, order };
    }
    const { kind, position } = entityOf(item.target);
    // Every phase number phaseOf gives here is a PHASES entry's, so it has its ranks.
    const ranks = KIND_RANKS.get(phase) as ReadonlyMap<string, number>;
    // The oscillator comes last in its phase, setting by setting as listed: its level before its destinations.
    if (phase === LISTENING_PHASE && item.setting.startsWith("oscillator.")) {
      // A destination's sides go left, then right, whichever order the caller gave them in.
      const side = (item.target as { side?: string }).side === "right" ? 1 : 0;
      return { item, phase, entity: (ranks.size + 1) * 100_000 + place * 1_000 + position * 2 + side, rank: 0, order };
    }
    // A target of a kind none of the phase's settings names comes after the kinds they name.
    const kindRank = ranks.get(kind) ?? ranks.size;
    return { item, phase, entity: kindRank * 100_000 + position, rank: rank(phase, item), order };
  });
  keyed.sort((a, b) => a.phase - b.phase || a.entity - b.entity || a.rank - b.rank || a.order - b.order);
  return keyed.map(({ item }) => item);
}

/** The Delay parameters sent first, in this order (F18-D-A). */
const DELAY_FIRST = ["sync", "bpm", "note"];

/**
 * An FX-return effect's parameters in K36 order (F18-R, F18-D-A): REV-X
 * Room Size before Reverb Time; Delay Sync, BPM and Note first, then the
 * rest, then Delay Time; another effect's in catalog order. Empty for an
 * effect the catalog lacks.
 */
export function fxParameterOrder(effect: string): string[] {
  const rule: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
  const parameters = (Object.hasOwn(rule.effects, effect) ? rule.effects[effect]?.parameters : undefined) ?? {};
  const names = Object.keys(parameters).filter((name) => parameters[name] !== undefined);
  if (names.includes("room-size")) return ["room-size", ...names.filter((name) => name !== "room-size")];
  if (!names.includes("sync")) return names;
  return [...DELAY_FIRST, ...names.filter((name) => !DELAY_FIRST.includes(name) && name !== "delay-time"), "delay-time"].filter((name) => names.includes(name));
}

/** One Insert-FX field: a parameter, and its band for a band parameter, with its engine slot and value rule. */
export interface InsertField {
  readonly parameter: string;
  readonly band?: string;
  readonly slot: number;
  readonly value: ValueRule;
}

/**
 * An Insert-FX effect's fields in K36 order (F18-X-A, F18-N-A): a band
 * parameter once per band, in slot order; the Multi-band compressor's
 * 1-knob On, then Level, before its manual parameters; Pitch Fix's MIDI
 * Enable, MIDI Realtime, Key and Scale, then its twelve notes, before the
 * rest. Empty for an effect the domain lacks.
 */
export function insertParameterOrder(setting: "channel.insert-fx.parameter" | "bus.insert-fx.parameter", effect: string): InsertField[] {
  const rule = INSERT_FX_PARAMETER_RULES[setting];
  const effects: { readonly [effect: string]: InsertEffectRule | undefined } = rule.effects;
  const own = Object.hasOwn(effects, effect) ? effects[effect] : undefined;
  if (own === undefined) return [];
  const fields = Object.entries(own.parameters)
    .flatMap(([parameter, field]): InsertField[] =>
      field === undefined
        ? []
        : "bands" in field
          ? rule.bands.flatMap((band) => (field.bands[band] === undefined ? [] : [{ parameter, band, slot: field.bands[band] as number, value: field.value }]))
          : [{ parameter, slot: field.slot, value: field.value }],
    )
    .sort((a, b) => a.slot - b.slot);
  const named = (parameter: string) => fields.filter((field) => field.parameter === parameter && field.band === undefined);
  const leading =
    effect === "multi-band-comp"
      ? ["one-knob-on", "one-knob-level"].flatMap(named)
      : effect === "pitch-fix"
        ? [...["midi-enable", "midi-realtime", "key", "scale"].flatMap(named), ...PITCH_CLASSES.flatMap((pitch) => named(`note-${pitch}`))]
        : [];
  return [...leading, ...fields.filter((field) => !leading.includes(field))];
}

/** A channel COMP's manual settings, which its 1-knob drives, and of which Auto Makeup drives Gain (F18-O). */
const COMP_MANUAL: ReadonlySet<string> = new Set(["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"]);
/** A channel's PEQ band settings, which its 1-knob drives (F18-O). */
const PEQ_BANDS: ReadonlySet<string> = new Set(["channel.eq.band.on", "channel.eq.band.type", "channel.eq.band.q", "channel.eq.band.frequency", "channel.eq.band.gain"]);
/** A bus's PEQ band settings, which its 1-knob drives (F18-O). */
const BUS_PEQ_BANDS: ReadonlySet<string> = new Set(["bus.peq.band.on", "bus.peq.band.type", "bus.peq.band.q", "bus.peq.band.frequency", "bus.peq.band.gain"]);
/** The Multi-band compressor's 1-knob parameters; its other parameters are the manual ones the 1-knob drives (F18-X-A). */
const MBC_ONE_KNOB: ReadonlySet<string> = new Set(["one-knob-on", "one-knob-level"]);

/**
 * Which settings the unit drives by another setting's value, as `read`
 * gives it for a setting at a target (an effect parameter's at its holder,
 * effect and parameter): a channel COMP's manual settings while its 1-knob
 * is On, and its Gain while Auto Makeup is On; a channel's or a bus's PEQ
 * band settings while its 1-knob is On (F18-O); an FX return's Delay Time
 * while Sync is On (F18-D-A); the Multi-band compressor's manual parameters
 * while its 1-knob is On (F18-X-A); Pitch Fix's notes unless MIDI Enable is
 * Off and the Scale Custom (F18-N-A). A setting is driven only by the value
 * `read` gives: one it gives none for (undefined) drives nothing, except that
 * Pitch Fix's notes are driven until MIDI Enable reads Off and the Scale
 * Custom.
 */
export function deviceDriven(read: (setting: SettingId, target: object) => unknown): (setting: SettingId, target: object) => boolean {
  return (setting, target) => {
    const own = target as { channel?: number; bus?: string; effect?: string; parameter?: string };
    if (COMP_MANUAL.has(setting)) {
      const channel = { channel: own.channel };
      return read("channel.comp.one-knob.on", channel) === true || (setting === "channel.comp.gain" && read("channel.comp.auto-makeup", channel) === true);
    }
    if (PEQ_BANDS.has(setting)) return read("channel.eq.one-knob.on", { channel: own.channel }) === true;
    if (BUS_PEQ_BANDS.has(setting)) return read("bus.peq.one-knob.on", { bus: own.bus }) === true;
    if (own.effect === undefined || own.parameter === undefined) return false;
    const holder = own.channel !== undefined ? { channel: own.channel } : { bus: own.bus };
    const sibling = (parameter: string) => read(setting, { ...holder, effect: own.effect, parameter });
    if (setting === "bus.fx.parameter") return own.parameter === "delay-time" && sibling("sync") === true;
    if (own.effect === "multi-band-comp") return !MBC_ONE_KNOB.has(own.parameter) && sibling("one-knob-on") === true;
    if (own.effect === "pitch-fix" && own.parameter.startsWith("note-")) return !(sibling("midi-enable") === false && sibling("scale") === "custom");
    return false;
  };
}
