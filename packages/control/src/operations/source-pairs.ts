// Source pairs (F07-R, F08-M, F16-R): one source for both halves of an
// output, of STREAMING or a MONITOR, or of a recorder track pair, as the
// unit's own screens set it. A write sends the left half (the odd track)
// then the right, each as that half's own port choice plans it, as one
// operation whose steps are `left` and `right`: the accepted step kept, the
// failed one reported, the rest unsent (O11). A read reads both halves as
// one composite read (O12), failing whole on either, and names the pair they
// form, or `split`. The reads and writes of one pair on one connection take
// turns, so none starts between another's two halves. No pre-read, equality
// skip, corrective write, retry or rollback; each half stays readable alone
// through its side setting.

import type { BusPairSettingRule, OutputPairSettingRule, SourcePair, SourcePairRule, TrackPairSettingRule } from "../catalog/rules.js";
import { trackPairs } from "../catalog/scene-recorder.js";
import type { OperationContext } from "./context.js";
import type { CompositeStep, Reading, WritePlan, WriteResult } from "./results.js";
import { busSideResolver, outputSideResolver, storedKindOf, trackResolver, type Resolved, type StoredAddress, type StoredValue } from "./rules.js";
import {
  checkedStored,
  eachComponent,
  exclusive,
  keyOf,
  modelOf,
  readDecoded,
  readStored,
  readTextDecoded,
  refuse,
  stepFailure,
  targetOf,
  writeRaw,
  writeStoredAt,
  writeText,
} from "./setting-io.js";
import type { ParameterAddress } from "./transport.js";

/** The halves in write and read order, each a step's component (O11, O12). */
const HALVES = ["left", "right"] as const;

/** The two halves a target names, each resolved as its side setting resolves it, a write's with its gate. */
type Halves = (model: string, target: unknown, write: boolean) => readonly [Resolved, Resolved];

/** A source pair setting over `halves`, its tokens and lanes from `value`. */
function pairSetting(value: SourcePairRule, halves: Halves) {
  const pairsOf = (model: string): readonly SourcePair[] => (Object.hasOwn(value.byModel, model) ? (value.byModel[model] ?? []) : []);
  /** The pair the two decoded lanes form on `model`, or `split`. */
  const tokenOf = (model: string, left: unknown, right: unknown): string =>
    pairsOf(model).find((pair) => pair.left === left && pair.right === right)?.token ?? value.split;
  /**
   * The validated plan, its steps unsent and frozen, and each half's raw: a
   * token the model's pairs lack is unsupported when some model has it and
   * invalid otherwise; a pair either half's write list does not take is
   * unsupported.
   */
  const planOf = (model: string, target: unknown, requested: unknown) => {
    const sides = halves(model, target, true);
    const pair = pairsOf(model).find((each) => each.token === requested);
    if (pair === undefined) {
      return refuse(typeof requested === "string" && value.known.includes(requested) ? "unsupported_operation" : "invalid_input");
    }
    const left = sides[0].codec.plan(pair.left);
    const right = sides[1].codec.plan(pair.right);
    if (typeof left !== "object" || typeof right !== "object") {
      return refuse("unsupported_operation");
    }
    const lanes = [left, right] as const;
    const steps: readonly CompositeStep[] = Object.freeze(
      HALVES.map((component, index) => {
        const lane = String(lanes[index].planned);
        return Object.freeze({ component, requested: lane, planned: lane, outcome: "not_sent" as const });
      }),
    );
    return { token: pair.token, sides, raws: lanes.map((lane) => lane.raw), steps };
  };
  /** The one request a half's value goes out in: its text or its number. */
  const send = <P>(context: OperationContext, side: Resolved, raw: string, plan: WritePlan<P>) =>
    side.codec.text ? writeText(context, side.at, raw, plan) : writeRaw(context, side.at, raw, plan);
  const storedOf = (sides: readonly Resolved[]): readonly StoredAddress[] => sides.map((side) => ({ at: side.at, kind: storedKindOf(side.codec) }));
  /**
   * The queue a pair's reads and writes take their turn in: both halves'
   * addresses, so no read or write of the pair starts between another's two
   * halves. Each operation resolves its halves, and a write its values, when
   * it is called, and uses those for its key and its requests alike.
   */
  const pairKey = (sides: readonly { readonly at: ParameterAddress }[]): string => sides.map((side) => keyOf(side.at)).join("|");
  return {
    /** The target's read resolution without traffic: its refusal, if any. */
    check(model: string, target: unknown): void {
      halves(model, target, false);
    },
    /** The two halves' addresses, left first, after the write's own target checks; no traffic. */
    writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
      return halves(model, target, true).map((side) => side.at);
    },
    /** Those addresses, each of which stores a number; no traffic. */
    storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
      return storedOf(halves(model, target, true));
    },
    /**
     * The two halves' read addresses and the decoding of their stored values
     * into the pair they form, as the read decodes them, without traffic, for
     * a stored value set (a settings file); undefined where either half's
     * value is not one its read takes.
     */
    locateAll(model: string, target: unknown): { at: readonly ParameterAddress[]; text: boolean; decode: (raws: readonly string[]) => string | undefined } {
      const sides = halves(model, target, false);
      return {
        at: sides.map((side) => side.at),
        text: sides[0].codec.text,
        decode: (raws) => {
          const lanes = sides.map((side, index) => (raws.length === sides.length ? side.codec.decode(raws[index] as string) : undefined));
          return lanes.some((lane) => lane === undefined) ? undefined : tokenOf(model, lanes[0], lanes[1]);
        },
      };
    },
    /** Both halves, left first, as one composite read (O12): the pair they form, or `split`, observed at the right half's read. */
    async read(context: OperationContext, target: unknown): Promise<Reading<string>> {
      const sides = halves(context.model, target, false);
      return exclusive(context, pairKey(sides), async () => {
        const lanes: Reading<unknown>[] = [];
        await eachComponent(context, HALVES, async (index) => {
          const side = sides[index] as Resolved;
          const decode = (raw: string) => side.codec.decode(raw);
          lanes.push(await (side.codec.text ? readTextDecoded(context, side.at, decode) : readDecoded(context, side.at, decode)));
        });
        const [left, right] = lanes as [Reading<unknown>, Reading<unknown>];
        return { value: tokenOf(context.model, left.value, right.value), observedAt: right.observedAt };
      });
    },
    /** The two values stored, as the unit returns them, whatever pair they form or not; failing whole as `read` does. */
    async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
      const addresses = storedOf(halves(context.model, target, true));
      return exclusive(context, pairKey(addresses), async () => {
        const stored: StoredValue[] = [];
        await eachComponent(context, HALVES, async (index) => {
          const own = addresses[index] as StoredAddress;
          stored.push(await readStored(context, own.at, own.kind));
        });
        return Object.freeze(stored);
      });
    },
    /**
     * The two values of `stored`, checked and copied before any request, and
     * written back left first only when they form a pair the destination's
     * own write takes: a split, or a pair the destination's write does not
     * take, is refused before any request, so no write of a source pair sets
     * the halves apart. One step each, kept
     * and reported as `write` does.
     */
    async writeStored(context: OperationContext, target: unknown, given: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
      const addresses = storedOf(halves(context.model, target, true));
      const stored = checkedStored(addresses, given);
      const lanes = halves(context.model, target, false).map((side, index) => side.codec.decode((stored[index] as StoredValue).value));
      const token = tokenOf(context.model, lanes[0], lanes[1]);
      if (token === value.split) refuse("unsupported_operation");
      planOf(context.model, target, token);
      return exclusive(context, pairKey(addresses), async () => {
        const steps: CompositeStep[] = HALVES.map((component, index) => {
          const value = (stored[index] as StoredValue).value;
          return { component, requested: value, planned: value, outcome: "not_sent" as const };
        });
        for (const [index, own] of addresses.entries()) {
          try {
            await writeStoredAt(context, own.at, stored, index);
            steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
          } catch (error) {
            throw stepFailure(error, steps, index, { requested: stored, planned: stored });
          }
        }
        return { requested: stored, planned: stored, outcome: "accepted", steps };
      });
    },
    plan(model: string, target: unknown, requested: string): WritePlan<string> {
      const { token, steps } = planOf(model, target, requested);
      return { requested: token, planned: token, steps };
    },
    async write(context: OperationContext, target: unknown, requested: string): Promise<WriteResult<string>> {
      // One plan for the whole write, made when it is called: the halves, the raws sent, the steps and the results.
      const { token, sides, raws, steps: planned } = planOf(context.model, target, requested);
      return exclusive(context, pairKey(sides), async () => {
        const plan = { requested: token, planned: token };
        const steps: CompositeStep[] = [...planned];
        for (const [index, side] of sides.entries()) {
          try {
            await send(context, side, raws[index] as string, plan);
            steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
          } catch (error) {
            throw stepFailure(error, steps, index, plan);
          }
        }
        return { ...plan, outcome: "accepted", steps };
      });
    },
  };
}

/** An output's source pair: the target names an output only; its halves are the output's left and right sides. */
export function outputPairSetting(rule: OutputPairSettingRule) {
  const side = outputSideResolver(rule.sides);
  return pairSetting(rule.value, (model, target) => {
    modelOf(model);
    const own = targetOf<{ output?: unknown }>(target, ["output"]);
    if (typeof own.output !== "string" || !rule.sides.known.includes(own.output)) {
      return refuse("invalid_input");
    }
    return [side(model, { output: own.output, side: "left" }), side(model, { output: own.output, side: "right" })];
  });
}

/** A bus's source pair: the target names a bus only; its halves are the bus's left and right sides. */
export function busPairSetting(rule: BusPairSettingRule) {
  const side = busSideResolver(rule.sides);
  return pairSetting(rule.value, (model, target, write) => {
    modelOf(model);
    const own = targetOf<{ bus?: unknown }>(target, ["bus"]);
    if (typeof own.bus !== "string" || !rule.sides.known.includes(own.bus)) {
      return refuse("invalid_input");
    }
    return [side(model, { bus: own.bus, side: "left" }, write), side(model, { bus: own.bus, side: "right" }, write)];
  });
}

/** A recorder track pair's sources: the target names a pair only; its halves are the pair's odd and even tracks. */
export function trackPairSetting(rule: TrackPairSettingRule) {
  const track = trackResolver(rule.tracks);
  return pairSetting(rule.value, (model, target) => {
    modelOf(model);
    const own = targetOf<{ pair?: unknown }>(target, ["pair"]);
    const tracks = typeof own.pair === "number" && Number.isInteger(own.pair) && own.pair >= 1 ? trackPairs(rule)[own.pair - 1] : undefined;
    if (tracks === undefined) {
      return refuse("invalid_input");
    }
    return [track(model, { track: tracks[0] }), track(model, { track: tracks[1] })];
  });
}
