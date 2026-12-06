// @ts-check
// command: version a merge's unreleased changesets onto a detached release commit and name the tags it earns
// THE VERSION LOGIC OF `.github/workflows/release-per-merge.yml`, kept in a script so a test can run it over a scratch repository.
//
// A RELEASE IS A COMMIT ON NO BRANCH. It sits on top of the merge that carried the changesets, holds the versions and changelogs
// `changeset version` wrote, and is reachable only from the tags. `main` is never written, so its own versions and changelogs lag
// the last tag and nothing reads them: the base of the next release is the TAG's tree, never `main`'s.
//
// WHAT HAS BEEN RELEASED, WITH SEVERAL PACKAGES AND NO SINGLE LAST TAG. `main` keeps every changeset file for ever, so "pending"
// would be everything. A release commit deletes from its parent every changeset that parent carried, so the files a release commit
// DELETED are the ones it consumed. Every release tag (`name@x.y.z`, or `vx.y.z` for a lone root package) points at a release
// commit; the UNION of what those commits deleted is what has been released, and what is unreleased is the present files minus
// that union. A package that was not released in a merge has its own tag from an earlier one, which is where its base comes from.
// This reads the old version-pull-request regime too: the merge of a "Version packages" pull request deleted what it consumed.
//
// THE LONE PACKAGE NEED NOT BE AT THE ROOT (a11ign/a11ign#3966). A repository that releases as one thing (a tag `vx.y.z` consumers pin) may keep its
// one versioned package in a subdirectory, in a layout with no workspace at the root (a11ign/lab: `packages/lab`, `private: true`). The caller names
// that directory (`lone-package-dir`); the package there is tagged `vx.y.z` exactly as a root package is, and under `kind: tag` is released though
// private. Where the caller names none, nothing here differs from before.
//
// WHAT IS REFUSED BEFORE A TAG EXISTS (parity with agent-org's own release, a11ign/a11ign#3964): a version that is not MAJOR.MINOR.PATCH, and a
// package whose CHANGELOG.md has no entry for the version it moved to. Both throw in `buildRelease`, before the release commit, so the bundle never
// leaves the `version` job: the `tag` job reads the same entry only to write the Release, and a tag with no Release is what this prevents.
//
// THE RELEASE COMMIT CARRIES THE TIP'S `.github/workflows` (a11ign/a11ign#4010). GitHub refuses a push, by `GITHUB_TOKEN`, of a commit whose
// `.github/workflows` differs from the TIP of the default branch ("refusing to allow a GitHub App to create or update workflow ... without
// `workflows` permission"), and it compares against the tip, NOT against the commit's parent. Measured 2026-10-07: a commit changing one
// `.txt` file was refused on an old parent and accepted on the tip's; an old parent with the tip's workflows was accepted; the REST API is
// refused identically. A release commit sits on the merge it releases, so any workflow file merged since made every tag push fail. The
// commit therefore takes its `.github/workflows` from the tip (`graftTipWorkflows`, `TIP`), and the `tag` job checks, before pushing, that
// the tip has not moved them again (`assertWorkflowsHeld`). The parent is still the merge released; only this one directory differs.
//
// A CALLER MAY CARRY FILES INTO THE RELEASE (a11ign/announcement-emulator: runtime bundles whose sums its package pins). `release-files` names an artifact the
// caller uploaded earlier in the run, and `after-version` a command the `version` job runs, in the repository root with RELEASE_FILES set to the downloaded
// artifact, after `changeset version` and before the release commit (`buildRelease`'s `afterVersion`): whatever it writes is in the commit that is tagged and
// published. The `tag` job attaches the artifact's `assets/` to the lone package's Release (`releaseAssets`). A caller that sets neither is unchanged.
//
// A RELEASE CARRIES A CYCLONEDX SBOM PER PACKAGE (a11ign/a11ign A11-546). Provenance says how a package was built, not what is in it. `kind: npm` builds
// each released package's SBOM BEFORE `changeset publish` (the `publish` job, from `pnpm deploy --prod`), so the refusal below stops a publish and
// never leaves a published version with nothing to show for what is in it. `sbomPlan` names the files a release is owed, `sbomCheck` refuses a release whose
// file is missing, unreadable, empty or lacks a direct dependency, and the `tag` job runs it again before it pushes a tag and attaches the files to the Release.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_BUMP = /:\s*(major|minor|patch)\s*$/;
const COMMITTER = ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com"];

/** @param {string} cwd @param {string[]} args */
function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** @param {string} a @param {string} b @returns {number} */
function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((version) => (SEMVER.exec(version) ?? []).slice(1).map(Number));
  return x.reduce((order, part, i) => order || part - y[i], 0);
}

/**
 * `name@x.y.z` for a package in a workspace, `vx.y.z` for the lone package at the root: changesets' own tag names.
 * @param {string} tag @returns {{ name: string | null, version: string } | null}
 */
export function parseReleaseTag(tag: string): { name: string | null; version: string; } | null {
  const at = tag.lastIndexOf("@");
  const [name, version] = at > 0 ? [tag.slice(0, at), tag.slice(at + 1)] : [null, tag.startsWith("v") ? tag.slice(1) : ""];
  return SEMVER.test(version) ? { name, version } : null;
}

/** @param {string} cwd @returns {{ tag: string, name: string | null, version: string }[]} */
function releaseTags(cwd: string): { tag: string; name: string | null; version: string; }[] {
  return git(cwd, ["tag", "--list"])
    .split("\n")
    .flatMap((tag) => {
      const parsed = parseReleaseTag(tag);
      return parsed ? [{ tag, ...parsed }] : [];
    });
}

/**
 * The changesets every release tag's commit consumed: the files it deleted from its first parent.
 * @param {string} cwd @returns {Set<string>}
 */
export function releasedChangesets(cwd: string): Set<string> {
  const commits = new Set(releaseTags(cwd).map(({ tag }) => git(cwd, ["rev-parse", `${tag}^{commit}`]).trim()));
  const consumed = new Set<string>();
  for (const commit of commits) {
    // A root commit has no parent to have deleted anything from. `rev-list` says so by printing nothing, where a failed `diff` could be anything.
    if (!git(cwd, ["rev-list", "--parents", "-n1", commit]).trim().includes(" ")) continue;
    const deleted = git(cwd, ["diff", "--name-only", "--diff-filter=D", `${commit}^1`, commit, "--", ".changeset"]);
    for (const path of deleted.split("\n")) if (path) consumed.add(path);
  }
  return consumed;
}

/** An empty changeset (`---` then `---`) names no release; counting it would run a release that versions nothing for ever. @param {string} text */
export function namesARelease(text: string) {
  const lines = text.split("\n");
  const fences = lines.flatMap((line, i) => (/^---\s*$/.test(line) ? [i] : []));
  return fences.length >= 2 && lines.slice(fences[0] + 1, fences[1]).some((line) => RELEASE_BUMP.test(line));
}

/** @param {string} cwd @returns {string[]} every changeset file in the tree, as repository paths */
function presentChangesets(cwd: string): string[] {
  return readdirSync(join(cwd, ".changeset"))
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => `.changeset/${file}`)
    .sort();
}

/**
 * @param {{ cwd: string, released?: (cwd: string) => Set<string> }} options `released` is what has been consumed; a test swaps it to show what the subtraction is for
 * @returns {{ present: string[], unreleased: string[] }} `unreleased` holds only those that name a release
 */
export function unreleasedChangesets({ cwd, released = releasedChangesets }: { cwd: string; released?: (cwd: string) => Set<string>; }): { present: string[]; unreleased: string[]; } {
  const present = presentChangesets(cwd);
  const consumed = released(cwd);
  const unreleased = present.filter((path) => !consumed.has(path) && namesARelease(readFileSync(join(cwd, path), "utf8")));
  return { present, unreleased };
}

/** @param {string} cwd @returns {{ name: string, dir: string, private: boolean, version: string }[]} */
function manifests(cwd: string): { name: string; dir: string; private: boolean; version: string; }[] {
  return git(cwd, ["ls-files", "--", ":(glob)package.json", ":(glob)**/package.json"])
    .split("\n")
    .filter(Boolean)
    .map((path) => {
      const manifest = JSON.parse(readFileSync(join(cwd, path), "utf8"));
      return { name: manifest.name, dir: dirname(path), private: manifest.private === true, version: manifest.version };
    });
}

/** The newest tag of each package. @param {string} cwd @returns {Map<string | null, { tag: string, version: string }>} */
function latestTags(cwd: string): Map<string | null, { tag: string; version: string; }> {
  /** @type {Map<string | null, { tag: string, version: string }>} */
  const latest: Map<string | null, { tag: string; version: string; }> = new Map();
  for (const { tag, name, version } of releaseTags(cwd)) {
    const best = latest.get(name);
    if (!best || compareVersions(version, best.version) > 0) latest.set(name, { tag, version });
  }
  return latest;
}

/**
 * The caller's `lone-package-dir`, as the repository-relative directory `manifests` reports. Empty is no lone package below the root.
 * @param {string | undefined} input @returns {string | null}
 */
export function loneDirOf(input: string | undefined): string | null {
  const named = (input ?? "").trim();
  if (!named) return null;
  const dir = posix.normalize(named).replace(/\/+$/, "") || ".";
  if (dir.startsWith("/") || dir === ".." || dir.startsWith("../")) throw new Error(`lone-package-dir is '${named}'; it is a directory inside the repository`);
  return dir;
}

/** The root package is the lone one until the caller names another directory, and then it is an ordinary package. @param {string} dir @param {string | null} loneDir */
const isLone = (dir: string, loneDir: string | null) => dir === (loneDir ?? ".");

/** A typo here would otherwise read as "the changesets move no releasable package", and a release that never happens says nothing. @param {string} cwd @param {string | null} loneDir */
function refuseUnknownLoneDir(cwd: string, loneDir: string | null) {
  if (loneDir !== null && !manifests(cwd).some(({ dir }) => dir === loneDir)) throw new Error(`lone-package-dir is '${loneDir}', and no package.json is tracked there`);
}

/**
 * The tag a package's next version is counted from: the HIGHEST of every tag that can be its own, the one under its name and, for the lone package, the `v<version>` one.
 * A root package that sat in a workspace and now stands alone carries both forms, and taking the named one first reads the older (a11ign/a11ign#4121: `@a11ign/screenreader-worker@0.2.0`
 * hid `v0.3.0`, so the next minor was the 0.3.0 that exists). A repository with one form has one candidate, and the answer is unchanged.
 * @param {Map<string | null, { tag: string, version: string }>} latest @param {{ name: string, dir: string }} pkg @param {string | null} loneDir
 */
function baseTag(latest: Map<string | null, { tag: string; version: string; }>, { name, dir }: { name: string; dir: string; }, loneDir: string | null) {
  const candidates = [latest.get(name), isLone(dir, loneDir) ? latest.get(null) : undefined].filter((tagged) => tagged !== undefined);
  return candidates.reduce((best, next) => (compareVersions(next.version, best.version) > 0 ? next : best), candidates[0]);
}

/** @param {string} cwd @param {string} file @param {(manifest: Record<string, unknown>) => void} edit */
function editManifest(cwd: string, file: string, edit: (manifest: Record<string, unknown>) => void) {
  const before = readFileSync(join(cwd, file), "utf8");
  const manifest = JSON.parse(before);
  edit(manifest);
  const after = `${JSON.stringify(manifest, null, 2)}\n`;
  // A manifest the edit did not change is left byte for byte, so a package with no tag and no moved pin is not reformatted into the release commit.
  if (JSON.stringify(JSON.parse(before)) !== JSON.stringify(manifest)) writeFileSync(join(cwd, file), after);
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/**
 * Where an exact pin on a package that moved back to its tag must move too. The merge pins `b` to `a@1.0.0` because `main` still reads 1.0.0; the rebase puts `a`
 * at its tag's 1.1.0, and a pin left at 1.0.0 is a version `changeset version` warns about and `pnpm install --lockfile-only` then looks for on the REGISTRY, where
 * an unpublished 1.0.0 is not (a11ign/a11ign#4023). Only a pin equal to the version `main` reads is moved: a range, `workspace:` or a pin elsewhere is the merge's own.
 * @param {string} cwd @param {Map<string | null, { tag: string, version: string }>} latest @param {string | null} loneDir
 * @returns {Map<string, { from: string, to: string }>} by package name
 */
function movedPins(cwd: string, latest: Map<string | null, { tag: string; version: string; }>, loneDir: string | null): Map<string, { from: string; to: string; }> {
  const moved = new Map();
  for (const { name, dir, version } of manifests(cwd)) {
    const to = baseTag(latest, { name, dir }, loneDir)?.version;
    if (to && to !== version) moved.set(name, { from: version, to });
  }
  return moved;
}

/** @param {Record<string, unknown>} manifest @param {Map<string, { from: string, to: string }>} moved */
function repinMoved(manifest: Record<string, unknown>, moved: Map<string, { from: string; to: string; }>) {
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = (manifest[field] ?? {}) as Record<string, string>;
    for (const [name, range] of Object.entries(dependencies)) {
      const pin = moved.get(name);
      if (pin?.from === range) dependencies[name] = pin.to;
    }
  }
}

/**
 * Put each tagged package back at its last release: that tag's version and that tag's changelog, so entries accumulate, and the exact pins on a package that moved
 * with it. A package with no tag keeps what the merge has. Only the version and those pins are taken: the rest of package.json is this merge's.
 * @param {{ cwd: string, loneDir: string | null }} options @returns {Map<string, string>} each package's version after, by directory
 */
function rebaseOnLastTags({ cwd, loneDir }: { cwd: string; loneDir: string | null; }): Map<string, string> {
  const latest = latestTags(cwd);
  const moved = movedPins(cwd, latest, loneDir);
  const versions = new Map();
  for (const { name, dir, version } of manifests(cwd)) {
    const tagged = baseTag(latest, { name, dir }, loneDir);
    const base = tagged?.version ?? version;
    editManifest(cwd, join(dir, "package.json"), (manifest) => {
      if (tagged) manifest.version = base;
      repinMoved(manifest, moved);
    });
    if (tagged) {
      const changelog = join(dir, "CHANGELOG.md");
      // `ls-tree` prints nothing for a package whose last release wrote no changelog, which `show` would call an error.
      if (git(cwd, ["ls-tree", "--name-only", tagged.tag, "--", changelog]).trim()) writeFileSync(join(cwd, changelog), git(cwd, ["show", `${tagged.tag}:${changelog.replace(/^\.\//, "")}`]));
    }
    versions.set(dir, base);
  }
  return versions;
}

/** @param {string} cwd @param {string[]} paths */
function removeFiles(cwd: string, paths: string[]) {
  for (const path of paths) rmSync(join(cwd, path), { force: true });
}

/**
 * `kind: npm` never releases a private package. `kind: tag` has no registry to protect one from, so it releases the private lone package, at the root
 * or where the caller named it (and then not at the root): the repository's own version (lab and control are `"private": true`, with `privatePackages: { version: true, tag: false }`).
 * @param {{ private: boolean, dir: string }} manifest @param {{ kind: "npm" | "tag", loneDir: string | null }} options
 */
const releasable = ({ private: isPrivate, dir }: { private: boolean; dir: string; }, { kind, loneDir }: { kind: "npm" | "tag"; loneDir: string | null; }) => !isPrivate || (kind === "tag" && isLone(dir, loneDir));

type ReleasedPackage = { name: string; dir: string; version: string; tag: string; lone: boolean };

/**
 * `lone` is what the tag job reads to mark the Release `--latest`: of several packages' Releases no one is "the" latest.
 * @param {{ cwd: string, before: Map<string, string>, kind: "npm" | "tag", loneDir: string | null }} versions @returns {ReleasedPackage[]}
 */
function packagesThatMoved({ cwd, before, kind, loneDir }: { cwd: string; before: Map<string, string>; kind: "npm" | "tag"; loneDir: string | null; }): ReleasedPackage[] {
  const after = manifests(cwd).filter(({ dir, version }) => before.get(dir) !== version);
  return after
    .filter((manifest) => releasable(manifest, { kind, loneDir }))
    .map(({ name, dir, version }) => ({ name, dir, version, lone: isLone(dir, loneDir), tag: isLone(dir, loneDir) ? `v${version}` : `${name}@${version}` }));
}

/**
 * Refuses a package that would be tagged without a Release to go with it. The tag is a promise the host acts on (`update-tool` moves to it), so a tag
 * whose notes cannot be written is worse than no release.
 * @param {string} cwd @param {ReleasedPackage} released
 */
function refuseUnreleasable(cwd: string, { name, dir, version }: ReleasedPackage) {
  if (!SEMVER.test(version)) throw new Error(`${name}: version '${version}' is not MAJOR.MINOR.PATCH, so no tag is cut`);
  const path = join(cwd, dir, "CHANGELOG.md");
  if (!existsSync(path)) throw new Error(`${name}: ${join(dir, "CHANGELOG.md")} does not exist, so ${version} has no release notes`);
  try {
    changelogEntry(readFileSync(path, "utf8"), version);
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`, { cause: error });
  }
}

/** The tree object of `.github/workflows` at `rev`, or "" where `rev` has none. Two revisions with the same value hold the same workflows. @param {string} cwd @param {string} rev */
export function workflowsTree(cwd: string, rev: string) {
  const [, , tree] = git(cwd, ["ls-tree", "-d", rev, "--", ".github/workflows"]).trim().split(/\s+/);
  return tree ?? "";
}

/**
 * Make HEAD's `.github/workflows` the tip's, amending HEAD, so GitHub reads no workflow change when HEAD is pushed (a11ign/a11ign#4010).
 * @param {{ cwd: string, tip: string }} options `tip` is any revision naming the default branch's tip, read as late as the caller can.
 * @returns {boolean} whether HEAD was amended
 */
export function graftTipWorkflows({ cwd, tip }: { cwd: string; tip: string; }): boolean {
  const wanted = workflowsTree(cwd, tip);
  if (wanted === workflowsTree(cwd, "HEAD")) return false;
  git(cwd, ["rm", "-rq", "--ignore-unmatch", "--", ".github/workflows"]);
  if (wanted) git(cwd, ["checkout", tip, "--", ".github/workflows"]);
  git(cwd, [...COMMITTER, "commit", "-q", "--amend", "--no-edit"]);
  return true;
}

/**
 * The refusal GitHub would make, said first and in words: the tip's workflows are not the commit's, so a push of it is going to be rejected.
 * @param {{ cwd: string, commit: string, tip: string }} options
 */
export function assertWorkflowsHeld({ cwd, commit, tip }: { cwd: string; commit: string; tip: string; }) {
  const [held, moved] = [workflowsTree(cwd, commit), workflowsTree(cwd, tip)];
  if (held === moved) return;
  throw new Error(`.github/workflows moved on the default branch after this release commit was built (commit ${held || "none"}, tip ${moved || "none"}); GitHub refuses a push of it, so no tag is pushed. Run the release again from the tip.`);
}

/**
 * @param {{ cwd: string, changesetVersion: (cwd: string) => void, afterVersion?: (cwd: string) => void, kind: "npm" | "tag", released?: (cwd: string) => Set<string>, lonePackageDir?: string, tip?: string }} options
 *   `changesetVersion` runs `changeset version` (and refreshes the lockfile) in `cwd`. `kind` is the caller's, and decides whether a private lone package is released.
 *   `afterVersion` is the caller's `after-version` command. It runs once, in `cwd`, only when a releasable package moved, after `changeset version` and before the release commit,
 *   so what it writes is in that commit. If it throws, no commit is made: the `version` job fails before any tag or publish.
 *   `lonePackageDir` is the caller's `lone-package-dir`: the package there is tagged `vx.y.z` as a root package is.
 *   `tip`, where given, is the revision whose `.github/workflows` the release commit takes (see the head of this file); the workflow reads it as late as it can.
 * @returns {{ released: false, reason: string } | { released: true, sha: string, packages: ReleasedPackage[] }}
 */
export function buildRelease({ cwd, changesetVersion, afterVersion, kind, released, lonePackageDir, tip }: { cwd: string; changesetVersion: (cwd: string) => void; afterVersion?: (cwd: string) => void; kind: "npm" | "tag"; released?: (cwd: string) => Set<string>; lonePackageDir?: string; tip?: string; }): { released: false; reason: string; } | { released: true; sha: string; packages: ReleasedPackage[]; } {
  const loneDir = loneDirOf(lonePackageDir);
  refuseUnknownLoneDir(cwd, loneDir);
  if (existsSync(join(cwd, ".changeset", "pre.json"))) throw new Error("pre-release mode (.changeset/pre.json) is not supported: every tag here is a plain x.y.z");
  const { present, unreleased } = unreleasedChangesets({ cwd, released });
  if (unreleased.length === 0) return { released: false, reason: "no changeset that no tag has consumed" };
  const before = rebaseOnLastTags({ cwd, loneDir });
  // The already-released go before `changeset version`, so it consumes the unreleased alone; the commit then holds NONE, which is what the next run reads.
  removeFiles(cwd, present.filter((path) => !unreleased.includes(path)));
  changesetVersion(cwd);
  removeFiles(cwd, presentChangesets(cwd));
  const packages = packagesThatMoved({ cwd, before, kind, loneDir });
  if (packages.length === 0) return { released: false, reason: "the changesets move no releasable package's version" };
  afterVersion?.(cwd);
  for (const released of packages) refuseUnreleasable(cwd, released);
  git(cwd, ["add", "-A"]);
  git(cwd, [...COMMITTER, "commit", "-q", "-m", `Release ${packages.map(({ tag }) => tag).join(", ")}`]);
  if (tip) graftTipWorkflows({ cwd, tip });
  return { released: true, sha: git(cwd, ["rev-parse", "HEAD"]).trim(), packages };
}

/** The changelog entry `changeset version` wrote for one version. @param {string} changelog @param {string} version */
export function changelogEntry(changelog: string, version: string) {
  let keep = false;
  const entry = [];
  for (const line of changelog.split("\n")) {
    if (line.startsWith("## ")) keep = line.slice(3).trim() === version;
    else if (keep) entry.push(line);
  }
  const text = entry.join("\n").trim();
  if (!text) throw new Error(`CHANGELOG.md has no entry for ${version}; changeset version wrote none`);
  return `${text}\n`;
}

/**
 * A repository with a lockfile has installed (the workflow ran `pnpm install --frozen-lockfile`) and runs its own `changeset`. One with none (agent-org:
 * no lockfile, no `packageManager`, `@changesets/cli` not a dependency) installed nothing, so the CLI is fetched at the version the caller names.
 * @param {string} cwd
 */
function changesetVersionInCi(cwd: string) {
  if (!existsSync(join(cwd, "pnpm-lock.yaml"))) {
    const cli = process.env.CHANGESETS_VERSION ?? "";
    if (!SEMVER.test(cli)) throw new Error(`CHANGESETS_VERSION is '${cli}'; a repository with no lockfile runs \`pnpm dlx @changesets/cli@<version>\`, and the version is MAJOR.MINOR.PATCH`);
    return void execFileSync("pnpm", ["dlx", `@changesets/cli@${cli}`, "version"], { cwd, stdio: "inherit" });
  }
  execFileSync("pnpm", ["exec", "changeset", "version"], { cwd, stdio: "inherit" });
  // `changeset version` leaves the lockfile; a frozen install of the release commit needs it to agree with the manifests.
  execFileSync("pnpm", ["install", "--lockfile-only"], { cwd, stdio: "inherit" });
}

/**
 * The caller's `after-version` command, run by `bash -eo pipefail -c` (the shell every step of the workflow runs in, so a failing line or pipe stage is a failure and not a status the
 * last line hides) in the repository root, with RELEASE_FILES set to the downloaded `release-files` artifact where the caller named one and unset where it did not. Its output goes
 * to the job's log, and a non-zero exit throws, so the release commit is never made.
 * @param {string} command @param {string} releaseFiles @returns {(cwd: string) => void}
 */
export function afterVersionCommand(command: string, releaseFiles: string): (cwd: string) => void {
  const env = { ...process.env };
  delete env.RELEASE_FILES;
  if (releaseFiles) env.RELEASE_FILES = releaseFiles;
  return (cwd) => void execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", command], { cwd, stdio: "inherit", env });
}

/**
 * What the lone package's Release is created with: every file directly in the `release-files` artifact's `assets/`, sorted. An artifact with none is refused, because a Release
 * that was meant to carry bundles and carries nothing is cut once and its tag cannot be moved.
 * @param {string} releaseFiles @returns {string[]}
 */
export function releaseAssets(releaseFiles: string): string[] {
  const dir = join(releaseFiles, "assets");
  if (!existsSync(dir)) throw new Error(`${releaseFiles} has no assets/ directory, so the Release would carry nothing`);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(dir, entry.name))
    .sort();
  if (files.length === 0) throw new Error(`${dir} holds no file, so the Release would carry nothing`);
  return files;
}

/**
 * What `pnpm/action-setup` and `actions/setup-node` need to be given. The action refuses a `version` beside a `packageManager` that differs, so it is
 * given the input only where there is no `packageManager`; `cache: pnpm` fails on a missing lockfile, so it is given only where there is one.
 * @param {{ cwd: string, pnpmVersion: string }} options @returns {{ "pnpm-version": string, cache: string }}
 */
export function pnpmSetup({ cwd, pnpmVersion }: { cwd: string; pnpmVersion: string; }): { "pnpm-version": string; cache: string; } {
  const { packageManager } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  if (!packageManager && !pnpmVersion) throw new Error("package.json has no packageManager and the pnpm-version input is empty, so pnpm/action-setup has no version to install");
  return { "pnpm-version": packageManager ? "" : pnpmVersion, cache: existsSync(join(cwd, "pnpm-lock.yaml")) ? "pnpm" : "" };
}

/** One package's SBOM files, named by the release manifest (`release.json`'s `.packages[]`). `files` is every file the package is owed, npm first. */
export type SbomEntry = { name: string; version: string; dir: string; tag: string; safe: string; file: string; pythonFile: string; requirements: string; files: string[] };

/** `@a11ign/judge` is `a11ign-judge`: the npm name with `@` dropped and `/` turned to `-`, so it is one path segment. @param {string} name */
const safeName = (name: string) => name.replace(/^@/, "").replace(/\//g, "-");

/** Whether `path` is the directory `dir` or lies inside it. The root directory holds every path. @param {string} dir @param {string} path */
const insideDir = (dir: string, path: string) => dir === "." || path.startsWith(`${dir}/`);

/**
 * The repository-relative path the caller's `python-requirements` names, or "" when it names none. An absolute path or one that leaves the repository is refused, as `lone-package-dir` is.
 * @param {string | undefined} input @returns {string}
 */
export function requirementsPathOf(input: string | undefined): string {
  const named = (input ?? "").trim();
  if (!named) return "";
  const path = posix.normalize(named);
  if (path.startsWith("/") || path === ".." || path.startsWith("../")) throw new Error(`python-requirements is '${named}'; it is a file inside the repository`);
  return path;
}

/**
 * The SBOM files a release is owed: `<safe name>-<version>.cdx.json` for every package, and `<safe name>-<version>.python.cdx.json` beside the one whose directory holds the
 * `python-requirements` file (the deepest such directory, so a package nested in another keeps its own). A requirements file no released package holds is owed to no one:
 * a release that does not move that package has nothing to say about its Python pins. A file that is not there is refused, because a typo would otherwise read as "no Python SBOM".
 * @param {{ cwd: string, packages: { name: string, version: string, dir: string, tag: string }[], pythonRequirements?: string }} options @returns {SbomEntry[]}
 */
export function sbomPlan({ cwd, packages, pythonRequirements }: { cwd: string; packages: { name: string; version: string; dir: string; tag: string; }[]; pythonRequirements?: string; }): SbomEntry[] {
  const requirements = requirementsPathOf(pythonRequirements);
  if (requirements && !existsSync(join(cwd, requirements))) throw new Error(`python-requirements is '${requirements}', and no file is there at the release commit`);
  const owner = packages.filter(({ dir }) => requirements && insideDir(dir, requirements)).sort((a, b) => b.dir.length - a.dir.length)[0];
  return packages.map(({ name, version, dir, tag }) => {
    const safe = safeName(name);
    const python = owner?.name === name && owner.dir === dir;
    const [file, pythonFile] = [`${safe}-${version}.cdx.json`, python ? `${safe}-${version}.python.cdx.json` : ""];
    return { name, version, dir, tag, safe, file, pythonFile, requirements: python ? requirements : "", files: python ? [file, pythonFile] : [file] };
  });
}

/** PEP 503 reads `Foo_Bar`, `foo.bar` and `foo-bar` as one name. @param {string} name */
const pythonName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

/** The names a requirements file asks for. A comment, an option (`-r`, `--index-url`) and a bare URL or VCS line (`git+https://...`) name none. @param {string} text @returns {string[]} */
export function requirementNames(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const name = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?![\w.+:/-])/.exec(line.trim())?.[1];
    return name ? [pythonName(name)] : [];
  });
}

type CycloneDx = { bomFormat?: unknown; components?: unknown };

/**
 * What is wrong with one SBOM file, as lines; none is a file that holds what the release is owed. A component of type `file` (syft lists each `package.json` it read as one) is not a
 * dependency, so an SBOM of nothing else is empty. `wanted` is each name the file must list.
 * @param {{ path: string, label: string, wanted: string[], normalise: (name: string) => string }} options @returns {{ problems: string[], listed: number }}
 */
function readSbom({ path, label, wanted, normalise }: { path: string; label: string; wanted: string[]; normalise: (name: string) => string; }): { problems: string[]; listed: number; } {
  if (!existsSync(path)) return { problems: [`${label}: missing, no such file`], listed: 0 };
  let bom: CycloneDx;
  try {
    bom = JSON.parse(readFileSync(path, "utf8")) as CycloneDx;
  } catch (error) {
    return { problems: [`${label}: unreadable, not JSON (${(error as Error).message})`], listed: 0 };
  }
  if (bom === null || typeof bom !== "object" || bom.bomFormat !== "CycloneDX") return { problems: [`${label}: bomFormat is not "CycloneDX"`], listed: 0 };
  const components = Array.isArray(bom.components) ? (bom.components as { name?: unknown; type?: unknown }[]) : [];
  const listed = new Set(components.filter(({ type, name }) => type !== "file" && typeof name === "string").map(({ name }) => normalise(name as string)));
  if (listed.size === 0) return { problems: [`${label}: empty, it lists no component`], listed: 0 };
  return { problems: wanted.filter((name) => !listed.has(normalise(name))).map((name) => `${label}: does not list its direct dependency ${name}`), listed: listed.size };
}

/**
 * THE REFUSAL (A11-546): every released package has its `.cdx.json` file in `dir`, a CycloneDX document that lists a component and every name in the package's own `dependencies`, read from
 * `<package dir>/package.json` at the release commit. The Python file, where one is owed, lists every name its requirements file asks for. Returns what each file showed, and every problem.
 * @param {{ cwd: string, dir: string, entries: SbomEntry[] }} options @returns {{ problems: string[], checked: string[] }}
 */
export function sbomCheck({ cwd, dir, entries }: { cwd: string; dir: string; entries: SbomEntry[]; }): { problems: string[]; checked: string[]; } {
  const [problems, checked]: [string[], string[]] = [[], []];
  const examine = (options: Parameters<typeof readSbom>[0]) => {
    const result = readSbom(options);
    problems.push(...result.problems);
    if (result.problems.length === 0) checked.push(`${options.label}: ${result.listed} components, lists ${options.wanted.length} direct dependencies`);
  };
  for (const entry of entries) {
    const manifest = JSON.parse(readFileSync(join(cwd, entry.dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    // An alias (`"foo": "npm:bar@1"`) is listed by the name it installs, `bar`, so it cannot be asked for by `foo`.
    examine({ path: join(dir, entry.file), label: `${entry.name}@${entry.version} ${entry.file}`, wanted: Object.entries(manifest.dependencies ?? {}).filter(([, range]) => !range.startsWith("npm:")).map(([name]) => name), normalise: (name) => name });
    if (!entry.pythonFile) continue;
    examine({ path: join(dir, entry.pythonFile), label: `${entry.name}@${entry.version} ${entry.pythonFile}`, wanted: requirementNames(readFileSync(join(cwd, entry.requirements), "utf8")), normalise: pythonName });
  }
  return { problems, checked };
}

/** @param {string} manifest the path of `release.json` @returns {{ name: string, version: string, dir: string, tag: string }[]} */
function releasedPackages(manifest: string): { name: string; version: string; dir: string; tag: string; }[] {
  const { packages } = JSON.parse(readFileSync(manifest, "utf8")) as { packages?: { name: string; version: string; dir: string; tag: string; }[] };
  if (!Array.isArray(packages)) throw new Error(`${manifest} has no packages list`);
  return packages;
}

/** @param {string | undefined} kind @returns {"npm" | "tag"} */
function kindOf(kind: string | undefined): "npm" | "tag" {
  if (kind !== "npm" && kind !== "tag") throw new Error(`KIND is '${kind}'; it is npm or tag`);
  return kind;
}

/** @param {Record<string, string>} outputs */
function setOutputs(outputs: Record<string, string>) {
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
}

/** Prints one tab-separated line per package (name, version, dir, tag, then its files), and, in a workflow, the whole plan as the `packages` output a matrix reads. @param {{ cwd: string, manifest: string }} options */
function sbomPlanCommand({ cwd, manifest }: { cwd: string; manifest: string; }) {
  const entries = sbomPlan({ cwd, packages: releasedPackages(manifest), pythonRequirements: process.env.PYTHON_REQUIREMENTS });
  for (const { name, version, dir, tag, files } of entries) console.log([name, version, dir, tag, ...files].join("\t"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `packages=${JSON.stringify(entries)}\n`);
}

/** Prints one line per file checked and exits 0, or names every problem, says what the refusal withholds, and exits 1. @param {{ cwd: string, dir: string, manifest: string, refusal: string }} options */
function sbomCheckCommand({ cwd, dir, manifest, refusal }: { cwd: string; dir: string; manifest: string; refusal: string; }) {
  const entries = sbomPlan({ cwd, packages: releasedPackages(manifest), pythonRequirements: process.env.PYTHON_REQUIREMENTS });
  const { problems, checked } = sbomCheck({ cwd, dir, entries });
  for (const line of checked) console.log(line);
  if (problems.length === 0) return;
  for (const problem of problems) console.error(`::error::${problem}`);
  console.error(`A release carries a CycloneDX SBOM that lists each package's direct dependencies, and ${problems.length} problem${problems.length === 1 ? "" : "s"} above. ${refusal}`);
  process.exitCode = 1;
}

/** `version`: build the release commit, write `release.json` beside the runner's temp files and say where it is. @param {string} cwd */
function versionCommand(cwd: string) {
  const afterVersion = process.env.AFTER_VERSION ? afterVersionCommand(process.env.AFTER_VERSION, process.env.RELEASE_FILES ?? "") : undefined;
  const result = buildRelease({ cwd, changesetVersion: changesetVersionInCi, afterVersion, kind: kindOf(process.env.KIND), lonePackageDir: process.env.LONE_PACKAGE_DIR, tip: process.env.TIP || undefined });
  if (!result.released) return setOutputs({ released: "false", reason: result.reason });
  const manifest = join(process.env.RUNNER_TEMP ?? tmpdir(), "release.json");
  writeFileSync(manifest, `${JSON.stringify(result, null, 2)}\n`);
  return setOutputs({ released: "true", sha: result.sha, manifest });
}

/** Each command of the workflow's steps, by the name the workflow gives it. */
const COMMANDS: Record<string, (cwd: string, args: string[]) => unknown> = {
  plan: (cwd) => setOutputs({ count: String(unreleasedChangesets({ cwd }).unreleased.length) }),
  setup: (cwd) => setOutputs(pnpmSetup({ cwd, pnpmVersion: process.env.PNPM_VERSION ?? "" })),
  version: versionCommand,
  "sbom-plan": (cwd, [manifest]) => sbomPlanCommand({ cwd, manifest }),
  "sbom-check": (cwd, [dir, manifest, refusal]) => sbomCheckCommand({ cwd, dir, manifest, refusal: refusal ?? "Nothing is released." }),
  "check-workflows": (cwd) => assertWorkflowsHeld({ cwd, commit: "HEAD", tip: process.env.TIP ?? "" }),
  assets: (_cwd, [releaseFiles]) => console.log(releaseAssets(releaseFiles).join("\n")),
  notes: (cwd, [dir, version]) => process.stdout.write(changelogEntry(readFileSync(join(cwd, dir, "CHANGELOG.md"), "utf8"), version)),
};

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) throw new Error(`unknown command '${command}': ${Object.keys(COMMANDS).join(", ")}`);
  run(process.cwd(), rest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
