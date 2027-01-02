// Update only after verifying the installed CLI and raw report contracts.
export const APPROVED_V4_VERSION = "4.1.0";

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

export interface CliSchemaEvidence {
  readonly version: string;
  readonly schemaVersion: number;
  readonly supportsFailOnParseError: boolean;
}

export interface AuditReportValidationOptions {
  readonly expectedCoverage?: "measured" | "none";
  readonly requireParseErrorGate?: boolean;
  readonly resolveCommitPrefix: (prefix: string) => readonly string[];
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

export interface PushEventEvidence {
  readonly targetBranch: string;
  readonly before: string;
  readonly after: string;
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

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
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

export function isPushEvent(raw: string, eventName?: string): boolean {
  const event = parseJson(raw, "GitHub event");
  if (event.pull_request !== undefined) return false;
  return eventName === "push" || (event.ref !== undefined && (event.before !== undefined || event.after !== undefined));
}

export function selectConfiguredTargetBranch(...candidates: readonly (string | undefined)[]): string | undefined {
  return candidates.map((candidate) => candidate?.trim()).find((candidate) => candidate !== undefined && candidate.length > 0);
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

export function validatePushEvent(
  raw: string,
  configuredTargetBranch: string | undefined,
  workflowSha: string | undefined,
  analyzedHead: string,
): PushEventEvidence {
  const event = parseJson(raw, "GitHub event");
  if (event.deleted !== undefined && typeof event.deleted !== "boolean") {
    throw new Error("GitHub push deleted marker must be a boolean");
  }
  if (event.deleted === true) throw new Error("Deleted GitHub push refs cannot be audited for deployment");
  const ref = requiredString(event.ref, "GitHub push ref");
  const branchPrefix = "refs/heads/";
  if (!ref.startsWith(branchPrefix) || ref.length === branchPrefix.length) {
    throw new Error("GitHub push ref must name a branch ref");
  }
  const targetBranch = ref.slice(branchPrefix.length);
  validateEventTarget(targetBranch, configuredTargetBranch);
  const before = nonZeroCommitSha(event.before, "GitHub push before SHA");
  const after = nonZeroCommitSha(event.after, "GitHub push after SHA");
  validateWorkflowHead(workflowSha, analyzedHead);
  if (after !== analyzedHead.toLowerCase()) {
    throw new Error(`GitHub push after SHA ${after} does not match checked out HEAD ${analyzedHead.toLowerCase()}`);
  }
  return { targetBranch, before, after };
}

function nonZeroCommitSha(value: unknown, label: string): string {
  const sha = fullCommitSha(value, label);
  if (/^0{40}$/.test(sha)) throw new Error(`${label} must not be the all-zero SHA`);
  return sha;
}

export function validatePushCommitRange(input: {
  readonly before: string;
  readonly after: string;
  readonly mergeBases: readonly string[];
  readonly expectedAfter: string;
}): { readonly before: string; readonly after: string } {
  const before = nonZeroCommitSha(input.before, "GitHub push before SHA");
  const after = nonZeroCommitSha(input.after, "GitHub push after SHA");
  const expectedAfter = fullCommitSha(input.expectedAfter, "checked out push after SHA");
  if (after !== expectedAfter) throw new Error("GitHub push after SHA does not match the checked out commit");
  const identity = validateCommitIdentity({
    head: after,
    base: before,
    mergeBases: input.mergeBases,
    expectedHead: expectedAfter,
    expectedBase: before,
  });
  if (identity.mergeBase !== before) {
    throw new Error(`GitHub push before SHA ${before} is not an ancestor of after SHA ${after}`);
  }
  return { before, after };
}

function summaryRecord(report: JsonRecord, label: string): JsonRecord {
  return record(report.summary, `${label} summary`);
}

function findingIdentity(value: unknown, index: number, label: string): string {
  const finding = record(value, `${label} finding ${index}`);
  const details = finding.details !== undefined ? record(finding.details, `${label} finding ${index} details`) : finding;
  const location = finding.location === undefined ? {} : record(finding.location, `${label} finding ${index} location`);
  const path = details.path ?? location.path;
  const name = details.name ?? finding.name ?? finding.rule;
  return `${requiredString(path, `${label} finding ${index} path`)}\u0000${requiredString(name, `${label} finding ${index} rule identity`)}`;
}

export function validateCliSchema(raw: string, expectedVersion: string, expectedSchemaVersion: number): {
  readonly version: string;
  readonly schemaVersion: number;
  readonly supportsFailOnParseError: boolean;
} {
  const schema = parseJson(raw, "Fallow CLI schema");
  const version = requiredString(schema.version, "Fallow CLI schema version");
  if (version !== expectedVersion) throw new Error(`Fallow CLI schema version ${version} does not match ${expectedVersion}`);
  const schemaVersion = positiveInteger(schema.schema_version, "Fallow CLI schema schema_version");
  if (schemaVersion !== expectedSchemaVersion) {
    throw new Error(`Fallow CLI schema schema_version ${schemaVersion} does not match ${expectedSchemaVersion}`);
  }
  const commands = validateCliCommands(schema.commands);
  const audit = commands.get("audit");
  if (!audit) throw new Error("Fallow CLI schema is missing the audit command");
  const supportsFailOnParseError = supportsAuditParseError(schema.global_options, audit.options);
  return { version, schemaVersion, supportsFailOnParseError };
}

function validateCliCommands(value: unknown): Map<string, JsonRecord> {
  if (!Array.isArray(value)) throw new Error("Fallow CLI schema commands are missing");
  const commands = new Map<string, JsonRecord>();
  value.forEach((item, index) => {
    const label = `Fallow CLI schema command ${index}`;
    const command = record(item, label);
    const name = requiredString(command.name, `${label} name`);
    commands.set(name, command);
  });
  for (const name of ["health", "audit", "architecture"]) {
    if (!commands.has(name)) throw new Error(`Fallow CLI schema is missing the ${name} command`);
  }
  return commands;
}

function parseErrorOption(options: readonly unknown[]): JsonRecord | undefined {
  for (const [index, value] of options.entries()) {
    const option = record(value, `Fallow CLI schema option ${index}`);
    if (option.id === "fail_on_parse_error" || option.long === "--fail-on-parse-error") return option;
  }
  return undefined;
}

function supportedStatus(value: unknown, label: string): "supported" | "rejected" | "ignored" {
  const status = requiredString(value, label);
  if (status !== "supported" && status !== "rejected" && status !== "ignored") {
    throw new Error(`${label} ${status} is invalid`);
  }
  return status;
}

function parseErrorCommandStatus(support: JsonRecord, defaultStatus: "supported" | "rejected" | "ignored"): "supported" | "rejected" | "ignored" {
  if (support.commands === undefined) return defaultStatus;
  if (!Array.isArray(support.commands)) throw new Error("Fallow CLI schema fail-on-parse-error command support entries are malformed");
  const override = support.commands
    .map((entry, index) => record(entry, `Fallow CLI schema fail-on-parse-error command support ${index}`))
    .find((entry) => entry.command === "audit");
  return override ? supportedStatus(override.status, "Fallow CLI schema audit parse-error status") : defaultStatus;
}

function supportsAuditParseError(globalOptionsValue: unknown, auditOptionsValue: unknown): boolean {
  if (!Array.isArray(globalOptionsValue)) throw new Error("Fallow CLI schema global_options are missing");
  if (!Array.isArray(auditOptionsValue)) throw new Error("Fallow CLI schema audit options are missing");
  const option = parseErrorOption([...globalOptionsValue, ...auditOptionsValue]);
  if (!option) return false;
  const support = record(option.command_support, "Fallow CLI schema fail-on-parse-error command_support");
  const defaultSupport = record(support.default, "Fallow CLI schema fail-on-parse-error default support");
  const defaultStatus = supportedStatus(defaultSupport.status, "Fallow CLI schema fail-on-parse-error default status");
  return parseErrorCommandStatus(support, defaultStatus) === "supported";
}

export function validateCliSchemaResult(
  raw: string,
  processExitCode: number,
  expectedVersion: string,
  expectedSchemaVersion: number,
): CliSchemaEvidence {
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

function validateHealthSummary(report: JsonRecord, expectedVersion: string): Omit<HealthEvidence, "findingIdentities"> {
  const summary = summaryRecord(report, "Fallow health");
  if (!Array.isArray(report.findings)) throw new Error("Fallow health findings are missing");
  const findings = report.findings.length;
  const critical = nonNegativeInteger(summary.severity_critical_count, "Fallow health severity_critical_count");
  const high = nonNegativeInteger(summary.severity_high_count, "Fallow health severity_high_count");
  const moderate = nonNegativeInteger(summary.severity_moderate_count, "Fallow health severity_moderate_count");
  if (critical + high + moderate !== findings) {
    throw new Error("Fallow health severity counts do not match the raw findings array");
  }
  if (expectedVersion === APPROVED_V4_VERSION && summary.total_findings === undefined) {
    throw new Error("Fallow health total_findings is missing for schema version 1");
  }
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

function validateWorkspaceDiagnostic(value: unknown, index: number, label: string): void {
  const diagnostic = record(value, `${label} workspace diagnostic ${index}`);
  const kind = requiredString(diagnostic.kind, `${label} workspace diagnostic ${index} kind`);
  requiredString(diagnostic.path, `${label} workspace diagnostic ${index} path`);
  requiredString(diagnostic.message, `${label} workspace diagnostic ${index} message`);
  if (diagnostic.degrades_analysis !== undefined && typeof diagnostic.degrades_analysis !== "boolean") {
    throw new Error(`${label} workspace diagnostic ${index} degrades_analysis must be a boolean`);
  }
  if (diagnostic.severity !== undefined && typeof diagnostic.severity !== "string") {
    throw new Error(`${label} workspace diagnostic ${index} severity must be a string`);
  }
  const failed = diagnostic.severity === "error";
  const knownDegradingKind = kind === "source-parse-degraded" || kind === "source-nesting-too-deep";
  if (diagnostic.degrades_analysis === true || failed || knownDegradingKind) {
    throw new Error(`${label} workspace diagnostic ${kind} reports degraded or failed analysis`);
  }
}

function validateWorkspaceDiagnostics(report: JsonRecord, label: string): void {
  if (report.workspace_diagnostics === undefined) return;
  if (!Array.isArray(report.workspace_diagnostics)) throw new Error(`${label} workspace_diagnostics must be an array`);
  report.workspace_diagnostics.forEach((diagnostic, index) => validateWorkspaceDiagnostic(diagnostic, index, label));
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
  validateWorkspaceDiagnostics(report, "Fallow health");
  if (!Array.isArray(report.sections) || report.sections.some((section) => typeof section !== "string") || !report.sections.includes("complexity")) {
    throw new Error("Fallow health sections are missing or do not include complexity");
  }
  const summary = validateHealthSummary(report, expectedVersion);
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
  options: AuditReportValidationOptions,
): AuditEvidence {
  const report = parseJson(raw, "Fallow audit");
  validateReportHeader(report, "Fallow audit", "audit", expectedVersion, expectedReportSchemaVersion, processExitCode);
  validateWorkspaceDiagnostics(report, "Fallow audit");
  validateAuditIdentity(report, expectedBase, expectedHead, options.resolveCommitPrefix);
  const changedFiles = validateAuditStructure(report, expectedVersion);
  validateAuditCoverage(report, options.expectedCoverage, changedFiles);
  const verdict = validateAuditVerdict(report, processExitCode);
  validateParseErrorGate(report, options.requireParseErrorGate === true);
  const fields = expectedVersion === "3.59.1" ? LEGACY_AUDIT_COUNT_FIELDS : AUDIT_COUNT_FIELDS;
  const counts = validateAuditAttribution(report, fields);
  return { verdict, exitCode: processExitCode as 0 | 1, ...counts };
}

function validateAuditCoverage(report: JsonRecord, expectedCoverage: "measured" | "none" | undefined, changedFiles: number): void {
  if (!expectedCoverage) return;
  if (changedFiles === 0 && report.health === undefined) return;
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

function validateAuditSummary(report: JsonRecord, expectedVersion: string): { readonly changedFiles: number; readonly summary: JsonRecord } {
  const summary = summaryRecord(report, "Fallow audit");
  const changedFiles = nonNegativeInteger(report.changed_files_count, "Fallow audit changed_files_count");
  boolean(summary.dead_code_has_errors, "Fallow audit summary dead_code_has_errors");
  validateAuditSummaryCounts(summary, expectedVersion);
  if (expectedVersion === APPROVED_V4_VERSION) validateV4AuditMetadata(report, summary);
  if (report.command !== "audit") throw new Error("Fallow audit command is missing or invalid");
  nonNegativeInteger(report.elapsed_ms, "Fallow audit elapsed_ms");
  return { changedFiles, summary };
}

function validateAuditSummaryCounts(summary: JsonRecord, expectedVersion: string): void {
  const fields = expectedVersion === "3.59.1"
    ? ["dead_code_issues", "complexity_findings", "duplication_clone_groups"]
    : ["dead_code_findings", "complexity_findings", "duplication_clone_groups", "invalid_suppression_marker_findings", "invalid_threshold_override_findings", "total_findings"];
  fields.forEach((field) => nonNegativeInteger(summary[field], `Fallow audit summary ${field}`));
}

function validateV4AuditMetadata(report: JsonRecord, summary: JsonRecord): void {
  const byRule = record(summary.by_rule, "Fallow audit summary by_rule");
  Object.entries(byRule).forEach(([rule, count]) => nonNegativeInteger(count, `Fallow audit summary by_rule ${rule}`));
  if (positiveInteger(report.protocol_version, "Fallow audit protocol_version") !== 1) {
    throw new Error("Fallow audit protocol_version is unsupported");
  }
  const typeAware = record(report.type_aware, "Fallow audit type_aware");
  const enabled = boolean(typeAware.enabled, "Fallow audit type_aware enabled");
  if (typeAware.version !== null && typeof typeAware.version !== "string") {
    throw new Error("Fallow audit type_aware version must be a string or null");
  }
  if (enabled && (typeof typeAware.version !== "string" || typeAware.version.trim().length === 0)) {
    throw new Error("Fallow audit enabled type-aware analysis is missing its version");
  }
}

function validateSectionSchema(section: JsonRecord, label: string, expectedVersion: string): void {
  positiveInteger(section.schema_version, `${label} schema_version`);
  if (section.version !== undefined && section.version !== expectedVersion) {
    throw new Error(`${label} version ${String(section.version)} does not match ${expectedVersion}`);
  }
}

function validateSectionFindings(section: JsonRecord, label: string): readonly unknown[] {
  if (!Array.isArray(section.findings)) throw new Error(`${label} findings are missing`);
  return section.findings;
}

function validateAuditHealthSection(sectionValue: unknown, expectedVersion: string, label: string): JsonRecord {
  const section = record(sectionValue, `${label} section`);
  validateSectionSchema(section, label, expectedVersion);
  if (!Array.isArray(section.sections) || section.sections.some((name) => typeof name !== "string") || !section.sections.includes("complexity")) {
    throw new Error(`${label} sections are missing or do not include complexity`);
  }
  const summary = validateHealthSummary(section, expectedVersion);
  const findings = validateSectionFindings(section, label);
  if (summary.findings !== findings.length) throw new Error(`${label} findings do not match severity counts`);
  return summaryRecord(section, label);
}

function validateAuditStructure(report: JsonRecord, expectedVersion: string): number {
  if (expectedVersion !== "3.59.1" && expectedVersion !== APPROVED_V4_VERSION) throw new Error(`Unsupported Fallow audit version ${expectedVersion}`);
  const { changedFiles, summary } = validateAuditSummary(report, expectedVersion);
  validateAuditSkippedAnalyses(report, summary);
  const names = expectedVersion === "3.59.1"
    ? ["dead_code", "complexity", "duplication"]
    : ["dead_code", "health", "duplication", "architecture"];
  const sections = collectAuditSections(report, names, expectedVersion, changedFiles);
  if (changedFiles === 0) ensureEmptyAuditScope(summary, expectedVersion);
  if (expectedVersion === "3.59.1") validateV3AuditSections(sections, summary);
  else validateV4AuditSections(sections, summary);
  return changedFiles;
}

function validateAuditSkippedAnalyses(report: JsonRecord, summary: JsonRecord): void {
  ["dead_code_skipped", "complexity_skipped", "duplication_skipped"].forEach((field) => {
    if (summary[field] !== undefined && boolean(summary[field], `Fallow audit summary ${field}`)) {
      throw new Error(`Fallow audit analysis section ${field} was skipped`);
    }
  });
  if (report.skipped !== undefined && (!Array.isArray(report.skipped) || report.skipped.length > 0)) {
    throw new Error("Fallow audit skipped required analysis sections");
  }
}

function collectAuditSections(report: JsonRecord, names: readonly string[], expectedVersion: string, changedFiles: number): Map<string, JsonRecord> {
  const sections = new Map<string, JsonRecord>();
  names.forEach((name) => {
    const value = report[name];
    if (value === undefined || value === null) {
      if (changedFiles > 0) throw new Error(`Fallow audit ${name} section is missing for ${changedFiles} changed files`);
      return;
    }
    const section = record(value, `Fallow audit ${name} section`);
    validateSectionSchema(section, `Fallow audit ${name}`, expectedVersion);
    sections.set(name, section);
  });
  return sections;
}

function ensureEmptyAuditScope(summary: JsonRecord, expectedVersion: string): void {
  const countFields = expectedVersion === "3.59.1"
    ? ["dead_code_issues", "complexity_findings", "duplication_clone_groups"]
    : ["dead_code_findings", "complexity_findings", "duplication_clone_groups", "invalid_suppression_marker_findings", "invalid_threshold_override_findings", "total_findings"];
  if (countFields.some((field) => summary[field] !== 0) || summary.dead_code_has_errors !== false) {
    throw new Error("Fallow audit reports findings for an empty changed-file scope");
  }
}

function validateV3AuditSections(sections: Map<string, JsonRecord>, summary: JsonRecord): void {
  const deadCode = sections.get("dead_code");
  if (deadCode) validateV3DeadCode(deadCode, summary);
  const complexity = sections.get("complexity");
  if (complexity && validateSectionFindings(complexity, "Fallow audit complexity").length !== summary.complexity_findings) {
    throw new Error("Fallow 3 complexity findings do not match the root summary");
  }
  const duplication = sections.get("duplication");
  if (duplication) validateV3Duplication(duplication, summary);
}

function validateV3DeadCode(section: JsonRecord, summary: JsonRecord): void {
  const count = nonNegativeInteger(section.total_issues, "Fallow audit dead_code total_issues");
  const nested = nonNegativeInteger(summaryRecord(section, "Fallow audit dead_code").total_issues, "Fallow audit dead_code summary total_issues");
  if (count !== nested || count !== summary.dead_code_issues) throw new Error("Fallow 3 dead-code counts do not match across report sections");
}

function validateV3Duplication(section: JsonRecord, summary: JsonRecord): void {
  if (!Array.isArray(section.clone_groups) || !Array.isArray(section.clone_families)) {
    throw new Error("Fallow 3 duplication analysis arrays are missing");
  }
  const stats = record(section.stats, "Fallow 3 duplication stats");
  const count = nonNegativeInteger(stats.clone_groups, "Fallow 3 duplication clone_groups");
  nonNegativeInteger(stats.clone_families, "Fallow 3 duplication clone_families");
  if (count !== summary.duplication_clone_groups) throw new Error("Fallow 3 duplication clone-group counts do not match the root summary");
}

function validateV4AuditSections(sections: Map<string, JsonRecord>, summary: JsonRecord): void {
  const deadCode = sections.get("dead_code");
  if (deadCode) validateV4DeadCode(deadCode, summary);
  const health = sections.get("health");
  if (health) validateV4Health(health, summary);
  const duplication = sections.get("duplication");
  if (duplication) validateV4Duplication(duplication);
  const architecture = sections.get("architecture");
  if (architecture) validateV4Architecture(architecture);
}

function validateV4DeadCode(section: JsonRecord, summary: JsonRecord): void {
  const count = nonNegativeInteger(section.total_findings, "Fallow audit dead_code total_findings");
  const nested = nonNegativeInteger(summaryRecord(section, "Fallow audit dead_code").total_findings, "Fallow audit dead_code summary total_findings");
  if (count !== nested || count !== summary.dead_code_findings || validateSectionFindings(section, "Fallow audit dead_code").length !== count) {
    throw new Error("Fallow 4 dead-code counts do not match across report sections");
  }
}

function validateV4Health(section: JsonRecord, summary: JsonRecord): void {
  const health = validateAuditHealthSection(section, APPROVED_V4_VERSION, "Fallow audit health");
  if (nonNegativeInteger(health.total_findings, "Fallow audit health total_findings") !== summary.complexity_findings) {
    throw new Error("Fallow 4 complexity findings do not match the root summary");
  }
}

function validateV4Duplication(section: JsonRecord): void {
  const duplicateSummary = summaryRecord(section, "Fallow 4 duplication");
  nonNegativeInteger(duplicateSummary.total_findings, "Fallow 4 duplication total_findings");
  validateSectionFindings(section, "Fallow 4 duplication");
}

function validateV4Architecture(section: JsonRecord): void {
  const count = nonNegativeInteger(section.total_findings, "Fallow 4 architecture total_findings");
  const nested = nonNegativeInteger(summaryRecord(section, "Fallow 4 architecture").total_findings, "Fallow 4 architecture summary total_findings");
  if (count !== nested || validateSectionFindings(section, "Fallow 4 architecture").length !== count) {
    throw new Error("Fallow 4 architecture counts do not match its findings");
  }
}

function validateParseErrorGate(report: JsonRecord, required: boolean): void {
  const outcomes = record(report.gate_outcomes, "Fallow audit gate_outcomes");
  const value = outcomes["parse-error"];
  if (value === undefined) return;
  const gate = record(value, "Fallow audit parse-error gate outcome");
  if (gate.status !== "pass" && gate.status !== "fail") throw new Error("Fallow audit parse-error gate status is missing or invalid");
  const enforced = boolean(gate.enforced, "Fallow audit parse-error gate enforced");
  if (required && !enforced) throw new Error("Fallow audit parse-error gate is not enforced despite CLI support");
  if (gate.status === "fail" && enforced) throw new Error("Fallow audit parse-error gate failed");
}

export function validateArchitectureReport(
  raw: string,
  expectedVersion: string,
  expectedReportSchemaVersion: number,
  processExitCode: number,
  requireParseErrorGate = false,
): ArchitectureEvidence {
  const report = parseJson(raw, "Fallow architecture");
  validateReportHeader(report, "Fallow architecture", "architecture", expectedVersion, expectedReportSchemaVersion, processExitCode);
  validateWorkspaceDiagnostics(report, "Fallow architecture");
  validateParseErrorGate(report, requireParseErrorGate);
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

function validateAuditIdentity(
  report: JsonRecord,
  expectedBase: string,
  expectedHead: string,
  resolveCommitPrefix: (prefix: string) => readonly string[],
): void {
  const exactExpectedHead = fullCommitSha(expectedHead, "expected analyzed head");
  const base = requiredString(report.base_ref, "Fallow audit base_ref");
  if (base.toLowerCase() !== expectedBase.toLowerCase()) throw new Error(`Fallow audit base ${base} does not match exact base ${expectedBase}`);
  const head = requiredString(report.head_sha, "Fallow audit head_sha");
  if (!/^[0-9a-f]{7,40}$/i.test(head)) throw new Error(`Fallow audit head ${head} is not a valid abbreviated commit SHA`);
  const resolved = resolveCommitPrefix(head);
  if (!Array.isArray(resolved)) throw new Error("Fallow audit commit resolver returned malformed results");
  const uniqueCommits = [...new Set(resolved.map((commit) => fullCommitSha(commit, "resolved Fallow audit head")))];
  if (uniqueCommits.length !== 1) throw new Error(`Fallow audit head ${head} did not resolve to one unique commit in the checkout`);
  if (uniqueCommits[0] !== exactExpectedHead) {
    throw new Error(`Fallow audit head ${head} resolves to ${uniqueCommits[0]}, not the exact analyzed commit ${exactExpectedHead}`);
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
