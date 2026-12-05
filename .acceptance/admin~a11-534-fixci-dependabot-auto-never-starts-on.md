Refs A11-534 (step 1 of 3: the toolchain side)

The generated `.github/workflows/dependabot-auto.yml` runs on `workflow_run` of `ci` only, never on `pull_request_target`, which GitHub refuses to start on a public repository by default. `approve` runs when a `ci` run that dependabot[bot] started completes. It re-reads the pull request and reads the update type from Dependabot's commit metadata. `withdraw` runs when a `ci` run that anyone else started is requested. `--check` requires both trust policies to name `event_name: workflow_run` and the `ref:refs/heads/main` subject. The approve policy keeps its pins to dependabot[bot]'s id and login. This repository's own workflow and policies are regenerated and rewritten.

Acceptance:

```bash
# the generator, the scripts it carries (run by bash against a recorded gh), and the checker's policy rules
pnpm exec rstest run src/dependabot-auto.test.ts src/dependabot-config.test.ts scripts/dependabot-config.test.ts
# this repository's regenerated workflow and rewritten policies are what --check requires
pnpm run build
node dist/dependabot-config.mjs --check
# no trigger, condition or policy claim names pull_request_target any more (comments may say why it is not used)
! grep -n 'pull_request_target' .github/workflows/dependabot-auto.yml .github/chainguard/dependabot-approve.sts.yaml .github/chainguard/dependabot-guard.sts.yaml | grep -v ':\s*#'
# an approve policy still on pull_request_target is refused, naming the field
keep="$(mktemp -d)"
cp .github/chainguard/dependabot-approve.sts.yaml "$keep/"
sed -i 's/^  event_name: workflow_run$/  event_name: pull_request_target/' .github/chainguard/dependabot-approve.sts.yaml
if node dist/dependabot-config.mjs --check; then echo "an approve policy on pull_request_target was not refused"; exit 1; fi
cp "$keep/dependabot-approve.sts.yaml" .github/chainguard/dependabot-approve.sts.yaml
rm -r "${keep:?}"
node dist/dependabot-config.mjs --check
```

After merge (not a merge condition): the ticket's Done-when line "A Dependabot patch or minor pull request is approved by `dependabot-auto` in a run that starts, and the board names any workflow stuck in `startup_failure`." is run by an `agent` verifier that the board starts once the change is on main and installed (after step 2 regenerates agent-org's copy from this release and step 3 adds the detector). Its window is 7 days, since Dependabot opens updates weekly. It passes when it finds one `dependabot-auto` run on `workflow_run` in a11ign/agent-org, started by dependabot[bot], whose `approve` job succeeded and whose pull request carries an `octo-sts[bot]` APPROVED review with `<!-- dependabot-auto:approve -->`, and when the board's `needs_attention` names no workflow stuck in `startup_failure`. It records the result with `POST /api/after-merge/A11-534/<n>`. The ticket's "Decisions (the planner, 2026-12-05)" entry says reviewers do not block on it.

The `workflow_run` types are `[requested, completed]`, where `requested` starts only `withdraw`, per the ticket's "Decisions (Chairman, 2026-12-05)" entry. The test "a requested ci run never starts approve or red, only withdraw" asserts it.
