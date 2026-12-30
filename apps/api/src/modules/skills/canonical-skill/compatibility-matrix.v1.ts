import type { Provider } from "@nestjs/common";
import {
  createCompatibilityMatrix,
  type CompatibilityMatrix,
  type RuntimeCompatibilityProfile,
} from "./compatibility-matrix.contract.js";

/** Recursively freezes the static contract snapshot before it is exported or injected. */
function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * The sole server-authoritative runtime compatibility profile set for contract
 * v1. It is a deep-frozen source snapshot so API, App, MCP, and Plugin
 * consumers can share it without mutable configuration or storage.
 */
const compatibilityMatrixV1Profiles = [
  {
    runtime: "claude",
    version: "1.0.0",
    capabilities: ["assets", "instructions", "references"],
    inputFormats: ["canonical-skill-package", "markdown"],
    outputFormats: ["structured-result", "workspace-files"],
    adapterStatus: "available",
    state: "compatible",
  },
  {
    runtime: "codex",
    version: "1.0.0",
    capabilities: ["instructions", "references", "scripts"],
    inputFormats: ["canonical-skill-package"],
    outputFormats: ["structured-result", "workspace-files"],
    adapterStatus: "experimental",
    state: "experimental",
  },
  {
    runtime: "opencode",
    version: "1.0.0",
    capabilities: ["instructions", "references"],
    inputFormats: ["canonical-skill-package", "markdown"],
    outputFormats: ["workspace-files"],
    adapterStatus: "available",
    state: "incompatible",
  },
  {
    runtime: "pi",
    version: "1.0.0",
    capabilities: ["instructions"],
    inputFormats: ["canonical-skill-package"],
    outputFormats: ["workspace-files"],
    adapterStatus: "unavailable",
    state: "unsupported",
  },
  // Profile 1.1.0 is appended; the frozen 1.0.0 entries above never change.
  // Each 1.1.0 profile keeps its runtime's 1.0.0 capabilities and formats.
  // OMP presents itself as runtime "pi"; there is no "omp" runtime.
  {
    runtime: "claude",
    version: "1.1.0",
    capabilities: ["assets", "instructions", "references"],
    inputFormats: ["canonical-skill-package", "markdown"],
    outputFormats: ["structured-result", "workspace-files"],
    adapterStatus: "available",
    state: "compatible",
  },
  {
    runtime: "codex",
    version: "1.1.0",
    capabilities: ["instructions", "references", "scripts"],
    inputFormats: ["canonical-skill-package"],
    outputFormats: ["structured-result", "workspace-files"],
    adapterStatus: "available",
    state: "experimental",
  },
  {
    runtime: "opencode",
    version: "1.1.0",
    capabilities: ["instructions", "references"],
    inputFormats: ["canonical-skill-package", "markdown"],
    outputFormats: ["workspace-files"],
    adapterStatus: "available",
    state: "experimental",
  },
  {
    runtime: "pi",
    version: "1.1.0",
    capabilities: ["instructions"],
    inputFormats: ["canonical-skill-package"],
    outputFormats: ["workspace-files"],
    adapterStatus: "available",
    state: "compatible",
  },
] as const satisfies readonly RuntimeCompatibilityProfile[];

export const COMPATIBILITY_MATRIX_V1_PROFILES = deepFreeze(compatibilityMatrixV1Profiles);

export const COMPATIBILITY_MATRIX_V1: CompatibilityMatrix = deepFreeze(createCompatibilityMatrix(
  COMPATIBILITY_MATRIX_V1_PROFILES,
));

/** Nest injection token for the single v1 source above. */
export const COMPATIBILITY_MATRIX_V1_TOKEN = Symbol("COMPATIBILITY_MATRIX_V1");

/** Reusable composition provider for API and isolated Nest test modules. */
export const COMPATIBILITY_MATRIX_V1_PROVIDER: Provider = {
  provide: COMPATIBILITY_MATRIX_V1_TOKEN,
  useValue: COMPATIBILITY_MATRIX_V1,
};
