export {
  ADVERSARIAL_BIGINTS,
  ADVERSARIAL_KEYS,
  ADVERSARIAL_NUMBERS,
  ADVERSARIAL_STRINGS,
  assertNoSecretLeak,
  assertPrototypeKeySafe,
  assertPrototypeKeySafeEffect,
  nullPrototypeObject,
  throwingGetterObject,
  withNonEnumerableSecret,
} from "#adversarial";

export {
  ArchitectureViolation,
  assertAcyclicModules,
  assertBrandedBoundaries,
  assertClientSignatureIsolation,
  assertClosure,
  assertDeepReadonlyBoundaries,
  assertJsonCodecInventory,
  assertNoUnsafeIndexLookup,
  assertNoUnusedSliceReExports,
  assertSliceBoundaries,
  externalEntryFiles,
  loadModuleGraph,
  openArchitectureProject,
  TypeScriptApiError,
  withArchitectureProject,
} from "#architecture";

export type {
  ArchitectureProject,
  BrandCheck,
  BrandedBoundaryOptions,
  BrandOwner,
  ClientSignatureIsolationOptions,
  DeepReadonlyBoundaryOptions,
  Edge as ModuleEdge,
  JsonCodecInventoryOptions,
  ModuleGraph,
  ModuleGraphData,
  ModuleImport,
  ProjectOptions,
  ReadonlyBoundaryTarget,
  SliceOptions,
  UnsafeIndexLookupOptions,
  UnusedSliceReExportOptions,
} from "#architecture";

export { BunBinaryNotFound, resolveBun } from "#bun";

export { browserChildEnvironment } from "#child-environment";

export {
  isolatedTestEnv,
  makeTestDir,
  sanitizeAmbientCloudEnv,
  scopedTestDir,
} from "#env";

export { createLogCapture, scopedLogCapture } from "#logs";

export type { LogEntry } from "#logs";

export { memoryFileSystemLayer } from "#memory-fs";

export {
  checkPackedLinks,
  checkSourceMaps,
  installNpm,
  PackedCheckError,
} from "#packed";

export { checkCommands, checkProperty } from "#schema-coverage";

export type {
  CommandOptions,
  CommandScenario,
  PropertyOptions,
} from "#schema-coverage";

export { checkpoints, HarnessWatchdogError, sleepWitness } from "#sync";
