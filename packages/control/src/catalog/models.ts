// The target models (Confirmed requirements: URX22, URX44, URX44V). A model
// outside this list may still be listed by discovery (D14) but has no
// supported operations.

import { frozen } from "./frozen.js";

export const MODELS = frozen(["URX22", "URX44", "URX44V"] as const);

export type Model = (typeof MODELS)[number];

/**
 * The models on which a write of the representative instance moves its
 * partner instance natively, so that one write is the whole write sequence
 * (F03-G), for the settings that cite this list: measured on URX22 and
 * URX44V at System firmware 1.5.0.1. URX44 is taken to behave as URX44V,
 * unconfirmed there.
 */
export const PARTNER_FOLLOWS: readonly Model[] = frozen(["URX22", "URX44", "URX44V"]);

/** Whether `model` is one of the target models, compared exactly. */
export function isModel(model: string): model is Model {
  return (MODELS as readonly string[]).includes(model);
}
