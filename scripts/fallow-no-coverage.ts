import { randomUUID } from "node:crypto";
import { existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { captureProcess, type ProcessCapture } from "./fallow-process.ts";

export function runInTemporaryWorktree(
  repositoryRoot: string,
  commit: string,
  runAtRoot: (worktreeRoot: string) => ProcessCapture,
): ProcessCapture {
  const worktreeRoot = resolve(tmpdir(), `fallow-no-coverage-${randomUUID()}`);
  const added = captureProcess("git", ["worktree", "add", "--quiet", "--detach", worktreeRoot, commit], { cwd: repositoryRoot });
  if (added.exitCode !== 0) throw new Error(`Could not create no-coverage worktree: ${added.stderr.trim()}`);
  try {
    const dependencies = resolve(repositoryRoot, "node_modules");
    if (existsSync(dependencies)) {
      symlinkSync(dependencies, resolve(worktreeRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    }
    return runAtRoot(worktreeRoot);
  } finally {
    const removed = captureProcess("git", ["worktree", "remove", "--force", worktreeRoot], { cwd: repositoryRoot });
    if (removed.exitCode !== 0) throw new Error(`Could not remove no-coverage worktree: ${removed.stderr.trim()}`);
  }
}
