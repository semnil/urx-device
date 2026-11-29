// The one structured operation failure (K3): semantic operations reject with
// it, preserving the actual cause, where it occurred and the evidence the
// operation had established.

import type { LifecyclePhase } from "./lifecycle.js";
import type { NativeRequestPhase } from "./native.js";

/** E2 cause identifiers a shared operation can report. */
export type OperationCause =
  | "invalid_input"
  | "unsupported_operation"
  | "precondition_failed"
  | "not_connected"
  | "connection_lost"
  | "send_timeout"
  | "response_timeout"
  | "teardown_timeout"
  | "device_rejected"
  | "invalid_response"
  | "notification_overflow"
  | "input_closed"
  | "input_error"
  | "output_error"
  | "output_timeout"
  | "interrupted"
  | "internal_error";

/** Where an operation failed: a request phase, or before any request. */
export type OperationPhase = NativeRequestPhase | "preparation";

/**
 * A cause an operation found after it had already stopped for another (E3): the
 * failure of a request it had sent, or a condition it found. The first
 * stopping cause stays the failure's code; this is what the caller reports
 * beside it.
 */
export interface LaterCause {
  readonly code: OperationCause;
  /**
   * Where it occurred: an operation phase, or the lifecycle phase of a
   * lifecycle record's failure that names no request phase
   * (`cleanupFailureOf`).
   */
  readonly phase: OperationPhase | LifecyclePhase;
}

/** The serializable failure payload; it never relies on class identity. */
export interface OperationFailure<P = unknown> {
  readonly code: OperationCause;
  readonly phase: OperationPhase;
  /** Typed execution evidence, or null when none exists. */
  readonly progress: P | null;
  /** A cause found after `code` had stopped the operation; absent when there is none. */
  readonly later?: LaterCause;
  /**
   * Set where the failure is the operation's cancellation — its owner's, or a
   * guard's latched stop — reported with its first stopping cause as `code`:
   * nothing failed of its own. `failureOf` sets it for a cancelled request,
   * and a transport adapter for a subscription lifecycle its cancellation
   * stopped (`TransportSubscription`).
   */
  readonly cancelled?: true;
  /**
   * Where the owner had cancelled the operation's context by the time the
   * operation reported this failure: how many of `code` and `later`, in that
   * order, the operation met before that cancellation (the cancellation
   * itself not counted). An operation can report a failure well after it
   * met it, having first released what it held (`ConsoleLockGuard.open`), so
   * an owner that records its cancellation when it asks for it reports these
   * first and the rest after it (E3). Absent where the owner had not
   * cancelled: both were met before any cancellation. `ConsoleLockGuard.open`
   * and `begin` set it.
   */
  readonly beforeCancel?: 0 | 1 | 2;
}

/** The single failure type of shared operations (K3-B). */
export class OperationFailureError<P = unknown> extends Error {
  readonly failure: OperationFailure<P>;

  constructor(failure: OperationFailure<P>) {
    // The message names the identifier only; no device data or raw text.
    super(`operation failed: ${failure.code} (${failure.phase})`);
    this.name = "OperationFailureError";
    this.failure = failure;
  }
}

/**
 * The marks a failure carries beyond its code, phase and progress (`later`,
 * `cancelled`, `beforeCancel`), for an operation that reports the same
 * failure with its own progress: spread into the new failure, they keep a
 * cancellation told apart from a failure of its own, keep the cause found
 * after the stop, and keep a failure met before the owner's cancellation.
 */
export function marksOf(failure: OperationFailure | undefined): Pick<OperationFailure, "later" | "cancelled" | "beforeCancel"> {
  return {
    ...(failure?.later === undefined ? {} : { later: failure.later }),
    ...(failure?.cancelled === true ? { cancelled: true as const } : {}),
    ...(failure?.beforeCancel === undefined ? {} : { beforeCancel: failure.beforeCancel }),
  };
}

/** The structured failure of `error`, if it carries one, else undefined. */
export function operationFailureOf(error: unknown): OperationFailure | undefined {
  return error instanceof OperationFailureError ? error.failure : undefined;
}
