// Knob assignments (F12-K): one logical setting of three strings, read and
// written in function → parameter1 → parameter2 order. A read fails whole
// on any component failure (O12); a write keeps the accepted steps, reports
// the failed one and leaves the rest unsent (O11). No pre-read, equality
// skip, bank change or rollback.

import { KNOB_RULES } from "../catalog/integration-panel.js";
import type { KnobAssignment, KnobAssignmentReading } from "../catalog/settings.js";
import type { OperationContext } from "./context.js";
import { marksOf, OperationFailureError } from "./failure.js";
import type { CompositeReadProgress, CompositeStep, Reading, WritePlan, WriteProgress, WriteResult } from "./results.js";
import type { StoredAddress, StoredValue } from "./rules.js";
import type { ParameterAddress } from "./transport.js";
import { address, checkedStored, modelOf, readStored, readTextDecoded, refuse, targetOf, writeStoredAt, writeText } from "./setting-io.js";

const rule = KNOB_RULES["knob.assignment"];

function slot(model: string, target: unknown): number {
  modelOf(model);
  const own = targetOf<{ bank?: unknown; knob?: unknown }>(target, ["bank", "knob"]);
  const knob = rule.knobs.indexOf(own.knob as (typeof rule.knobs)[number]);
  if (typeof own.bank !== "number" || !Number.isInteger(own.bank) || own.bank < 1 || own.bank > rule.banks || knob < 0) {
    return refuse("invalid_input");
  }
  return (own.bank - 1) * rule.knobs.length + knob;
}

function triple(value: unknown): readonly [string, string, string] {
  const own = targetOf<{ function?: unknown; parameter1?: unknown; parameter2?: unknown }>(value, ["function", "parameter1", "parameter2"]);
  const found = rule.triples.find((each) => each[0] === own.function && each[1] === own.parameter1 && each[2] === own.parameter2);
  return found ?? refuse("invalid_input");
}

/** The validated triple, detached from the caller's object and frozen, with its steps in catalog order. */
function planOf(requested: unknown) {
  const values = triple(requested);
  const value: KnobAssignment = Object.freeze({ function: values[0], parameter1: values[1], parameter2: values[2] }) as KnobAssignment;
  const steps: readonly CompositeStep[] = Object.freeze(
    rule.components.map((component, index) =>
      Object.freeze({ component: component.name, requested: values[index] as string, planned: values[index] as string, outcome: "not_sent" as const }),
    ),
  );
  return { value, values, steps };
}

/**
 * Runs `step` for each component in order. Stopped before or between
 * component requests, no component is to blame and the failure is the
 * operation's cancellation; a failed request fails the
 * whole read with its own cause and names that component (O12), no value
 * read before it exposed.
 */
async function eachComponent(context: OperationContext, step: (component: (typeof rule.components)[number]) => Promise<void>): Promise<void> {
  for (const component of rule.components) {
    if (context.stopping !== undefined) {
      // The operation's cancellation, as a request the transport cancelled reports it.
      throw new OperationFailureError<CompositeReadProgress>({ code: context.stopping, phase: "preparation", progress: { failedComponent: null }, cancelled: true });
    }
    try {
      await step(component);
    } catch (error) {
      if (!(error instanceof OperationFailureError)) {
        throw error;
      }
      throw new OperationFailureError<CompositeReadProgress>({
        code: error.failure.code,
        phase: error.failure.phase,
        progress: { failedComponent: component.name },
        ...marksOf(error.failure),
      });
    }
  }
}

/**
 * The failure of a write whose step `index` failed: the steps accepted
 * before it kept, that one with its outcome (and the unit's code for a
 * rejection), the rest unsent (O11).
 */
function stepFailure<V>(error: unknown, steps: CompositeStep[], index: number, plan: WritePlan<V>): unknown {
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

export const knobAssignment = {
  /** The bank and knob checked without traffic: the refusal a read would make before any request. */
  check(model: string, target: unknown): void {
    slot(model, target);
  },
  /** The three addresses a write sends to, its components' in write order, after the same checks; no traffic. */
  writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
    const y = slot(model, target);
    return rule.components.map((component) => address(component.paramId, y));
  },
  /** Those addresses, each of which stores a string; no traffic. */
  storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
    const y = slot(model, target);
    return rule.components.map((component) => ({ at: address(component.paramId, y), kind: "text" as const }));
  },
  async read(context: OperationContext, target: unknown): Promise<Reading<KnobAssignmentReading>> {
    const y = slot(context.model, target);
    const components: Record<string, Reading<string>> = {};
    await eachComponent(context, async (component) => {
      // An actual string each; an empty string is a value.
      components[component.name] = await readTextDecoded(context, address(component.paramId, y), (text) => text);
    });
    const value = components as unknown as KnobAssignmentReading;
    return { value, observedAt: value.parameter2.observedAt };
  },
  /** The three strings stored, as the unit returns them, any triple included; failing whole as `read` does. */
  async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
    const y = slot(context.model, target);
    const stored: StoredValue[] = [];
    await eachComponent(context, async (component) => {
      stored.push(await readStored(context, address(component.paramId, y), "text"));
    });
    return Object.freeze(stored);
  },
  /**
   * The three strings of `stored`, checked and copied before any request,
   * written back as given, any triple included, in order: one step each,
   * kept and reported as `write` does.
   */
  async writeStored(context: OperationContext, target: unknown, given: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
    const y = slot(context.model, target);
    const stored = checkedStored(
      rule.components.map((component) => ({ at: address(component.paramId, y), kind: "text" as const })),
      given,
    );
    const steps: CompositeStep[] = rule.components.map((component, index) => {
      const value = (stored[index] as StoredValue).value;
      return { component: component.name, requested: value, planned: value, outcome: "not_sent" as const };
    });
    for (const [index, component] of rule.components.entries()) {
      try {
        await writeStoredAt(context, address(component.paramId, y), stored, index);
        steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
      } catch (error) {
        throw stepFailure(error, steps, index, { requested: stored, planned: stored });
      }
    }
    return { requested: stored, planned: stored, outcome: "accepted", steps };
  },
  plan(model: string, target: unknown, requested: KnobAssignment): WritePlan<KnobAssignment> {
    slot(model, target);
    const { value, steps } = planOf(requested);
    return { requested: value, planned: value, steps };
  },
  async write(context: OperationContext, target: unknown, requested: KnobAssignment): Promise<WriteResult<KnobAssignment>> {
    const y = slot(context.model, target);
    // One plan for the whole write: the sent strings, the steps and the results never follow later edits of `requested`.
    const { value, values, steps: planned } = planOf(requested);
    const steps: CompositeStep[] = [...planned];
    for (const [index, component] of rule.components.entries()) {
      try {
        await writeText(context, address(component.paramId, y), values[index] as string, { requested: values[index], planned: values[index] });
        steps[index] = { ...(steps[index] as CompositeStep), outcome: "accepted" };
      } catch (error) {
        throw stepFailure(error, steps, index, { requested: value, planned: value });
      }
    }
    return { requested: value, planned: value, outcome: "accepted", steps };
  },
};
