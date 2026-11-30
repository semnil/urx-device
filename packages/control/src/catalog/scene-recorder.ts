// Scene references (F14-R) and recorder reads and sources (F16-R): one
// addressed read or write each. No recall, store, transport, song, card or
// track-count write.

import { frozen } from "./frozen.js";
import { sourceLaneRule } from "./output-routing.js";
import type { DeviceSettingRule, SelectorRule, TrackSettingRule } from "./rules.js";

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
  "recorder.source": {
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
  },
} as const satisfies Record<string, DeviceSettingRule | TrackSettingRule>);
