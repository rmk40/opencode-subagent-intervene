import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  findMissingProvenance,
  findUnpublishedBaseline,
  hasProvenance,
  parseBaseline,
  type Packument,
} from "../../scripts/check-provenance.mjs";

const SCRIPT = resolve(import.meta.dir, "../../scripts/check-provenance.mjs");
const REGISTRY_STUB = resolve(import.meta.dir, "registry-stub.ts");
const scratch = mkdtempSync(join(tmpdir(), "check-provenance-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const attested = {
  dist: {
    attestations: {
      url: "https://registry.npmjs.org/-/npm/v1/attestations/pkg@1.1.0",
      provenance: { predicateType: "https://slsa.dev/provenance/v1" },
    },
  },
};
const unattested = { dist: { tarball: "https://example.test/pkg.tgz" } };

describe("parseBaseline", () => {
  test("maps each version to its reason and its line, skipping comments and blank lines", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\r\n\r\n1.0.0   published before   trusted publishing # 2025\r\n1.0.1 also early\r\n",
    );
    expect(errors).toEqual([]);
    expect([...baseline]).toEqual([
      ["1.0.0", "published before trusted publishing"],
      ["1.0.1", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 3],
      ["1.0.1", 4],
    ]);
  });

  test("reports a version without a reason by its line and leaves it out", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\n1.0.0 # reason to come\n1.0.1 also early\n",
    );
    expect(errors).toEqual([
      'line 2: "1.0.0" needs a reason after the version',
    ]);
    expect([...baseline.keys()]).toEqual(["1.0.1"]);
    expect([...lines]).toEqual([["1.0.1", 3]]);
  });

  // A lone CR ends a line. A line or paragraph separator does not, so a
  // comment runs past it to the end of the line.
  const commentBreaks: ReadonlyArray<
    readonly [string, string, ReadonlyArray<readonly [string, string, number]>]
  > = [
    [
      "a line separator",
      "# header\u2028still the header\n1.0.0 published early # see\u2028below\n",
      [["1.0.0", "published early", 2]],
    ],
    [
      "a paragraph separator",
      "# header\u2029still the header\n1.0.0 published early # see\u2029below\n",
      [["1.0.0", "published early", 2]],
    ],
    [
      "a lone CR",
      "1.0.0 published early # 2025\r1.0.1 also early\n",
      [
        ["1.0.0", "published early", 1],
        ["1.0.1", "also early", 2],
      ],
    ],
  ];

  for (const [name, text, expected] of commentBreaks) {
    test(`ends a comment holding ${name} at the end of its line`, () => {
      const { baseline, lines, errors } = parseBaseline(text);
      expect(errors).toEqual([]);
      expect<unknown>(
        [...baseline].map(([version, reason]) => [
          version,
          reason,
          lines.get(version),
        ]),
      ).toEqual(expected);
    });
  }

  test("reads a file with CR line endings, numbering its lines as an editor does", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\r1.0.0 published early # 2025\r\r1.0.1\r1.0.2 also early\r",
    );
    expect(errors).toEqual([
      'line 4: "1.0.1" needs a reason after the version',
    ]);
    expect([...baseline]).toEqual([
      ["1.0.0", "published early"],
      ["1.0.2", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 2],
      ["1.0.2", 5],
    ]);
  });

  test("counts CRLF as one line break in a file that mixes CRLF, CR and LF", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\r\n1.0.0 published early\r1.0.1\n1.0.2 also early\r\n",
    );
    expect(errors).toEqual([
      'line 3: "1.0.1" needs a reason after the version',
    ]);
    expect([...baseline]).toEqual([
      ["1.0.0", "published early"],
      ["1.0.2", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 2],
      ["1.0.2", 4],
    ]);
  });
});

describe("hasProvenance", () => {
  function withAttestations(attestations: unknown) {
    return { dist: { attestations } };
  }

  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ["SLSA provenance v1", attested, true],
    [
      "SLSA provenance v0.2",
      withAttestations({
        provenance: { predicateType: "https://slsa.dev/provenance/v0.2" },
      }),
      true,
    ],
    [
      "another predicate type",
      withAttestations({
        provenance: { predicateType: "https://in-toto.io/Statement/v1" },
      }),
      false,
    ],
    [
      "the SLSA URL over http",
      withAttestations({
        provenance: { predicateType: "http://slsa.dev/provenance/v1" },
      }),
      false,
    ],
    [
      "a predicate type that is not a string",
      withAttestations({ provenance: { predicateType: 1 } }),
      false,
    ],
    [
      "attestations without provenance",
      withAttestations({
        url: "https://registry.npmjs.org/-/npm/v1/attestations/pkg@1.1.0",
      }),
      false,
    ],
    ["no attestations", unattested, false],
    ["a null manifest", null, false],
  ];

  for (const [name, manifest, expected] of cases) {
    test(`is ${String(expected)} for ${name}`, () => {
      expect(hasProvenance(manifest)).toBe(expected);
    });
  }
});

describe("findMissingProvenance", () => {
  test("lists each version with no attestation that the baseline does not list", () => {
    const packument: Packument = {
      versions: {
        "1.0.0": unattested,
        "1.1.0": attested,
        "1.2.0": unattested,
        "1.3.0": {},
        "1.4.0": null,
      },
    };
    const baseline = new Map([
      ["1.0.0", "published before trusted publishing"],
    ]);
    expect(findMissingProvenance(packument, baseline)).toEqual([
      "1.2.0",
      "1.3.0",
      "1.4.0",
    ]);
  });

  test("lists nothing for a packument without versions", () => {
    expect(findMissingProvenance({}, new Map())).toEqual([]);
  });
});

describe("findUnpublishedBaseline", () => {
  test("lists the baseline versions the registry does not have", () => {
    const packument: Packument = {
      versions: { "1.0.0": unattested, "1.1.0": attested },
    };
    const baseline = new Map([
      ["0.9.0", "never published"],
      ["1.0.0", "published before trusted publishing"],
      // Inherited by every object, but not a published version.
      ["toString", "not a version"],
    ]);
    expect(findUnpublishedBaseline(packument, baseline)).toEqual([
      "0.9.0",
      "toString",
    ]);
  });
});

describe("check-provenance.mjs CLI", () => {
  let dirCount = 0;

  interface RunOptions {
    /** package.json's content, written as JSON unless packageJsonText is given. */
    packageJson?: unknown;
    /** package.json's raw text, or null for no package.json. */
    packageJsonText?: string | null;
    /** Files to write, by path relative to the working directory. */
    files?: Record<string, string>;
    /** Directories to create, by path relative to the working directory. */
    directories?: readonly string[];
    registryStatus?: number;
    /** The registry's answer, sent as JSON unless registryText is given. */
    registryBody?: unknown;
    /** The registry's answer as raw text. */
    registryText?: string;
    /** Makes the request fail with this message, as a network error does. */
    networkError?: string;
  }

  // Runs the script in a fresh directory with fetch replaced by the
  // registry stub.
  function run(
    args: readonly string[],
    {
      packageJson = { name: "pkg-under-test" },
      packageJsonText = JSON.stringify(packageJson),
      files = {},
      directories = [],
      registryStatus = 200,
      registryBody = { versions: {} },
      registryText = JSON.stringify(registryBody),
      networkError,
    }: RunOptions = {},
  ) {
    dirCount += 1;
    const cwd = join(scratch, `project-${dirCount}`);
    mkdirSync(cwd);
    if (packageJsonText !== null)
      writeFileSync(join(cwd, "package.json"), packageJsonText);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    for (const path of directories)
      mkdirSync(join(cwd, path), { recursive: true });
    const log = join(cwd, "registry-requests.log");
    const env = {
      ...process.env,
      REGISTRY_STUB_STATUS: String(registryStatus),
      REGISTRY_STUB_BODY: registryText,
      REGISTRY_STUB_LOG: log,
      ...(networkError === undefined
        ? {}
        : { REGISTRY_STUB_ERROR: networkError }),
    };
    const result = spawnSync(
      process.execPath,
      ["--preload", REGISTRY_STUB, SCRIPT, ...args],
      { cwd, encoding: "utf8", env },
    );
    let requests: string[] = [];
    try {
      requests = readFileSync(log, "utf8").trimEnd().split("\n");
    } catch {
      // The script made no request.
    }
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      requests,
    };
  }

  const BASELINE = {
    ".github/provenance-baseline.txt":
      "# header\n1.0.0 published before trusted publishing\n",
  };

  test("passes when every published version has provenance or a baseline line", () => {
    const result = run([], {
      files: BASELINE,
      registryBody: { versions: { "1.0.0": unattested, "1.1.0": attested } },
    });
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([
      "https://registry.npmjs.org/pkg-under-test",
    ]);
    expect(result.stdout).toContain(
      "Checked 2 published versions of pkg-under-test; 1 listed in the baseline.",
    );
    expect(result.stdout).not.toContain("::error");
  });

  test("fails and names each version without provenance that the baseline does not list", () => {
    const result = run([], {
      files: BASELINE,
      registryBody: {
        versions: {
          "1.0.0": unattested,
          "1.1.0": attested,
          "1.2.0": unattested,
          "1.3.0": unattested,
        },
      },
    });
    expect(result.status).toBe(1);
    expect(
      result.stdout.split("\n").filter((line) => line.startsWith("::error")),
    ).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.2.0 has no provenance attestation",
      "::error title=Missing provenance::pkg-under-test@1.3.0 has no provenance attestation",
    ]);
  });

  describe("a baseline line for a version the registry does not have", () => {
    const STALE_BASELINE = {
      ".github/provenance-baseline.txt":
        "# header\n1.0.0 published before trusted publishing\n0.9.0 never published\n",
    };
    const WARNING =
      "::warning title=Stale provenance baseline::.github/provenance-baseline.txt line 3: pkg-under-test@0.9.0 is not published; remove the line.";

    test("is a warning with its line when every version passes", () => {
      const result = run([], {
        files: STALE_BASELINE,
        registryBody: { versions: { "1.0.0": unattested, "1.1.0": attested } },
      });
      expect(result.status).toBe(0);
      expect(result.stdout.split("\n")).toContain(WARNING);
    });

    test("is a warning beside the errors for missing provenance", () => {
      const result = run([], {
        files: STALE_BASELINE,
        registryBody: {
          versions: { "1.0.0": unattested, "1.2.0": unattested },
        },
      });
      expect(result.status).toBe(1);
      expect(
        result.stdout.split("\n").filter((line) => line.startsWith("::")),
      ).toEqual([
        WARNING,
        "::error title=Missing provenance::pkg-under-test@1.2.0 has no provenance attestation",
      ]);
    });

    test("is a warning for every line when the registry does not have the package", () => {
      const result = run([], {
        files: STALE_BASELINE,
        registryStatus: 404,
      });
      expect(result.status).toBe(0);
      expect(
        result.stdout.split("\n").filter((line) => line.startsWith("::")),
      ).toEqual([
        "::warning title=Stale provenance baseline::.github/provenance-baseline.txt line 2: pkg-under-test@1.0.0 is not published; remove the line.",
        WARNING,
      ]);
    });
  });

  test("escapes a line break in a version the registry lists", () => {
    const result = run([], {
      registryBody: { versions: { "1.0.0\n::error::injected": unattested } },
    });
    expect(result.status).toBe(1);
    expect(result.stdout.split("\n")).toContain(
      "::error title=Missing provenance::pkg-under-test@1.0.0%0A::error::injected has no provenance attestation",
    );
    expect(result.stdout).not.toContain("\n::error::injected");
  });

  test("puts a version the registry lists on one line in its annotation", () => {
    const result = run([], {
      registryBody: {
        versions: {
          "1.0.0\u2028::error::injected": unattested,
          "1.0.1\u001b[31m": unattested,
        },
      },
    });
    expect(result.status).toBe(1);
    expect(
      result.stdout.split("\n").filter((line) => line.startsWith("::")),
    ).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.0.0 ::error::injected has no provenance attestation",
      "::error title=Missing provenance::pkg-under-test@1.0.1 [31m has no provenance attestation",
    ]);
  });

  test("puts a baseline version on one line in its warning", () => {
    const result = run([], {
      files: {
        ".github/provenance-baseline.txt": "0.9.0\u001b[31m never published\n",
      },
    });
    expect(result.status).toBe(0);
    expect(
      result.stdout.split("\n").filter((line) => line.startsWith("::")),
    ).toEqual([
      "::warning title=Stale provenance baseline::.github/provenance-baseline.txt line 1: pkg-under-test@0.9.0 [31m is not published; remove the line.",
    ]);
  });

  test("does not read package.json when the name is given", () => {
    const result = run(["pkg-under-test"], {
      packageJsonText: null,
      registryBody: { versions: { "1.1.0": attested } },
    });
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([
      "https://registry.npmjs.org/pkg-under-test",
    ]);
  });

  test("treats a missing baseline file as an empty one", () => {
    const result = run([], {
      registryBody: { versions: { "1.0.0": unattested } },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "::error title=Missing provenance::pkg-under-test@1.0.0 has no provenance attestation",
    );
  });

  test("fails on an invalid baseline line before querying the registry", () => {
    const result = run([], {
      files: { ".github/provenance-baseline.txt": "1.0.0\n" },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      '::error title=Invalid provenance baseline::.github/provenance-baseline.txt line 1: "1.0.0" needs a reason after the version',
    );
    expect(result.requests).toEqual([]);
  });

  test("checks the package and baseline named as arguments, encoding a scoped name", () => {
    const result = run(["@scope/other", "exempt.txt"], {
      files: { "exempt.txt": "2.0.0 published by hand\n" },
      registryBody: { versions: { "2.0.0": unattested } },
    });
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([
      "https://registry.npmjs.org/@scope%2Fother",
    ]);
  });

  test("passes a package the registry does not have", () => {
    const result = run([], { registryStatus: 404 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "pkg-under-test is not published; nothing to check.",
    );
  });

  describe("when the check cannot run", () => {
    const REQUEST_URL = "https://registry.npmjs.org/pkg-under-test";
    const COULD_NOT_RUN = "::error title=Provenance check could not run::";

    function couldNotRun(stdout: string): string[] {
      return stdout
        .split("\n")
        .filter((line) => line.startsWith(COULD_NOT_RUN))
        .map((line) => line.slice(COULD_NOT_RUN.length));
    }

    test("exits 2 with an annotation when the registry answers with an error", () => {
      const result = run([], { registryStatus: 503 });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} returned HTTP 503`,
      ]);
    });

    test("exits 2 with an annotation when the registry cannot be reached", () => {
      const result = run([], { networkError: "connect ECONNREFUSED" });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} failed: connect ECONNREFUSED`,
      ]);
    });

    test("exits 2 with an annotation when the registry's answer is not JSON", () => {
      const result = run([], { registryText: "<html>Bad gateway</html>" });
      expect(result.status).toBe(2);
      const messages = couldNotRun(result.stdout);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toStartWith(
        `GET ${REQUEST_URL} returned a body that is not JSON: `,
      );
    });

    const notDocuments: ReadonlyArray<readonly [string, string]> = [
      ["JSON null", "null"],
      ["a JSON string", '"ok"'],
    ];

    for (const [name, text] of notDocuments) {
      test(`exits 2 with an annotation when the registry's answer is ${name}`, () => {
        const result = run([], { registryText: text });
        expect(result.status).toBe(2);
        expect(couldNotRun(result.stdout)).toEqual([
          `GET ${REQUEST_URL} returned JSON that is not a package document`,
        ]);
      });
    }

    test("exits 2 when the registry's answer is a JSON array", () => {
      const result = run([], { registryText: "[]" });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} returned JSON that is not a package document`,
      ]);
    });

    const badVersions: ReadonlyArray<readonly [string, unknown]> = [
      ["no versions", { name: "pkg-under-test" }],
      ["versions as an array", { versions: [] }],
      ["versions as null", { versions: null }],
    ];

    for (const [name, registryBody] of badVersions) {
      test(`exits 2 with an annotation when the package document has ${name}`, () => {
        const result = run([], { registryBody });
        expect(result.status).toBe(2);
        expect(couldNotRun(result.stdout)).toEqual([
          `GET ${REQUEST_URL} returned a package document without a versions object`,
        ]);
      });
    }

    test("puts the error message on one line", () => {
      const result = run([], {
        networkError: "connect failed\n::error::injected\u2028\u001b[31mred",
      });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} failed: connect failed ::error::injected [31mred`,
      ]);
      expect(result.stdout).not.toContain("\n::error::injected");
    });

    const badPackageJson: ReadonlyArray<
      readonly [string, string | null, string]
    > = [
      ["is missing", null, "cannot read package.json: "],
      ["is not JSON", "{ name: pkg }", "package.json is not valid JSON: "],
    ];

    for (const [name, packageJsonText, message] of badPackageJson) {
      test(`exits 2 with an annotation, without querying the registry, when package.json ${name}`, () => {
        const result = run([], { packageJsonText });
        expect(result.status).toBe(2);
        const messages = couldNotRun(result.stdout);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toStartWith(message);
        expect(result.requests).toEqual([]);
      });
    }

    const invalidNames: ReadonlyArray<readonly [string, string]> = [
      ["uppercase letters", "Pkg-Under-Test"],
      ["a space", "pkg under test"],
      ["a leading dot", ".pkg"],
      ["a path", "../x"],
      ["a scope with an empty name", "@scope/"],
    ];

    for (const [what, name] of invalidNames) {
      const message = `${JSON.stringify(name)} is not a valid npm package name`;

      test(`exits 2 without querying the registry for a name argument with ${what}`, () => {
        const result = run([name]);
        expect(result.status).toBe(2);
        expect(couldNotRun(result.stdout)).toEqual([message]);
        expect(result.requests).toEqual([]);
      });

      test(`exits 2 without querying the registry for a package.json name with ${what}`, () => {
        const result = run([], { packageJson: { name } });
        expect(result.status).toBe(2);
        expect(couldNotRun(result.stdout)).toEqual([message]);
        expect(result.requests).toEqual([]);
      });
    }

    test("exits 2 without querying the registry when the baseline file cannot be read", () => {
      const result = run([], {
        directories: [".github/provenance-baseline.txt"],
      });
      expect(result.status).toBe(2);
      const messages = couldNotRun(result.stdout);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toStartWith(
        "cannot read .github/provenance-baseline.txt: ",
      );
      expect(result.requests).toEqual([]);
    });
  });

  const noName: ReadonlyArray<readonly [string, unknown]> = [
    ["has no name", { version: "1.0.0" }],
    ["is a JSON array", ["pkg-under-test"]],
    ["is a JSON string", "pkg-under-test"],
    ["is JSON null", null],
  ];

  for (const [name, packageJson] of noName) {
    test(`exits 2 with usage when no name is given and package.json ${name}`, () => {
      const result = run([], { packageJson });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "usage: bun scripts/check-provenance.mjs [<package-name> [<baseline-file>]]",
      );
      expect(result.requests).toEqual([]);
    });
  }
});
