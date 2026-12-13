// The closed setting registry (K2-B): every catalog setting ID is bound to
// exactly one handler, typed by its definition.

import { recallSafeItem, recallSafeSafe, recallSafeSelection } from "./recall-safe.js";
import {
  settingDefinitions,
  type SettingId,
  type SettingTypes,
  type WritableSettingId,
} from "../catalog/settings.js";
import {
  channelColor,
  channelFader,
  channelName,
  channelOn,
  channelPan,
  channelPanMode,
  channelPolarity,
  channelRecPoint,
  channelSource,
  channelStereoLink,
  compOn,
  eqOn,
  gateOn,
  hpfFrequency,
  hpfOn,
  inputClipSafe,
  inputClipSafeActive,
  inputGain,
  inputHiZ,
  inputPhantom,
  processingMode,
  sourceGain,
  ssmcsCompOn,
  ssmcsEqOn,
  ssmcsOn,
} from "./basic.js";
import { urxfValue, type UrxfChunk } from "../catalog/urxf.js";
import type { OperationContext } from "./context.js";
import type { ParameterAddress } from "./transport.js";
import { OperationFailureError } from "./failure.js";
import type { HeldValue, StoredAddress, StoredValue } from "./rules.js";
import { refuse, type HeldTurn } from "./setting-io.js";
import {
  compAttack,
  compAutoMakeup,
  compGain,
  compKnee,
  compOneKnobLevel,
  compOneKnobOn,
  compRatio,
  compRelease,
  compThreshold,
  gateAttack,
  gateDecay,
  gateHold,
  gateRange,
  gateThreshold,
} from "./dynamics.js";
import {
  eqBandFrequency,
  eqBandGain,
  eqBandOn,
  eqBandQ,
  eqBandType,
  eqOneKnobBaseGain,
  eqOneKnobLevel,
  eqOneKnobOn,
  eqOneKnobType,
} from "./eq.js";
import {
  ssmcsCompAttack,
  ssmcsCompDrive,
  ssmcsCompKnee,
  ssmcsCompRatio,
  ssmcsCompRelease,
  ssmcsEqBandFrequency,
  ssmcsEqBandGain,
  ssmcsEqBandOn,
  ssmcsEqBandQ,
  ssmcsInternalMakeup,
  ssmcsInternalThreshold,
  ssmcsMorphing,
  ssmcsOutputGain,
  ssmcsPreset,
  ssmcsSidechainFrequency,
  ssmcsSidechainGain,
  ssmcsSidechainOn,
  ssmcsSidechainQ,
} from "./ssmcs.js";
import {
  duckerAttack,
  duckerDecay,
  duckerKeySource,
  duckerOn,
  duckerRange,
  duckerThreshold,
} from "./ducker.js";
import { sendLevel, sendOn, sendPan, sendTap } from "./sends.js";
import {
  busBalance,
  busColor,
  busFader,
  busName,
  busOn,
  busPanLink,
  busStereoAssign,
  busType,
  channelStereoAssign,
} from "./buses.js";
import {
  busInsertFxOn,
  busInsertFxParameter,
  busInsertFxType,
  channelInsertFxOn,
  channelInsertFxParameter,
  channelInsertFxType,
} from "./insert-fx.js";
import { busFxParameter, busFxType } from "./fx-return.js";
import { busEqOn, busEqType, busGeqGain, busGeqLimit, busGeqLink, busGeqOn } from "./output-eq.js";
import {
  busPeqBandFrequency,
  busPeqBandGain,
  busPeqBandOn,
  busPeqBandQ,
  busPeqBandType,
  busPeqOneKnobBaseGain,
  busPeqOneKnobLevel,
  busPeqOneKnobOn,
  busPeqOneKnobType,
} from "./output-peq.js";
import {
  busCue,
  busCueInterrupt,
  busDelayFrameRate,
  busDelayOn,
  busDelayTime,
  busMono,
  busSource,
  busSourcePair,
  channelCue,
  cueMode,
  outputLevel,
  outputSource,
  outputSourcePair,
} from "./output-routing.js";
import {
  oscillatorAssign,
  oscillatorBurstInterval,
  oscillatorBurstWidth,
  oscillatorFrequency,
  oscillatorLevel,
  oscillatorMode,
  oscillatorOn,
} from "./oscillator.js";
import {
  deviceAutoPowerOff,
  deviceAutoPowerOffTime,
  deviceBrightness,
  deviceConsoleLock,
  insertFxGuitarEngineOn,
  deviceDateFormat,
  deviceFollowUsb,
  deviceHdmiHdcp,
  deviceHdmiInputChannels,
  deviceLanguage,
  deviceSampleRate,
  deviceTimeFormat,
  deviceTimeZoneIndex,
  deviceUsbSuppression,
} from "./device.js";
import { integrationActive, integrationPostFaderSource, knobBank, panelSendsTarget, panelStereoSelection } from "./integration-panel.js";
import { knobAssignment } from "./knob.js";
import { recorderCardPresent, recorderSource, recorderSourcePair, recorderState, recorderTrackCount, sceneCurrent, sceneCursor } from "./scene-recorder.js";
import { canonicalRequest, type DecimalValue } from "../catalog/decimal.js";
import type { AffectedConditions, DryRunPlan, Reading, VerifiedPlan, WritePlan, WriteResult } from "./results.js";

type Target<K extends SettingId> = SettingTypes[K]["target"];
type Value<K extends SettingId> = SettingTypes[K]["value"];
/** What a write takes: the setting's `input` type when it has one, else its value type. */
// Distributed over K, so a union of IDs keeps each ID's own write type.
type Input<K extends SettingId> = K extends SettingId
  ? SettingTypes[K] extends { input: infer I }
    ? I
    : Value<K>
  : never;

export interface ReadHandler<K extends SettingId> {
  read(context: OperationContext, target: Target<K>): Promise<Reading<Value<K>>>;
  /**
   * The target's validation without traffic, throwing its refusal: a read's
   * checks that need no device, as a command file makes for every line before
   * the first runs, and the check before a write of a read-only setting is
   * refused.
   */
  check?(model: string, target: Target<K>): void;
  /** The read address and decoder without traffic, for a stored value; absent for a setting a file value cannot stand for. */
  locate?(model: string, target: Target<K>): { at: ParameterAddress; text: boolean; decode: (raw: string) => Value<K> | undefined };
  /**
   * The read addresses of a composite read, in its order, and the decoding
   * of the values stored there, without traffic, for a stored value set (a
   * source pair's two halves in a settings file); absent where `locate`
   * stands, or no file value does.
   */
  locateAll?(model: string, target: Target<K>): { at: readonly ParameterAddress[]; text: boolean; decode: (raws: readonly string[]) => Value<K> | undefined };
  /**
   * The decoding of a stored value as a notification of the address the
   * read reads carries it, without traffic, for every setting with
   * `locate` and every effect parameter; undefined where a value it depends
   * on is not known.
   */
  decoder?(model: string, target: Target<K>, held: HeldValue): ((stored: StoredValue) => Value<K> | undefined) | undefined;
}

export interface WriteHandler<K extends SettingId> extends ReadHandler<K> {
  /** The validated plan; it sends nothing (preview). */
  plan(model: string, target: Target<K>, value: Input<K>): WritePlan<Input<K>>;
  /**
   * The state-independent checks of the target and value, throwing their
   * refusal; no traffic. Absent where they are the plan's own checks.
   */
  validate?(model: string, target: Target<K>, value: Input<K>): void;
  /**
   * The addresses a write sends to, in order, after the write's own static
   * target checks, which refuse a target the write refuses; no traffic.
   */
  writeAddresses(model: string, target: Target<K>): readonly ParameterAddress[];
  /** The same addresses, in the same order and after the same checks, each with the kind of value stored there; no traffic. */
  storedAddresses(model: string, target: Target<K>): readonly StoredAddress[];
  /** The values stored there as the unit returns them, after the read's own prerequisites; undecoded. */
  readStored(context: OperationContext, target: Target<K>): Promise<readonly StoredValue[]>;
  /** `stored`, checked against `storedAddresses` and copied before any request, written back as given after the write's own prerequisites; no plan. */
  writeStored(context: OperationContext, target: Target<K>, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>>;
  /**
   * The plan with the operation's required prerequisite reads, sending no
   * write (O13); absent where the plan needs no device state. A condition in
   * `affected` is one an earlier unsent write can change: it is still read
   * where its address is known, and reported unverified instead of refused.
   */
  dryRun?: {
    (context: OperationContext, target: Target<K>, value: Input<K>): Promise<VerifiedPlan<Input<K>>>;
    (context: OperationContext, target: Target<K>, value: Input<K>, affected: AffectedConditions): Promise<DryRunPlan<Input<K>>>;
  };
  write(context: OperationContext, target: Target<K>, value: Input<K>): Promise<WriteResult<Input<K>>>;
  /**
   * The O11 components of a write that sends more than one required instance
   * (F03-G), in order; absent or none for one write. No traffic.
   */
  writeComponents?(model: string, target: Target<K>): readonly string[];
  /** The one write of the required instance `component` names, with no other request (a CURRENT step). */
  writeComponent?(context: OperationContext, target: Target<K>, value: Input<K>, component: string): Promise<WriteResult<Input<K>>>;
  /** That write sent under `turn`, the setting's turn its caller holds (`holdTurn`); a turn not held is refused. */
  writeComponentHeld?(turn: HeldTurn, context: OperationContext, target: Target<K>, value: Input<K>, component: string): Promise<WriteResult<Input<K>>>;
}

/** One handler per setting ID, writable ones with their write path. */
export type SettingHandlers = {
  [K in SettingId]: K extends WritableSettingId ? WriteHandler<K> : ReadHandler<K>;
};

export const settingHandlers: SettingHandlers = {
  "input.gain": inputGain,
  "input.phantom": inputPhantom,
  "input.hi-z": inputHiZ,
  "input.clip-safe": inputClipSafe,
  "input.clip-safe-active": inputClipSafeActive,
  "source.gain": sourceGain,
  "channel.on": channelOn,
  "channel.fader": channelFader,
  "channel.pan": channelPan,
  "channel.polarity": channelPolarity,
  "channel.source": channelSource,
  "channel.stereo-link": channelStereoLink,
  "channel.pan-mode": channelPanMode,
  "channel.name": channelName,
  "channel.color": channelColor,
  "channel.rec-point": channelRecPoint,
  "channel.processing-mode": processingMode,
  "channel.hpf.on": hpfOn,
  "channel.hpf.frequency": hpfFrequency,
  "channel.gate.on": gateOn,
  "channel.comp.on": compOn,
  "channel.eq.on": eqOn,
  "channel.ssmcs.on": ssmcsOn,
  "channel.ssmcs.comp.on": ssmcsCompOn,
  "channel.ssmcs.eq.on": ssmcsEqOn,
  "channel.gate.threshold": gateThreshold,
  "channel.gate.range": gateRange,
  "channel.gate.attack": gateAttack,
  "channel.gate.hold": gateHold,
  "channel.gate.decay": gateDecay,
  "channel.comp.threshold": compThreshold,
  "channel.comp.ratio": compRatio,
  "channel.comp.knee": compKnee,
  "channel.comp.gain": compGain,
  "channel.comp.attack": compAttack,
  "channel.comp.release": compRelease,
  "channel.comp.auto-makeup": compAutoMakeup,
  "channel.comp.one-knob.on": compOneKnobOn,
  "channel.comp.one-knob.level": compOneKnobLevel,
  "channel.eq.band.on": eqBandOn,
  "channel.eq.band.type": eqBandType,
  "channel.eq.band.q": eqBandQ,
  "channel.eq.band.frequency": eqBandFrequency,
  "channel.eq.band.gain": eqBandGain,
  "channel.eq.one-knob.on": eqOneKnobOn,
  "channel.eq.one-knob.type": eqOneKnobType,
  "channel.eq.one-knob.level": eqOneKnobLevel,
  "channel.eq.one-knob.base-gain": eqOneKnobBaseGain,
  "channel.ssmcs.preset": ssmcsPreset,
  "channel.ssmcs.comp-drive": ssmcsCompDrive,
  "channel.ssmcs.morphing": ssmcsMorphing,
  "channel.ssmcs.output-gain": ssmcsOutputGain,
  "channel.ssmcs.comp.attack": ssmcsCompAttack,
  "channel.ssmcs.comp.release": ssmcsCompRelease,
  "channel.ssmcs.comp.ratio": ssmcsCompRatio,
  "channel.ssmcs.comp.knee": ssmcsCompKnee,
  "channel.ssmcs.internal-threshold": ssmcsInternalThreshold,
  "channel.ssmcs.internal-makeup": ssmcsInternalMakeup,
  "channel.ssmcs.sidechain.on": ssmcsSidechainOn,
  "channel.ssmcs.sidechain.q": ssmcsSidechainQ,
  "channel.ssmcs.sidechain.frequency": ssmcsSidechainFrequency,
  "channel.ssmcs.sidechain.gain": ssmcsSidechainGain,
  "channel.ssmcs.eq.band.on": ssmcsEqBandOn,
  "channel.ssmcs.eq.band.frequency": ssmcsEqBandFrequency,
  "channel.ssmcs.eq.band.gain": ssmcsEqBandGain,
  "channel.ssmcs.eq.band.q": ssmcsEqBandQ,
  "channel.ducker.on": duckerOn,
  "channel.ducker.key-source": duckerKeySource,
  "channel.ducker.threshold": duckerThreshold,
  "channel.ducker.range": duckerRange,
  "channel.ducker.attack": duckerAttack,
  "channel.ducker.decay": duckerDecay,
  "send.on": sendOn,
  "send.level": sendLevel,
  "send.pan": sendPan,
  "send.tap": sendTap,
  "bus.on": busOn,
  "bus.fader": busFader,
  "bus.balance": busBalance,
  "bus.type": busType,
  "bus.pan-link": busPanLink,
  "bus.stereo-assign": busStereoAssign,
  "bus.name": busName,
  "bus.color": busColor,
  "channel.stereo-assign": channelStereoAssign,
  "channel.insert-fx.type": channelInsertFxType,
  "channel.insert-fx.on": channelInsertFxOn,
  "bus.insert-fx.type": busInsertFxType,
  "bus.insert-fx.on": busInsertFxOn,
  "channel.insert-fx.parameter": channelInsertFxParameter,
  "bus.insert-fx.parameter": busInsertFxParameter,
  "bus.fx.type": busFxType,
  "bus.fx.parameter": busFxParameter,
  "bus.eq.type": busEqType,
  "bus.eq.on": busEqOn,
  "bus.geq.link": busGeqLink,
  "bus.geq.on": busGeqOn,
  "bus.geq.limit": busGeqLimit,
  "bus.geq.gain": busGeqGain,
  "bus.peq.band.on": busPeqBandOn,
  "bus.peq.band.type": busPeqBandType,
  "bus.peq.band.q": busPeqBandQ,
  "bus.peq.band.frequency": busPeqBandFrequency,
  "bus.peq.band.gain": busPeqBandGain,
  "bus.peq.one-knob.on": busPeqOneKnobOn,
  "bus.peq.one-knob.type": busPeqOneKnobType,
  "bus.peq.one-knob.level": busPeqOneKnobLevel,
  "bus.peq.one-knob.base-gain": busPeqOneKnobBaseGain,
  "bus.delay.on": busDelayOn,
  "bus.delay.time": busDelayTime,
  "bus.delay.frame-rate": busDelayFrameRate,
  "output.source": outputSource,
  "bus.source": busSource,
  "output.source-pair": outputSourcePair,
  "bus.source-pair": busSourcePair,
  "bus.mono": busMono,
  "bus.cue-interrupt": busCueInterrupt,
  "output.level": outputLevel,
  "channel.cue": channelCue,
  "bus.cue": busCue,
  "cue.mode": cueMode,
  "oscillator.on": oscillatorOn,
  "oscillator.mode": oscillatorMode,
  "oscillator.frequency": oscillatorFrequency,
  "oscillator.level": oscillatorLevel,
  "oscillator.burst-width": oscillatorBurstWidth,
  "oscillator.burst-interval": oscillatorBurstInterval,
  "oscillator.assign": oscillatorAssign,
  "device.brightness": deviceBrightness,
  "device.auto-power-off": deviceAutoPowerOff,
  "device.auto-power-off-time": deviceAutoPowerOffTime,
  "device.language": deviceLanguage,
  "device.usb-suppression": deviceUsbSuppression,
  "device.date-format": deviceDateFormat,
  "device.time-format": deviceTimeFormat,
  "device.time-zone-index": deviceTimeZoneIndex,
  "device.hdmi-hdcp": deviceHdmiHdcp,
  "device.hdmi-input-channels": deviceHdmiInputChannels,
  "device.sample-rate": deviceSampleRate,
  "device.follow-usb": deviceFollowUsb,
  "device.console-lock": deviceConsoleLock,
  "insert-fx.guitar-engine.on": insertFxGuitarEngineOn,
  "recall-safe.item": recallSafeItem,
  "recall-safe.selection": recallSafeSelection,
  "recall-safe.safe": recallSafeSafe,
  "knob.assignment": knobAssignment,
  "knob.bank": knobBank,
  "integration.active": integrationActive,
  "integration.post-fader-source": integrationPostFaderSource,
  "panel.sends-target": panelSendsTarget,
  "panel.stereo-selection": panelStereoSelection,
  "scene.current": sceneCurrent,
  "scene.cursor": sceneCursor,
  "recorder.state": recorderState,
  "recorder.card-present": recorderCardPresent,
  "recorder.track-count": recorderTrackCount,
  "recorder.source": recorderSource,
  "recorder.source-pair": recorderSourcePair,
};

function unknownId(): Promise<never> {
  return Promise.reject(new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null }));
}

/** Calls `run`, turning a synchronous validation throw into a rejection. */
function settled<T>(run: () => Promise<T>): Promise<T> {
  try {
    return run();
  } catch (error) {
    return Promise.reject(error);
  }
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The IDs that accept a target of type `T` (a channel setting with an optional side accepts a plain channel). */
type IdsTaking<T> = { [K in SettingId]: [T] extends [Target<K>] ? K : never }[SettingId];

/** The writable IDs whose target and write types are exactly `T` and `I`. */
type IdsWriting<T, I> = {
  [K in WritableSettingId]: Same<Target<K>, T> extends true ? (Same<Input<K>, I> extends true ? K : never) : never;
}[WritableSettingId];

/**
 * The (id, target) pairs a read takes: each ID with its own target type. An
 * ID may also be any union of the IDs that accept that target, so a list of
 * settings read alike type-checks however many it holds.
 */
export type ReadArgs = { [K in SettingId]: [id: IdsTaking<Target<K>>, target: Target<K>] }[SettingId];

/** The (id, target, value) triples a write takes, grouped the same way by target and write type. */
export type WriteArgs = {
  [K in WritableSettingId]: [id: IdsWriting<Target<K>, Input<K>>, target: Target<K>, value: Input<K>];
}[WritableSettingId];

/** The writable IDs whose write can be a number: each also takes its value as decimal text. */
type DecimalWritableId = { [K in WritableSettingId]: number extends Input<K> ? K : never }[WritableSettingId];

/** The decimal-text writes of target type `T`. */
type IdsWritingDecimal<T> = { [K in DecimalWritableId]: Same<Target<K>, T> extends true ? K : never }[DecimalWritableId];

/**
 * The (id, target, value) triples of a numeric write given as decimal text
 * (W2, C6): range checked and rounded on its exact value, its plan's
 * requested and planned values canonical decimal text.
 */
export type DecimalWriteArgs = {
  [K in DecimalWritableId]: [id: IdsWritingDecimal<Target<K>>, target: Target<K>, value: DecimalValue];
}[DecimalWritableId];

/**
 * What a write of the arguments `A` plans and reports: decimal text for a
 * decimal-text value, else the ID's write type, and both where the value's
 * type admits both.
 */
type Planned<A extends WriteArgs | DecimalWriteArgs> = PlannedFor<A[2], A[0]>;
// Distributed over the value's type: each form it admits answers in its own form.
type PlannedFor<V, K extends SettingId> = V extends DecimalValue ? DecimalValue : Input<K>;

/**
 * Reads `id` for `target`. An ID outside the catalog, reachable only from
 * untyped input, is `invalid_input` without traffic.
 */
export function readSetting<A extends ReadArgs>(
  context: OperationContext,
  ...[id, target]: A
): Promise<Reading<Value<A[0]>>> {
  if (!Object.hasOwn(settingDefinitions, id)) {
    return unknownId();
  }
  const handler = settingHandlers[id] as unknown as ReadHandler<A[0]>;
  return settled(() => handler.read(context, target as Target<A[0]>));
}

/**
 * The handler a write of `id` uses. An ID outside the catalog is
 * `invalid_input`. A known read-only setting first validates its target, so
 * a malformed one is still `invalid_input`, then is `unsupported_operation`:
 * a known setting without a write.
 */
function writeHandler<K extends WritableSettingId>(id: K, model: string, target: unknown): WriteHandler<K> {
  if (!Object.hasOwn(settingDefinitions, id)) {
    throw new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null });
  }
  if (!(settingDefinitions as Record<string, { writable: boolean }>)[id]?.writable) {
    (settingHandlers[id as SettingId] as unknown as ReadHandler<SettingId>).check?.(model, target as never);
    throw new OperationFailureError({ code: "unsupported_operation", phase: "preparation", progress: null });
  }
  return settingHandlers[id] as unknown as WriteHandler<K>;
}

/** Writes `value` to `id` for `target`: its single selected request. */
export function writeSetting<A extends WriteArgs | DecimalWriteArgs>(
  context: OperationContext,
  ...[id, target, value]: A
): Promise<WriteResult<Planned<A>>> {
  return settled(() => {
    const handler = writeHandler(id, context.model, target) as WriteHandler<A[0]>;
    return handler.write(context, target as Target<A[0]>, canonicalRequest(value) as Input<A[0]>) as Promise<WriteResult<Planned<A>>>;
  });
}

/**
 * The O11 components a write of `id` at `target` sends, one per required
 * instance where it sends more than one (F03-G); none for one write. After
 * the write's own static target checks; no traffic.
 */
export function writeComponentsOf(model: string, id: SettingId, target: unknown): readonly string[] {
  const handler = writeHandler(id as WritableSettingId, model, target) as unknown as WriteHandler<SettingId>;
  if (handler.writeComponents !== undefined) {
    return handler.writeComponents(model, target as never);
  }
  // A setting written by its own operation: the same checks as its write addresses, and no instance components.
  handler.writeAddresses(model, target as never);
  return [];
}

/**
 * The write of one component `writeComponentsOf` gives, alone, as a CURRENT
 * step inserts it (O11): its own outcome, no other instance sent. A null
 * component is the whole write, as `writeSetting` sends it.
 */
export function writeSettingComponent<A extends WriteArgs | DecimalWriteArgs>(
  context: OperationContext,
  component: string | null,
  ...[id, target, value]: A
): Promise<WriteResult<Planned<A>>> {
  if (component === null) {
    return writeSetting(context, ...([id, target, value] as unknown as A));
  }
  return settled(() => {
    const handler = writeHandler(id, context.model, target) as WriteHandler<A[0]>;
    if (handler.writeComponent === undefined) {
      return refuse("invalid_input");
    }
    return handler.writeComponent(context, target as Target<A[0]>, canonicalRequest(value) as Input<A[0]>, component) as Promise<WriteResult<Planned<A>>>;
  });
}

/**
 * The write of one required instance under `turn`, the setting's turn its
 * caller holds across its instance writes (a CURRENT import, `holdTurn`): one
 * request, taking no turn of its own. Not part of the package's public
 * surface.
 */
export function writeSettingComponentHeld<A extends WriteArgs | DecimalWriteArgs>(
  turn: HeldTurn,
  context: OperationContext,
  component: string,
  ...[id, target, value]: A
): Promise<WriteResult<Planned<A>>> {
  return settled(() => {
    const handler = writeHandler(id, context.model, target) as WriteHandler<A[0]>;
    if (handler.writeComponentHeld === undefined) {
      return refuse("invalid_input");
    }
    return handler.writeComponentHeld(turn, context, target as Target<A[0]>, canonicalRequest(value) as Input<A[0]>, component) as Promise<WriteResult<Planned<A>>>;
  });
}

/**
 * The parameter addresses a write of `id` at `target` sends to, in order,
 * after the write's own static target checks, which refuse as the write
 * would (a known target whose write is not bound is unsupported); no
 * traffic: the setting's one address, an effect parameter's engine or FX
 * array slot, a knob assignment's three components, or a source pair's two
 * halves, left first. A setting without a write is unsupported.
 */
export function writeAddressesOf(model: string, id: SettingId, target: unknown): readonly ParameterAddress[] {
  const handler = writeHandler(id as WritableSettingId, model, target) as unknown as WriteHandler<SettingId>;
  return handler.writeAddresses(model, target as never);
}

/**
 * The values stored at the addresses a write of `id` at `target` sends to
 * (`writeAddressesOf`), in that order, as the unit returns them, with no
 * decoding: the requests the setting's own read makes (an effect
 * parameter's selector check first), each address read once. A name address
 * gives its text, or its numeric preset index as a number; a string address
 * its text; any other its number. They are what `writeStoredValues` writes
 * back, for a value the setting's own write cannot plan.
 */
export function readStoredValues(context: OperationContext, id: SettingId, target: unknown): Promise<readonly StoredValue[]> {
  return settled(() => {
    const handler = writeHandler(id as WritableSettingId, context.model, target) as unknown as WriteHandler<SettingId>;
    return handler.readStored(context, target as never);
  });
}

/**
 * Writes `stored` back to the addresses a write of `id` at `target` sends
 * to, each value as `readStoredValues` gave it there, in order, with no
 * plan: after the target's checks, every value is checked before any
 * request (one per address, of the kind the address stores; a name's
 * numeric preset index is unsupported, as the unit refuses it), then the
 * setting's own write prerequisites are read (an effect's selector, a GEQ's
 * EQ Type and Limit, a device setting's conditions), refusing as the write
 * does, and each value is sent unchanged. A failed step keeps the accepted
 * ones before it and leaves the rest unsent (O11).
 */
export function writeStoredValues(context: OperationContext, id: SettingId, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
  return settled(() => {
    const handler = writeHandler(id as WritableSettingId, context.model, target) as unknown as WriteHandler<SettingId>;
    return handler.writeStored(context, target as never, stored);
  });
}

/**
 * The decoding of a stored value as a notification of the address a read
 * of `id` at `target` reads carries it, as that read decodes it, without
 * traffic. A name decodes its text as received and a numeric value as a
 * preset index; another setting decodes only the kind its read takes. An
 * effect parameter decodes as the effect the target names, and a REV-X time
 * by the Room Size `held` gives. Undefined where the setting has no such
 * decoding (a knob assignment, whose read is three strings, or a source
 * pair, whose read is two halves) or a value it depends on is not known; a
 * target the read refuses is refused alike.
 */
export function storedValueDecoder(model: string, id: SettingId, target: unknown, held: HeldValue = () => undefined): ((stored: StoredValue) => unknown) | undefined {
  if (!Object.hasOwn(settingDefinitions, id)) {
    throw new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null });
  }
  const handler = settingHandlers[id] as unknown as ReadHandler<SettingId>;
  if (handler.decoder !== undefined) return handler.decoder(model, target as never, held);
  handler.check?.(model, target as never);
  return undefined;
}

/** The plan a write of `value` would send, through the same validation; no traffic. */
export function previewSetting<A extends WriteArgs | DecimalWriteArgs>(model: string, ...[id, target, value]: A): WritePlan<Planned<A>> {
  const handler = writeHandler(id, model, target) as WriteHandler<A[0]>;
  return handler.plan(model, target as Target<A[0]>, canonicalRequest(value) as Input<A[0]>) as WritePlan<Planned<A>>;
}

/**
 * Validates a write of `value` without a device (B2): the setting, target and
 * value checks that do not depend on device state, throwing the refusal they
 * give. A setting whose plan needs device state (an FX-return parameter)
 * checks what it can without it; its remaining checks run with the
 * operation's prerequisite reads.
 */
export function validateSetting<A extends WriteArgs | DecimalWriteArgs>(model: string, ...[id, target, value]: A): void {
  const handler = writeHandler(id, model, target) as WriteHandler<A[0]>;
  const own = canonicalRequest(value) as Input<A[0]>;
  if (handler.validate === undefined) {
    handler.plan(model, target as Target<A[0]>, own);
  } else {
    handler.validate(model, target as Target<A[0]>, own);
  }
}

/**
 * The plan a write of `value` would send, after the operation's required
 * prerequisite reads (O13): no setting write is sent. A setting whose plan
 * needs no device state reads nothing and plans as `previewSetting` does.
 */
export function dryRunSetting<A extends WriteArgs | DecimalWriteArgs>(
  context: OperationContext,
  ...[id, target, value]: A
): Promise<VerifiedPlan<Planned<A>>> {
  return settled(() => {
    const handler = writeHandler(id, context.model, target) as WriteHandler<A[0]>;
    const own = canonicalRequest(value) as Input<A[0]>;
    if (handler.dryRun === undefined) {
      const plan = handler.plan(context.model, target as Target<A[0]>, own);
      return Promise.resolve({ ...plan, unverified: [] }) as Promise<VerifiedPlan<Planned<A>>>;
    }
    return handler.dryRun(context, target as Target<A[0]>, own) as Promise<VerifiedPlan<Planned<A>>>;
  });
}

/**
 * `dryRunSetting` for a write planned after earlier unsent writes (O13): the
 * caller names the conditions those writes can change (`affected`). Each is
 * reported unverified rather than refused; every other prerequisite, and
 * every read failure or invalid response, is handled as in `dryRunSetting`.
 */
export function dryRunSettingAfter<A extends WriteArgs | DecimalWriteArgs>(
  context: OperationContext,
  affected: AffectedConditions,
  ...[id, target, value]: A
): Promise<DryRunPlan<Planned<A>>> {
  return settled(() => {
    const handler = writeHandler(id, context.model, target) as WriteHandler<A[0]>;
    const own = canonicalRequest(value) as Input<A[0]>;
    if (handler.dryRun === undefined) {
      const plan = handler.plan(context.model, target as Target<A[0]>, own);
      return Promise.resolve({ ...plan, unverified: [] }) as Promise<DryRunPlan<Planned<A>>>;
    }
    return handler.dryRun(context, target as Target<A[0]>, own, affected) as Promise<DryRunPlan<Planned<A>>>;
  });
}

/**
 * The value `id` has in a settings file's chunk for `target` on `model`,
 * decoded with the same codec as a device read (F18): the stored value at
 * the setting's address (an x axis flattened onto the ID), or for a source
 * pair the values at both halves' addresses, decoded together as its read
 * decodes them. A missing value, a stored type unlike the setting's, or a
 * value the codec refuses is `invalid_input`: nothing is defaulted or taken
 * from elsewhere.
 */
export function decodeFileSetting<A extends ReadArgs>(chunk: UrxfChunk, model: string, ...[id, target]: A): Value<A[0]> {
  if (!Object.hasOwn(settingDefinitions, id)) {
    throw new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null });
  }
  const handler = settingHandlers[id] as unknown as ReadHandler<A[0]>;
  const one = handler.locate?.(model, target as Target<A[0]>);
  const located =
    one === undefined ? handler.locateAll?.(model, target as Target<A[0]>) : { at: [one.at], text: one.text, decode: ([raw]: readonly string[]) => one.decode(raw as string) };
  if (located === undefined) {
    throw new OperationFailureError({ code: "unsupported_operation", phase: "preparation", progress: null });
  }
  const stored = located.at.map((at) => urxfValue(chunk, at.paramId, Number(at.x), Number(at.y)));
  const value = stored.every((each) => typeof each === (located.text ? "string" : "number")) ? located.decode(stored.map((each) => `${each as string | number}`)) : undefined;
  if (value === undefined) {
    throw new OperationFailureError({ code: "invalid_input", phase: "preparation", progress: null });
  }
  return value;
}

