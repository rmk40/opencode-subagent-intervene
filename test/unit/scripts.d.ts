// Types for the exports of the CI check scripts in scripts/ that the unit
// tests import. The scripts are plain .mjs files that tsc does not read, so
// these pattern declarations give the tests' relative imports a checked shape.

declare module "*/scripts/check-audit.mjs" {
  export type Severity = "info" | "low" | "moderate" | "high" | "critical";

  export interface ExceptionEntry {
    id: string;
    line: number;
    expires: string;
    reason: string;
  }

  export interface LineProblem {
    line: number;
    message: string;
  }

  export interface ConfigProblem {
    line?: number;
    message: string;
  }

  export interface Advisory {
    id: string;
    numeric: string | undefined;
    severity: Severity;
    title: string;
    url: string;
    packages: Set<string>;
  }

  /** The parts of a spawnSync result that parseAuditReport reads. */
  export interface AuditRun {
    status: number | null;
    signal?: string | null;
    stdout?: string;
    stderr?: string;
    error?: Error;
  }

  export const EXIT_CLEAN: 0;
  export const EXIT_FINDINGS: 1;
  export const EXIT_TOOL_ERROR: 2;
  export const AUDIT_TIMEOUT_MS: number;
  export const MAX_EXCEPTION_DAYS: number;

  export function utcToday(): string;
  export function flatten(text: string): string;

  export class AuditToolError extends Error {}

  export function command(
    level: "error" | "warning" | "notice",
    title: string,
    message: string,
  ): string;

  export function parseExceptions(
    text: string,
    today?: string,
  ): {
    entries: Map<string, ExceptionEntry>;
    named: Map<string, number>;
    problems: LineProblem[];
  };

  export function parseAllowGhsas(text: string): {
    ids: string[];
    problems: ConfigProblem[];
  };

  export function compareAllowGhsas(
    named: ReadonlyMap<string, unknown>,
    allowed: readonly string[],
  ): { missingFromConfig: string[]; missingFromExceptions: string[] };

  export function parseAuditReport(result: AuditRun): Map<string, Advisory>;

  export function evaluate(
    advisories: ReadonlyMap<string, Advisory>,
    entries: ReadonlyMap<string, ExceptionEntry>,
  ): {
    findings: Advisory[];
    excepted: { advisory: Advisory; entry: ExceptionEntry }[];
    stale: ExceptionEntry[];
    misnamed: { entry: ExceptionEntry; advisory: Advisory }[];
  };

  export function checkAudit(options?: {
    root?: string;
    runAudit?: (cwd: string, auditTimeoutMs: number) => AuditRun;
    auditTimeoutMs?: number;
    syncOnly?: boolean;
    today?: string;
  }): { exitCode: 0 | 1 | 2; lines: string[]; summary: string };
}

declare module "*/scripts/check-provenance.mjs" {
  export interface Packument {
    versions?: Record<
      string,
      { dist?: { readonly [key: string]: unknown } } | null
    >;
  }

  export function parseBaseline(text: string): {
    baseline: Map<string, string>;
    lines: Map<string, number>;
    errors: string[];
  };

  export function hasProvenance(manifest: unknown): boolean;

  export function findMissingProvenance(
    packument: Packument,
    baseline: ReadonlyMap<string, string>,
  ): string[];

  export function findUnpublishedBaseline(
    packument: Packument,
    baseline: ReadonlyMap<string, string>,
  ): string[];
}
