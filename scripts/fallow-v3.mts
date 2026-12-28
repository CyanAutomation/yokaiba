import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cliPath = require.resolve("fallow-v3/bin/fallow");
const result = spawnSync(process.execPath, [cliPath, ...process.argv.slice(2)], { stdio: "inherit" });

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
