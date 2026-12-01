// Shared read/write steps of setting handlers: refusals before traffic, a
// single numeric read decoded with its receipt time, and a single write
// reported with its actual outcome (K3, K34, W1).

import { isI64Text, type I64Text } from "../catalog/i64.js";
import type { ChannelName } from "../catalog/settings.js";
import { isModel, type Model } from "../catalog/models.js";
import type { OperationContext, Received } from "./context.js";
import { marksOf, OperationFailureError, type OperationCause } from "./failure.js";
import type { NativeFailure, NativePostResult, NativeReadResult, PostEvidence } from "./native.js";
import type { CompositeReadProgress, CompositeStep, Reading, WriteOutcome, WritePlan, WriteProgress, WriteResult } from "./results.js";
import type { StoredAddress, StoredKind, StoredValue } from "./rules.js";
import type { ParameterAddress } from "./transport.js";

export function refuse(code: OperationCause): never {
  throw new OperationFailureError({ code, phase: "preparation", progress: null });
}

/**
 * `target` as a plain object whose own keys are among `allowed`, or a
 * refusal: no inherited, extra or array-borne selectors reach an address.
 */
export function targetOf<T>(target: unknown, allowed: readonly string[]): T {
  if (typeof target !== "object" || target === null || Object.getPrototypeOf(target) !== Object.prototype) {
    return refuse("invalid_input");
  }
  // Every own key, non-enumerable and symbol ones included.
  const keys = Reflect.ownKeys(target);
  if (!keys.every((key) => typeof key === "string" && allowed.includes(key))) {
    return refuse("invalid_input");
  }
  // A fresh object of the own values only: nothing inherited is read later.
  // With no prototype, so even a polluted Object.prototype is not read.
  const own: Record<string, unknown> = Object.create(null);
  for (const key of allowed) {
    if (Object.hasOwn(target, key)) {
      own[key] = (target as Record<string, unknown>)[key];
    }
  }
  return own as T;
}

export function modelOf(model: string): Model {
  return isModel(model) ? model : refuse("unsupported_operation");
}

export function address(paramId: number, y: number): ParameterAddress {
  return { paramId, x: "0", y: `${y}` };
}

/** The key `exclusive` queues the operations of one address under. */
export function keyOf(at: ParameterAddress): string {
  return `${at.paramId}:${at.x}:${at.y}`;
}

/**
 * The operations in progress, by connection (the transport's `connection`,
 * or the transport) and key: each runs after the one before it ends.
 */
const queues = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * `run` once every earlier operation queued under `key` on this connection
 * has ended, whatever its outcome: one Recall Safe row's writes (its
 * selection is read and written whole), one source pair's reads and writes
 * (its two halves are one value), one knob assignment's (its three
 * components are one value), and the writes and stored reads of a setting
 * written at more than one instance (its instances hold one value). It
 * sends nothing of its own.
 */
export function exclusive<T>(context: OperationContext, key: string, run: () => Promise<T>): Promise<T> {
  const connection = context.transport.connection ?? context.transport;
  let byKey = queues.get(connection);
  if (byKey === undefined) {
    byKey = new Map();
    queues.set(connection, byKey);
  }
  const before = byKey.get(key) ?? Promise.resolve();
  const result = before.then(run, run);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  byKey.set(key, settled);
  void settled.then(() => {
    if (byKey.get(key) === settled) byKey.delete(key);
  });
  return result;
}

/** A turn taken with `holdTurn`: the key it holds, until `release` is called. */
export interface HeldTurn {
  readonly key: string;
  release(): void;
}

/** The turns held now; a released one leaves. */
const heldTurns = new WeakSet<HeldTurn>();

/**
 * Takes the turn under `key` on this connection for an operation that sends
 * one value's requests as separate calls (a CURRENT import's instance steps),
 * once every earlier operation under it has ended: until the returned turn is
 * released, every other operation under `key` waits, one sharing the
 * holder's context included, and only a call given the turn (`holdsTurn`)
 * sends under it.
 */
export function holdTurn(context: OperationContext, key: string): Promise<HeldTurn> {
  return new Promise((taken) => {
    void exclusive(
      context,
      key,
      () =>
        new Promise<void>((released) => {
          const turn: HeldTurn = {
            key,
            release: () => {
              heldTurns.delete(turn);
              released();
            },
          };
          heldTurns.add(turn);
          taken(turn);
        }),
    );
  });
}

/** Whether `turn` is held now, under `key`. */
export function holdsTurn(turn: HeldTurn, key: string): boolean {
  return heldTurns.has(turn) && turn.key === key;
}

/** The value of a read and its receipt time, or the failure it reports. */
async function readValue<T>(
  context: OperationContext,
  received: Promise<Received<NativeReadResult<T>>>,
): Promise<{ raw: T; observedAt: string }> {
  const { record, observedAt } = await received;
  if (record.kind === "failure") {
    throw context.failureOf(record, null);
  }
  if (observedAt === undefined) {
    // The slot is already handled; a value without its time is not delivered.
    throw new OperationFailureError({ code: "internal_error", phase: "delivery", progress: null });
  }
  return { raw: record.value, observedAt };
}

function decoded<V>(value: V | undefined, observedAt: string): Reading<V> {
  if (value === undefined) {
    // A raw value outside the definition is malformed, not a default.
    throw new OperationFailureError({ code: "invalid_response", phase: "response", progress: null });
  }
  return { value, observedAt };
}

/**
 * Refuses a request once the operation has stopped: nothing more is handed
 * over, and the failure is the operation's cancellation, with its first
 * stopping cause, as a request the transport cancelled reports it.
 */
function unlessStopped(context: OperationContext): void {
  if (context.stopping !== undefined) {
    throw new OperationFailureError({ code: context.stopping, phase: "preparation", progress: null, cancelled: true });
  }
}

/** The raw value of one numeric read and its receipt time (a prerequisite read), not made once the operation has stopped. */
export async function readRawValue(context: OperationContext, at: ParameterAddress): Promise<{ raw: I64Text; observedAt: string }> {
  unlessStopped(context);
  return readValue(context, context.getNumeric(at));
}

export async function readDecoded<V>(
  context: OperationContext,
  at: ParameterAddress,
  decode: (raw: I64Text) => V | undefined,
): Promise<Reading<V>> {
  const { raw, observedAt } = await readValue(context, context.getNumeric(at));
  return decoded(decode(raw), observedAt);
}

/** The single text read of `at` (a string parameter), decoded like `readDecoded`. */
export async function readTextDecoded<V>(
  context: OperationContext,
  at: ParameterAddress,
  decode: (text: string) => V | undefined,
): Promise<Reading<V>> {
  const { raw, observedAt } = await readValue(context, context.getText(at));
  return decoded(decode(raw), observedAt);
}

/**
 * The value stored at `at` as the unit returns it, undecoded (a write
 * back): a number, a string, or a name as its text or its numeric preset
 * index. Not read once the operation has stopped.
 */
export async function readStored(context: OperationContext, at: ParameterAddress, kind: StoredKind): Promise<StoredValue> {
  // Not made once the operation has stopped, as a prerequisite read is not.
  unlessStopped(context);
  if (kind === "numeric") {
    return Object.freeze({ kind: "numeric", value: (await readValue(context, context.getNumeric(at))).raw });
  }
  if (kind === "text") {
    return Object.freeze({ kind: "text", value: (await readValue(context, context.getText(at))).raw });
  }
  const { raw } = await readValue(context, context.getName(at));
  return Object.freeze({ kind: raw.kind === "text" ? "text" : "numeric", value: raw.value });
}

/**
 * `given` checked against `addresses` and copied, before any request: one
 * plain value per address, of the kind it stores (a name's text as text). A
 * numeric preset index for a name address is unsupported, as the unit
 * refuses it; anything else that does not fit is invalid.
 */
export function checkedStored(addresses: readonly StoredAddress[], given: unknown): readonly StoredValue[] {
  if (!Array.isArray(given) || given.length !== addresses.length) {
    return refuse("invalid_input");
  }
  return Object.freeze(
    addresses.map(({ kind }, index) => {
      const own = targetOf<{ kind?: unknown; value?: unknown }>(given[index], ["kind", "value"]);
      if (own.kind === "numeric" && isI64Text(own.value)) {
        return kind === "numeric" ? Object.freeze({ kind: "numeric" as const, value: own.value }) : refuse(kind === "name" ? "unsupported_operation" : "invalid_input");
      }
      if (own.kind === "text" && typeof own.value === "string" && kind !== "numeric") {
        return Object.freeze({ kind: "text" as const, value: own.value });
      }
      return refuse("invalid_input");
    }),
  );
}

/**
 * The write back of `stored[index]` to `at` as given, with no plan: a
 * number as a numeric write, a string or a name's text as a text write;
 * reported like `writeRaw` with `stored` as both requested and planned.
 */
export function writeStoredAt(context: OperationContext, at: ParameterAddress, stored: readonly StoredValue[], index = 0): Promise<WriteResult<readonly StoredValue[]>> {
  const value = stored[index] as StoredValue;
  const plan = { requested: stored, planned: stored };
  return value.kind === "numeric" ? writeRaw(context, at, value.value, plan) : writeText(context, at, value.value, plan);
}

/** The single name read of `at` (F03-K): received text as is, or a numeric preset index. */
export async function readName(context: OperationContext, at: ParameterAddress): Promise<Reading<ChannelName>> {
  const { raw, observedAt } = await readValue(context, context.getName(at));
  // Received as is: not clipped, trimmed or normalized.
  const value: ChannelName = raw.kind === "text" ? { kind: "text", text: raw.value } : { kind: "preset", presetIndex: raw.value };
  return { value, observedAt };
}

function outcomeOf(evidence: PostEvidence): WriteOutcome {
  switch (evidence.state) {
    case "not_sent":
      return "not_sent";
    case "unconfirmed":
      return "uncertain";
    case "rejected":
      return "rejected";
    case "accepted":
      return "accepted";
  }
}

/** The single write of `plan` to `at` and its actual result (W1). */
export async function writeRaw<V>(
  context: OperationContext,
  at: ParameterAddress,
  raw: I64Text,
  plan: WritePlan<V>,
): Promise<WriteResult<V>> {
  return writeWith(context, () => context.setNumeric(at, raw), plan);
}

/** The single text write of `text` to `at` (a string parameter), reported like `writeRaw`. */
export function writeText<V>(
  context: OperationContext,
  at: ParameterAddress,
  text: string,
  plan: WritePlan<V>,
): Promise<WriteResult<V>> {
  return writeWith(context, () => context.setText(at, text), plan);
}

async function writeWith<V>(
  context: OperationContext,
  send: () => Promise<NativePostResult>,
  plan: WritePlan<V>,
): Promise<WriteResult<V>> {
  let record: NativePostResult;
  try {
    record = await send();
  } catch (error) {
    // No trusted record: unsent when it failed before the request was
    // handed over, otherwise possibly sent (K34). The plan is kept.
    const failure = error instanceof OperationFailureError ? error.failure : undefined;
    const outcome: WriteOutcome = failure?.phase === "admission" ? "not_sent" : "uncertain";
    throw new OperationFailureError<WriteProgress<V>>({
      code: failure?.code ?? "internal_error",
      phase: failure?.phase ?? "delivery",
      progress: { ...plan, outcome },
      ...marksOf(failure),
    });
  }
  if (record.kind === "success") {
    return { ...plan, outcome: "accepted" };
  }
  const failure = record as NativeFailure<PostEvidence>;
  const progress: WriteProgress<V> = {
    ...plan,
    outcome: outcomeOf(failure.evidence),
    ...(failure.evidence.state === "rejected" ? { responseCode: failure.evidence.responseCode } : {}),
  };
  throw context.failureOf(failure, progress);
}

/**
 * The failure of a write whose step `index` failed: the steps accepted
 * before it kept, that one with its outcome (and the unit's code for a
 * rejection), the rest unsent (O11).
 */
export function stepFailure<V>(error: unknown, steps: CompositeStep[], index: number, plan: WritePlan<V>): unknown {
  if (!(error instanceof OperationFailureError)) {
    return error;
  }
  const failure = error.failure as { code: never; phase: never; progress: WriteProgress<unknown> | null };
  const progress = failure.progress;
  steps[index] = {
    ...(steps[index] as CompositeStep),
    outcome: progress?.outcome ?? "uncertain",
    ...(progress?.responseCode === undefined ? {} : { responseCode: progress.responseCode }),
  };
  return new OperationFailureError<WriteProgress<V>>({
    code: failure.code,
    phase: failure.phase,
    progress: { ...plan, outcome: steps[index]?.outcome ?? "uncertain", steps },
    ...marksOf(error.failure),
  });
}

/**
 * `step` for each of `components` in order, as a composite read makes its
 * requests (O12): a stop before or between them fails with no component to
 * blame, and a failed request names its component, with the request's own
 * cause; nothing read before it is returned.
 */
export async function eachComponent(context: OperationContext, components: readonly string[], step: (index: number) => Promise<void>): Promise<void> {
  for (const [index, component] of components.entries()) {
    if (context.stopping !== undefined) {
      // The operation's cancellation, as a request the transport cancelled reports it.
      throw new OperationFailureError<CompositeReadProgress>({ code: context.stopping, phase: "preparation", progress: { failedComponent: null }, cancelled: true });
    }
    try {
      await step(index);
    } catch (error) {
      if (!(error instanceof OperationFailureError)) {
        throw error;
      }
      throw new OperationFailureError<CompositeReadProgress>({
        code: error.failure.code,
        phase: error.failure.phase,
        progress: { failedComponent: component },
        ...marksOf(error.failure),
      });
    }
  }
}
