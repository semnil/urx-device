// Operations entry point: semantic operations over a caller-supplied
// transport. It may import the catalog; the catalog never imports it (K1).
export { CONSOLE_LOCK_ADDRESS, ConsoleLockGuard } from "./console-lock.js";
export { OperationContext } from "./context.js";
export type { ContextStop, WriteGuard } from "./context.js";
export { marksOf, OperationFailureError, operationFailureOf } from "./failure.js";
export type { LaterCause, OperationCause, OperationFailure, OperationPhase } from "./failure.js";
export { validateNameRead, validateNumericRead, validatePost, validateTextRead } from "./native.js";
export type * from "./native.js";
export { decodeFileSetting, dryRunSetting, dryRunSettingAfter, previewSetting, readSetting, readStoredValues, settingHandlers, storedValueDecoder, validateSetting, writeAddressesOf, writeComponentsOf, writeSetting, writeStoredValues } from "./registry.js";
export type { HeldValue, StoredAddress, StoredKind, StoredValue } from "./rules.js";
export type { DecimalWriteArgs, ReadHandler, SettingHandlers, WriteHandler } from "./registry.js";
export type * from "./results.js";
export type * from "./transport.js";
export { cleanupFailureOf, validateDeviceList, validateDiscovery, validateLifecycle } from "./lifecycle.js";
export type * from "./lifecycle.js";
export { PLAN_ITEM_LIMIT, planCurrent } from "../composition/plan.js";
export type { CurrentPlan, FileRefusal, Omission, PlannedStep } from "../composition/plan.js";
export { applyCurrent } from "../composition/apply.js";
export { PendingEffects } from "../composition/effects.js";
export type { PlannedWrite } from "../composition/effects.js";
export type { ApplyResult, StepResult } from "../composition/apply.js";
export { EXCLUDED, PHASES, SCENE_EXTERNAL } from "../composition/coverage.js";
export type { CurrentScope } from "../composition/coverage.js";
export { targetsOf } from "../composition/targets.js";
export { deviceDriven, fxParameterOrder, insertParameterOrder, k36Order } from "../composition/order.js";
export type { InsertField } from "../composition/order.js";
export type { OmissionReason } from "../composition/coverage.js";
