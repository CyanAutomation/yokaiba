type JsonRecord = Record<string, unknown>;

const AUDIT_COUNT_FIELDS = [
  "dead_code_introduced",
  "dead_code_inherited",
  "complexity_introduced",
  "complexity_inherited",
  "complexity_worsened",
  "duplication_introduced",
  "duplication_inherited",
  "invalid_suppression_marker_introduced",
  "invalid_suppression_marker_inherited",
  "invalid_threshold_override_introduced",
  "invalid_threshold_override_inherited",
  "styling_introduced",
  "styling_inherited",
  "duplication_demoted",
  "diff_risk_introduced",
] as const;

const LEGACY_AUDIT_COUNT_FIELDS = [
  "dead_code_introduced",
  "dead_code_inherited",
  "complexity_introduced",
  "complexity_inherited",
  "complexity_worsened",
  "duplication_introduced",
  "duplication_inherited",
  "styling_introduced",
  "styling_inherited",
  "duplication_demoted",
  "diff_risk_introduced",
] as const;

export interface HealthEvidence {
  readonly findings: number;
  readonly critical: number;
  readonly high: number;
  readonly moderate: number;
  readonly thresholds: readonly [number, number, number, number];
  readonly findingIdentities: readonly string[];
}

export interface AuditEvidence {
  readonly verdict: "pass" | "warn" | "fail";
  readonly exitCode: 0 | 1;
  readonly introduced: number;
  readonly inherited: number;
  readonly worsened: number;
  readonly byCategory: Readonly<Record<string, number>>;
}

export interface ArchitectureEvidence {
  readonly exitCode: 0 | 1;
  readonly findings: number;
  readonly policyViolations: number;
}

export interface PullRequestEventEvidence {
  readonly targetBranch: string;
  readonly head: string;
  readonly base: string;
}

function record(value: unknown, label: string): JsonRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as JsonRecord;
}

function parseJson(raw: string, label: string): JsonRecord {
  if (raw.trim().length === 0) throw new Error(`${label} report is missing`);
  try {
    return record(JSON.parse(raw) as unknown, `${label} report`);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${label} report is malformed JSON: ${error.message}`);
    throw error;
  }
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} is missing`);
  return value;
}

function fullCommitSha(value: unknown, label: string): string {
  const sha = requiredString(value, label);
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`${label} must be a full commit SHA`);
  return sha.toLowerCase();
}

function validateEventTarget(targetBranch: string, configuredTargetBranch?: string): void {
  if (configuredTargetBranch && configuredTargetBranch !== targetBranch) {
    throw new Error("GitHub event target branch does not match the configured target");
  }
}

export function isPullRequestEvent(raw: string, eventName?: string): boolean {
  const event = parseJson(raw, "GitHub event");
  return event.pull_request !== undefined || eventName === "pull_request" || eventName === "pull_request_target";
}

function validateWorkflowHead(workflowSha: string | undefined, analyzedHead: string): void {
  if (!workflowSha || fullCommitSha(workflowSha, "GITHUB_SHA") !== analyzedHead.toLowerCase()) {
    throw new Error("Checked out HEAD does not match the workflow's exact GITHUB_SHA");
  }
}

export function validatePullRequestEvent(
  raw: string,
  configuredTargetBranch: string | undefined,
  workflowSha: string | undefined,
  analyzedHead: string,
): PullRequestEventEvidence {
  const event = parseJson(raw, "GitHub event");
  const pullRequest = record(event.pull_request, "GitHub pull_request event");
  const headRecord = record(pullRequest.head, "GitHub pull_request.head");
  const baseRecord = record(pullRequest.base, "GitHub pull_request.base");
  const head = fullCommitSha(headRecord.sha, "GitHub pull request head SHA");
  const base = fullCommitSha(baseRecord.sha, "GitHub pull request base SHA");
  const targetBranch = requiredString(baseRecord.ref, "GitHub target branch");
  validateEventTarget(targetBranch, configuredTargetBranch);
  validateWorkflowHead(workflowSha, analyzedHead);
  return { targetBranch, head, base };
}

function summaryRecord(report: JsonRecord, label: string): JsonRecord {
  return record(report.summary, `${label} summary`);
}

function findingIdentity(value: unknown, index: number, label: string): string {
  const finding = record(value, `${label} finding ${index}`);
  const details = finding.details !== undefined ? record(finding.details, `${label} finding ${index} details`) : finding;
  const path = details.path ?? record(finding.location ?? {}, `${label} finding ${index} location`).path;
  const name = details.name;
  if (typeof path === "string" && typeof name === "string") return `${path}\u0000${name}`;
  return `unidentified:${index}`;
}

export function validateCliSchema(raw: string, expectedVersion: string, expectedSchemaVersion: number): {
  readonly version: string;
  readonly schemaVersion: number;
} {
  const schema = parseJson(raw, "Fallow CLI schema");
  const version = requiredString(schema.version, "Fallow CLI schema version");
  if (version !== expectedVersion) throw new Error(`Fallow CLI schema version ${version} does not match ${expectedVersion}`);
  const schemaVersion = positiveInteger(schema.schema_version, "Fallow CLI schema schema_version");
  if (schemaVersion !== expectedSchemaVersion) {
    throw new Error(`Fallow CLI schema schema_version ${schemaVersion} does not match ${expectedSchemaVersion}`);
  }
  if (!Array.isArray(schema.commands)) throw new Error("Fallow CLI schema commands are missing");
  const commandNames = schema.commands.map((command, index) => requiredString(record(command, `Fallow CLI schema command ${index}`).name, `Fallow CLI schema command ${index} name`));
  for (const command of ["health", "audit", "architecture"]) {
    if (!commandNames.includes(command)) throw new Error(`Fallow CLI schema is missing the ${command} command`);
  }
  return { version, schemaVersion };
}

export function validateCliSchemaResult(
  raw: string,
  processExitCode: number,
  expectedVersion: string,
  expectedSchemaVersion: number,
): { readonly version: string; readonly schemaVersion: number } {
  if (processExitCode !== 0) throw new Error(`Fallow ${expectedVersion} CLI schema command exited ${processExitCode}`);
  return validateCliSchema(raw, expectedVersion, expectedSchemaVersion);
}

function validateReportVersion(report: JsonRecord, label: string, expectedVersion: string): void {
  const version = requiredString(report.version, `${label} version`);
  if (version !== expectedVersion) throw new Error(`${label} version ${version} does not match ${expectedVersion}`);
}

function validateReportSchema(report: JsonRecord, label: string, expectedSchemaVersion: number): void {
  const schemaVersion = positiveInteger(report.schema_version, `${label} schema_version`);
  if (schemaVersion !== expectedSchemaVersion) {
    throw new Error(`${label} schema_version ${schemaVersion} does not match ${expectedSchemaVersion}`);
  }
}

function validateProcessExit(processExitCode: number, label: string): void {
  if (processExitCode !== 0 && processExitCode !== 1) throw new Error(`${label} exited with unusable code ${processExitCode}`);
}

function validateReportExitField(report: JsonRecord, label: string, expectedVersion: string, processExitCode: number): void {
  if (expectedVersion !== "3.59.1" && report.exit_code === undefined) {
    throw new Error(`${label} report exit code is missing`);
  }
  if (report.exit_code !== undefined && report.exit_code !== processExitCode) {
    throw new Error(`${label} report exit code ${String(report.exit_code)} does not match process exit ${processExitCode}`);
  }
}

function validateReportHeader(
  report: JsonRecord,
  label: string,
  expectedKind: string,
  expectedVersion: string,
  expectedSchemaVersion: number,
  processExitCode: number,
): void {
  if (report.kind !== expectedKind) throw new Error(`${label} report kind is missing or invalid`);
  validateReportVersion(report, label, expectedVersion);
  validateReportSchema(report, label, expectedSchemaVersion);
  validateProcessExit(processExitCode, label);
  validateReportExitField(report, label, expectedVersion, processExitCode);
}

function validateHealthGate(report: JsonRecord): void {
  const outcomes = record(report.gate_outcomes, "Fallow health gate_outcomes");
  const healthGate = record(outcomes["health-findings"], "Fallow health health-findings gate outcome");
  if (!["pass", "warn", "fail"].includes(String(healthGate.status))) {
    throw new Error("Fallow health gate outcome status is missing or invalid");
  }
}

function validateHealthSummary(report: JsonRecord): Omit<HealthEvidence, "findingIdentities"> {
  const summary = summaryRecord(report, "Fallow health");
  if (!Array.isArray(report.findings)) throw new Error("Fallow health findings are missing");
  const findings = report.findings.length;
  const critical = nonNegativeInteger(summary.severity_critical_count ?? 0, "Fallow health critical count");
  const high = nonNegativeInteger(summary.severity_high_count ?? 0, "Fallow health high count");
  const moderate = nonNegativeInteger(summary.severity_moderate_count ?? 0, "Fallow health moderate count");
  if (summary.total_findings !== undefined && nonNegativeInteger(summary.total_findings, "Fallow health total_findings") !== findings) {
    throw new Error("Fallow health summary total_findings does not match the raw findings array");
  }
  const thresholds = [
    positiveInteger(summary.max_cyclomatic_threshold, "Fallow health cyclomatic threshold"),
    positiveInteger(summary.max_cognitive_threshold, "Fallow health cognitive threshold"),
    positiveInteger(summary.max_crap_threshold, "Fallow health CRAP threshold"),
    positiveInteger(summary.max_unit_size_threshold, "Fallow health unit-size threshold"),
  ] as const;
  return { findings, critical, high, moderate, thresholds };
}

export function validateHealthReport(
  raw: string,
  expectedVersion: string,
  expectedReportSchemaVersion: number,
  processExitCode: number,
): HealthEvidence {
  const report = parseJson(raw, "Fallow health");
  validateReportHeader(report, "Fallow health", "health", expectedVersion, expectedReportSchemaVersion, processExitCode);
  validateHealthGate(report);
  const summary = validateHealthSummary(report);
  const findings = report.findings as unknown[];
  const findingIdentities = findings.map((finding, index) => findingIdentity(finding, index, "Fallow health"));
  return { ...summary, findingIdentities };
}

export function compareHealthReports(v3: HealthEvidence, v4: HealthEvidence): {
  readonly parity: boolean;
  readonly v3: { readonly findings: number; readonly critical: number; readonly high: number; readonly moderate: number };
  readonly v4: { readonly findings: number; readonly critical: number; readonly high: number; readonly moderate: number };
  readonly thresholds: { readonly equal: boolean; readonly v3: readonly number[]; readonly v4: readonly number[] };
} {
  for (let index = 0; index < v3.thresholds.length; index += 1) {
    if (v4.thresholds[index]! > v3.thresholds[index]!) {
      throw new Error(`Fallow 4 health threshold ${index} is weaker than the Fallow 3 threshold`);
    }
  }
  if (v4.findings < v3.findings || v4.critical < v3.critical || v4.high < v3.high || v4.moderate < v3.moderate) {
    throw new Error("Fallow 4 health report degraded the captured Fallow 3 finding or severity counts");
  }
  const thresholdsEqual = v3.thresholds.every((threshold, index) => threshold === v4.thresholds[index]);
  const identitySet = (identities: readonly string[]): string => [...identities].sort().join("\n");
  const parity = thresholdsEqual &&
    v3.findings === v4.findings &&
    v3.critical === v4.critical &&
    v3.high === v4.high &&
    v3.moderate === v4.moderate &&
    identitySet(v3.findingIdentities) === identitySet(v4.findingIdentities);
  return {
    parity,
    v3: { findings: v3.findings, critical: v3.critical, high: v3.high, moderate: v3.moderate },
    v4: { findings: v4.findings, critical: v4.critical, high: v4.high, moderate: v4.moderate },
    thresholds: { equal: thresholdsEqual, v3: v3.thresholds, v4: v4.thresholds },
  };
}

export function validateAuditReport(
  raw: string,
  expectedVersion: string,
  expectedReportSchemaVersion: number,
  processExitCode: number,
  expectedBase: string,
  expectedHead: string,
  expectedCoverage?: "measured" | "none",
): AuditEvidence {
  const report = parseJson(raw, "Fallow audit");
  validateReportHeader(report, "Fallow audit", "audit", expectedVersion, expectedReportSchemaVersion, processExitCode);
  validateAuditIdentity(report, expectedBase, expectedHead);
  validateAuditCoverage(report, expectedCoverage);
  const verdict = validateAuditVerdict(report, processExitCode);
  const fields = expectedVersion === "3.59.1" ? LEGACY_AUDIT_COUNT_FIELDS : AUDIT_COUNT_FIELDS;
  const counts = validateAuditAttribution(report, fields);
  return { verdict, exitCode: processExitCode as 0 | 1, ...counts };
}

function validateAuditCoverage(report: JsonRecord, expectedCoverage?: "measured" | "none"): void {
  if (!expectedCoverage) return;
  const health = record(report.health, "Fallow audit health section");
  const summary = summaryRecord(health, "Fallow audit health");
  if (expectedCoverage === "measured") {
    if (nonNegativeInteger(summary.istanbul_matched, "Fallow audit measured Istanbul matches") < 1) {
      throw new Error("Fallow audit measured coverage report is missing matched coverage data");
    }
  } else if (summary.istanbul_matched !== undefined || summary.istanbul_total !== undefined) {
    throw new Error("Fallow audit no-coverage report unexpectedly contains measured coverage data");
  }
}

export function validateArchitectureReport(
  raw: string,
  expectedVersion: string,
  expectedReportSchemaVersion: number,
  processExitCode: number,
): ArchitectureEvidence {
  const report = parseJson(raw, "Fallow architecture");
  validateReportHeader(report, "Fallow architecture", "architecture", expectedVersion, expectedReportSchemaVersion, processExitCode);
  const summary = summaryRecord(report, "Fallow architecture");
  const findings = nonNegativeInteger(summary.total_findings, "Fallow architecture total_findings");
  const policyViolations = nonNegativeInteger(summary.policy_violations, "Fallow architecture policy_violations");
  if (report.total_findings !== findings) throw new Error("Fallow architecture total_findings does not match its summary");
  if (!Array.isArray(report.findings) || report.findings.length !== findings) {
    throw new Error("Fallow architecture findings do not match its summary");
  }
  const gateOutcomes = record(report.gate_outcomes, "Fallow architecture gate_outcomes");
  const gate = record(gateOutcomes["error-severity-findings"], "Fallow architecture error-severity gate outcome");
  if (!["pass", "warn", "fail"].includes(String(gate.status)) || gate.enforced !== true) {
    throw new Error("Fallow architecture gate outcome is missing, invalid, or unenforced");
  }
  if (processExitCode === 0 && gate.status === "fail") throw new Error("Fallow architecture failing gate has exit code zero");
  if (processExitCode === 1 && gate.status !== "fail") throw new Error("Fallow architecture exit code does not match its gate outcome");
  return { exitCode: processExitCode as 0 | 1, findings, policyViolations };
}

function validateAuditIdentity(report: JsonRecord, expectedBase: string, expectedHead: string): void {
  const base = requiredString(report.base_ref, "Fallow audit base_ref");
  if (base.toLowerCase() !== expectedBase.toLowerCase()) throw new Error(`Fallow audit base ${base} does not match exact base ${expectedBase}`);
  const head = requiredString(report.head_sha, "Fallow audit head_sha");
  if (!/^[0-9a-f]{7,40}$/i.test(head) || !expectedHead.toLowerCase().startsWith(head.toLowerCase())) {
    throw new Error(`Fallow audit head ${head} does not identify the expected commit ${expectedHead}`);
  }
}

function validateAuditVerdict(report: JsonRecord, processExitCode: number): "pass" | "warn" | "fail" {
  const verdict = requiredString(report.verdict, "Fallow audit verdict");
  if (verdict !== "pass" && verdict !== "warn" && verdict !== "fail") throw new Error(`Fallow audit verdict ${verdict} is invalid`);
  const expectedExit = verdict === "fail" ? 1 : 0;
  if (processExitCode !== expectedExit) throw new Error(`Fallow audit verdict ${verdict} does not match process exit ${processExitCode}`);
  const gateOutcomes = record(report.gate_outcomes, "Fallow audit gate_outcomes");
  const auditGate = record(gateOutcomes["audit-verdict"], "Fallow audit verdict gate outcome");
  if (auditGate.status !== verdict || auditGate.enforced !== true) throw new Error("Fallow audit gate outcome does not match the verdict");
  return verdict;
}

function validateAuditAttribution(
  report: JsonRecord,
  fields: readonly string[],
): Pick<AuditEvidence, "introduced" | "inherited" | "worsened" | "byCategory"> {
  const attribution = record(report.attribution, "Fallow audit attribution");
  const counts: Record<string, number> = {};
  for (const field of fields) counts[field] = nonNegativeInteger(attribution[field], `Fallow audit attribution ${field}`);
  const countFor = (suffix: string): number => Object.entries(counts)
    .filter(([key]) => key.endsWith(suffix))
    .reduce((sum, [, count]) => sum + count, 0);
  return {
    introduced: countFor("_introduced"),
    inherited: countFor("_inherited"),
    worsened: countFor("_worsened"),
    byCategory: counts,
  };
}

export function validateCommitIdentity(input: {
  readonly head: string;
  readonly base: string;
  readonly mergeBases: readonly string[];
  readonly expectedHead: string;
  readonly expectedBase: string;
  readonly expectedMergeBase?: string;
}): { readonly head: string; readonly base: string; readonly mergeBase: string } {
  const head = requiredString(input.head, "PR head commit").toLowerCase();
  const base = requiredString(input.base, "PR base commit").toLowerCase();
  const expectedHead = requiredString(input.expectedHead, "expected PR head commit").toLowerCase();
  const expectedBase = requiredString(input.expectedBase, "expected PR base commit").toLowerCase();
  for (const [label, sha] of [["PR head", head], ["PR base", base], ["expected PR head", expectedHead], ["expected PR base", expectedBase]] as const) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${label} must be a full 40-character commit SHA`);
  }
  if (head !== expectedHead) throw new Error(`PR head commit ${head} does not match expected head ${expectedHead}`);
  if (base !== expectedBase) throw new Error(`PR base commit ${base} does not match expected base ${expectedBase}`);
  if (input.mergeBases.length !== 1) throw new Error(`Expected one unique merge base; got ${input.mergeBases.length}`);
  const mergeBase = requiredString(input.mergeBases[0], "unique merge base").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(mergeBase)) throw new Error("Unique merge base must be a full 40-character commit SHA");
  if (input.expectedMergeBase && mergeBase !== input.expectedMergeBase.toLowerCase()) {
    throw new Error(`Unique merge base ${mergeBase} does not match expected merge base ${input.expectedMergeBase}`);
  }
  return { head, base, mergeBase };
}
