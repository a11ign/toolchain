# @a11ign/toolchain

## 0.17.1

### Patch Changes

- 0e2e760: `dependabot-config --check` accepts the Dependabot Octo STS policies of a repository in `hey-proxie` as well as `a11ign`. The owners it knows are `OWNER_IDS` (`a11ign` 320310787, `hey-proxie` 365637711): the `sub`'s login picks the id it must carry and the owner the `job_workflow_ref` must name, a login not in the table is refused by name, and the two policies must name the same `owner/repo`. hey-proxie holds atomaut, transferred from `a11ign/agent-org`. A repository in a11ign is checked exactly as before.

## 0.17.0

### Minor Changes

- da31efb: `release-per-merge.yml` makes a CycloneDX SBOM for every package a `kind: npm` release publishes, and refuses a release that has none (A11-546). The `publish` job lays each package's production dependency tree down with `pnpm deploy --legacy --prod` and reads it with syft (`v1.57.0`, its action pinned by commit), before `changeset publish`, so a package whose SBOM is missing, empty, not CycloneDX, or without one of its direct `dependencies` stops the release with nothing published. The `tag` job checks again before it pushes a tag and attaches each package's `<name>-<version>.cdx.json` to its GitHub Release. A new `attest` job fetches each published tarball back from the registry and runs `actions/attest-sbom` on it, so `gh attestation verify <tarball> --owner <org> --predicate-type https://cyclonedx.org/bom` passes on what a consumer installs.
  
  A new input, `python-requirements`, names a requirements file inside a released package's directory; its pins get a second file, `<name>-<version>.python.cdx.json`, beside that package's, checked and attested the same way. Empty by default.
  
  EVERY caller's `release` job, `kind: tag` included, needs `attestations: write` beside its other permissions before it moves its pin to this release: a called workflow can keep or reduce a permission and never gain one, and GitHub checks the `attest` job's against the caller's before reading its `if:`, so a caller without it fails at startup. An npm caller also needs it to attest at all. `scripts/release-per-merge.ts` gains `sbom-plan` and `sbom-check`. `kind: tag` makes no SBOM.

## 0.16.0

### Minor Changes

- 3325f48: The generated `.github/workflows/dependabot-auto.yml` no longer runs on `pull_request_target` (A11-534). Since 2026-12-04 GitHub refuses to start `pull_request_target` on a public repository unless an Actions policy allows it, so every `approve` and `withdraw` run ended `startup_failure` with no job. Every job now runs on `workflow_run` of `ci`, `main`'s copy. `approve` runs when a `ci` run that dependabot[bot] started completes for a `dependabot/` branch. It re-reads the pull request, and reads the update type from the `updated-dependencies` block of the first commit, because `dependabot/fetch-metadata` reads only a `pull_request` event. `withdraw` runs when a `ci` run that anyone else started is requested. `--check` now requires both trust policies to name `event_name: workflow_run` and the subject `repo:a11ign@320310787/<repo>@<id>:ref:refs/heads/main`. The approve policy keeps its `actor_id` and `actor` pins to dependabot[bot].
  
  Each consumer must run `dependabot-config --write` and rewrite `.github/chainguard/dependabot-approve.sts.yaml` and `dependabot-guard.sts.yaml` to the new subject and event. Until then, `dependabot-config --check` fails on this release. The consumers are a11ign/agent-org, a11ign/a11ign, a11ign/lab and a11ign.github.io.

## 0.15.0

### Minor Changes

- 30709ee: `release-per-merge.yml` takes two optional inputs, `release-files` and `after-version`, so a caller can carry files into its release. `release-files` names an artifact the caller uploaded earlier in the same run: the `version` job downloads it, and the `tag` job downloads it and attaches its `assets/` files to the lone package's Release, in the one `gh release create` call, so the Release never exists without them. `after-version` is a shell command run in the `version` job, in the repository root, with `RELEASE_FILES` set to the downloaded artifact, after `changeset version` and before the release commit, only when a releasable package moved: what it writes is in the commit that is tagged and published, and a non-zero exit fails the job before any commit. Both default to empty, and a caller that sets neither releases exactly as before.

## 0.14.0

### Minor Changes

- 0ed1a5b: The generated `.github/workflows/dependabot-auto.yml` has a `concurrency` block (A11-254): the runs for one pull request share a group, and a newer pull-request event cancels the older run, so a rebase or a burst of pushes leaves one run and a person's push cancels an `approve` still running for the push before it. A `ci` completion is its own group, keyed by its run id, and is never cancelled, so a red `gate` is always commented. The template changed, so a consumer's `dependabot-config --check` goes red on this release until `dependabot-config --write` is run there.

## 0.13.0

### Minor Changes

- d69a40e: `dependabot-config --write` also writes `.github/workflows/dependabot-auto.yml` (A11-254), and `--check` fails when it has drifted. The workflow approves a Dependabot patch, minor or non-major GitHub Actions update as the Octo STS App when every commit on the pull request is Dependabot's, and hands it to `auto-arm.yml`'s `arm-approved`, so it merges when `gate` is green with no person. A major is never approved. It dismisses its own approvals when someone else pushes to the branch, reruns an infrastructure failure of `ci` once, and comments any other red `gate` with the failing jobs' error lines. `--check` also reads the repository's two hand-written Octo STS policies (`.github/chainguard/dependabot-approve.sts.yaml`, pinned to dependabot[bot]'s id and `main`'s copy of the workflow, and `dependabot-guard.sts.yaml`), fails when `auto-arm.yml` has no `arm-approved` job, and fails when any other workflow submits an approving review. A repository adopting this release needs the two policies before its `--check` passes.

## 0.12.0

### Minor Changes

- 89c8aa9: `dependabot-config` writes the directory of each local composite action (`.github/actions/<name>/action.yml`) into the repository's `github-actions` entry, beside `/`, as `directories:` of the one entry. Dependabot reads a local action's `uses:` only when its directory is named, so control's `actions/cache` pin inside its `ansible-collections` action, which the hand-written file covered, stays covered after A11-253 (a11ign/control#144). A repository with no local action gets the same file as before; the template changes only for one that has one, so a consumer's drift check goes red on this release only in control.

## 0.11.0

### Minor Changes

- 0a4b607: `dependabot-config` writes and checks every repository's `.github/dependabot.yml` from one template (A11-253): weekly at one fixed time, one `<ecosystem>-minor-and-patch` group per ecosystem with majors apart, the `deps` commit prefix, a seven-day cooldown, Dependabot's default labels, and the packages frozen by policy (`FROZEN`, exported as `./dependabot-frozen`) ignored in every npm entry beside the workspace's own packages. `--check` fails, with the diff and the `--write` command, when the committed file is not what `--write` produces. A repository's `.github/dependabot-extra.json` can add only an ignore with its reason, npm directories and a versioning strategy. The conventions A11-254 and A11-255 read are exported as `DEPENDABOT_GROUP_SUFFIX`, `DEPENDABOT_COMMIT_PREFIX` and `dependabotGroupName`. `readLayoutTree` takes the names of further files to read as text, and `workspacePackageNames` is exported from `./layout-check`.

## 0.10.2

### Patch Changes

- 007fb8f: New export `@a11ign/toolchain/refusal-owners-are-open`: the reader that checks a release gate's `REFUSED` strings and `::error` lines name an OPEN owning row. `refusalsInPackageJson`, `refusalsInWorkflow`, `refusalsInTree`, `ownersOf`, `findings`, `failures`, `describe` and `readIssueState` are the reader; `readIssueState(repo)` takes the repository a bare `#n` names, so the caller supplies its own. A `CLOSED` or unreadable owner fails, and only `OPEN` passes.

## 0.10.1

### Patch Changes

- 235d885: `withGitSandbox` throws `SandboxNotRemovedError`, naming the directory and the pid, when the sandbox directory is still there after its removal, so a surviving sandbox fails the test that made it instead of surfacing in another process's teardown. Removal is an optional third argument, `{ remove }`, a seam for that test; the default is unchanged. Closes a11ign/a11ign#5520.

## 0.10.0

### Minor Changes

- 2df8c57: `isolation-gate` no longer reads `layers.json`: it packs every `packages/*` directory that is not private, and a layer's checkout is no longer special-cased. The export `leftOutLayerCheckouts` is removed with it, and the gate's CLI no longer prints a "leaving out" line. A consumer that still calls `leftOutLayerCheckouts` must drop the call; a repository that keeps a layer checkout under `packages/` and does not want it packed must keep that checkout out of `packages/` itself.

## 0.9.0

### Minor Changes

- 1054d19: `lib/ci-changed` no longer classifies an `ansible` category: `ClassifyResult` loses the `ansible` field, `jobsFor` never returns `"ansible"`, and the CLI's output block no longer prints `ansible=`. The category was a change to `layers.json`, and each repository now checks its own playbooks. A consumer that read `steps.<id>.outputs.ansible` gets an empty value; the core's `ci.yml` reader is removed by a11ign/a11ign#4920.

## 0.8.0

### Minor Changes

- 20ed0ca: `walk-scope` takes the project's root from `A11IGN_PROJECT_ROOT` when it is set, so a repository can import `@a11ign/toolchain/lib/walk-scope` instead of keeping a declared copy of it. Without it `REPO_ROOT` is the directory two levels above the module, which installed as a dependency is the toolchain's own copy under the consumer's `node_modules`: a guard's `WALK_SCOPE` was then relative to the wrong tree and reads of the project were not observed. The value must be an absolute path to an existing directory (it is resolved to its real path, as the package-relative root is); a value that is not -- missing, a file, relative, or empty -- throws at import and names the value, rather than falling back to the toolchain's own tree. Unset, nothing changes (a11ign/a11ign#4873, following #4718 and agent-org#522).

## 0.7.1

### Patch Changes

- 845e189: `walk-scope`'s `NOT_WRAPPED.test` names `expectFailure` and `getTestContext`, the two functions Node 24 added to `node:test`, each with the reason it reads no path. Without them the enumeration test of every repository that lays this module goes red on a Node 24 host (a11ign/a11ign#4843).

## 0.7.0

### Minor Changes

- 00dad4f: The last two helpers are published as `./lib/<stem>` exports: `isolation-gate` (with its layers test) and `ci-changed`, moved from a11ign/a11ign. They import the seventeen of the earlier releases as siblings. Epic a11ign/a11ign#4425, phase 3, row 3 of 5.

## 0.6.0

### Minor Changes

- 3c100a1: Seven more helpers are published as `./lib/<stem>` exports: `changed-files`, `changed-packages`, `git-sandbox`, `local-import-closure`, `test-memory-cap`, `tree-wide-guard` and `walk-scope`, moved from a11ign/a11ign (`changed-packages` with its test). They import the ten of the previous release as siblings. Epic a11ign/a11ign#4425, phase 3, row 2 of 5.

## 0.5.0

### Minor Changes

- 1f7e16c: Ten leaf helpers are published as `./lib/<stem>` exports: `cli-flags`, `fixture-symbols`, `git-env`, `npm-cli-executable`, `product-home`, `sandbox-exhaustion`, `source-text`, `walk-scope-declaration`, `walk-scope-discovery` and `worktree-resolution`, moved from a11ign/a11ign with their tests (four `worktree-resolution` tests that exercise the core's caller stayed there). Epic a11ign/a11ign#4425, phase 3, row 1 of 5.

## 0.4.0

### Minor Changes

- f33a448: `boundary-check` is a second bin and a `./boundary-check` export beside `layout-check`: it LISTS every cross-repository reach in a repository (`cross-repo-import`, `tool-path`, `laid-source`), with the file, the line and the reached path, and never fails a build for one (exit 0; 2 only when the tree or the `--baseline` file is unreadable or the tree is empty). `--baseline` marks a listed crossing accepted and a line matching nothing stale; `--out` also writes the JSON report. Epic a11ign/a11ign#4425, phase 2.

## 0.3.3

### Patch Changes

- 0084430: The one-line `npx --yes --package @a11ign/toolchain js-to-ts` runs on a cold npm cache: it loads `typescript` from the repository being converted (as it already did for the `tsc` typecheck), then from beside the package, instead of a static `import ts from "typescript"`. `typescript` is an optional peer that `npx` does not install, so the import exited `ERR_MODULE_NOT_FOUND`. With no `typescript` anywhere the command now exits `2` and names the install command. A test runs the packed tarball's bin with no `typescript` beside it.

## 0.3.2

### Patch Changes

- 306490b: The repository's own `.mjs` are TypeScript, converted by its own `js-to-ts`: `eslint.config.ts` (ESLint 10 reads it through `jiti`, now a dev dependency), `scripts/changeset-required.ts` and `scripts/release-per-merge.ts`, which the workflows run with the runner's Node (type stripping, no install). The published package is unchanged. The ratchet baseline is empty, so any new `.js`/`.mjs`/`.cjs` fails `mjs-ratchet`, and `mjs-ratchet.repo.test.ts` pins that end state instead of a count above zero.

## 0.3.1

### Patch Changes

- 3eef0c1: The one-line `npx --yes --package @a11ign/toolchain layout-check` resolves on a cold npm cache again: the optional `typescript` peer is `^6.0.3 || ^7.0.0`, not `^6.0.3`. 0.2.0 and 0.3.0 exited 1 with `ERESOLVE`, because `@rslib/core` peers `typescript` `^5 || ^6 || ^7`, npm takes the newest (7.x), and the toolchain's own peer excluded it. 0.1.8 had no `typescript` peer and ran. A test now pins the README line and the peer against the other declared peers' `typescript` ranges.

## 0.3.0

### Minor Changes

- 3b81a2b: `tsconfig.base.json` now sets `erasableSyntaxOnly` and `rewriteRelativeImportExtensions`, as ADR 0043 Decision 8 assigns it. A repository extending the base can type-check the `./x.ts` imports `js-to-ts` writes, and is refused an enum, a namespace or a parameter property (TS1294), the syntax a host's type-stripping Node will not run. A consumer meets the second the day it bumps to this release: fix the declaration (a class with a parameter property becomes a field and an assignment in the constructor), or set `"erasableSyntaxOnly": false` in its own `tsconfig.json` until it does.

## 0.2.0

### Minor Changes

- 7f47388: New export `@a11ign/toolchain/js-to-ts` and bin `js-to-ts`: `npx --yes --package @a11ign/toolchain js-to-ts` renames a repository's `.mjs`/`.cjs`/`.js` sources to `.ts` (`git mv`), converts their JSDoc to annotations with TypeScript's `annotateWithTypeFromJSDoc` fix, rewrites every path that named a renamed file (imports become `./x.ts`), runs `tsc --noEmit`, and prints the residue by file and error code. `--exclude <path>` (repeatable) skips a file or directory, `--dry-run` writes nothing, a second run changes nothing, and the files edited outside the converted set are printed. `typescript` 6.x is now an optional peer dependency; the command refuses under TypeScript 7, which has no JavaScript API.
  
  The `js-to-ts` bin begins with `#!/usr/bin/env node`, so the one-line `npx --yes --package @a11ign/toolchain js-to-ts` form runs without `node` in front.

## 0.1.8

### Patch Changes

- 0222c1a: The `layout-check` bin begins with `#!/usr/bin/env node` and is executable, so the one-line `npx --yes --package @a11ign/toolchain layout-check` form works: 0.1.5 shipped it without, `sh` read `import { … }` as a command and exited 2 (`import: not found`). A test now runs every `bin` through a symlink with no `node` in front, as npx does.

## 0.1.7

### Patch Changes

- c6c55fb: The release packs a built `dist` again. Flattening the package to the repository root dropped its `prepack`, so 0.1.6 was published with 4 files and every `exports` target and the `layout-check` bin pointed at a directory it did not hold. `package.json` has `"prepack": "rslib build"` back, and CI's `checks` job runs `pnpm run pack-check`, which refuses a tarball missing any `exports` target or `bin` path, read from `npm pack --dry-run --json` after removing `dist`. The layout check in CI runs the build of the tree rather than the registry's `latest`. Use 0.1.5 or 0.1.7 and later; 0.1.6 is unusable.

## 0.1.6

### Patch Changes

- 376254e: The repository holds the package at its root: `src/`, `rslib.config.ts`, `tsconfig.base.json` and the one README no longer sit under `packages/toolchain/`, and the workspace file and the second README are gone. The published package is unchanged: every `exports` key, the `layout-check` bin and `tsconfig.base.json` keep their names. The manifest drops `repository.directory`, and CI runs the published `layout-check` on the repository's own tree.

## 0.1.0

### Minor Changes

- 8412968: First release from its own repository, `a11ign/toolchain` (ADR 0043). The one test and build toolchain every a11ign repository shares: the rstest config as a function of `root`, `include`, extra worker preloads and extra rerun triggers; the `node:test` shim and alias hook (each a built entry, loaded by path from `node_modules`); the `json` run record and the verdict reporter; the child-coverage merge; the Rslib library preset and the helper that derives a package's entries from its own `exports`; and the shared `tsconfig.base.json`. Licensed `Apache-2.0`.
