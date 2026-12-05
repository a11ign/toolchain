---
"@a11ign/toolchain": minor
---

The generated `.github/workflows/dependabot-auto.yml` no longer runs on `pull_request_target` (A11-534). Since 2026-12-04 GitHub refuses to start `pull_request_target` on a public repository unless an Actions policy allows it, so every `approve` and `withdraw` run ended `startup_failure` with no job. Every job now runs on `workflow_run` of `ci`, `main`'s copy. `approve` runs when a `ci` run that dependabot[bot] started completes for a `dependabot/` branch. It re-reads the pull request, and reads the update type from the `updated-dependencies` block of the first commit, because `dependabot/fetch-metadata` reads only a `pull_request` event. `withdraw` runs when a `ci` run that anyone else started is requested. `--check` now requires both trust policies to name `event_name: workflow_run` and the subject `repo:a11ign@320310787/<repo>@<id>:ref:refs/heads/main`. The approve policy keeps its `actor_id` and `actor` pins to dependabot[bot].

Each consumer must run `dependabot-config --write` and rewrite `.github/chainguard/dependabot-approve.sts.yaml` and `dependabot-guard.sts.yaml` to the new subject and event. Until then, `dependabot-config --check` fails on this release. The consumers are a11ign/agent-org, a11ign/a11ign, a11ign/lab and a11ign.github.io.
