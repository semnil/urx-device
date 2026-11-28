// The conditions a dry run's unsent writes can change (O13, W4, K40), by the
// setting and target each one names: kept in planned order for one preview,
// a CURRENT import's own steps and a command file's lines alike. A later
// write's prerequisite such a write can change is unverified rather than
// checked against what the device holds now. The set only grows; nothing is
// predicted or simulated.

import type { UnverifiedCondition } from "../operations/results.js";

/** A write that is planned and not sent: the setting and the target it names. */
export interface PlannedWrite {
  readonly setting: string;
  readonly target: object | null;
}

/**
 * The prerequisite conditions earlier planned steps can change (O13, K40), by
 * what they affect: an FX bus's type write changes its type and resets Room
 * Size; a Room Size write changes the Reverb Time conversion; an EQ Type
 * write changes the GEQ type; a Limit write changes that side's range, and a
 * Link write copies the Limit to the other side; a Follow USB write changes
 * Follow USB. The set only grows; a later step does not clear it.
 */
export class PendingEffects {
  readonly #conditions = new Map<string, Set<UnverifiedCondition>>();

  #mark(key: string, ...conditions: UnverifiedCondition[]): void {
    const set = this.#conditions.get(key) ?? new Set<UnverifiedCondition>();
    for (const condition of conditions) set.add(condition);
    this.#conditions.set(key, set);
  }

  /** Records an unsent write's effects. */
  add(step: PlannedWrite): void {
    const target = (step.target ?? {}) as { bus?: string; side?: string; parameter?: string };
    switch (step.setting) {
      case "bus.fx.type":
        this.#mark(`fx ${target.bus}`, "fx_type_matches", "revx_room_size");
        break;
      case "bus.fx.parameter":
        if (target.parameter === "room-size") this.#mark(`fx ${target.bus}`, "revx_room_size");
        break;
      case "bus.eq.type":
        this.#mark(`geq ${target.bus}`, "geq_type_selected");
        break;
      case "bus.geq.limit":
        this.#mark(`limit ${target.bus} ${target.side}`, "geq_limit_allows_gain");
        break;
      case "bus.geq.link":
        this.#mark(`limit ${target.bus} left`, "geq_limit_allows_gain");
        this.#mark(`limit ${target.bus} right`, "geq_limit_allows_gain");
        break;
      case "device.follow-usb":
        this.#mark("device", "follow_usb_off");
        break;
    }
  }

  /** The conditions of `step`'s prerequisites that a recorded write can change. */
  affecting(step: PlannedWrite): ReadonlySet<UnverifiedCondition> {
    const target = (step.target ?? {}) as { bus?: string; side?: string };
    const keys =
      step.setting === "bus.fx.parameter"
        ? [`fx ${target.bus}`]
        : step.setting.startsWith("bus.geq.")
          ? [`geq ${target.bus}`, `limit ${target.bus} ${target.side}`]
          : step.setting === "device.sample-rate"
            ? ["device"]
            : [];
    return new Set(keys.flatMap((key) => [...(this.#conditions.get(key) ?? [])]));
  }
}
