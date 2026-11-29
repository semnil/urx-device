// Insert-FX selector and on (F06-I): one addressed read or write each. No
// rate, link, slot-occupancy or other-holder read; native defaults and
// auto-enabling on a type change are accepted. Effect parameters (F06-P-A):
// the domain's selectors are read, in order, before one engine request; no
// selector or On write, and no request per holder. Built from the catalog
// rules.

import { INSERT_FX_PARAMETER_RULES, INSERT_FX_RULES } from "../catalog/insert-fx.js";
import type { InsertFxParameterValue, InsertFxType } from "../catalog/settings.js";
import { busRuleSetting, insertParameterSetting, ruleSetting } from "./rules.js";

const rules = INSERT_FX_RULES;

export const channelInsertFxType = ruleSetting<InsertFxType>(rules["channel.insert-fx.type"]);
export const channelInsertFxOn = ruleSetting<boolean>(rules["channel.insert-fx.on"]);
export const busInsertFxType = busRuleSetting<InsertFxType>(rules["bus.insert-fx.type"]);
export const busInsertFxOn = busRuleSetting<boolean>(rules["bus.insert-fx.on"]);
export const channelInsertFxParameter = insertParameterSetting<InsertFxParameterValue>(INSERT_FX_PARAMETER_RULES["channel.insert-fx.parameter"]);
export const busInsertFxParameter = insertParameterSetting<InsertFxParameterValue>(INSERT_FX_PARAMETER_RULES["bus.insert-fx.parameter"]);
