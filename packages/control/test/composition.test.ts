import { describe, expect, it } from "vitest";
import { MONO_CHANNELS } from "../src/catalog/channels.js";
import { EQ_BANDS } from "../src/catalog/eq.js";
import { FX_RETURN_RULES } from "../src/catalog/fx-return.js";
import { INSERT_FX_PARAMETER_RULES } from "../src/catalog/insert-fx.js";
import type { InsertEffectRule } from "../src/catalog/rules.js";
import { HI_Z_JACKS, INPUT_JACKS, SOURCE_TOKENS } from "../src/catalog/inputs.js";
import type { Model } from "../src/catalog/models.js";
import { settingDefinitions, type SettingDefinitionBase, type SettingId } from "../src/catalog/settings.js";
import type { UrxfChunk, UrxfFile } from "../src/catalog/urxf.js";
import { applyCurrent } from "../src/composition/apply.js";
import { EXCLUDED, PHASES, SCENE_EXTERNAL } from "../src/composition/coverage.js";
import { deviceDriven, fxParameterOrder, insertParameterOrder, k36Order } from "../src/composition/order.js";
import { PendingEffects } from "../src/composition/effects.js";
import { PLAN_ITEM_LIMIT, planCurrent } from "../src/composition/plan.js";
import { targetsOf } from "../src/composition/targets.js";
import * as operations from "../src/operations/index.js";
import { ConsoleLockGuard } from "../src/operations/console-lock.js";
import { OperationContext } from "../src/operations/context.js";
import { OperationFailureError, operationFailureOf } from "../src/operations/failure.js";
import { readSetting, settingHandlers, validateSetting, writeSetting, type ReadArgs, type WriteArgs } from "../src/operations/registry.js";
import { codecOf } from "../src/operations/rules.js";
import type { TransportNotification } from "../src/operations/transport.js";
import { FakeTransport } from "./fake-transport.js";

const models: Model[] = ["URX22", "URX44", "URX44V"];
const CANDIDATES = [0, 1, 2, 3, 4, 6, 24, 50, 57, 60, 92, 93, 100, 200, 256, 288, 512, 768, 1024, 1792, 32768, 4294967295, -600, -1000, -5400, 48000];
type Locate = (model: string, target: object) => { at: { paramId: number; x: string; y: string }; text: boolean; decode: (raw: string) => unknown };
type LocateAll = (model: string, target: object) => { at: readonly { paramId: number; x: string; y: string }[]; text: boolean; decode: (raws: readonly string[]) => unknown };

/** A complete CURRENT chunk for `model`: a decodable stored value at every included setting's address. */
function synthesize(model: Model, overrides: Record<string, number | string> = {}): UrxfFile {
  const params = new Map<number, (number | string)[]>();
  const put = (paramId: number, x: number, y: number, value: number | string) => {
    const values = params.get(paramId + x) ?? [];
    values[y] = value;
    params.set(paramId + x, values);
  };
  for (const { settings } of PHASES) {
    for (const setting of settings) {
      if (setting === "bus.fx.parameter" || setting === "bus.geq.gain") continue;
      const rule = (settingDefinitions as Record<string, SettingDefinitionBase>)[setting]?.rule;
      const locate = (settingHandlers as unknown as Record<string, { locate?: Locate }>)[setting]?.locate;
      const locateAll = (settingHandlers as unknown as Record<string, { locateAll?: LocateAll }>)[setting]?.locateAll;
      if (rule !== undefined && locate === undefined && locateAll !== undefined) {
        // A source pair: both halves' raws, one lane on both or a lane and the next, forming a pair the setting writes.
        for (const target of targetsOf(rule, model)) {
          const { at, decode } = locateAll(model, target);
          const raws = CANDIDATES.flatMap((raw) => [[raw, raw], [raw, raw + 1]]).find((each) => {
            const read = decode(each.map((raw) => `${raw}`));
            return read !== undefined && refusalOf(() => validateSetting(model, ...([setting, target, read] as unknown as WriteArgs))) === null;
          });
          if (raws === undefined) throw new Error(`no stored values decode for ${setting} ${JSON.stringify(target)}`);
          at.forEach((each, index) => put(each.paramId, Number(each.x), Number(each.y), raws[index] as number));
        }
        continue;
      }
      if (rule === undefined || locate === undefined) continue;
      for (const target of targetsOf(rule, model)) {
        const { at, text, decode } = locate(model, target);
        // A stored value that decodes and that the setting would also write (or whose write is unbound).
        const writable = (raw: number | string) => {
          const read = decode(`${raw}`) as { kind?: string; text?: string } | undefined;
          if (read === undefined) return false;
          const decoded = typeof read === "object" && read !== null && read.kind === "text" ? read.text : read;
          try {
            validateSetting(model, ...([setting, target, decoded] as unknown as WriteArgs));
            return true;
          } catch (error) {
            return operationFailureOf(error)?.code === "unsupported_operation";
          }
        };
        const value = text ? ["Name", "0001"].find(writable) : [...CANDIDATES, 400, 1000].find(writable);
        if (value === undefined) throw new Error(`no stored value decodes for ${setting} ${JSON.stringify(target)}`);
        put(at.paramId, Number(at.x), Number(at.y), value);
      }
    }
  }
  // GEQ gains, the FX returns (REV-X Hall on FX 1, Rev.R3 Hall on FX 2) and the sample rate.
  for (let index = 0; index < 31; index += 1) {
    for (const y of [0, 1]) put(545, index, y, 0);
    for (const y of [0, 1, 2, 3]) put(638 + index, 0, y, 0);
  }
  put(679, 0, 0, 0);
  put(683, 0, 0, 768);
  const fx = FX_RETURN_RULES["bus.fx.parameter"];
  for (const [effect, array] of [["rev-x-hall", 681], ["rev-r3-hall", 685]] as const) {
    for (const field of Object.values(fx.effects[effect]?.parameters ?? {})) {
      if (field === undefined) continue;
      const codec = field.value.kind === "context-stops" ? undefined : codecOf(field.value);
      put(array, 0, field.slot, codec === undefined ? 0 : (CANDIDATES.find((raw) => codec.decode(`${raw}`) !== undefined) as number));
    }
  }
  // Every engine array an effect can use, at a decodable stored value per slot: Guitar (697) in Clean's layout,
  // Pitch Fix (701), the input Compander (689), and the output dynamics (693) in the Multi-band compressor's.
  for (const [effect, setting] of [
    ["clean", "channel.insert-fx.parameter"],
    ["pitch-fix", "channel.insert-fx.parameter"],
    ["compander-h", "channel.insert-fx.parameter"],
    ["multi-band-comp", "bus.insert-fx.parameter"],
  ] as const) {
    const engine: InsertEffectRule | undefined = (INSERT_FX_PARAMETER_RULES[setting].effects as Record<string, InsertEffectRule | undefined>)[effect];
    for (const field of Object.values(engine?.parameters ?? {})) {
      if (field === undefined) continue;
      const codec = codecOf(field.value);
      const raw = CANDIDATES.find((each) => codec.decode(`${each}`) !== undefined) as number;
      for (const slot of "bands" in field ? Object.values(field.bands) : [field.slot]) put(engine?.engine as number, 0, slot as number, raw);
    }
  }
  put(766, 0, 0, 48000);
  for (const [key, value] of Object.entries(overrides)) {
    const [paramId, y] = key.split(":").map(Number) as [number, number];
    put(paramId, 0, y, value);
  }
  const current: UrxfChunk = { name: "CURRENT", label: "", params: params as unknown as UrxfChunk["params"] };
  return { family: "URX", chunks: [current], current };
}

const key = (setting: string, target: object) => `${setting} ${JSON.stringify(target)}`;

/** The refusal `run` throws, or null. */
function refusalOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return operationFailureOf(error)?.code ?? "thrown";
  }
}

describe("the target enumeration (K36)", () => {
  it("is public from ./operations, every target in canonical order, the channels by C12 number", () => {
    expect(operations.targetsOf).toBe(targetsOf);
    expect(operations.targetsOf(settingDefinitions["channel.fader"].rule, "URX22")).toEqual([1, 2, 3, 5, 7, 9].map((channel) => ({ channel })));
    expect(operations.targetsOf(settingDefinitions["channel.insert-fx.parameter"].rule, "URX44")).toEqual([]);
  });
});

describe("the K36 order and the settings the unit drives, public from ./operations", () => {
  it("are the plan's own", () => {
    expect(operations.k36Order).toBe(k36Order);
    expect(operations.fxParameterOrder).toBe(fxParameterOrder);
    expect(operations.insertParameterOrder).toBe(insertParameterOrder);
    expect(operations.deviceDriven).toBe(deviceDriven);
  });

  it("order every planned write as the plan sends it, from the settings setting by setting (K36)", () => {
    for (const model of models) {
      const steps = planCurrent(synthesize(model), model).steps;
      const phaseOf = (setting: string) => PHASES.findIndex((phase) => (phase.settings as readonly string[]).includes(setting)) * 1000 + (PHASES.find((phase) => (phase.settings as readonly string[]).includes(setting))?.settings as readonly string[]).indexOf(setting);
      const bySetting = [...steps].sort((a, b) => phaseOf(a.setting) - phaseOf(b.setting));
      expect(k36Order(bySetting, (step) => step.requested), model).toEqual(steps);
    }
  });

  it("order any of the plan's writes as the plan does, whichever others are given and in whatever order (K36)", () => {
    // A target's kind as K36 ranks it: a send route, a jack, a channel, a source, a bus, an output, a track or track pair.
    const kindOf = (target: object) => ["destination", "input", "channel", "source", "bus", "output", "track", "pair"].find((name) => name in target) ?? "device";
    for (const model of models) {
      const steps = planCurrent(synthesize(model), model).steps;
      // Each setting's last write, and each pair of them in one phase whose targets are of different kinds.
      const last = [...new Map(steps.map((step) => [step.setting, step])).values()];
      let pairs = 0;
      for (const [index, a] of last.entries()) {
        for (const b of last.slice(index + 1)) {
          if (a.phase !== b.phase || a.phase === 6 || kindOf(a.target) === kindOf(b.target)) continue;
          const planned = steps.indexOf(a) < steps.indexOf(b) ? [a, b] : [b, a];
          pairs += 1;
          expect(k36Order([a, b], (step) => step.requested), `${model} ${a.setting} ${b.setting}`).toEqual(planned);
          expect(k36Order([b, a], (step) => step.requested), `${model} ${b.setting} ${a.setting}`).toEqual(planned);
        }
      }
      expect(pairs, model).toBeGreaterThan(50);
      // The STREAMING delay and the phones levels alone, without the settings before them in their phase.
      const delays = steps.filter((step) => step.setting.startsWith("bus.delay.") || (step.setting === "output.level" && /^phones-/.test((step.target as { output: string }).output)));
      expect(k36Order([...delays].reverse(), (step) => step.requested), model).toEqual(delays);
    }
  });

  it("send a jack's Off switches before its On switches, Off where no value is given, and a setting no phase lists last", () => {
    const items = [
      { setting: "input.gain" as SettingId, target: { input: 1 }, on: undefined },
      { setting: "input.hi-z" as SettingId, target: { input: 1 }, on: false },
      { setting: "input.phantom" as SettingId, target: { input: 1 }, on: true },
      { setting: "knob.assignment" as SettingId, target: { bank: 1, knob: "a" }, on: undefined },
      { setting: "channel.fader" as SettingId, target: { channel: 1 }, on: undefined },
    ];
    expect(k36Order(items, (item) => item.on).map((item) => item.setting)).toEqual(["input.hi-z", "input.phantom", "input.gain", "channel.fader", "knob.assignment"]);
    expect(k36Order(items).map((item) => item.setting)).toEqual(["input.phantom", "input.hi-z", "input.gain", "channel.fader", "knob.assignment"]);
    // A target of a kind none of the phase's settings names goes after the kinds they name.
    const names = [
      { setting: "channel.name" as SettingId, target: { output: "main" } },
      { setting: "bus.name" as SettingId, target: { bus: "stereo" } },
      { setting: "channel.name" as SettingId, target: { channel: 1 } },
    ];
    expect(k36Order(names)).toEqual([names[2], names[1], names[0]]);
  });

  it("order an effect's parameters: REV-X Room Size first, Delay Sync, BPM and Note first and Delay Time last, the 1-knob and Pitch Fix's leading ones first", () => {
    expect(fxParameterOrder("rev-x-hall")[0]).toBe("room-size");
    const delay = fxParameterOrder("mono-delay");
    expect(delay.slice(0, 3)).toEqual(["sync", "bpm", "note"]);
    expect(delay.at(-1)).toBe("delay-time");
    expect(fxParameterOrder("no-such-effect")).toEqual([]);
    expect(insertParameterOrder("bus.insert-fx.parameter", "multi-band-comp").slice(0, 2).map((field) => field.parameter)).toEqual(["one-knob-on", "one-knob-level"]);
    const pitchFix = insertParameterOrder("channel.insert-fx.parameter", "pitch-fix").map((field) => field.parameter);
    expect(pitchFix.slice(0, 16)).toEqual([
      "midi-enable",
      "midi-realtime",
      "key",
      "scale",
      ...["c", "c-sharp", "d", "d-sharp", "e", "f", "f-sharp", "g", "g-sharp", "a", "a-sharp", "b"].map((pitch) => `note-${pitch}`),
    ]);
    expect(insertParameterOrder("channel.insert-fx.parameter", "no-such-effect")).toEqual([]);
  });

  it("drive a setting only by the value read gives the setting that drives it (F18-O, F18-D-A, F18-X-A, F18-N-A)", () => {
    const reading = (values: Record<string, unknown>) => deviceDriven((setting, target) => values[key(setting, target)]);
    const none = reading({});
    for (const [setting, target] of [
      ["channel.comp.threshold", { channel: 1 }],
      ["channel.comp.gain", { channel: 1 }],
      ["channel.eq.band.gain", { channel: 1, band: "low" }],
      ["bus.peq.band.gain", { bus: "stereo", band: "low" }],
      ["bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" }],
      ["bus.insert-fx.parameter", { bus: "stereo", effect: "multi-band-comp", parameter: "attack", band: "low" }],
      ["channel.fader", { channel: 1 }],
    ] as const) {
      expect(none(setting, target), setting).toBe(false);
    }
    const driven = reading({
      [key("channel.comp.one-knob.on", { channel: 1 })]: true,
      [key("channel.comp.auto-makeup", { channel: 2 })]: true,
      [key("channel.eq.one-knob.on", { channel: 1 })]: true,
      [key("bus.peq.one-knob.on", { bus: "stereo" })]: true,
      [key("bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "sync" })]: true,
      [key("bus.insert-fx.parameter", { bus: "stereo", effect: "multi-band-comp", parameter: "one-knob-on" })]: true,
    });
    expect(driven("channel.comp.threshold", { channel: 1 })).toBe(true);
    expect(driven("channel.comp.threshold", { channel: 2 })).toBe(false);
    expect(driven("channel.comp.gain", { channel: 2 })).toBe(true);
    expect(driven("channel.eq.band.gain", { channel: 1, band: "low" })).toBe(true);
    expect(driven("bus.peq.band.gain", { bus: "stereo", band: "low" })).toBe(true);
    expect(driven("bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" })).toBe(true);
    expect(driven("bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "feedback" })).toBe(false);
    expect(driven("bus.insert-fx.parameter", { bus: "stereo", effect: "multi-band-comp", parameter: "attack", band: "low" })).toBe(true);
    expect(driven("bus.insert-fx.parameter", { bus: "stereo", effect: "multi-band-comp", parameter: "one-knob-level" })).toBe(false);
    // Pitch Fix's notes are the unit's until MIDI Enable reads Off and the Scale Custom.
    const note = { channel: 1, effect: "pitch-fix", parameter: "note-c" };
    const pitch = (enable: unknown, scale: unknown) =>
      reading({ [key("channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "midi-enable" })]: enable, [key("channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "scale" })]: scale })(
        "channel.insert-fx.parameter",
        note,
      );
    expect(pitch(false, "custom")).toBe(false);
    expect(pitch(true, "custom")).toBe(true);
    expect(pitch(false, "major")).toBe(true);
    expect(pitch(undefined, undefined)).toBe(true);
  });
});

describe("CURRENT composition (K36, F18)", () => {
  it("plan every included setting and target once, in phase order, with known omissions", () => {
    for (const model of models) {
      const plan = planCurrent(synthesize(model), model);
      const phases = plan.steps.map((step) => step.phase);
      expect(phases, model).toEqual([...phases].sort((a, b) => a - b));
      // A write of two required instances is two steps of one setting and target, told apart by their components (O11).
      const all = [...plan.steps.map((s) => `${key(s.setting, s.target)} ${s.component}`), ...plan.omissions.map((o) => `${key(o.setting, o.target)} ${o.component}`)];
      expect(new Set(all).size, model).toBe(all.length);
      expect(plan.steps.length + plan.omissions.length).toBeLessThanOrEqual(PLAN_ITEM_LIMIT);
      const omitted = (setting: SettingId) => plan.omissions.filter((o) => o.setting === setting).map((o) => o.reason);
      // The MIX type is a phase 1 step at each MIX bus, ahead of the sends it resets (F03-G: one write each).
      expect(omitted("bus.type"), model).toEqual([]);
      expect(plan.steps.filter((s) => s.setting === "bus.type").map((s) => [s.phase, (s.target as { bus: string }).bus]), model).toEqual([
        [1, "mix-1"],
        [1, "mix-2"],
      ]);
      // The link is a phase 1 step at each pair's primary, ahead of the pair's PAN/BAL.
      const links = plan.steps.filter((s) => s.setting === "channel.stereo-link");
      expect(omitted("channel.stereo-link"), model).toEqual([]);
      expect(links.map((s) => [s.phase, (s.target as { channel: number }).channel]), model).toEqual(
        (model === "URX22" ? [1] : [1, 3]).map((channel) => [1, channel]),
      );
      const stepAt = (setting: SettingId, channel: number) =>
        plan.steps.findIndex((s) => s.setting === setting && (s.target as { channel: number }).channel === channel);
      for (const channel of model === "URX22" ? [1] : [1, 3]) {
        expect(stepAt("channel.pan-mode", channel), `${model} CH${channel}`).toBeGreaterThan(-1);
        expect(stepAt("channel.stereo-link", channel), `${model} CH${channel}`).toBeLessThan(stepAt("channel.pan-mode", channel));
      }
      // The MIX fader's one write is evidenced on every model (F03-G): a step, never an omission.
      const mixFader = (entries: readonly { setting: string; target: unknown }[]) =>
        entries.some((e) => e.setting === "bus.fader" && (e.target as { bus: string }).bus === "mix-1");
      expect(mixFader(plan.steps), model).toBe(true);
      expect(mixFader(plan.omissions), model).toBe(false);
      expect(plan.steps.some((s) => s.setting === "bus.fader" && (s.target as { bus: string }).bus === "stereo")).toBe(true);
      expect(new Set(omitted("device.brightness"))).toEqual(new Set(["excluded_by_scope"]));
      // F18-G-A: every bus's file EQ Type here is PEQ, so no GEQ setting is a step. STEREO's non-20 Hz gains are
      // not_writable (that reason comes first, F18-R-A); every other GEQ row is inactive_bank.
      for (const setting of ["bus.geq.on", "bus.geq.link", "bus.geq.limit", "bus.geq.gain"] as const) {
        expect(plan.steps.filter((s) => s.setting === setting), `${model} ${setting}`).toEqual([]);
      }
      const geqReasons = (setting: SettingId) =>
        new Set(plan.omissions.filter((o) => o.setting === setting).map((o) => `${(o.target as { bus: string }).bus} ${o.reason}`));
      expect(geqReasons("bus.geq.on"), model).toEqual(new Set(["stereo inactive_bank", "mix-1 inactive_bank", "mix-2 inactive_bank"]));
      expect(geqReasons("bus.geq.gain"), model).toEqual(new Set(["stereo not_writable", "stereo inactive_bank", "mix-1 inactive_bank", "mix-2 inactive_bank"]));
      const stereoGain = plan.omissions.filter((o) => o.setting === "bus.geq.gain" && (o.target as { bus: string }).bus === "stereo");
      expect(stereoGain.filter((o) => o.reason === "inactive_bank").map((o) => (o.target as { band: string }).band), model).toEqual(["20", "20"]);
      // Bus names and colors in phase 10 (OV-BUS), in bus order: a MIX 1/2 name or color is two steps, its
      // representative and then its partner instance (F03-G, O11); every other bus one step. None is omitted.
      for (const setting of ["bus.name", "bus.color"] as const) {
        const stepped = plan.steps.filter((s) => s.setting === setting).map((s) => [s.phase, (s.target as { bus: string }).bus, s.component]);
        expect(stepped, `${model} ${setting}`).toEqual([
          [10, "stereo", null],
          [10, "mix-1", "instance-1"],
          [10, "mix-1", "instance-2"],
          [10, "mix-2", "instance-1"],
          [10, "mix-2", "instance-2"],
          [10, "fx-1", null],
          [10, "fx-2", null],
          [10, "stream", null],
        ]);
        expect(omitted(setting), `${model} ${setting}`).toEqual([]);
      }
      // Every catalog setting is in a phase or excluded.
      const covered = new Set<string>([...PHASES.flatMap((p) => p.settings), ...Object.keys(EXCLUDED)]);
      expect(Object.keys(settingDefinitions).filter((id) => !covered.has(id))).toEqual([]);
      // Structural before routing before audio; source pan before send pan; names last.
      const first = (setting: SettingId) => plan.steps.findIndex((s) => s.setting === setting);
      expect(first("channel.pan-mode")).toBeLessThan(first("channel.source"));
      expect(first("channel.pan")).toBeLessThan(first("send.on"));
      // Phase 10 closes the plan: the channel names and colors, then the bus names and colors.
      const identity = ["channel.name", "channel.color", "bus.name", "bus.color"];
      const tail = plan.steps.slice(first("channel.name"));
      expect(new Set(tail.map((s) => s.setting)), model).toEqual(new Set(identity));
      expect(tail.findIndex((s) => s.setting.startsWith("bus."))).toBe(tail.filter((s) => s.setting.startsWith("channel.")).length);
    }
  });

  it("refuse the whole file for a stored value the setting cannot write, and for a plan over its bound", () => {
    for (const model of models) {
      // A stored name of nine code points reads, but no write takes it: the file is refused, not the row omitted.
      const tooLong = synthesize(model, { "18:0": "NineChars" });
      const failure = (() => {
        try {
          planCurrent(tooLong, model);
          return undefined;
        } catch (error) {
          return operationFailureOf(error)?.code;
        }
      })();
      expect(failure, model).toBe("invalid_input");
      // F18-Q: steps and omissions together within the bound; one item over it refuses the file.
      const file = synthesize(model);
      const size = (() => {
        const plan = planCurrent(file, model);
        return plan.steps.length + plan.omissions.length;
      })();
      expect(size, model).toBeLessThanOrEqual(PLAN_ITEM_LIMIT);
      expect(() => planCurrent(file, model, size), model).not.toThrow();
      expect(() => planCurrent(file, model, size - 1), model).toThrow(/invalid_input/);
    }
  });

  it("leave out under the Scene only scope what a device scene does not store, as scope exclusions, and nothing else (K36-7)", async () => {
    // The scene boundary since System 1.5, written out here apart from the implementation's table: MONITOR 1/2,
    // the PHONES levels, the oscillator, the STREAMING delay's frame rate, the CUE Mode and the recorder sources,
    // each source as the pair the import writes.
    const outsideScene = (model: Model): string[] => {
      const of = (setting: string, keep: (target: Record<string, unknown>) => boolean = () => true) =>
        (targetsOf((settingDefinitions as Record<string, SettingDefinitionBase>)[setting]?.rule as never, model) as Record<string, unknown>[])
          .filter(keep)
          .map((target) => key(setting as SettingId, target));
      const monitor = (target: Record<string, unknown>) => `${target.bus}`.startsWith("monitor-");
      return [
        ...["bus.on", "bus.fader", "bus.source-pair", "bus.mono", "bus.cue-interrupt"].flatMap((setting) => of(setting, monitor)),
        ...of("output.level", (target) => `${target.output}`.startsWith("phones-")),
        ...["oscillator.mode", "oscillator.frequency", "oscillator.level", "oscillator.burst-width", "oscillator.burst-interval", "oscillator.assign"].flatMap((setting) => of(setting)),
        ...of("bus.delay.frame-rate"),
        ...of("cue.mode"),
        ...(model === "URX22" ? [] : of("recorder.source-pair")),
      ];
    };
    for (const model of models) {
      // MONITOR 1/2's sources at STEREO, which their write takes, so the whole import writes them.
      const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
      const lanes: Record<string, number> = {};
      for (const [y, bus] of [[0, "monitor-1"], [1, "monitor-2"]] as const) {
        const unit = new FakeTransport().script("setNumeric", accepted, accepted);
        await writeSetting(new OperationContext(unit, model), ...(["bus.source-pair", { bus }, "stereo"] as unknown as WriteArgs));
        lanes[`719:${y}`] = Number(unit.calls[0]?.value);
        lanes[`720:${y}`] = Number(unit.calls[1]?.value);
      }
      const file = synthesize(model, lanes);
      const all = planCurrent(file, model);
      const scene = planCurrent(file, model, PLAN_ITEM_LIMIT, "scene");
      const expected = new Set(outsideScene(model));
      const keyOf = (entry: { setting: SettingId; target: object }) => key(entry.setting, entry.target);
      expect(all.steps.filter((step) => step.setting === "bus.source-pair" && expected.has(keyOf(step))).map((step) => step.requested), model).toEqual(["stereo", "stereo"]);
      // Every other step stays, with its value, in order; none outside the scene is a step.
      expect(scene.steps, model).toEqual(all.steps.filter((step) => !expected.has(keyOf(step))));
      // Each target outside the scene is one excluded_by_scope omission, whatever the whole import made of it.
      for (const target of expected) {
        expect(scene.omissions.filter((o) => keyOf(o) === target).map((o) => o.reason), `${model} ${target}`).toEqual(["excluded_by_scope"]);
      }
      // The exported table names those addresses, the oscillator's On, the rate and Track Count, and no other.
      const paramIds = new Set([...expected].flatMap((entry) => {
        const [setting, target] = [entry.slice(0, entry.indexOf(" ")), JSON.parse(entry.slice(entry.indexOf(" ") + 1)) as object];
        const handler = (settingHandlers as unknown as Record<string, { locate?: Locate; locateAll?: LocateAll }>)[setting];
        return handler?.locate === undefined ? (handler?.locateAll?.(model, target).at ?? []).map((at) => at.paramId) : [handler.locate(model, target).at.paramId];
      }));
      for (const extra of [710, 766, 839, ...(model === "URX22" ? [736] : [])]) paramIds.add(extra);
      expect([...SCENE_EXTERNAL].sort((a, b) => a - b), model).toEqual([...paramIds].sort((a, b) => a - b));
      // Ahead of every other reason: MONITOR's sources at the MONITOR's own lanes, which their write does not take, and a
      // file with no CUE Mode row are other omissions in the whole import and scope exclusions in the scene. A lane's raw
      // is what a write of the MONITOR to the other MONITOR sends, since that write takes it.
      const ownLanes: Record<string, number> = {};
      for (const [y, bus, other] of [[0, "monitor-1", "monitor-2"], [1, "monitor-2", "monitor-1"]] as const) {
        const unit = new FakeTransport().script("setNumeric", accepted, accepted);
        await writeSetting(new OperationContext(unit, model), ...(["bus.source-pair", { bus: other }, bus] as unknown as WriteArgs));
        ownLanes[`719:${y}`] = Number(unit.calls[0]?.value);
        ownLanes[`720:${y}`] = Number(unit.calls[1]?.value);
      }
      const cue = ((settingHandlers as unknown as Record<string, { locate: Locate }>)["cue.mode"]?.locate(model, {}) as { at: { paramId: number; x: string } }).at;
      const plain = synthesize(model, ownLanes);
      const params = new Map([...plain.current.params].filter(([id]) => id !== cue.paramId + Number(cue.x)));
      const current = { ...plain.current, params };
      const older: UrxfFile = { ...plain, current, chunks: [current] };
      const monitorSources = (entries: readonly { setting: SettingId; target: object; reason?: string }[]) =>
        entries.filter((e) => e.setting === "bus.source-pair" && `${(e.target as { bus: string }).bus}`.startsWith("monitor-")).map((e) => e.reason);
      const cueMode = (entries: readonly { setting: SettingId; reason?: string }[]) => entries.filter((e) => e.setting === "cue.mode").map((e) => e.reason);
      const wholeOlder = planCurrent(older, model);
      const sceneOlder = planCurrent(older, model, PLAN_ITEM_LIMIT, "scene");
      expect([monitorSources(wholeOlder.omissions), cueMode(wholeOlder.omissions)], model).toEqual([Array(2).fill("not_writable"), ["absent_from_file"]]);
      expect([monitorSources(sceneOlder.omissions), cueMode(sceneOlder.omissions)], model).toEqual([Array(2).fill("excluded_by_scope"), ["excluded_by_scope"]]);
      // A STEREO master and STREAMING's delay time are in the scene.
      expect(scene.steps.some((s) => s.setting === "bus.on" && (s.target as { bus: string }).bus === "stereo"), model).toBe(true);
      expect(scene.steps.some((s) => s.setting === "bus.delay.time"), model).toBe(true);
    }
  });

  it("refuse a scope or a limit it cannot take, with no plan", () => {
    const file = synthesize("URX22");
    for (const [limit, scope] of [
      [PLAN_ITEM_LIMIT, "scene-only"],
      [PLAN_ITEM_LIMIT, ""],
      [PLAN_ITEM_LIMIT, null],
      ["scene", undefined],
      [0, "all"],
      [1.5, "all"],
    ] as const) {
      expect(() => planCurrent(file, "URX22", limit as never, scope as never), `${String(limit)} ${String(scope)}`).toThrow(/invalid_input/);
    }
    expect(planCurrent(file, "URX22", PLAN_ITEM_LIMIT, "all")).toEqual(planCurrent(file, "URX22"));
  });

  it("write the oscillator the file stores in phase 8, its level before its destinations, and omit its On (K36-6)", () => {
    for (const model of models) {
      const plan = planCurrent(synthesize(model), model);
      const osc = plan.steps.filter((s) => s.setting.startsWith("oscillator."));
      expect(new Set(osc.map((s) => s.phase)), model).toEqual(new Set([8]));
      const order = [...new Set(osc.map((s) => s.setting))];
      expect(order, model).toEqual(["oscillator.mode", "oscillator.frequency", "oscillator.level", "oscillator.burst-width", "oscillator.burst-interval", "oscillator.assign"]);
      // Every destination the model has, each one step.
      expect(osc.filter((s) => s.setting === "oscillator.assign").length, model).toBe(targetsOf(settingDefinitions["oscillator.assign"].rule, model).length);
      // The oscillator is phase 8's last steps.
      const phase8 = plan.steps.filter((s) => s.phase === 8);
      expect(phase8.slice(-osc.length), model).toEqual(osc);
      // Ordered as the plan orders them whichever order they are given in, in whole or in part: a destination's left side first.
      for (const given of [[...osc].reverse(), osc.filter((_, index) => index % 2 === 1).reverse(), osc.filter((s) => s.setting === "oscillator.assign").reverse()]) {
        expect(k36Order(given), model).toEqual(osc.filter((step) => given.includes(step)));
      }
      expect(plan.steps.some((s) => s.setting === "oscillator.on"), model).toBe(false);
      expect(plan.omissions.filter((o) => o.setting.startsWith("oscillator.")), model).toEqual([{ setting: "oscillator.on", target: {}, component: null, reason: "excluded_by_scope" }]);
    }
  });

  it("name the setting and target a refused file value is at, and none for a refusal of the whole file (K36-8)", () => {
    const refusalOf = (file: UrxfFile, model: Model, limit?: number) => {
      try {
        planCurrent(file, model, limit);
        return "planned";
      } catch (error) {
        const failure = operationFailureOf(error);
        return { code: failure?.code, progress: failure?.progress };
      }
    };
    for (const model of models) {
      const at = (setting: string, target: object) => {
        const { at: address } = (settingHandlers as unknown as Record<string, { locate: Locate }>)[setting]?.locate(model, target) as { at: { paramId: number; x: string; y: string } };
        return `${address.paramId + Number(address.x)}:${address.y}`;
      };
      for (const [setting, target, raw] of [
        ["channel.fader", { channel: 1 }, 99999],
        ["cue.mode", {}, 7],
        ["device.sample-rate", {}, 1234],
        ["bus.name", { bus: "stereo" }, 5],
      ] as const) {
        expect(refusalOf(synthesize(model, { [at(setting, target)]: raw }), model), `${model} ${setting}`).toEqual({ code: "invalid_input", progress: { setting, target } });
      }
      // A selected bank above its rate limit refuses at the bus's EQ Type (F18-G-A).
      expect(refusalOf(synthesize(model, { "497:0": 2, [at("device.sample-rate", {})]: 96000 }), model), model).toEqual({
        code: "invalid_input",
        progress: { setting: "bus.eq.type", target: { bus: "stereo" } },
      });
      // An FX-return parameter's slot, at its own parameter, on each FX bus.
      const fxAt = (effect: string, slot: number) =>
        Object.entries((FX_RETURN_RULES["bus.fx.parameter"].effects as Record<string, { parameters: Record<string, { slot: number } | undefined> } | undefined>)[effect]?.parameters ?? {}).find(
          ([, field]) => field?.slot === slot,
        )?.[0];
      for (const [bus, array, effect, slot, raw] of [
        ["fx-1", 681, "rev-x-hall", 7, "x"],
        ["fx-1", 681, "rev-x-hall", 7, 99999],
        ["fx-2", 685, "rev-r3-hall", 9, 99999],
      ] as const) {
        const parameter = fxAt(effect, slot);
        expect(parameter, `${effect} ${slot}`).toBeDefined();
        expect(refusalOf(synthesize(model, { [`${array}:${slot}`]: raw }), model), `${model} ${effect} ${slot} ${raw}`).toEqual({
          code: "invalid_input",
          progress: { setting: "bus.fx.parameter", target: { bus, effect, parameter } },
        });
      }
      // A REV-X Room Size outside the time tables refuses at the Room Size, which decodes the time.
      expect(refusalOf(synthesize(model, { "681:12": 999 }), model), model).toEqual({
        code: "invalid_input",
        progress: { setting: "bus.fx.parameter", target: { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" } },
      });
      const clean = synthesize(model, { "135:0": 256 });
      expect(refusalOf(clean, model), model).toBe("planned");
      // An Insert-FX parameter's slot, at its own parameter, and at its band for a band parameter.
      const insertAt = (setting: "channel.insert-fx.parameter" | "bus.insert-fx.parameter", effect: string, slot: number) => {
        const field = insertParameterOrder(setting, effect).find((each) => each.slot === slot);
        return field === undefined ? undefined : { parameter: field.parameter, ...(field.band === undefined ? {} : { band: field.band }) };
      };
      for (const [setting, holder, overrides, engine, effect, slot] of [
        ["channel.insert-fx.parameter", { channel: 1 }, { "135:0": 256 }, 697, "clean", 9],
        ["bus.insert-fx.parameter", { bus: "stereo" }, { "578:0": 1792 }, 693, "multi-band-comp", 26],
        ["bus.insert-fx.parameter", { bus: "stereo" }, { "578:0": 1792 }, 693, "multi-band-comp", 8],
      ] as const) {
        const field = insertAt(setting, effect, slot);
        expect(field, `${effect} ${slot}`).toBeDefined();
        expect(refusalOf(synthesize(model, { ...overrides, [`${engine}:${slot}`]: "x" }), model), `${model} ${effect} ${slot}`).toEqual({
          code: "invalid_input",
          progress: { setting, target: { ...holder, effect, ...field } },
        });
      }
      // Too many steps and omissions: the whole file, no setting.
      expect(refusalOf(synthesize(model), model, 10), model).toEqual({ code: "invalid_input", progress: null });
    }
  });

  it("omit CUE Mode and the GEQ Limits a file before System 1.5 lacks, and refuse one missing in part (K36-4)", () => {
    const without = (file: UrxfFile, paramId: number, y?: number): UrxfFile => {
      const params = new Map(
        [...file.current.params].flatMap(([id, values]): [number, (number | string)[]][] =>
          id !== paramId ? [[id, [...values]]] : y === undefined ? [] : [[id, values.map((value, index) => (index === y ? (undefined as never) : value))]],
        ),
      );
      const current = { ...file.current, params: params as unknown as UrxfFile["current"]["params"] };
      return { ...file, current, chunks: [current] };
    };
    for (const model of models) {
      const locate = (setting: string, target: object) =>
        ((settingHandlers as unknown as Record<string, { locate: Locate }>)[setting]?.locate(model, target) as { at: { paramId: number; x: string } }).at;
      const cue = locate("cue.mode", {});
      const noCue = planCurrent(without(synthesize(model), cue.paramId + Number(cue.x)), model);
      expect(noCue.steps.filter((s) => s.setting === "cue.mode"), model).toEqual([]);
      expect(noCue.omissions.filter((o) => o.setting === "cue.mode"), model).toEqual([{ setting: "cue.mode", target: {}, component: null, reason: "absent_from_file" }]);
      // STEREO on Flex12GEQ with no Limit row: both sides omitted; its other GEQ settings stay live steps.
      const limit = locate("bus.geq.limit", { bus: "stereo", side: "left" });
      const geq = planCurrent(without(synthesize(model, { "497:0": 2 }), limit.paramId + Number(limit.x)), model);
      expect(geq.omissions.filter((o) => o.setting === "bus.geq.limit" && (o.target as { bus: string }).bus === "stereo").map((o) => [(o.target as { side: string }).side, o.reason]), model).toEqual([
        ["left", "absent_from_file"],
        ["right", "absent_from_file"],
      ]);
      expect(geq.steps.some((s) => s.setting === "bus.geq.on" && (s.target as { bus: string }).bus === "stereo"), model).toBe(true);
      // A row that is there with one value missing is a missing value: the file is refused at it.
      try {
        planCurrent(without(synthesize(model, { "497:0": 2 }), limit.paramId + Number(limit.x), 1), model);
        expect.unreachable(model);
      } catch (error) {
        expect(operationFailureOf(error)?.progress, model).toEqual({ setting: "bus.geq.limit", target: { bus: "stereo", side: "right" } });
      }
      // Another setting missing altogether still refuses the file.
      const fader = locate("channel.fader", { channel: 1 });
      expect(() => planCurrent(without(synthesize(model), fader.paramId + Number(fader.x)), model), model).toThrow(/invalid_input/);
    }
  });

  it("omit an empty SSMCS preset in a bank the file does not select, and refuse one in use or any other bad preset", () => {
    for (const model of models) {
      const at = (setting: string) => {
        const { at: address } = (settingHandlers as unknown as Record<string, { locate: Locate }>)[setting]?.locate(model, { channel: 1 }) as { at: { paramId: number; x: string; y: string } };
        return `${address.paramId + Number(address.x)}:${address.y}`;
      };
      const mode = at("channel.processing-mode");
      const preset = at("channel.ssmcs.preset");
      const presetOf = (entries: readonly { setting: string; target: object; reason?: string }[]) =>
        entries.filter((e) => e.setting === "channel.ssmcs.preset" && (e.target as { channel: number }).channel === 1);
      for (const [modeRaw, stored, outcome] of [
        [0, "", "omitted"],
        [1, "", "refused"],
        [0, "abc", "refused"],
        [0, "0001", "step"],
      ] as const) {
        const label = `${model} mode ${modeRaw} ${JSON.stringify(stored)}`;
        try {
          const plan = planCurrent(synthesize(model, { [mode]: modeRaw, [preset]: stored }), model);
          expect(outcome, label).not.toBe("refused");
          if (outcome === "omitted") {
            expect(presetOf(plan.steps), label).toEqual([]);
            expect(presetOf(plan.omissions).map((o) => o.reason), label).toEqual(["inactive_bank"]);
          } else {
            expect(presetOf(plan.steps).length, label).toBe(1);
            expect(presetOf(plan.omissions), label).toEqual([]);
          }
        } catch (error) {
          expect(outcome, label).toBe("refused");
          expect(operationFailureOf(error)?.progress, label).toEqual({ setting: "channel.ssmcs.preset", target: { channel: 1 } });
        }
      }
    }
  });

  it("omit an HPF frequency the read takes outside 40 to 120 Hz, and refuse one outside the read's range (K36-5)", () => {
    for (const model of models) {
      for (const [raw, outcome] of [
        [300, "outside_write_range"],
        [1500, "outside_write_range"],
        [400, "step"],
        [100, "refused"],
      ] as const) {
        const label = `${model} ${raw}`;
        try {
          const plan = planCurrent(synthesize(model, { "26:0": raw }), model);
          const hpf = (entries: readonly { setting: string; target: unknown }[]) =>
            entries.filter((e) => e.setting === "channel.hpf.frequency" && (e.target as { channel: number }).channel === 1);
          if (outcome === "step") {
            expect(hpf(plan.steps).length, label).toBe(1);
            expect(hpf(plan.omissions), label).toEqual([]);
          } else {
            expect(outcome, label).toBe("outside_write_range");
            expect(hpf(plan.steps), label).toEqual([]);
            expect(hpf(plan.omissions), label).toEqual([{ setting: "channel.hpf.frequency", target: { channel: 1 }, component: null, reason: "outside_write_range" }]);
          }
        } catch (error) {
          expect(outcome, label).toBe("refused");
          expect(operationFailureOf(error)?.progress, label).toEqual({ setting: "channel.hpf.frequency", target: { channel: 1 } });
        }
      }
    }
  });

  it("apply the GEQ bank only where the file's EQ Type is Flex12GEQ, as live phase-5 steps (F18-G-A)", () => {
    for (const model of models) {
      // STEREO and MIX 1 store Flex12GEQ (raw 2); MIX 2 stays PEQ.
      const plan = planCurrent(synthesize(model, { "497:0": 2, "590:0": 2 }), model);
      for (const setting of ["bus.geq.on", "bus.geq.link", "bus.geq.limit", "bus.geq.gain"] as const) {
        const live = plan.steps.filter((s) => s.setting === setting);
        expect(new Set(live.map((s) => (s.target as { bus: string }).bus)), `${model} ${setting}`).toEqual(new Set(["stereo", "mix-1"]));
        expect(new Set(live.map((s) => `${s.phase} ${String(s.planned)}`)), `${model} ${setting}`).toEqual(new Set(["5 null"]));
        const mix2 = plan.omissions.filter((o) => o.setting === setting && (o.target as { bus: string }).bus === "mix-2").map((o) => o.reason);
        expect(new Set(mix2), `${model} ${setting}`).toEqual(new Set(["inactive_bank"]));
      }
      const stereoGain = plan.steps.filter((s) => s.setting === "bus.geq.gain" && (s.target as { bus: string }).bus === "stereo");
      expect(new Set(stereoGain.map((s) => (s.target as { band: string }).band)), model).toEqual(new Set(["20"]));
    }
  });

  it("select each bus's GEQ bank from the file's EQ Type: an unselected bank requires no values; a selected one above 48 kHz refuses the file (F18-G-A)", () => {
    // Every GEQ value the file can hold: Link, On, Limit and the gains, STEREO's 20 Hz included.
    const GEQ_KEYS = [543, 544, 893, 545, 636, 637, 894, ...Array.from({ length: 31 }, (_, index) => 638 + index)];
    const without = (file: UrxfFile, keys: readonly number[]) => {
      for (const id of keys) (file.current.params as unknown as Map<number, unknown>).delete(id);
      return file;
    };
    for (const model of models) {
      // All PEQ: the GEQ values are absent, and the plan keeps the same reasons as with them.
      const full = planCurrent(synthesize(model), model);
      const bare = planCurrent(without(synthesize(model), GEQ_KEYS), model);
      const geq = (plan: typeof full) => plan.omissions.filter((o) => o.setting.startsWith("bus.geq."));
      expect(geq(bare), model).toEqual(geq(full));
      expect(bare.steps, model).toEqual(full.steps);
      // MIX 1/2 PEQ, STEREO GEQ: MIX's GEQ values are still not required; STEREO's are.
      expect(() => planCurrent(without(synthesize(model, { "497:0": 2 }), GEQ_KEYS.slice(4)), model), model).not.toThrow();
      expect(() => planCurrent(without(synthesize(model, { "497:0": 2 }), [544]), model), model).toThrow(/invalid_input/);
      // The rate limit: a selected Flex12GEQ above 48 kHz refuses the file; PEQ at 96 kHz plans.
      expect(() => planCurrent(synthesize(model, { "590:0": 2, "766:0": 96000 }), model), model).toThrow(/invalid_input/);
      expect(() => planCurrent(synthesize(model, { "497:0": 2, "766:0": 88200 }), model), model).toThrow(/invalid_input/);
      expect(planCurrent(synthesize(model, { "766:0": 96000 }), model).fileRate, model).toBe(96000);
      expect(planCurrent(synthesize(model, { "497:0": 2, "590:0": 2, "766:0": 44100 }), model).fileRate, model).toBe(44100);
    }
  });

  it("plan every MIX send's level, pan and on on every model, whatever the file's Pan Link (F03-G)", () => {
    const toMix = (row: { setting: string; target: object }) =>
      ["send.level", "send.pan", "send.on"].includes(row.setting) && `${(row.target as { destination?: string }).destination}`.startsWith("mix-");
    // Each model's channels and the 2 FX returns, level, pan and on, to 2 MIX buses.
    for (const [model, sources] of [
      ["URX22", 6 + 2],
      ["URX44", 8 + 2],
      ["URX44V", 8 + 2],
    ] as const) {
      for (const link of [0, 1]) {
        const plan = planCurrent(synthesize(model, { "589:0": link, "589:2": link }), model);
        expect(plan.steps.filter(toMix).length, `${model} Pan Link ${link}`).toBe(sources * 3 * 2);
        expect(plan.omissions.filter(toMix), `${model} Pan Link ${link}`).toEqual([]);
      }
    }
  });

  it("send a Delay's Sync, BPM, Note, the rest, then Delay Time; omit the time with Sync On (F18-D-A)", () => {
    const delay = FX_RETURN_RULES["bus.fx.parameter"].effects["mono-delay"];
    const stored: Record<string, number> = { "679:0": 1024 };
    for (const field of Object.values(delay?.parameters ?? {})) {
      if (field === undefined || field.value.kind === "context-stops") continue;
      const codec = codecOf(field.value);
      stored[`681:${field.slot}`] = CANDIDATES.find((raw) => codec.decode(`${raw}`) !== undefined) as number;
    }
    for (const model of models) {
      for (const sync of [0, 1]) {
        const plan = planCurrent(synthesize(model, { ...stored, "681:4": sync }), model);
        const fx1 = (entries: readonly { setting: string; target: unknown }[]) =>
          entries.filter((e) => e.setting === "bus.fx.parameter" && (e.target as { bus: string }).bus === "fx-1").map((e) => (e.target as { parameter: string }).parameter);
        const rest = ["feedback", "hi-ratio", "hpf", "lpf"];
        expect(fx1(plan.steps), `${model} sync ${sync}`).toEqual(["sync", "bpm", "note", ...rest, ...(sync === 0 ? ["delay-time"] : [])]);
        expect(fx1(plan.omissions), `${model} sync ${sync}`).toEqual(sync === 1 ? ["delay-time"] : []);
        if (sync === 1) {
          expect(plan.omissions.find((o) => o.setting === "bus.fx.parameter")?.reason).toBe("device_controlled");
        }
      }
    }
  });

  it("send each jack's Off switches before its On switches, phantom first in each, then its gain and Clip Safe (K36, F18-IN-B)", () => {
    for (const model of models) {
      const jacks = INPUT_JACKS[model];
      const hiZ = HI_Z_JACKS[model];
      // Alternate: odd jacks phantom On / HI-Z Off, even jacks phantom Off / HI-Z On.
      const stored: Record<string, number> = {};
      for (const jack of jacks) {
        stored[`0:${jack - 1}`] = jack % 2;
        if (hiZ.includes(jack)) stored[`6:${jack - 1}`] = 1 - (jack % 2);
      }
      const plan = planCurrent(synthesize(model, stored), model);
      const phase3 = plan.steps.filter((s) => s.phase === 3 && s.setting.startsWith("input.")).map((s) => `${s.setting} ${(s.target as { input?: number }).input ?? ""} ${String(s.requested)}`);
      // K36: jack by jack, ascending; within a jack, Off switches before On (phantom before HI-Z), then gain, then Clip Safe.
      const expected = jacks.flatMap((jack) => {
        const switches = [
          { setting: "input.phantom", on: jack % 2 === 1 },
          ...(hiZ.includes(jack) ? [{ setting: "input.hi-z", on: jack % 2 === 0 }] : []),
        ];
        const ordered = [...switches.filter((each) => !each.on), ...switches.filter((each) => each.on)];
        return [...ordered.map((each) => `${each.setting} ${jack} ${each.on}`), `input.gain ${jack}`, `input.clip-safe ${jack}`];
      });
      expect(phase3.map((entry) => entry.split(" ").slice(0, entry.startsWith("input.gain") || entry.startsWith("input.clip-safe") ? 2 : 3).join(" ")), model).toEqual(expected);
    }
  });

  it("dry-run the FX parameters after the file's unsent type write as unverified, not refused (O13)", async () => {
    // FX 1 holds a Delay now; the file selects REV-X Hall. FX 2 already holds the file's Rev.R3 Hall.
    class Unit extends FakeTransport {
      override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
        const value = { 895: "0", 766: "48000", 679: "1024", 683: "768", 135: "256", 578: "1792", 671: "1792" }[address.paramId] ?? "0";
        this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
        return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
      }
    }
    for (const model of models) {
      const file = synthesize(model);
      const plan = planCurrent(file, model);
      const unit = new Unit();
      const context = new OperationContext(unit, model);
      const guard = await ConsoleLockGuard.open(context);
      const result = await applyCurrent(context, plan, { guard, dryRun: true });
      await guard.release();
      expect(result.error, model).toBeNull();
      const fx = (bus: string) => result.steps.filter((s) => s.setting === "bus.fx.parameter" && (s.target as { bus: string }).bus === bus);
      const time = fx("fx-1").find((s) => (s.target as { parameter: string }).parameter === "reverb-time");
      expect([time?.planned, time?.unverified], model).toEqual([null, ["fx_type_matches", "revx_room_size"]]);
      expect(fx("fx-1").every((s) => s.unverified.includes("fx_type_matches")), model).toBe(true);
      // FX 2's type is also written by the file first, so its parameters are unverified as well.
      expect(fx("fx-2").every((s) => s.unverified.includes("fx_type_matches")), model).toBe(true);
      // No FX-1 array slot is read in a layout the live selector does not establish.
      expect(unit.calls.some((c) => c.address.paramId === 681), model).toBe(false);
      expect(unit.calls.filter((c) => c.method.startsWith("set")), model).toEqual([]);
      // Steps that no earlier step affects stay verified.
      expect(result.steps.filter((s) => s.setting === "channel.fader").every((s) => s.unverified.length === 0), model).toBe(true);
    }
  });

  it("take a caller's earlier unsent writes in a dry run, and add the import's own to them (O13)", async () => {
    for (const model of models) {
      // STEREO's GEQ bank is the file's. The file writes STEREO's EQ Type before its GEQ steps; `plan` takes that
      // write out, so that only a caller's earlier write can leave the steps' EQ Type check unverified.
      const full = planCurrent(synthesize(model, { "497:0": 2 }), model);
      const ownType = (s: { setting: string; target: unknown }) => s.setting === "bus.eq.type" && (s.target as { bus: string }).bus === "stereo";
      expect(full.steps.filter(ownType).length, model).toBe(1);
      const plan = { ...full, steps: full.steps.filter((s) => !ownType(s)) };
      // The lock off, the file's rate, FX 1 and FX 2 holding the file's effects, and STEREO on Flex12GEQ.
      class Unit extends FakeTransport {
        override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
          const value = ({ 895: "0", 766: "48000", 679: "0", 683: "768", 497: "2", 135: "256", 578: "1792", 671: "1792" } as Record<number, string>)[address.paramId] ?? "0";
          this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
        }
      }
      const preview = async (pending?: PendingEffects, steps: typeof full = plan) => {
        const unit = new Unit();
        const context = new OperationContext(unit, model);
        const guard = await ConsoleLockGuard.open(context);
        const result = await applyCurrent(context, steps, { guard, dryRun: true, pending });
        await guard.release();
        expect(result.error, model).toBeNull();
        expect(unit.calls.filter((c) => c.method.startsWith("set")), model).toEqual([]);
        return result.steps.filter((s) => s.setting.startsWith("bus.geq.") && (s.target as { bus: string }).bus === "stereo");
      };
      // With the file's own EQ Type write, which a dry run does not send, STEREO's GEQ steps cannot check it.
      const own = await preview(undefined, full);
      expect(own.length, model).toBeGreaterThan(0);
      expect(own.every((s) => s.unverified.includes("geq_type_selected")), model).toBe(true);
      // Without it, alone, they check the EQ Type the device holds.
      const alone = await preview();
      expect(alone.length, model).toBeGreaterThan(0);
      expect(alone.some((s) => s.unverified.includes("geq_type_selected")), model).toBe(false);
      // After a command file's earlier line set STEREO's EQ Type and sent nothing, that check is unverified.
      const pending = new PendingEffects();
      pending.add({ setting: "bus.eq.type", target: { bus: "stereo" } });
      const after = await preview(pending);
      expect(after.length, model).toBe(alone.length);
      expect(after.every((s) => s.unverified.includes("geq_type_selected")), model).toBe(true);
      // The import's own FX type writes are now the caller's too: a later line's FX parameter is unverified.
      expect([...pending.affecting({ setting: "bus.fx.parameter", target: { bus: "fx-1", effect: "rev-x-hall", parameter: "decay" } })], model).toEqual(
        expect.arrayContaining(["fx_type_matches"]),
      );
      // A write nothing recorded affects stays verified.
      expect([...pending.affecting({ setting: "channel.fader", target: { channel: 1 } })], model).toEqual([]);
    }
  });

  it("record each write's effects, and nothing for a write without one (O13, K40)", () => {
    const pending = new PendingEffects();
    expect([...pending.affecting({ setting: "bus.fx.parameter", target: { bus: "fx-1" } })]).toEqual([]);
    pending.add({ setting: "channel.fader", target: { channel: 1 } });
    pending.add({ setting: "device.follow-usb", target: {} });
    pending.add({ setting: "bus.geq.link", target: { bus: "mix-2" } });
    pending.add({ setting: "bus.fx.parameter", target: { bus: "fx-2", parameter: "room-size" } });
    expect([...pending.affecting({ setting: "device.sample-rate", target: null })]).toEqual(["follow_usb_off"]);
    expect([...pending.affecting({ setting: "bus.geq.gain", target: { bus: "mix-2", side: "right", band: "20" } })]).toEqual(["geq_limit_allows_gain"]);
    expect([...pending.affecting({ setting: "bus.fx.parameter", target: { bus: "fx-2", parameter: "reverb-time" } })]).toEqual(["revx_room_size"]);
    expect([...pending.affecting({ setting: "bus.fx.parameter", target: { bus: "fx-1", parameter: "reverb-time" } })]).toEqual([]);
    // A Follow USB write that names no value may turn it On, which can change the rate a CURRENT import checks.
    expect([...pending.affectingFileRate()]).toEqual(["file_rate_matches"]);
    const rate = (write: { setting: string; requested?: unknown }) => {
      const each = new PendingEffects();
      each.add({ target: {}, ...write });
      return [...each.affectingFileRate()];
    };
    expect(rate({ setting: "device.sample-rate", requested: 96000 })).toEqual(["file_rate_matches"]);
    expect(rate({ setting: "device.follow-usb", requested: true })).toEqual(["file_rate_matches"]);
    expect(rate({ setting: "device.follow-usb", requested: false })).toEqual([]);
    expect(rate({ setting: "channel.fader", requested: 0 })).toEqual([]);
    expect([...new PendingEffects().affectingFileRate()]).toEqual([]);
    // A rate write leaves the GEQ steps' EQ Type check to the live read.
    const rateOnly = new PendingEffects();
    rateOnly.add({ setting: "device.sample-rate", target: {}, requested: 96000 });
    expect([...rateOnly.affecting({ setting: "bus.geq.gain", target: { bus: "stereo", side: "left", band: "20" } })]).toEqual([]);
  });

  it("order each phase by target, every target's settings together (K36)", () => {
    for (const model of models) {
      const plan = planCurrent(synthesize(model, { "497:0": 2, "590:0": 2 }), model);
      const position = (predicate: (step: (typeof plan.steps)[number]) => boolean) => plan.steps.map((step, index) => (predicate(step) ? index : -1)).filter((index) => index >= 0);
      // Phase 4: every step of the first channel before any step of the second.
      const [first, second] = [...new Set(plan.steps.filter((s) => s.phase === 4).map((s) => (s.target as { channel: number }).channel))];
      expect(Math.max(...position((s) => s.phase === 4 && (s.target as { channel?: number }).channel === first)), model).toBeLessThan(
        Math.min(...position((s) => s.phase === 4 && (s.target as { channel?: number }).channel === second)),
      );
      // Phase 5, MIX 1: the bus's sideless settings, then its left GEQ, then its right GEQ; STEREO entirely before MIX 1.
      const mix1 = plan.steps.filter((s) => s.phase === 5 && (s.target as { bus?: string }).bus === "mix-1");
      const sides = mix1.map((s) => (s.target as { side?: string }).side ?? "none");
      expect(sides, model).toEqual([...sides].sort((a, b) => ["none", "left", "right"].indexOf(a) - ["none", "left", "right"].indexOf(b)));
      expect(mix1.findIndex((s) => s.setting === "bus.geq.link"), model).toBeLessThan(mix1.findIndex((s) => (s.target as { side?: string }).side === "left"));
      expect(Math.max(...position((s) => s.phase === 5 && (s.target as { bus?: string }).bus === "stereo")), model).toBeLessThan(
        Math.min(...position((s) => s.phase === 5 && (s.target as { bus?: string }).bus === "mix-1")),
      );
      // Phase 9: every step of one send route before the next route's.
      const routes = plan.steps.filter((s) => s.phase === 9 && "destination" in (s.target as object)).map((s) => JSON.stringify(s.target));
      const seen: string[] = [];
      for (const route of routes) if (seen.at(-1) !== route) seen.push(route);
      expect(new Set(seen).size, model).toBe(seen.length);
    }
  });

  it("keep every phase's targets in the canonical order, whichever setting a target first appears in (K36)", () => {
    const buses = ["stereo", "mix-1", "mix-2", "fx-1", "fx-2", "stream", "monitor-1", "monitor-2"];
    const outputs = ["main", "line", "usb-main-a", "usb-main-b", "usb-main-c", "usb-sub", "phones-1", "phones-2"];
    const sendSource = (source: string) => (source.startsWith("channel-") ? Number(source.slice(8)) : 100 + Number(source.slice(3)));
    const canonical = (target: Record<string, unknown>): [string, number] => {
      if (typeof target.destination === "string") return ["send", sendSource(`${target.source}`) * 10 + ["mix-1", "mix-2", "fx-1", "fx-2"].indexOf(target.destination)];
      if (typeof target.input === "number") return ["input", target.input];
      if (typeof target.channel === "number") return ["channel", target.channel];
      if (typeof target.bus === "string") return ["bus", buses.indexOf(target.bus)];
      if (typeof target.output === "string") return ["output", outputs.indexOf(target.output)];
      if (typeof target.track === "number") return ["track", target.track];
      if (typeof target.source === "string") return ["source", SOURCE_TOKENS.indexOf(target.source as (typeof SOURCE_TOKENS)[number])];
      return ["device", 0];
    };
    for (const model of models) {
      for (const overrides of [{ "497:0": 2, "590:0": 2 }, {}] as Record<string, number>[]) {
        const plan = planCurrent(synthesize(model, overrides), model);
        for (const phase of new Set(plan.steps.map((s) => s.phase))) {
          if (phase === 6) continue;
          const runs: [string, number][] = [];
          // The oscillator ends phase 8 setting by setting, its level before its destinations (K36-6), tested on its own.
          for (const step of plan.steps.filter((s) => s.phase === phase && !s.setting.startsWith("oscillator."))) {
            const entity = canonical(step.target as Record<string, unknown>);
            const last = runs.at(-1);
            if (last?.[0] !== entity[0] || last[1] !== entity[1]) runs.push(entity);
          }
          const label = `${model} phase ${phase}`;
          // Each target's settings stay together, and the targets of one kind ascend.
          expect(new Set(runs.map(([kind, position]) => `${kind} ${position}`)).size, label).toBe(runs.length);
          for (const kind of new Set(runs.map(([each]) => each))) {
            const positions = runs.filter(([each]) => each === kind).map(([, position]) => position);
            expect(positions, `${label} ${kind}`).toEqual([...positions].sort((a, b) => a - b));
          }
        }
      }
    }
  });

  it("apply a plan only to its own model, with the rate it was built from; keep a failed live step's planned value", async () => {
    const file = synthesize("URX44", { "497:0": 2 });
    const plan = planCurrent(file, "URX44");
    expect([plan.model, plan.fileRate]).toEqual(["URX44", 48000]);
    const other = new FakeTransport().script("getNumeric", { kind: "success", value: "0", evidence: { state: "read" } });
    const otherContext = new OperationContext(other, "URX44V");
    const guard = await ConsoleLockGuard.open(otherContext);
    const refused = await applyCurrent(otherContext, plan, { guard });
    await guard.release();
    expect(refused.error).toBe("invalid_input");
    expect(other.calls).toEqual([]);
    // A file without a valid rate is refused when the plan is built.
    expect(() => planCurrent(synthesize("URX44", { "766:0": 32000 }), "URX44")).toThrow(/invalid_input/);
    // A GEQ gain step plans at execution; its write is rejected, and the step keeps the value it planned.
    const gain = plan.steps.find((s) => s.setting === "bus.geq.gain" && (s.target as { bus: string }).bus === "stereo");
    expect(gain?.planned).toBeNull();
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const t = new FakeTransport().script("getNumeric", read("0"), read("48000"), read("2"), read("0")).script("setNumeric", rejected);
    const context = new OperationContext(t, "URX44");
    const own = await ConsoleLockGuard.open(context);
    const result = await applyCurrent(context, { ...plan, steps: [gain as (typeof plan.steps)[number]] }, { guard: own });
    await own.release();
    expect(result.error).toBe("device_rejected");
    expect([result.steps[0]?.outcome, result.steps[0]?.planned]).toEqual(["rejected", gain?.requested]);
  });

  it("omit the automatically controlled values the file enables (F18-C), and fail whole on a missing value", () => {
    const base = planCurrent(synthesize("URX22"), "URX22");
    const oneKnob = planCurrent(synthesize("URX22", { "42:0": 1 }), "URX22");
    const manual = ["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"];
    const forChannel1 = (plan: typeof base, reason: string) =>
      plan.omissions.filter((o) => (o.target as { channel?: number }).channel === 1 && o.reason === reason).map((o) => o.setting);
    expect(forChannel1(base, "device_controlled")).toEqual([]);
    expect(forChannel1(oneKnob, "device_controlled").sort()).toEqual([...manual].sort());
    const autoMakeup = planCurrent(synthesize("URX22", { "41:0": 1 }), "URX22");
    expect(forChannel1(autoMakeup, "device_controlled")).toEqual(["channel.comp.gain"]);
    const peq = planCurrent(synthesize("URX22", { "46:0": 1 }), "URX22");
    expect(forChannel1(peq, "device_controlled").length).toBe(4 * 4 + 2);
    const file = synthesize("URX22");
    (file.current.params as Map<number, unknown>).delete(139);
    expect(operationFailureOf((() => { try { planCurrent(file, "URX22"); } catch (error) { return error; } return undefined; })())?.code).toBe("invalid_input");
  });

  it("write the EQ 1-knob's base gains once each, after its Type and before its Level, whatever the file's 1-knob (F04-E-B, F07-P-B)", () => {
    // Channel 1 (mono, anchor 44) and STEREO (anchor 498): the base gains at anchor + 29 + 5i, stored here as -8.4 dB.
    const stored = Object.fromEntries([73, 78, 83, 88, 527, 532, 537, 542].map((paramId) => [`${paramId}:0`, -840]));
    for (const [label, overrides] of [
      ["off", stored],
      ["on", { ...stored, "46:0": 1, "500:0": 1 }],
    ] as const) {
      const plan = planCurrent(synthesize("URX22", overrides), "URX22");
      for (const [prefix, target] of [
        ["channel.eq", { channel: 1 }],
        ["bus.peq", { bus: "stereo" }],
      ] as const) {
        const own = plan.steps.filter((s) => Object.entries(target).every(([k, v]) => (s.target as Record<string, unknown>)[k] === v));
        const at = (setting: string) => own.findIndex((s) => s.setting === setting);
        const base = own.filter((s) => s.setting === `${prefix}.one-knob.base-gain`);
        expect(base.map((s) => [(s.target as { band: string }).band, s.requested]), `${label} ${prefix}`).toEqual(EQ_BANDS.map((band) => [band, -8.4]));
        for (const step of base) {
          expect(own.indexOf(step), `${label} ${prefix}`).toBeGreaterThan(at(`${prefix}.one-knob.type`));
          expect(own.indexOf(step), `${label} ${prefix}`).toBeLessThan(at(`${prefix}.one-knob.level`));
        }
        expect(plan.omissions.filter((o) => o.setting === `${prefix}.one-knob.base-gain`), `${label} ${prefix}`).toEqual([]);
      }
    }
  });

  // F18-I-C-A with F18-B-A: every mono channel's internal Threshold and Makeup, in either file mode, right after
  // the SSMCS knee (F18-O-B); requested as stored, a missing or invalid one refusing the file, one write each.
  it("plan the SSMCS internal Threshold and Makeup of every mono channel, whatever the file's mode", async () => {
    const internal = ["channel.ssmcs.internal-threshold", "channel.ssmcs.internal-makeup"] as const;
    const stored = (channel: number) => [channel === 1 ? 200 : 0, 70 + channel] as const;
    const fileFor = (model: Model, mode: number) => {
      const overrides: Record<string, number> = {};
      for (const channel of MONO_CHANNELS[model]) {
        overrides[`21:${channel - 1}`] = mode;
        overrides[`100:${channel - 1}`] = stored(channel)[0];
        overrides[`101:${channel - 1}`] = stored(channel)[1];
      }
      return synthesize(model, overrides);
    };
    const refusal = (file: UrxfFile, model: Model) => {
      try {
        planCurrent(file, model);
      } catch (error) {
        return operationFailureOf(error)?.code;
      }
      return undefined;
    };
    for (const model of models) {
      for (const mode of [0, 1]) {
        const plan = planCurrent(fileFor(model, mode), model);
        const rows = plan.steps.filter((s) => (internal as readonly string[]).includes(s.setting));
        expect(
          rows.map((s) => [s.phase, s.setting, s.target, s.component, s.requested, s.planned]),
          `${model} ${mode}`,
        ).toEqual(
          MONO_CHANNELS[model].flatMap((channel) =>
            internal.map((setting, i) => [4, setting, { channel }, null, stored(channel)[i], stored(channel)[i]]),
          ),
        );
        for (const channel of MONO_CHANNELS[model]) {
          const own = plan.steps.filter((s) => (s.target as { channel?: number }).channel === channel).map((s) => s.setting);
          const knee = own.indexOf("channel.ssmcs.comp.knee");
          expect(own.slice(knee, knee + 4), `${model} ${mode} ${channel}`).toEqual([
            "channel.ssmcs.comp.knee",
            ...internal,
            "channel.ssmcs.sidechain.on",
          ]);
        }
        expect(plan.omissions.filter((o) => (internal as readonly string[]).includes(o.setting)), `${model} ${mode}`).toEqual([]);
      }
      // A missing or invalid stored value refuses the whole file; no default stands in.
      for (const paramId of [100, 101]) {
        const missing = fileFor(model, 1);
        (missing.current.params as Map<number, unknown>).delete(paramId);
        expect(refusal(missing, model), `${model} ${paramId} missing`).toBe("invalid_input");
        expect(refusal(synthesize(model, { [`${paramId}:0`]: 201 }), model), `${model} ${paramId} 201`).toBe("invalid_input");
      }
    }
    // Applied, each is one write at its channel's address, with no read of its own after the lock and the rate.
    const plan = planCurrent(fileFor("URX22", 1), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => (internal as readonly string[]).includes(s.setting)), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const transport = new FakeTransport().script("getNumeric", read("0"), read("48000")).script("setNumeric", ...head.steps.map(() => accepted));
    const context = new OperationContext(transport, "URX22");
    const guard = await ConsoleLockGuard.open(context);
    try {
      const result = await applyCurrent(context, head, { guard });
      expect(result.error).toBeNull();
    } finally {
      await guard.release();
    }
    expect(transport.calls.map(({ method, address, value }) => [method, address.paramId, address.y, value])).toEqual([
      ["getNumeric", 895, "0", undefined],
      ["getNumeric", 766, "0", undefined],
      ["setNumeric", 100, "0", "200"],
      ["setNumeric", 101, "0", "71"],
      ["setNumeric", 100, "1", "0"],
      ["setNumeric", 101, "1", "72"],
    ]);
  });

  it("check the sample rate first, write the steps in order, and stop at the first failure", async () => {
    const file = synthesize("URX22");
    const plan = planCurrent(file, "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 5), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    // Each import is one guarded write operation: the lock read (895) first, then the rate (766).
    const apply = async (transport: FakeTransport, dryRun = false) => {
      const context = new OperationContext(transport, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      try {
        return await applyCurrent(context, head, { guard, dryRun });
      } finally {
        await guard.release();
      }
    };
    const mismatch = new FakeTransport().script("getNumeric", read("0"), read("96000"));
    const refused = await apply(mismatch);
    expect(refused.error).toBe("precondition_failed");
    expect(mismatch.calls.map((c) => c.address.paramId)).toEqual([895, 766]);
    const transport = new FakeTransport().script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, rejected).script("setText", accepted);
    const result = await apply(transport);
    expect(result.error).toBe("device_rejected");
    expect(result.steps.map((s) => s.outcome)).toEqual(["accepted", "accepted", "rejected", "not_sent", "not_sent"]);
    expect(transport.calls.filter((c) => c.method.startsWith("set")).length).toBe(3);
    const dry = new FakeTransport().script("getNumeric", read("0"), read("48000"));
    const preview = await apply(dry, true);
    expect(preview.error).toBeNull();
    expect(dry.calls.map((c) => c.address.paramId).slice(0, 2)).toEqual([895, 766]);
    expect(dry.calls.filter((c) => c.method.startsWith("set"))).toEqual([]);
    // A locked unit stops the import before the rate read and any write.
    const locked = new FakeTransport().script("getNumeric", read("1"));
    const stopped = await apply(locked);
    expect(stopped.error).toBe("precondition_failed");
    expect(stopped.steps.every((s) => s.outcome === "not_sent")).toBe(true);
    expect(locked.calls.map((c) => c.address.paramId)).toEqual([895]);
    // A lock during the import stops the unsent steps; the accepted ones stay.
    const mid = new FakeTransport().script("getNumeric", read("0"), read("48000"));
    let sent = 0;
    mid.script(
      "setNumeric",
      ...[0, 1, 2, 3, 4].map(() => ({
        then(resolve: (record: unknown) => void) {
          sent += 1;
          if (sent === 2) mid.notify({ kind: "numeric", address: { paramId: 895, x: "0", y: "0" }, value: "1" });
          resolve(accepted);
        },
      })),
    ).script("setText", accepted);
    const interrupted = await apply(mid);
    expect(interrupted.error).toBe("precondition_failed");
    expect(interrupted.steps.map((s) => s.outcome).slice(0, 3)).toEqual(["accepted", "accepted", "not_sent"]);
    // L5: a rate notification other than the file's after two accepted steps stops the third; a later
    // return to the file's rate does not resume; a matching notification, another address, or none, changes nothing.
    const rate = (value: string) => ({ kind: "numeric", address: { paramId: 766, x: "0", y: "0" }, value }) as const;
    const scheduled = async (events: readonly (readonly ["at", number, ReturnType<typeof rate> | { kind: "numeric"; address: { paramId: number; x: string; y: string }; value: string }])[]) => {
      const t = new FakeTransport().script("getNumeric", read("0"), read("48000"));
      let count = 0;
      t.script(
        "setNumeric",
        ...[0, 1, 2, 3, 4].map(() => ({
          then(resolve: (record: unknown) => void) {
            count += 1;
            for (const [, after, notification] of events) if (after === count) t.notify(notification);
            resolve(accepted);
          },
        })),
      ).script("setText", accepted);
      const outcome = await apply(t);
      return { outcome, t };
    };
    const changed = await scheduled([["at", 2, rate("96000")], ["at", 2, rate("48000")]]);
    expect([changed.outcome.error, ...changed.outcome.steps.map((s) => s.outcome).slice(0, 3)]).toEqual(["precondition_failed", "accepted", "accepted", "not_sent"]);
    // One lock read and one rate read for the whole import, whatever arrives.
    expect(changed.t.calls.filter((c) => c.method === "getNumeric").map((c) => c.address.paramId)).toEqual([895, 766]);
    expect(changed.t.subscriptions.map((s) => [s.addresses[0]?.paramId, s.state])).toEqual([
      [895, "released"],
      [766, "released"],
    ]);
    for (const quiet of [[["at", 1, rate("48000")]], [["at", 1, { kind: "numeric", address: { paramId: 767, x: "0", y: "0" }, value: "96000" }]], []] as const) {
      const { outcome } = await scheduled(quiet);
      expect(outcome.error, JSON.stringify(quiet)).not.toBe("precondition_failed");
      expect(outcome.steps[2]?.outcome, JSON.stringify(quiet)).toBe("accepted");
    }
    // The rate observation is active before the one rate read.
    const ordered = new FakeTransport();
    let observedAtRead: string | undefined;
    ordered
      .script("getNumeric", read("0"), {
        then(resolve: (record: unknown) => void) {
          observedAtRead = ordered.subscriptions.find((s) => s.addresses[0]?.paramId === 766)?.state;
          resolve(read("96000"));
        },
      });
    expect((await apply(ordered)).error).toBe("precondition_failed");
    expect(observedAtRead).toBe("active");
    const invalid = await scheduled([["at", 1, rate("-1")]]);
    expect([invalid.outcome.error, invalid.outcome.steps[1]?.outcome]).toEqual(["invalid_response", "not_sent"]);
    // A rate notification is judged by the rate read's codec: a rate the unit cannot run is invalid, not a mismatch.
    const unknown = await scheduled([["at", 1, rate("32000")]]);
    expect([unknown.outcome.error, unknown.outcome.steps[1]?.outcome]).toEqual(["invalid_response", "not_sent"]);
    // A failed rate observation or read prevents every write, keeping its cause.
    const readFails = new FakeTransport().script("getNumeric", read("0"), new Error("adapter failure"));
    const noRead = await apply(readFails);
    expect(noRead.error).toBe("internal_error");
    expect(readFails.calls.filter((c) => c.method.startsWith("set"))).toEqual([]);
  });

  it("leave the file's rate unverified on the first step after an unsent write that can change it, in a dry run (O13)", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const rate = (value: string) => ({ kind: "numeric", address: { paramId: 766, x: "0", y: "0" }, value }) as const;
    /** The lock read, then the rate read's reply (which may deliver a notification first). */
    const apply = async (reply: (t: FakeTransport) => unknown, options: { readonly dryRun?: boolean; readonly pending?: PendingEffects }) => {
      const t = new FakeTransport();
      t.script("getNumeric", read("0"), reply(t));
      const context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      try {
        return { result: await applyCurrent(context, head, { guard, ...options }), t };
      } finally {
        await guard.release();
      }
    };
    const pendingOf = (write: { setting: string; requested?: unknown }) => {
      const pending = new PendingEffects();
      pending.add({ target: {}, ...write });
      return pending;
    };
    const rateWrite = () => pendingOf({ setting: "device.sample-rate", requested: 96000 });
    // The same reads, whether the device's rate matches the file's or not; nothing is decided by it.
    for (const device of ["96000", "48000"]) {
      const { result, t } = await apply(() => read(device), { dryRun: true, pending: rateWrite() });
      expect(result.error, device).toBeNull();
      expect(result.steps.map((s) => s.unverified.includes("file_rate_matches")), device).toEqual([true, false, false]);
      expect(t.calls.map((c) => c.address.paramId).slice(0, 2), device).toEqual([895, 766]);
      expect(t.calls.filter((c) => c.method.startsWith("set")), device).toEqual([]);
    }
    // A Follow USB write that turns it On can change the rate; one that turns it Off cannot.
    expect((await apply(() => read("96000"), { dryRun: true, pending: pendingOf({ setting: "device.follow-usb", requested: true }) })).result.error).toBeNull();
    expect((await apply(() => read("96000"), { dryRun: true, pending: pendingOf({ setting: "device.follow-usb", requested: false }) })).result.error).toBe(
      "precondition_failed",
    );
    // Without such a write, and at execution, the read decides it.
    expect((await apply(() => read("96000"), { dryRun: true })).result.error).toBe("precondition_failed");
    expect((await apply(() => read("96000"), { pending: rateWrite() })).result.error).toBe("precondition_failed");
    // A rate read the codec does not decode is a failure, and a rate change received during the preview still stops it (L5).
    expect((await apply(() => read("32000"), { dryRun: true, pending: rateWrite() })).result.error).toBe("invalid_response");
    for (const [note, code] of [
      [rate("96000"), "precondition_failed"],
      [rate("32000"), "invalid_response"],
    ] as const) {
      const notified = (t: FakeTransport) => ({
        then(resolve: (value: unknown) => void) {
          t.notify(note);
          resolve(read("48000"));
        },
      });
      const { result } = await apply(notified, { dryRun: true, pending: rateWrite() });
      expect([result.error, ...result.steps.map((s) => s.outcome)], note.value).toEqual([code, "not_sent", "not_sent", "not_sent"]);
    }
  });

  it("report the first cause that stopped the import, in a dry run and at execution", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const lock = (value: string) => ({ kind: "numeric", address: { paramId: 895, x: "0", y: "0" }, value }) as const;
    const rate = (value: string) => ({ kind: "numeric", address: { paramId: 766, x: "0", y: "0" }, value }) as const;
    type Note = { readonly kind: "numeric"; readonly address: { readonly paramId: number; readonly x: string; readonly y: string }; readonly value: string };
    /** A reply that delivers `notes` before it settles with `record`. */
    const after = (t: FakeTransport, notes: readonly Note[], record: unknown) => ({
      then(resolve: (value: unknown) => void) {
        for (const note of notes) t.notify(note);
        resolve(record);
      },
    });
    const apply = async (build: (t: FakeTransport) => void, dryRun = false) => {
      const t = new FakeTransport();
      build(t);
      const context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      try {
        return { result: await applyCurrent(context, head, { guard, dryRun }), t };
      } finally {
        // A release failure set for the rate observation fails the guard's release too; that is not under test.
        await guard.release().catch(() => undefined);
      }
    };
    // Dry run: a lock, a rate change, or an invalid one during the rate read stops it, though no later step reads.
    for (const [note, code] of [
      [lock("1"), "precondition_failed"],
      [lock("2"), "invalid_response"],
      [rate("96000"), "precondition_failed"],
      [rate("32000"), "invalid_response"],
    ] as const) {
      const { result, t } = await apply((t) => t.script("getNumeric", read("0"), after(t, [note], read("48000"))), true);
      expect([result.error, result.later, ...result.steps.map((s) => s.outcome)], JSON.stringify(note)).toEqual([code, null, "not_sent", "not_sent", "not_sent"]);
      expect(t.calls.filter((c) => c.method.startsWith("set"))).toEqual([]);
    }
    // Execution: a rate change, then an invalid lock value, keeps the rate's cause; the reverse keeps the lock's, the
    // rate change found after it beside it. A lock found after a rate change is the guard's own stop.
    for (const [notes, code, later] of [
      [[rate("96000"), lock("2")], "precondition_failed", null],
      [[lock("2"), rate("96000")], "invalid_response", { code: "precondition_failed", phase: "preparation" }],
    ] as const) {
      const { result } = await apply((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", after(t, notes, accepted), accepted, accepted).script("setText", accepted, accepted, accepted));
      // The refused step reports the same first cause.
      expect([result.error, ...result.steps.map((s) => `${s.outcome} ${s.error}`)], JSON.stringify(notes)).toEqual([code, "accepted null", `not_sent ${code}`, "not_sent null"]);
      expect(result.later, JSON.stringify(notes)).toEqual(later);
    }
    // During the lock read, a lock before an invalid read value: the lock's cause stays, nothing is read or sent after.
    const reading = await apply((t) => t.script("getNumeric", after(t, [lock("1")], read("3"))));
    expect([reading.result.error, reading.result.later, reading.t.calls.length]).toEqual(["precondition_failed", { code: "invalid_response", phase: "response" }, 1]);
    // During the rate read, an invalid lock value before a mismatched rate: the lock's cause stays, the mismatch beside it.
    const early = await apply((t) => t.script("getNumeric", read("0"), after(t, [lock("2")], read("96000"))));
    expect([early.result.error, early.result.later]).toEqual(["invalid_response", { code: "precondition_failed", phase: "preparation" }]);
    // A sent write rejected after a lock: the step keeps its rejection, the import the lock.
    const raced = await apply((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, after(t, [lock("1")], rejected), accepted).script("setText", accepted, accepted, accepted));
    expect([raced.result.error, raced.result.later, ...raced.result.steps.map((s) => `${s.outcome} ${s.error}`)]).toEqual([
      "precondition_failed",
      null,
      "accepted null",
      "rejected device_rejected",
      "not_sent null",
    ]);
    // E3: a stop while the last write is in flight is the overall error, the write keeping its acceptance.
    const inFlight = await apply((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, after(t, [lock("1")], accepted)).script("setText", accepted, accepted, after(t, [lock("1")], accepted)));
    expect([inFlight.result.error, ...inFlight.result.steps.map((s) => s.outcome)]).toEqual(["precondition_failed", "accepted", "accepted", "accepted"]);
    for (const cause of ["interrupted", "connection_lost"] as const) {
      let context: OperationContext | undefined;
      const cancelling = (record: unknown) => ({
        then(resolve: (value: unknown) => void) {
          context?.cancel(cause);
          resolve(record);
        },
      });
      const t = new FakeTransport().script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, cancelling(accepted)).script("setText", accepted, accepted, cancelling(accepted));
      context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      const result = await applyCurrent(context, head, { guard });
      await guard.release();
      expect([result.error, ...result.steps.map((s) => s.outcome)], cause).toEqual([cause, "accepted", "accepted", "accepted"]);
    }
    // A stop after every step settled (here, during the rate observation's release): the accepted import stays a
    // success; a dry run, whose result is settled only after the release, reports it before a release failure.
    const releasing = (t: FakeTransport, fail: boolean) => {
      t.onRelease = () => {
        t.onRelease = undefined;
        t.notify(lock("1"));
      };
      if (fail) t.releaseFailure = new OperationFailureError({ code: "connection_lost", phase: "response", progress: null });
    };
    const settled = await apply((t) => {
      t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, accepted).script("setText", accepted, accepted, accepted);
      releasing(t, false);
    });
    expect([settled.result.error, settled.result.cleanup, settled.result.later, ...settled.result.steps.map((s) => s.outcome)]).toEqual([
      null,
      null,
      null,
      "accepted",
      "accepted",
      "accepted",
    ]);
    for (const fail of [false, true]) {
      const dry = await apply((t) => {
        t.script("getNumeric", read("0"), read("48000"));
        releasing(t, fail);
      }, true);
      expect([dry.result.error, dry.result.cleanup, dry.result.later], `release fails: ${fail}`).toEqual(["precondition_failed", fail ? "connection_lost" : null, null]);
    }
  });

  // E3, in the order things are found: the first cause found after the import stopped is `later`, whatever
  // comes after it; what was found before the stop, or before a failure that came after it, is not.
  it("report beside the import's stop the first cause found after it, in the order found", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const late = { kind: "failure", failure: { kind: "cause", code: "response_timeout", phase: "response" }, evidence: { state: "unconfirmed" } };
    const cancelledRead = { kind: "failure", failure: { kind: "cancelled", phase: "response" }, evidence: { state: "unconfirmed" } };
    const lockNote = (value: string) => ({ kind: "numeric", address: { paramId: 895, x: "0", y: "0" }, value }) as const;
    const rateNote = (value: string) => ({ kind: "numeric", address: { paramId: 766, x: "0", y: "0" }, value }) as const;
    const lost = new OperationFailureError({ code: "connection_lost", phase: "response", progress: null });
    type Env = { t: FakeTransport; stop: () => void; rateSubscription: (activate: (deliver: (n: TransportNotification) => void) => Promise<void>) => void };
    const apply = async (build: (env: Env) => void, dryRun = false) => {
      const t = new FakeTransport();
      let context: OperationContext | undefined;
      const stop = () => context?.cancel("interrupted");
      // The rate observation's subscription, the one prepared after the guard's.
      const rateSubscription = (activate: (deliver: (n: TransportNotification) => void) => Promise<void>) => {
        const prepare = t.prepareSubscription.bind(t);
        t.prepareSubscription = (addresses, operation, deliver) => {
          const subscription = prepare(addresses, operation, deliver);
          return { activate: () => activate(deliver), release: () => subscription.release() };
        };
      };
      context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      build({ t, stop, rateSubscription });
      try {
        return await applyCurrent(context, head, { guard, dryRun });
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    /** A reply that runs `first` (a stop, notifications) and then settles with `record`. */
    const then = (first: () => void, record: unknown) => ({
      then(resolve: (value: unknown) => void) {
        first();
        resolve(record);
      },
    });
    const releasing = (t: FakeTransport, first: () => void, failure?: Error) => {
      t.onRelease = () => {
        t.onRelease = undefined;
        first();
      };
      t.releaseFailure = failure;
    };
    const cases: ReadonlyArray<readonly [string, (env: Env) => void, string | null, unknown]> = [
      [
        "stop, rate notification, rate read late",
        ({ t, stop }) =>
          t.script(
            "getNumeric",
            read("0"),
            then(() => {
              stop();
              t.notify(rateNote("96000"));
            }, late),
          ),
        "interrupted",
        { code: "precondition_failed", phase: "preparation" },
      ],
      [
        "stop, invalid rate notification, rate read late",
        ({ t, stop }) =>
          t.script(
            "getNumeric",
            read("0"),
            then(() => {
              stop();
              t.notify(rateNote("32000"));
            }, late),
          ),
        "interrupted",
        { code: "invalid_response", phase: "preparation" },
      ],
      [
        "stop, rate read late, rate notification at the release",
        ({ t, stop }) => {
          t.script("getNumeric", read("0"), then(stop, late));
          releasing(t, () => t.notify(rateNote("96000")));
        },
        "interrupted",
        { code: "response_timeout", phase: "response" },
      ],
      [
        "stop, rate notification during the registration, registration lost",
        ({ t, stop, rateSubscription }) => {
          t.script("getNumeric", read("0"));
          rateSubscription(async (deliver) => {
            stop();
            deliver(rateNote("96000"));
            throw lost;
          });
        },
        "interrupted",
        { code: "precondition_failed", phase: "preparation" },
      ],
      [
        "every write accepted, rate notification at the release, release lost",
        ({ t }) => {
          t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, accepted).script("setText", accepted, accepted, accepted);
          releasing(t, () => t.notify(rateNote("96000")), lost);
        },
        "connection_lost",
        null,
      ],
      [
        "invalid rate notification, then the rate read mismatched",
        ({ t }) => t.script("getNumeric", read("0"), then(() => t.notify(rateNote("32000")), read("96000"))),
        "invalid_response",
        { code: "precondition_failed", phase: "preparation" },
      ],
      [
        "the rate read late with no stop before it, rate notification at the release",
        ({ t }) => {
          t.script("getNumeric", read("0"), late);
          releasing(t, () => t.notify(rateNote("96000")));
        },
        "response_timeout",
        { code: "precondition_failed", phase: "preparation" },
      ],
      // An execution whose every write was accepted is settled before the release: a stop and a rate change during
      // the release add nothing to it, nor to a release failure.
      [
        "every write accepted, a stop and a rate change at the release",
        ({ t, stop }) => {
          t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, accepted).script("setText", accepted, accepted, accepted);
          releasing(t, () => {
            stop();
            t.notify(rateNote("96000"));
          });
        },
        null,
        null,
      ],
      [
        "every write accepted, a stop and a rate change at the release, release lost",
        ({ t, stop }) => {
          t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, accepted).script("setText", accepted, accepted, accepted);
          releasing(
            t,
            () => {
              stop();
              t.notify(rateNote("96000"));
            },
            lost,
          );
        },
        "connection_lost",
        null,
      ],
      [
        "a write rejected, rate notification at the release",
        ({ t }) => {
          t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, rejected, accepted).script("setText", accepted, accepted, accepted);
          releasing(t, () => t.notify(rateNote("96000")));
        },
        "device_rejected",
        { code: "precondition_failed", phase: "preparation" },
      ],
      // The same code from another source is still a cause of its own; a cancellation is not.
      [
        "invalid lock notification, then the lock read invalid",
        ({ t }) => t.script("getNumeric", then(() => t.notify(lockNote("2")), read("9"))),
        "invalid_response",
        { code: "invalid_response", phase: "response" },
      ],
      [
        "invalid lock notification, then the lock read cancelled",
        ({ t }) => t.script("getNumeric", then(() => t.notify(lockNote("2")), cancelledRead)),
        "invalid_response",
        null,
      ],
      [
        "invalid lock notification during the rate read, then the rate read invalid",
        ({ t }) => t.script("getNumeric", read("0"), then(() => t.notify(lockNote("2")), read("1"))),
        "invalid_response",
        { code: "invalid_response", phase: "response" },
      ],
      [
        "lock notification during the rate read, then the rate read mismatched",
        ({ t }) => t.script("getNumeric", read("0"), then(() => t.notify(lockNote("1")), read("96000"))),
        "precondition_failed",
        { code: "precondition_failed", phase: "preparation" },
      ],
      [
        "invalid lock notification during the registration, then the registration invalid",
        ({ t, rateSubscription }) => {
          t.script("getNumeric", read("0"));
          rateSubscription(async () => {
            t.notify(lockNote("2"));
            throw new OperationFailureError({ code: "invalid_response", phase: "response", progress: null });
          });
        },
        "invalid_response",
        { code: "invalid_response", phase: "response" },
      ],
      [
        "invalid lock notification during the registration, then the registration cancelled",
        ({ t, rateSubscription }) => {
          t.script("getNumeric", read("0"));
          rateSubscription(async () => {
            t.notify(lockNote("2"));
            throw new OperationFailureError({ code: "invalid_response", phase: "send", progress: null, cancelled: true });
          });
        },
        "invalid_response",
        null,
      ],
    ];
    for (const [name, build, error, later] of cases) {
      const result = await apply(build);
      expect([result.error, result.later], name).toEqual([error, later]);
    }
    // A rate read that fails of its own and a rate change notified some turns of the event loop later: while the rate
    // subscription still holds, whichever the import met first is the error and the other is beside it, at every
    // distance, in a dry run and at execution; a change notified after its release is not observed.
    for (const dryRun of [false, true]) {
      let observed = 0;
      for (let turns = 0; turns < 40; turns += 1) {
        let active = false;
        const result = await apply(({ t }) => {
          // Completions in microtasks, so the distances below reach past the read's handling and the release.
          t.timers = false;
          t.script(
            "getNumeric",
            read("0"),
            then(() => {
              let later: Promise<void> = Promise.resolve();
              for (let i = 0; i < turns; i += 1) later = later.then(() => undefined);
              void later.then(() => {
                active = t.subscriptions.some((s) => s.addresses.some((a) => a.paramId === 766) && s.state === "active");
                t.notify(rateNote("96000"));
              });
            }, late),
          );
        }, dryRun);
        const name = `dry run ${dryRun}, ${turns} turns, observed ${active}`;
        if (active) {
          observed += 1;
          expect([result.error, result.later?.code].sort(), name).toEqual(["precondition_failed", "response_timeout"]);
        } else {
          expect([result.error, result.later], name).toEqual(["response_timeout", null]);
        }
      }
      expect(observed, `dry run ${dryRun}: distances at which the change was observed`).toBeGreaterThan(0);
    }
    // The last write accepted, then a stop and a rate change some turns later: a success the import settled has no
    // cause beside it, and a release that then fails is reported alone; before the success was settled, the stop
    // is the error and the change beside it.
    for (const fails of [false, true]) {
      for (let turns = 0; turns < 40; turns += 1) {
        const result = await apply(({ t, stop }) => {
          t.timers = false;
          const last = then(() => {
            let later: Promise<void> = Promise.resolve();
            for (let i = 0; i < turns; i += 1) later = later.then(() => undefined);
            void later.then(() => {
              stop();
              t.notify(rateNote("96000"));
            });
          }, accepted);
          t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted, last).script("setText", accepted, accepted, last);
          if (fails) t.releaseFailure = lost;
        });
        const name = `release fails ${fails}, ${turns} turns`;
        if (result.error === "interrupted") {
          expect(result.later?.code ?? null, name).not.toBe(null);
        } else {
          expect([result.error, result.later], name).toEqual([fails ? "connection_lost" : null, null]);
        }
      }
    }
    // A rate read the transport cancelled with no stop in the context ends the import; a rate change the
    // subscription still receives after it is not lost: it is the error or the cause beside it.
    for (const dryRun of [false, true]) {
      for (let turns = 0; turns < 40; turns += 1) {
        let active = false;
        const result = await apply(({ t }) => {
          t.timers = false;
          t.script(
            "getNumeric",
            read("0"),
            then(() => {
              let later: Promise<void> = Promise.resolve();
              for (let i = 0; i < turns; i += 1) later = later.then(() => undefined);
              void later.then(() => {
                active = t.subscriptions.some((s) => s.addresses.some((a) => a.paramId === 766) && s.state === "active");
                t.notify(rateNote("96000"));
              });
            }, cancelledRead),
          );
        }, dryRun);
        const name = `dry run ${dryRun}, ${turns} turns, observed ${active}`;
        const found = [result.error, result.later?.code];
        if (active) {
          expect(found, name).toContain("precondition_failed");
        } else {
          expect([result.error, result.later], name).toEqual(["internal_error", null]);
        }
      }
    }
    // The observation's own preparation failing, after the owner's stop and without one: the stop stays the error
    // and the failure goes beside it; without a stop the failure is the error. An exception that carries no
    // failure is an internal error.
    for (const [where, thrown, code] of [
      ["createOperation", new Error("adapter"), "internal_error"],
      ["prepareSubscription", new Error("adapter"), "internal_error"],
      ["prepareSubscription", lost, "connection_lost"],
      ["activate", new Error("adapter"), "internal_error"],
      ["activate", lost, "connection_lost"],
    ] as const) {
      for (const stopped of [true, false]) {
        const result = await apply(({ t, stop }) => {
          t.script("getNumeric", stopped ? then(stop, read("0")) : read("0"));
          if (where === "createOperation") {
            t.createOperation = () => {
              throw thrown;
            };
          } else if (where === "prepareSubscription") {
            t.prepareSubscription = () => {
              throw thrown;
            };
          } else {
            t.activation = thrown;
          }
        });
        const name = `${where} ${thrown.message} after a stop: ${stopped}`;
        expect([result.error, result.later], name).toEqual(stopped ? ["interrupted", { code, phase: thrown === lost ? "response" : "preparation" }] : [code, null]);
      }
    }
  });

  // E3: the owner's stop (a Ctrl+C) stays the import's error, and what a prerequisite found after it goes beside it:
  // the lock read's or the rate read's own failure, or a rate change the read or a notification found. Nothing is
  // read for it, and a read the stop cancelled adds nothing.
  it("report beside the owner's stop what a prerequisite found after it", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const failed = (code: string) => ({ kind: "failure", failure: { kind: "cause", code, phase: "response" }, evidence: { state: "unconfirmed" } });
    const cancelled = { kind: "failure", failure: { kind: "cancelled", phase: "response" }, evidence: { state: "unconfirmed" } };
    const rate = (value: string) => ({ kind: "numeric", address: { paramId: 766, x: "0", y: "0" }, value }) as const;
    const apply = async (build: (t: FakeTransport, stopped: (record: unknown) => unknown) => void) => {
      const t = new FakeTransport();
      let context: OperationContext | undefined;
      /** A reply that settles with `record` once the owner has stopped the import. */
      const stopped = (record: unknown) => ({
        then(resolve: (value: unknown) => void) {
          context?.cancel("interrupted");
          resolve(record);
        },
      });
      build(t, stopped);
      context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      try {
        return { result: await applyCurrent(context, head, { guard }), t };
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    for (const [name, build, later, reads, handed] of [
      ["lock read lost", (t, stopped) => t.script("getNumeric", stopped(failed("connection_lost"))), { code: "connection_lost", phase: "response" }, 1, 0],
      ["lock read cancelled", (t, stopped) => t.script("getNumeric", stopped(cancelled)), null, 1, 0],
      ["rate read late", (t, stopped) => t.script("getNumeric", read("0"), stopped(failed("response_timeout"))), { code: "response_timeout", phase: "response" }, 2, 0],
      ["rate read mismatched", (t, stopped) => t.script("getNumeric", read("0"), stopped(read("96000"))), { code: "precondition_failed", phase: "preparation" }, 2, 0],
      ["rate read cancelled", (t, stopped) => t.script("getNumeric", read("0"), stopped(cancelled)), null, 2, 0],
      [
        "rate notified after the stop",
        (t, stopped) => {
          // The stop came after the rate read was sent and it read the file's rate, so the steps go on to the
          // transport, which refuses them unsent for the cancelled operation.
          const unsent = { kind: "failure", failure: { kind: "cancelled", phase: "admission" }, evidence: { state: "not_sent" } };
          t.script("getNumeric", read("0"), stopped(read("48000")))
            .script("setNumeric", unsent, unsent, unsent)
            .script("setText", unsent, unsent, unsent);
          t.onRelease = () => {
            t.onRelease = undefined;
            t.notify(rate("96000"));
          };
        },
        { code: "precondition_failed", phase: "preparation" },
        2,
        1,
      ],
    ] as const satisfies ReadonlyArray<readonly [string, (t: FakeTransport, stopped: (record: unknown) => unknown) => void, unknown, number, number]>) {
      const { result, t } = await apply(build);
      expect([result.error, result.later, ...result.steps.map((s) => s.outcome)], name).toEqual(["interrupted", later, "not_sent", "not_sent", "not_sent"]);
      expect(t.calls.filter((c) => c.method === "getNumeric"), name).toHaveLength(reads);
      // Handed over only where the steps ran, and refused unsent there.
      expect(t.calls.filter((c) => c.method.startsWith("set")), name).toHaveLength(handed);
    }
  });

  it("say how far the import got and what stopped it apart from the rate observation's release (O11)", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const lost = { kind: "failure", failure: { kind: "cause", code: "connection_lost", phase: "response" }, evidence: { state: "unconfirmed" } };
    const apply = async (build: (t: FakeTransport) => void, options: { readonly dryRun?: boolean; readonly release?: Error; readonly model?: Model } = {}) => {
      const t = new FakeTransport();
      build(t);
      const context = new OperationContext(t, options.model ?? "URX22");
      const guard = await ConsoleLockGuard.open(context);
      if (options.release !== undefined) t.releaseFailure = options.release;
      try {
        return await applyCurrent(context, head, { guard, dryRun: options.dryRun === true });
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    const view = (result: { error: string | null; stop: string | null; cleanup: string | null; reached: number }) => [result.error, result.stop, result.cleanup, result.reached];
    const released = new OperationFailureError({ code: "connection_lost", phase: "response", progress: null });
    const writes = (t: FakeTransport, ...replies: unknown[]) => t.script("setNumeric", ...replies).script("setText", ...replies);
    // Every step previewed, or accepted.
    expect(view(await apply((t) => t.script("getNumeric", read("0"), read("48000")), { dryRun: true }))).toEqual([null, null, null, 3]);
    expect(view(await apply((t) => writes(t.script("getNumeric", read("0"), read("48000")), accepted, accepted, accepted)))).toEqual([null, null, null, 3]);
    // Stopped before its first step: a plan for another model, a locked unit, a rate other than the file's.
    expect(view(await apply((t) => t.script("getNumeric", read("0")), { model: "URX44" }))).toEqual(["invalid_input", "invalid_input", null, 0]);
    expect(view(await apply((t) => t.script("getNumeric", read("1")), { dryRun: true }))).toEqual(["precondition_failed", "precondition_failed", null, 0]);
    expect(view(await apply((t) => t.script("getNumeric", read("0"), read("96000")), { dryRun: true }))).toEqual(["precondition_failed", "precondition_failed", null, 0]);
    // Stopped at its second step, which carries the error.
    const second = await apply((t) => writes(t.script("getNumeric", read("0"), read("48000")), accepted, rejected));
    expect(view(second)).toEqual(["device_rejected", "device_rejected", null, 2]);
    expect(second.steps.map((s) => s.error)).toEqual([null, "device_rejected", null]);
    // The release alone failed: nothing stopped the import.
    expect(view(await apply((t) => writes(t.script("getNumeric", read("0"), read("48000")), accepted, accepted, accepted), { release: released }))).toEqual([
      "connection_lost",
      null,
      "connection_lost",
      3,
    ]);
    // The rate read and the release failed with one code: the stop and the release apart.
    expect(view(await apply((t) => t.script("getNumeric", read("0"), lost), { release: released }))).toEqual(["connection_lost", "connection_lost", "connection_lost", 0]);
  });

  it("say how many of the import's stop and later cause it met before its owner's cancellation (E3)", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const refused = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const cancelled = { kind: "failure", failure: { kind: "cancelled", phase: "response" }, evidence: { state: "unconfirmed" } };
    const notified = (paramId: number, value: string) => ({ kind: "numeric", address: { paramId, x: "0", y: "0" }, value }) as const;
    type Build = (t: FakeTransport, owner: { readonly cancel: () => void; readonly before: (record: unknown, first?: () => void) => unknown }) => void;
    const apply = async (build: Build, options: { readonly model?: Model; readonly cancelFirst?: boolean } = {}) => {
      const t = new FakeTransport();
      let context: OperationContext | undefined;
      const cancel = () => context?.cancel("interrupted");
      /** A reply that settles with `record` once `first` has run. */
      const before = (record: unknown, first: () => void = cancel) => ({
        then(resolve: (value: unknown) => void) {
          first();
          resolve(record);
        },
      });
      build(t, { cancel, before });
      context = new OperationContext(t, options.model ?? "URX22");
      const guard = await ConsoleLockGuard.open(context);
      if (options.cancelFirst === true) cancel();
      try {
        const result = await applyCurrent(context, head, { guard });
        return [result.stop, result.later?.code ?? null, result.beforeCancel];
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    const writes = (t: FakeTransport, ...replies: unknown[]) => t.script("setNumeric", ...replies).script("setText", ...replies);
    const releasing = (t: FakeTransport, then: () => void) => {
      t.onRelease = () => {
        t.onRelease = undefined;
        then();
      };
    };
    // Not cancelled: every cause present, none when nothing stopped the import.
    expect(await apply((t) => writes(t.script("getNumeric", read("0"), read("48000")), accepted, accepted, accepted))).toEqual([null, null, 0]);
    expect(await apply((t) => writes(t.script("getNumeric", read("0"), read("48000")), accepted, rejected))).toEqual(["device_rejected", null, 1]);
    // The owner's cancellation first: the stop is that cancellation.
    expect(await apply((t, { before }) => t.script("getNumeric", read("0"), before(cancelled)))).toEqual(["interrupted", null, 0]);
    // The rate read refused, then the owner's cancellation while the rate observation is released.
    expect(await apply((t, { cancel }) => (t.script("getNumeric", read("0"), refused), releasing(t, cancel)))).toEqual(["device_rejected", null, 1]);
    // A rate notification other than the file's, then the rate read refused, then the owner's cancellation.
    expect(
      await apply((t, { cancel, before }) => (t.script("getNumeric", read("0"), before(refused, () => t.notify(notified(766, "96000")))), releasing(t, cancel))),
    ).toEqual(["precondition_failed", "device_rejected", 2]);
    // A step refused, then the owner's cancellation, then a rate notification other than the file's.
    expect(
      await apply((t, { cancel }) => {
        writes(t.script("getNumeric", read("0"), read("48000")), accepted, rejected);
        releasing(t, () => {
          cancel();
          t.notify(notified(766, "96000"));
        });
      }),
    ).toEqual(["device_rejected", "precondition_failed", 1]);
    // A rate notification other than the file's during a step, then the owner's cancellation, then another one.
    expect(
      await apply((t, { cancel, before }) => {
        writes(t.script("getNumeric", read("0"), read("48000")), before(accepted, () => t.notify(notified(766, "96000"))));
        releasing(t, () => {
          cancel();
          t.notify(notified(766, "44100"));
        });
      }),
    ).toEqual(["precondition_failed", "precondition_failed", 1]);
    // The Console Lock guard's latch is not the owner's cancellation.
    expect(
      await apply((t, { cancel, before }) => {
        writes(t.script("getNumeric", read("0"), read("48000")), before(accepted, () => t.notify(notified(895, "1"))));
        releasing(t, cancel);
      }),
    ).toEqual(["precondition_failed", null, 1]);
    // Stopped before its first step: a locked unit, a plan for another model; and the owner's cancellation before it.
    expect(await apply((t) => t.script("getNumeric", read("1")))).toEqual(["precondition_failed", null, 1]);
    expect(await apply((t) => t.script("getNumeric", read("0")), { model: "URX44" })).toEqual(["invalid_input", null, 1]);
    expect(await apply((t) => t.script("getNumeric", read("0")), { model: "URX44", cancelFirst: true })).toEqual(["invalid_input", null, 0]);
    expect(await apply((t) => t.script("getNumeric", cancelled), { cancelFirst: true })).toEqual(["interrupted", null, 0]);
  });

  it("count what the guard's lock read met before the owner's cancellation, as it met them (E3)", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 3), omissions: [] };
    const refused = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const lost = { kind: "failure", failure: { kind: "cause", code: "connection_lost", phase: "response" }, evidence: { state: "unconfirmed" } };
    const cancelled = { kind: "failure", failure: { kind: "cancelled", phase: "response" }, evidence: { state: "unconfirmed" } };
    const locked = { kind: "numeric", address: { paramId: 895, x: "0", y: "0" }, value: "1" } as const;
    /** The lock read's reply, `record`, settling once `events` have run in order. */
    const view = async (record: unknown, events: readonly ("lock" | "cancel")[], wrap?: (guard: ConsoleLockGuard, context: OperationContext) => ConsoleLockGuard) => {
      const t = new FakeTransport();
      let context: OperationContext | undefined;
      t.script("getNumeric", {
        then(resolve: (value: unknown) => void) {
          for (const event of events) {
            if (event === "lock") t.notify(locked);
            else context?.cancel("interrupted");
          }
          resolve(record);
        },
      });
      context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      try {
        const result = await applyCurrent(context, head, { guard: wrap === undefined ? guard : wrap(guard, context) });
        return [result.stop, result.later?.code ?? null, result.beforeCancel];
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    // A lock notification, then the owner's cancellation, then the read's refusal or its cancellation.
    expect(await view(refused, ["lock", "cancel"])).toEqual(["precondition_failed", "device_rejected", 1]);
    expect(await view(cancelled, ["lock", "cancel"])).toEqual(["precondition_failed", null, 1]);
    // The owner's cancellation first.
    expect(await view(refused, ["cancel", "lock"])).toEqual(["interrupted", "device_rejected", 0]);
    expect(await view(cancelled, ["cancel", "lock"])).toEqual(["interrupted", null, 0]);
    // No cancellation: both causes.
    expect(await view(refused, ["lock"])).toEqual(["precondition_failed", "device_rejected", 2]);
    expect(await view(cancelled, ["lock"])).toEqual(["precondition_failed", null, 1]);
    // The read lost, then the owner's cancellation before the import takes the guard's failure, whatever its cause.
    for (const cause of ["interrupted", "connection_lost"] as const) {
      const late = (guard: ConsoleLockGuard, context: OperationContext) =>
        ({
          begin: (c: OperationContext) =>
            guard.begin(c).catch((error: unknown) => {
              context.cancel(cause);
              throw error;
            }),
        }) as unknown as ConsoleLockGuard;
      expect(await view(lost, [], late), cause).toEqual(["connection_lost", null, 1]);
    }
    // The owner's cancellation before a guard that refuses the operation before any request.
    const t = new FakeTransport();
    const context = new OperationContext(t, "URX22");
    const released = await ConsoleLockGuard.open(context);
    await released.release();
    const other = await ConsoleLockGuard.open(new OperationContext(new FakeTransport(), "URX22"));
    context.cancel("interrupted");
    for (const guard of [released, other]) {
      const result = await applyCurrent(context, head, { guard });
      expect([result.stop, result.beforeCancel]).toEqual(["internal_error", 0]);
    }
    expect(t.calls).toEqual([]);
  });

  it("keep the first failure and every step's result when the rate observation's release fails", async () => {
    const plan = planCurrent(synthesize("URX22"), "URX22");
    const head = { ...plan, steps: plan.steps.filter((s) => s.planned !== null).slice(0, 2), omissions: [] };
    const read = (value: string) => ({ kind: "success", value, evidence: { state: "read" } });
    const accepted = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } };
    const lost = new OperationFailureError({ code: "connection_lost", phase: "response", progress: null });
    const apply = async (build: (t: FakeTransport) => void, activation?: Error) => {
      const t = new FakeTransport();
      build(t);
      const context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      t.activation = activation;
      t.releaseFailure = lost;
      try {
        return await applyCurrent(context, head, { guard });
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    const outcomes = (result: { error: string | null; cleanup: string | null; steps: readonly { outcome: string }[] }) => [
      result.error,
      result.cleanup,
      ...result.steps.map((s) => s.outcome),
    ];
    // The rate registration fails: its own cause stays, the failed release beside it.
    const activation = await apply((t) => t.script("getNumeric", read("0")), new OperationFailureError({ code: "device_rejected", phase: "response", progress: null }));
    expect(outcomes(activation)).toEqual(["device_rejected", "connection_lost", "not_sent", "not_sent"]);
    // A failure the registration's own cleanup settled is the cause that goes beside its own (E3), as
    // the guard's is (`cleanupFailureOf`).
    const lostAt = (request: string) => ({ cleanup: { state: "connection_closed", failure: { kind: "cause", code: "connection_lost", phase: "subscription", request } } });
    const unregistration = lostAt("response");
    const settled = await apply(
      (t) => t.script("getNumeric", read("0")),
      new OperationFailureError({ code: "device_rejected", phase: "response", progress: unregistration }),
    );
    expect([...outcomes(settled), settled.later]).toEqual(["device_rejected", "connection_lost", "not_sent", "not_sent", { code: "connection_lost", phase: "response" }]);
    // The phase is the one the failed unregistration was in, as the record names it.
    const sending = await apply(
      (t) => t.script("getNumeric", read("0")),
      new OperationFailureError({ code: "device_rejected", phase: "response", progress: lostAt("send") }),
    );
    expect(sending.later).toEqual({ code: "connection_lost", phase: "send" });
    // One that names no request keeps the record's lifecycle phase.
    const unnamed = await apply(
      (t) => t.script("getNumeric", read("0")),
      new OperationFailureError({
        code: "device_rejected",
        phase: "response",
        progress: { cleanup: { state: "connection_closed", failure: { kind: "cause", code: "connection_lost", phase: "subscription", request: null } } },
      }),
    );
    expect(unnamed.later).toEqual({ code: "connection_lost", phase: "subscription" });
    expect(activation.later, "a registration whose cleanup failed nothing has none").toBeNull();
    // A later the registration's failure already carries stays the one, as the guard keeps it; the
    // cleanup's failure behind it does not replace it, and the release's result stays its own.
    const invalid = { code: "invalid_response", phase: "response" } as const;
    for (const progress of [null, unregistration]) {
      const carried = await apply(
        (t) => t.script("getNumeric", read("0")),
        new OperationFailureError({ code: "device_rejected", phase: "response", progress, later: invalid }),
      );
      expect([...outcomes(carried), carried.later], JSON.stringify(progress)).toEqual([
        "device_rejected",
        "connection_lost",
        "not_sent",
        "not_sent",
        invalid,
      ]);
    }
    // The rate read fails.
    const readFails = await apply((t) => t.script("getNumeric", read("0"), { kind: "failure", failure: { kind: "cause", code: "response_timeout", phase: "response" }, evidence: { state: "unconfirmed" } }));
    expect(outcomes(readFails)).toEqual(["response_timeout", "connection_lost", "not_sent", "not_sent"]);
    // The second write is rejected: the accepted and rejected steps are still returned.
    const second = await apply((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, rejected).script("setText", accepted, rejected));
    expect(outcomes(second)).toEqual(["device_rejected", "connection_lost", "accepted", "rejected"]);
    // Every write accepted: the release is the first failure.
    const all = await apply((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted).script("setText", accepted, accepted));
    expect(outcomes(all)).toEqual(["connection_lost", "connection_lost", "accepted", "accepted"]);
    // The observation's owner fails to finish: the results are still returned, the failure in cleanup.
    const finishing = async (build: (t: FakeTransport) => void) => {
      const t = new FakeTransport();
      build(t);
      const context = new OperationContext(t, "URX22");
      const guard = await ConsoleLockGuard.open(context);
      t.finishFailure = new Error("adapter failure");
      try {
        return await applyCurrent(context, head, { guard });
      } finally {
        await guard.release().catch(() => undefined);
      }
    };
    expect(outcomes(await finishing((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted).script("setText", accepted, accepted)))).toEqual([
      "internal_error",
      "internal_error",
      "accepted",
      "accepted",
    ]);
    expect(outcomes(await finishing((t) => t.script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, rejected).script("setText", accepted, rejected)))).toEqual([
      "device_rejected",
      "internal_error",
      "accepted",
      "rejected",
    ]);
    // A released observation reports no cleanup failure.
    const t = new FakeTransport().script("getNumeric", read("0"), read("48000")).script("setNumeric", accepted, accepted).script("setText", accepted, accepted);
    const context = new OperationContext(t, "URX22");
    const guard = await ConsoleLockGuard.open(context);
    expect(outcomes(await applyCurrent(context, head, { guard }))).toEqual([null, null, "accepted", "accepted"]);
    await guard.release();
  });
});

describe("CURRENT Insert-FX parameters (F18-X-A, F18-N-A)", () => {
  const NONE = 4294967295;
  const params = (plan: ReturnType<typeof planCurrent>, setting = "channel.insert-fx.parameter") =>
    plan.steps.filter((s) => s.setting === setting).map((s) => {
      const target = s.target as { channel?: number; bus?: string; effect: string; parameter: string; band?: string };
      return `${target.channel ?? target.bus} ${target.effect} ${target.parameter}${target.band === undefined ? "" : ` ${target.band}`}`;
    });
  const omitted = (plan: ReturnType<typeof planCurrent>, setting: string) =>
    plan.omissions.filter((o) => o.setting === setting).map((o) => `${(o.target as { parameter: string }).parameter} ${o.reason}`);
  const CLEAN = ["blend", "volume", "distortion", "bass", "middle", "treble", "presence", "output", "speaker-type", "mic-position", "modulation", "mod-speed", "mod-depth", "gate", "gate-level"];
  const MBC_MANUAL = [
    ...["low", "mid", "high"].flatMap((band) => ["attack", "threshold", "ratio", "gain", "bypass"].map((name) => `${name} ${band}`)),
    "xover-low-mid",
    "xover-mid-high",
    "release",
    "out-gain",
  ];

  it("send each engine the file selects once, at its first holder with that holder's type, between the selectors and the On switches", () => {
    for (const model of models) {
      // The synthesized file: every mono channel on Clean, every output on the Multi-band compressor.
      const plan = planCurrent(synthesize(model), model);
      expect(params(plan), model).toEqual(CLEAN.map((name) => `1 clean ${name}`));
      expect(params(plan, "bus.insert-fx.parameter"), model).toEqual(["one-knob-on", "one-knob-level", ...MBC_MANUAL].map((name) => `stereo multi-band-comp ${name}`));
      const phase6 = plan.steps.filter((s) => s.phase === 6).map((s) => s.setting);
      const blocks = phase6.filter((setting, index) => index === 0 || phase6[index - 1] !== setting);
      expect(blocks, model).toEqual(["channel.insert-fx.type", "bus.insert-fx.type", "channel.insert-fx.parameter", "bus.insert-fx.parameter", "channel.insert-fx.on", "bus.insert-fx.on"]);
      // Planned at execution: each step makes its own selector checks there.
      expect(plan.steps.filter((s) => s.setting.endsWith(".insert-fx.parameter")).every((s) => s.planned === null), model).toBe(true);
    }
    // Each family's engine once, in holder order; the H and S Companders share one, at the first, with its own type.
    const mixed = planCurrent(
      // The output engine holds Compander values here: Ratio 1 and Width 1 dB.
      synthesize("URX44V", { "135:0": NONE, "135:1": 512, "135:2": 1794, "135:3": 1793, "578:0": NONE, "671:0": 1793, "671:2": 1794, "693:7": 100, "693:11": 100 }),
      "URX44V",
    );
    const engines = [...new Set(params(mixed).map((row) => row.split(" ").slice(0, 2).join(" ")))];
    expect(engines).toEqual(["2 pitch-fix", "3 compander-s"]);
    expect(params(mixed).filter((row) => row.startsWith("3 "))).toEqual(["threshold", "ratio", "attack", "release", "gain", "width"].map((name) => `3 compander-s ${name}`));
    expect(params(mixed, "bus.insert-fx.parameter")).toEqual(["threshold", "ratio", "attack", "release", "gain", "width"].map((name) => `mix-1 compander-h ${name}`));
    // No holder selected: no parameter, and the engines' stored values are not required.
    const none = { "135:0": NONE, "135:1": NONE, "578:0": NONE, "671:0": NONE, "671:2": NONE };
    const empty = planCurrent(synthesize("URX22", { ...none, "697:7": 999, "693:26": 999 }), "URX22");
    expect([...params(empty), ...params(empty, "bus.insert-fx.parameter")]).toEqual([]);
  });

  it("send each holder's stored On/Off once, after the engines, only where its file selector selects an effect", async () => {
    const holders = (model: Model) => [
      ...MONO_CHANNELS[model].map((channel) => ({ setting: "channel.insert-fx.on", target: { channel }, selector: `135:${channel - 1}`, on: `134:${channel - 1}` })),
      { setting: "bus.insert-fx.on", target: { bus: "stereo" }, selector: "578:0", on: "577:0" },
      { setting: "bus.insert-fx.on", target: { bus: "mix-1" }, selector: "671:0", on: "670:0" },
      { setting: "bus.insert-fx.on", target: { bus: "mix-2" }, selector: "671:2", on: "670:2" },
    ];
    const onRows = (plan: ReturnType<typeof planCurrent>) =>
      plan.steps.filter((s) => s.setting.endsWith(".insert-fx.on")).map((s) => `${JSON.stringify(s.target)} ${s.requested}`);
    for (const model of models) {
      for (const none of holders(model)) {
        for (const stored of [0, 1]) {
          // One holder on none, its switch stored On or Off or missing; every other holder keeps its effect and its switch On.
          const others = holders(model).filter((h) => h.selector !== none.selector);
          const overrides = Object.fromEntries([[none.selector, NONE], [none.on, stored], ...others.map((h) => [h.on, 1])]);
          for (const file of [synthesize(model, overrides), synthesize(model, { ...overrides, [none.on]: undefined as never })]) {
            const plan = planCurrent(file, model);
            expect(onRows(plan), `${model} ${JSON.stringify(none.target)} ${stored}`).toEqual(others.map((h) => `${JSON.stringify(h.target)} true`));
            // Each On after every engine value.
            const lastParameter = plan.steps.map((s) => s.setting).lastIndexOf("bus.insert-fx.parameter");
            const firstOn = plan.steps.findIndex((s) => s.setting.endsWith(".insert-fx.on"));
            expect(firstOn, model).toBeGreaterThan(Math.max(lastParameter, plan.steps.map((s) => s.setting).lastIndexOf("channel.insert-fx.parameter")));
          }
        }
      }
      // Every holder on none: no On/Off is planned, sent or previewed.
      const all = Object.fromEntries(holders(model).flatMap((h) => [[h.selector, NONE], [h.on, 1]]));
      const plan = planCurrent(synthesize(model, all), model);
      expect(onRows(plan), model).toEqual([]);
      class Unit extends FakeTransport {
        override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
          const value = ({ 895: "0", 766: "48000", 679: "0", 683: "768" } as Record<number, string>)[address.paramId] ?? "0";
          this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
        }
        override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
          this.calls.push({ method: "setNumeric", address: address as never, value: value as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value: null, evidence: { state: "accepted" } });
        }
      }
      for (const dryRun of [false, true]) {
        const unit = new Unit();
        const context = new OperationContext(unit, model);
        const guard = await ConsoleLockGuard.open(context);
        // Phase 6 alone: every selector, then (with no holder) nothing else.
        const phase6 = { ...plan, steps: plan.steps.filter((s) => s.phase === 6), omissions: [] };
        expect(phase6.steps.every((s) => s.setting.endsWith(".insert-fx.type")), model).toBe(true);
        const result = await applyCurrent(context, phase6, { guard, dryRun });
        await guard.release();
        expect(result.error, `${model} dry ${dryRun}`).toBeNull();
        expect(unit.calls.filter((c) => c.method === "setNumeric").length, `${model} dry ${dryRun}`).toBe(dryRun ? 0 : phase6.steps.length);
        expect(result.steps.filter((s) => s.setting.endsWith(".insert-fx.on")), `${model} dry ${dryRun}`).toEqual([]);
        expect(unit.calls.filter((c) => c.method === "setNumeric" && [134, 577, 670].includes(c.address.paramId)), `${model} dry ${dryRun}`).toEqual([]);
      }
    }
  });

  it("wait before a step that reads a prerequisite for the import's own write of it to be announced, at most 300 ms from its send, by the transport's delay (K36-9)", async () => {
    const model: Model = "URX44";
    // STEREO on Flex12GEQ: its EQ Type write, then the GEQ steps, which read the EQ Type (and Link and Limit) first.
    const plan = planCurrent(synthesize(model, { "497:0": 2 }), model);
    const stereo = { ...plan, steps: plan.steps.filter((s) => s.phase === 5 && (s.target as { bus: string }).bus === "stereo"), omissions: [] };
    expect(stereo.steps[0]?.setting, model).toBe("bus.eq.type");
    // FX 1 on REV-X Hall: its type, then Room Size, which its Reverb Time reads.
    const fx = { ...plan, steps: plan.steps.filter((s) => s.phase === 7 && (s.target as { bus: string }).bus === "fx-1"), omissions: [] };
    const headCount = (steps: readonly { setting: string; target: object }[]) =>
      steps.filter((s) => ["bus.eq.type", "bus.geq.link", "bus.geq.limit", "bus.fx.type"].includes(s.setting) || (s.target as { parameter?: string }).parameter === "room-size").length;
    type Announce = "sent" | "other" | "none";
    class Unit extends FakeTransport {
      readonly events: string[] = [];
      readonly delays: number[] = [];
      constructor(readonly announce: Announce) {
        super();
      }
      /**
       * A bound that ends a few milliseconds later, its end recorded; where the unit announces the value sent, one that
       * never ends, so the import ends only if each announcement ends its wait.
       */
      delay(ms: number): Promise<void> {
        this.delays.push(ms);
        this.events.push("bound starts");
        if (this.announce === "sent") return new Promise(() => {});
        return new Promise((resolve) => setTimeout(() => (this.events.push("bound ends"), resolve()), 5));
      }
      override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
        this.events.push(`get ${address.paramId}`);
        this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
        const value = ({ 895: "0", 766: "48000", 497: "2" } as Record<number, string>)[address.paramId] ?? "0";
        return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
      }
      override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
        this.events.push(`set ${address.paramId}`);
        this.calls.push({ method: "setNumeric", address: address as never, value: value as never, ticket: request.requestTicket });
        // The unit announces before it answers: the value sent, or another one (the value it replaced, say).
        if (this.announce !== "none") this.notify({ kind: "numeric", address: address as never, value: this.announce === "sent" ? value : `${Number(value) + 1}` } as never);
        return Promise.resolve({ kind: "success", value: null, evidence: { state: "accepted" } });
      }
    }
    const run = async (unit: FakeTransport, part: typeof stereo) => {
      const context = new OperationContext(unit, model);
      const guard = await ConsoleLockGuard.open(context);
      const result = await applyCurrent(context, part, { guard });
      await guard.release();
      return result;
    };
    for (const [label, part] of [["geq", stereo], ["fx", fx]] as const) {
      // Every head's write starts a 300 ms bound at its send, after any read it makes first.
      for (const announce of ["sent", "other", "none"] as const) {
        const unit = new Unit(announce);
        expect((await run(unit, part)).error, `${label} ${announce}`).toBeNull();
        expect(unit.delays, `${label} ${announce}`).toEqual(Array(headCount(part.steps)).fill(300));
        for (const [index, event] of unit.events.entries()) {
          if (event === "bound starts") expect(unit.events[index + 1]?.startsWith("set "), `${label} ${announce} ${index}`).toBe(true);
        }
        // Not announced with the value sent: the first read after the first head's send follows its bound's end.
        if (announce !== "sent") {
          const firstHead = unit.events.indexOf("bound starts");
          const firstRead = unit.events.findIndex((event, index) => event.startsWith("get ") && index > firstHead);
          expect(unit.events.slice(firstHead, firstRead), `${label} ${announce}`).toContain("bound ends");
        }
      }
    }
    // The subscription takes the heads' addresses beside the rate.
    const importSubscription = (unit: FakeTransport) => unit.subscriptions.find((s) => s.addresses.some((a) => a.paramId === 766))?.addresses.map((a) => a.paramId);
    const subscribed = new Unit("sent");
    await run(subscribed, stereo);
    expect(importSubscription(subscribed)).toContain(497);
    // No delay on the transport: no wait, and the subscription is the rate's alone.
    class Plain extends FakeTransport {
      override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
        this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
        const value = ({ 895: "0", 766: "48000", 497: "2" } as Record<number, string>)[address.paramId] ?? "0";
        return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
      }
      override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
        this.calls.push({ method: "setNumeric", address: address as never, value: value as never, ticket: request.requestTicket });
        return Promise.resolve({ kind: "success", value: null, evidence: { state: "accepted" } });
      }
    }
    const plain = new Plain();
    expect((await run(plain, stereo)).error).toBeNull();
    expect(importSubscription(plain)).toEqual([766]);
  });

  it("write the source pair a file's two halves form as one step of both halves, and omit two that form none as outside the write range (K36-5)", async () => {
    for (const model of models) {
      const recorder = model !== "URX22";
      // MAIN at MIX 1's two lanes, USB SUB at STEREO's left and MIX 1's right; track pair 2 at CH1 then CH2, pair 3 at CH2 then CH1.
      const overrides: Record<string, number> = { "730:0": 288, "730:1": 289, "735:0": 256, "735:1": 289, ...(recorder ? { "736:2": 0, "736:3": 1, "736:4": 1, "736:5": 0 } : {}) };
      const plan = planCurrent(synthesize(model, overrides), model);
      const stepsAt = (setting: SettingId, target: object) => plan.steps.filter((s) => key(s.setting, s.target) === key(setting, target));
      expect(stepsAt("output.source-pair", { output: "main" }).map((s) => [s.phase, s.component, s.requested, s.planned]), model).toEqual([[2, null, "mix-1", "mix-1"]]);
      expect(stepsAt("output.source-pair", { output: "usb-sub" }), model).toEqual([]);
      expect(plan.omissions.filter((o) => o.setting === "output.source-pair"), model).toEqual([{ setting: "output.source-pair", target: { output: "usb-sub" }, component: null, reason: "outside_write_range" }]);
      if (recorder) {
        expect(stepsAt("recorder.source-pair", { pair: 2 }).map((s) => s.requested), model).toEqual(["channel-1-2"]);
        expect(plan.omissions.filter((o) => o.setting === "recorder.source-pair"), model).toEqual([{ setting: "recorder.source-pair", target: { pair: 3 }, component: null, reason: "outside_write_range" }]);
      }
      // No side is written alone: each is a not_writable omission at every target it has.
      for (const [setting, count] of [
        ["output.source", (model === "URX22" ? 5 : 6) * 2],
        ["bus.source", 6],
        ["recorder.source", recorder ? 16 : 0],
      ] as const) {
        expect(plan.steps.filter((s) => s.setting === setting), `${model} ${setting}`).toEqual([]);
        expect(plan.omissions.filter((o) => o.setting === setting).map((o) => o.reason), `${model} ${setting}`).toEqual(Array(count).fill("not_writable"));
      }
      // Phase 2: the channel sources, then the outputs' pairs, STREAMING's and the MONITORs', then the track pairs.
      const phase2 = plan.steps.filter((s) => s.phase === 2 && s.setting !== "channel.source").map((s) => JSON.stringify(s.target));
      expect(phase2, model).toEqual([
        ...["main", ...(model === "URX22" ? [] : ["line"]), "usb-main-a", "usb-main-b", "usb-main-c"].map((output) => JSON.stringify({ output })),
        ...["stream", "monitor-1", "monitor-2"].map((bus) => JSON.stringify({ bus })),
        ...(recorder ? [1, 2, 4, 5, 6, 7, 8].map((pair) => JSON.stringify({ pair })) : []),
      ]);
      // A split file value refuses nothing else: the pair the file names at MAIN is sent, both halves in order, the left
      // kept when the right is rejected, each half's outcome on the step.
      const main = { ...plan, steps: stepsAt("output.source-pair", { output: "main" }), omissions: [] };
      class Unit extends FakeTransport {
        refuse = false;
        override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
          const value = ({ 895: "0", 766: "48000" } as Record<number, string>)[address.paramId] ?? "0";
          this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
        }
        override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
          this.calls.push({ method: "setNumeric", address: address as never, value: value as never, ticket: request.requestTicket });
          return Promise.resolve(
            this.refuse && address.y === "1"
              ? { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } }
              : { kind: "success", value: null, evidence: { state: "accepted" } },
          );
        }
      }
      const writes = (unit: Unit) => unit.calls.filter((c) => c.method.startsWith("set")).map((c) => `${c.address.paramId}:${c.address.y} ${c.value}`);
      for (const [dryRun, refuse] of [
        [false, false],
        [false, true],
        [true, false],
      ] as const) {
        const label = `${model} dry ${dryRun} refuse ${refuse}`;
        const unit = new Unit();
        unit.refuse = refuse;
        const context = new OperationContext(unit, model);
        const guard = await ConsoleLockGuard.open(context);
        const result = await applyCurrent(context, main, { guard, dryRun });
        await guard.release();
        const [step] = result.steps;
        const halves = (outcomes: [string, string], responseCode?: string) => [
          { component: "left", requested: "mix-1-left", planned: "mix-1-left", outcome: outcomes[0] },
          { component: "right", requested: "mix-1-right", planned: "mix-1-right", outcome: outcomes[1], ...(responseCode === undefined ? {} : { responseCode }) },
        ];
        if (dryRun) {
          expect(writes(unit), label).toEqual([]);
          expect(step, label).toEqual({ ...main.steps[0], outcome: "not_sent", error: null, unverified: [], steps: halves(["not_sent", "not_sent"]) });
        } else if (refuse) {
          expect([result.error, result.reached], label).toEqual(["device_rejected", 1]);
          expect(writes(unit), label).toEqual(["730:0 288", "730:1 289"]);
          expect(step, label).toEqual({ ...main.steps[0], outcome: "rejected", error: "device_rejected", unverified: [], steps: halves(["accepted", "rejected"], "9") });
        } else {
          expect(result.error, label).toBeNull();
          expect(writes(unit), label).toEqual(["730:0 288", "730:1 289"]);
          expect(step, label).toEqual({ ...main.steps[0], outcome: "accepted", error: null, unverified: [], steps: halves(["accepted", "accepted"]) });
        }
      }
    }
  });

  it("write a MIX name or color as its two instance steps, each alone, keeping the first when the second fails (O11)", async () => {
    for (const model of models) {
      const plan = planCurrent(synthesize(model), model);
      const mix1 = { ...plan, steps: plan.steps.filter((s) => (s.setting === "bus.name" || s.setting === "bus.color") && (s.target as { bus: string }).bus === "mix-1"), omissions: [] };
      expect(mix1.steps.map((s) => [s.setting, s.component]), model).toEqual([
        ["bus.name", "instance-1"],
        ["bus.name", "instance-2"],
        ["bus.color", "instance-1"],
        ["bus.color", "instance-2"],
      ]);
      // The partner's name write is rejected when `refuse` is set: the import stops there.
      class Unit extends FakeTransport {
        refuse = false;
        override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
          const value = ({ 895: "0", 766: "48000" } as Record<number, string>)[address.paramId] ?? "0";
          this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
        }
        override setNumeric(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setNumeric"]>[2]): Promise<unknown> {
          this.calls.push({ method: "setNumeric", address: address as never, value: value as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value: null, evidence: { state: "accepted" } });
        }
        override setText(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setText"]>[2]): Promise<unknown> {
          this.calls.push({ method: "setText", address: address as never, value, ticket: request.requestTicket });
          return Promise.resolve(
            this.refuse && address.y === "1"
              ? { kind: "failure", failure: { kind: "cause", code: "device_rejected", phase: "response" }, evidence: { state: "rejected", responseCode: "9" } }
              : { kind: "success", value: null, evidence: { state: "accepted" } },
          );
        }
      }
      const writes = (unit: Unit) => unit.calls.filter((c) => c.method.startsWith("set")).map((c) => `${c.address.paramId}:${c.address.y}`);
      const outcomes = (result: { steps: readonly { component: string | null; outcome: string }[] }) => result.steps.map((s) => `${s.component} ${s.outcome}`);
      for (const [dryRun, refuse] of [
        [false, false],
        [false, true],
        [true, false],
      ] as const) {
        const label = `${model} dry ${dryRun} refuse ${refuse}`;
        const unit = new Unit();
        unit.refuse = refuse;
        const context = new OperationContext(unit, model);
        const guard = await ConsoleLockGuard.open(context);
        const result = await applyCurrent(context, mix1, { guard, dryRun });
        await guard.release();
        if (dryRun) {
          expect(writes(unit), label).toEqual([]);
          expect(outcomes(result), label).toEqual(["instance-1 not_sent", "instance-2 not_sent", "instance-1 not_sent", "instance-2 not_sent"]);
        } else if (refuse) {
          expect(result.error, label).toBe("device_rejected");
          expect(writes(unit), label).toEqual(["584:0", "584:1"]);
          expect(outcomes(result), label).toEqual(["instance-1 accepted", "instance-2 rejected", "instance-1 not_sent", "instance-2 not_sent"]);
        } else {
          expect(result.error, label).toBeNull();
          expect(writes(unit), label).toEqual(["584:0", "584:1", "586:0", "586:1"]);
          expect(outcomes(result), label).toEqual(["instance-1 accepted", "instance-2 accepted", "instance-1 accepted", "instance-2 accepted"]);
        }
      }
    }
  });

  it("hold a MIX name's turn across its two instance steps, so a write or read on the same connection, the same context included, waits for both (O11)", async () => {
    for (const [model, shared] of models.flatMap((each) => [[each, false], [each, true]] as const)) {
      const plan = planCurrent(synthesize(model), model);
      const mix1 = { ...plan, steps: plan.steps.filter((s) => s.setting === "bus.name" && (s.target as { bus: string }).bus === "mix-1"), omissions: [] };
      // The first instance write starts another write of the same name on the same connection.
      class Unit extends FakeTransport {
        onFirst: (() => void) | undefined;
        override getNumeric(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getNumeric"]>[1]): Promise<unknown> {
          const value = ({ 895: "0", 766: "48000" } as Record<number, string>)[address.paramId] ?? "0";
          this.calls.push({ method: "getNumeric", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value, evidence: { state: "read" } });
        }
        override getName(address: { paramId: number; x: string; y: string }, request: Parameters<FakeTransport["getName"]>[1]): Promise<unknown> {
          this.calls.push({ method: "getName", address: address as never, ticket: request.requestTicket });
          return Promise.resolve({ kind: "success", value: { kind: "text", value: "ZZ" }, evidence: { state: "read" } });
        }
        override setText(address: { paramId: number; x: string; y: string }, value: string, request: Parameters<FakeTransport["setText"]>[2]): Promise<unknown> {
          this.calls.push({ method: "setText", address: address as never, value, ticket: request.requestTicket });
          const start = this.onFirst;
          this.onFirst = undefined;
          start?.();
          return Promise.resolve({ kind: "success", value: null, evidence: { state: "accepted" } });
        }
      }
      const unit = new Unit();
      const context = new OperationContext(unit, model);
      const otherContext = shared ? context : new OperationContext(unit, model);
      let other: Promise<unknown> | undefined;
      unit.onFirst = () => {
        other = Promise.all([
          writeSetting(otherContext, ...(["bus.name", { bus: "mix-1" }, "ZZ"] as unknown as WriteArgs)),
          readSetting(otherContext, ...(["bus.name", { bus: "mix-1" }] as unknown as ReadArgs)),
        ]);
      };
      const guard = await ConsoleLockGuard.open(context);
      const result = await applyCurrent(context, mix1, { guard });
      await guard.release();
      await other;
      const label = `${model} shared ${shared}`;
      expect(result.error, label).toBeNull();
      const own = String(mix1.steps[0]?.requested);
      expect(
        unit.calls.filter((c) => c.method === "setText" || c.method === "getName").map((c) => `${c.method} ${c.address.y} ${c.method === "setText" ? String(c.value) : ""}`.trim()),
        label,
      ).toEqual([`setText 0 ${own}`, `setText 1 ${own}`, "setText 0 ZZ", "setText 1 ZZ", "getName 0"]);
    }
  });

  it("refuse a file whose selected layouts conflict on one engine, or whose selected layout has a missing or invalid value", () => {
    const refusal = (model: Model, overrides: Record<string, number | string>) => {
      try {
        planCurrent(synthesize(model, overrides), model);
        return "planned";
      } catch (error) {
        return operationFailureOf(error)?.code;
      }
    };
    const refusedAt = (model: Model, overrides: Record<string, number | string>) => {
      try {
        planCurrent(synthesize(model, overrides), model);
        return "planned";
      } catch (error) {
        const failure = operationFailureOf(error);
        return { code: failure?.code, progress: failure?.progress };
      }
    };
    // A conflict is an invalid file, refused at the later holder, whose selector made it (K36-8).
    const conflict = (setting: string, target: object) => ({ code: "invalid_input", progress: { setting, target } });
    expect(refusedAt("URX22", { "135:0": 256, "135:1": 257 })).toEqual(conflict("channel.insert-fx.type", { channel: 2 }));
    expect(refusedAt("URX44", { "135:0": 256, "135:3": 259 })).toEqual(conflict("channel.insert-fx.type", { channel: 4 }));
    expect(refusedAt("URX22", { "578:0": 1793, "671:0": 1792 })).toEqual(conflict("bus.insert-fx.type", { bus: "mix-1" }));
    expect(refusedAt("URX22", { "578:0": NONE, "671:0": 1792, "671:2": 1794 })).toEqual(conflict("bus.insert-fx.type", { bus: "mix-2" }));
    // Compatible: the same Guitar variant, Pitch Fix and a Compander beside it; H and S on the outputs.
    expect(refusal("URX44V", { "135:0": 256, "135:1": 256, "135:2": 512, "135:3": 1793 })).toBe("planned");
    expect(refusal("URX22", { "578:0": 1793, "671:0": 1794, "671:2": NONE, "693:7": 100, "693:11": 100 })).toBe("planned");
    // A selected layout's value, omitted from sending or not, is required and checked.
    expect(refusal("URX22", { "697:7": 101 })).toBe("invalid_input");
    expect(refusal("URX22", { "697:7": undefined as never })).toBe("invalid_input");
    expect(refusal("URX22", { "693:6": 1, "693:26": 999 })).toBe("invalid_input");
    expect(refusal("URX22", { "135:0": 512, "135:1": NONE, "701:34": 1, "701:22": 2 })).toBe("invalid_input");
  });

  it("follow the Multi-band compressor's 1-knob and Pitch Fix's MIDI Control and Scale for what is sent (F18-N-A)", () => {
    // 1-knob On: On, then Level; the 19 manual parameters are omitted as device-controlled.
    const knob = planCurrent(synthesize("URX44", { "693:6": 1 }), "URX44");
    expect(params(knob, "bus.insert-fx.parameter")).toEqual(["stereo multi-band-comp one-knob-on", "stereo multi-band-comp one-knob-level"]);
    expect(omitted(knob, "bus.insert-fx.parameter")).toEqual(MBC_MANUAL.map((name) => `${name.split(" ")[0]} device_controlled`));
    // Pitch Fix on CH 1: MIDI Enable, Realtime, Key, Scale, then the notes only with Enable Off and Scale Custom.
    const pitch = (overrides: Record<string, number>) => planCurrent(synthesize("URX22", { "135:0": 512, "135:1": NONE, ...overrides }), "URX22");
    const head = ["midi-enable", "midi-realtime", "key", "scale"];
    const notes = ["c", "c-sharp", "d", "d-sharp", "e", "f", "f-sharp", "g", "g-sharp", "a", "a-sharp", "b"].map((pitchClass) => `note-${pitchClass}`);
    const rest = ["coarse", "fine", "formant", "correction", "mix", "speed", "tolerance", "limit-low", "limit-high"];
    const sent = (plan: ReturnType<typeof planCurrent>) => params(plan).map((row) => row.split(" ")[2]);
    expect(sent(pitch({ "701:34": 0, "701:16": 0 }))).toEqual([...head, ...notes, ...rest]);
    for (const overrides of [{ "701:34": 1, "701:16": 0 }, { "701:34": 0, "701:16": 2 }, { "701:34": 1, "701:35": 1, "701:16": 7 }] as Record<string, number>[]) {
      const plan = pitch(overrides);
      expect(sent(plan), JSON.stringify(overrides)).toEqual([...head, ...rest]);
      expect(omitted(plan, "channel.insert-fx.parameter"), JSON.stringify(overrides)).toEqual(notes.map((note) => `${note} device_controlled`));
    }
    // Enable Off with Realtime On is sent as stored, not normalized.
    const stored = pitch({ "701:34": 0, "701:35": 1, "701:16": 0 }).steps.filter((s) => s.setting === "channel.insert-fx.parameter").slice(0, 2);
    expect(stored.map((s) => s.requested)).toEqual([false, true]);
  });
});
