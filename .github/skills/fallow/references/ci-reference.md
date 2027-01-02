# Fallow CLI reference for this repository

The root `fallow` package is locked to 4.1.0 (CLI schema 2); the existing gate uses the `fallow-v3` alias locked to 3.59.1 (CLI schema 1). The installed binary's `--help` and `schema` output take precedence when a flag or report field changes.

## Common commands

Run commands through the repository's local executable:

```sh
./node_modules/.bin/fallow --format json --quiet
./node_modules/.bin/fallow dead-code --format json --quiet
./node_modules/.bin/fallow dead-code --format json --quiet --unused-exports
./node_modules/.bin/fallow duplication --format json --quiet
./node_modules/.bin/fallow health --format json --quiet --explain
./node_modules/.bin/fallow audit --format json --quiet --staged
```

The repository's established health, audit, and Worker policy checks remain on Fallow 3 until actual captured fixture parity is established. Use `npm run fallow:health:v4`, `npm run fallow:audit:v4`, `npm run fallow:policy:v4`, and `npm run fallow:evidence` for the separate Fallow 4 comparison.

For the complete branch audit, set `TARGET_BRANCH` to the confirmed PR target branch name (for example, `export TARGET_BRANCH=main` only for a PR targeting `main`). Ensure `origin` is the target repository; the fetch uses `FETCH_HEAD` from the explicitly fetched branch, not a possibly stale tracking ref. No target defaults are assumed.

```sh
(
  set -e
  : "${TARGET_BRANCH:?Set TARGET_BRANCH to the PR's actual target branch}"
  git check-ref-format "refs/heads/$TARGET_BRANCH"
  git fetch --no-tags origin "refs/heads/$TARGET_BRANCH"
  base="$(git merge-base HEAD FETCH_HEAD)"
  test -n "$base"
  ./node_modules/.bin/fallow audit --format json --quiet --base "$base"
)
```

- `fallow` runs the combined analysis.
- `dead-code` reports unused files, exports, types, and dependencies.
- `duplication` reports duplicated code.
- `health` reports complexity and health metrics.
- `audit` combines checks for changed files. Confirm the intended base ref exists first.
- `fix --dry-run --no-create-config` previews changes without creating a fallback config. The fix command can also modify configuration; inspect the full preview. Use `fix --yes --no-create-config` only after reviewing it and when applying changes is within the user's request.
- `schema` prints the CLI schema. Use it to inspect supported options and JSON envelopes for this installed version.

## JSON and exit status

Use `--format json --quiet` for machine-readable results. JSON is written to stdout; diagnostics remain on stderr. Preserve both streams and the process status.

- 0: analysis completed without an error-level finding; inspect the verdict for warnings.
- 1: findings or a requested gate failure; inspect the JSON report.
- 2: execution error, such as invalid configuration or parse failure.

Do not use `|| true` as a general wrapper. If CI must upload findings despite exit 1, handle that expected status explicitly and fail on execution errors or missing reports.

JSON result envelopes may include a top-level `kind`; use it to identify the result type. Consult `schema` rather than assuming that a field from another version exists.

## Scope flags

- `--changed-since REF`: limit findings to changed files since a Git ref. This is incremental review, not a full-project scan.
- `--production`: focus on production code and omit test/development analysis.
- Issue filters such as `--unused-exports` narrow the reported finding types.
- `--explain`: include metric definitions when supported by the selected command.
