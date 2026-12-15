import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  AUDIT_TIMEOUT_MS,
  checkAudit,
  command,
  EXIT_CLEAN,
  EXIT_FINDINGS,
  EXIT_TOOL_ERROR,
  flatten,
  parseAllowGhsas,
  parseExceptions,
  type AuditRun,
  type Severity,
} from "../../scripts/check-audit.mjs";

const SCRIPT = resolve(import.meta.dir, "../../scripts/check-audit.mjs");
// The real path, so it matches the directory the fake bun reports.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "check-audit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Stands in for bun when the script runs `bun audit`: appends its directory
// and arguments to FAKE_BUN_LOG, then either sleeps for FAKE_BUN_SLEEP
// seconds, as a bun audit that never answers, or prints the file in
// FAKE_BUN_STDOUT and FAKE_BUN_STDERR's text and exits with FAKE_BUN_STATUS.
// `exec` lets a timeout's signal stop the sleep itself.
const FAKE_BIN = join(scratch, "bin");
mkdirSync(FAKE_BIN, { recursive: true });
writeFileSync(
  join(FAKE_BIN, "bun"),
  [
    "#!/bin/sh",
    'printf \'%s %s\\n\' "$(pwd -P)" "$*" >>"$FAKE_BUN_LOG"',
    'if [ -n "$FAKE_BUN_SLEEP" ]; then exec sleep "$FAKE_BUN_SLEEP"; fi',
    'cat "$FAKE_BUN_STDOUT"',
    "printf '%s' \"$FAKE_BUN_STDERR\" >&2",
    'exit "$FAKE_BUN_STATUS"',
    "",
  ].join("\n"),
);
chmodSync(join(FAKE_BIN, "bun"), 0o755);

/** Runs `body` with `vars` set in process.env, then restores the old values. */
function withEnv<T>(vars: Readonly<Record<string, string>>, body: () => T): T {
  const saved = Object.keys(vars).map(
    (name) => [name, process.env[name]] as const,
  );
  Object.assign(process.env, vars);
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function readCalls(log: string): string[] {
  try {
    return readFileSync(log, "utf8").trimEnd().split("\n");
  } catch {
    // bun audit was not run.
    return [];
  }
}

const GLOB = "GHSA-3g3m-2fjr-6pw4";
const MINIMATCH = "GHSA-g3hv-75wg-m249";
const TAR = "GHSA-25mm-r35j-6hgm";

interface RegistryAdvisory {
  id: unknown;
  url: unknown;
  title: unknown;
  severity: unknown;
  vulnerable_versions: string;
}

let advisoryCount = 0;

/** One advisory as the npm bulk advisory endpoint returns it. */
function advisory(
  ghsa: string,
  severity: Severity,
  overrides: Partial<RegistryAdvisory> = {},
): RegistryAdvisory {
  advisoryCount += 1;
  return {
    id: 1_100_000 + advisoryCount,
    url: `https://github.com/advisories/${ghsa}`,
    title: `Problem tracked as ${ghsa}`,
    severity,
    vulnerable_versions: "<99.0.0",
    ...overrides,
  };
}

/**
 * A `bun audit --json` run that printed `report`, the registry's advisories
 * keyed by package name. bun exits 1 when the report lists any advisory.
 */
function audited(report: unknown, status?: number): AuditRun {
  const listed =
    report !== null &&
    typeof report === "object" &&
    Object.values(report).some(
      (list) => Array.isArray(list) && list.length > 0,
    );
  return {
    status: status ?? (listed ? 1 : 0),
    stdout: JSON.stringify(report),
    stderr: "",
  };
}

// The default project excepts glob's advisory, lists it in allow-ghsas, and
// bun audit reports it.
const GLOB_REASON = "glob pinned by a dev dependency, not shipped";
// An expiry 30 days out stays inside the 90-day cap whenever the tests run,
// including the CLI runs, which read the real clock.
const EXPIRES = new Date(Date.now() + 30 * 86_400_000)
  .toISOString()
  .slice(0, 10);
const EXCEPTIONS = `# Accepted advisories\n${GLOB} ${EXPIRES} ${GLOB_REASON}\n`;
const CONFIG = `allow-licenses:\n  - MIT\n\nallow-ghsas:\n  - ${GLOB}\n`;
const GLOB_ONLY = audited({ glob: [advisory(GLOB, "high")] });

interface ProjectFiles {
  /** The exception file's text, or null for no file. */
  exceptions?: string | null;
  /** The dependency review config's text, or null for no file. */
  config?: string | null;
}

let rootCount = 0;

function makeRoot({
  exceptions = EXCEPTIONS,
  config = CONFIG,
}: ProjectFiles = {}): string {
  rootCount += 1;
  const root = join(scratch, `root-${rootCount}`);
  mkdirSync(join(root, ".github"), { recursive: true });
  if (exceptions !== null)
    writeFileSync(join(root, ".github/audit-exceptions.txt"), exceptions);
  if (config !== null)
    writeFileSync(join(root, ".github/dependency-review-config.yml"), config);
  return root;
}

interface CheckOptions extends ProjectFiles {
  run?: AuditRun;
  syncOnly?: boolean;
  auditTimeoutMs?: number;
  today?: string;
  root?: string;
}

/** Runs checkAudit over a fresh project with a stand-in for bun audit. */
function check(options: CheckOptions = {}) {
  const root = options.root ?? makeRoot(options);
  const calls: [string, number][] = [];
  const result = checkAudit({
    root,
    syncOnly: options.syncOnly ?? false,
    auditTimeoutMs: options.auditTimeoutMs,
    today: options.today,
    runAudit: (cwd, timeoutMs) => {
      calls.push([cwd, timeoutMs]);
      return options.run ?? GLOB_ONLY;
    },
  });
  return { ...result, root, calls, output: result.lines.join("\n") };
}

function annotations(
  lines: readonly string[],
  level: "error" | "warning",
): string[] {
  return lines.filter((line) => line.startsWith(`::${level} `));
}

// Whether `text` holds a control character or a line or paragraph separator,
// any of which could start a new line in a log viewer.
function hasLineBreaking(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    )
      return true;
  }
  return false;
}

function lastLine(text: string): string | undefined {
  return text.trimEnd().split("\n").at(-1);
}

// Splits a Markdown table row into cells as GitHub does: a backslash escapes
// the next character, and every other `|` separates cells.
function tableCells(row: string): string[] {
  const cells = [""];
  for (let index = 0; index < row.length; index += 1) {
    const char = row.charAt(index);
    if (char === "\\" && index + 1 < row.length) {
      cells[cells.length - 1] += char + row.charAt(index + 1);
      index += 1;
    } else if (char === "|") cells.push("");
    else cells[cells.length - 1] += char;
  }
  return cells.slice(1, -1).map((text) => text.trim());
}

function tableRows(summary: string): string[] {
  return summary.split("\n").filter((line) => line.startsWith("|"));
}

// Markdown text as GitHub shows it: a backslash before an ASCII punctuation
// mark is dropped.
function rendered(markdown: string): string {
  return markdown.replace(/\\([!-/:-@[-`{-~])/gu, "$1");
}

// Whether `markdown` holds any of `chars` without a backslash before it.
function hasUnescaped(markdown: string, chars: string): boolean {
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown.charAt(index) === "\\") index += 1;
    else if (chars.includes(markdown.charAt(index))) return true;
  }
  return false;
}

describe("checkAudit", () => {
  describe("with a report bun audit completed", () => {
    test("exits 0 and logs the excepted advisory with its reason when every advisory is excepted", () => {
      const result = check();
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.calls).toEqual([[result.root, AUDIT_TIMEOUT_MS]]);
      expect(annotations(result.lines, "error")).toEqual([]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      expect(result.lines).toContain(
        `Excepted by line 2 until ${EXPIRES}: ${GLOB} (high) in glob: Problem tracked as ${GLOB}. Reason: ${GLOB_REASON}`,
      );
      expect(lastLine(result.summary)).toBe(
        "Result: 0 findings, 1 excepted, 0 stale exceptions, 0 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    test("exits 1 and annotates the advisory no exception lists", () => {
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "moderate", { title: "ReDoS" })],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (moderate) in minimatch: ReDoS https://github.com/advisories/${MINIMATCH}`,
      ]);
    });

    test("fails on an advisory of any severity", () => {
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "info")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
    });

    test("warns about an exception bun audit no longer reports without failing", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${TAR} ${EXPIRES} tar 7 under node-gyp\n`,
        config: `${CONFIG}  - ${TAR}\n`,
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "warning")).toEqual([
        `::warning title=Stale audit exception::.github/audit-exceptions.txt line 3: bun audit no longer reports ${TAR}; remove the line.`,
      ]);
    });

    test("matches an exception whatever the case of the GHSA ID in the advisory URL", () => {
      const result = check({
        run: audited({
          glob: [
            advisory(GLOB, "high", {
              url: `https://github.com/advisories/${GLOB.toUpperCase()}/`,
            }),
          ],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "warning")).toEqual([]);
    });

    test("excepts an advisory without a GHSA ID by its numeric ID", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
        run: audited({
          glob: [advisory(GLOB, "high")],
          legacy: [
            advisory(TAR, "low", {
              id: 1105678,
              url: "https://www.npmjs.com/advisories/1105678",
              title: "Old problem",
            }),
          ],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "error")).toEqual([]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      expect(result.lines).toContain(
        `Excepted by line 3 until ${EXPIRES}: 1105678 (low) in legacy: Old problem. Reason: an advisory with no GHSA ID`,
      );
    });

    test("fails a numeric exception for an advisory with a GHSA ID and keeps the advisory a finding", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1101234 ${EXPIRES} minimatch by npm ID\n`,
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [
            advisory(MINIMATCH, "high", { id: 1101234, title: "ReDoS" }),
          ],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch: ReDoS https://github.com/advisories/${MINIMATCH}`,
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: advisory 1101234 has the GHSA ID ${MINIMATCH}; list it by that ID.`,
      ]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      expect(lastLine(result.output)).toBe(
        "Audit result: 1 findings, 1 excepted, 0 stale exceptions, 1 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    // The registry gives a GHSA advisory against several packages a numeric
    // ID per package: GHSA-67hx-6x53-jw92 is 1117420 for @babel/traverse and
    // 1117412 for babel-traverse. A numeric exception naming either names an
    // advisory with a GHSA ID.
    const babelNumerics: ReadonlyArray<readonly [string, number]> = [
      ["the first package's", 1117420],
      ["a later package's", 1117412],
    ];

    for (const [which, numeric] of babelNumerics) {
      test(`fails a numeric exception that names ${which} ID of an excepted GHSA advisory`, () => {
        const babel = "GHSA-67hx-6x53-jw92";
        const result = check({
          exceptions: `${babel} ${EXPIRES} only trusted code is compiled\n${numeric} ${EXPIRES} babel by npm ID\n`,
          config: `allow-ghsas:\n  - ${babel}\n`,
          run: audited({
            "@babel/traverse": [advisory(babel, "critical", { id: 1117420 })],
            "babel-traverse": [advisory(babel, "critical", { id: 1117412 })],
          }),
        });
        expect(result.exitCode).toBe(EXIT_FINDINGS);
        expect(annotations(result.lines, "error")).toEqual([
          `::error title=Invalid audit exception::.github/audit-exceptions.txt line 2: advisory ${numeric} has the GHSA ID ${babel}; list it by that ID.`,
        ]);
        expect(annotations(result.lines, "warning")).toEqual([]);
      });
    }

    test("reports an advisory found in several packages once, at its highest severity", () => {
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "low", { id: 1101234 })],
          "@scope/minimatch-fork": [
            advisory(MINIMATCH, "critical", { id: 1101234 }),
          ],
        }),
      });
      // oxlint-disable-next-line typescript/no-unsafe-argument -- bun:test types asymmetric matchers such as expect.stringContaining as any
      expect(annotations(result.lines, "error")).toEqual([
        expect.stringContaining(
          `::${MINIMATCH} (critical) in @scope/minimatch-fork, minimatch:`,
        ),
      ]);
    });

    test("accepts a report that lists advisories even when bun exits 0", () => {
      const result = check({
        run: audited(
          {
            glob: [advisory(GLOB, "high")],
            minimatch: [advisory(MINIMATCH, "high")],
          },
          0,
        ),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).not.toContain("Audit could not run");
    });
  });

  describe("the exception file", () => {
    test("fails on an invalid line, naming it, even when the audit is clean", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}CVE-2026-1234 not a GHSA ID\n`,
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: "CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      ]);
    });

    test("leaves the advisory of a line without a reason unexcepted", () => {
      const result = check({ exceptions: `${GLOB} ${EXPIRES}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).toContain(
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 1: ${GLOB} needs a reason after the expiry date`,
      );
      expect(result.output).toContain(
        `::error title=Vulnerable dependency::${GLOB} (high)`,
      );
    });

    test("treats a missing exception file as one that lists nothing", () => {
      const result = check({ exceptions: null });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).toContain(
        `::error title=Vulnerable dependency::${GLOB} (high)`,
      );
      expect(result.output).not.toContain("Audit could not run");
    });

    test("exits 2 without running the audit when the exception file cannot be read", () => {
      const root = makeRoot({ exceptions: null });
      mkdirSync(join(root, ".github/audit-exceptions.txt"));
      const result = check({ root });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.calls).toEqual([]);
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toStartWith(
        "::error title=Audit could not run::cannot read .github/audit-exceptions.txt: ",
      );
    });
  });

  describe("exception expiry", () => {
    const TODAY = "2027-01-31";

    test("names the expiry date in the excepted log line", () => {
      const result = check({
        today: TODAY,
        exceptions: `${GLOB} ${TODAY} ${GLOB_REASON}\n`,
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.lines).toContain(
        `Excepted by line 1 until ${TODAY}: ${GLOB} (high) in glob: Problem tracked as ${GLOB}. Reason: ${GLOB_REASON}`,
      );
    });

    test("reports an expired exception once, not also as out of sync with allow-ghsas, and keeps its advisory a finding", () => {
      const result = check({
        today: TODAY,
        exceptions: `${GLOB} 2027-01-30 ${GLOB_REASON}\n`,
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 1: the exception for ${GLOB} expired on 2027-01-30`,
        `::error title=Vulnerable dependency::${GLOB} (high) in glob: Problem tracked as ${GLOB} https://github.com/advisories/${GLOB}`,
      ]);
    });

    test("judges expiry by the today option rather than the clock", () => {
      // Long expired by the clock, but 60 days after the given run date.
      const result = check({
        today: "2020-01-01",
        exceptions: `${GLOB} 2020-03-01 ${GLOB_REASON}\n`,
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
    });

    test("throws on a today option that is not a YYYY-MM-DD date", () => {
      const root = makeRoot();
      expect(() =>
        checkAudit({ root, today: "2027-13-01", runAudit: () => GLOB_ONLY }),
      ).toThrow("today must be a YYYY-MM-DD date, not 2027-13-01");
    });
  });

  describe("allow-ghsas in the dependency review config", () => {
    test("fails and names a GHSA ID that only the exception file lists", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${MINIMATCH} ${EXPIRES} minimatch pinned upstream\n`,
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=allow-ghsas out of sync::.github/audit-exceptions.txt lists ${MINIMATCH}, which allow-ghsas in .github/dependency-review-config.yml lacks. Add them to allow-ghsas.`,
      ]);
    });

    test("fails and names a GHSA ID that only allow-ghsas lists", () => {
      const result = check({ config: `${CONFIG}  - ${TAR}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=allow-ghsas out of sync::allow-ghsas in .github/dependency-review-config.yml lists ${TAR}, which .github/audit-exceptions.txt lacks. Give each an exception with a reason, or take it out of allow-ghsas.`,
      ]);
    });

    test("leaves numeric exceptions out of the comparison", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
        run: audited({
          glob: [advisory(GLOB, "high")],
          legacy: [advisory(TAR, "low", { id: 1105678, url: "" })],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
    });

    test("fails when the config does not exist", () => {
      const result = check({ config: null });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Invalid dependency review config::.github/dependency-review-config.yml: does not exist",
      ]);
    });

    test("reports an allow-ghsas list it cannot read without also comparing it", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${MINIMATCH} ${EXPIRES} minimatch pinned upstream\n`,
        config: `${CONFIG}  - CVE-2026-1234\n`,
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Invalid dependency review config::.github/dependency-review-config.yml: allow-ghsas item 2: "CVE-2026-1234" is not a GHSA ID',
      ]);
    });

    test("exits 2 without running the audit when the config cannot be read", () => {
      const root = makeRoot({ config: null });
      mkdirSync(join(root, ".github/dependency-review-config.yml"));
      const result = check({ root });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.calls).toEqual([]);
      expect(result.output).toContain(
        "::error title=Audit could not run::cannot read .github/dependency-review-config.yml: ",
      );
    });

    // dependency-review-action accepts both forms of an empty list.
    const emptyLists: ReadonlyArray<readonly [string, string]> = [
      ["`allow-ghsas: []`", "allow-licenses:\n  - MIT\nallow-ghsas: []\n"],
      ["absent", "allow-licenses:\n  - MIT\n"],
    ];

    for (const [name, config] of emptyLists) {
      test(`passes a project with only numeric exceptions when allow-ghsas is ${name}`, () => {
        const result = check({
          exceptions: `1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
          config,
          run: audited({
            legacy: [advisory(TAR, "low", { id: 1105678, url: "" })],
          }),
        });
        expect(result.exitCode).toBe(EXIT_CLEAN);
        expect(annotations(result.lines, "error")).toEqual([]);
      });
    }

    test("fails when allow-ghsas is empty but the exception file lists a GHSA ID", () => {
      const result = check({ config: "allow-ghsas: []\n" });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      // oxlint-disable-next-line typescript/no-unsafe-argument -- bun:test types asymmetric matchers such as expect.stringContaining as any
      expect(annotations(result.lines, "error")).toEqual([
        expect.stringContaining(
          `::error title=allow-ghsas out of sync::.github/audit-exceptions.txt lists ${GLOB}, `,
        ),
      ]);
    });
  });

  describe("with syncOnly", () => {
    test("checks both files without running the audit", () => {
      const result = check({ syncOnly: true });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.calls).toEqual([]);
      expect(lastLine(result.output)).toBe(
        "Audit result: bun audit skipped (--sync-only), 0 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    test("fails when the lists differ", () => {
      const result = check({
        syncOnly: true,
        config: `${CONFIG}  - ${TAR}\n`,
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.calls).toEqual([]);
    });
  });

  describe("when bun audit leaves no report to trust", () => {
    const cases: ReadonlyArray<readonly [string, AuditRun]> = [
      [
        "bun could not be started",
        { status: null, error: new Error("spawn bun ENOENT") },
      ],
      [
        "bun was stopped by a signal",
        { status: null, signal: "SIGTERM", stdout: "", stderr: "" },
      ],
      [
        "bun exited with status 2",
        { status: 2, stdout: "{}", stderr: "error: lockfile is invalid" },
      ],
      [
        "bun printed nothing and exited 1, as when the registry request fails",
        { status: 1, stdout: "", stderr: "error: audit request failed" },
      ],
      [
        "bun printed something other than JSON",
        { status: 0, stdout: "<html>Bad gateway</html>", stderr: "" },
      ],
      ["the report is JSON null", audited(null)],
      ["the report is a JSON array", audited([])],
      ["the report is a JSON string", audited("ok")],
      [
        "a package's advisories are not a list",
        audited({ glob: advisory(GLOB, "high") }, 1),
      ],
      ["an advisory is null", audited({ glob: [null] })],
      [
        "an advisory has an unknown severity",
        audited({ glob: [advisory(GLOB, "high", { severity: "severe" })] }),
      ],
      [
        "an advisory's severity names an Object.prototype property",
        audited({ glob: [advisory(GLOB, "high", { severity: "toString" })] }),
      ],
      [
        "an advisory has neither a GHSA URL nor an integer ID",
        audited({
          glob: [
            advisory(GLOB, "high", {
              id: "1101234",
              url: "https://www.npmjs.com/advisories/1101234",
            }),
          ],
        }),
      ],
      [
        "bun exited 1 but the report lists no advisory",
        audited({ glob: [] }, 1),
      ],
    ];

    for (const [name, run] of cases) {
      test(`exits 2 when ${name}`, () => {
        const result = check({ run });
        expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
        const errors = annotations(result.lines, "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]).toStartWith("::error title=Audit could not run::");
        expect(lastLine(result.output)).toBe(
          "Audit result: the audit could not run.",
        );
      });
    }

    test("names bun's exit status and the end of its error output", () => {
      const result = check({
        run: {
          status: 3,
          stdout: "",
          stderr: "warn: first\nwarn: second\nerror: lockfile is invalid\n",
        },
      });
      expect(result.output).toContain(
        "exit status 3: warn: first / warn: second / error: lockfile is invalid",
      );
    });

    test("puts each line of bun's error output on one log line", () => {
      const result = check({
        run: {
          status: 1,
          stdout: "",
          stderr:
            "error: \u001b[31mfailed\u001b[0m\u2028::error::injected\nerror: last\n",
        },
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::bun audit printed no JSON report (exit status 1: error:  [31mfailed [0m ::error::injected / error: last)",
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    test("leaves blank lines of bun's error output out of the five it names", () => {
      const result = check({
        run: {
          status: 3,
          stdout: "",
          stderr: "one\ntwo\n\nthree\n \u001b \nfour\r\n\r\nfive\n\nsix\n\n",
        },
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::bun audit exited unexpectedly (exit status 3: two / three / four / five / six)",
      ]);
    });

    // String() throws on this value: its toString is not a function, and the
    // valueOf it inherits returns the object itself rather than a primitive.
    // Every value bun audit's report holds is type-checked before it is
    // shown, so such a value can reach a message only through the run's own
    // fields.
    const unconvertible: unknown = { toString: false };
    const unconvertibleRuns: ReadonlyArray<
      readonly [string, AuditRun, string]
    > = [
      [
        "exit status",
        { status: unconvertible, stdout: "", stderr: "" } as AuditRun,
        'bun audit exited unexpectedly (exit status {"toString":false})',
      ],
      [
        "signal",
        { status: null, signal: unconvertible } as AuditRun,
        'bun audit was stopped by signal {"toString":false}',
      ],
      [
        "error message",
        { status: null, error: { message: unconvertible } } as AuditRun,
        'bun audit did not run: {"toString":false}',
      ],
      [
        "error output",
        { status: 3, stdout: "", stderr: unconvertible } as AuditRun,
        'bun audit exited unexpectedly (exit status 3: {"toString":false})',
      ],
    ];

    for (const [name, run, message] of unconvertibleRuns) {
      test(`exits 2 and shows as JSON a run's ${name} that String() cannot convert`, () => {
        const result = check({ run });
        expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
        expect(annotations(result.lines, "error")).toEqual([
          `::error title=Audit could not run::${message}`,
        ]);
      });
    }

    // JSON.stringify writes ESC as the text \u001b, but leaves U+2028 and C1
    // controls such as U+009B, the one-character form of ESC [, as they are.
    const breaking: unknown = {
      toString: false,
      note: "a\u2028b\u001b[31mc\u009b0m",
    };
    const shownBreaking = String.raw`{"toString":false,"note":"a b\u001b[31mc 0m"}`;
    const breakingRuns: ReadonlyArray<readonly [string, AuditRun, string]> = [
      [
        "exit status",
        { status: breaking, stdout: "", stderr: "" } as AuditRun,
        `bun audit exited unexpectedly (exit status ${shownBreaking})`,
      ],
      [
        "signal",
        { status: null, signal: breaking } as AuditRun,
        `bun audit was stopped by signal ${shownBreaking}`,
      ],
      [
        "error message",
        { status: null, error: { message: breaking } } as AuditRun,
        `bun audit did not run: ${shownBreaking}`,
      ],
    ];

    for (const [name, run, message] of breakingRuns) {
      test(`puts the JSON of a run's ${name} on one line in its annotation`, () => {
        const result = check({ run });
        expect(annotations(result.lines, "error")).toEqual([
          `::error title=Audit could not run::${message}`,
        ]);
        expect(result.lines.filter(hasLineBreaking)).toEqual([]);
      });
    }

    // bun audit --json prints the registry's answer, keyed by package name.
    test("puts a package name from the report on one line in the tool error", () => {
      const result = check({
        run: audited({ "evil\u2028pkg\u0000x": "not a list" }, 1),
      });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::unknown bun audit report format for package evil pkg x",
      ]);
    });

    test("hands auditTimeoutMs to the audit run", () => {
      const result = check({ auditTimeoutMs: 1234 });
      expect(result.calls).toEqual([[result.root, 1234]]);
    });

    test("exits 2 when bun audit does not finish within auditTimeoutMs", () => {
      const root = makeRoot();
      const log = join(root, "bun-calls.log");
      const result = withEnv(
        {
          PATH: `${FAKE_BIN}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_BUN_LOG: log,
          FAKE_BUN_SLEEP: "30",
        },
        () => checkAudit({ root, auditTimeoutMs: 500 }),
      );
      expect(readCalls(log)).toEqual([`${root} audit --json`]);
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::bun audit did not run: bun audit did not finish within 500 ms",
      ]);
    });

    test("exits 2 rather than 1 when an exception line is also invalid, and still reports the line", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${TAR}\n`,
        run: { status: 1, stdout: "", stderr: "" },
      });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.output).toContain(
        "::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: ",
      );
      expect(result.output).toContain("::error title=Audit could not run::");
    });
  });

  describe("output", () => {
    test("escapes report text so it cannot end its annotation or start another workflow command", () => {
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [
            advisory(MINIMATCH, "high", {
              title: "100% bad\r\n::error::injected\nmore",
            }),
          ],
        }),
      });
      for (const line of result.lines) expect(line).not.toMatch(/[\r\n]/u);
      // oxlint-disable-next-line typescript/no-unsafe-argument -- bun:test types asymmetric matchers such as expect.stringContaining as any
      expect(annotations(result.lines, "error")).toEqual([
        expect.stringContaining(
          `minimatch: 100%25 bad ::error::injected more https://`,
        ),
      ]);
    });

    test("puts registry text on one line in the excepted log line and the finding annotation", () => {
      const breaks = "\r\n\u2028\u0085\u0000";
      const title = `first${breaks}second`;
      const result = check({
        run: audited({
          [`glob${breaks}fork`]: [advisory(GLOB, "high", { title })],
          [`minimatch${breaks}fork`]: [
            advisory(MINIMATCH, "high", {
              title,
              url: `https://example.test/${breaks}/${MINIMATCH}`,
            }),
          ],
        }),
      });
      expect(result.lines).toContain(
        `Excepted by line 2 until ${EXPIRES}: ${GLOB} (high) in glob fork: first second. Reason: ${GLOB_REASON}`,
      );
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch fork: first second https://example.test/ /${MINIMATCH}`,
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    test("command escapes the title's : and , as well as %, CR and LF", () => {
      expect(command("error", "50%: a, b\nc", "x: 100%\r\n::warning::y")).toBe(
        "::error title=50%25%3A a%2C b%0Ac::x: 100%25%0D%0A::warning::y",
      );
    });

    // The token's ID is numeric, so no GHSA ID goes out of sync with
    // allow-ghsas and the problem is the only annotation.
    const quotedTokens: ReadonlyArray<readonly [string, string, string]> = [
      [
        "an ID holding ESC",
        `1101234\u001b[2J ${EXPIRES} reason`,
        '"1101234 [2J" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      ],
      [
        "an expiry holding NUL",
        "1101234 2027\u0000-01-01 reason",
        '"2027 -01-01" is not a YYYY-MM-DD expiry date',
      ],
    ];

    for (const [name, line, message] of quotedTokens) {
      test(`puts ${name} from the exception file on one line in its annotation`, () => {
        const result = check({ exceptions: `${EXCEPTIONS}${line}\n` });
        expect(annotations(result.lines, "error")).toEqual([
          `::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: ${message}`,
        ]);
        expect(result.lines.filter(hasLineBreaking)).toEqual([]);
      });
    }

    test("shows report text in the job summary table as literal text", () => {
      const title = "a | b\n[click](https://evil.example) <img src=x> **c**";
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          "evil|pkg": [advisory(MINIMATCH, "high", { title })],
        }),
      });
      const rows = tableRows(result.summary);
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(tableCells(row)).toHaveLength(4);
      const [, , packages = "", shownTitle = ""] = tableCells(rows[2] ?? "");
      expect(rendered(packages)).toBe("evil|pkg");
      expect(rendered(shownTitle)).toBe(title.replaceAll("\n", " "));
      expect(hasUnescaped(shownTitle, "[]()<>*|")).toBe(false);
    });

    test("links an advisory ID in the job summary only to an https URL", () => {
      const result = check({
        run: audited({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
          tar: [
            advisory(TAR, "high", {
              url: `http://github.com/advisories/${TAR}`,
            }),
          ],
        }),
      });
      const [linked = "", plain = ""] = tableRows(result.summary)
        .slice(2)
        .map((row) => tableCells(row)[0] ?? "");
      const link = /^\[(.*)\]\((.*)\)$/u.exec(linked);
      expect(link?.slice(1).map(rendered)).toEqual([
        MINIMATCH,
        `https://github.com/advisories/${MINIMATCH}`,
      ]);
      expect(rendered(plain)).toBe(TAR);
      expect(hasUnescaped(plain, "[]()")).toBe(false);
    });
  });
});

describe("parseExceptions", () => {
  test("reads each ID and reason, skipping blank and comment lines and trailing comments", () => {
    const { entries, problems } = parseExceptions(
      `# header\r\n\r\n   \r\n${GLOB}   ${EXPIRES}  glob  pinned   upstream # see tracker\r\n1101234 ${EXPIRES} numeric advisory\r\n`,
    );
    expect(problems).toEqual([]);
    expect([...entries.values()]).toEqual([
      { id: GLOB, line: 4, expires: EXPIRES, reason: "glob pinned upstream" },
      {
        id: "1101234",
        line: 5,
        expires: EXPIRES,
        reason: "numeric advisory",
      },
    ]);
  });

  // A lone CR ends a line. A line or paragraph separator does not, so a
  // comment runs past it to the end of the line.
  const commentBreaks: ReadonlyArray<
    readonly [string, string, ReadonlyArray<readonly [string, number, string]>]
  > = [
    [
      "a line separator",
      `# header\u2028still the header\n${GLOB} ${EXPIRES} glob pinned # see\u2028below\n`,
      [[GLOB, 2, "glob pinned"]],
    ],
    [
      "a paragraph separator",
      `# header\u2029still the header\n${GLOB} ${EXPIRES} glob pinned # see\u2029below\n`,
      [[GLOB, 2, "glob pinned"]],
    ],
    [
      "a lone CR",
      `${GLOB} ${EXPIRES} glob pinned # see tracker\r${MINIMATCH} ${EXPIRES} minimatch pinned\n`,
      [
        [GLOB, 1, "glob pinned"],
        [MINIMATCH, 2, "minimatch pinned"],
      ],
    ],
  ];

  for (const [name, text, expected] of commentBreaks) {
    test(`ends a comment holding ${name} at the end of its line`, () => {
      const { entries, problems } = parseExceptions(text);
      expect(problems).toEqual([]);
      expect<unknown>(
        [...entries.values()].map(({ id, line, reason }) => [id, line, reason]),
      ).toEqual(expected);
    });
  }

  test("reads a file with CR line endings, numbering its lines as an editor does", () => {
    const { entries, problems } = parseExceptions(
      `# header\r\r${GLOB} ${EXPIRES} glob pinned # see tracker\rCVE-2026-1234 ${EXPIRES} reason\r`,
    );
    expect([...entries.values()]).toEqual([
      { id: GLOB, line: 3, expires: EXPIRES, reason: "glob pinned" },
    ]);
    expect(problems).toEqual([
      {
        line: 4,
        message:
          '"CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      },
    ]);
  });

  test("counts CRLF as one line break in a file that mixes CRLF, CR and LF", () => {
    const { entries, problems } = parseExceptions(
      `# header\r\n${GLOB} ${EXPIRES} glob pinned\r${MINIMATCH} ${EXPIRES} minimatch pinned\nCVE-2026-1234 ${EXPIRES} reason\r\n`,
    );
    expect([...entries.values()]).toEqual([
      { id: GLOB, line: 2, expires: EXPIRES, reason: "glob pinned" },
      { id: MINIMATCH, line: 3, expires: EXPIRES, reason: "minimatch pinned" },
    ]);
    expect(problems).toEqual([
      {
        line: 4,
        message:
          '"CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      },
    ]);
  });

  test("stores a GHSA ID in the case GitHub writes it", () => {
    const { entries } = parseExceptions(
      `ghsa-3G3M-2FJR-6PW4 ${EXPIRES} glob\n`,
    );
    expect([...entries.keys()]).toEqual([GLOB]);
  });

  const invalid: ReadonlyArray<readonly [string, string, string]> = [
    [
      "an ID that is neither a GHSA ID nor a number",
      `CVE-2026-1234 ${EXPIRES} reason`,
      '"CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
    ],
    [
      "a GHSA ID with characters GitHub does not use",
      `GHSA-1111-1111-1111 ${EXPIRES} reason`,
      '"GHSA-1111-1111-1111" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
    ],
    [
      "an ID without a reason",
      `${GLOB} ${EXPIRES}`,
      `${GLOB} needs a reason after the expiry date`,
    ],
    [
      "an ID followed only by a comment",
      `${GLOB} ${EXPIRES} # reason to come`,
      `${GLOB} needs a reason after the expiry date`,
    ],
  ];

  for (const [name, line, message] of invalid) {
    test(`reports ${name} by its line and lists nothing for it`, () => {
      const { entries, problems } = parseExceptions(`# header\n${line}\n`);
      expect(entries.size).toBe(0);
      expect(problems).toEqual([{ line: 2, message }]);
    });
  }

  test("keeps the first of two lines that list the same advisory and reports the second", () => {
    const { entries, problems } = parseExceptions(
      `${GLOB} ${EXPIRES} first\nghsa-3g3m-2FJR-6pw4 ${EXPIRES} second\n`,
    );
    expect(entries.get(GLOB)?.reason).toBe("first");
    expect(problems).toEqual([
      { line: 2, message: `${GLOB} is already listed on line 1` },
    ]);
  });

  describe("expiry dates", () => {
    // 2027-05-01 is 90 days after 2027-01-31, across a 28-day February.
    const TODAY = "2027-01-31";

    test("accepts an expiry from the run date through 90 days after it", () => {
      const { entries, problems } = parseExceptions(
        `${GLOB} 2027-01-31 last day today\n${MINIMATCH} 2027-05-01 last day in 90\n`,
        TODAY,
      );
      expect(problems).toEqual([]);
      expect([...entries.values()]).toEqual([
        { id: GLOB, line: 1, expires: "2027-01-31", reason: "last day today" },
        {
          id: MINIMATCH,
          line: 2,
          expires: "2027-05-01",
          reason: "last day in 90",
        },
      ]);
    });

    const rejected: ReadonlyArray<readonly [string, string, string]> = [
      [
        "an expiry that has passed",
        `${GLOB} 2027-01-30 reason`,
        `the exception for ${GLOB} expired on 2027-01-30`,
      ],
      [
        "an expiry 91 days after the run date",
        `${GLOB} 2027-05-02 reason`,
        `the exception for ${GLOB} expires on 2027-05-02, more than 90 days after ${TODAY}`,
      ],
      [
        "an impossible date",
        `${GLOB} 2027-02-30 reason`,
        '"2027-02-30" is not a YYYY-MM-DD expiry date',
      ],
      [
        "a date without leading zeros",
        `${GLOB} 2027-2-1 reason`,
        '"2027-2-1" is not a YYYY-MM-DD expiry date',
      ],
      [
        "a line with a reason but no date",
        `${GLOB} glob pinned upstream`,
        '"glob" is not a YYYY-MM-DD expiry date',
      ],
      ["an ID alone", GLOB, '"" is not a YYYY-MM-DD expiry date'],
    ];

    for (const [name, line, message] of rejected) {
      test(`reports ${name} by its line and lists nothing for it`, () => {
        const { entries, problems } = parseExceptions(
          `# header\n${line}\n`,
          TODAY,
        );
        expect(entries.size).toBe(0);
        expect(problems).toEqual([{ line: 2, message }]);
      });
    }

    test("throws on a run date that is not a YYYY-MM-DD date", () => {
      expect(() => parseExceptions("", "2027-02-30")).toThrow(
        "today must be a YYYY-MM-DD date, not 2027-02-30",
      );
    });
  });
});

describe("parseAllowGhsas", () => {
  test("reads plain, quoted and commented items up to the next top-level key", () => {
    const config = [
      "allow-licenses:",
      "  - MIT",
      "allow-ghsas: # accepted advisories",
      "  # glob",
      `  - ${GLOB}`,
      "",
      `  - "${MINIMATCH}"   # minimatch`,
      `  - '${TAR}'`,
      "fail-on-severity: low",
      "deny-packages:",
      "  - pkg:npm/left-pad",
      "",
    ].join("\n");
    expect(parseAllowGhsas(config)).toEqual({
      ids: [GLOB, MINIMATCH, TAR],
      problems: [],
    });
  });

  // The action reads the file with a YAML parser, so every list the reader
  // accepts must mean the same list there.
  const accepted: ReadonlyArray<readonly [string, string]> = [
    ["an indented list", `allow-ghsas:\n  - ${GLOB}\n  - ${MINIMATCH}\n`],
    ["a list at the key's indentation", `allow-ghsas:\n- ${GLOB}\n`],
    [
      "quoted items with comments",
      `allow-ghsas: # note\n  - "${GLOB}" # glob\n  # tar\n  - '${TAR}'\nwarn-only: true\n`,
    ],
    ["CRLF line endings", `allow-ghsas:\r\n  - ${GLOB}\r\n`],
    ["an empty flow list", "allow-ghsas: []\nwarn-only: true\n"],
    [
      "an empty flow list with spaces and a comment",
      "allow-ghsas:  [ ]  # none yet\n",
    ],
    [
      "a flow list",
      `warn-only: true\nallow-ghsas: [${GLOB}, "${MINIMATCH}"]\n`,
    ],
    [
      "a flow list over several lines",
      `allow-ghsas: [\n  ${GLOB},\n  '${TAR}', # tar\n]\n`,
    ],
  ];

  for (const [name, config] of accepted) {
    test(`reads ${name} as a YAML parser does`, () => {
      const { ids, problems } = parseAllowGhsas(config);
      expect(problems).toEqual([]);
      expect<unknown>(ids).toEqual(readYamlList(config));
    });
  }

  test("reads a flow list's items in order", () => {
    expect(parseAllowGhsas(`allow-ghsas: [${TAR}, ${GLOB}]\n`)).toEqual({
      ids: [TAR, GLOB],
      problems: [],
    });
  });

  test("reads a config without the key as an empty list", () => {
    expect(parseAllowGhsas("allow-licenses:\n  - MIT\n")).toEqual({
      ids: [],
      problems: [],
    });
  });

  const invalidYaml: ReadonlyArray<readonly [string, string]> = [
    ["an unterminated flow list", `allow-ghsas: [${GLOB}\n`],
    [
      "a quoted item followed directly by #",
      `allow-ghsas:\n  - "${GLOB}"#glob\n`,
    ],
    ["a list item after `allow-ghsas: []`", `allow-ghsas: []\n  - ${GLOB}\n`],
  ];

  for (const [name, config] of invalidYaml) {
    test(`reports ${name} as invalid YAML`, () => {
      const { ids, problems } = parseAllowGhsas(config);
      expect(ids).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]?.line).toBeUndefined();
      expect(problems[0]?.message).toStartWith("is not valid YAML: ");
    });
  }

  const notMappings: ReadonlyArray<readonly [string, string]> = [
    ["an empty file", ""],
    ["a top-level list", `- ${GLOB}\n`],
    ["a scalar", "allow-ghsas\n"],
  ];

  for (const [name, config] of notMappings) {
    test(`reports ${name} as not a mapping`, () => {
      expect(parseAllowGhsas(config)).toEqual({
        ids: [],
        problems: [
          { message: "must be a YAML mapping of the action's options" },
        ],
      });
    });
  }

  // YAML reads a key with no items as null, which dependency-review-action
  // rejects.
  const nullLists: ReadonlyArray<readonly [string, string]> = [
    ["at the end of the file", "warn-only: true\nallow-ghsas:\n"],
    [
      "followed only by a comment and the next key",
      "warn-only: true\nallow-ghsas:\n  # none yet\n\nfail-on-severity: low\n",
    ],
  ];

  for (const [name, config] of nullLists) {
    test(`reports a key with no items ${name}, suggesting []`, () => {
      expect(parseAllowGhsas(config)).toEqual({
        ids: [],
        problems: [
          {
            line: 2,
            message:
              "allow-ghsas has no items, which YAML reads as null and dependency-review-action rejects; write `allow-ghsas: []` for an empty list",
          },
        ],
      });
    });
  }

  const notLists: ReadonlyArray<readonly [string, string]> = [
    ["a string", `warn-only: true\nallow-ghsas: ${GLOB}\n`],
    ["a mapping", `warn-only: true\nallow-ghsas:\n  glob: ${GLOB}\n`],
    ["a number", "warn-only: true\nallow-ghsas: 1\n"],
  ];

  for (const [name, config] of notLists) {
    test(`reports allow-ghsas as ${name} at the key's line`, () => {
      expect(parseAllowGhsas(config)).toEqual({
        ids: [],
        problems: [
          {
            line: 2,
            message:
              "allow-ghsas must be a list of GHSA IDs: `allow-ghsas: []`, or one `- GHSA-…` item per line",
          },
        ],
      });
    });
  }

  test("reports a second allow-ghsas key at its line", () => {
    const { problems } = parseAllowGhsas(
      `allow-ghsas:\n  - ${GLOB}\nallow-ghsas:\n  - ${MINIMATCH}\n`,
    );
    expect(problems).toEqual([
      { line: 3, message: "allow-ghsas is already a key on line 1" },
    ]);
  });

  // Bun's YAML parser ends a line at a lone CR as well as at LF and CRLF.
  test("reports a second allow-ghsas key at its line in a config with CR line endings", () => {
    const { problems } = parseAllowGhsas(
      `allow-ghsas:\r  - ${GLOB}\rallow-ghsas:\r  - ${MINIMATCH}\r`,
    );
    expect(problems).toEqual([
      { line: 3, message: "allow-ghsas is already a key on line 1" },
    ]);
  });

  test("names the line of a key with no items in a config with CR line endings", () => {
    const { problems } = parseAllowGhsas("warn-only: true\rallow-ghsas:\r");
    expect(problems).toEqual([
      {
        line: 2,
        message:
          "allow-ghsas has no items, which YAML reads as null and dependency-review-action rejects; write `allow-ghsas: []` for an empty list",
      },
    ]);
  });

  // YAML reads a quoted key as the same key as the plain one.
  const quotedKeys: ReadonlyArray<readonly [string, string, number, number]> = [
    [
      "a double-quoted key after a plain one",
      `allow-ghsas:\n  - ${GLOB}\n"allow-ghsas":\n  - ${MINIMATCH}\n`,
      1,
      3,
    ],
    [
      "a single-quoted key after a plain one",
      `allow-ghsas:\n  - ${GLOB}\n'allow-ghsas':\n  - ${MINIMATCH}\n`,
      1,
      3,
    ],
    [
      "a plain key after a double-quoted one",
      `warn-only: true\n"allow-ghsas":\n  - ${GLOB}\nallow-ghsas:\n  - ${MINIMATCH}\n`,
      2,
      4,
    ],
  ];

  for (const [name, config, first, second] of quotedKeys) {
    test(`reports ${name} at the second key's line`, () => {
      expect(parseAllowGhsas(config).problems).toEqual([
        {
          line: second,
          message: `allow-ghsas is already a key on line ${first}`,
        },
      ]);
    });
  }

  // Each list follows a valid first item, so the problem names item 2.
  const badItems: ReadonlyArray<readonly [string, string, string]> = [
    [
      "an ID with a # but no space before it",
      `  - ${MINIMATCH}#minimatch`,
      `allow-ghsas item 2: "${MINIMATCH}#minimatch" is not a GHSA ID`,
    ],
    [
      "a GHSA ID in another case",
      "  - GHSA-G3HV-75WG-M249",
      `allow-ghsas item 2: write GHSA-G3HV-75WG-M249 as ${MINIMATCH}, the form the action matches`,
    ],
    [
      "an ID that is not a GHSA ID",
      "  - CVE-2026-1234",
      'allow-ghsas item 2: "CVE-2026-1234" is not a GHSA ID',
    ],
    ["a number", "  - 1101234", "allow-ghsas item 2 is 1101234, not a GHSA ID"],
    [
      "a list",
      `  - [${MINIMATCH}]`,
      `allow-ghsas item 2 is ["${MINIMATCH}"], not a GHSA ID`,
    ],
    [
      "a mapping",
      `  - id: ${MINIMATCH}`,
      `allow-ghsas item 2 is {"id":"${MINIMATCH}"}, not a GHSA ID`,
    ],
    ["null", "  -", "allow-ghsas item 2 is null, not a GHSA ID"],
    [
      "an ID listed twice",
      `  - "${GLOB}"`,
      `allow-ghsas item 2: ${GLOB} is already item 1`,
    ],
  ];

  for (const [name, line, message] of badItems) {
    test(`reports an item that is ${name} and keeps the other items`, () => {
      expect(parseAllowGhsas(`allow-ghsas:\n  - ${GLOB}\n${line}\n`)).toEqual({
        ids: [GLOB],
        problems: [{ message }],
      });
    });
  }

  // A YAML alias can make an item the list that contains it.
  test("reports an item that is an alias of its own list", () => {
    const { ids, problems } = parseAllowGhsas(
      `allow-ghsas: &ids\n  - ${GLOB}\n  - *ids\n`,
    );
    expect(ids).toEqual([GLOB]);
    expect(problems).toHaveLength(1);
  });
});

/** The allow-ghsas value a full YAML parser reads from `config`. */
function readYamlList(config: string): unknown {
  const parsed: unknown = Bun.YAML.parse(config);
  return parsed !== null &&
    typeof parsed === "object" &&
    "allow-ghsas" in parsed
    ? parsed["allow-ghsas"]
    : undefined;
}

describe("flatten", () => {
  test("writes a value String() cannot convert as its JSON, on one line", () => {
    expect(flatten({ toString: null, title: "a\u2028b" })).toBe(
      '{"toString":null,"title":"a b"}',
    );
  });

  test("names a value that neither String() nor JSON can write", () => {
    const value: Record<string, unknown> = { toString: null };
    value.self = value;
    expect(flatten(value)).toBe("a value that cannot be shown as text");
  });
});

describe("check-audit.mjs CLI", () => {
  function run(
    args: readonly string[],
    {
      audit = GLOB_ONLY,
      stepSummary,
      ...files
    }: ProjectFiles & { audit?: AuditRun; stepSummary?: string } = {},
  ) {
    const root = makeRoot(files);
    const log = join(root, "bun-calls.log");
    const stdoutFile = join(root, "bun-stdout.txt");
    writeFileSync(stdoutFile, audit.stdout ?? "");
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env))
      if (
        value !== undefined &&
        name !== "GITHUB_STEP_SUMMARY" &&
        name !== "FAKE_BUN_SLEEP"
      )
        env[name] = value;
    Object.assign(env, {
      PATH: `${FAKE_BIN}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_BUN_LOG: log,
      FAKE_BUN_STDOUT: stdoutFile,
      FAKE_BUN_STDERR: audit.stderr ?? "",
      FAKE_BUN_STATUS: String(audit.status ?? 0),
    });
    if (stepSummary !== undefined) env.GITHUB_STEP_SUMMARY = stepSummary;
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    return {
      root,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: readCalls(log),
    };
  }

  test("runs bun audit --json in the current directory and exits 1 on an unlisted advisory", () => {
    const result = run([], {
      audit: audited({
        glob: [advisory(GLOB, "high")],
        minimatch: [advisory(MINIMATCH, "high")],
      }),
    });
    expect(result.status).toBe(EXIT_FINDINGS);
    expect(result.calls).toEqual([`${result.root} audit --json`]);
    expect(result.stdout).toContain(
      `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch`,
    );
  });

  test("exits 2 when bun audit prints no report", () => {
    const result = run([], {
      audit: { status: 1, stdout: "", stderr: "error: audit request failed" },
    });
    expect(result.status).toBe(EXIT_TOOL_ERROR);
    expect(result.stdout).toContain(
      "::error title=Audit could not run::bun audit printed no JSON report (exit status 1: error: audit request failed)",
    );
  });

  test("skips bun audit with --sync-only", () => {
    const result = run(["--sync-only"]);
    expect(result.status).toBe(EXIT_CLEAN);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toContain("bun audit skipped (--sync-only)");
  });

  test("rejects an unknown argument with exit 2 and does not run bun audit", () => {
    const result = run(["--sync-only", "--fix"]);
    expect(result.status).toBe(EXIT_TOOL_ERROR);
    expect(result.stderr).toContain("check-audit: unknown argument --fix");
    expect(result.stderr).toContain(
      "usage: bun scripts/check-audit.mjs [--sync-only]",
    );
    expect(result.calls).toEqual([]);
  });

  test("appends the job summary to GITHUB_STEP_SUMMARY", () => {
    const stepSummary = join(scratch, "step-summary.md");
    writeFileSync(stepSummary, "earlier step\n");
    const result = run([], { stepSummary });
    expect(result.status).toBe(EXIT_CLEAN);
    const written = readFileSync(stepSummary, "utf8");
    expect(written).toStartWith("earlier step\n### Dependency audit\n");
    expect(lastLine(written)).toStartWith("Result: 0 findings, 1 excepted,");
  });

  test("keeps its exit code and warns when the job summary cannot be written", () => {
    const result = run([], {
      audit: audited({
        glob: [advisory(GLOB, "high")],
        minimatch: [advisory(MINIMATCH, "high")],
      }),
      // A directory cannot be appended to.
      stepSummary: scratch,
    });
    expect(result.status).toBe(EXIT_FINDINGS);
    expect(result.stdout).toContain(
      "::warning title=No job summary::cannot write the job summary: ",
    );
  });
});
