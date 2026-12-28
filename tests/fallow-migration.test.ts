import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseYamlDocument } from "./helpers/yaml.ts";
import {
  compareHealthReports,
  isPullRequestEvent,
  validateAuditReport,
  validateArchitectureReport,
  validateCliSchema,
  validateCliSchemaResult,
  validateCommitIdentity,
  validateHealthReport,
  validatePullRequestEvent,
} from "../scripts/fallow-evidence-core.ts";
import { captureProcess } from "../scripts/fallow-process.ts";
import { runInTemporaryWorktree } from "../scripts/fallow-no-coverage.ts";

const root = new URL("../", import.meta.url);
const readJson = (path: string): Record<string, any> => JSON.parse(readFileSync(new URL(path, root), "utf8")) as Record<string, any>;

test("Fallow 4 is exactly pinned with every platform package integrity and v3 remains separately pinned", () => {
  const packageJson = readJson("package.json");
  const lock = readJson("package-lock.json");
  assert.equal(packageJson.devDependencies.fallow, "4.0.1");
  assert.equal(packageJson.devDependencies["fallow-v3"], "npm:fallow@3.59.1");
  assert.equal(lock.packages["node_modules/fallow"].version, "4.0.1");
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
    assert.equal(v4.version, "4.0.1", `${platform} Fallow 4 package version`);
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
  assert.match(packageJson.scripts["fallow:policy:v4"], /fallow architecture/);
  assert.match(packageJson.scripts["fallow:policy:v4"], /--only-rules policy-violation/);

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
  for (const rule of formerlyErrorRules) assert.equal(v4.rules[rule], "error", `${rule} must keep its v3 error severity`);
});

test("the hosted Fallow evidence step follows coverage and retains validated raw reports for seven days", () => {
  const workflow = parseYamlDocument(readFileSync(new URL("../.github/workflows/validate-reusable.yml", import.meta.url), "utf8")) as Record<string, any>;
  const steps = workflow.jobs.validate.steps as Array<Record<string, any>>;
  const coverageIndex = steps.findIndex(step => step.run === "npm run test:coverage");
  const healthIndex = steps.findIndex(step => step.name === "Report TypeScript health with coverage");
  const evidenceIndex = steps.findIndex(step => step.name === "Validate Fallow 4 evidence");
  const upload = steps.find(step => String(step.uses).startsWith("actions/upload-artifact@"));

  assert.ok(healthIndex > coverageIndex);
  assert.equal(steps[healthIndex]?.run, "npm run fallow:health -- --coverage coverage/coverage-final.json");
  assert.ok(evidenceIndex > healthIndex);
  assert.equal(steps[evidenceIndex]?.run, "npm run fallow:evidence");
  assert.equal(steps[evidenceIndex]?.env?.TARGET_BRANCH, "${{ github.base_ref || 'main' }}");
  assert.ok(upload, "raw Fallow evidence must be uploaded even when validation fails");
  assert.match(String(upload.uses), /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(upload.if, "always()");
  assert.equal(upload.with?.["retention-days"], 7);
  assert.equal(upload.with?.["if-no-files-found"], "error");
});

test("Fallow schema validation requires the exact version, schema, and commands", () => {
  const schema = { schema_version: 2, version: "4.0.1", commands: [{ name: "health" }, { name: "audit" }, { name: "architecture" }] };
  assert.deepEqual(validateCliSchema(JSON.stringify(schema), "4.0.1", 2), { version: "4.0.1", schemaVersion: 2 });
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, version: "4.0.0" }), "4.0.1", 2), /version/);
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, schema_version: 1 }), "4.0.1", 2), /schema/);
  assert.throws(() => validateCliSchema("{", "4.0.1", 2), /JSON/);
  assert.throws(() => validateCliSchema(JSON.stringify({ ...schema, commands: [{ name: "health" }] }), "4.0.1", 2), /audit/);
  assert.throws(() => validateCliSchemaResult("not-json", 2, "4.0.1", 2), /CLI schema command exited 2/);
  assert.deepEqual(validateCliSchemaResult(JSON.stringify(schema), 0, "4.0.1", 2), { version: "4.0.1", schemaVersion: 2 });
});

test("health report validation rejects missing, malformed, and mismatched version or exit evidence", () => {
  const health = {
    kind: "health",
    schema_version: 1,
    version: "4.0.1",
    exit_code: 0,
    findings: [{ severity: "warn" }],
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
  assert.equal(validateHealthReport(JSON.stringify(health), "4.0.1", 1, 0).findings, 1);
  assert.throws(() => validateHealthReport("", "4.0.1", 1, 0), /missing|JSON/i);
  assert.throws(() => validateHealthReport("[]", "4.0.1", 1, 0), /object/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, version: "3.59.1" }), "4.0.1", 1, 0), /version/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, schema_version: 0 }), "4.0.1", 1, 0), /schema/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, exit_code: 1 }), "4.0.1", 1, 0), /exit/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, exit_code: undefined }), "4.0.1", 1, 0), /exit code is missing/);
  assert.throws(() => validateHealthReport(JSON.stringify({ ...health, summary: undefined }), "4.0.1", 1, 0), /summary/);
});

test("health parity records captured deltas and rejects weakened thresholds or severity counts", () => {
  const v3 = validateHealthReport(JSON.stringify({
    kind: "health", schema_version: 14, version: "3.59.1", findings: [{ severity: "high" }, { severity: "moderate" }],
    summary: { max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
      severity_critical_count: 0, severity_high_count: 1, severity_moderate_count: 1 },
    gate_outcomes: { "health-findings": { status: "fail", enforced: false } },
  }), "3.59.1", 14, 0);
  const v4 = validateHealthReport(JSON.stringify({
    kind: "health", schema_version: 1, version: "4.0.1", exit_code: 0, findings: [{ severity: "warn" }, { severity: "warn" }, { severity: "warn" }],
    summary: { total_findings: 3, max_cyclomatic_threshold: 20, max_cognitive_threshold: 15, max_crap_threshold: 30, max_unit_size_threshold: 60,
      severity_critical_count: 0, severity_high_count: 2, severity_moderate_count: 1 },
    gate_outcomes: { "health-findings": { status: "pass", enforced: false } },
  }), "4.0.1", 1, 0);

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
  const report = {
    kind: "audit", schema_version: 1, protocol_version: 1, version: "4.0.1", head_sha: head.slice(0, 7), base_ref: base,
    verdict: "warn", exit_code: 0,
    attribution: {
      gate: "new-only", worsened: "warn", dead_code_introduced: 2, dead_code_inherited: 3,
      complexity_introduced: 4, complexity_inherited: 5, complexity_worsened: 6,
      duplication_introduced: 7, duplication_inherited: 8,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 1,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 2,
      styling_introduced: 1, styling_inherited: 2, duplication_demoted: 0, diff_risk_introduced: 1,
    },
    gate_outcomes: { "audit-verdict": { status: "warn", enforced: true } },
  };
  assert.deepEqual(validateAuditReport(JSON.stringify(report), "4.0.1", 1, 0, base, head), {
    verdict: "warn", exitCode: 0, introduced: 15, inherited: 21, worsened: 6,
    byCategory: {
      dead_code_introduced: 2, dead_code_inherited: 3, complexity_introduced: 4, complexity_inherited: 5,
      complexity_worsened: 6, duplication_introduced: 7, duplication_inherited: 8,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 1,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 2,
      styling_introduced: 1, styling_inherited: 2, duplication_demoted: 0, diff_risk_introduced: 1,
    },
  });
  assert.throws(() => validateAuditReport(JSON.stringify({ ...report, base_ref: "c".repeat(40) }), "4.0.1", 1, 0, base, head), /base/);
  assert.throws(() => validateAuditReport(JSON.stringify({ ...report, head_sha: "d".repeat(7) }), "4.0.1", 1, 0, base, head), /head|commit/i);
  assert.throws(() => validateAuditReport(JSON.stringify({ ...report, exit_code: 1 }), "4.0.1", 1, 0, base, head), /exit/);
  assert.throws(() => validateAuditReport(JSON.stringify({ ...report, verdict: "fail" }), "4.0.1", 1, 0, base, head), /verdict|exit/i);
  assert.throws(() => validateAuditReport(JSON.stringify({ ...report, attribution: { ...report.attribution, complexity_worsened: undefined } }), "4.0.1", 1, 0, base, head), /worsened|attribution/i);
});

test("legacy Fallow 3 audit evidence validates its versioned attribution fields without changing their gate", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const report = {
    kind: "audit", schema_version: 15, version: "3.59.1", head_sha: head.slice(0, 7), base_ref: base,
    verdict: "warn", exit_code: 0,
    attribution: {
      gate: "new-only", worsened: "warn", dead_code_introduced: 0, dead_code_inherited: 2,
      complexity_introduced: 3, complexity_inherited: 4, complexity_worsened: 5,
      duplication_introduced: 6, duplication_inherited: 7, styling_introduced: 8, styling_inherited: 9,
      duplication_demoted: 0, diff_risk_introduced: 1,
    },
    gate_outcomes: { "audit-verdict": { status: "warn", enforced: true } },
  };
  assert.deepEqual(validateAuditReport(JSON.stringify(report), "3.59.1", 15, 0, base, head), {
    verdict: "warn", exitCode: 0, introduced: 18, inherited: 22, worsened: 5,
    byCategory: {
      dead_code_introduced: 0, dead_code_inherited: 2, complexity_introduced: 3, complexity_inherited: 4,
      complexity_worsened: 5, duplication_introduced: 6, duplication_inherited: 7,
      styling_introduced: 8, styling_inherited: 9, duplication_demoted: 0, diff_risk_introduced: 1,
    },
  });
  assert.throws(() => validateAuditReport(JSON.stringify({
    ...report,
    attribution: { ...report.attribution, complexity_worsened: undefined },
  }), "3.59.1", 15, 0, base, head), /complexity_worsened/);
});

test("policy evidence requires the actual enforced architecture verdict and counts", () => {
  const policy = {
    kind: "architecture", schema_version: 1, version: "4.0.1", exit_code: 0, total_findings: 0, findings: [],
    summary: { total_findings: 0, policy_violations: 0 },
    gate_outcomes: { "error-severity-findings": { status: "pass", enforced: true } },
  };
  assert.deepEqual(validateArchitectureReport(JSON.stringify(policy), "4.0.1", 1, 0), {
    exitCode: 0, findings: 0, policyViolations: 0,
  });
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, version: "3.59.1" }), "4.0.1", 1, 0), /version/);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, gate_outcomes: {} }), "4.0.1", 1, 0), /gate outcome/i);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, exit_code: 1 }), "4.0.1", 1, 0), /exit/);
  assert.throws(() => validateArchitectureReport(JSON.stringify({ ...policy, findings: undefined }), "4.0.1", 1, 0), /findings/);
});

test("audit evidence distinguishes real coverage input from an audit with coverage unavailable", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const audit = {
    kind: "audit", schema_version: 1, version: "4.0.1", head_sha: head.slice(0, 7), base_ref: base,
    verdict: "pass", exit_code: 0,
    attribution: {
      gate: "new-only", worsened: "warn", dead_code_introduced: 0, dead_code_inherited: 0,
      complexity_introduced: 0, complexity_inherited: 0, complexity_worsened: 0,
      duplication_introduced: 0, duplication_inherited: 0,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 0,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 0,
      styling_introduced: 0, styling_inherited: 0, duplication_demoted: 0, diff_risk_introduced: 0,
    },
    gate_outcomes: { "audit-verdict": { status: "pass", enforced: true } },
  };
  const measured = { ...audit, health: { summary: { istanbul_matched: 10, istanbul_total: 12 } } };
  const noCoverage = { ...audit, health: { summary: { total_findings: 0 } } };
  assert.equal(validateAuditReport(JSON.stringify(measured), "4.0.1", 1, 0, base, head, "measured").verdict, "pass");
  assert.equal(validateAuditReport(JSON.stringify(noCoverage), "4.0.1", 1, 0, base, head, "none").verdict, "pass");
  assert.throws(() => validateAuditReport(JSON.stringify(noCoverage), "4.0.1", 1, 0, base, head, "measured"), /Istanbul matches|measured coverage/i);
  assert.throws(() => validateAuditReport(JSON.stringify({ ...audit, exit_code: undefined }), "4.0.1", 1, 0, base, head), /exit code is missing/);
  assert.throws(() => validateAuditReport(JSON.stringify(measured), "4.0.1", 1, 0, base, head, "none"), /unexpectedly contains measured coverage/i);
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
    assert.equal(captureProcess("git", ["add", "README.md"], { cwd: repository }).exitCode, 0);
    assert.equal(captureProcess("git", ["commit", "--quiet", "-m", "fixture"], { cwd: repository }).exitCode, 0);
    const head = captureProcess("git", ["rev-parse", "HEAD"], { cwd: repository }).stdout.trim();
    mkdirSync(join(repository, "coverage"));
    const coverage = join(repository, "coverage", "coverage-final.json");
    writeFileSync(coverage, "{}\n");

    const audit = runInTemporaryWorktree(repository, head, worktree => ({
      stdout: String(existsSync(join(worktree, "coverage", "coverage-final.json"))),
      stderr: "",
      exitCode: 0,
    }));

    assert.deepEqual(audit, { stdout: "false", stderr: "", exitCode: 0 });
    assert.equal(existsSync(coverage), true);
    const worktrees = captureProcess("git", ["worktree", "list", "--porcelain"], { cwd: repository }).stdout;
    assert.equal(worktrees.split("\n").filter(line => line.startsWith("worktree ")).length, 1);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});
