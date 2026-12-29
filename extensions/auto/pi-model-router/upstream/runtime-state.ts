import { logError } from "./logging.ts";
import { identifier, type Evidence } from "./modules/diagnostics/report.ts";
import type { ModelSelectSource } from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync } from "node:fs";
import { resolveStoragePath, readJsonFile, writeJsonFile } from "./storage.ts";

/**
 * Global Bifrost mode survives reload and restart. Classifier enablement now
 * comes from config or an explicit session override; classifierEnabled in old
 * runtime files is read only to detect and explain a privacy-sensitive conflict.
 */
export type ClassifierEnablementSource = "configuration" | "session" | "legacy-conflict" | "runtime-state-invalid";
export type RuntimeStateIssue = "unreadable" | "invalid-json" | "invalid-shape";

export interface ClassifierEnablement {
  readonly enabled: boolean;
  readonly source: ClassifierEnablementSource;
  readonly legacyConflict?: { readonly saved: boolean; readonly configured: boolean };
  readonly runtimeStateIssue?: RuntimeStateIssue;
}

/**
 * Whether classification can run right now, and if not, why: shared by every
 * surface that reports classifier state (`/model-router inspect`, `classifier status`).
 */
export type ClassifierReadiness = "inactive" | "ready" | "blocked";

/**
 * The one readiness rule. A runtime-state issue always resolves enablement to
 * `enabled: false`, so it is checked first to keep the reason specific.
 */
export function classifierReadiness(
  enablement: Pick<ClassifierEnablement, "enabled" | "runtimeStateIssue">,
  errors: readonly string[],
): ClassifierReadiness {
  if (enablement.runtimeStateIssue) return "blocked";
  if (!enablement.enabled) return "inactive";
  return errors.length > 0 ? "blocked" : "ready";
}

export interface RuntimeModeState {
  enabled: boolean;
  pinned: boolean;
  classifierEnabled: boolean;
  classifierSource: ClassifierEnablementSource;
  legacyClassifierEnabled?: boolean;
  classifierConflict?: { readonly saved: boolean; readonly configured: boolean };
  runtimeStateIssue?: RuntimeStateIssue;
}

/** Only Bifrost's global on/off mode remains durable. */
export interface PersistedModeState {
  /** Omit to remove the runtime override and return to the config default. */
  enabled?: boolean;
}

export const DEFAULT_RUNTIME_STATE: RuntimeModeState = {
  enabled: true,
  pinned: false,
  classifierEnabled: true,
  classifierSource: "configuration",
};

/** Explicit session choice wins; an ambiguous legacy conflict pauses classification. */
export function resolveClassifierEnablement(
  configured: boolean,
  legacySaved?: boolean,
  sessionOverride?: boolean,
  runtimeStateIssue?: RuntimeStateIssue,
): ClassifierEnablement {
  const legacyConflict = legacySaved !== undefined && legacySaved !== configured
    ? { saved: legacySaved, configured }
    : undefined;
  if (runtimeStateIssue) return { enabled: false, source: "runtime-state-invalid", runtimeStateIssue };
  if (sessionOverride !== undefined) {
    return { enabled: sessionOverride, source: "session", ...(legacyConflict ? { legacyConflict } : {}) };
  }
  if (legacyConflict) return { enabled: false, source: "legacy-conflict", legacyConflict };
  return { enabled: configured, source: "configuration" };
}

/** Session restore replays a recorded selection — it is not a user action. */
export function isPassiveModelSelection(source: ModelSelectSource): boolean {
  return source === "restore";
}

/**
 * Programmatic activation keys ("we set this model ourselves"), scoped per
 * session. A global slot let concurrent sessions swallow each other's
 * model_select events, which spuriously pinned the loser (issue #17 P1).
 */
export function createSelfSelectTracker() {
  const keys = new WeakMap<object, string>();
  return {
    claim(session: object, modelKey: string): void {
      keys.set(session, modelKey);
    },
    /** True when the event is this session's own programmatic activation. */
    consume(session: object, source: ModelSelectSource, modelKey: string): boolean {
      const key = keys.get(session);
      if (key && source === "set" && modelKey === key) {
        keys.delete(session);
        return true;
      }
      return false;
    },
    release(session: object): void {
      keys.delete(session);
    },
  };
}

export function runtimeStatePath(cwd: string): string {
  return resolveStoragePath(cwd, undefined, ".pi/bifrost-state.json");
}

function validRuntimeState(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (!Object.hasOwn(record, "enabled") || typeof record.enabled === "boolean")
    && (!Object.hasOwn(record, "classifierEnabled") || typeof record.classifierEnabled === "boolean");
}

export function loadRuntimeState(path: string, fallback: RuntimeModeState = DEFAULT_RUNTIME_STATE): RuntimeModeState {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...fallback };
    return invalidRuntimeState(fallback, "unreadable");
  }
  if (!stat.isFile()) return invalidRuntimeState(fallback, "invalid-shape");

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    return invalidRuntimeState(fallback, error instanceof SyntaxError ? "invalid-json" : "unreadable");
  }
  if (!validRuntimeState(parsed)) return invalidRuntimeState(fallback, "invalid-shape");
  const record = parsed;
  const legacyClassifierEnabled = record.classifierEnabled as boolean | undefined;
  const classifier = resolveClassifierEnablement(fallback.classifierEnabled, legacyClassifierEnabled);
  return {
    enabled: record.enabled as boolean | undefined ?? fallback.enabled,
    pinned: false, // pinned is ephemeral — session-local, never inherit from file
    classifierEnabled: classifier.enabled,
    classifierSource: classifier.source,
    ...(legacyClassifierEnabled !== undefined ? { legacyClassifierEnabled } : {}),
    ...(classifier.legacyConflict ? { classifierConflict: classifier.legacyConflict } : {}),
  };
}

function invalidRuntimeState(fallback: RuntimeModeState, issue: RuntimeStateIssue): RuntimeModeState {
  logError(`[bifrost] runtime state is invalid (${issue}); classifier is paused until the file is repaired`);
  return {
    enabled: fallback.enabled,
    pinned: false,
    classifierEnabled: false,
    classifierSource: "runtime-state-invalid",
    runtimeStateIssue: issue,
  };
}

/** [pi-model-router patch-36] 清理旧 classifierEnabled 字段并保留其它未知字段（ADR-0168 D9）。 */
export function clearLegacyClassifierEnabled(path: string): boolean {
  try {
    const current = readJsonFile<unknown>(path);
    if (current === undefined) return true;
    if (!validRuntimeState(current)) return false;
    const record = current as Record<string, unknown>;
    if (!Object.hasOwn(record, "classifierEnabled")) return true;
    const next = { ...record };
    delete next.classifierEnabled;
    writeJsonFile(path, next);
    return true;
  } catch {
    return false;
  }
}

export function saveRuntimeState(path: string, state: PersistedModeState): boolean {
  try {
    const current = readJsonFile<unknown>(path);
    if (current !== undefined && !validRuntimeState(current)) {
      throw new Error("runtime state has invalid shape");
    }
    const existing = current;
    const next = state.enabled === undefined
      ? Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => key !== "enabled"))
      : { ...existing, enabled: state.enabled };
    if (current === undefined && Object.keys(next).length === 0) return true;
    // Preserve legacy classifier state and unknown fields. Atomic replacement is not cross-process CAS.
    writeJsonFile(path, next);
    return true;
  } catch (err) {
    logError(`[bifrost] failed to save runtime state: ${err}`);
    return false;
  }
}

function diagnosticAuthorityMode(enabled: boolean, pinned: boolean, auto: boolean, hasModel: boolean): string {
  if (!enabled) return "off";
  if (pinned) return "pinned";
  if (auto) return "auto";
  return hasModel ? "physical" : "unknown";
}

export function authorityEvidence(enabled: boolean, pinned: boolean, auto: boolean, model?: { provider: string; id: string }): Evidence {
  const key = model && model.provider + "/" + model.id;
  const mode = diagnosticAuthorityMode(enabled, pinned, auto, model !== undefined);
  const known = identifier(key);
  return { source: "runtime", status: known ? "available" : "partial",
    ...(!known ? { reason: "model_identity_unavailable" } : {}),
    facts: { enabled, pinned, mode, ...(known ? { model: key } : {}) } };
}

export function classifierEvidence(configured: boolean, effective?: ClassifierEnablement, observedBackend?: string): Evidence {
  if (!effective) return { source: "classifier", status: "unknown", reason: "session_not_observed", facts: { configured } };
  const backend = identifier(observedBackend) ? observedBackend : undefined;
  return { source: "classifier", status: backend ? "available" : "partial",
    ...(!backend ? { reason: "backend_not_observed" } : {}),
    facts: { configured, enabled: effective.enabled, enablementSource: effective.source, ...(backend ? { backend } : {}) } };
}
