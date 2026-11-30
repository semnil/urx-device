// SCENE > Recall Safe (F14-S). An item setting is one column of a row's
// selection: a read decodes the column's bits from one read of the selection;
// a write reads the selection, sets or clears the column's bits, keeps every
// other bit as read, and writes the whole value once (O10). A row's [Safe] is
// read only. Every write of a row's selection on one connection runs after the
// one before it ends, a column's read and write as one, so two changes of one
// row never undo each other. Built from the catalog rules.

import { channelIndex } from "../catalog/channels.js";
import { canonicalRequest, integerOf, numericRequest } from "../catalog/decimal.js";
import type { I64Text } from "../catalog/i64.js";
import { RECALL_SAFE_RULES, type RecallSafeKind, type RecallSafeRule } from "../catalog/recall-safe.js";
import type { OperationContext } from "./context.js";
import { OperationFailureError } from "./failure.js";
import type { Reading, WritePlan, WriteResult } from "./results.js";
import type { StoredAddress, StoredValue } from "./rules.js";
import { address, checkedStored, modelOf, readDecoded, readRawValue, readStored, refuse, targetOf, writeRaw, writeStoredAt } from "./setting-io.js";
import type { ParameterAddress } from "./transport.js";

/** A response the selection cannot be read from: no setting value is made up. */
function invalidResponse(): never {
  throw new OperationFailureError({ code: "invalid_response", phase: "response", progress: null });
}

/** The largest selection value: 32 bits. */
const SELECTION_MAX = (1n << 32n) - 1n;

/** The row `target` names on `model`: its kind and y; a refusal before any request otherwise. */
function rowOf(rule: RecallSafeRule, model: string, own: { channel?: unknown; bus?: unknown }): { kind: RecallSafeKind; y: number } {
  const known = modelOf(model);
  if (own.channel !== undefined && own.bus === undefined) {
    const found = channelIndex(known, own.channel);
    return found === undefined ? refuse("invalid_input") : { kind: found.kind === "mono" ? "mono" : "stereo", y: found.index };
  }
  if (own.bus !== undefined && own.channel === undefined && typeof own.bus === "string" && Object.hasOwn(rule.buses, own.bus)) {
    return rule.buses[own.bus] as { kind: RecallSafeKind; y: number };
  }
  return refuse("invalid_input");
}

/** A column's bits on a row, or a refusal: an item the row has no button for is unsupported, an unknown one invalid. */
function maskOf(rule: RecallSafeRule, kind: RecallSafeKind, item: unknown): bigint {
  if (typeof item !== "string" || !Object.values(rule.items).some((items) => Object.hasOwn(items, item))) {
    return refuse("invalid_input");
  }
  const bits = Object.hasOwn(rule.items[kind], item) ? rule.items[kind][item] : undefined;
  return bits === undefined ? refuse("unsupported_operation") : BigInt(bits);
}

/** A selection as stored: an integer of 32 bits, or undefined. */
function selectionValue(raw: I64Text): bigint | undefined {
  const value = /^-?[0-9]+$/.test(raw) ? BigInt(raw) : -1n;
  return value < 0n || value > SELECTION_MAX ? undefined : value;
}

/** A selection as the unit answered it, or an invalid response. */
function selectionOf(raw: I64Text): bigint {
  return selectionValue(raw) ?? invalidResponse();
}

/** The writes of a row's selection in progress, by connection (the transport's `connection`, or the transport) and address: each runs after the one before it ends. */
const queues = new WeakMap<object, Map<string, Promise<unknown>>>();

/** `run` once every earlier write of `at` on this connection has ended, whatever its outcome. */
function exclusive<T>(context: OperationContext, at: ParameterAddress, run: () => Promise<T>): Promise<T> {
  const connection = context.transport.connection ?? context.transport;
  let byAddress = queues.get(connection);
  if (byAddress === undefined) {
    byAddress = new Map();
    queues.set(connection, byAddress);
  }
  const key = `${at.paramId}:${at.x}:${at.y}`;
  const before = byAddress.get(key) ?? Promise.resolve();
  const result = before.then(run, run);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  byAddress.set(key, settled);
  void settled.then(() => {
    if (byAddress.get(key) === settled) byAddress.delete(key);
  });
  return result;
}

/** A column's reading: every bit set, none, or some. */
function columnOf(selection: bigint, mask: bigint): "on" | "off" | "partial" {
  const set = selection & mask;
  return set === mask ? "on" : set === 0n ? "off" : "partial";
}

const itemRule = RECALL_SAFE_RULES["recall-safe.item"];
const safeRule = RECALL_SAFE_RULES["recall-safe.safe"];

/** An item target's row, its selection address and the column's bits; no traffic. */
function resolveItem(model: string, target: unknown): { at: ParameterAddress; mask: bigint } {
  const own = targetOf<{ channel?: unknown; bus?: unknown; item?: unknown }>(target, ["channel", "bus", "item"]);
  const row = rowOf(itemRule, model, own);
  const mask = maskOf(itemRule, row.kind, own.item);
  return { at: address(itemRule.rows[row.kind].select, row.y), mask };
}

/** A column's reading of a stored selection, or undefined where it is no selection. */
function columnValue(raw: I64Text, mask: bigint): "on" | "off" | "partial" | undefined {
  const selection = selectionValue(raw);
  return selection === undefined ? undefined : columnOf(selection, mask);
}

/** The value a write takes: on or off; `partial` is a reading only. */
function requestedOf(requested: unknown): "on" | "off" {
  return requested === "on" || requested === "off" ? requested : refuse("invalid_input");
}

export const recallSafeItem = {
  /** The row and item checked without traffic: the refusal a read would make before any request. */
  check(model: string, target: unknown): void {
    resolveItem(model, target);
  },
  async read(context: OperationContext, target: unknown): Promise<Reading<"on" | "off" | "partial">> {
    const { at, mask } = resolveItem(context.model, target);
    return readDecoded(context, at, (raw) => columnOf(selectionOf(raw), mask));
  },
  /** The address a write sends to, the row's selection, after the same checks; no traffic. */
  writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
    return [resolveItem(model, target).at];
  },
  storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
    return [{ at: resolveItem(model, target).at, kind: "numeric" as const }];
  },
  async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
    const { at } = resolveItem(context.model, target);
    return Object.freeze([await readStored(context, at, "numeric")]);
  },
  /** `stored`, the whole selection, checked and copied before any request, written back as given with no read first. */
  async writeStored(context: OperationContext, target: unknown, given: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
    const { at } = resolveItem(context.model, target);
    const stored = checkedStored([{ at, kind: "numeric" }], given);
    return exclusive(context, at, () => writeStoredAt(context, at, stored));
  },
  /** The address and decoding of a stored selection (a settings file), as the read decodes it; no traffic. */
  locate(model: string, target: unknown): { at: ParameterAddress; text: boolean; decode: (raw: string) => "on" | "off" | "partial" | undefined } {
    const { at, mask } = resolveItem(model, target);
    return { at, text: false, decode: (raw) => columnValue(raw, mask) };
  },
  /** The decoding of a stored selection as a notification carries it, as the read decodes it; no traffic. */
  decoder(model: string, target: unknown): (stored: StoredValue) => "on" | "off" | "partial" | undefined {
    const { mask } = resolveItem(model, target);
    return (stored) => (stored.kind === "numeric" ? columnValue(stored.value, mask) : undefined);
  },
  /** No plan without traffic: the value sent depends on the selection read first (the dry run reads it), so after the static checks it is refused. */
  plan(model: string, target: unknown, requested: "on" | "off"): WritePlan<"on" | "off"> {
    resolveItem(model, target);
    requestedOf(requested);
    return refuse("invalid_input");
  },
  validate(model: string, target: unknown, requested: "on" | "off"): void {
    resolveItem(model, target);
    requestedOf(requested);
  },
  /** The plan with the selection read first, as the write reads it; no write. */
  async dryRun(context: OperationContext, target: unknown, requested: "on" | "off") {
    const { at } = resolveItem(context.model, target);
    const value = requestedOf(requested);
    selectionOf((await readRawValue(context, at)).raw);
    return { requested: value, planned: value, unverified: [] };
  },
  /** One read of the selection, then one write of it with the column's bits set or cleared and every other bit kept. */
  async write(context: OperationContext, target: unknown, requested: "on" | "off"): Promise<WriteResult<"on" | "off">> {
    const { at, mask } = resolveItem(context.model, target);
    const value = requestedOf(requested);
    return exclusive(context, at, async () => {
      const selection = selectionOf((await readRawValue(context, at)).raw);
      const next = value === "on" ? selection | mask : selection & ~mask & SELECTION_MAX;
      return writeRaw(context, at, `${next}`, { requested: value, planned: value });
    });
  },
};

/** A row target's [Safe] or selection address; no traffic. */
function resolveRow(model: string, target: unknown, part: "safe" | "select"): ParameterAddress {
  const own = targetOf<{ channel?: unknown; bus?: unknown }>(target, ["channel", "bus"]);
  const row = rowOf(safeRule, model, own);
  return address(safeRule.rows[row.kind][part], row.y);
}

const resolveSafe = (model: string, target: unknown) => resolveRow(model, target, "safe");
const resolveSelection = (model: string, target: unknown) => resolveRow(model, target, "select");

/** A whole-selection write's integer 0…4294967295, a number or a decimal as the common API takes one, and the request in its own form. */
function selectionRequested<V>(requested: V): { raw: bigint; value: V } {
  const exact = numericRequest(requested);
  const raw = exact === undefined ? undefined : integerOf(exact.exact);
  return raw === undefined || raw < 0n || raw > SELECTION_MAX ? refuse("invalid_input") : { raw, value: canonicalRequest(requested) };
}

export const recallSafeSelection = {
  check(model: string, target: unknown): void {
    resolveSelection(model, target);
  },
  /** One read of the row's selection, as an integer. */
  async read(context: OperationContext, target: unknown): Promise<Reading<number>> {
    const at = resolveSelection(context.model, target);
    return readDecoded(context, at, (raw) => Number(selectionOf(raw)));
  },
  writeAddresses(model: string, target: unknown): readonly ParameterAddress[] {
    return [resolveSelection(model, target)];
  },
  storedAddresses(model: string, target: unknown): readonly StoredAddress[] {
    return [{ at: resolveSelection(model, target), kind: "numeric" as const }];
  },
  async readStored(context: OperationContext, target: unknown): Promise<readonly StoredValue[]> {
    return Object.freeze([await readStored(context, resolveSelection(context.model, target), "numeric")]);
  },
  async writeStored(context: OperationContext, target: unknown, given: readonly StoredValue[]): Promise<WriteResult<readonly StoredValue[]>> {
    const at = resolveSelection(context.model, target);
    const stored = checkedStored([{ at, kind: "numeric" }], given);
    return exclusive(context, at, () => writeStoredAt(context, at, stored));
  },
  /** The address and decoding of a stored selection (a settings file); no traffic. */
  locate(model: string, target: unknown): { at: ParameterAddress; text: boolean; decode: (raw: string) => number | undefined } {
    return { at: resolveSelection(model, target), text: false, decode: (raw) => selectionNumber(raw) };
  },
  decoder(model: string, target: unknown): (stored: StoredValue) => number | undefined {
    resolveSelection(model, target);
    return (stored) => (stored.kind === "numeric" ? selectionNumber(stored.value) : undefined);
  },
  plan<V>(model: string, target: unknown, requested: V): WritePlan<V> {
    resolveSelection(model, target);
    const { value } = selectionRequested(requested);
    return { requested: value, planned: value };
  },
  /** One write of the whole selection as given, with no read first. */
  async write<V>(context: OperationContext, target: unknown, requested: V): Promise<WriteResult<V>> {
    const at = resolveSelection(context.model, target);
    const { raw, value } = selectionRequested(requested);
    return exclusive(context, at, () => writeRaw(context, at, `${raw}`, { requested: value, planned: value }));
  },
};

/** A stored selection as a number, or undefined. */
function selectionNumber(raw: I64Text): number | undefined {
  const selection = selectionValue(raw);
  return selection === undefined ? undefined : Number(selection);
}

export const recallSafeSafe = {
  check(model: string, target: unknown): void {
    resolveSafe(model, target);
  },
  /** The row's [Safe]: on where the value is not 0. */
  async read(context: OperationContext, target: unknown): Promise<Reading<boolean>> {
    const at = resolveSafe(context.model, target);
    return readDecoded(context, at, safeOf);
  },
  locate(model: string, target: unknown): { at: ParameterAddress; text: boolean; decode: (raw: string) => boolean | undefined } {
    return { at: resolveSafe(model, target), text: false, decode: safeOf };
  },
  decoder(model: string, target: unknown): (stored: StoredValue) => boolean | undefined {
    resolveSafe(model, target);
    return (stored) => (stored.kind === "numeric" ? safeOf(stored.value) : undefined);
  },
};

/** A [Safe] as stored: on where the integer is not 0. */
function safeOf(raw: I64Text): boolean | undefined {
  return /^-?[0-9]+$/.test(raw) ? raw !== "0" : undefined;
}
