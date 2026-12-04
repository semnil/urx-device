// The Console Lock write guard (F20-L-A). One guard belongs to one logical
// operation, or to one write-containing run: it registers its subscription
// to the lock, at the catalog's address, before any lock read, and each
// write operation under it begins with one fresh strict read. A locked read,
// a lock notification, or an invalid lock notification latches a stop that
// never clears; the setting writes of every operation attached to the guard
// are then refused at the send boundary and the attached operations
// cancelled. Once its release starts, the guard latches nothing.
// No polling, unlock, bypass or password access; it reads nothing else.

import { marksOf, OperationFailureError, operationFailureOf, type OperationCause, type OperationFailure } from "./failure.js";
import { nextMoment, type ContextStop, type OperationContext, type WriteGuard } from "./context.js";
import { cleanupFailureOf } from "./lifecycle.js";
import { readSetting } from "./registry.js";
import { address } from "./setting-io.js";
import type { ParameterAddress, Transport, TransportNotification, TransportOperation, TransportSubscription } from "./transport.js";
import { DEVICE_RULES } from "../catalog/device.js";

const LOCK_RULE = DEVICE_RULES["device.console-lock"];

/** The Console Lock address (F20-L-A), the one the catalog reads it at. */
export const CONSOLE_LOCK_ADDRESS: ParameterAddress = Object.freeze(address(LOCK_RULE.address.paramId, LOCK_RULE.address.y));

const sameAddress = (a: ParameterAddress, b: ParameterAddress) => a.paramId === b.paramId && a.x === b.x && a.y === b.y;

export class ConsoleLockGuard implements WriteGuard {
  /** The connection the lock subscription is on; every write under the guard uses it. */
  readonly #transport: Transport;
  readonly #operation: TransportOperation;
  readonly #attached = new Set<OperationContext>();
  #subscription: TransportSubscription | undefined;
  #stop: OperationCause | undefined;
  /** When the guard latched its stop (`nextMoment`). */
  #stopAt: number | undefined;
  #released: Promise<void> | undefined;
  /** Set as the release starts, before it lets go of the subscription: from then on the guard latches nothing. */
  #releasing = false;

  private constructor(transport: Transport, operation: TransportOperation) {
    this.#transport = transport;
    this.#operation = operation;
  }

  /**
   * Registers the guard's lock subscription on the context's connection
   * (K9): it settles once the registration is accepted, and nothing is read
   * yet. A refused admission or a failed registration rejects with its
   * cause, the guard's own resources released; where that release fails
   * too, its code is the failure's `progress.cleanup`. A failure the
   * registration's own cleanup settled — the transport's unregistration of
   * what it had registered, a cancelled registration's automatic one among
   * them — is the failure's `later`, unless the registration's failure
   * already carries one (`cleanupFailureOf`). Where the owner cancels
   * `context` while the guard releases itself after a failure of its own,
   * the failure is marked `beforeCancel`: it was met before that cancellation.
   */
  static async open(context: OperationContext): Promise<ConsoleLockGuard> {
    let operation: TransportOperation;
    try {
      operation = context.transport.createOperation();
    } catch {
      throw ordered(context, { code: "internal_error", phase: "admission", progress: null }, [nextMoment()]);
    }
    const guard = new ConsoleLockGuard(context.transport, operation);
    try {
      guard.#subscription = context.transport.prepareSubscription([CONSOLE_LOCK_ADDRESS], operation, (notification) => guard.#deliver(notification));
      await guard.#subscription.activate();
    } catch (error) {
      // The registration's failure, and the cause its own cleanup settled, are met now; the release can take as
      // long as it takes, an owner's cancellation meanwhile coming after them.
      const at = nextMoment();
      // The failed registration is the first failure; a failing release is reported beside it.
      const cleanup = await guard.release().then(
        () => null,
        (failure: unknown) => operationFailureOf(failure)?.code ?? "internal_error",
      );
      const failure = operationFailureOf(error);
      const unregistration = failure?.later === undefined ? cleanupFailureOf(failure?.progress) : undefined;
      const reported: OperationFailure<{ cleanup: OperationCause }> = {
        code: failure?.code ?? "internal_error",
        phase: failure?.phase ?? "admission",
        progress: cleanup === null ? null : { cleanup },
        ...marksOf(failure),
        ...(unregistration === undefined ? {} : { later: unregistration }),
      };
      // A cancelled registration is the cancellation itself, not a failure met before it.
      throw ordered(context, reported, failure?.cancelled === true ? [undefined] : [at, at]);
    }
    return guard;
  }

  /** The latched stop, once there is one; it never clears. */
  get stop(): OperationCause | undefined {
    return this.#stop;
  }

  /**
   * Begins one write operation under the guard: attaches `context`, then
   * makes its one fresh strict lock read. A locked unit, a latched stop, or
   * a failed read rejects (the context detached), and no setting is sent;
   * a stop latched before the rejection is its cause. Where the operation
   * had already stopped and the sent lock read then failed of its own, that
   * failure is the failure's `later` (E3), whatever its code; a read the stop
   * cancelled has none, and a lock the guard found is its own `stop`.
   * A context on another connection than the guard's is refused before any
   * request: the lock it observes would not be that connection's. A guard
   * released before the lock read, or while it was in flight, observes no
   * lock: the operation is refused alike, before or after that read.
   * The returned function detaches the context once its operation is done.
   */
  async begin(context: OperationContext): Promise<() => void> {
    const detach = () => {
      this.#attached.delete(context);
    };
    if (this.#released !== undefined || context.transport !== this.#transport) {
      throw ordered(context, { code: "internal_error", phase: "preparation", progress: null }, [nextMoment()]);
    }
    context.guardWrites(this);
    this.#attached.add(context);
    // The lock read's failure, kept apart from the guard's stops, with the stop as it stood when the failure
    // arrived and when it arrived: what happens before the catch below runs is after it.
    let read: { readonly failure: OperationFailure; readonly stop: ContextStop | undefined; readonly at: number } | undefined;
    try {
      this.#refuseIfStopped();
      const reading = await readSetting(context, "device.console-lock", {}).catch((error: unknown) => {
        const failure = operationFailureOf(error);
        const at = nextMoment();
        read = failure === undefined ? undefined : { failure, stop: context.stops[0], at };
        throw error;
      });
      if (reading.value) {
        this.#latch("precondition_failed");
      }
      this.#refuseIfStopped();
    } catch (error) {
      detach();
      // The operation's first stopping cause stays the code, whatever the lock read then returned, and
      // the read's own failure goes beside it.
      const failure = operationFailureOf(error);
      if (failure === undefined) {
        throw error;
      }
      // A read that failed of its own before any stop is the first failure, whatever stopped the operation after it.
      const stop = read !== undefined ? read.stop : context.stops[0];
      if (stop !== undefined) {
        // When the stop came; the owner's cancellation is not a cause met before itself.
        const stopAt = stop.owner ? undefined : stop.at;
        const own = read !== undefined && read.failure.cancelled !== true ? read : undefined;
        if (failure.code !== stop.cause || own !== undefined) {
          const later = own === undefined ? {} : { later: { code: own.failure.code, phase: own.failure.phase } };
          throw ordered(context, { code: stop.cause, phase: failure.phase, progress: failure.progress, ...later }, [stopAt, own?.at]);
        }
        throw ordered(context, failure, [stopAt]);
      }
      // Nothing had stopped this context: the read's own failure, or the guard's stop latched before it was attached.
      throw ordered(context, failure, [read?.at ?? this.#stopAt ?? nextMoment()]);
    }
    // A guard released while the lock was read observes no lock any more, whatever the read returned: refused as
    // one released before it. A stop latched before the release stays the cause, above.
    if (this.#released !== undefined) {
      detach();
      throw ordered(context, { code: "internal_error", phase: "preparation", progress: null }, [nextMoment()]);
    }
    return detach;
  }

  /**
   * Releases the guard's subscription and owner; repeated calls join one
   * completion, which rejects with the first failure (the subscription's,
   * then the owner's).
   */
  release(): Promise<void> {
    this.#released ??= (async () => {
      this.#releasing = true;
      this.#attached.clear();
      let failure: unknown;
      try {
        await this.#subscription?.release();
      } catch (error) {
        failure = error;
      }
      try {
        this.#operation.finish();
      } catch {
        failure ??= new OperationFailureError({ code: "internal_error", phase: "preparation", progress: null });
      }
      if (failure !== undefined) {
        throw failure;
      }
    })();
    return this.#released;
  }

  #refuseIfStopped(): void {
    if (this.#stop !== undefined) {
      throw new OperationFailureError({ code: this.#stop, phase: "preparation", progress: null });
    }
  }

  /** Strict: 0 unlocked, 1 locked; any other value or kind at the lock address is invalid. */
  #deliver(notification: TransportNotification): void {
    if (notification.kind === "numeric" && sameAddress(notification.address, CONSOLE_LOCK_ADDRESS)) {
      if (notification.value === "1") {
        this.#latch("precondition_failed");
      } else if (notification.value !== "0") {
        this.#latch("invalid_response");
      }
    } else if (notification.kind === "text" && sameAddress(notification.address, CONSOLE_LOCK_ADDRESS)) {
      this.#latch("invalid_response");
    }
  }

  /** Latches `cause` unless a stop is latched or the guard is released: a released guard observes no lock. */
  #latch(cause: OperationCause): void {
    if (this.#stop !== undefined || this.#releasing) {
      return;
    }
    this.#stop = cause;
    this.#stopAt = nextMoment();
    for (const context of this.#attached) {
      context.latch(cause);
    }
  }
}

/**
 * `failure` to throw, with how many of its `code` and `later`, met at `ats`
 * in that order (undefined for one that is the owner's cancellation itself),
 * came before the owner first cancelled `context`, where the owner has
 * cancelled it by now (`OperationFailure.beforeCancel`).
 */
function ordered(context: OperationContext, failure: OperationFailure, ats: readonly (number | undefined)[]): OperationFailureError {
  const { beforeCancel: _, ...rest } = failure;
  const cancelledAt = context.cancelledAt;
  if (cancelledAt === undefined) {
    return new OperationFailureError(rest);
  }
  let count = 0;
  for (const at of ats.slice(0, failure.later === undefined ? 1 : 2)) {
    if (at === undefined || at > cancelledAt) {
      break;
    }
    count += 1;
  }
  return new OperationFailureError({ ...rest, beforeCancel: count as 0 | 1 | 2 });
}
