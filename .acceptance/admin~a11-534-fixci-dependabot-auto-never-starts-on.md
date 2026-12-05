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
