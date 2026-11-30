// Bus rules (F05-B): master on/fader/balance, MIX type and Pan Link, STEREO
// assignments and identity, x 0 at each bus's representative y. MIX on,
// fader, balance, type, name and color have a partner instance (y + 1) and
// the STREAM identity another slot (y 1). MIX on, fader, balance and type and
// the STREAM name and color write the representative once on the models in
// PARTNER_FOLLOWS, where the partner follows natively (F03-G). A MIX name or
// color write does not move the partner (measured on URX22 and URX44V with
// System 1.5.0.1; URX44 is taken to behave as URX44V, unconfirmed there), so
// it writes the representative and then the partner, on every model. The
// channel STEREO assignment is a channel setting.

import { CHANNEL_COLORS, FADER_LEVEL_RULE, NAME_MAX_CODE_POINTS, PAN_RULE } from "./channels.js";
import { frozen } from "./frozen.js";
import { PARTNER_FOLLOWS } from "./models.js";
import type { BusSettingRule, ChannelSettingRule, ValueRule, WriteGate } from "./rules.js";

export const BUS_TOKENS = frozen(["stereo", "mix-1", "mix-2", "fx-1", "fx-2", "stream", "monitor-1", "monitor-2"] as const);

type Bus = (typeof BUS_TOKENS)[number];
type At = { paramId: number; y: number; write: WriteGate; writes?: readonly number[] };

/** STEREO and FX master settings are single; MIX ones single only where `mixWrite`. */
function master(stereo: number, mix: number, fx: number, mixWrite: WriteGate): { [B in Bus]?: At } {
  return {
    stereo: { paramId: stereo, y: 0, write: true },
    "mix-1": { paramId: mix, y: 0, write: mixWrite },
    "mix-2": { paramId: mix, y: 2, write: mixWrite },
    "fx-1": { paramId: fx, y: 0, write: true },
    "fx-2": { paramId: fx, y: 1, write: true },
  };
}

/** MONITOR 1/2 (F08-M): y m − 1, one write each. */
const monitor = (paramId: number): { [B in Bus]?: At } => ({
  "monitor-1": { paramId, y: 0, write: true },
  "monitor-2": { paramId, y: 1, write: true },
});

const mixOnly = (paramId: number, write: WriteGate): { [B in Bus]?: At } => ({
  "mix-1": { paramId, y: 0, write },
  "mix-2": { paramId, y: 2, write },
});

const bus = (address: { [B in Bus]?: At }, value: ValueRule): BusSettingRule => ({
  target: "bus",
  known: BUS_TOKENS,
  address,
  value,
});

export const BUS_RULES = frozen({
  "bus.on": bus({ ...master(582, 675, 338, PARTNER_FOLLOWS), ...monitor(723) }, { kind: "switch" }),
  "bus.fader": bus({ ...master(581, 674, 337, PARTNER_FOLLOWS), ...monitor(724) }, FADER_LEVEL_RULE),
  "bus.balance": bus(master(583, 676, 339, PARTNER_FOLLOWS), PAN_RULE),
  "bus.type": bus(mixOnly(587, PARTNER_FOLLOWS), { kind: "choice", choices: ["vari", "fixed"] }),
  "bus.pan-link": bus(mixOnly(589, true), { kind: "switch" }),
  "bus.stereo-assign": bus(
    {
      "mix-1": { paramId: 677, y: 0, write: true },
      "mix-2": { paramId: 677, y: 2, write: true },
      "fx-1": { paramId: 340, y: 0, write: true },
      "fx-2": { paramId: 340, y: 1, write: true },
    },
    { kind: "switch" },
  ),
  "bus.name": bus(
    {
      stereo: { paramId: 494, y: 0, write: true },
      "mix-1": { paramId: 584, y: 0, write: true, writes: [0, 1] },
      "mix-2": { paramId: 584, y: 2, write: true, writes: [2, 3] },
      "fx-1": { paramId: 333, y: 0, write: true },
      "fx-2": { paramId: 333, y: 1, write: true },
      stream: { paramId: 702, y: 0, write: PARTNER_FOLLOWS },
    },
    { kind: "name", maxCodePoints: NAME_MAX_CODE_POINTS },
  ),
  "bus.color": bus(
    {
      stereo: { paramId: 496, y: 0, write: true },
      "mix-1": { paramId: 586, y: 0, write: true, writes: [0, 1] },
      "mix-2": { paramId: 586, y: 2, write: true, writes: [2, 3] },
      "fx-1": { paramId: 335, y: 0, write: true },
      "fx-2": { paramId: 335, y: 1, write: true },
      stream: { paramId: 704, y: 0, write: PARTNER_FOLLOWS },
    },
    { kind: "choice", choices: CHANNEL_COLORS },
  ),
} as const satisfies Record<string, BusSettingRule>);

/** The input channel's STEREO assignment: mono 142 / fixed stereo 269. */
export const CHANNEL_STEREO_ASSIGN_RULE = frozen({
  target: "channel",
  address: { mono: 142, stereo: 269 },
  value: { kind: "switch" },
} as const satisfies ChannelSettingRule);
