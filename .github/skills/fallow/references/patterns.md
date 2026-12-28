# Fallow workflows for Yokaiba

## Full repository review

```sh
./node_modules/.bin/fallow dead-code --format json --quiet
./node_modules/.bin/fallow duplication --format json --quiet
./node_modules/.bin/fallow health --format json --quiet --explain
```

Read the issue arrays and analysis status. Trace potentially used exports, files, and dependencies before proposing removal.

## Review changed code

Stage the intended changes before each commit; audit the complete committed branch before pushing:

```sh
npm run fallow:audit -- --staged --format json
```

Set `TARGET_BRANCH` to the confirmed PR target branch name (for example, `export TARGET_BRANCH=main` only for a PR targeting `main`). Ensure `origin` is the target repository; the fetch uses `FETCH_HEAD` from the explicitly fetched branch, not a possibly stale tracking ref. No target defaults are assumed.

```sh
(
  set -e
  : "${TARGET_BRANCH:?Set TARGET_BRANCH to the PR's actual target branch}"
  git check-ref-format "refs/heads/$TARGET_BRANCH"
  git fetch --no-tags origin "refs/heads/$TARGET_BRANCH"
  base="$(git merge-base HEAD FETCH_HEAD)"
  test -n "$base"
  npm run test:coverage
  npm run fallow:audit -- --base "$base" --coverage coverage/coverage-final.json --format json
)
```

Stop on a failed fetch, missing merge base, failed test or invalid audit. Use freshly collected coverage. Read the structured verdict; exit 0 can mean clean or warning. These changed-code audits do not establish that the rest of the project is clean.

The repository keeps the existing Fallow 3 checks active while migration evidence is collected. To capture Fallow 4 health, architecture policy, and staged/full audits, run `npm run fallow:evidence` after generating coverage; it validates exact commit identity, versions, schemas, verdicts, and attribution counts and writes raw reports to `FALLOW_EVIDENCE_DIR`.

## Preview and apply cleanup

```sh
./node_modules/.bin/fallow fix --dry-run --no-create-config --format json --quiet
```

Review the proposed changes and the user's request. If applying them is authorized, run:

```sh
./node_modules/.bin/fallow fix --yes --no-create-config --format json --quiet
```

Then inspect the working-tree diff and report the exact removals. If the request was only to audit, stop at the preview.

## Investigate a finding

Use the installed CLI's `--help` or `schema` output to discover trace options available in the locked version. Trace the export, file, or dependency before concluding it is unused. Check dynamic loading, entry points, tests, scripts, and generated-code conventions.

## CI quality gate

Keep report generation, gate status, and report upload as distinct steps. A gate finding may return exit 1; allow that status only when a valid report was produced. Fail on exit 2, malformed JSON, or a missing report. Do not use a blanket `|| true` that also suppresses analyzer failures.
