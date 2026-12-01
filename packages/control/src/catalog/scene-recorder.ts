// Scene references (F14-R) and recorder reads and sources (F16-R): one
// addressed read each, and a track pair's two sources written in order. No
// recall, store, transport, song, card, track-count or single-track source
// write.

import { frozen } from "./frozen.js";
import { SOURCE_PAIRS, sourceLaneRule } from "./output-routing.js";
import type { DeviceSettingRule, SelectorRule, TrackPairSettingRule, TrackSettingRule } from "./rules.js";

/** User scenes 0…62, Initial Data 32768, presets 32769…32775: the 71 references. Presets 4…7 are the ones System
 *  1.5.0.1 reports (URX22 and URX44V). */
const PRESETS = [1, 2, 3, 4, 5, 6, 7] as const;
const SCENE_TOKENS = ["initial", ...Array.from({ length: 63 }, (_, index) => `user-${index + 1}`), ...PRESETS.map((n) => `preset-${n}`)];

const SCENE: SelectorRule = {
  kind: "selector",
  known: SCENE_TOKENS,
  choices: [
    { token: "initial", raw: "32768" },
    ...Array.from({ length: 63 }, (_, index) => ({ token: `user-${index + 1}`, raw: `${index}` })),
    ...PRESETS.map((n) => ({ token: `preset-${n}`, raw: `${32768 + n}` })),
  ],
};

const RECORDER = ["URX44", "URX44V"] as const;

const read = (paramId: number, value: DeviceSettingRule["value"], models?: readonly string[]): DeviceSettingRule => ({
  target: "device",
  address: { paramId, y: 0 },
  value,
  ...(models === undefined ? {} : { models }),
});

const channelLanes = ["channel-1", "channel-2", "channel-3", "channel-4", ...[5, 7, 9, 11].flatMap((n) => [`channel-${n}-left`, `channel-${n}-right`])];

/** Each recorder track's source lane: read alone, written only as one of a track pair. */
const TRACK_SOURCES = {
  target: "track",
  tracks: 16,
  paramId: 736,
  models: RECORDER,
  // STREAM and MONITOR lanes as well: the unit takes and holds one at every track over the link (URX44V).
  value: sourceLaneRule([
    "none",
    ...channelLanes,
    ...["stereo", "mix-1", "mix-2", "stream", "monitor-1", "monitor-2"].flatMap((bus) => [`${bus}-left`, `${bus}-right`]),
  ]),
} as const satisfies TrackSettingRule;

export const SCENE_RECORDER_RULES = frozen({
  "scene.current": read(781, SCENE),
  "scene.cursor": read(863, SCENE),
  "recorder.state": read(
    836,
    { kind: "choice", choices: ["stopped", "playing", "playback-paused", "recording", "record-standby", "recording-paused"] },
    RECORDER,
  ),
  "recorder.card-present": read(837, { kind: "switch" }, RECORDER),
  // Raw 1…8 is 2, 4, … 16 tracks.
  "recorder.track-count": read(839, { kind: "grid", unit: "tracks", min: 2, max: 16, scale: 0.5, step: 2 }, RECORDER),
  "recorder.source": TRACK_SOURCES,
  "recorder.source-pair": { target: "track-pair", tracks: TRACK_SOURCES, value: SOURCE_PAIRS },
} as const satisfies Record<string, DeviceSettingRule | TrackSettingRule | TrackPairSettingRule>);

/** The tracks of each pair of `rule`, in pair order: pair p is tracks 2p − 1 and 2p. */
export function trackPairs(rule: TrackPairSettingRule): readonly (readonly [number, number])[] {
  return Array.from({ length: Math.floor(rule.tracks.tracks / 2) }, (_, index) => [2 * index + 1, 2 * index + 2] as const);
}
