// Executing a CURRENT plan (K36, O11, L3, L5): the whole import is one
// logical operation under the caller's Console Lock guard (F20-L-A), whose
// one lock read comes first; then the rate subscription is registered and
// one device sample-rate read is compared with the file's before the first
// write; then each step's own operation runs in order. A received rate
// notification that differs from the file's rate stops the unsent steps,
// and a later return to the file's rate does not resume them; no further
// rate read is made for this import-wide condition. A step whose write reads a
// prerequisite first (the GEQ bank, FX-return and Insert-FX parameters) waits
// for the notification of each prerequisite value the import sent before it,
// for at most 300 ms from that send, timed by the transport's delay (K36-9);
// with no delay, it does not wait. The first failure stops the unsent steps; accepted
// steps are kept, and nothing is rolled back, retried or read back. A
// dry-run performs the same prerequisite reads and sends no setting write.

import type { ConsoleLockGuard } from "../operations/console-lock.js";
import type { OperationContext, WriteGuard } from "../operations/context.js";
import type { LaterCause, OperationCause } from "../operations/failure.js";
import type { ParameterAddress, TransportNotification, TransportOperation, TransportSubscription } from "../operations/transport.js";
import { OperationFailureError, operationFailureOf } from "../operations/failure.js";
import { cleanupFailureOf } from "../operations/lifecycle.js";
import { DEVICE_RULES } from "../catalog/device.js";
import { dryRunSettingAfter, readSetting, writeAddressesOf, writeSettingComponent, writeSettingComponentHeld, type WriteArgs } from "../operations/registry.js";
import { address, holdTurn, keyOf, type HeldTurn } from "../operations/setting-io.js";
import type { SettingId } from "../catalog/settings.js";
import { codecOf } from "../operations/rules.js";
import type { CompositeStep, UnverifiedCondition, WriteOutcome } from "../operations/results.js";
import { PendingEffects } from "./effects.js";
import type { CurrentPlan, PlannedStep } from "./plan.js";

export interface StepResult extends PlannedStep {
  readonly outcome: WriteOutcome;
  /** The failure's code at the step that failed; null elsewhere. */
  readonly error: string | null;
  /** In a dry run, the step's prerequisites an earlier unsent step can change (O13); empty otherwise. */
  readonly unverified: readonly UnverifiedCondition[];
  /**
   * The component writes of a step whose one write sends more than one (a
   * source pair's two halves), in order, as its result or failure reports
   * them: an accepted one stays accepted where a later one failed (O11).
   * Absent for a step of one write.
   */
  readonly steps?: readonly CompositeStep[];
}

export interface ApplyResult {
  readonly steps: readonly StepResult[];
  /**
   * The overall failure code: the operation's first stopping cause where one
   * stopped it, otherwise the first failure (a failed release of the rate
   * observation included); null when every step was accepted (or planned in
   * a dry-run) and the observation released.
   */
  readonly error: string | null;
  /**
   * The import's own first stopping cause, apart from the rate observation's
   * release: the model, the lock, the rate, a step's failure or a stop such
   * as an interruption; null when nothing stopped it. Where `error` is set and
   * this is null, `error` is the release's failure alone.
   */
  readonly stop: string | null;
  /** The rate observation's release failure code, reported even after an earlier failure; null when released or never registered. */
  readonly cleanup: string | null;
  /**
   * How many steps, in plan order, the import began: each one before the
   * last was sent and accepted (or previewed, in a dry run), and the last one
   * is the step it stopped at where that step carries an error. 0 when it
   * stopped before its first step, the plan's length when it began them all.
   */
  readonly reached: number;
  /**
   * A cause found after `error` had stopped the import (E3): the lock read's
   * or the rate read's own failure, or a rate condition (L5) the rate read or
   * a rate notification found; the first one found, null when there is none.
   * A lock the guard found is the guard's own `stop`.
   */
  readonly later: LaterCause | null;
  /**
   * How many of `stop` and `later`, in that order, the import met before its
   * owner cancelled the context (`OperationContext.cancel`): all of them
   * where the owner did not. The import can return well after the owner's
   * cancellation, once it has released its rate observation, so an owner
   * that records its cancellation when it asks for it reports these first
   * and the rest after it (E3). A guard's latched stop is not the owner's
   * cancellation.
   */
  readonly beforeCancel: 0 | 1 | 2;
}

/** The device sample rate (F11-C), at the address the catalog reads it at. */
const RATE_ADDRESS: ParameterAddress = Object.freeze(
  address(DEVICE_RULES["device.sample-rate"].address.paramId, DEVICE_RULES["device.sample-rate"].address.y),
);

/**
 * The import-wide rate condition (L5): once registered, a valid rate
 * notification other than the file's rate latches precondition_failed, an
 * invalid one invalid_response, and the latch cancels the import and refuses
 * its unsent writes; it never clears. Other addresses do not affect it.
 */
class RateWatch implements WriteGuard {
  readonly #context: OperationContext;
  readonly #fileRate: number;
  readonly #record: ImportRecord;
  #stop: OperationCause | undefined;

  constructor(context: OperationContext, fileRate: number, record: ImportRecord) {
    this.#context = context;
    this.#fileRate = fileRate;
    this.#record = record;
  }

  get stop(): OperationCause | undefined {
    return this.#stop;
  }

  /** Judged by the same rate codec as the rate read: a value it does not decode is invalid. */
  deliver(notification: TransportNotification): void {
    if (notification.kind === "text" && sameAddress(notification.address, RATE_ADDRESS)) {
      this.latch("invalid_response");
    }
    if (notification.kind !== "numeric" || !sameAddress(notification.address, RATE_ADDRESS)) {
      return;
    }
    const rate = RATE_CODEC.decode(notification.value);
    if (rate === undefined) {
      this.latch("invalid_response");
    } else if (rate !== this.#fileRate) {
      this.latch("precondition_failed");
    }
  }

  /** Each condition goes on the import's record; the first one also stops the import. */
  latch(cause: OperationCause): void {
    this.#record.condition(cause);
    if (this.#stop === undefined) {
      this.#stop = cause;
      this.#context.latch(cause);
    }
  }
}

/** One event on the import's record. */
type ImportEvent =
  | { readonly kind: "stop"; readonly code: OperationCause; readonly owner: boolean }
  | { readonly kind: "failure"; readonly code: OperationCause; readonly phase: LaterCause["phase"]; readonly beside: boolean }
  | { readonly kind: "condition"; readonly code: OperationCause }
  | { readonly kind: "settled" };

/**
 * The import's record (E3): each event that stops or settles it — each of
 * the context's stops (its owner's cancellation, a guard's latch), a failure
 * (a prerequisite's or a step's), a rate condition, the settling of a
 * success — appended where it happens, so the record holds them in the order
 * the import met them. The
 * import's error and the cause beside it are read from the record alone: the
 * error is the first event, unless a success was settled first; the cause
 * beside it is the first prerequisite's own failure or condition after it.
 */
class ImportRecord {
  readonly #context: OperationContext;
  readonly #events: ImportEvent[] = [];
  /** How many of the context's stops are on the record. */
  #stopsSeen = 0;

  constructor(context: OperationContext) {
    this.#context = context;
  }

  /** A failure: a prerequisite's own (`beside`: a cause that may go beside the stop), a step's, or a cancellation. */
  failure(code: OperationCause, phase: LaterCause["phase"], beside: boolean): void {
    this.#append({ kind: "failure", code, phase, beside });
  }

  condition(code: OperationCause): void {
    this.#append({ kind: "condition", code });
  }

  /** Every write accepted: the import's result is settled, unless something stopped it first. */
  settle(): void {
    if (!this.ended) {
      this.#append({ kind: "settled" });
    }
  }

  /** Whether an event stopped the import before any success was settled. */
  get ended(): boolean {
    return this.#first() !== undefined;
  }

  /** The first event's code; null when a success was settled first, or nothing stopped the import. */
  get error(): OperationCause | null {
    return this.#first()?.code ?? null;
  }

  /** The first prerequisite's own failure or condition after the event that stopped the import. */
  get later(): LaterCause | null {
    const event = this.#later();
    if (event === undefined) {
      return null;
    }
    return event.kind === "failure" ? { code: event.code, phase: event.phase } : { code: event.code, phase: "preparation" };
  }

  /**
   * How many of the import's stop and its later cause, in that order, the
   * import met before its owner cancelled the context: all of them where the
   * owner did not.
   */
  get beforeCancel(): 0 | 1 | 2 {
    const causes = [this.#first(), this.#later()].filter((event) => event !== undefined);
    const cancelled = this.#events.findIndex((event) => event.kind === "stop" && event.owner);
    const met = cancelled < 0 ? causes : causes.filter((event) => this.#events.indexOf(event) < cancelled);
    return met.length as 0 | 1 | 2;
  }

  #later(): Extract<ImportEvent, { kind: "failure" | "condition" }> | undefined {
    if (this.#first() === undefined) {
      return undefined;
    }
    for (const event of this.#events.slice(1)) {
      if ((event.kind === "failure" && event.beside) || event.kind === "condition") {
        return event;
      }
    }
    return undefined;
  }

  #first(): Exclude<ImportEvent, { kind: "settled" }> | undefined {
    this.#syncStops();
    const first = this.#events[0];
    return first === undefined || first.kind === "settled" ? undefined : first;
  }

  /**
   * The context's stops — its owner's cancellation and each guard's latch —
   * go on the record, in the order they came, before whatever comes after
   * them is seen.
   */
  #syncStops(): void {
    const stops = this.#context.stops;
    for (const stop of stops.slice(this.#stopsSeen)) {
      this.#events.push({ kind: "stop", code: stop.cause, owner: stop.owner });
    }
    this.#stopsSeen = stops.length;
  }

  #append(event: ImportEvent): void {
    this.#syncStops();
    this.#events.push(event);
  }
}

const sameAddress = (a: ParameterAddress, b: ParameterAddress) => a.paramId === b.paramId && a.x === b.x && a.y === b.y;
const addressKey = (a: ParameterAddress) => `${a.paramId}:${a.x}:${a.y}`;

/**
 * The writes whose value a later step's prerequisite read reads (K36-9): a
 * GEQ's EQ Type, Limit and Link, an FX return's type and REV-X Room Size, an
 * Insert-FX selector and a stereo link, which copies its partner's.
 */
const HEADS: ReadonlySet<SettingId> = new Set<SettingId>([
  "bus.eq.type",
  "bus.geq.limit",
  "bus.geq.link",
  "bus.fx.type",
  "channel.insert-fx.type",
  "bus.insert-fx.type",
  "channel.stereo-link",
]);

/** The steps whose write first reads a prerequisite (F07-G, F06-F, F06-P): the GEQ bank, FX-return and Insert-FX parameters. */
const DEPENDENTS: ReadonlySet<SettingId> = new Set<SettingId>([
  "bus.geq.on",
  "bus.geq.link",
  "bus.geq.limit",
  "bus.geq.gain",
  "bus.fx.parameter",
  "channel.insert-fx.parameter",
  "bus.insert-fx.parameter",
]);

/** Whether `step` writes a value a later step's prerequisite read reads: a head, or a REV-X Room Size. */
function isHead(step: PlannedStep): boolean {
  return HEADS.has(step.setting) || (step.setting === "bus.fx.parameter" && (step.target as { parameter?: string }).parameter === "room-size");
}

/**
 * How long a dependent step waits, from a head's send, for the head's own
 * notification: a read straight after a write answers the value it replaced
 * until the write is announced, and 300 ms is longer than that window lasts
 * (urx-router's measured settle bound).
 */
export const ANNOUNCEMENT_WAIT_MS = 300;

/**
 * The heads the import sent and has not yet seen announced (K36-9). While a
 * head's step runs (`expect`), each write it sends to one of its addresses
 * is noted at the send boundary, with the value sent, and its bound starts
 * there: the transport's delay of ANNOUNCEMENT_WAIT_MS. A dependent step's
 * `settle` waits for each one until a numeric notification of its address
 * with the value sent, or its bound, and then forgets them: announced or
 * past the bound, a read then answers what the unit took. The reads a head's
 * own write makes first, and a notification before its send or of another
 * value, do not end a wait.
 */
class Announcements implements WriteGuard {
  readonly stop = undefined;
  readonly #pending = new Map<string, { readonly value: string; heard: boolean; wake: () => void; readonly heardNow: Promise<void>; readonly bound: Promise<void> }>();
  readonly #delay: (ms: number) => Promise<void>;
  #expected = new Set<string>();

  constructor(delay: (ms: number) => Promise<void>) {
    this.#delay = delay;
  }

  /** The heads' write addresses, for the import's subscription. */
  static addresses(plan: CurrentPlan): ParameterAddress[] {
    const seen = new Map<string, ParameterAddress>();
    for (const step of plan.steps) {
      if (!isHead(step)) continue;
      for (const at of writeAddressesOf(plan.model, step.setting, step.target)) seen.set(addressKey(at), at);
    }
    return [...seen.values()];
  }

  /** The addresses the running head's write sends to; none once it is done. */
  expect(addresses: readonly ParameterAddress[]): void {
    this.#expected = new Set(addresses.map(addressKey));
  }

  /** A head's write at its send: its bound starts now, and a later notification of this value announces it. */
  sending(address: ParameterAddress, value: string): void {
    const key = addressKey(address);
    if (!this.#expected.has(key)) return;
    let wake = () => {};
    const heardNow = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.#pending.set(key, { value, heard: false, wake, heardNow, bound: this.#delay(ANNOUNCEMENT_WAIT_MS) });
  }

  /** A numeric notification of a pending head's address with the value it sent announces it. */
  deliver(notification: TransportNotification): void {
    if (notification.kind !== "numeric") return;
    const entry = this.#pending.get(addressKey(notification.address));
    if (entry !== undefined && !entry.heard && notification.value === entry.value) {
      entry.heard = true;
      entry.wake();
    }
  }

  /** Waits for every pending head's announcement or its bound, then forgets them. */
  async settle(): Promise<void> {
    for (const entry of this.#pending.values()) {
      if (!entry.heard) await Promise.race([entry.heardNow, entry.bound]);
    }
    this.#pending.clear();
  }
}

/** The device sample rate's codec, shared with its read (F11-C). */
const RATE_CODEC = codecOf(DEVICE_RULES["device.sample-rate"].value);

/** An observation's outcome: whether it ended the import, and the release that reports its own failure. */
interface RateObservation {
  readonly ended: boolean;
  readonly release: () => Promise<string | null>;
}

/**
 * Registers the rate observation, then makes the one rate read (L3, L5):
 * a mismatch is a failed precondition before any write. The clock is never
 * written from the file. The observation's own failures (its admission, its
 * registration, its read) and its conditions go on the import's record where
 * they happen; a failure that is a cancellation ends the import and is no
 * cause of its own. The observation's release is always returned, and
 * reports its own failure instead of replacing an earlier one.
 */
async function watchRate(
  context: OperationContext,
  fileRate: number,
  record: ImportRecord,
  unverified: boolean,
  heads: readonly ParameterAddress[] = [],
  announcements?: Announcements,
): Promise<RateObservation> {
  const watch = new RateWatch(context, fileRate, record);
  // An exception that carries no failure is an internal error.
  const failed = (error: unknown): true => {
    const failure = operationFailureOf(error);
    record.failure(failure?.code ?? "internal_error", failure?.phase ?? "preparation", failure?.cancelled !== true);
    // The cause found after it, as the guard keeps it: the one the failure already carries, else a
    // failure the registration's own cleanup settled (`cleanupFailureOf`).
    const after = failure?.later ?? cleanupFailureOf(failure?.progress);
    if (after !== undefined) record.failure(after.code, after.phase, true);
    return true;
  };
  let operation: TransportOperation;
  try {
    operation = context.transport.createOperation();
  } catch (error) {
    return { ended: failed(error), release: async () => null };
  }
  let subscription: TransportSubscription | undefined;
  // The subscription's release failure first, then the owner's; neither replaces the result.
  const release = async () => {
    let cleanup: string | null = null;
    try {
      await subscription?.release();
    } catch (error) {
      cleanup = operationFailureOf(error)?.code ?? "internal_error";
    }
    try {
      operation.finish();
    } catch {
      cleanup ??= "internal_error";
    }
    return cleanup;
  };
  try {
    // The rate, and the heads' addresses whose announcements dependent steps wait for (K36-9).
    subscription = context.transport.prepareSubscription([RATE_ADDRESS, ...heads], operation, (notification) => {
      watch.deliver(notification);
      announcements?.deliver(notification);
    });
    await subscription.activate();
    context.guardWrites(watch);
    const device = await readSetting(context, "device.sample-rate", {});
    // After an unsent write that can change the rate, the read decides nothing (O13); a received change still stops it.
    if (device.value !== fileRate && !unverified) {
      watch.latch("precondition_failed");
    }
    return { ended: watch.stop !== undefined, release };
  } catch (error) {
    return { ended: failed(error), release };
  }
}

/**
 * Applies (or, with `dryRun`, plans with the prerequisite reads) `plan` as
 * one write operation under `options.guard`, which the caller has opened and
 * releases: its lock read precedes the rate check, a lock stops the unsent
 * steps, and a dry run makes the same reads. The plan carries its own model
 * and file rate, so the values sent, the omissions and the rate checked come
 * from one file; a plan built for another model is refused before any
 * request. A dry run that follows other unsent writes, such as a command
 * file's earlier lines, takes them as `options.pending` (O13): its steps'
 * conditions those writes can change are unverified, and its own steps are
 * added to it for what comes after. Where those writes can change the rate,
 * the rate read decides nothing and the first step reports `file_rate_matches`
 * unverified; a rate change received during the preview still stops it.
 */
export async function applyCurrent(
  context: OperationContext,
  plan: CurrentPlan,
  options: { readonly guard: ConsoleLockGuard; readonly dryRun?: boolean; readonly pending?: PendingEffects },
): Promise<ApplyResult> {
  const results: StepResult[] = plan.steps.map((step) => ({ ...step, outcome: "not_sent", error: null, unverified: [] }));
  if (context.model !== plan.model) {
    return { steps: results, error: "invalid_input", stop: "invalid_input", cleanup: null, later: null, reached: 0, beforeCancel: context.cancelled ? 0 : 1 };
  }
  let detach: () => void;
  try {
    detach = await options.guard.begin(context);
  } catch (error) {
    const failure = operationFailureOf(error);
    const code = failure?.code ?? "internal_error";
    const later = failure?.later ?? null;
    // The guard's begin says how many of these it met before the owner's cancellation, where the owner had cancelled
    // by the time it failed; otherwise both came before any cancellation.
    const beforeCancel = failure?.beforeCancel ?? (later === null ? 1 : 2);
    return { steps: results, error: code, stop: code, cleanup: null, later, reached: 0, beforeCancel };
  }
  try {
    return await run(context, plan, results, options.dryRun === true, options.pending ?? new PendingEffects());
  } finally {
    detach();
  }
}

async function run(context: OperationContext, plan: CurrentPlan, results: StepResult[], dryRun: boolean, pending: PendingEffects): Promise<ApplyResult> {
  const record = new ImportRecord(context);
  const progress = { reached: 0 };
  const fileRate = dryRun ? [...pending.affectingFileRate()] : [];
  // A dry run sends nothing, and a transport with no delay times nothing: either waits for nothing and subscribes to
  // the rate alone.
  const delay = context.transport.delay?.bind(context.transport);
  const announcements = dryRun || delay === undefined ? undefined : new Announcements(delay);
  if (announcements !== undefined) context.guardWrites(announcements);
  const rate = await watchRate(context, plan.fileRate, record, fileRate.length > 0, announcements === undefined ? [] : Announcements.addresses(plan), announcements);
  let cleanup: string | null;
  try {
    if (!rate.ended) {
      // The rate is one check for the whole import; its first step carries the condition.
      const first = results[0];
      if (first !== undefined && fileRate.length > 0) results[0] = { ...first, unverified: fileRate };
      await runSteps(context, plan, results, record, dryRun, pending, progress, announcements);
    }
  } finally {
    cleanup = await rate.release();
  }
  // E3, in the order the import met them: the first event that stopped it (for a dry run, whose result is
  // settled only now, a stop during the release included), then a release failure.
  return { steps: results, error: record.error ?? cleanup, stop: record.error, cleanup, later: record.later, reached: progress.reached, beforeCancel: record.beforeCancel };
}

/** The setting and target an instance step writes one instance of: its group of instance steps (O11). */
const instanceGroup = (step: PlannedStep): string => `${step.setting} ${JSON.stringify(step.target)}`;

/** The component writes a whole step's result, plan or failure reports (O11); none for an instance step or one write. */
const stepsOf = (step: PlannedStep, reported: { readonly steps?: readonly CompositeStep[] } | null | undefined): { steps?: readonly CompositeStep[] } =>
  step.component === null && reported?.steps !== undefined ? { steps: reported.steps } : {};

async function runSteps(
  context: OperationContext,
  plan: CurrentPlan,
  results: StepResult[],
  record: ImportRecord,
  dryRun: boolean,
  pending: PendingEffects,
  progress: { reached: number },
  announcements?: Announcements,
): Promise<void> {
  // O13: in a dry run nothing is sent, so every earlier step stays a pending change to what later steps check.
  const failWith = (index: number, error: unknown, outcome: WriteOutcome): void => {
    const failure = operationFailureOf(error);
    const step = results[index] as StepResult;
    // The operation's own planned value, where it settled one before failing (a live-prerequisite step included).
    const progress = failure?.progress as { planned?: unknown; steps?: readonly CompositeStep[] } | null | undefined;
    const planned = progress !== null && progress !== undefined && "planned" in progress ? progress.planned : step.planned;
    results[index] = { ...step, planned, outcome, error: failure?.code ?? "internal_error", ...stepsOf(step, progress) };
    // The step keeps its own outcome and code; the record has the import's first cause.
    record.failure(failure?.code ?? "internal_error", failure?.phase ?? "delivery", false);
  };
  // A setting written at several instances holds its turn on the connection from its first instance step to its
  // last, so no other operation on it, one sharing this context included, lands between them (O11). Each instance
  // step is one request sent under the held turn.
  const turns = new Map<string, HeldTurn>();
  const lastInstance = new Map<string, number>();
  for (const [index, step] of plan.steps.entries()) {
    if (step.component?.startsWith("instance-") === true) lastInstance.set(instanceGroup(step), index);
  }
  try {
    for (const [index, step] of plan.steps.entries()) {
      progress.reached = index + 1;
      const args = [step.setting, step.target, step.requested] as unknown as WriteArgs;
      // A dry run sends no write, so it checks the stop itself before each step.
      const stop = dryRun ? context.stopping : undefined;
      if (stop !== undefined) {
        return failWith(index, new OperationFailureError({ code: stop, phase: "admission", progress: null }), "not_sent");
      }
      try {
        if (dryRun) {
          const planned = await dryRunSettingAfter(context, pending.affecting(step), ...args);
          const before = (results[index] as StepResult).unverified;
          results[index] = { ...step, planned: planned.planned, outcome: "not_sent", error: null, unverified: [...before, ...planned.unverified], ...stepsOf(step, planned) };
          pending.add(step);
        } else {
          // A step that reads a prerequisite first waits for the heads sent before it to be announced (K36-9).
          if (DEPENDENTS.has(step.setting)) await announcements?.settle();
          // A head's write is noted at its send boundary, after any read it makes first.
          announcements?.expect(isHead(step) ? writeAddressesOf(plan.model, step.setting, step.target) : []);
          // A required instance's step writes that instance alone (O11); others the whole write.
          const group = step.component?.startsWith("instance-") === true ? instanceGroup(step) : null;
          if (group !== null && !turns.has(group)) {
            turns.set(group, await holdTurn(context, writeAddressesOf(plan.model, step.setting, step.target).map(keyOf).join("|")));
          }
          const turn = group === null ? undefined : turns.get(group);
          const written = await (turn !== undefined && step.component !== null
            ? writeSettingComponentHeld(turn, context, step.component, ...args)
            : writeSettingComponent(context, step.component, ...args)
          ).finally(() => announcements?.expect([]));
          if (turn !== undefined && group !== null && lastInstance.get(group) === index) {
            turn.release();
            turns.delete(group);
          }
          results[index] = { ...step, planned: written.planned, outcome: "accepted", error: null, unverified: [], ...stepsOf(step, written) };
        }
      } catch (error) {
        // The failed step keeps its actual outcome (not sent, uncertain, rejected); later steps stay not sent.
        const progress = operationFailureOf(error)?.progress as { outcome?: WriteOutcome } | null | undefined;
        return failWith(index, error, progress?.outcome ?? "not_sent");
      }
    }
  } finally {
    // A turn still held (a failure or a stop before a group's last instance) passes on to the next operation.
    for (const turn of turns.values()) turn.release();
  }
  // E3: a stop recorded while the last step was in flight (an interruption, a lock, a lost connection) is the
  // import's first event, the steps keeping their actual outcomes. Otherwise an execution's result is settled
  // here, where its last write was accepted, so nothing met after it — during the release included — is a
  // cause of its failure or beside one. A dry run settles only after the release.
  if (!dryRun) {
    record.settle();
  }
}
