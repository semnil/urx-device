// CURRENT coverage and the fixed phase order (K36). Each phase lists its
// settings in their table or local-precedence order (F18-O); within a
// setting, targets follow the canonical order of targets.ts. A setting not
// listed in a phase is in EXCLUDED with its reason, so the two lists together
// cover the whole catalog.

import { BUS_RULES } from "../catalog/buses.js";
import { DEVICE_RULES } from "../catalog/device.js";
import { OSCILLATOR_RULES } from "../catalog/oscillator.js";
import { CUE_RULES, MONITOR_RULES, OUTPUT_SOURCE_RULES, STREAM_DELAY_RULES } from "../catalog/output-routing.js";
import type { SettingId } from "../catalog/settings.js";
import { SCENE_RECORDER_RULES } from "../catalog/scene-recorder.js";

/** The phases 1…10; phase 0 is planning and its preconditions. */
export const PHASES: readonly { readonly phase: number; readonly settings: readonly SettingId[] }[] = [
  // Structural controls before the values they reset.
  { phase: 1, settings: ["channel.stereo-link", "channel.pan-mode", "bus.type", "bus.pan-link"] },
  // Input sources, then outputs: analog and USB, STREAMING and MONITOR, recorder track pairs, one source for both halves of each.
  { phase: 2, settings: ["channel.source", "output.source-pair", "bus.source-pair", "recorder.source-pair"] },
  // F18-IN: phantom and HI-Z, then analog gain, then Clip Safe; then source gains once each.
  { phase: 3, settings: ["input.phantom", "input.hi-z", "input.gain", "input.clip-safe", "source.gain"] },
  {
    phase: 4,
    settings: [
      "channel.processing-mode",
      "channel.hpf.on",
      "channel.hpf.frequency",
      "channel.polarity",
      "channel.rec-point",
      "channel.gate.on",
      "channel.gate.threshold",
      "channel.gate.range",
      "channel.gate.attack",
      "channel.gate.hold",
      "channel.gate.decay",
      // Ordinary COMP (F18-O): 1-knob, Auto Makeup, level, then the manual settings.
      "channel.comp.on",
      "channel.comp.one-knob.on",
      "channel.comp.auto-makeup",
      "channel.comp.one-knob.level",
      "channel.comp.threshold",
      "channel.comp.ratio",
      "channel.comp.knee",
      "channel.comp.gain",
      "channel.comp.attack",
      "channel.comp.release",
      // Ordinary PEQ (F18-O): 1-knob, type, the base gains the level computes from (F04-E-B), level, then the bands.
      "channel.eq.on",
      "channel.eq.one-knob.on",
      "channel.eq.one-knob.type",
      "channel.eq.one-knob.base-gain",
      "channel.eq.one-knob.level",
      "channel.eq.band.on",
      "channel.eq.band.type",
      "channel.eq.band.q",
      "channel.eq.band.frequency",
      "channel.eq.band.gain",
      // SSMCS after the ordinary bank (F18-O): preset, Morphing, the rest.
      "channel.ssmcs.on",
      "channel.ssmcs.preset",
      "channel.ssmcs.morphing",
      "channel.ssmcs.comp.on",
      "channel.ssmcs.comp-drive",
      "channel.ssmcs.comp.attack",
      "channel.ssmcs.comp.release",
      "channel.ssmcs.comp.ratio",
      "channel.ssmcs.comp.knee",
      "channel.ssmcs.internal-threshold",
      "channel.ssmcs.internal-makeup",
      "channel.ssmcs.sidechain.on",
      "channel.ssmcs.sidechain.q",
      "channel.ssmcs.sidechain.frequency",
      "channel.ssmcs.sidechain.gain",
      "channel.ssmcs.eq.on",
      "channel.ssmcs.eq.band.on",
      "channel.ssmcs.eq.band.q",
      "channel.ssmcs.eq.band.frequency",
      "channel.ssmcs.eq.band.gain",
      "channel.ssmcs.output-gain",
      // DUCKER after the channel's other processing.
      "channel.ducker.on",
      "channel.ducker.key-source",
      "channel.ducker.threshold",
      "channel.ducker.range",
      "channel.ducker.attack",
      "channel.ducker.decay",
    ],
  },
  // F18-G: Type, overall On, PEQ (1-knob first, its base gains before its level: F07-P-B), then GEQ.
  {
    phase: 5,
    settings: [
      "bus.eq.type",
      "bus.eq.on",
      "bus.peq.one-knob.on",
      "bus.peq.one-knob.type",
      "bus.peq.one-knob.base-gain",
      "bus.peq.one-knob.level",
      "bus.peq.band.on",
      "bus.peq.band.type",
      "bus.peq.band.q",
      "bus.peq.band.frequency",
      "bus.peq.band.gain",
      "bus.geq.link",
      "bus.geq.on",
      "bus.geq.limit",
      "bus.geq.gain",
    ],
  },
  // Selectors, then the shared engine parameters, then On.
  {
    phase: 6,
    settings: [
      "channel.insert-fx.type",
      "bus.insert-fx.type",
      "channel.insert-fx.parameter",
      "bus.insert-fx.parameter",
      "channel.insert-fx.on",
      "bus.insert-fx.on",
    ],
  },
  { phase: 7, settings: ["bus.fx.type", "bus.fx.parameter"] },
  {
    phase: 8,
    settings: [
      "channel.on",
      "channel.fader",
      "channel.pan",
      "bus.on",
      "bus.fader",
      "bus.balance",
      "bus.mono",
      "bus.cue-interrupt",
      "output.level",
      "bus.delay.on",
      "bus.delay.time",
      "bus.delay.frame-rate",
      "cue.mode",
      // The oscillator the file stores, its level before where it sends its sound (K36-6). Its On is not in a
      // settings file (the unit loads it off) and stays excluded.
      "oscillator.mode",
      "oscillator.frequency",
      "oscillator.level",
      "oscillator.burst-width",
      "oscillator.burst-interval",
      "oscillator.assign",
    ],
  },
  // Per source and destination: tap, on, level, then pan (F18-PAN); then the STEREO assignments.
  { phase: 9, settings: ["send.tap", "send.on", "send.level", "send.pan", "channel.stereo-assign", "bus.stereo-assign"] },
  // Names and colors: channels, then the buses in target order. A MIX 1/2 name
  // or color is two steps, its representative and then its partner instance
  // (F03-G: on URX22 and URX44V a write of the representative was measured not
  // to move the partner; K36 phase 10).
  { phase: 10, settings: ["channel.name", "channel.color", "bus.name", "bus.color"] },
];

/**
 * Why a setting is omitted (F18-R-A): `absent_from_file` for a setting a file
 * written before System 1.5 lacks altogether (K36-4), `outside_write_range`
 * for a file value the read takes and the write does not (K36-5).
 */
export type OmissionReason = "excluded_by_scope" | "not_writable" | "inactive_bank" | "device_controlled" | "absent_from_file" | "outside_write_range";

/**
 * What a CURRENT import writes (K36-7): every included setting (`all`), or
 * only those a device scene stores (`scene`, the unit's Scene only scope).
 */
export type CurrentScope = "all" | "scene";

type Addressed = { readonly paramId: number | { readonly left: number; readonly right: number } };

/** The parameter IDs an address names: one, or one per side. */
const paramIdsOf = (at: Addressed): number[] => (typeof at.paramId === "number" ? [at.paramId] : [at.paramId.left, at.paramId.right]);

/** The parameter IDs of MONITOR 1/2's addresses in a bus setting's address table. */
const monitorParamIds = (address: { readonly [bus: string]: Addressed | undefined }): number[] =>
  [address["monitor-1"], address["monitor-2"]].filter((at) => at !== undefined).flatMap(paramIdsOf);

/**
 * The parameters a device scene leaves as they are (the boundary since
 * System 1.5): MONITOR 1/2's On, level, source, CUE interrupt and mono, the
 * PHONES levels, the oscillator, the STREAMING delay's frame rate, the CUE
 * Mode, the recorder sources and Track Count, and the sample rate. Under
 * the `scene` scope their settings are `excluded_by_scope` omissions. Each
 * parameter is taken from its setting's catalog address.
 */
export const SCENE_EXTERNAL: ReadonlySet<number> = new Set([
  ...[BUS_RULES["bus.on"], BUS_RULES["bus.fader"], OUTPUT_SOURCE_RULES["bus.source"], MONITOR_RULES["bus.cue-interrupt"], MONITOR_RULES["bus.mono"]].flatMap(
    (rule) => monitorParamIds(rule.address),
  ),
  ...Object.values(MONITOR_RULES["output.level"].address).flatMap(paramIdsOf),
  ...Object.values(OSCILLATOR_RULES).flatMap((rule) => (rule.target === "device" ? paramIdsOf(rule.address) : Object.values(rule.address).flatMap(paramIdsOf))),
  ...paramIdsOf(STREAM_DELAY_RULES["bus.delay.frame-rate"].address.stream),
  ...paramIdsOf(CUE_RULES["cue.mode"].address),
  SCENE_RECORDER_RULES["recorder.source"].paramId,
  ...paramIdsOf(SCENE_RECORDER_RULES["recorder.track-count"].address),
  ...paramIdsOf(DEVICE_RULES["device.sample-rate"].address),
]);

/** Settings outside CURRENT coverage (L3, L4, F12-I, F18 and runtime state), with the reason they are reported under. */
export const EXCLUDED: Readonly<Partial<Record<SettingId, OmissionReason>>> = {
  "input.clip-safe-active": "not_writable",
  // Each side's source alone: written only as one of its source pair, in phase 2.
  "output.source": "not_writable",
  "bus.source": "not_writable",
  "recorder.source": "not_writable",
  "channel.cue": "excluded_by_scope",
  "bus.cue": "excluded_by_scope",
  "oscillator.on": "excluded_by_scope",
  "device.brightness": "excluded_by_scope",
  "device.auto-power-off": "excluded_by_scope",
  "device.auto-power-off-time": "excluded_by_scope",
  "device.language": "excluded_by_scope",
  "device.usb-suppression": "excluded_by_scope",
  "device.date-format": "excluded_by_scope",
  "device.time-format": "excluded_by_scope",
  "device.time-zone-index": "excluded_by_scope",
  "device.hdmi-hdcp": "excluded_by_scope",
  "device.hdmi-input-channels": "excluded_by_scope",
  "device.sample-rate": "excluded_by_scope",
  "device.follow-usb": "excluded_by_scope",
  "device.console-lock": "excluded_by_scope",
  "insert-fx.guitar-engine.on": "device_controlled",
  "recall-safe.item": "excluded_by_scope",
  "recall-safe.selection": "excluded_by_scope",
  "recall-safe.safe": "excluded_by_scope",
  "knob.assignment": "excluded_by_scope",
  "knob.bank": "excluded_by_scope",
  "integration.active": "excluded_by_scope",
  "integration.post-fader-source": "excluded_by_scope",
  "panel.sends-target": "excluded_by_scope",
  "panel.stereo-selection": "excluded_by_scope",
  "scene.current": "excluded_by_scope",
  "scene.cursor": "excluded_by_scope",
  "recorder.state": "excluded_by_scope",
  "recorder.card-present": "excluded_by_scope",
  "recorder.track-count": "excluded_by_scope",
};
