import { captureProcess } from "./fallow-process.ts";

/** Return every commit object whose full SHA starts with a Fallow report's abbreviated SHA. */
export function resolveGitCommitPrefix(prefix: string, cwd = process.cwd()): readonly string[] {
  if (!/^[0-9a-f]{7,40}$/i.test(prefix)) throw new Error("Fallow report head SHA must be a 7–40 character hexadecimal commit prefix");
  const matches = captureProcess("git", ["rev-parse", `--disambiguate=${prefix.toLowerCase()}`], { cwd });
  if (matches.exitCode !== 0) throw new Error(`Could not resolve Fallow report head SHA: ${matches.stderr.trim()}`);
  const objects = [...new Set(matches.stdout.split(/\r?\n/).filter(Boolean))];
  const commits: string[] = [];
  for (const object of objects) {
    if (!/^[0-9a-f]{40}$/i.test(object)) throw new Error("Git returned an invalid object ID while resolving a Fallow report head");
    const type = captureProcess("git", ["cat-file", "-t", object], { cwd });
    if (type.exitCode !== 0) throw new Error(`Could not inspect Git object ${object}: ${type.stderr.trim()}`);
    if (type.stdout.trim() === "commit") commits.push(object.toLowerCase());
  }
  return commits;
}
