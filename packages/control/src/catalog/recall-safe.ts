// SCENE > Recall Safe (F14-S): what a scene recall leaves as it stands, row by
// row. A row is a channel or a bus; each has a [Safe], which the unit takes from
// its own panel alone (read only here), and a selection of parameters, one value
// whose bits the unit's screen shows as columns. A column is read and written on
// its own: a write reads the row's selection, sets or clears the column's bits,
// keeps every other bit as read, and writes the whole value. The whole selection
// is also read and written as one integer, for a consumer that tracks what the
// unit holds where a read cannot be trusted (a linked pair's rows). Measured on
// URX44V with System 1.5.0.1 (every column) and URX22 (every row's Name and
// [Safe]; a channel's Name written); URX44 is taken as URX44V. Consumed by
// urx-router; urx-cli exposes no command.

import { frozen } from "./frozen.js";
import type { ChoiceRule, GridRule, SwitchRule } from "./rules.js";

/** The kinds of row, each with its own columns. */
export type RecallSafeKind = "mono" | "stereo" | "fx" | "mix" | "stereo-bus" | "stream";

/** A row's two addresses (x 0): its [Safe] and its selection. */
export interface RecallSafeAddresses {
  readonly safe: number;
  readonly select: number;
}

const CHANNEL_ITEMS = {
  "ch-level": 0x1,
  "ch-on": 0x2,
  "to-st": 0xc,
  "to-mix": 0xff0,
  "to-fx": 0x3000,
  source: 0x10000,
  ha: 0x60000,
  name: 0x100000,
  "rec-point": 0x8000000,
} as const;

/**
 * A Recall Safe setting (F14-S): a channel row `{channel}` at the channel's own
 * y, or a bus row `{bus}` at `buses`; an item setting names a column of the row
 * with `item`, whose bits are `items` of the row's kind.
 */
export interface RecallSafeRule {
  readonly target: "recall-safe-item" | "recall-safe-row";
  readonly rows: Readonly<Record<RecallSafeKind, RecallSafeAddresses>>;
  /** The bus rows, in the canonical bus order: their kind and y. */
  readonly buses: Readonly<Record<string, { readonly kind: RecallSafeKind; readonly y: number }>>;
  /** Each kind's columns and their bits; a column the row has no button for is absent. */
  readonly items: Readonly<Record<RecallSafeKind, Readonly<Record<string, number>>>>;
  readonly value: SwitchRule | ChoiceRule | GridRule;
}

const ROWS: Readonly<Record<RecallSafeKind, RecallSafeAddresses>> = {
  mono: { safe: 744, select: 745 },
  stereo: { safe: 746, select: 747 },
  fx: { safe: 748, select: 749 },
  "stereo-bus": { safe: 752, select: 753 },
  mix: { safe: 754, select: 755 },
  stream: { safe: 756, select: 757 },
};

const BUSES = {
  stereo: { kind: "stereo-bus", y: 0 },
  "mix-1": { kind: "mix", y: 0 },
  "mix-2": { kind: "mix", y: 2 },
  "fx-1": { kind: "fx", y: 0 },
  "fx-2": { kind: "fx", y: 1 },
  stream: { kind: "stream", y: 0 },
} as const satisfies Record<string, { kind: RecallSafeKind; y: number }>;

const ITEMS: Readonly<Record<RecallSafeKind, Readonly<Record<string, number>>>> = {
  mono: { ...CHANNEL_ITEMS, processing: 0x7e00000 },
  stereo: { ...CHANNEL_ITEMS, processing: 0x12000000 },
  fx: { "ch-level": 0x1, "ch-on": 0x2, "to-st": 0xc, "to-mix": 0xff0, name: 0x100000 },
  mix: { "ch-level": 0x1, "ch-on": 0x2, "to-st": 0xc, name: 0x100000, processing: 0x2400000 },
  "stereo-bus": { "ch-level": 0x1, "ch-on": 0x2, "to-st": 0x4, name: 0x100000, processing: 0x2400000 },
  stream: { source: 0x10000, name: 0x100000, processing: 0x20000000 },
};

/** The values a column reads: every bit set, none, or some (a value no write takes). */
export const RECALL_SAFE_ITEM_VALUES = frozen(["off", "on", "partial"] as const);

export const RECALL_SAFE_RULES = frozen({
  "recall-safe.item": {
    target: "recall-safe-item",
    rows: ROWS,
    buses: BUSES,
    items: ITEMS,
    value: { kind: "choice", choices: RECALL_SAFE_ITEM_VALUES },
  },
  // The whole selection, for a consumer that tracks what the unit holds where a read cannot be trusted (a linked pair's
  // rows: the unit copies and changes them with no notification, and their reads keep old values).
  "recall-safe.selection": {
    target: "recall-safe-row",
    rows: ROWS,
    buses: BUSES,
    items: ITEMS,
    value: { kind: "grid", unit: null, min: 0, max: 4294967295, scale: 1 },
  },
  "recall-safe.safe": {
    target: "recall-safe-row",
    rows: ROWS,
    buses: BUSES,
    items: ITEMS,
    value: { kind: "switch" },
  },
} as const satisfies Record<string, RecallSafeRule>);
