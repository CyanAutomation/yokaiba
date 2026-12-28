# AGENTS.md

## Programmatic capability parity

- For each meaningful user-visible data read or domain action, provide a documented, typed, tested programmatic equivalent where appropriate. Share domain logic, validation, and authorization across callers. Do not weaken authorization, expose privileged operations outside existing authorization/trust boundaries, or add endpoints for presentation-only behavior. New features should demonstrate parity or document a concise rationale.
- This is a public puzzle service; keep REST, OpenAPI, and UTCP documentation aligned with the tested route implementations.

## Validation and Fallow changed-code review

Follow [local development guidance](docs/development.md), including Node.js and Rust toolchain pins, and retain the existing validation, Worker runtime import policy and coverage-aware Fallow gates. Fallow's repository-specific skill is [documented here](.github/skills/fallow/SKILL.md).

Install locked dependencies with `npm ci`. Before committing JavaScript or TypeScript changes, stage the intended changes and run:

```sh
npm run fallow:audit -- --staged --format json
```

Before pushing or declaring the pull request ready, also audit the entire committed branch delta against the actual target merge base. Refresh the target branch and generate current coverage as CI does.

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

Do not continue past a failed installation, test, missing merge base or audit execution error. Never reuse stale coverage. Run `npm run fallow:policy`, `npm run docs:check`, `npm run typecheck` and `npm run build` as appropriate in addition to coverage tests; retain all existing CI checks.

Inspect the JSON verdict rather than inferring clean from exit 0 (warnings can still be present). Exit 1 indicates findings or a failed gate; exit 2 or unusable output means analysis did not complete. Fix introduced error-level findings, explain warnings and inherited findings, and record both audit scopes and verdicts. Verify actual use before removing files or exports. Do not broaden ignores, weaken thresholds, skip tests, or conceal analyzer failures.
