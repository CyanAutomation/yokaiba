import { spawnSync } from "node:child_process";

export interface ProcessCapture {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export function captureProcess(
  executable: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): ProcessCapture {
  const child = spawnSync(executable, [...args], {
    cwd: options.cwd ?? process.cwd(),
    encoding: "utf8",
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  return { stdout: child.stdout ?? "", stderr: child.stderr ?? "", exitCode: child.status ?? 128 };
}
