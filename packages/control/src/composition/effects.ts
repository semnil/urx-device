// The conditions a dry run's unsent writes can change (O13, W4, K40), by the
// setting and target each one names: kept in planned order for one preview,
// a CURRENT import's own steps and a command file's lines alike. A later
// write's prerequisite such a write can change is unverified rather than
// checked against what the device holds now. The set only grows; nothing is
// predicted or simulated.

import type { AffectedConditions, InsertHolderMark, UnverifiedCondition } from "../operations/results.js";

/**
 * A write that is planned and not sent: the setting, the target it names, and
 * the value it requests where an effect depends on it (a Follow USB write that
 * requests Off cannot change the rate; one that names no value is taken as
 * possibly On).
 */
export interface PlannedWrite {
  readonly setting: string;
  readonly target: object | null;
  readonly requested?: unknown;
}

/**
 * The prerequisite conditions earlier planned steps can change (O13, K40), by
 * what they affect: an FX bus's type write changes its type and resets Room
 * Size; a Room Size write changes the Reverb Time conversion; an EQ Type
 * write changes the GEQ type; a Limit write changes that side's range, and a
 * Link write copies the Limit to the other side; a Follow USB write changes
 * Follow USB; a sample-rate write, and a Follow USB write that can turn it On,
 * change the rate a CURRENT import checks against its file (L3). An
 * Insert-FX type write changes its holder's selector; a stereo-link write
 * clears or copies both members' (F03-J); a rate change can deselect any
 * holder's effect above its ceiling. An Insert-FX parameter's check of its
 * own holder then has its type unverified, and of the domain's other holders
 * its layout (F06-P-A). The set only grows; a later step does not clear it.
 */
export class PendingEffects {
  readonly #conditions = new Map<string, Set<UnverifiedCondition>>();
  /** The Insert-FX holders a recorded write can change: `input N`, `output BUS`, or a domain's `*`. */
  readonly #holders = new Set<string>();

  #mark(key: string, ...conditions: UnverifiedCondition[]): void {
    const set = this.#conditions.get(key) ?? new Set<UnverifiedCondition>();
    for (const condition of conditions) set.add(condition);
    this.#conditions.set(key, set);
  }

  /** Records an unsent write's effects. */
  add(step: PlannedWrite): void {
    const target = (step.target ?? {}) as { bus?: string; side?: string; parameter?: string; channel?: number };
    switch (step.setting) {
      case "channel.insert-fx.type":
        this.#holders.add(`input ${target.channel}`);
        break;
      case "bus.insert-fx.type":
        this.#holders.add(`output ${target.bus}`);
        break;
      case "channel.stereo-link":
        // The pair's primary and its partner.
        this.#holders.add(`input ${target.channel}`);
        this.#holders.add(`input ${(target.channel as number) + 1}`);
        break;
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
      case "device.sample-rate":
        this.#mark("rate", "file_rate_matches");
        this.#rateChange();
        break;
      case "device.follow-usb":
        this.#mark("device", "follow_usb_off");
        if (step.requested !== false) {
          this.#mark("rate", "file_rate_matches");
          this.#rateChange();
        }
        break;
    }
  }

  /** A rate change can deselect an Insert-FX effect above its rate ceiling, on any holder. */
  #rateChange(): void {
    this.#holders.add("input *");
    this.#holders.add("output *");
  }

  /**
   * An Insert-FX parameter's affected checks: its own holder's type, then the
   * other holders' layouts, and the domain's holders a recorded write can
   * change, so that a conflict at any other holder still stops it.
   */
  #insertAffecting(domain: "input" | "output", own: string): AffectedConditions {
    const every = this.#holders.has(`${domain} *`);
    const type = every || this.#holders.has(`${domain} ${own}`);
    const layout = every || [...this.#holders].some((key) => key.startsWith(`${domain} `) && key !== `${domain} ${own}`);
    const holders = [...this.#holders].filter((key) => key.startsWith(`${domain} `)).map((key) => `insert-holder ${key}` as InsertHolderMark);
    return new Set<UnverifiedCondition | InsertHolderMark>([
      ...(type ? ["insert_type_matches" as const] : []),
      ...(layout ? ["insert_layout_compatible" as const] : []),
      ...holders,
    ]);
  }

  /** The conditions of `step`'s prerequisites that a recorded write can change. */
  affecting(step: PlannedWrite): AffectedConditions {
    const target = (step.target ?? {}) as { bus?: string; side?: string; channel?: number };
    if (step.setting === "channel.insert-fx.parameter") {
      return this.#insertAffecting("input", `${target.channel}`);
    }
    if (step.setting === "bus.insert-fx.parameter") {
      return this.#insertAffecting("output", `${target.bus}`);
    }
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

  /** The conditions of a CURRENT import's check of its file's rate (L3) that a recorded write can change. */
  affectingFileRate(): ReadonlySet<UnverifiedCondition> {
    return new Set(this.#conditions.get("rate") ?? []);
  }
}
