// STREAMING delay (F07-D), output source lanes and source pairs (F07-R):
// one addressed read or write each, a source pair's two halves in order. A
// side's source lane is read only: a write names a pair. Built from the
// catalog rules.

import { CUE_RULES, MONITOR_RULES, OUTPUT_SOURCE_RULES, STREAM_DELAY_RULES } from "../catalog/output-routing.js";
import type { CueMode } from "../catalog/settings.js";
import {
  busRuleSetting,
  busSideRuleSetting,
  deviceRuleSetting,
  outputRuleSetting,
  outputSideRuleSetting,
  readOnly,
  ruleSetting,
} from "./rules.js";
import { busPairSetting, outputPairSetting } from "./source-pairs.js";

export const busDelayOn = busRuleSetting<boolean>(STREAM_DELAY_RULES["bus.delay.on"]);
export const busDelayTime = busRuleSetting<number>(STREAM_DELAY_RULES["bus.delay.time"]);
export const busDelayFrameRate = busRuleSetting<string>(STREAM_DELAY_RULES["bus.delay.frame-rate"]);
export const outputSource = readOnly(outputSideRuleSetting<string>(OUTPUT_SOURCE_RULES["output.source"]));
export const busSource = readOnly(busSideRuleSetting<string>(OUTPUT_SOURCE_RULES["bus.source"]));
export const outputSourcePair = outputPairSetting(OUTPUT_SOURCE_RULES["output.source-pair"]);
export const busSourcePair = busPairSetting(OUTPUT_SOURCE_RULES["bus.source-pair"]);

// MONITOR / PHONES (F08-M) and CUE (F08-C).
export const busMono = busRuleSetting<boolean>(MONITOR_RULES["bus.mono"]);
export const busCueInterrupt = busRuleSetting<boolean>(MONITOR_RULES["bus.cue-interrupt"]);
export const outputLevel = outputRuleSetting<number>(MONITOR_RULES["output.level"]);
export const channelCue = ruleSetting<boolean>(CUE_RULES["channel.cue"]);
export const busCue = busRuleSetting<boolean>(CUE_RULES["bus.cue"]);
export const cueMode = deviceRuleSetting<CueMode>(CUE_RULES["cue.mode"]);
