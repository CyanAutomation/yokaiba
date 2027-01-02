import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseYamlDocument } from "./helpers/yaml.ts";
import {
  APPROVED_V4_VERSION,
  compareHealthReports,
  isPullRequestEvent,
  isPushEvent,
  selectConfiguredTargetBranch,
  validateAuditReport,
  validateArchitectureReport,
  validateCliSchema,
  validateCliSchemaResult,
  validateCommitIdentity,
  validateHealthReport,
  validatePullRequestEvent,
  validatePushCommitRange,
  validatePushEvent,
} from "../scripts/fallow-evidence-core.ts";
import { captureProcess } from "../scripts/fallow-process.ts";
import { resolveGitCommitPrefix } from "../scripts/fallow-git.ts";
import { runInTemporaryWorktree } from "../scripts/fallow-no-coverage.ts";

const root = new URL("../", import.meta.url);
const readJson = (path: string): Record<string, any> => JSON.parse(readFileSync(new URL(path, root), "utf8")) as Record<string, any>;
const testRequire = createRequire(new URL("../package.json", import.meta.url));

function validateTestAudit(
  raw: string,
  version: string,
  reportSchemaVersion: number,
  exitCode: number,
  base: string,
  head: string,
  options: { readonly expectedCoverage?: "measured" | "none"; readonly requireParseErrorGate?: boolean;
    readonly resolveCommitPrefix?: (prefix: string) => readonly string[] } = {},
) {
  return validateAuditReport(raw, version, reportSchemaVersion, exitCode, base, head, {
    expectedCoverage: options.expectedCoverage,
    requireParseErrorGate: options.requireParseErrorGate,
    resolveCommitPrefix: options.resolveCommitPrefix ?? (prefix => head.toLowerCase().startsWith(prefix.toLowerCase()) ? [head] : []),
  });
}

function auditFixture(version: "3.59.1" | typeof APPROVED_V4_VERSION, head: string, base: string): Record<string, any> {
  const v4 = version === APPROVED_V4_VERSION;
  const report: Record<string, any> = {
    kind: "audit",
    schema_version: v4 ? 1 : 15,
    version,
    command: "audit",
    changed_files_count: 1,
    head_sha: head.slice(0, 7),
    base_ref: base,
    verdict: "pass",
    elapsed_ms: 1,
    summary: v4
      ? {
          dead_code_findings: 0, dead_code_has_errors: false, complexity_findings: 0, duplication_clone_groups: 0,
          invalid_suppression_marker_findings: 0, invalid_threshold_override_findings: 0, total_findings: 0, by_rule: {},
        }
      : { dead_code_issues: 0, dead_code_has_errors: false, complexity_findings: 0, duplication_clone_groups: 0 },
    attribution: {
      gate: "new-only", worsened: "warn", dead_code_introduced: 0, dead_code_inherited: 0,
      complexity_introduced: 0, complexity_inherited: 0, complexity_worsened: 0,
      duplication_introduced: 0, duplication_inherited: 0,
      ...(v4 ? {
        invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 0,
        invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 0,
      } : {}),
      styling_introduced: 0, styling_inherited: 0, duplication_demoted: 0, diff_risk_introduced: 0,
    },
    gate_outcomes: { "audit-verdict": { status: "pass", enforced: true } },
  };
  if (v4) {
    report.protocol_version = 1;
    report.exit_code = 0;
    report.type_aware = { enabled: false, version: null };
    report.summary.invalid_suppression_marker_findings = 0;
    report.summary.invalid_threshold_override_findings = 0;
    report.dead_code = { schema_version: 1, version, total_findings: 0, summary: { total_findings: 0 }, findings: [] };
    report.health = { schema_version: 1, sections: ["complexity"], findings: [], summary: {
      total_findings: 0, severity_critical_count: 0, severity_high_count: 0, severity_moderate_count: 0,
      max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
    } };
    report.duplication = { schema_version: 1, summary: { total_findings: 0 }, findings: [] };
    report.architecture = { schema_version: 1, total_findings: 0, summary: { total_findings: 0 }, findings: [] };
  } else {
    report.dead_code = { schema_version: 13, version, total_issues: 0, summary: { total_issues: 0 } };
    report.complexity = { schema_version: 14, sections: ["complexity"], findings: [], summary: {
      severity_critical_count: 0, severity_high_count: 0, severity_moderate_count: 0,
      max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
    } };
    report.duplication = { schema_version: 10, clone_groups: [], clone_families: [], stats: { clone_groups: 0, clone_families: 0 } };
  }
  return report;
}

test("Fallow 4 is exactly pinned with every platform package integrity and v3 remains separately pinned", () => {
  const packageJson = readJson("package.json");
  const lock = readJson("package-lock.json");
  assert.equal(packageJson.devDependencies.fallow, APPROVED_V4_VERSION);
  assert.equal(packageJson.devDependencies["fallow-v3"], "npm:fallow@3.59.1");
  assert.equal(lock.packages["node_modules/fallow"].version, APPROVED_V4_VERSION);
  assert.match(lock.packages["node_modules/fallow"].integrity, /^sha512-/);
  assert.equal(lock.packages["node_modules/fallow-v3"].version, "3.59.1");
  assert.match(lock.packages["node_modules/fallow-v3"].integrity, /^sha512-/);

  for (const platform of [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64-gnu",
    "linux-arm64-musl",
    "linux-x64-gnu",
    "linux-x64-musl",
    "win32-arm64-msvc",
    "win32-x64-msvc",
  ]) {
    const v4 = lock.packages[`node_modules/@fallow-cli/${platform}`];
    const v3 = lock.packages[`node_modules/fallow-v3/node_modules/@fallow-cli/${platform}`];
    assert.equal(v4.version, APPROVED_V4_VERSION, `${platform} Fallow 4 package version`);
    assert.match(v4.integrity, /^sha512-/, `${platform} Fallow 4 integrity`);
    assert.equal(v3.version, "3.59.1", `${platform} Fallow 3 package version`);
    assert.match(v3.integrity, /^sha512-/, `${platform} Fallow 3 integrity`);
  }
});

test("the existing health, audit, and policy gates remain on v3 while v4 has separate commands", () => {
  const packageJson = readJson("package.json");
  assert.match(packageJson.scripts["fallow:health"], /fallow-v3/);
  assert.match(packageJson.scripts["fallow:health"], /health --report-only/);
  assert.match(packageJson.scripts["fallow:audit"], /fallow-v3/);
  assert.match(packageJson.scripts["fallow:policy"], /fallow-v3/);
  assert.match(packageJson.scripts["fallow:policy"], /dead-code .*--policy-violations/);
  assert.match(packageJson.scripts["fallow:health:v4"], /fallow .*v4-config/);
  assert.match(packageJson.scripts["fallow:audit:v4"], /fallow .*v4-config/);
  assert.match(packageJson.scripts["fallow:audit:v4"], /--fail-on-parse-error/);
  assert.match(packageJson.scripts["fallow:policy:v4"], /fallow architecture/);
  assert.match(packageJson.scripts["fallow:policy:v4"], /--only-rules policy-violation/);
  assert.match(packageJson.scripts["fallow:policy:v4"], /--fail-on-parse-error/);

  const v3Policy = readJson(".github/fallow/policy-config.json");
  const v4Policy = readJson(".github/fallow/policy-v4-config.json");
  assert.equal(v3Policy.minimumVersion, "3.39.0");
  assert.equal(v4Policy.minimumVersion, "4.0.1");
  assert.equal(v3Policy.rules["policy-violation"], "error");
  assert.equal(v4Policy.rules["policy-violation"], "error");
  for (const policy of [v3Policy, v4Policy]) {
    assert.deepEqual(policy.boundaries.zones, [{ name: "worker-runtime", patterns: ["worker/**"] }]);
    assert.deepEqual(policy.rulePacks, [".github/fallow/cloudflare-worker.json"]);
  }
});

test("the v4 config preserves the v3 boundary map and explicit error severities", () => {
  const v3 = readJson(".fallowrc.json");
  const v4 = readJson(".github/fallow/v4-config.json");
  const formerlyErrorRules = [
    "duplicate-export",
    "dynamic-segment-name-conflict",
    "high-cognitive-complexity",
    "high-crap-score",
    "high-cyclomatic-complexity",
    "long-file",
    "misconfigured-dependency-override",
    "route-collision",
    "unresolved-catalog-reference",
    "unresolved-import",
    "unused-class-member",
    "unused-enum-member",
  ];

  assert.equal(v4.minimumVersion, "4.0.1");
  assert.equal(v4.audit.gate, v3.audit.gate);
  assert.equal(v4.audit.worsened, v3.audit.worsened);
  assert.deepEqual(v4.boundaries, v3.boundaries);
  assert.equal(v4.rules["boundary-violation"], "error");
  assert.equal(v4.rules["boundary-coverage"], "error");
  assert.equal(v4.rules["boundary-call-violation"], "error");
  assert.equal(v4.rules["policy-violation"], undefined);
  assert.deepEqual(v4.health, { maxCyclomatic: 20, maxCognitive: 15, maxCrap: 30, maxUnitSize: 60 });
  assert.equal(v4.failOnParseError, undefined, "the v4 migration adds the supported CLI flag without changing config policy");
  assert.equal(v3.failOnParseError, undefined, "the existing v3 gate configuration keeps its legacy parse behavior");
  for (const rule of formerlyErrorRules) assert.equal(v4.rules[rule], "error", `${rule} must keep its v3 error severity`);
});

test("the hosted Fallow evidence step follows coverage and retains validated raw reports for seven days", () => {
  const workflow = parseYamlDocument(readFileSync(new URL("../.github/workflows/validate-reusable.yml", import.meta.url), "utf8")) as Record<string, any>;
  const deployment = parseYamlDocument(readFileSync(new URL("../.github/workflows/deploy-cloudflare.yml", import.meta.url), "utf8")) as Record<string, any>;
  const steps = workflow.jobs.validate.steps as Array<Record<string, any>>;
  const coverageIndex = steps.findIndex(step => step.run === "npm run test:coverage");
  const healthIndex = steps.findIndex(step => step.name === "Report TypeScript health with coverage");
  const evidenceIndex = steps.findIndex(step => step.name === "Validate Fallow 4 evidence");
  const upload = steps.find(step => String(step.uses).startsWith("actions/upload-artifact@"));

  assert.ok(healthIndex > coverageIndex);
  assert.equal(steps[healthIndex]?.run, "npm run fallow:health -- --coverage coverage/coverage-final.json");
  assert.ok(evidenceIndex > healthIndex);
  assert.equal(steps[evidenceIndex]?.run, "npm run fallow:evidence");
  assert.equal(steps[evidenceIndex]?.if, "${{ always() && steps.coverage.outcome == 'success' }}", "shared evidence runs for the main push after coverage succeeds");
  assert.equal(steps[evidenceIndex]?.env?.TARGET_BRANCH, "${{ github.base_ref || 'main' }}");
  assert.deepEqual(deployment.on.push.branches, ["main"]);
  assert.equal(deployment.jobs.validate.uses, "./.github/workflows/validate-reusable.yml");
  assert.ok(upload, "raw Fallow evidence must be uploaded even when validation fails");
  assert.match(String(upload.uses), /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(upload.if, "always()");
  assert.equal(upload.with?.["retention-days"], 7);
  assert.equal(upload.with?.["if-no-files-found"], "error");
});

test("Fallow schema validation requires the exact version, schema, and commands", () => {
  const schema = {
    schema_version: 2,
    version: APPROVED_V4_VERSION,
    commands: [{ name: "health", options: [] }, { name: "audit", options: [] }, { name: "architecture", options: [] }],
    global_options: [{ id: "fail_on_parse_error", long: "--fail-on-parse-error", command_support: { default: { status: "supported" }, commands: [] } }],
  };
  assert.deepEqual(validateCliSchema(JSON.stringify(schema), APPROVED_V4_VERSION, 2), {
    version: APPROVED_V4_VERSION, schemaVersion: 2, supportsFailOnParseError: true,
  });
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, version: "4.0.1" }), APPROVED_V4_VERSION, 2), /version/);
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, schema_version: 1 }), APPROVED_V4_VERSION, 2), /schema/);
  assert.throws(() => validateCliSchema("{", APPROVED_V4_VERSION, 2), /JSON/);
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, commands: [{ name: "health" }] }), APPROVED_V4_VERSION, 2), /audit/);
  assert.throws(() => validateCliSchemaResult("not-json", 2, APPROVED_V4_VERSION, 2), /CLI schema command exited 2/);
  assert.deepEqual(validateCliSchemaResult(JSON.stringify(schema), 0, APPROVED_V4_VERSION, 2), {
    version: APPROVED_V4_VERSION, schemaVersion: 2, supportsFailOnParseError: true,
  });
});

test("actual captured v3 and v4 CLI schemas drive parse-gate support and accept genuinely empty audit sections", () => {
  const repository = mkdtempSync(join(tmpdir(), "fallow-empty-audit-test-"));
  try {
    assert.equal(captureProcess("git", ["init", "--quiet"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.name", "Fallow Test"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.email", "fallow-test@example.invalid"], { cwd: repository }).exitCode, 0);
    writeFileSync(join(repository, "index.ts"), "export const fixture = true;\n");
    assert.equal(captureProcess("git", ["add", "index.ts"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["commit", "--quiet", "-m", "fixture"], { cwd: repository }).exitCode, 0);
    const head = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    const tools = [
      { version: "3.59.1", cli: testRequire.resolve("fallow-v3/bin/fallow"), schemaVersion: 1, reportSchemaVersion: 15 },
      { version: APPROVED_V4_VERSION, cli: testRequire.resolve("fallow/bin/fallow"), schemaVersion: 2, reportSchemaVersion: 1 },
    ] as const;

    for (const tool of tools) {
      const schemaRun = captureProcess(process.execPath, [tool.cli, "schema", "--cli-reference"], { cwd: repository });
      const schema = validateCliSchemaResult(schemaRun.stdout, schemaRun.exitCode, tool.version, tool.schemaVersion);
      assert.equal(schema.supportsFailOnParseError, true, `${tool.version} actual CLI schema supports the parse-error gate`);

      const parseGateArgs = tool.version === APPROVED_V4_VERSION ? ["--fail-on-parse-error"] : [];
      const auditRun = captureProcess(process.execPath, [
        tool.cli, "audit", "--base", head, "--format", "json", "--quiet", ...parseGateArgs,
      ], { cwd: repository });
      const audit = JSON.parse(auditRun.stdout) as Record<string, any>;
      assert.equal(audit.changed_files_count, 0, `${tool.version} actual CLI report has a genuinely empty changed-file scope`);
      assert.equal(audit.dead_code, undefined, "zero changed files legitimately omit analysis sections");
      const evidence = validateAuditReport(auditRun.stdout, tool.version, tool.reportSchemaVersion, auditRun.exitCode, head, head, {
        resolveCommitPrefix: prefix => resolveGitCommitPrefix(prefix, repository),
        requireParseErrorGate: tool.version === APPROVED_V4_VERSION && schema.supportsFailOnParseError,
      });
      assert.equal(evidence.verdict, "pass");
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("health report validation rejects missing, malformed, and mismatched version or exit evidence", () => {
  const health = {
    kind: "health",
    schema_version: 1,
    version: APPROVED_V4_VERSION,
    exit_code: 0,
    findings: [{ severity: "warn", rule: "fixture-rule", location: { path: "fixture.ts" } }],
    sections: ["complexity"],
    summary: {
      total_findings: 1,
      severity_critical_count: 0,
      severity_high_count: 0,
      severity_moderate_count: 1,
      max_cyclomatic_threshold: 20,
      max_cognitive_threshold: 15,
      max_crap_threshold: 30,
      max_unit_size_threshold: 60,
    },
    gate_outcomes: { "health-findings": { status: "pass", enforced: false } },
  };
  assert.equal(validateHealthReport(JSON.stringify(health), APPROVED_V4_VERSION, 1, 0).findings, 1);
  assert.throws(() => validateHealthReport("", APPROVED_V4_VERSION, 1, 0), /missing|JSON/i);
  assert.throws(() => validateHealthReport("[]", APPROVED_V4_VERSION, 1, 0), /object/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, version: "3.59.1" }), APPROVED_V4_VERSION, 1, 0), /version/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, schema_version: 0 }), APPROVED_V4_VERSION, 1, 0), /schema/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, exit_code: 1 }), APPROVED_V4_VERSION, 1, 0), /exit/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, exit_code: undefined }), APPROVED_V4_VERSION, 1, 0), /exit code is missing/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, summary: undefined }), APPROVED_V4_VERSION, 1, 0), /summary/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, summary: { ...health.summary, severity_high_count: undefined } }), APPROVED_V4_VERSION, 1, 0), /severity_high_count/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, summary: { ...health.summary, severity_moderate_count: 0 } }), APPROVED_V4_VERSION, 1, 0), /severity|count/i);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, workspace_diagnostics: [{
    path: ".", kind: "workspace-scan-warning", message: "analysis was incomplete", severity: "warning", degrades_analysis: true,
  }] }), APPROVED_V4_VERSION, 1, 0), /degrad|incomplete/i);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, workspace_diagnostics: [{ kind: "workspace-scan-warning" }] }), APPROVED_V4_VERSION, 1, 0), /diagnostic/i);
});

test("health parity records captured deltas and rejects weakened thresholds or severity counts", () => {
  const v3 = validateHealthReport(JSON.stringify({
    kind: "health", schema_version: 14, version: "3.59.1", findings: [
      { severity: "high", rule: "high-one", location: { path: "one.ts" } },
      { severity: "moderate", rule: "moderate-one", location: { path: "one.ts" } },
    ],
    sections: ["complexity"],
    summary: { max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
      severity_critical_count: 0, severity_high_count: 1, severity_moderate_count: 1 },
    gate_outcomes: { "health-findings": { status: "fail", enforced: false } },
  }), "3.59.1", 14, 0);
  const v4 = validateHealthReport(JSON.stringify({
    kind: "health", schema_version: 1, version: APPROVED_V4_VERSION, exit_code: 0, findings: [
      { severity: "warn", rule: "rule-one", location: { path: "one.ts" } },
      { severity: "warn", rule: "rule-two", location: { path: "two.ts" } },
      { severity: "warn", rule: "rule-three", location: { path: "three.ts" } },
    ],
    sections: ["complexity"],
    summary: { total_findings: 3, max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
      severity_critical_count: 0, severity_high_count: 2, severity_moderate_count: 1 },
    gate_outcomes: { "health-findings": { status: "pass", enforced: false } },
  }), APPROVED_V4_VERSION, 1, 0);

  assert.deepEqual(compareHealthReports(v3, v4), {
    parity: false,
    v3: { findings: 2, critical: 0, high: 1, moderate: 1 },
    v4: { findings: 3, critical: 0, high: 2, moderate: 1 },
    thresholds: { equal: true, v3: [20, 15, 30, 60], v4: [20, 15, 30, 60] },
  });
  assert.throws(() => compareHealthReports(v3, { ...v4, thresholds: [21, 15, 30, 60] }), /threshold/i);
  assert.throws(() => compareHealthReports(v3, { ...v4, findings: 1, high: 0, critical: 0, moderate: 1 }), /degrad|severity/i);
  assert.throws(() => compareHealthReports(v3, { ...v4, critical: 1, high: 0 }), /degrad|severity/i);
});

test("audit evidence validates exact base, commit identity, process exit, verdict, and actual attribution counts", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const report = auditFixture(APPROVED_V4_VERSION, head, base);
  report.verdict = "warn";
  report.gate_outcomes["audit-verdict"].status = "warn";
  report.attribution = {
      gate: "new-only", worsened: "warn", dead_code_introduced: 2, dead_code_inherited: 3,
      complexity_introduced: 4, complexity_inherited: 5, complexity_worsened: 6,
      duplication_introduced: 7, duplication_inherited: 8,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 1,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 2,
      styling_introduced: 1, styling_inherited: 2, duplication_demoted: 0, diff_risk_introduced: 1,
  };
  assert.deepEqual(validateTestAudit(JSON.stringify(report), APPROVED_V4_VERSION, 1, 0, base, head), {
    verdict: "warn", exitCode: 0, introduced: 15, inherited: 21, worsened: 6,
    byCategory: {
      dead_code_introduced: 2, dead_code_inherited: 3, complexity_introduced: 4, complexity_inherited: 5,
      complexity_worsened: 6, duplication_introduced: 7, duplication_inherited: 8,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 1,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 2,
      styling_introduced: 1, styling_inherited: 2, duplication_demoted: 0, diff_risk_introduced: 1,
    },
  });
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, base_ref: "c".repeat(40) }), APPROVED_V4_VERSION, 1, 0, base, head), /base/);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, head_sha: "d".repeat(7) }), APPROVED_V4_VERSION, 1, 0, base, head), /head|commit/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, exit_code: 1 }), APPROVED_V4_VERSION, 1, 0, base, head), /exit/);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, verdict: "fail" }), APPROVED_V4_VERSION, 1, 0, base, head), /verdict|exit/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, attribution: { ...report.attribution, complexity_worsened: undefined } }), APPROVED_V4_VERSION, 1, 0, base, head), /worsened|attribution/i);
  assert.throws(() => validateTestAudit(JSON.stringify(report), APPROVED_V4_VERSION, 1, 0, base, head, {
    resolveCommitPrefix: () => [head, `${head.slice(0, -1)}b`],
  }), /unique|ambiguous/i);
});

test("legacy Fallow 3 audit evidence validates its versioned attribution fields without changing their gate", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const report = auditFixture("3.59.1", head, base);
  report.verdict = "warn";
  report.gate_outcomes["audit-verdict"].status = "warn";
  report.attribution = {
      gate: "new-only", worsened: "warn", dead_code_introduced: 0, dead_code_inherited: 2,
      complexity_introduced: 3, complexity_inherited: 4, complexity_worsened: 5,
      duplication_introduced: 6, duplication_inherited: 7, styling_introduced: 8, styling_inherited: 9,
      duplication_demoted: 0, diff_risk_introduced: 1,
  };
  assert.deepEqual(validateTestAudit(JSON.stringify(report), "3.59.1", 15, 0, base, head), {
    verdict: "warn", exitCode: 0, introduced: 18, inherited: 22, worsened: 5,
    byCategory: {
      dead_code_introduced: 0, dead_code_inherited: 2, complexity_introduced: 3, complexity_inherited: 4,
      complexity_worsened: 5, duplication_introduced: 6, duplication_inherited: 7,
      styling_introduced: 8, styling_inherited: 9, duplication_demoted: 0, diff_risk_introduced: 1,
    },
  });
  assert.throws(() => validateTestAudit(JSON.stringify({
    ...report,
    attribution: { ...report.attribution, complexity_worsened: undefined },
  }), "3.59.1", 15, 0, base, head), /complexity_worsened/);
});

test("audit report validation rejects missing full sections and count fields but accepts a zero-change report", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const report = auditFixture(APPROVED_V4_VERSION, head, base);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, summary: { ...report.summary, total_findings: undefined } }), APPROVED_V4_VERSION, 1, 0, base, head), /total_findings/);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, type_aware: undefined }), APPROVED_V4_VERSION, 1, 0, base, head), /type_aware/);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, health: undefined }), APPROVED_V4_VERSION, 1, 0, base, head), /health|section/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: null }), APPROVED_V4_VERSION, 1, 0, base, head), /diagnostic/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: [{ path: ".", kind: "source-parse-degraded", message: "parse failed", severity: "warn", degrades_analysis: true }] }), APPROVED_V4_VERSION, 1, 0, base, head), /degrad|parse/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: [{ path: ".", kind: "workspace-scan", message: "analysis failed", severity: "error", degrades_analysis: false }] }), APPROVED_V4_VERSION, 1, 0, base, head), /degrad|failed analysis/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: [{ path: ".", kind: "workspace-scan", message: "invalid metadata", severity: 1 }] }), APPROVED_V4_VERSION, 1, 0, base, head), /severity must be a string/i);
  assert.equal(validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: [{ path: ".", kind: "workspace-scan-warning", message: "informational", severity: "warning", degrades_analysis: false }] }), APPROVED_V4_VERSION, 1, 0, base, head).verdict, "pass");
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, workspace_diagnostics: [{ kind: "warning" }] }), APPROVED_V4_VERSION, 1, 0, base, head), /diagnostic/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, health: { ...report.health, summary: { ...report.health.summary, severity_high_count: undefined } } }), APPROVED_V4_VERSION, 1, 0, base, head), /severity_high_count/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, summary: { ...report.summary, complexity_findings: undefined } }), APPROVED_V4_VERSION, 1, 0, base, head), /complexity_findings/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...report, type_aware: { enabled: true, version: " " } }), APPROVED_V4_VERSION, 1, 0, base, head), /type-aware analysis/i);

  const parseGate = auditFixture(APPROVED_V4_VERSION, head, base);
  parseGate.gate_outcomes["parse-error"] = { status: "pass", enforced: true };
  assert.equal(validateTestAudit(JSON.stringify(parseGate), APPROVED_V4_VERSION, 1, 0, base, head, { requireParseErrorGate: true }).verdict, "pass");
  assert.equal(validateTestAudit(JSON.stringify(auditFixture(APPROVED_V4_VERSION, head, base)), APPROVED_V4_VERSION, 1, 0, base, head, { requireParseErrorGate: true }).verdict, "pass", "clean CLI output may omit a parse gate with no parse diagnostics");
  const failedParseGate = auditFixture(APPROVED_V4_VERSION, head, base);
  failedParseGate.gate_outcomes["parse-error"] = { status: "fail", enforced: true };
  failedParseGate.verdict = "fail";
  failedParseGate.exit_code = 1;
  failedParseGate.gate_outcomes["audit-verdict"].status = "fail";
  assert.throws(() => validateTestAudit(JSON.stringify(failedParseGate), APPROVED_V4_VERSION, 1, 1, base, head, { requireParseErrorGate: true }), /parse-error gate failed/i);
  assert.equal(validateTestAudit(JSON.stringify(auditFixture("3.59.1", head, base)), "3.59.1", 15, 0, base, head).verdict, "pass", "v3 does not acquire a new parse-error gate");

  const empty = auditFixture(APPROVED_V4_VERSION, head, base);
  empty.changed_files_count = 0;
  empty.verdict = "pass";
  empty.attribution = { ...empty.attribution, dead_code_introduced: 0, dead_code_inherited: 0 };
  delete empty.dead_code;
  delete empty.health;
  delete empty.duplication;
  delete empty.architecture;
  empty.summary = {
    dead_code_findings: 0, dead_code_has_errors: false, complexity_findings: 0, duplication_clone_groups: 0,
    invalid_suppression_marker_findings: 0, invalid_threshold_override_findings: 0, total_findings: 0, by_rule: {},
  };
  assert.equal(validateTestAudit(JSON.stringify(empty), APPROVED_V4_VERSION, 1, 0, base, head).verdict, "pass");
});

test("policy evidence requires the actual enforced architecture verdict and counts", () => {
  const policy = {
    kind: "architecture", schema_version: 1, version: APPROVED_V4_VERSION, exit_code: 0, total_findings: 0, findings: [],
    summary: { total_findings: 0, policy_violations: 0 },
    gate_outcomes: { "error-severity-findings": { status: "pass", enforced: true } },
  };
  assert.deepEqual(validateArchitectureReport(JSON.stringify(policy), APPROVED_V4_VERSION, 1, 0), {
    exitCode: 0, findings: 0, policyViolations: 0,
  });
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, version: "3.59.1" }), APPROVED_V4_VERSION, 1, 0), /version/);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, gate_outcomes: {} }), APPROVED_V4_VERSION, 1, 0), /gate outcome/i);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, exit_code: 1 }), APPROVED_V4_VERSION, 1, 0), /exit/);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, findings: undefined }), APPROVED_V4_VERSION, 1, 0), /findings/);
  assert.equal(validateArchitectureReport(JSON.stringify({ ...policy, gate_outcomes: {
    "error-severity-findings": { status: "pass", enforced: true }, "parse-error": { status: "pass", enforced: true },
  } }), APPROVED_V4_VERSION, 1, 0, true).policyViolations, 0);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, exit_code: 1, total_findings: 1,
    findings: [{ rule: "source-parse-degraded", severity: "warning", degrades_analysis: true }],
    summary: { total_findings: 1, policy_violations: 0 },
    gate_outcomes: { "error-severity-findings": { status: "pass", enforced: true }, "parse-error": { status: "fail", enforced: true } },
  }), APPROVED_V4_VERSION, 1, 1, true), /degrad|parse-error gate/i);
});

test("audit evidence distinguishes real coverage input from an audit with coverage unavailable", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const measured = auditFixture(APPROVED_V4_VERSION, head, base);
  measured.health.summary.istanbul_matched = 10;
  measured.health.summary.istanbul_total = 12;
  const noCoverage = auditFixture(APPROVED_V4_VERSION, head, base);
  assert.equal(validateTestAudit(JSON.stringify(measured), APPROVED_V4_VERSION, 1, 0, base, head, { expectedCoverage: "measured" }).verdict, "pass");
  assert.equal(validateTestAudit(JSON.stringify(noCoverage), APPROVED_V4_VERSION, 1, 0, base, head, { expectedCoverage: "none" }).verdict, "pass");
  assert.throws(() => validateTestAudit(JSON.stringify(noCoverage), APPROVED_V4_VERSION, 1, 0, base, head, { expectedCoverage: "measured" }), /Istanbul matches|measured coverage/i);
  assert.throws(() => validateTestAudit(JSON.stringify({ ...measured, exit_code: undefined }), APPROVED_V4_VERSION, 1, 0, base, head), /exit code is missing/);
  assert.throws(() => validateTestAudit(JSON.stringify(measured), APPROVED_V4_VERSION, 1, 0, base, head, { expectedCoverage: "none" }), /unexpectedly contains measured coverage/i);
});

test("commit identity requires exact commits and one unique merge base", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const mergeBase = "c".repeat(40);
  assert.deepEqual(validateCommitIdentity({ head, base, mergeBases: [mergeBase], expectedHead: head, expectedBase: base, expectedMergeBase: mergeBase }), {
    head, base, mergeBase,
  });
  assert.throws(() => validateCommitIdentity({ head, base, mergeBases: [], expectedHead: head, expectedBase: base }), /merge base/i);
  assert.throws(() => validateCommitIdentity({ head, base, mergeBases: [base, "c".repeat(40)], expectedHead: head, expectedBase: base }), /unique/i);
  assert.throws(() => validateCommitIdentity({ head, base, mergeBases: [base], expectedHead: "d".repeat(40), expectedBase: base }), /head/i);
  assert.throws(() => validateCommitIdentity({ head, base, mergeBases: [mergeBase], expectedHead: head, expectedBase: base, expectedMergeBase: "d".repeat(40) }), /merge base/i);
});

test("pull request events require full base and head identities tied to the exact workflow checkout", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const event = JSON.stringify({ pull_request: { head: { sha: head }, base: { sha: base, ref: "main" } } });
  assert.deepEqual(validatePullRequestEvent(event, "main", head, head), { targetBranch: "main", head, base });
  assert.throws(() => validatePullRequestEvent(event, "release", head, head), /target branch/);
  assert.throws(() => validatePullRequestEvent(event, "main", "c".repeat(40), head), /GITHUB_SHA/);
  assert.throws(() => validatePullRequestEvent(JSON.stringify({ pull_request: { head: { sha: "abc" }, base: { sha: base, ref: "main" } } }), "main", head, head), /full commit SHA/);
  assert.throws(() => validatePullRequestEvent("{", "main", head, head), /malformed JSON/);
  assert.equal(isPullRequestEvent(JSON.stringify({ ref: "refs/heads/main" }), "push"), false);
  assert.equal(isPullRequestEvent(event, "workflow_call"), true);
  assert.equal(isPullRequestEvent(JSON.stringify({}), "pull_request"), true);
});

test("main push events use exact before and after commits and reject incomplete event identities", () => {
  const before = "b".repeat(40);
  const after = "a".repeat(40);
  const event = JSON.stringify({ ref: "refs/heads/main", before, after, deleted: false });
  assert.equal(isPushEvent(event, "push"), true);
  assert.equal(isPushEvent(event, "workflow_call"), true);
  assert.equal(isPushEvent(JSON.stringify({ ref: "refs/heads/main", before }), "workflow_call"), true, "partial push payloads with a push ref must fail validation, not use explicit-target fallback");
  assert.equal(isPushEvent(JSON.stringify({ before }), "push"), true, "an explicitly named push event must fail validation when its ref is missing");
  assert.equal(isPushEvent(JSON.stringify({ before, after }), "workflow_dispatch"), false, "commit fields without a push ref must not classify a generic event as a push");
  assert.equal(isPushEvent(JSON.stringify({ ref: "refs/heads/main" }), "workflow_dispatch"), false);
  assert.deepEqual(validatePushEvent(event, "main", after, after), { targetBranch: "main", before, after });
  assert.throws(() => validatePushEvent(event, "release", after, after), /target branch/i);
  assert.throws(() => validatePushEvent(event, "main", "c".repeat(40), after), /GITHUB_SHA/i);
  assert.throws(() => validatePushEvent(event, "main", after, "c".repeat(40)), /after.*checkout|HEAD/i);
  assert.throws(() => validatePushEvent(JSON.stringify({ ref: "refs/tags/main", before, after }), "main", after, after), /branch ref/i);
  assert.throws(() => validatePushEvent(JSON.stringify({ ref: "refs/heads/main", before: "0".repeat(40), after }), "main", after, after), /before.*zero|all-zero/i);
  assert.throws(() => validatePushEvent(JSON.stringify({ ref: "refs/heads/main", after }), "main", after, after), /before/i);
  assert.throws(() => validatePushEvent(JSON.stringify({ ref: "refs/heads/main", before, after: "0".repeat(40) }), "main", after, after), /after.*zero|deleted/i);
  assert.throws(() => validatePushEvent(JSON.stringify({ ref: "refs/heads/main", before, after, deleted: true }), "main", after, after), /deleted/i);
  assert.throws(() => validatePushEvent("{", "main", after, after), /malformed JSON/i);
  assert.equal(selectConfiguredTargetBranch(undefined, "", "main"), "main", "an empty GITHUB_BASE_REF must not shadow TARGET_BRANCH");
  assert.equal(selectConfiguredTargetBranch("main", "release", "other"), "main");
  assert.equal(selectConfiguredTargetBranch(undefined, "  ", undefined), undefined);
});

test("push comparison accepts an exact ancestor base and rejects missing or non-ancestor history", () => {
  const before = "b".repeat(40);
  const after = "a".repeat(40);
  assert.deepEqual(validatePushCommitRange({ before, after, mergeBases: [before], expectedAfter: after }), { before, after });
  assert.throws(() => validatePushCommitRange({ before: "0".repeat(40), after, mergeBases: [], expectedAfter: after }), /before.*zero|all-zero/i);
  assert.throws(() => validatePushCommitRange({ before, after, mergeBases: [], expectedAfter: after }), /unique merge base/i);
  assert.throws(() => validatePushCommitRange({ before, after, mergeBases: ["c".repeat(40)], expectedAfter: after }), /expected.*before|ancestor/i);
  assert.throws(() => validatePushCommitRange({ before, after, mergeBases: [before], expectedAfter: "c".repeat(40) }), /after.*checked out|expected head/i);
});

test("push comparison derives its exact ancestor from real Git history", () => {
  const repository = mkdtempSync(join(tmpdir(), "fallow-push-history-test-"));
  try {
    assert.equal(captureProcess("git", ["init", "--quiet"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.name", "Fallow Test"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.email", "fallow-test@example.invalid"], { cwd: repository }).exitCode, 0);
    writeFileSync(join(repository, "README.md"), "before\n");
    assert.equal(captureProcess("git", ["add", "README.md"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["commit", "--quiet", "-m", "before"], { cwd: repository }).exitCode, 0);
    const before = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    writeFileSync(join(repository, "README.md"), "after\n");
    assert.equal(captureProcess("git", ["commit", "--quiet", "-am", "after"], { cwd: repository }).exitCode, 0);
    const after = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    const mergeBases = captureProcess("git", ["merge-base", "--all", after, before], { cwd: repository }).stdout.trim().split(/\r?\n/);
    assert.deepEqual(validatePushCommitRange({ before, after, mergeBases, expectedAfter: after }), { before, after });

    assert.equal(captureProcess("git", ["branch", "-M", "main"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["checkout", "--quiet", "-b", "feature", before], { cwd: repository }).exitCode, 0);
    writeFileSync(join(repository, "FEATURE.md"), "merged feature\n");
    assert.equal(captureProcess("git", ["add", "FEATURE.md"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["commit", "--quiet", "-m", "feature"], { cwd: repository }).exitCode, 0);
    const sideAfter = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    assert.equal(captureProcess("git", ["checkout", "--quiet", "main"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["merge", "--quiet", "--no-edit", "--no-ff", "feature"], { cwd: repository }).exitCode, 0);
    const mergedAfter = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    const mergedBases = captureProcess("git", ["merge-base", "--all", mergedAfter, after], { cwd: repository }).stdout.trim().split(/\r?\n/);
    assert.deepEqual(validatePushCommitRange({ before: after, after: mergedAfter, mergeBases: mergedBases, expectedAfter: mergedAfter }), { before: after, after: mergedAfter });

    const divergentMergeBases = captureProcess("git", ["merge-base", "--all", sideAfter, after], { cwd: repository }).stdout.trim().split(/\r?\n/);
    assert.throws(() => validatePushCommitRange({ before: after, after: sideAfter, mergeBases: divergentMergeBases, expectedAfter: sideAfter }), /not an ancestor/i);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("captured subprocess results retain stdout, stderr, and the real exit code", () => {
  const success = captureProcess(process.execPath, ["-e", "process.stdout.write('raw');process.stderr.write('diagnostic')"]);
  assert.deepEqual(success, { stdout: "raw", stderr: "diagnostic", exitCode: 0 });
  const rejected = captureProcess(process.execPath, ["-e", "process.stdout.write('{\"verdict\":\"fail\"}');process.exitCode=1"]);
  assert.deepEqual(rejected, { stdout: "{\"verdict\":\"fail\"}", stderr: "", exitCode: 1 });
  assert.throws(() => captureProcess("/missing/fallow-cli", []), /ENOENT/);
});

test("no-coverage worktree audit leaves the original coverage file intact", () => {
  const repository = mkdtempSync(join(tmpdir(), "fallow-worktree-test-"));
  try {
    assert.equal(captureProcess("git", ["init", "--quiet"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.name", "Fallow Test"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["config", "user.email", "fallow-test@example.invalid"], { cwd: repository }).exitCode, 0);
    writeFileSync(join(repository, "README.md"), "fixture\n");
    mkdirSync(join(repository, "node_modules"));
    writeFileSync(join(repository, "node_modules", "package.json"), '{"fixture":true}\n');
    assert.equal(captureProcess("git", ["add", "README.md"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["commit", "--quiet", "-m", "fixture"], { cwd: repository }).exitCode, 0);
    const head = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    mkdirSync(join(repository, "coverage"));
    const coverage = join(repository, "coverage", "coverage-final.json");
    writeFileSync(coverage, "{}\n");

    const audit = runInTemporaryWorktree(repository, head, worktree => ({
      stdout: JSON.stringify({
        coverageExists: existsSync(join(worktree, "coverage", "coverage-final.json")),
        installedPackagesVisible: existsSync(join(worktree, "node_modules", "package.json")),
      }),
      stderr: "",
      exitCode: 0,
    }));

    assert.deepEqual(audit, { stdout: '{"coverageExists":false,"installedPackagesVisible":true}', stderr: "", exitCode: 0 });
    assert.equal(existsSync(coverage), true);
    assert.equal(existsSync(join(repository, "node_modules", "package.json")), true);
    const worktrees = captureProcess("git", ["worktree", "list", "--porcelain"], { cwd: repository }).stdout;
    assert.equal(worktrees.split("\n").filter(line => line.startsWith("worktree ")).length, 1);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});
