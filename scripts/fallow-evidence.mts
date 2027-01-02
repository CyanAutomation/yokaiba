import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { resolveGitCommitPrefix } from "./fallow-git.ts";
import { captureProcess as run, type ProcessCapture } from "./fallow-process.ts";
import { runInTemporaryWorktree } from "./fallow-no-coverage.ts";
import {
  APPROVED_V4_VERSION,
  compareHealthReports,
  validateArchitectureReport,
  validateAuditReport,
  validateCommitIdentity,
  validateHealthReport,
  validateCliSchemaResult,
  isPullRequestEvent,
  isPushEvent,
  selectConfiguredTargetBranch,
  validatePullRequestEvent,
  validatePushCommitRange,
  validatePushEvent,
  type CliSchemaEvidence,
  type PullRequestEventEvidence,
  type PushEventEvidence,
} from "./fallow-evidence-core.ts";

interface AuditIdentity {
  readonly targetBranch: string;
  readonly targetBase: string;
  readonly mergeBase: string;
  readonly analyzedHead: string;
  readonly expectedHead: string;
  readonly source: "pull-request-event" | "push-event" | "explicit-target-branch";
}

function git(args: readonly string[]): string {
  const result = run("git", args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function fullSha(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/i.test(value)) throw new Error(`${label} must be a full commit SHA`);
  return value.toLowerCase();
}

function eventPayload(): string | undefined {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) return readFileSync(eventPath, "utf8");
  if (["pull_request", "pull_request_target", "push"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
    throw new Error(`GitHub ${process.env.GITHUB_EVENT_NAME} event payload is missing`);
  }
  return undefined;
}

function configuredTargetBranch(eventBranch?: string): string | undefined {
  return selectConfiguredTargetBranch(eventBranch, process.env.GITHUB_BASE_REF, process.env.TARGET_BRANCH);
}

function validateTargetBranch(targetBranch: string | undefined): string {
  if (!targetBranch) throw new Error("Set TARGET_BRANCH or run in a pull_request workflow before auditing Fallow");
  git(["check-ref-format", `refs/heads/${targetBranch}`]);
  return targetBranch;
}

function fetchRemoteTargetBase(targetBranch: string): string {
  const fetchRef = `refs/heads/${targetBranch}`;
  const fetch = run("git", ["fetch", "--no-tags", "origin", fetchRef]);
  if (fetch.exitCode !== 0) throw new Error(`Could not fetch origin/${targetBranch}: ${fetch.stderr.trim()}`);
  return fullSha(git(["rev-parse", "FETCH_HEAD"]), "fetched target branch SHA");
}

function checkFetchedTargetBase(targetBranch: string, fetchedBase: string, expectedBase?: string): string {
  if (expectedBase && fetchedBase !== expectedBase) {
    throw new Error(`origin/${targetBranch} moved from event base ${expectedBase} to ${fetchedBase}; rerun validation on the current PR merge commit`);
  }
  return expectedBase ?? fetchedBase;
}

function fetchTargetBase(targetBranch: string, expectedBase?: string): string {
  return checkFetchedTargetBase(targetBranch, fetchRemoteTargetBase(targetBranch), expectedBase);
}

function validateMergeParents(event: PullRequestEventEvidence | undefined): void {
  if (!event) return;
  const firstParent = fullSha(git(["rev-parse", "HEAD^1"]), "pull request merge base parent");
  const secondParent = fullSha(git(["rev-parse", "HEAD^2"]), "pull request head parent");
  if (firstParent !== event.base || secondParent !== event.head) {
    throw new Error("PR merge commit parents do not match the event's exact base and head SHAs");
  }
}

function finalizeIdentity(
  targetBranch: string,
  analyzedHead: string,
  targetBase: string,
  expectedHead: string,
  source: AuditIdentity["source"],
  expectedMergeBase?: string,
): AuditIdentity {
  const mergeBaseLines = git(["merge-base", "--all", analyzedHead, targetBase]).split(/\r?\n/).filter(Boolean);
  const identity = validateCommitIdentity({
    head: expectedHead,
    base: targetBase,
    mergeBases: mergeBaseLines,
    expectedHead,
    expectedBase: targetBase,
    expectedMergeBase,
  });
  return {
    targetBranch,
    targetBase: identity.base,
    mergeBase: identity.mergeBase,
    analyzedHead,
    expectedHead: identity.head,
    source,
  };
}

function resolvePullRequestIdentity(analyzedHead: string, event: PullRequestEventEvidence): AuditIdentity {
  const targetBase = fetchTargetBase(event.targetBranch, event.base);
  validateMergeParents(event);
  return finalizeIdentity(event.targetBranch, analyzedHead, targetBase, event.head, "pull-request-event", event.base);
}

function resolvePushIdentity(analyzedHead: string, event: PushEventEvidence): AuditIdentity {
  const targetBranch = validateTargetBranch(event.targetBranch);
  // The pushed ref already points at `after`; using it as the base would make this audit compare the commit to itself.
  const mergeBases = git(["merge-base", "--all", event.after, event.before]).split(/\r?\n/).filter(Boolean);
  const range = validatePushCommitRange({ before: event.before, after: event.after, mergeBases, expectedAfter: analyzedHead });
  return finalizeIdentity(targetBranch, analyzedHead, range.before, range.after, "push-event", range.before);
}

function resolveExplicitIdentity(analyzedHead: string): AuditIdentity {
  const targetBranch = validateTargetBranch(configuredTargetBranch());
  const targetBase = fetchTargetBase(targetBranch);
  return finalizeIdentity(targetBranch, analyzedHead, targetBase, analyzedHead, "explicit-target-branch");
}

function resolveEventIdentity(analyzedHead: string, contents: string, eventName?: string): AuditIdentity {
  if (isPullRequestEvent(contents, eventName)) {
    const event = validatePullRequestEvent(contents, configuredTargetBranch(), process.env.GITHUB_SHA, analyzedHead);
    return resolvePullRequestIdentity(analyzedHead, event);
  }
  if (isPushEvent(contents, eventName)) {
    const event = validatePushEvent(contents, configuredTargetBranch(), process.env.GITHUB_SHA, analyzedHead);
    return resolvePushIdentity(analyzedHead, event);
  }
  return resolveExplicitIdentity(analyzedHead);
}

function resolveIdentity(): AuditIdentity {
  const analyzedHead = fullSha(git(["rev-parse", "HEAD"]), "analyzed HEAD");
  const contents = eventPayload();
  return contents
    ? resolveEventIdentity(analyzedHead, contents, process.env.GITHUB_EVENT_NAME)
    : resolveExplicitIdentity(analyzedHead);
}

function cliPath(packageName: string): string {
  const require = createRequire(import.meta.url);
  return require.resolve(`${packageName}/bin/fallow`);
}

function captureCliVersion(path: string, expectedVersion: string, label: string, directory: string): { version: string; stderr: string; exitCode: number } {
  const result = run(process.execPath, [path, "--version"]);
  writeFileSync(resolve(directory, `${label}-version.txt`), result.stdout, "utf8");
  writeFileSync(resolve(directory, `${label}-version.stderr.txt`), result.stderr, "utf8");
  writeFileSync(resolve(directory, `${label}-version.exit-code.txt`), `${result.exitCode}\n`, "utf8");
  const match = result.stdout.match(/^fallow\s+(\d+\.\d+\.\d+)\s*$/m);
  if (result.exitCode !== 0 || !match || match[1] !== expectedVersion) {
    throw new Error(`${label} CLI version was missing or mismatched (expected ${expectedVersion}, exit ${result.exitCode})`);
  }
  return { version: match[1], stderr: result.stderr, exitCode: result.exitCode };
}

async function writeCapture(directory: string, file: string, contents: string): Promise<void> {
  await writeFile(resolve(directory, file), contents, "utf8");
}

async function captureReport(directory: string, file: string, result: ProcessCapture): Promise<void> {
  await Promise.all([
    writeCapture(directory, file, result.stdout),
    writeCapture(directory, `${file}.stderr.txt`, result.stderr),
    writeCapture(directory, `${file}.exit-code.txt`, `${result.exitCode}\n`),
  ]);
}

function healthArgs(coveragePath: string, config?: string): string[] {
  const args = config ? ["--config", config] : [];
  return [...args, "health", "--report-only", "--coverage", coveragePath, "--format", "json", "--quiet"];
}

function runAudit(base: string, coveragePath: string | undefined, failOnParseError: boolean): ProcessCapture {
  const args = [cliPath("fallow"), "--config", ".github/fallow/v4-config.json", "audit", "--gate", "new-only", "--base", base];
  if (coveragePath) args.push("--coverage", coveragePath);
  if (failOnParseError) args.push("--fail-on-parse-error");
  args.push("--format", "json", "--quiet");
  return run(process.execPath, args);
}

function runLegacyAudit(base: string, coveragePath: string): ProcessCapture {
  return run("npm", ["run", "--silent", "fallow:audit", "--", "--base", base, "--coverage", coveragePath, "--format", "json", "--quiet"]);
}

function runNoCoverageAudit(base: string, head: string, failOnParseError: boolean): ProcessCapture {
  const environment = { ...process.env };
  delete environment.FALLOW_COVERAGE;
  const cli = cliPath("fallow");
  const args = [cli, "--config", ".github/fallow/v4-config.json", "audit", "--gate", "new-only", "--base", base];
  if (failOnParseError) args.push("--fail-on-parse-error");
  args.push("--format", "json", "--quiet");
  return runInTemporaryWorktree(process.cwd(), head, worktreeRoot => run(process.execPath, args, { cwd: worktreeRoot, env: environment }));
}

async function verifyCoverage(path: string): Promise<void> {
  const raw = await readFile(path, "utf8");
  const parsed = object(JSON.parse(raw) as unknown, "coverage report");
  if (Object.keys(parsed).length === 0) throw new Error(`Coverage report ${path} is empty`);
}

async function versionSchema(
  path: string,
  expectedVersion: string,
  expectedSchemaVersion: number,
  directory: string,
  label: string,
): Promise<ProcessCapture & { schema: CliSchemaEvidence }> {
  const result = run(process.execPath, [path, "schema", "--cli-reference"]);
  await captureReport(directory, `${label}-cli-schema.json`, result);
  const schema = validateCliSchemaResult(result.stdout, result.exitCode, expectedVersion, expectedSchemaVersion);
  return { ...result, schema };
}

function summaryMarkdown(identity: AuditIdentity, report: Record<string, unknown>): string {
  const audits = object(report.audits, "Fallow audit summaries");
  const legacy = object(audits.v3Coverage, "legacy coverage audit summary");
  const coverage = object(audits.v4Coverage, "Fallow 4 coverage audit summary");
  const noCoverage = object(audits.v4NoCoverage, "no-coverage audit summary");
  const parity = object(report.healthParity, "health parity summary");
  return [
    "## Fallow migration evidence",
    "",
    `- Fallow audit head: \`${identity.analyzedHead}\``,
    `- Target base: \`${identity.targetBase}\` (origin/${identity.targetBranch})`,
    `- Unique merge base used by both audits: \`${identity.mergeBase}\``,
    `- Captured v3/v4 health summary parity: **${String(parity.parity)}**`,
    `- Fallow 3 coverage audit: **${String(legacy.verdict)}**, exit ${String(legacy.exitCode)}, introduced ${String(legacy.introduced)}, inherited ${String(legacy.inherited)}, worsened ${String(legacy.worsened)}`,
    `- Fallow 4 coverage audit: **${String(coverage.verdict)}**, exit ${String(coverage.exitCode)}, introduced ${String(coverage.introduced)}, inherited ${String(coverage.inherited)}, worsened ${String(coverage.worsened)}`,
    `- Fallow 4 no-coverage audit: **${String(noCoverage.verdict)}**, exit ${String(noCoverage.exitCode)}, introduced ${String(noCoverage.introduced)}, inherited ${String(noCoverage.inherited)}, worsened ${String(noCoverage.worsened)}`,
    "",
  ].join("\n");
}

interface CapturedRuns {
  readonly v3Version: { version: string; stderr: string; exitCode: number };
  readonly v4Version: { version: string; stderr: string; exitCode: number };
  readonly v3Schema: ProcessCapture & { schema: CliSchemaEvidence };
  readonly v4Schema: ProcessCapture & { schema: CliSchemaEvidence };
  readonly v3Health: ProcessCapture;
  readonly v4Health: ProcessCapture;
  readonly v3Audit: ProcessCapture;
  readonly policy: ProcessCapture;
  readonly coverageAudit: ProcessCapture;
  readonly noCoverageAudit: ProcessCapture;
}

async function captureRuns(directory: string, identity: AuditIdentity, coveragePath: string): Promise<CapturedRuns> {
  const v3Path = cliPath("fallow-v3");
  const v4Path = cliPath("fallow");
  const v3Version = captureCliVersion(v3Path, "3.59.1", "fallow-v3", directory);
  const v4Version = captureCliVersion(v4Path, APPROVED_V4_VERSION, "fallow-v4", directory);
  const [v3Schema, v4Schema] = await Promise.all([
    versionSchema(v3Path, "3.59.1", 1, directory, "fallow-v3"),
    versionSchema(v4Path, APPROVED_V4_VERSION, 2, directory, "fallow-v4"),
  ]);
  const v4ParseErrorGate = v4Schema.schema.supportsFailOnParseError;
  const v3Health = run(process.execPath, [v3Path, ...healthArgs(coveragePath)]);
  const v4Health = run(process.execPath, [v4Path, ...healthArgs(coveragePath, ".github/fallow/v4-config.json")]);
  const policyArgs = [v4Path, "architecture", "--config", ".github/fallow/policy-v4-config.json", "--only-rules", "policy-violation", "--format", "json", "--quiet"];
  if (v4ParseErrorGate) policyArgs.push("--fail-on-parse-error");
  const policy = run(process.execPath, policyArgs);
  const v3Audit = runLegacyAudit(identity.mergeBase, coveragePath);
  const coverageAudit = runAudit(identity.mergeBase, coveragePath, v4ParseErrorGate);
  const noCoverageAudit = runNoCoverageAudit(identity.mergeBase, identity.analyzedHead, v4ParseErrorGate);
  await Promise.all([
    captureReport(directory, "fallow-v3-health.json", v3Health),
    captureReport(directory, "fallow-v4-health.json", v4Health),
    captureReport(directory, "fallow-v3-audit-coverage.json", v3Audit),
    captureReport(directory, "fallow-v4-policy.json", policy),
    captureReport(directory, "fallow-v4-audit-coverage.json", coverageAudit),
    captureReport(directory, "fallow-v4-audit-no-coverage.json", noCoverageAudit),
  ]);
  return { v3Version, v4Version, v3Schema, v4Schema, v3Health, v4Health, v3Audit, policy, coverageAudit, noCoverageAudit };
}

function validateRuns(identity: AuditIdentity, runs: CapturedRuns): Record<string, unknown> {
  const v3Health = validateHealthReport(runs.v3Health.stdout, "3.59.1", 14, runs.v3Health.exitCode);
  const v4Health = validateHealthReport(runs.v4Health.stdout, APPROVED_V4_VERSION, 1, runs.v4Health.exitCode);
  const healthParity = compareHealthReports(v3Health, v4Health);
  const resolveCommitPrefix = (prefix: string): readonly string[] => resolveGitCommitPrefix(prefix);
  const v3Audit = validateAuditReport(runs.v3Audit.stdout, "3.59.1", 15, runs.v3Audit.exitCode, identity.mergeBase, identity.analyzedHead, {
    resolveCommitPrefix,
  });
  const parseErrorGateSupported = runs.v4Schema.schema.supportsFailOnParseError;
  const policy = validateArchitectureReport(runs.policy.stdout, APPROVED_V4_VERSION, 1, runs.policy.exitCode, parseErrorGateSupported);
  const coverageAudit = validateAuditReport(runs.coverageAudit.stdout, APPROVED_V4_VERSION, 1, runs.coverageAudit.exitCode, identity.mergeBase, identity.analyzedHead, {
    expectedCoverage: "measured", resolveCommitPrefix, requireParseErrorGate: parseErrorGateSupported,
  });
  const noCoverageAudit = validateAuditReport(runs.noCoverageAudit.stdout, APPROVED_V4_VERSION, 1, runs.noCoverageAudit.exitCode, identity.mergeBase, identity.analyzedHead, {
    expectedCoverage: "none", resolveCommitPrefix, requireParseErrorGate: parseErrorGateSupported,
  });
  return {
    evidenceSchemaVersion: 1,
    generatedAt: new Date().toISOString(),
    identity,
    tools: {
      v3: { ...runs.v3Version, cliSchemaVersion: runs.v3Schema.schema.schemaVersion, healthSchemaVersion: 14 },
      v4: { ...runs.v4Version, cliSchemaVersion: runs.v4Schema.schema.schemaVersion, supportsFailOnParseError: parseErrorGateSupported, healthSchemaVersion: 1, auditSchemaVersion: 1, architectureSchemaVersion: 1 },
    },
    healthParity,
    policy,
    audits: { v3Coverage: v3Audit, v4Coverage: coverageAudit, v4NoCoverage: noCoverageAudit },
  };
}

async function saveEvidence(directory: string, identity: AuditIdentity, summary: Record<string, unknown>): Promise<void> {
  await writeCapture(directory, "summary.json", `${JSON.stringify(summary, null, 2)}\n`);
  const markdown = summaryMarkdown(identity, summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown, "utf8");
  console.log(markdown);
}

function evidenceHasFailure(summary: Record<string, unknown>): boolean {
  const audits = object(summary.audits, "Fallow audit summaries");
  const legacy = object(audits.v3Coverage, "legacy coverage audit summary");
  const coverage = object(audits.v4Coverage, "Fallow 4 coverage audit summary");
  const noCoverage = object(audits.v4NoCoverage, "no-coverage audit summary");
  const policy = object(summary.policy, "Fallow policy summary");
  return [policy, legacy, coverage, noCoverage].some((report) => report.exitCode !== 0);
}

async function captureAndValidateEvidence(directory: string, identity: AuditIdentity, coveragePath: string): Promise<void> {
  const runs = await captureRuns(directory, identity, coveragePath);
  const summary = validateRuns(identity, runs);
  await saveEvidence(directory, identity, summary);
  if (evidenceHasFailure(summary)) process.exitCode = 1;
}

async function runEvidence(directory: string): Promise<void> {
  const identity = resolveIdentity();
  const coveragePath = process.env.FALLOW_COVERAGE_PATH ?? "coverage/coverage-final.json";
  await verifyCoverage(coveragePath);
  await captureAndValidateEvidence(directory, identity, coveragePath);
}

async function main(): Promise<void> {
  const directory = resolve(process.env.FALLOW_EVIDENCE_DIR ?? ".fallow-evidence");
  await mkdir(directory, { recursive: true });
  try {
    await runEvidence(directory);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeCapture(directory, "validation-error.txt", `${message}\n`);
    console.error(`Fallow evidence validation failed: ${message}`);
    process.exitCode = 1;
  }
}

await main();
