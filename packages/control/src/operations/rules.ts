// Handlers built from a setting definition's value rule (K35 metadata): the
// checks and conversions come from the rule, not a restatement of it. Each
// handler reads its one resolved address once, and writes it once, or each
// required instance once in order where one write does not move its partner
// (F03-G, O11).

import { channelIndex, MONO_CHANNELS, STEREO_CHANNELS } from "../catalog/channels.js";
import { NAME_MAX_CODE_POINTS } from "../catalog/channels.js";
import { isModel } from "../catalog/models.js";
import { decodeInteger, decodeSwitch, encodeSwitch, nearestStopIndexExact, planOnGridExact } from "../catalog/codecs.js";
import {
  add,
  compare,
  constant,
  divide,
  integer,
  integerOf,
  multiply,
  canonicalRequest,
  numericRequest,
  present,
  type Exact,
} from "../catalog/decimal.js";
import type { I64Text } from "../catalog/i64.js";
import type {
  BusSettingRule,
  ChannelBandSettingRule,
  ChannelSettingRule,
  BusBandSettingRule,
  BusSideSettingRule,
  DeviceSettingRule,
  OutputSettingRule,
  OutputSideSettingRule,
  TrackSettingRule,
  InputSettingRule,
  SourceSettingRule,
  ChannelSideSettingRule,
  PairSettingRule,
  ContextStopsRule,
  FxEffectRule,
  FxParameterRule,
  InsertParameterRule,
  GeqGainRule,
  GridRule,
  PortChoiceRule,
  SendSettingRule,
  StopsRule,
  WriteGate,
  TextIndexRule,
  ValueRule,
} from "../catalog/rules.js";
import type { OperationContext } from "./context.js";
import { OperationFailureError } from "./failure.js";
import type { AffectedConditions, CompositeStep, DryRunPlan, InsertHolderMark, Reading, UnverifiedCondition, VerifiedPlan, WritePlan, WriteResult } from "./results.js";
import {
  type HeldTurn,
  address,
  modelOf,
  readDecoded,
  readName,
  readRawValue,
  readTextDecoded,
  refuse,
  targetOf,
  checkedStored,
  eachComponent,
  exclusive,
  holdsTurn,
  keyOf,
  readStored,
  stepFailure,
  writeRaw,
  writeStoredAt,
  writeText,
} from "./setting-io.js";
import type { ParameterAddress } from "./transport.js";

/**
 * A value's wire form both ways; `text` marks a string parameter. A plan is
 * undefined for an invalid value and "unsupported" for a known value the
 * model lacks.
 */
export interface Codec {
  readonly text: boolean;
  /** A display name, read through the name-specific read. */
  readonly name?: true;
  decode(raw: string): unknown;
  plan(value: unknown): { planned: unknown; raw: string } | "unsupported" | undefined;
}

/** A switch's plan: a boolean, sent as raw 1 / 0. */
export function planSwitch(value: unknown): { planned: boolean; raw: I64Text } | undefined {
  return typeof value === "boolean" ? { planned: value, raw: encodeSwitch(value) } : undefined;
}

/** Whether `name` is writable (F03-K): at most `maxCodePoints` Unicode scalar values, no C0/C1 controls. */
export function writableName(name: unknown, maxCodePoints: number = NAME_MAX_CODE_POINTS): name is string {
  if (typeof name !== "string") {
    return false;
  }
  const points = Array.from(name);
  if (points.length > maxCodePoints) {
    return false;
  }
  return points.every((point) => {
    const code = point.codePointAt(0) as number;
    const surrogate = code >= 0xd800 && code <= 0xdfff;
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    return !surrogate && !control;
  });
}

/**
 * Raw text of a planned value on a wire of `scale` raw units per public unit,
 * plus `offset`. A planned grid value or stop is a whole number of raw units.
 */
function rawOf(planned: Exact, scale: number, offset = 0): I64Text {
  const raw = integerOf(add(multiply(planned, constant(scale)), integer(BigInt(offset))));
  if (raw === undefined) {
    throw new RangeError("a planned value is not a whole number of raw units");
  }
  return `${raw}`;
}

function gridCodec(rule: GridRule): Codec {
  const offset = rule.offset ?? 0;
  // Write steps per public unit: the step, or the wire resolution.
  const perUnit = rule.step === undefined ? constant(rule.scale) : divide(integer(1n), constant(rule.step));
  return {
    text: false,
    decode: (raw) => {
      const value = decodeInteger(raw, Math.round(rule.min * rule.scale) + offset, Math.round(rule.max * rule.scale) + offset);
      return value === undefined ? undefined : (value - offset) / rule.scale;
    },
    plan: (value) => {
      const request = numericRequest(value);
      const planned = request === undefined ? undefined : planOnGridExact(request.exact, constant(rule.min), constant(rule.max), perUnit);
      return request === undefined || planned === undefined
        ? undefined
        : { planned: present(planned, request.decimal), raw: rawOf(planned, rule.scale, offset) };
    },
  };
}

function stopsCodec(rule: StopsRule): Codec {
  const first = rule.stops[0] as number;
  const last = rule.stops[rule.stops.length - 1] as number;
  const ordinal = rule.ordinal;
  return {
    text: false,
    decode: (raw) => {
      if (ordinal !== undefined) {
        // The raw is the stop's index: each valid raw names exactly one stop.
        const index = decodeInteger(raw, ordinal, ordinal + rule.stops.length - 1);
        return index === undefined ? undefined : (rule.stops[index - ordinal] as number) / rule.scale;
      }
      // Decoded without snapping to a stop.
      const value = decodeInteger(raw, rule.read?.min ?? first, rule.read?.max ?? last);
      return value === undefined ? undefined : value / rule.scale;
    },
    plan: (value) => {
      const request = numericRequest(value);
      const scale = constant(rule.scale);
      const min = rule.write === undefined ? divide(constant(first), scale) : constant(rule.write.min);
      const max = rule.write === undefined ? divide(constant(last), scale) : constant(rule.write.max);
      if (request === undefined || compare(request.exact, min) < 0 || compare(request.exact, max) > 0) {
        return undefined;
      }
      const index = nearestStopIndexExact(rule.stops, rule.scale, request.exact);
      const stop = rule.stops[index] as number;
      return { planned: present(divide(constant(stop), scale), request.decimal), raw: `${ordinal === undefined ? stop : index + ordinal}` };
    },
  };
}

function textIndexCodec(rule: TextIndexRule): Codec {
  return {
    text: true,
    decode: (text) => {
      if (text.length !== rule.digits || !/^[0-9]+$/.test(text)) {
        return undefined;
      }
      const value = Number(text);
      return value >= rule.min && value <= rule.max ? value : undefined;
    },
    // Selectors: fractions are refused, not rounded.
    plan: (value) => {
      const request = numericRequest(value);
      const index = request === undefined ? undefined : integerOf(request.exact);
      return request === undefined || index === undefined || index < BigInt(rule.min) || index > BigInt(rule.max)
        ? undefined
        : { planned: present(request.exact, request.decimal), raw: `${index}`.padStart(rule.digits, "0") };
    },
  };
}

const PORT_TAG = 0x80000000n;
const U32_MAX = 0xffffffffn;

function portChoiceCodec(rule: PortChoiceRule, model: string): Codec {
  const choices = Object.hasOwn(rule.byModel, model) ? (rule.byModel[model] ?? []) : [];
  return {
    text: false,
    decode: (raw) => {
      // An unsigned 32-bit integer first, then the exact sentinel, then the tag bit.
      if (!/^(0|[1-9][0-9]*)$/.test(raw) || BigInt(raw) > U32_MAX) {
        return undefined;
      }
      if (raw === rule.none.raw) {
        return rule.none.value;
      }
      const value = BigInt(raw);
      const id = Number(value & PORT_TAG ? value - PORT_TAG : value);
      return choices.find((choice) => choice.id === id)?.token;
    },
    plan: (value) => {
      const writable = (token: string) => rule.writes === undefined || rule.writes.includes(token);
      if (value === rule.none.value) {
        return writable(value) ? { planned: value, raw: rule.none.raw } : "unsupported";
      }
      const choice = choices.find((each) => each.token === value);
      if (choice !== undefined && writable(choice.token)) {
        return { planned: value, raw: `${rule.tagged === true ? BigInt(choice.id) + PORT_TAG : choice.id}` };
      }
      return rule.known.includes(value as string) ? "unsupported" : undefined;
    },
  };
}

/** The codec of `rule` on `model` (a port choice, a selector's model-listed choices and the LCD selection depend on the model). */
export function codecOf(rule: ValueRule, model = ""): Codec {
  switch (rule.kind) {
    case "flag":
      return {
        text: false,
        decode: (raw) => (/^(0|-?[1-9][0-9]*)$/.test(raw) ? raw !== "0" : undefined),
        plan: () => undefined,
      };
    case "numeric-set":
      return {
        text: false,
        decode: (raw) => {
          const value = /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : undefined;
          return value !== undefined && rule.values.includes(value) ? value : undefined;
        },
        // Exact membership: no rounding to the nearest member.
        plan: (value) => {
          const request = numericRequest(value);
          const member = request === undefined ? undefined : rule.values.find((each) => compare(constant(each), request.exact) === 0);
          return request === undefined || member === undefined ? undefined : { planned: present(request.exact, request.decimal), raw: `${member}` };
        },
      };
    case "selector": {
      // A choice listing models exists on those models only: elsewhere it reads as invalid and writes as unsupported.
      const choices = rule.choices.filter((choice) => choice.models === undefined || choice.models.includes(model));
      // The published known list decides unsupported against invalid, as a catalog reader decides it.
      const known = rule.known;
      return {
        text: false,
        decode: (raw) => (raw === rule.none?.raw ? rule.none.value : choices.find((choice) => choice.raw === raw)?.token),
        plan: (value) => {
          if (rule.none !== undefined && value === rule.none.value) {
            return { planned: value, raw: rule.none.raw };
          }
          const choice = choices.find((each) => each.token === value);
          if (choice !== undefined) {
            return { planned: value, raw: choice.raw };
          }
          return known.includes(value as string) ? "unsupported" : undefined;
        },
      };
    }
    case "stereo-selection": {
      // The model's mono and fixed stereo channels in position order, by channel number (C12).
      const mono = isModel(model) ? MONO_CHANNELS[model] : [];
      const stereo = isModel(model) ? STEREO_CHANNELS[model] : [];
      return {
        text: false,
        decode: (raw) => {
          // An integer in the packed domain, compared as read: no signed reinterpretation or bit masking.
          if (!/^(0|[1-9][0-9]*)$/.test(raw) || Number(raw) > rule.max) {
            return undefined;
          }
          const bus = rule.buses.find((each) => each.raw === raw);
          if (bus !== undefined) {
            return bus.token;
          }
          const monoChannel = mono[Number(raw) - rule.monoBase];
          if (Number(raw) >= rule.monoBase && monoChannel !== undefined) {
            return `channel-${monoChannel}`;
          }
          const index = Number(raw) - rule.base;
          const channel = index >= 0 && index < 2 * stereo.length ? stereo[Math.floor(index / 2)] : undefined;
          return channel === undefined ? rule.unmapped : `channel-${channel}-${index % 2 === 0 ? "left" : "right"}`;
        },
        plan: (value) => {
          const bus = rule.buses.find((each) => each.token === value);
          if (bus !== undefined) {
            return { planned: value, raw: bus.raw };
          }
          const match = typeof value === "string" ? /^channel-([1-9][0-9]*)(?:-(left|right))?$/.exec(value) : null;
          const channel = match === null || !isModel(model) ? undefined : channelIndex(model, Number(match[1]));
          // A channel number the model lacks (a second member of a stereo channel included) is invalid, and so is a
          // side on a mono channel or a fixed stereo channel without one.
          if (match === null || channel === undefined || (channel.kind === "stereo") !== (match[2] !== undefined)) {
            return undefined;
          }
          if (channel.kind === "mono") {
            return { planned: value, raw: `${rule.monoBase + mono.indexOf(Number(match[1]))}` };
          }
          return { planned: value, raw: `${rule.base + 2 * channel.index + (match[2] === "right" ? 1 : 0)}` };
        },
      };
    }
    case "name":
      return {
        text: true,
        name: true,
        decode: () => undefined,
        // Validated, never transformed: no trimming, normalization or deletion.
        plan: (value) => (writableName(value, rule.maxCodePoints) ? { planned: value, raw: value } : undefined),
      };
    case "port-choice":
      return portChoiceCodec(rule, model);
    case "switch": {
      if (rule.on !== "0") {
        return { text: false, decode: decodeSwitch, plan: planSwitch };
      }
      // Inverted polarity: raw 0 means on.
      return {
        text: false,
        decode: (raw) => (raw === "0" ? true : raw === "1" ? false : undefined),
        plan: (value) => (typeof value === "boolean" ? { planned: value, raw: value ? "0" : "1" } : undefined),
      };
    }
    case "choice":
      return {
        text: false,
        decode: (raw) => {
          const index = decodeInteger(raw, 0, rule.choices.length - 1);
          return index === undefined ? undefined : rule.choices[index];
        },
        plan: (value) => {
          const index = rule.choices.indexOf(value as string);
          return index < 0 ? undefined : { planned: value, raw: `${index}` };
        },
      };
    case "text-index":
      return textIndexCodec(rule);
    case "grid":
    case "stops": {
      const finite = rule.kind === "grid" ? gridCodec(rule) : stopsCodec(rule);
      const sentinel = rule.sentinel;
      if (sentinel === undefined) {
        return finite;
      }
      // Only the exact sentinel raw and value: nothing near them is an alias.
      return {
        text: false,
        decode: (raw) => (raw === sentinel.raw || sentinel.reads?.includes(raw) === true ? sentinel.value : finite.decode(raw)),
        plan: (value) => (value === sentinel.value ? { planned: value, raw: sentinel.raw } : finite.plan(value)),
      };
    }
  }
}

/**
 * A dry run in both call forms (O13): with no `affected` nothing is
 * unverified and the planned value is set; with it, the conditions earlier
 * unsent writes can change. The set is copied at the call, so a caller's
 * later change cannot alter a dry run already started.
 */
export interface DryRun<V> {
  (context: OperationContext, target: unknown, requested: V): Promise<VerifiedPlan<V>>;
  (context: OperationContext, target: unknown, requested: V, affected: AffectedConditions): Promise<DryRunPlan<V>>;
}

function dryRunOf<V>(run: (context: OperationContext, target: unknown, requested: V, affected: AffectedConditions) => Promise<DryRunPlan<V>>): DryRun<V> {
  // With no affected condition a plan is never left null, so the first form's type holds.
  return ((context: OperationContext, target: unknown, requested: V, affected?: AffectedConditions) =>
    run(context, target, requested, new Set(affected ?? []))) as DryRun<V>;
}

/** A read-only setting's handler (a known setting without a write): no plan, write, validation, dry run or component write. */
export function readOnly<
  H extends {
    plan?: unknown;
    write?: unknown;
    validate?: unknown;
    dryRun?: unknown;
    writeAddresses?: unknown;
    storedAddresses?: unknown;
    readStored?: unknown;
    writeStored?: unknown;
    writeComponents?: unknown;
    writeComponent?: unknown;
    writeComponentHeld?: unknown;
  },
>(handler: H) {
  const {
    plan: _plan,
    write: _write,
    validate: _validate,
    dryRun: _dryRun,
    writeAddresses: _writeAddresses,
    storedAddresses: _storedAddresses,
    readStored: _readStored,
    writeStored: _writeStored,
    writeComponents: _writeComponents,
    writeComponent: _writeComponent,
    writeComponentHeld: _writeComponentHeld,
    ...rest
  } = handler;
  return rest;
}

/** A handler for the address and codec `resolve` gives a target, for a read or a write. */
/** Whether `gate` binds the write on `model`. */
function writesOn(gate: WriteGate, model: string): boolean {
  return gate === true || (Array.isArray(gate) && gate.includes(model));
}

/**
 * A resolved address: the one read, its codec and, where one write of it does
 * not move its partner, every address a write sends to in order (F03-G's
 * measured exception, `at` first).
 */
export interface Resolved {
  readonly at: ParameterAddress;
  readonly codec: Codec;
  readonly writes?: readonly ParameterAddress[];
}

/** The O11 component of each of `count` required instance writes: none for one write. */
export function instanceComponents(count: number): readonly string[] {
  return count < 2 ? [] : Array.from({ length: count }, (_, index) => `instance-${index + 1}`);
}

/** The steps of a write of more than one required instance, each unsent, with the public value (O11). */
function instanceSteps(count: number, requested: unknown, planned: unknown): CompositeStep[] {
  return instanceComponents(count).map((component) => ({ component, requested: String(requested), planned: String(planned), outcome: "not_sent" as const }));
}

function handler<V, I = V>(resolve: (model: string, target: unknown, write: boolean) => Resolved) {
  /** The addresses a write sends to, in order. */
  const sends = (resolved: Resolved) => resolved.writes ?? [resolved.at];
  const planned = (model: string, target: unknown, given: I) => {
    // Read once: the check, the plan and the report all come from this copy.
    const requested = canonicalRequest(given);
    const resolved = resolve(model, target, true);
    const result = resolved.codec.plan(requested);
    if (result === "unsupported") {
      return refuse("unsupported_operation");
    }
    return result === undefined
      ? refuse("invalid_input")
      : { ...resolved, sends: sends(resolved), raw: result.raw as I64Text, requested, planned: result.planned as I };
  };
  /** The one write of `raw` to `at`, reported with `plan`. */
  const send = <P>(context: OperationContext, codec: Codec, at: ParameterAddress, raw: I64Text, plan: WritePlan<P>) =>
    codec.text ? writeText(context, at, raw, plan) : writeRaw(context, at, raw, plan);
  /**
   * The queue the operations over a setting's required instances take their
   * turn in: every instance's address, so no write, stored read or write back
   * of them starts between another's instances. The addresses, the values and
   * the plan are taken when the operation is called.
   */
  const instancesKey = (addresses: readonly ParameterAddress[]): string => addresses.map(keyOf).join("|");
  /** The instances a write of `target` sends to, or none where the write refuses it; no traffic. */
  const writtenInstances = (model: string, target: unknown): readonly ParameterAddress[] => {
    try {
      return sends(resolve(model, target, true));
    } catch {
      return [];
    }
  };
  return {
    /** The target's read resolution without traffic: its refusal, if any. */
    check(model: string, target: unknown): void {
      resolve(model, target, false);
    },
    /** The addresses a write sends to, in order, after the write's own target resolution (its gates included); no traffic. */
    writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
      return sends(resolve(model, target, true));
    },
    /** Those addresses with the kind of value stored there: a name, a string or a number; no traffic. */
    storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
      const resolved = resolve(model, target, true);
      return sends(resolved).map((at) => ({ at, kind: storedKindOf(resolved.codec) }));
    },
    /**
     * The O11 components of a write, one per required instance where it
     * sends more than one; none for one write. No traffic.
     */
    writeComponents(model: string, target: unknown): readonly string[] {
      return instanceComponents(sends(resolve(model, target, true)).length);
    },
    /** The values stored there as the unit returns them, after the write's own target resolution: one read each, in order, failing whole. */
    async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
      const resolved = resolve(context.model, target, true);
      const addresses = sends(resolved);
      if (addresses.length < 2) {
        return Object.freeze([await readStored(context, resolved.at, storedKindOf(resolved.codec))]);
      }
      // One read per required instance, as a composite read (O12): a failed one names its instance.
      return exclusive(context, instancesKey(addresses), async () => {
        const stored: StoredValue[] = [];
        await eachComponent(context, instanceComponents(addresses.length), async (index) => {
          stored.push(await readStored(context, addresses[index] as ParameterAddress, storedKindOf(resolved.codec)));
        });
        return Object.freeze(stored);
      });
    },
    /**
     * `stored`, checked and copied before any request, written back there as
     * given, in order, with no plan: one write, or one O11 step per required
     * instance, kept and reported as `write` does.
     */
    async writeStored(context: OperationContext, target: unknown, given: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const resolved = resolve(context.model, target, true);
      const addresses = sends(resolved);
      const stored = checkedStored(
        addresses.map((at) => ({ at, kind: storedKindOf(resolved.codec) })),
        given,
      );
      if (addresses.length < 2) {
        return writeStoredAt(context, resolved.at, stored);
      }
      return exclusive(context, instancesKey(addresses), async () => {
        const steps: CompositeStep[] = instanceComponents(addresses.length).map((component, index) => {
          const value = (stored[index] as StoredValue).value;
          return { component, requested: value, planned: value, outcome: "not_sent" };
        });
        for (const [index, at] of addresses.entries()) {
          try {
            await writeStoredAt(context, at, stored, index);
            steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
          } catch (error) {
            throw stepFailure(error, steps, index, { requested: stored, planned: stored });
          }
        }
        return { requested: stored, planned: stored, outcome: "accepted", steps };
      });
    },
    /**
     * The read address and decoder without traffic, for a stored value (a
     * settings file): a name decodes from its text, others from the raw.
     */
    locate(model: string, target: unknown): { at: ParameterAddress; text: boolean; decode: (raw: string) => V | undefined } {
      const { at, codec } = resolve(model, target, false);
      if (codec.name === true) {
        return { at, text: true, decode: (text) => ({ kind: "text", text }) as V };
      }
      return { at, text: codec.text, decode: (raw) => codec.decode(raw) as V | undefined };
    },
    /**
     * The decoding of a stored value as a notification carries it, as the
     * read decodes it, without traffic: a name's text as received, or its
     * numeric preset index; another setting's value only of the kind its
     * read takes.
     */
    decoder(model: string, target: unknown): (stored: StoredValue) => V | undefined {
      const { codec } = resolve(model, target, false);
      if (codec.name === true) {
        return (stored) => (stored.kind === "text" ? { kind: "text", text: stored.value } : { kind: "preset", presetIndex: stored.value }) as V;
      }
      return (stored) => (stored.kind === (codec.text ? "text" : "numeric") ? (codec.decode(stored.value) as V | undefined) : undefined);
    },
    read(context: OperationContext, target: unknown): Promise<Reading<V>> {
      const { at, codec } = resolve(context.model, target, false);
      const readOnce = (): Promise<Reading<V>> => {
        if (codec.name === true) {
          return readName(context, at) as Promise<Reading<V>>;
        }
        const decode = (raw: string) => codec.decode(raw) as V | undefined;
        return codec.text ? readTextDecoded(context, at, decode) : readDecoded(context, at, decode);
      };
      // A setting written at several instances is read in its turn, so a read called after a write does not
      // overtake it. Its one read is unchanged; a target the write refuses is read at once, as before.
      const instances = writtenInstances(context.model, target);
      return instances.length < 2 ? readOnce() : exclusive(context, instancesKey(instances), readOnce);
    },
    plan(model: string, target: unknown, requested: I): WritePlan<I> {
      const { requested: r, planned: p, sends: addresses } = planned(model, target, requested);
      return addresses.length < 2 ? { requested: r, planned: p } : { requested: r, planned: p, steps: instanceSteps(addresses.length, r, p) };
    },
    /** One write, or each required instance in order as O11 steps: the accepted kept, the failed one reported, the rest unsent. */
    async write(context: OperationContext, target: unknown, requested: I): Promise<WriteResult<I>> {
      const { codec, raw, requested: r, planned: p, sends: addresses } = planned(context.model, target, requested);
      const plan = { requested: r, planned: p };
      if (addresses.length < 2) {
        return send(context, codec, addresses[0] as ParameterAddress, raw, plan);
      }
      return exclusive(context, instancesKey(addresses), async () => {
        const steps = instanceSteps(addresses.length, r, p);
        for (const [index, at] of addresses.entries()) {
          try {
            await send(context, codec, at, raw, plan);
            steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
          } catch (error) {
            throw stepFailure(error, steps, index, plan);
          }
        }
        return { ...plan, outcome: "accepted", steps } as WriteResult<I>;
      });
    },
    /** The one write of the required instance `component` names (a CURRENT step, O11); a component the write lacks is invalid. */
    writeComponent(context: OperationContext, target: unknown, requested: I, component: string): Promise<WriteResult<I>> {
      const { codec, raw, requested: r, planned: p, sends: addresses } = planned(context.model, target, requested);
      const at = addresses[instanceComponents(addresses.length).indexOf(component)];
      // One request, in the setting's turn like any other operation on it.
      return at === undefined ? refuse("invalid_input") : exclusive(context, instancesKey(addresses), () => send(context, codec, at, raw, { requested: r, planned: p }));
    },
    /**
     * The same one request sent under `turn`, the setting's turn a CURRENT
     * import holds across its instance steps (`holdTurn`), with no turn of
     * its own; a turn not held under this setting's instances is refused.
     */
    writeComponentHeld(turn: HeldTurn, context: OperationContext, target: unknown, requested: I, component: string): Promise<WriteResult<I>> {
      const { codec, raw, requested: r, planned: p, sends: addresses } = planned(context.model, target, requested);
      const at = addresses[instanceComponents(addresses.length).indexOf(component)];
      if (at === undefined || !holdsTurn(turn, instancesKey(addresses))) return refuse("invalid_input");
      return send(context, codec, at, raw, { requested: r, planned: p });
    },
  };
}

/**
 * The channel a target names, its side key taken only as undefined; a kind
 * without an ID (`ids`) lacks the setting.
 */
function channelAddress(
  model: string,
  own: { channel?: unknown; side?: unknown },
  ids: { readonly mono?: number; readonly stereo?: number } | undefined,
): ParameterAddress {
  const channel = channelIndex(modelOf(model), own.channel) ?? refuse("invalid_input");
  if (own.side !== undefined) {
    return refuse("invalid_input");
  }
  const paramId = ids?.[channel.kind];
  return paramId === undefined ? refuse("unsupported_operation") : address(paramId, channel.index);
}

/** A whole-channel setting whose handler is built from `rule`; `V` is its catalog value type. */
export function ruleSetting<V, I = V>(rule: ChannelSettingRule) {
  const value = rule.value;
  return handler<V, I>((model, target) => {
    const own = targetOf<{ channel?: unknown; side?: unknown }>(target, ["channel", "side"]);
    const at = channelAddress(model, own, rule.address);
    if (value.kind !== "by-kind") {
      return { at, codec: codecOf(value, model) };
    }
    const kind = channelIndex(modelOf(model), own.channel)?.kind;
    const each = kind === undefined ? undefined : value.rules[kind];
    return each === undefined ? refuse("unsupported_operation") : { at, codec: codecOf(each, model) };
  });
}

/**
 * Each band's codec. For per-band rules, a choice another band takes (a
 * known filter type on the wrong band) plans as unsupported, apart from an
 * unknown name, which stays invalid.
 */
function bandCodecs(value: ChannelBandSettingRule["value"], bands: readonly string[]): Map<string, Codec> {
  if (value.kind !== "by-band") {
    return new Map(bands.map((band) => [band, codecOf(value)]));
  }
  const rules = Object.entries(value.rules).flatMap(([band, each]) => (each === undefined ? [] : [[band, each] as const]));
  const siblings = new Set(rules.flatMap(([, each]) => (each.kind === "choice" ? each.choices : [])));
  return new Map(
    rules.map(([band, each]) => {
      const codec = codecOf(each);
      return [
        band,
        {
          ...codec,
          plan: (requested: unknown) => {
            const planned = codec.plan(requested);
            return planned === undefined && typeof requested === "string" && siblings.has(requested) ? "unsupported" : planned;
          },
        },
      ] as const;
    }),
  );
}

/**
 * A band setting whose handler is built from `rule`: the target names a
 * channel and exactly one band, and takes no side.
 */
export function bandRuleSetting<V>(rule: ChannelBandSettingRule) {
  const value = rule.value;
  const codecs = bandCodecs(value, rule.bands);
  return handler<V>((model, target) => {
    const own = targetOf<{ channel?: unknown; band?: unknown; side?: unknown }>(target, ["channel", "band", "side"]);
    if (typeof own.band !== "string" || !rule.bands.includes(own.band)) {
      return refuse("invalid_input");
    }
    const codec = codecs.get(own.band);
    // A band without the setting (no address or no value rule) lacks it.
    const ids = codec === undefined || !Object.hasOwn(rule.address, own.band) ? undefined : rule.address[own.band];
    return { at: channelAddress(model, own, ids), codec: codec as Codec };
  });
}

const SEND_SOURCE = /^(channel|fx)-([1-9][0-9]*)$/;
const SEND_DESTINATION = /^(mix|fx)-([12])$/;

/**
 * A send setting whose handler is built from `rule`: the target names one
 * send by its source and destination token, and takes nothing else. A known
 * pair or channel the model or field lacks is unsupported; so is a write
 * where the route's write is not selected.
 */
export function sendRuleSetting<V>(rule: SendSettingRule) {
  const codec = codecOf(rule.value);
  return handler<V>((model, target, write) => {
    const own = targetOf<{ source?: unknown; destination?: unknown }>(target, ["source", "destination"]);
    const known = modelOf(model);
    if (
      typeof own.source !== "string" ||
      typeof own.destination !== "string" ||
      !rule.knownSources.includes(own.source) ||
      !rule.knownDestinations.includes(own.destination)
    ) {
      return refuse("invalid_input");
    }
    const source = SEND_SOURCE.exec(own.source);
    const destination = SEND_DESTINATION.exec(own.destination);
    if (source === null || destination === null) {
      // A known bus token that is not a send source or destination.
      return refuse("unsupported_operation");
    }
    let from: "mono" | "stereo" | "fx";
    let y: number;
    if (source[1] === "channel") {
      const channel = channelIndex(known, Number(source[2])) ?? refuse("unsupported_operation");
      from = channel.kind;
      y = channel.index;
    } else {
      from = "fx";
      y = Number(source[2]) - 1;
    }
    const to = destination[1] as "mix" | "fx";
    const route = rule.routes.find((each) => each.from === from && each.to === to) ?? refuse("unsupported_operation");
    const number = Number(destination[2]);
    if (write && !writesOn(route.write, model)) {
      return refuse("unsupported_operation");
    }
    return { at: address(route.base + route.stride * (number - 1), y), codec };
  });
}

/** A bus setting whose handler is built from `rule`: the target names one bus token and nothing else. */
export function busRuleSetting<V, I = V>(rule: BusSettingRule) {
  const shared = codecOf(rule.value);
  const perBus = new Map(
    Object.entries(rule.address).flatMap(([bus, entry]) => (entry?.value === undefined ? [] : [[bus, codecOf(entry.value)] as const])),
  );
  return handler<V, I>((model, target, write) => {
    modelOf(model);
    // A side key is taken only as undefined, as for the band targets.
    const own = targetOf<{ bus?: unknown; side?: unknown }>(target, ["bus", "side"]);
    if (own.side !== undefined || typeof own.bus !== "string" || !rule.known.includes(own.bus)) {
      return refuse("invalid_input");
    }
    const at = Object.hasOwn(rule.address, own.bus) ? rule.address[own.bus] : undefined;
    if (at === undefined || (write && !writesOn(at.write, model))) {
      return refuse("unsupported_operation");
    }
    const value = at.value ?? rule.value;
    const codec = value.kind === "port-choice" ? codecOf(value, model) : (perBus.get(own.bus) ?? shared);
    // A required instance list writes each in order (F03-G); the read stays at the representative.
    return at.writes === undefined
      ? { at: address(at.paramId, at.y), codec }
      : { at: address(at.paramId, at.y), codec, writes: at.writes.map((y) => address(at.paramId, y)) };
  });
}

/** A stop table in units of 1 / scale, raw = index (a context-stops rule's chosen table). */
/**
 * The value a setting at a target is taken to hold, in the form its write
 * takes (a number as `{ decimal }`), for a decoding that depends on it;
 * undefined where it is not known.
 */
export type HeldValue = (id: string, target: object) => unknown;

/** A stored value as a notification of its address carries it: a numeric one as I64 text, or a text one. */
export interface StoredValue {
  readonly kind: "numeric" | "text";
  readonly value: string;
}

/**
 * The kind of value an address a write sends to stores, as the unit returns
 * it: a number, a string, or a name (its text, or a numeric preset index).
 */
export type StoredKind = "numeric" | "text" | "name";

/** An address a write sends to, with the kind of value stored there. */
export interface StoredAddress {
  readonly at: ParameterAddress;
  readonly kind: StoredKind;
}

/** The kind of value a codec's address stores. */
export function storedKindOf(codec: Codec): StoredKind {
  return codec.name === true ? "name" : codec.text ? "text" : "numeric";
}

function contextCodec(rule: ContextStopsRule, stops: readonly number[]): Codec {
  return stopsCodec({ kind: "stops", unit: rule.unit, stops, scale: rule.scale, ordinal: 0 });
}

/** A failure with no progress, raised by a prerequisite check. */
function failed(code: "precondition_failed" | "invalid_response"): never {
  throw new OperationFailureError({ code, phase: code === "invalid_response" ? "response" : "preparation", progress: null });
}

/**
 * An FX-return parameter (F06-F): static checks first (bus, effect, parameter,
 * value or the type-wide envelope), then one read of the bus's selector, which
 * must equal the expected effect, then a Room Size read where the value needs
 * that context, then the one parameter request. Nothing is cached between
 * calls; no other FX bus's selector is read.
 */
export function fxParameterSetting<V>(rule: FxParameterRule) {
  const resolve = (model: string, target: unknown) => {
    modelOf(model);
    const own = targetOf<{ bus?: unknown; effect?: unknown; parameter?: unknown }>(target, ["bus", "effect", "parameter"]);
    const { bus, effect, parameter } = own;
    if (typeof bus !== "string" || !rule.knownBuses.includes(bus) || typeof effect !== "string" || typeof parameter !== "string") {
      return refuse("invalid_input");
    }
    const effectRule = Object.hasOwn(rule.effects, effect) ? rule.effects[effect] : undefined;
    if (effectRule === undefined || !rule.knownParameters.includes(parameter)) {
      return refuse("invalid_input");
    }
    const at = Object.hasOwn(rule.buses, bus) ? rule.buses[bus] : undefined;
    const selector = Object.hasOwn(effectRule.selector, bus) ? effectRule.selector[bus] : undefined;
    const field = Object.hasOwn(effectRule.parameters, parameter) ? effectRule.parameters[parameter] : undefined;
    if (at === undefined || selector === undefined || field === undefined) {
      // A known bus, effect or parameter that this combination lacks.
      return refuse("unsupported_operation");
    }
    return { bus, at, selector, field, effect };
  };
  /** The static plan check: the value, or for a context value its type-wide envelope. */
  const staticCheck = (field: { value: ValueRule | ContextStopsRule }, effect: string, value: unknown) => {
    if (field.value.kind === "context-stops") {
      const envelope = field.value.envelope[effect];
      const request = numericRequest(value);
      if (
        request === undefined ||
        envelope === undefined ||
        compare(request.exact, constant(envelope.min)) < 0 ||
        compare(request.exact, constant(envelope.max)) > 0
      ) {
        return refuse("invalid_input");
      }
      return undefined;
    }
    const planned = codecOf(field.value).plan(value);
    return planned === undefined || planned === "unsupported" ? refuse("invalid_input") : planned;
  };
  /**
   * The prerequisite reads; the codec for the leaf. With `affected` (a dry
   * run after unsent writes, O13), an affected selector match or Room Size
   * conversion is reported in `unverified` instead of refused, and the leaf's
   * codec is null where its conversion is unverified.
   */
  const prepare = async (
    context: OperationContext,
    resolved: ReturnType<typeof resolve>,
    affected: AffectedConditions = new Set(),
    unverified: UnverifiedCondition[] = [],
  ): Promise<Codec | null> => {
    const { raw } = await readRawValue(context, address(resolved.at.selector, 0));
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
      return failed("invalid_response");
    }
    const offered = Object.values(rule.effects).flatMap((each) => {
      const own = each?.selector[resolved.bus];
      return own === undefined ? [] : [own];
    });
    if (!offered.includes(raw)) {
      return failed("invalid_response");
    }
    const typeAffected = affected.has("fx_type_matches");
    if (typeAffected) {
      unverified.push("fx_type_matches");
    }
    const matches = raw === resolved.selector;
    if (!matches && !typeAffected) {
      return failed("precondition_failed");
    }
    const value = resolved.field.value;
    if (value.kind !== "context-stops") {
      return codecOf(value);
    }
    // The array is read only in the layout the live selector establishes: Room Size is read where the
    // selected type defines the same context slot (every REV-X type), and not interpreted otherwise.
    if (!matches) {
      const observed = Object.entries(rule.effects).find(([, each]) => each?.selector[resolved.bus] === raw)?.[0];
      const observedTables = observed === undefined ? undefined : value.contexts[observed];
      if (observedTables !== undefined) {
        const room = await readRawValue(context, address(resolved.at.array, value.contextSlot));
        if (decodeInteger(room.raw, 0, observedTables.length - 1) === undefined) {
          return failed("invalid_response");
        }
      }
      unverified.push("revx_room_size");
      return null;
    }
    const room = await readRawValue(context, address(resolved.at.array, value.contextSlot));
    const tables = value.contexts[resolved.effect] ?? [];
    const index = decodeInteger(room.raw, 0, tables.length - 1);
    if (index === undefined) {
      return failed("invalid_response");
    }
    if (affected.has("revx_room_size")) {
      unverified.push("revx_room_size");
      return null;
    }
    return contextCodec(value, tables[index] as readonly number[]);
  };
  const leaf = (resolved: ReturnType<typeof resolve>) => address(resolved.at.array, resolved.field.slot);
  const plannedWith = (codec: Codec, requested: V) => {
    const result = codec.plan(requested);
    return result === undefined || result === "unsupported" ? refuse("invalid_input") : result;
  };
  return {
    /** The read's static checks without traffic (bus, effect and parameter): its refusal, if any. */
    check(model: string, target: unknown): void {
      resolve(model, target);
    },
    /** The one address the parameter's write sends to, the FX array's slot, after the same static checks; no traffic. */
    writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
      return [leaf(resolve(model, target))];
    },
    /** That slot, which stores a number; no traffic. */
    storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
      return [{ at: leaf(resolve(model, target)), kind: "numeric" }];
    },
    /** The number stored at the slot, after the read's own selector check (and Room Size read): `read`'s requests, undecoded. */
    async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
      const resolved = resolve(context.model, target);
      await prepare(context, resolved);
      return Object.freeze([await readStored(context, leaf(resolved), "numeric")]);
    },
    /** `stored`, checked and copied before any request, written back to the slot as given after the write's own selector check (and Room Size read): no plan. */
    async writeStored(context: OperationContext, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const resolved = resolve(context.model, target);
      const values = checkedStored([{ at: leaf(resolved), kind: "numeric" }], stored);
      await prepare(context, resolved);
      return writeStoredAt(context, leaf(resolved), values);
    },
    /**
     * The decoding of a stored numeric value at the parameter's slot, as its
     * read decodes it for the effect the target names, after the same static
     * checks; no traffic. A REV-X time decodes by the Room Size `held` gives,
     * the parameter at its context slot; undefined where that is not known.
     */
    decoder(model: string, target: unknown, held: HeldValue): ((stored: StoredValue) => V | undefined) | undefined {
      const resolved = resolve(model, target);
      const value = resolved.field.value;
      if (value.kind !== "context-stops") {
        const codec = codecOf(value);
        return (stored) => (stored.kind === "numeric" ? (codec.decode(stored.value) as V | undefined) : undefined);
      }
      // The Room Size: the effect's parameter at the context slot, of a value of its own (every REV-X type has one).
      const effectRule = rule.effects[resolved.effect] as FxEffectRule;
      const [room, field] = Object.entries(effectRule.parameters).find(([, each]) => each?.slot === value.contextSlot) as [string, { readonly value: ValueRule }];
      const planned = codecOf(field.value).plan(canonicalRequest(held("bus.fx.parameter", { bus: resolved.bus, effect: resolved.effect, parameter: room })));
      // Its tables, one per Room Size (every REV-X type that has the time has them).
      const tables = value.contexts[resolved.effect] as NonNullable<(typeof value.contexts)[string]>;
      const index = typeof planned === "object" ? decodeInteger(planned.raw as string, 0, tables.length - 1) : undefined;
      if (index === undefined) return undefined;
      const codec = contextCodec(value, tables[index] as readonly number[]);
      return (stored) => (stored.kind === "numeric" ? (codec.decode(stored.value) as V | undefined) : undefined);
    },
    async read(context: OperationContext, target: unknown): Promise<Reading<V>> {
      const resolved = resolve(context.model, target);
      const codec = (await prepare(context, resolved)) as Codec;
      return readDecoded(context, leaf(resolved), (raw) => codec.decode(raw) as V | undefined);
    },
    /**
     * No static plan: an FX-return plan needs the live selector (and Room
     * Size), so a connection-free preview refuses it after the static checks;
     * `dryRun` performs those reads.
     */
    plan(model: string, target: unknown, requested: V): WritePlan<V> {
      requested = canonicalRequest(requested);
      const resolved = resolve(model, target);
      staticCheck(resolved.field, resolved.effect, requested);
      return refuse("invalid_input");
    },
    /** The static checks alone: bus, effect, parameter and value or its type-wide envelope. */
    validate(model: string, target: unknown, requested: V): void {
      requested = canonicalRequest(requested);
      const resolved = resolve(model, target);
      staticCheck(resolved.field, resolved.effect, requested);
    },
    dryRun: dryRunOf<V>(async (context, target, requested, affected) => {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target);
      staticCheck(resolved.field, resolved.effect, requested);
      const unverified: UnverifiedCondition[] = [];
      const codec = await prepare(context, resolved, affected, unverified);
      return { requested: canonicalRequest(requested), planned: codec === null ? null : (plannedWith(codec, requested).planned as V), unverified };
    }),
    async write(context: OperationContext, target: unknown, requested: V): Promise<WriteResult<V>> {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target);
      staticCheck(resolved.field, resolved.effect, requested);
      const result = plannedWith((await prepare(context, resolved)) as Codec, requested);
      return writeRaw(context, leaf(resolved), result.raw as I64Text, { requested: canonicalRequest(requested), planned: result.planned as V });
    },
  };
}

/**
 * An Insert-FX effect parameter whose handler is built from `rule` (F06-P-A).
 * Static checks first: the holder, the expected effect, the parameter, its
 * band and the value. Each access then reads the holder's selector, which
 * must equal the effect, and every other holder of the domain in order; a
 * holder of the same engine with another layout stops it. The parameter is
 * then one request at the engine. A failed or malformed selector read stops
 * it with that error.
 */
export function insertParameterSetting<V>(rule: InsertParameterRule) {
  const selector = codecOf(rule.selector);
  const resolve = (model: string, target: unknown) => {
    const known = modelOf(model);
    const keys = rule.holders.kind === "channel" ? ["channel", "effect", "parameter"] : ["bus", "effect", "parameter", "band"];
    const own = targetOf<{ channel?: unknown; bus?: unknown; effect?: unknown; parameter?: unknown; band?: unknown }>(target, keys);
    // The domain's holders in check order, and the target's place among them.
    let holders: ParameterAddress[];
    // Each holder's name, as `insertHolders` names it.
    let names: string[];
    let self: number;
    if (rule.holders.kind === "channel") {
      const channel = channelIndex(known, own.channel) ?? refuse("invalid_input");
      if (channel.kind !== "mono") {
        return refuse("unsupported_operation");
      }
      const selectorId = rule.holders.selector;
      holders = MONO_CHANNELS[known].map((each) => address(selectorId, each - 1));
      names = MONO_CHANNELS[known].map((each) => `input ${each}`);
      self = MONO_CHANNELS[known].indexOf(own.channel as number);
    } else {
      const { known: buses, selectors } = rule.holders;
      if (typeof own.bus !== "string" || !buses.includes(own.bus)) {
        return refuse("invalid_input");
      }
      const order = buses.filter((bus) => Object.hasOwn(selectors, bus) && selectors[bus] !== undefined);
      self = order.indexOf(own.bus);
      if (self < 0) {
        return refuse("unsupported_operation");
      }
      holders = order.map((bus) => {
        const at = selectors[bus] as { paramId: number; y: number };
        return address(at.paramId, at.y);
      });
      names = order.map((bus) => `output ${bus}`);
    }
    if (typeof own.effect !== "string" || !rule.knownEffects.includes(own.effect)) {
      return refuse("invalid_input");
    }
    const effect = Object.hasOwn(rule.effects, own.effect) ? rule.effects[own.effect] : undefined;
    if (effect === undefined) {
      // A known effect this domain does not take.
      return refuse("unsupported_operation");
    }
    if (typeof own.parameter !== "string" || !rule.knownParameters.includes(own.parameter)) {
      return refuse("invalid_input");
    }
    const field = Object.hasOwn(effect.parameters, own.parameter) ? effect.parameters[own.parameter] : undefined;
    if (field === undefined) {
      // A known parameter this effect lacks.
      return refuse("unsupported_operation");
    }
    let slot: number;
    if ("bands" in field) {
      // A band parameter names exactly one band.
      const band = typeof own.band === "string" && rule.bands.includes(own.band) && Object.hasOwn(field.bands, own.band) ? field.bands[own.band] : undefined;
      slot = band ?? refuse("invalid_input");
    } else {
      if (own.band !== undefined) {
        return refuse("invalid_input");
      }
      slot = field.slot;
    }
    return { holders, names, self, token: own.effect, effect, leaf: address(effect.engine, slot), codec: codecOf(field.value) };
  };
  const staticPlan = (resolved: ReturnType<typeof resolve>, value: unknown) => {
    const planned = resolved.codec.plan(value);
    return planned === undefined || planned === "unsupported" ? refuse("invalid_input") : planned;
  };
  /**
   * The selector reads. With `affected` (a dry run after unsent writes, O13),
   * an affected type check, and a conflict at a holder `affected` names as
   * changeable, are reported in `unverified` instead of refused; a conflict
   * at any other holder still stops it. Every read is still made.
   */
  const prepare = async (
    context: OperationContext,
    resolved: ReturnType<typeof resolve>,
    affected: AffectedConditions = new Set(),
    unverified: UnverifiedCondition[] = [],
  ): Promise<void> => {
    const holding = async (at: ParameterAddress) => {
      const token = selector.decode((await readRawValue(context, at)).raw);
      return typeof token === "string" ? token : failed("invalid_response");
    };
    const typeAffected = affected.has("insert_type_matches");
    if (typeAffected) {
      unverified.push("insert_type_matches");
    }
    if ((await holding(resolved.holders[resolved.self] as ParameterAddress)) !== resolved.token && !typeAffected) {
      return failed("precondition_failed");
    }
    const layoutAffected = affected.has("insert_layout_compatible");
    if (layoutAffected) {
      unverified.push("insert_layout_compatible");
    }
    // A holder an earlier write can change: one the set names, or every one of the domain by `*`.
    const domain = resolved.names[resolved.self]?.split(" ")[0];
    const changeable = (index: number) =>
      layoutAffected && (affected.has(`insert-holder ${domain} *` as InsertHolderMark) || affected.has(`insert-holder ${resolved.names[index]}` as InsertHolderMark));
    for (const [index, at] of resolved.holders.entries()) {
      if (index === resolved.self) {
        continue;
      }
      const token = await holding(at);
      // `none` holds no engine; another family's engine is not this one's.
      const other = Object.hasOwn(rule.effects, token) ? rule.effects[token] : undefined;
      if (other !== undefined && other.engine === resolved.effect.engine && other.layout !== resolved.effect.layout && !changeable(index)) {
        return failed("precondition_failed");
      }
    }
  };
  return {
    /** The read's static checks without traffic (holder, effect, parameter and band): its refusal, if any. */
    check(model: string, target: unknown): void {
      resolve(model, target);
    },
    /** The one address the parameter's write sends to, the engine's slot, after the same static checks; no traffic. */
    writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
      return [resolve(model, target).leaf];
    },
    /** That slot, which stores a number; no traffic. */
    storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
      return [{ at: resolve(model, target).leaf, kind: "numeric" }];
    },
    /** The number stored at the engine's slot, after the read's own selector reads: `read`'s requests, undecoded. */
    async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
      const resolved = resolve(context.model, target);
      await prepare(context, resolved);
      return Object.freeze([await readStored(context, resolved.leaf, "numeric")]);
    },
    /** `stored`, checked and copied before any request, written back to the engine's slot as given after the write's own selector reads: no plan. */
    async writeStored(context: OperationContext, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const resolved = resolve(context.model, target);
      const values = checkedStored([{ at: resolved.leaf, kind: "numeric" }], stored);
      await prepare(context, resolved);
      return writeStoredAt(context, resolved.leaf, values);
    },
    /** The decoding of a stored value at the parameter's engine slot, as its read decodes it, after the same static checks; no traffic. */
    decoder(model: string, target: unknown): (stored: StoredValue) => V | undefined {
      const { codec } = resolve(model, target);
      return (stored) => (stored.kind === "numeric" ? (codec.decode(stored.value) as V | undefined) : undefined);
    },
    async read(context: OperationContext, target: unknown): Promise<Reading<V>> {
      const resolved = resolve(context.model, target);
      await prepare(context, resolved);
      return readDecoded(context, resolved.leaf, (raw) => resolved.codec.decode(raw) as V | undefined);
    },
    /**
     * No static plan: the plan needs the live selectors, so a connection-free
     * preview refuses it after the static checks; `dryRun` performs those reads.
     */
    plan(model: string, target: unknown, requested: V): WritePlan<V> {
      requested = canonicalRequest(requested);
      staticPlan(resolve(model, target), requested);
      return refuse("invalid_input");
    },
    /** The static checks alone: holder, effect, parameter, band and value. */
    validate(model: string, target: unknown, requested: V): void {
      requested = canonicalRequest(requested);
      staticPlan(resolve(model, target), requested);
    },
    dryRun: dryRunOf<V>(async (context, target, requested, affected) => {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target);
      const planned = staticPlan(resolved, requested);
      const unverified: UnverifiedCondition[] = [];
      await prepare(context, resolved, affected, unverified);
      return { requested: canonicalRequest(requested), planned: planned.planned as V, unverified };
    }),
    async write(context: OperationContext, target: unknown, requested: V): Promise<WriteResult<V>> {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target);
      const planned = staticPlan(resolved, requested);
      await prepare(context, resolved);
      return writeRaw(context, resolved.leaf, planned.raw as I64Text, { requested: canonicalRequest(requested), planned: planned.planned as V });
    },
  };
}

const SIDES = ["left", "right"] as const;

/** The bus and side a target names, and nothing else (`extra` keys allowed besides). */
function busSide(model: string, target: unknown, known: readonly string[], extra: readonly string[] = []) {
  modelOf(model);
  const own = targetOf<{ bus?: unknown; side?: unknown; band?: unknown }>(target, ["bus", "side", ...extra]);
  if (typeof own.bus !== "string" || !known.includes(own.bus) || !SIDES.includes(own.side as "left")) {
    return refuse("invalid_input");
  }
  return { bus: own.bus, side: own.side as (typeof SIDES)[number], band: own.band };
}

/**
 * The address and codec of the bus side a target names under `rule`, a
 * write's with its gate: the resolution of a per-side bus setting.
 */
export function busSideResolver(rule: BusSideSettingRule): (model: string, target: unknown, write: boolean) => Resolved {
  // A port choice depends on the model; any other codec is built once.
  const fixed = rule.value.kind === "port-choice" ? undefined : codecOf(rule.value);
  // Only a setting with a sideless destination (oscillator.assign's FX) lets a target omit the side.
  const sideOptional = Object.values(rule.address).some((entry) => entry?.sideless === true);
  return (model, target, write) => {
    modelOf(model);
    const own = targetOf<{ bus?: unknown; side?: unknown }>(target, ["bus", "side"]);
    if (typeof own.bus !== "string" || !rule.known.includes(own.bus)) {
      return refuse("invalid_input");
    }
    const bus = own.bus;
    const at = Object.hasOwn(rule.address, bus) ? rule.address[bus] : undefined;
    // A known bus without the setting is unsupported given a valid side, or no side where the setting takes
    // sideless targets; a missing side elsewhere, or a malformed one, is invalid.
    if (at === undefined) {
      const sideOk = SIDES.includes(own.side as "left") || (sideOptional && own.side === undefined);
      return refuse(sideOk ? "unsupported_operation" : "invalid_input");
    }
    // A mono bus takes no side; every other bus requires one.
    if (at?.sideless === true ? own.side !== undefined : !SIDES.includes(own.side as "left")) {
      return refuse("invalid_input");
    }
    const side = at?.sideless === true ? "left" : (own.side as (typeof SIDES)[number]);
    if (at === undefined || (write && !writesOn(at.write, model))) {
      return refuse("unsupported_operation");
    }
    const codec = at.value === undefined ? (fixed ?? codecOf(rule.value, model)) : codecOf(at.value, model);
    const paramId = typeof at.paramId === "number" ? at.paramId : at.paramId[side];
    return { at: address(paramId, at.y[side]), codec };
  };
}

/** A per-side bus setting whose handler is built from `rule`: the target names a bus and one side. */
export function busSideRuleSetting<V>(rule: BusSideSettingRule) {
  return handler<V>(busSideResolver(rule));
}

/**
 * The one representative EQ Type read a GEQ write or dry run makes first
 * (F07-G): the required type proceeds, another known type is
 * `precondition_failed`, any other value `invalid_response`.
 */
async function requireEqType(
  context: OperationContext,
  rule: GeqGainRule,
  at: { paramId: number; y: number },
  affected: AffectedConditions = new Set(),
  unverified: UnverifiedCondition[] = [],
): Promise<void> {
  const type = await readRawValue(context, address(at.paramId, at.y));
  const token = rule.eqType.choices.find((choice) => choice.raw === type.raw)?.token;
  if (token === undefined) {
    failed("invalid_response");
  }
  // An earlier unsent write can change the type (O13): unverified, whatever it reads now.
  if (affected.has("geq_type_selected")) {
    unverified.push("geq_type_selected");
    return;
  }
  if (token !== rule.eqType.required) {
    failed("precondition_failed");
  }
}

/**
 * A GEQ bank setting other than gain (F07-G: On, Link, Limit) built on
 * `base`: reads go straight to the field; a write or dry run checks the
 * target and value, then reads the bus's EQ Type once (`requireEqType`),
 * then the write makes its one request. A connection-free preview refuses
 * it, since it needs the live type; `validate` makes the static checks.
 */
export function eqTypeGated<V, I = V>(base: ReturnType<typeof handler<V, I>>, gain: GeqGainRule) {
  /**
   * The caller's target, checked and read once before any request: its keys
   * must be `bus` and `side` only (anything else is refused before any other
   * value is read), and the type read and the write then address the same
   * bus and side even if the caller's object changes meanwhile.
   */
  const fixed = (target: unknown): unknown => {
    const own = targetOf<{ bus?: unknown; side?: unknown }>(target, ["bus", "side"]);
    const copy: { bus?: unknown; side?: unknown } = {};
    if (Object.hasOwn(own, "bus")) {
      copy.bus = own.bus;
    }
    if (Object.hasOwn(own, "side")) {
      copy.side = own.side;
    }
    return Object.freeze(copy);
  };
  const eqTypeOf = (target: unknown) => {
    const bus = (target as { bus?: unknown }).bus as string;
    return (gain.address[bus] as { eqType: { paramId: number; y: number } }).eqType;
  };
  return {
    ...base,
    plan(model: string, target: unknown, requested: I): WritePlan<I> {
      base.plan(model, target, requested);
      return refuse("invalid_input");
    },
    validate(model: string, target: unknown, requested: I): void {
      base.plan(model, target, requested);
    },
    dryRun: dryRunOf<I>(async (context, target, requested, affected) => {
      const own = fixed(target);
      const plan = base.plan(context.model, own, requested);
      const unverified: UnverifiedCondition[] = [];
      await requireEqType(context, gain, eqTypeOf(own), affected, unverified);
      return { requested: plan.requested, planned: plan.planned, unverified };
    }),
    async write(context: OperationContext, target: unknown, requested: I): Promise<WriteResult<I>> {
      const own = fixed(target);
      base.plan(context.model, own, requested);
      await requireEqType(context, gain, eqTypeOf(own));
      return base.write(context, own, requested);
    },
    /** `stored`, checked and copied before any request, written back as given after the write's own EQ Type read: no plan. */
    async writeStored(context: OperationContext, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const own = fixed(target);
      const values = checkedStored(base.storedAddresses(context.model, own), stored);
      await requireEqType(context, gain, eqTypeOf(own));
      return base.writeStored(context, own, values);
    },
  };
}

/**
 * Flex12GEQ band gain (F07-G): a read takes the band's address directly; a
 * write (or dry-run) first reads the bus's EQ Type, which must be the GEQ,
 * then the side's Limit, whose range bounds the request before rounding.
 */
export function geqGainSetting(rule: GeqGainRule) {
  const resolve = (model: string, target: unknown, write: boolean) => {
    const { bus, side, band } = busSide(model, target, rule.known, ["band"]);
    if (typeof band !== "string" || !rule.bands.includes(band)) {
      return refuse("invalid_input");
    }
    const at = Object.hasOwn(rule.address, bus) ? rule.address[bus] : undefined;
    if (at === undefined || (write && !at.writableBands.includes(band))) {
      return refuse("unsupported_operation");
    }
    const index = rule.bands.indexOf(band);
    const leaf: ParameterAddress =
      at.perBand === "x"
        ? { paramId: at.paramId, x: `${index}`, y: `${at.y[side]}` }
        : address(at.paramId + index, at.y[side]);
    return { at, side, leaf };
  };
  const union = { min: Math.min(...rule.limits.map((limit) => limit.min)), max: Math.max(...rule.limits.map((limit) => limit.max)) };
  const staticCheck = (value: unknown) => {
    const request = numericRequest(value);
    return request !== undefined && compare(request.exact, constant(union.min)) >= 0 && compare(request.exact, constant(union.max)) <= 0
      ? request
      : refuse("invalid_input");
  };
  /** The EQ Type and Limit reads; the side's current range, or null where an unsent write can change it (O13). */
  const prepare = async (
    context: OperationContext,
    resolved: ReturnType<typeof resolve>,
    affected: AffectedConditions = new Set(),
    unverified: UnverifiedCondition[] = [],
  ) => {
    await requireEqType(context, rule, resolved.at.eqType, affected, unverified);
    const limit = await readRawValue(context, address(resolved.at.limit, resolved.at.y[resolved.side]));
    const index = decodeInteger(limit.raw, 0, rule.limits.length - 1);
    if (index === undefined) {
      return failed("invalid_response");
    }
    if (affected.has("geq_limit_allows_gain")) {
      unverified.push("geq_limit_allows_gain");
      return null;
    }
    return rule.limits[index] as { min: number; max: number };
  };
  const planWithin = (range: { min: number; max: number }, request: { exact: Exact; decimal: boolean }) => {
    const planned = planOnGridExact(request.exact, constant(range.min), constant(range.max), divide(integer(1n), constant(rule.step)));
    return planned === undefined
      ? refuse("invalid_input")
      : { planned: present(planned, request.decimal) as number, raw: rawOf(planned, rule.scale) };
  };
  /** A stored gain: an integer in the read range over the scale, off-grid values kept. */
  const decodeGain = (raw: string) => {
    const value = decodeInteger(raw, rule.read.min, rule.read.max);
    return value === undefined ? undefined : value / rule.scale;
  };
  return {
    /** The one address a write sends to, after the write's own target resolution (a band whose write the bus does not bind refused); no traffic. */
    writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
      return [resolve(model, target, true).leaf];
    },
    /** That address, which stores a number; no traffic. */
    storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
      return [{ at: resolve(model, target, true).leaf, kind: "numeric" }];
    },
    /** The number stored at the band, as `read` reads it (no prerequisite), undecoded. */
    async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
      return Object.freeze([await readStored(context, resolve(context.model, target, true).leaf, "numeric")]);
    },
    /**
     * `stored`, checked and copied before any request, written back to the
     * band as given after the write's own EQ Type and Limit reads: a gain the
     * side's current Limit does not allow is refused as the write refuses it;
     * an off-grid one is kept. No plan.
     */
    async writeStored(context: OperationContext, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const resolved = resolve(context.model, target, true);
      const values = checkedStored([{ at: resolved.leaf, kind: "numeric" }], stored);
      const range = (await prepare(context, resolved)) as { min: number; max: number };
      const gain = decodeGain((values[0] as StoredValue).value);
      if (gain === undefined || gain < range.min || gain > range.max) {
        return refuse("invalid_input");
      }
      return writeStoredAt(context, resolved.leaf, values);
    },
    /** The band's address and decoder without traffic, as `read` uses them (a file value reads like a device one). */
    locate(model: string, target: unknown): { at: ParameterAddress; text: boolean; decode: (raw: string) => number | undefined } {
      const { leaf } = resolve(model, target, false);
      return { at: leaf, text: false, decode: decodeGain };
    },
    /** The decoding of a stored numeric value at the band, as `read` decodes it, without traffic. */
    decoder(model: string, target: unknown): (stored: StoredValue) => number | undefined {
      resolve(model, target, false);
      return (stored) => (stored.kind === "numeric" ? decodeGain(stored.value) : undefined);
    },
    read(context: OperationContext, target: unknown): Promise<Reading<number>> {
      const { leaf } = resolve(context.model, target, false);
      return readDecoded(context, leaf, decodeGain);
    },
    /** No static plan: the range depends on the live Limit (`dryRun` reads it). */
    plan(model: string, target: unknown, requested: number): WritePlan<number> {
      requested = canonicalRequest(requested);
      resolve(model, target, true);
      staticCheck(requested);
      return refuse("invalid_input");
    },
    /** The static checks alone: the target and the union of every Limit's range. */
    validate(model: string, target: unknown, requested: number): void {
      requested = canonicalRequest(requested);
      resolve(model, target, true);
      staticCheck(requested);
    },
    dryRun: dryRunOf<number>(async (context, target, requested, affected) => {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target, true);
      const value = staticCheck(requested);
      const unverified: UnverifiedCondition[] = [];
      const range = await prepare(context, resolved, affected, unverified);
      return { requested: canonicalRequest(requested), planned: range === null ? null : planWithin(range, value).planned, unverified };
    }),
    async write(context: OperationContext, target: unknown, requested: number): Promise<WriteResult<number>> {
      requested = canonicalRequest(requested);
      const resolved = resolve(context.model, target, true);
      // Static checks before any read.
      const value = staticCheck(requested);
      const { planned, raw } = planWithin((await prepare(context, resolved)) as { min: number; max: number }, value);
      return writeRaw(context, resolved.leaf, raw, { requested: canonicalRequest(requested), planned });
    },
  };
}

/** A bus band setting whose handler is built from `rule`: the target names a bus and one band. */
export function busBandRuleSetting<V>(rule: BusBandSettingRule) {
  const value = rule.value;
  const codecs = bandCodecs(value, rule.bands);
  return handler<V>((model, target, write) => {
    modelOf(model);
    // A side key is taken only as undefined, as for the channel band targets.
    const own = targetOf<{ bus?: unknown; band?: unknown; side?: unknown }>(target, ["bus", "band", "side"]);
    if (
      own.side !== undefined ||
      typeof own.bus !== "string" ||
      !rule.known.includes(own.bus) ||
      typeof own.band !== "string" ||
      !rule.bands.includes(own.band)
    ) {
      return refuse("invalid_input");
    }
    const bands = Object.hasOwn(rule.address, own.bus) ? rule.address[own.bus] : undefined;
    const at = bands !== undefined && Object.hasOwn(bands, own.band) ? bands[own.band] : undefined;
    const codec = codecs.get(own.band);
    if (at === undefined || codec === undefined || (write && !writesOn(at.write, model))) {
      return refuse("unsupported_operation");
    }
    return { at: address(at.paramId, at.y), codec };
  });
}

/**
 * The address and codec of the output side a target names under `rule`: the
 * resolution of an output per-side setting. An output the model lacks is
 * unsupported.
 */
export function outputSideResolver(rule: OutputSideSettingRule): (model: string, target: unknown) => Resolved {
  return (model, target) => {
    const known = modelOf(model);
    const own = targetOf<{ output?: unknown; side?: unknown }>(target, ["output", "side"]);
    if (typeof own.output !== "string" || !rule.known.includes(own.output) || !SIDES.includes(own.side as "left")) {
      return refuse("invalid_input");
    }
    const at = Object.hasOwn(rule.address, own.output) ? rule.address[own.output] : undefined;
    if (at === undefined || !at.models.includes(known)) {
      return refuse("unsupported_operation");
    }
    return { at: address(at.paramId, at.y[own.side as "left" | "right"]), codec: codecOf(at.value ?? rule.value, known) };
  };
}

/** An output per-side setting whose handler is built from `rule`: the target names an output and one side. */
export function outputSideRuleSetting<V>(rule: OutputSideSettingRule) {
  return handler<V>(outputSideResolver(rule));
}

/** An output setting whose handler is built from `rule`: the target names an output only. */
export function outputRuleSetting<V>(rule: OutputSettingRule) {
  const codec = codecOf(rule.value);
  return handler<V>((model, target) => {
    modelOf(model);
    // A side key is taken only as undefined, as the target type declares.
    const own = targetOf<{ output?: unknown; side?: unknown }>(target, ["output", "side"]);
    if (own.side !== undefined || typeof own.output !== "string" || !rule.known.includes(own.output)) {
      return refuse("invalid_input");
    }
    const at = Object.hasOwn(rule.address, own.output) ? rule.address[own.output] : undefined;
    return at === undefined ? refuse("unsupported_operation") : { at: address(at.paramId, at.y), codec };
  });
}

/**
 * A device-wide setting whose handler is built from `rule`: the target has no
 * keys. A model without it is unsupported. With write prerequisites, a write
 * or dry-run reads each applicable one in order first, stopping at the first
 * that does not allow it; the connection-free preview refuses such a setting.
 */
export function deviceRuleSetting<V, I = V>(rule: DeviceSettingRule) {
  const resolve = (model: string, target: unknown) => {
    const known = modelOf(model);
    targetOf<object>(target, []);
    // The model's codec: a value rule may map raw values per model (the LCD selection).
    return rule.models === undefined || rule.models.includes(known)
      ? { at: address(rule.address.paramId, rule.address.y), codec: codecOf(rule.value, known) }
      : refuse("unsupported_operation");
  };
  const base = handler<V, I>(resolve);
  const checks = rule.writePrerequisites;
  if (checks === undefined) {
    return base;
  }
  /** The applicable checks of `model`, in order: none means the plan needs no device state. */
  const applicable = (model: string) => checks.filter((check) => check.models.includes(model));
  const prepare = async (
    context: OperationContext,
    affected: AffectedConditions = new Set(),
    unverified: UnverifiedCondition[] = [],
  ) => {
    for (const check of applicable(context.model)) {
      const { raw } = await readRawValue(context, address(check.paramId, check.y));
      if (!check.allowed.includes(raw) && !check.refused.includes(raw)) {
        failed("invalid_response");
      }
      // An earlier unsent write can change this one (O13): unverified, whatever it reads now.
      if (check.condition !== undefined && affected.has(check.condition)) {
        unverified.push(check.condition);
        continue;
      }
      if (check.refused.includes(raw)) {
        failed("precondition_failed");
      }
    }
  };
  const planned = (model: string, target: unknown, requested: I) => {
    const { at, codec } = resolve(model, target);
    const result = codec.plan(requested);
    return result === undefined || result === "unsupported"
      ? refuse(result === "unsupported" ? "unsupported_operation" : "invalid_input")
      : { at, raw: result.raw as I64Text, planned: result.planned as I };
  };
  return {
    // The base handler's read, check and traffic-free locate (a file value reads like a device one).
    ...base,
    /** A connection-free plan where `model` has no applicable prerequisite; refused where the plan needs device state. */
    plan(model: string, target: unknown, requested: I): WritePlan<I> {
      requested = canonicalRequest(requested);
      const { planned: p } = planned(model, target, requested);
      return applicable(model).length === 0 ? { requested: canonicalRequest(requested), planned: p } : refuse("invalid_input");
    },
    /** The static checks alone: model, target and value; the prerequisites are read by the operation. */
    validate(model: string, target: unknown, requested: I): void {
      requested = canonicalRequest(requested);
      planned(model, target, requested);
    },
    dryRun: dryRunOf<I>(async (context, target, requested, affected) => {
      requested = canonicalRequest(requested);
      const { planned: p } = planned(context.model, target, requested);
      const unverified: UnverifiedCondition[] = [];
      await prepare(context, affected, unverified);
      return { requested: canonicalRequest(requested), planned: p, unverified };
    }),
    async write(context: OperationContext, target: unknown, requested: I): Promise<WriteResult<I>> {
      requested = canonicalRequest(requested);
      const { at, raw, planned: p } = planned(context.model, target, requested);
      await prepare(context);
      return writeRaw(context, at, raw, { requested: canonicalRequest(requested), planned: p });
    },
    /** `stored`, checked and copied before any request, written back as given after the write's own prerequisite reads: no plan. */
    async writeStored(context: OperationContext, target: unknown, stored: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      // The address and the values are fixed at the call, before the prerequisite reads, as a write fixes its plan.
      const [own] = base.storedAddresses(context.model, target) as [StoredAddress];
      const values = checkedStored([own], stored);
      await prepare(context);
      return writeStoredAt(context, own.at, values);
    },
  };
}

/**
 * The address and codec of the recorder track a target names under `rule`:
 * the resolution of a track setting. A model without the recorder is
 * unsupported.
 */
export function trackResolver(rule: TrackSettingRule): (model: string, target: unknown) => Resolved {
  return (model, target) => {
    const known = modelOf(model);
    const own = targetOf<{ track?: unknown }>(target, ["track"]);
    if (typeof own.track !== "number" || !Number.isInteger(own.track) || own.track < 1 || own.track > rule.tracks) {
      return refuse("invalid_input");
    }
    if (!rule.models.includes(known)) {
      return refuse("unsupported_operation");
    }
    return { at: address(rule.paramId, own.track - 1), codec: codecOf(rule.value, known) };
  };
}

/** A recorder track setting whose handler is built from `rule`: the target names a track only. */
export function trackRuleSetting<V>(rule: TrackSettingRule) {
  return handler<V>(trackResolver(rule));
}

/** A physical input jack setting whose handler is built from `rule`: the target names a jack only. */
export function inputRuleSetting<V>(rule: InputSettingRule) {
  const codec = codecOf(rule.value);
  return handler<V>((model, target) => {
    const known = modelOf(model);
    const own = targetOf<{ input?: unknown; band?: unknown }>(target, ["input"]);
    const jacks = rule.jacks[known] ?? [];
    if (typeof own.input !== "number" || !jacks.includes(own.input)) {
      return refuse("invalid_input");
    }
    const only = rule.only?.[known];
    if (only !== undefined && !only.includes(own.input)) {
      return refuse("unsupported_operation");
    }
    return { at: address(rule.paramId, own.input - 1), codec };
  });
}

/** A source gain whose handler is built from `rule`: the read instance, and the evidenced write instance. */
export function sourceRuleSetting<V>(rule: SourceSettingRule) {
  const codec = codecOf(rule.value);
  return handler<V>((model, target, write) => {
    const known = modelOf(model);
    const own = targetOf<{ source?: unknown }>(target, ["source"]);
    const entry = typeof own.source === "string" && Object.hasOwn(rule.sources, own.source) ? rule.sources[own.source] : undefined;
    if (entry === undefined) {
      return refuse("invalid_input");
    }
    if (!entry.models.includes(known)) {
      return refuse("unsupported_operation");
    }
    if (!write) {
      return { at: address(entry.paramId, entry.read), codec };
    }
    // Static value checks first; a write sequence still needing evidence has no bound write (F03-G).
    // (The read instance stands in as the address of the unbound write, which is never sent.)
    return entry.write === null || !writesOn(entry.write.on, known)
      ? { at: address(entry.paramId, entry.read), codec: unboundWrite(codec) }
      : { at: address(entry.paramId, entry.write.y), codec };
  });
}

/** A codec whose valid plans report the write as unsupported, after the value check. */
function unboundWrite(codec: Codec): Codec {
  return {
    ...codec,
    plan: (value) => (codec.plan(value) === undefined ? undefined : "unsupported"),
  };
}

/** A side-specific channel setting: mono takes no side, a fixed stereo channel requires one. */
export function channelSideRuleSetting<V>(rule: ChannelSideSettingRule) {
  return handler<V>((model, target) => {
    const known = modelOf(model);
    const own = targetOf<{ channel?: unknown; side?: unknown }>(target, ["channel", "side"]);
    const channel = channelIndex(known, own.channel) ?? refuse("invalid_input");
    const codec = codecOf(rule.value, known);
    if (channel.kind === "mono") {
      return own.side === undefined ? { at: address(rule.address.mono, channel.index), codec } : refuse("invalid_input");
    }
    if (own.side === "left" || own.side === "right") {
      return { at: address(rule.address[own.side], channel.index), codec };
    }
    return refuse("invalid_input");
  });
}

/** A mono pair setting: the primary's address; a secondary is not an alias, fixed stereo has none. */
export function pairRuleSetting<V>(rule: PairSettingRule) {
  const codec = codecOf(rule.value);
  return handler<V>((model, target) => {
    const known = modelOf(model);
    const own = targetOf<{ channel?: unknown; side?: unknown }>(target, ["channel", "side"]);
    const channel = channelIndex(known, own.channel) ?? refuse("invalid_input");
    if (own.side !== undefined) {
      return refuse("invalid_input");
    }
    if (channel.kind === "stereo") {
      return refuse("unsupported_operation");
    }
    return (rule.primaries[known] ?? []).includes(channel.index + 1) ? { at: address(rule.paramId, channel.index), codec } : refuse("invalid_input");
  });
}

