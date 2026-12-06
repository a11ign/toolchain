import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterVersionCommand, assertWorkflowsHeld, buildRelease, changelogEntry, loneDirOf, namesARelease, parseReleaseTag, releaseAssets, requirementNames, sbomCheck, sbomPlan, unreleasedChangesets, workflowsTree } from "./release-per-merge.ts";
import { declareModule, TYPE_STRIPPING_ENV } from "./node-with-types.ts";

// WHAT THIS PINS, AND HOW IT READS THE WORKFLOW. `release-per-merge.yml` is read as YAML and judged on STRUCTURE (keys, permissions, `needs`,
// `if`), never on words: the file's comments explain WHY in the very words a text match would find. The version logic is not read at all:
// it is RUN, over a scratch git repository whose tags and changesets this file makes, with the real `changeset version`.

const require = createRequire(import.meta.url);
const WORKFLOW = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "release-per-merge.yml");

type Step = { run?: string; uses?: string; with?: Record<string, unknown>; if?: string };
type Job = { needs?: string | string[]; if?: string; environment?: string; permissions?: Record<string, string>; steps?: Step[] };
export type Workflow = { on?: Record<string, unknown>; permissions?: Record<string, string>; concurrency?: { group?: string; "cancel-in-progress"?: unknown }; jobs: Record<string, Job> };

const real = (): Workflow => parse(readFileSync(WORKFLOW, "utf8")) as Workflow;
const needsOf = (job: Job): string[] => [job.needs ?? []].flat();
const runOf = (job: Job): string => (job.steps ?? []).map((step) => step.run ?? "").join("\n");
const permissionsOf = (job: Job, workflow: Workflow): Record<string, string> => job.permissions ?? workflow.permissions ?? {};

/** Every job `name` waits for, directly or not. */
function waitsFor(workflow: Workflow, name: string): Set<string> {
  const seen = new Set<string>();
  const stack = needsOf(workflow.jobs[name] ?? {});
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...needsOf(workflow.jobs[next] ?? {}));
  }
  return seen;
}

/** A `git push` whose every ref is a tag is the release; any other push writes a branch. */
const pushesABranch = (run: string): boolean => run.split("\n").some((line) => /\bgit push\b/.test(line) && !/refs\/tags\//.test(line));
const forcesAPush = (run: string): boolean => run.split("\n").some((line) => /\bgit push\b/.test(line) && /(\s-f\b|--force)/.test(line));
const writesAnything = (job: Job, workflow: Workflow): boolean =>
  Object.values(permissionsOf(job, workflow)).includes("write") || /\bgit push\b|\bgh release\b/.test(runOf(job));

/** The properties the issue names, each as the text a refusal carries. An empty list is the workflow being as the direction says. */
export function violations(workflow: Workflow): string[] {
  const found: string[] = [];
  const jobs = Object.entries(workflow.jobs);
  const triggers = Object.keys(workflow.on ?? {});
  if (triggers.length !== 1 || triggers[0] !== "workflow_call") found.push(`trigger: ${triggers.join(",")} is not workflow_call alone, so something can run it from a branch`);
  for (const [name, job] of jobs) {
    if (permissionsOf(job, workflow)["pull-requests"] === "write") found.push(`version pull request: ${name} holds pull-requests: write`);
    if ((job.steps ?? []).some((step) => /changesets\/action/.test(step.uses ?? ""))) found.push(`version pull request: ${name} uses changesets/action`);
    if (/gh pr create|gh pr edit/.test(runOf(job))) found.push(`version pull request: ${name} opens a pull request`);
    if (pushesABranch(runOf(job))) found.push(`branch push: ${name} pushes something that is not a tag`);
    if (forcesAPush(runOf(job))) found.push(`forced push: ${name} forces a push, and a tag is never moved`);
  }
  found.push(...publishViolations(workflow), ...gateViolations(workflow), ...concurrencyViolations(workflow));
  return found;
}

function publishViolations(workflow: Workflow): string[] {
  const found: string[] = [];
  const holders = Object.entries(workflow.jobs).filter(([, job]) => permissionsOf(job, workflow)["id-token"] === "write");
  // `publish` mints the npm token and `attest` mints the attestation's: those two, each in the environment limited to `main`, and no other job.
  const names = holders.map(([name]) => name).sort();
  if (names.join() !== "attest,publish") found.push(`publish permission: ${names.join(",") || "no job"} hold id-token: write, expected exactly the publishing one and the attesting one`);
  for (const [name, job] of holders) {
    if (job.environment !== "npm-publish") found.push(`publish permission: ${name} holds id-token: write outside the npm-publish environment`);
    if (!/inputs\.kind == 'npm'/.test(job.if ?? "")) found.push(`publish permission: ${name} holds id-token: write and is not restricted to the npm kind`);
  }
  return found;
}

function gateViolations(workflow: Workflow): string[] {
  const found: string[] = [];
  const gate = workflow.jobs.gate;
  if (!gate) return ["gate wait: there is no gate job"];
  if (writesAnything(gate, workflow)) found.push("gate wait: the gate job itself writes");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== "gate" && writesAnything(job, workflow) && !waitsFor(workflow, name).has("gate")) found.push(`gate wait: ${name} writes without waiting for gate`);
  }
  return found;
}

function concurrencyViolations(workflow: Workflow): string[] {
  const { concurrency } = workflow;
  if (!concurrency?.group) return ["concurrency: no group, so two releases can run at once"];
  return concurrency["cancel-in-progress"] === false ? [] : ["concurrency: cancel-in-progress is not false, so a release can be cancelled half way"];
}

const mutate = (change: (workflow: Workflow) => void): Workflow => {
  const workflow = real();
  change(workflow);
  return workflow;
};

test("the workflow is as the direction says: no property violated", () => {
  const workflow = real();
  assert.deepEqual(Object.keys(workflow.on ?? {}), ["workflow_call"], "positive control: the trigger block was found and read");
  assert.ok(Object.keys(workflow.jobs).length >= 4, "positive control: the jobs were found, so an empty list below is a pass and not an empty read");
  assert.deepEqual(violations(workflow), []);
});

test("the publish and attest jobs hold the OIDC permission, each in the environment limited to main, and the other jobs never hold it", () => {
  const workflow = real();
  const holders = Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.["id-token"] === "write");
  assert.deepEqual(holders.map(([name]) => name), ["publish", "attest"]);
  for (const [, job] of holders) assert.equal(job.environment, "npm-publish");
});

test("every property has a control that is REFUSED, naming the property", () => {
  const controls: [string, Workflow, RegExp][] = [
    ["a trigger that can run from a branch", mutate((w) => void (w.on = { workflow_call: {}, workflow_dispatch: {} })), /^trigger:/],
    ["a branch push", mutate((w) => void w.jobs.tag.steps?.push({ run: "git push origin HEAD:main" })), /^branch push: tag/],
    ["a forced tag push", mutate((w) => void w.jobs.tag.steps?.push({ run: "git push --force origin sha:refs/tags/x" })), /^forced push: tag/],
    ["a version pull request step", mutate((w) => void w.jobs.version.steps?.push({ uses: "changesets/action@v1" })), /^version pull request: version uses changesets\/action/],
    ["a pull request permission", mutate((w) => void (w.jobs.tag.permissions = { contents: "write", "pull-requests": "write" })), /^version pull request: tag holds pull-requests: write/],
    ["the gate wait removed", mutate((w) => void (w.jobs.version.needs = [])), /^gate wait: version writes without waiting for gate|^gate wait: tag writes/],
    ["the gate job removed", mutate((w) => void delete w.jobs.gate), /^gate wait: there is no gate job/],
    ["the publish permission on the tag kind", mutate((w) => void (w.jobs.publish.if = "needs.version.outputs.released == 'true'")), /^publish permission: publish .* not restricted to the npm kind/],
    ["the publish permission on a second job", mutate((w) => void (w.jobs.version.permissions = { contents: "read", "id-token": "write" })), /^publish permission: attest,publish,version hold id-token/],
    ["the attest job outside its environment", mutate((w) => void delete w.jobs.attest.environment), /^publish permission: attest holds id-token: write outside the npm-publish environment/],
    ["the attest job on the tag kind", mutate((w) => void (w.jobs.attest.if = "needs.version.outputs.released == 'true'")), /^publish permission: attest .* not restricted to the npm kind/],
    ["the publish job outside its environment", mutate((w) => void delete w.jobs.publish.environment), /^publish permission: publish holds id-token: write outside the npm-publish environment/],
    ["a release that can be cancelled", mutate((w) => void (w.concurrency = { group: "release", "cancel-in-progress": true })), /^concurrency: cancel-in-progress/],
    ["no concurrency at all", mutate((w) => void delete w.concurrency), /^concurrency: no group/],
  ];
  for (const [what, workflow, property] of controls) {
    const found = violations(workflow);
    assert.ok(found.some((line) => property.test(line)), `${what}: expected a refusal matching ${property}, got ${JSON.stringify(found)}`);
  }
});

// ---- the version logic, run over a scratch repository ------------------------------------------------------------------------------

function sh(cwd: string, command: string, args: string[]): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
const git = (cwd: string, ...args: string[]): string => sh(cwd, "git", args);

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

const manifest = (name: string, extra: Record<string, unknown> = {}): string => `${JSON.stringify({ name, version: "1.0.0", ...extra }, null, 2)}\n`;

/** The real `changeset version`, run from this repository's own install. */
function changesetVersion(cwd: string): void {
  sh(cwd, process.execPath, [require.resolve("@changesets/cli/bin.js"), "version"]);
}

function commit(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message);
}

/** A repository the way a workspace repository stands after its last release: `a` and `b` public, `p` private, all at 1.0.0 and tagged. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  git(root, "init", "-q", "-b", "main");
  write(root, "package.json", manifest("workspace", { private: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  for (const [dir, extra] of [["a", {}], ["b", {}], ["p", { private: true }]] as const) write(root, `packages/${dir}/package.json`, manifest(dir, extra));
  write(root, ".changeset/README.md", "# Changesets\n");
  write(root, ".changeset/config.json", JSON.stringify({ changelog: require.resolve("@changesets/cli/changelog"), commit: false, access: "public", baseBranch: "main", privatePackages: { version: false, tag: false } }));
  commit(root, "baseline");
  commit(root, "the release of the baseline");
  git(root, "tag", "a@1.0.0");
  git(root, "tag", "b@1.0.0");
  return root;
}

function changeset(root: string, file: string, bumps: Record<string, string>): void {
  const frontmatter = Object.entries(bumps).map(([name, bump]) => `"${name}": ${bump}`).join("\n");
  write(root, `.changeset/${file}.md`, `---\n${frontmatter}\n---\n\n${file} says what changed\n`);
  commit(root, `merge ${file}`);
}

/** What the workflow does around `buildRelease`: on a detached HEAD, tag each package at the release commit, and leave `main` where it was. */
function cut(root: string, released?: (cwd: string) => Set<string>) {
  const main = git(root, "rev-parse", "main").trim();
  git(root, "checkout", "-q", "--detach");
  try {
    const result = buildRelease({ cwd: root, changesetVersion, kind: "npm", released });
    if (result.released) for (const { tag } of result.packages) git(root, "tag", tag);
    return { result, main };
  } finally {
    git(root, "checkout", "-q", "-f", "main");
  }
}

const tags = (root: string): string[] => git(root, "tag", "--list").split("\n").filter(Boolean).sort();
const versionOf = (root: string, rev: string, dir: string): string => JSON.parse(git(root, "show", `${rev}:packages/${dir}/package.json`)).version;

/** The property the control is red on: a release made when nothing new was merged. */
const reReleases = (result: { released: boolean; packages?: { tag: string }[] }): string[] =>
  result.released ? [`re-releases ${result.packages?.map(({ tag }) => tag).join(", ")} for a merge carrying no new changeset`] : [];

function inScratch<T>(body: (root: string) => T): T {
  const root = workspace();
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a merge carrying two unreleased changesets makes ONE version, tags only the package they name, and leaves main alone", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    changeset(root, "two", { a: "patch" });
    const { result, main } = cut(root);
    assert.ok(result.released, "positive control: a release was made");
    assert.deepEqual(result.packages.map(({ tag }) => tag), ["a@1.1.0"], "one version for both changesets (minor wins over patch), and b did not move");
    assert.deepEqual(tags(root), ["a@1.0.0", "a@1.1.0", "b@1.0.0"]);
    assert.equal(git(root, "rev-parse", "main").trim(), main, "main was not written");
    assert.equal(git(root, "branch", "--contains", result.sha).trim(), "", "the release commit is on no branch");
    assert.equal(git(root, "rev-parse", `${result.sha}^1`).trim(), main, "it sits on top of the merge");
    assert.equal(versionOf(root, result.sha, "a"), "1.1.0");
    assert.equal(versionOf(root, "main", "a"), "1.0.0", "main's own version lags the tag");
    assert.match(git(root, "show", `${result.sha}:packages/a/CHANGELOG.md`), /## 1\.1\.0/);
    assert.equal(git(root, "ls-tree", "--name-only", result.sha, ".changeset/").split("\n").filter((f) => f.endsWith(".md") && !f.endsWith("README.md")).length, 0, "the release commit holds no changeset: that is what the next run reads");
  });
});

test("a merge after it with no changeset of its own makes NO tag, though main still carries the released ones", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    changeset(root, "two", { a: "patch" });
    cut(root);
    const before = tags(root);
    write(root, "README.md", "a merge with no changeset\n");
    commit(root, "docs only");
    assert.equal(unreleasedChangesets({ cwd: root }).present.length, 2, "positive control: both released changesets are still on main, so only the subtraction keeps them from being pending");
    const { result } = cut(root);
    assert.equal(result.released, false);
    assert.deepEqual(tags(root), before);
    assert.deepEqual(reReleases(result), []);
  });
});

test("CONTROL: the same repository with the 'already consumed' subtraction removed re-releases, and is RED", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    changeset(root, "two", { a: "patch" });
    cut(root);
    write(root, "README.md", "a merge with no changeset\n");
    commit(root, "docs only");
    const { result } = cut(root, () => new Set());
    assert.ok(result.released, "without the subtraction the two released changesets are pending again");
    assert.match(reReleases(result)[0] ?? "", /re-releases a@1\.2\.0 for a merge carrying no new changeset/);
  });
});

test("the next package to release is versioned from its OWN last tag, and a package that did not move keeps its changelog", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    const first = cut(root).result;
    changeset(root, "three", { b: "patch" });
    const { result } = cut(root);
    assert.ok(first.released && result.released);
    assert.deepEqual(result.packages.map(({ tag }) => tag), ["b@1.0.1"], "only b has a pending changeset, so only b is tagged");
    assert.equal(versionOf(root, result.sha, "a"), "1.1.0", "a is at its own last tag in this release commit, not at main's 1.0.0");
    const changelog = git(root, "show", `${result.sha}:packages/a/CHANGELOG.md`);
    assert.equal(changelog.match(/## 1\.1\.0/g)?.length, 1, "a's entry is carried once, not repeated");
    assert.deepEqual(tags(root), ["a@1.0.0", "a@1.1.0", "b@1.0.0", "b@1.0.1"]);
  });
});

const dependencyOf = (root: string, rev: string, pin: { dir: string; field: string; name: string }): string => JSON.parse(git(root, "show", `${rev}:packages/${pin.dir}/package.json`))[pin.field][pin.name];

test("an exact pin on a package that moved to its tag moves with it, so the lockfile refresh never asks the registry for the version main still reads (a11ign/a11ign#4023)", () => {
  inScratch((root) => {
    write(root, "packages/b/package.json", manifest("b", { dependencies: { a: "1.0.0" }, devDependencies: { p: "1.0.0" }, peerDependencies: { a: "^1.0.0" } }));
    commit(root, "b pins a exactly, as main does");
    changeset(root, "one", { a: "minor" });
    const first = cut(root).result;
    changeset(root, "three", { b: "patch" });
    const { result } = cut(root);
    assert.ok(first.released && result.released, "positive control: both releases were made, so the second runs over a main whose a is behind its tag");
    assert.equal(versionOf(root, result.sha, "a"), "1.1.0", "positive control: a is at its tag, which is what leaves main's pin behind");
    assert.equal(dependencyOf(root, result.sha, { dir: "b", field: "dependencies", name: "a" }), "1.1.0", "the exact pin follows a to its tag");
    assert.equal(dependencyOf(root, result.sha, { dir: "b", field: "peerDependencies", name: "a" }), "^1.0.0", "a range is the merge's own and is left");
    assert.equal(dependencyOf(root, result.sha, { dir: "b", field: "devDependencies", name: "p" }), "1.0.0", "a package that did not move keeps its pin");
  });
});

test("a changeset naming only a private package releases nothing and writes no commit", () => {
  inScratch((root) => {
    changeset(root, "private", { p: "minor" });
    const head = git(root, "rev-parse", "HEAD").trim();
    const { result } = cut(root);
    assert.equal(result.released, false);
    assert.equal(git(root, "rev-parse", "HEAD").trim(), head, "no release commit was made");
    assert.equal(tags(root).some((tag) => tag.startsWith("p@")), false);
  });
});

test("an empty changeset is not unreleased, and the lone package at the root is tagged v<version>", () => {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  try {
    git(root, "init", "-q", "-b", "main");
    write(root, "package.json", manifest("solo"));
    write(root, ".changeset/config.json", JSON.stringify({ changelog: require.resolve("@changesets/cli/changelog"), commit: false, baseBranch: "main" }));
    write(root, ".changeset/empty.md", "---\n---\n");
    commit(root, "baseline");
    commit(root, "released");
    git(root, "tag", "v1.0.0");
    assert.deepEqual(unreleasedChangesets({ cwd: root }).unreleased, [], "an empty changeset names no release");
    changeset(root, "fix", { solo: "patch" });
    const { result } = cut(root);
    assert.ok(result.released);
    assert.deepEqual(result.packages.map(({ tag }) => tag), ["v1.0.1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// a11ign/a11ign#4121: a11ign/screenreader-worker's root package was once a workspace package (`@a11ign/screenreader-worker@0.2.0`) and is now the lone root one
// (`v0.3.0`). The named lookup found the older tag and never reached the newer `v` tag, so the next minor was 0.3.0 again, a tag that exists.
test("root package tagged under two forms: the base is the highest of them, so the next release is a new version", () => {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  try {
    git(root, "init", "-q", "-b", "main");
    write(root, "package.json", manifest("@x/y", { version: "0.2.0" }));
    write(root, ".changeset/config.json", JSON.stringify({ changelog: require.resolve("@changesets/cli/changelog"), commit: false, baseBranch: "main" }));
    commit(root, "baseline");
    commit(root, "released");
    git(root, "tag", "@x/y@0.2.0");
    git(root, "tag", "v0.3.0");
    changeset(root, "feature", { "@x/y": "minor" });
    git(root, "checkout", "-q", "--detach");
    const result = buildRelease({ cwd: root, changesetVersion, kind: "npm" });
    // Not `cut`: it tags what was computed, and the unfixed 0.3.0 would fail on git's refusal instead of on this assertion.
    assert.ok(result.released, "positive control: the release happened, so the assertions below read a tag and not an empty list");
    assert.deepEqual(result.packages.map(({ tag }) => tag), ["v0.4.0"]);
    assert.equal(JSON.parse(git(root, "show", `${result.sha}:package.json`)).version, "0.4.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// a11ign/a11ign#4332: @a11ign/toolchain was flattened out of a workspace (toolchain#20), so the repository holds `@a11ign/toolchain@0.1.1` to `@0.1.5` AND the lone `v0.1.6`.
// The release pinned before the #4121 fix counted a patch from 0.1.5 and re-cut the 0.1.6 that exists. Each shape the two tag forms can take, with the tags the repository holds.
const tagShapes: { shape: string; tags: string[]; next: string }[] = [
  { shape: "the lone v tag is newer than every named one (the real toolchain tags)", tags: ["@a11ign/toolchain@0.1.4", "@a11ign/toolchain@0.1.5", "v0.1.6"], next: "0.1.7" },
  { shape: "a named tag is newer than the lone v tag", tags: ["v0.1.2", "@a11ign/toolchain@0.1.3", "@a11ign/toolchain@0.1.5"], next: "0.1.6" },
  { shape: "only named tags", tags: ["@a11ign/toolchain@0.1.4", "@a11ign/toolchain@0.1.5"], next: "0.1.6" },
  { shape: "only a lone v tag", tags: ["v0.1.5", "v0.1.6"], next: "0.1.7" },
];
for (const { shape, tags, next } of tagShapes) {
  test(`a patch changeset on a root package releases ${next} when ${shape}`, () => {
    const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
    try {
      git(root, "init", "-q", "-b", "main");
      write(root, "package.json", manifest("@a11ign/toolchain", { version: "0.1.0" }));
      write(root, ".changeset/config.json", JSON.stringify({ changelog: require.resolve("@changesets/cli/changelog"), commit: false, baseBranch: "main" }));
      commit(root, "baseline");
      commit(root, "released");
      for (const tag of tags) git(root, "tag", tag);
      changeset(root, "fix", { "@a11ign/toolchain": "patch" });
      git(root, "checkout", "-q", "--detach");
      const result = buildRelease({ cwd: root, changesetVersion, kind: "npm" });
      assert.ok(result.released, "positive control: the release happened, so the assertion below reads a tag and not an empty list");
      assert.deepEqual(result.packages.map(({ version }) => version), [next]);
      assert.ok(!tags.some((tag) => tag.endsWith(`@${next}`) || tag === `v${next}`), "the expected version is not already one of the tags");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// ---- the lone package below the root (a11ign/a11ign#3966) ---------------------------------------------------------------------------

/** a11ign/lab's shape: one private package at `packages/lab`, a `lerna.json` and no pnpm workspace, last released as `v1.0.0`. */
function lerna(): string {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  git(root, "init", "-q", "-b", "main");
  write(root, "lerna.json", JSON.stringify({ packages: ["packages/*"], version: "independent" }));
  // `changeset version` reads a lerna layout only with a root `package.json`, which carries no version of its own.
  write(root, "package.json", `${JSON.stringify({ name: "lab-root", private: true }, null, 2)}\n`);
  write(root, "packages/lab/package.json", manifest("@a11ign/lab", { private: true }));
  write(root, ".changeset/README.md", "# Changesets\n");
  write(root, ".changeset/config.json", JSON.stringify({ changelog: require.resolve("@changesets/cli/changelog"), commit: false, baseBranch: "main", privatePackages: { version: true, tag: false } }));
  commit(root, "baseline");
  commit(root, "the release of the baseline");
  git(root, "tag", "v1.0.0");
  return root;
}

type Cut = { kind?: "npm" | "tag"; lonePackageDir?: string };
function cutLerna(root: string, { kind = "tag", lonePackageDir }: Cut = {}) {
  git(root, "checkout", "-q", "--detach");
  try {
    const result = buildRelease({ cwd: root, changesetVersion, kind, lonePackageDir });
    if (result.released) for (const { tag } of result.packages) git(root, "tag", tag);
    return result;
  } finally {
    git(root, "checkout", "-q", "-f", "main");
  }
}

function inLerna(body: (root: string) => void): void {
  const root = lerna();
  try {
    changeset(root, "fix", { "@a11ign/lab": "patch" });
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a private package at a subdirectory is tagged v<version> when the caller names it, and its Release is the latest one", () => {
  inLerna((root) => {
    const result = cutLerna(root, { lonePackageDir: "packages/lab" });
    assert.ok(result.released, "positive control: the release happened, so the assertions below read a tag and not an empty list");
    assert.deepEqual(result.packages.map(({ tag, dir, lone }) => ({ tag, dir, lone })), [{ tag: "v1.0.1", dir: "packages/lab", lone: true }]);
    assert.deepEqual(tags(root), ["v1.0.0", "v1.0.1"]);
    assert.match(git(root, "show", `${result.sha}:packages/lab/CHANGELOG.md`), /## 1\.0\.1/);
  });
});

test("CONTROL: the same repository with the input unset releases nothing and writes no commit", () => {
  inLerna((root) => {
    const head = git(root, "rev-parse", "HEAD").trim();
    const result = cutLerna(root);
    assert.deepEqual(result, { released: false, reason: "the changesets move no releasable package's version" });
    assert.equal(git(root, "rev-parse", "HEAD").trim(), head);
    assert.deepEqual(tags(root), ["v1.0.0"]);
  });
});

test("kind npm still never releases a private package, named or not", () => {
  inLerna((root) => {
    assert.equal(cutLerna(root, { kind: "npm", lonePackageDir: "packages/lab" }).released, false);
  });
});

test("the next release is versioned from the v-tag the last one cut, and the consumed changeset is not released twice", () => {
  inLerna((root) => {
    assert.ok(cutLerna(root, { lonePackageDir: "packages/lab" }).released);
    commit(root, "docs only");
    assert.equal(cutLerna(root, { lonePackageDir: "packages/lab" }).released, false, "a merge with no new changeset makes no tag");
    changeset(root, "feature", { "@a11ign/lab": "minor" });
    const second = cutLerna(root, { lonePackageDir: "packages/lab" });
    assert.ok(second.released);
    assert.deepEqual(second.packages.map(({ tag }) => tag), ["v1.1.0"]);
    const changelog = git(root, "show", `${second.sha}:packages/lab/CHANGELOG.md`);
    assert.match(changelog, /## 1\.1\.0[\s\S]*## 1\.0\.1/, "the changelog accumulates from the last tag's");
  });
});

test("a directory that holds no package is refused by name, not read as 'nothing to release'", () => {
  inLerna((root) => {
    assert.throws(() => cutLerna(root, { lonePackageDir: "packages/lib" }), /lone-package-dir is 'packages\/lib'.*no package\.json is tracked there/);
    assert.deepEqual(tags(root), ["v1.0.0"]);
  });
});

test("naming a directory makes the root an ordinary package: its manifest is not given the lone package's version, and it is not tagged v<version>", () => {
  inLerna((root) => {
    const rootManifest = readFileSync(join(root, "package.json"), "utf8");
    const result = cutLerna(root, { lonePackageDir: "packages/lab" });
    assert.ok(result.released);
    assert.equal(git(root, "show", `${result.sha}:package.json`), rootManifest, "the release commit leaves the root's package.json as the merge had it");
    assert.deepEqual(result.packages.map(({ tag }) => tag), ["v1.0.1"]);
  });
});

test("the input is read as a directory inside the repository", () => {
  assert.equal(loneDirOf(undefined), null);
  assert.equal(loneDirOf(""), null);
  assert.equal(loneDirOf("  "), null);
  assert.equal(loneDirOf("packages/lab"), "packages/lab");
  assert.equal(loneDirOf("./packages/lab/"), "packages/lab");
  assert.equal(loneDirOf("."), ".");
  for (const outside of ["..", "../x", "/etc", "packages/../.."]) assert.throws(() => loneDirOf(outside), /a directory inside the repository/, outside);
});

test("pre-release mode is refused: every tag is a plain x.y.z", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    write(root, ".changeset/pre.json", "{}");
    commit(root, "pre");
    assert.throws(() => cut(root), /pre-release mode/);
  });
});

test("tag names, empty changesets and changelog entries read as changesets writes them", () => {
  assert.deepEqual(parseReleaseTag("@a11ign/toolchain@0.1.0"), { name: "@a11ign/toolchain", version: "0.1.0" });
  assert.deepEqual(parseReleaseTag("v0.2.0"), { name: null, version: "0.2.0" });
  assert.deepEqual(parseReleaseTag("a@1.0.0"), { name: "a", version: "1.0.0" });
  for (const notATag of ["latest", "v1", "a@1.0.0-beta.1", "release-v1"]) assert.equal(parseReleaseTag(notATag), null, notATag);
  assert.equal(namesARelease('---\n"a": minor\n---\n\ntext\n'), true);
  assert.equal(namesARelease("---\n---\n"), false);
  assert.equal(changelogEntry("# a\n\n## 1.1.0\n\n- new\n\n## 1.0.0\n\n- old\n", "1.1.0"), "- new\n");
  assert.throws(() => changelogEntry("# a\n\n## 1.0.0\n\n- old\n", "1.1.0"), /no entry for 1\.1\.0/);
});

// ---- a caller's files in the release: `after-version` and `release-files` -----------------------------------------------------------

/** `buildRelease` over the scratch workspace on a detached HEAD, with the caller's `afterVersion`; `main` is put back after. */
function cutWith(root: string, afterVersion?: (cwd: string) => void, kind: "npm" | "tag" = "npm") {
  git(root, "checkout", "-q", "--detach");
  try {
    return buildRelease({ cwd: root, changesetVersion, afterVersion, kind });
  } finally {
    git(root, "checkout", "-q", "-f", "main");
  }
}

test("what after-version writes is in the release commit, after changeset version has moved the version and the changesets are gone", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    const seen: Record<string, string> = {};
    const result = cutWith(root, (cwd) => {
      seen.version = JSON.parse(readFileSync(join(cwd, "packages/a/package.json"), "utf8")).version;
      seen.changeset = String(existsSync(join(cwd, ".changeset/one.md")));
      write(cwd, "packages/a/pins.json", `{ "version": "${seen.version}" }\n`);
    });
    assert.ok(result.released, "positive control: a release was made, so the reads below are of a release commit");
    assert.deepEqual(seen, { version: "1.1.0", changeset: "false" }, "it runs after changeset version, on the version being released");
    assert.equal(git(root, "show", `${result.sha}:packages/a/pins.json`), '{ "version": "1.1.0" }\n');
    assert.equal(git(root, "status", "--porcelain").trim(), "", "it is committed, not left in the working tree");
  });
});

test("an after-version that fails leaves no release commit and no tag, and the error reaches the job", () => {
  inScratch((root) => {
    changeset(root, "one", { a: "minor" });
    const head = git(root, "rev-parse", "HEAD").trim();
    const before = tags(root);
    assert.throws(() => cutWith(root, () => { throw new Error("pins do not match the sums"); }), /pins do not match the sums/);
    assert.equal(git(root, "rev-parse", "HEAD").trim(), head, "no release commit was made");
    assert.deepEqual(tags(root), before);
  });
});

test("after-version is never run when no changeset is unreleased, nor when the only package moved is private under kind npm", () => {
  inScratch((root) => {
    const ran: string[] = [];
    const spy = () => void ran.push("ran");
    assert.equal(cutWith(root, spy).released, false);
    changeset(root, "private", { p: "minor" });
    const result = cutWith(root, spy);
    assert.equal(result.released, false, "positive control: a private package moved and nothing was released");
    assert.deepEqual(ran, []);
  });
});

test("a release with no after-version is the release it was: the same tree as one whose after-version writes nothing", () => {
  // The changelog names the commit that added each changeset, so the two runs' commits are given one date, or a tick of the clock between them is a different tree.
  const treeOf = (afterVersion?: (cwd: string) => void): string => {
    const fixed = { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    Object.assign(process.env, fixed);
    try {
      return inScratch((root) => {
        changeset(root, "one", { a: "minor" });
        const result = cutWith(root, afterVersion);
        assert.ok(result.released, "positive control");
        return git(root, "rev-parse", `${result.sha}^{tree}`).trim();
      });
    } finally {
      for (const key of Object.keys(fixed)) delete process.env[key];
    }
  };
  assert.equal(treeOf(), treeOf(() => undefined));
});

test("afterVersionCommand runs the command through sh in the repository root with RELEASE_FILES, and a non-zero exit throws", () => {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  try {
    afterVersionCommand('printf "%s" "$RELEASE_FILES" > seen.txt && pwd > where.txt', "/the/downloaded/files")(root);
    assert.equal(readFileSync(join(root, "seen.txt"), "utf8"), "/the/downloaded/files");
    assert.equal(readFileSync(join(root, "where.txt"), "utf8").trim(), realpathSync(root));
    assert.throws(() => afterVersionCommand("exit 3", "")(root), /Command failed/);
    afterVersionCommand('test "${RELEASE_FILES-unset}" = unset', "")(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("afterVersionCommand fails on any line or pipe stage that fails, as every step of the workflow does, and not only on the last command", () => {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  try {
    afterVersionCommand("true\ntrue", "")(root);
    assert.throws(() => afterVersionCommand("false\ntrue", "")(root), /Command failed/, "a failing first line");
    assert.throws(() => afterVersionCommand("false | true", "")(root), /Command failed/, "a failing pipe stage");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("releaseAssets lists the files directly in assets/, sorted, and refuses an artifact that would give the Release nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-"));
  try {
    assert.throws(() => releaseAssets(root), /has no assets\/ directory/);
    mkdirSync(join(root, "assets"));
    assert.throws(() => releaseAssets(root), /holds no file/);
    mkdirSync(join(root, "assets", "a-directory"));
    assert.throws(() => releaseAssets(root), /holds no file/, "a directory is not an asset");
    for (const file of ["SHA256SUMS", "bundle-b.tar.xz", "bundle-a.tar.xz"]) write(root, `assets/${file}`, file);
    write(root, "pins/pin-a.json", "{}");
    assert.deepEqual(releaseAssets(root), ["SHA256SUMS", "bundle-a.tar.xz", "bundle-b.tar.xz"].map((file) => join(root, "assets", file)), "pins/ and report/ are not attached");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- the tip's workflows, so GitHub reads no workflow change in the pushed commit (a11ign/a11ign#4010) -----------------------------------

const WORKFLOW_FILE = ".github/workflows/ci.yml";

/** The merge being released has `ci.yml` as `before`; `main` then moves on by one more merge (the tip) that rewrites it as `after`, or removes the directory. */
function releasedBehindATip(root: string, tip: { after: string } | "removed" | "unchanged"): string {
  write(root, WORKFLOW_FILE, "name: before\n");
  changeset(root, "one", { a: "minor" });
  git(root, "branch", "tip");
  git(root, "switch", "-q", "tip");
  if (tip === "removed") git(root, "rm", "-q", WORKFLOW_FILE);
  else if (tip !== "unchanged") write(root, WORKFLOW_FILE, tip.after);
  commit(root, "a merge that touched the workflows after the one being released");
  git(root, "switch", "-q", "main");
  return "tip";
}

/** `cut`, with the tip named, and the release commit it made. */
function cutWithTip(root: string, tip: string) {
  git(root, "checkout", "-q", "--detach");
  try {
    const result = buildRelease({ cwd: root, changesetVersion, kind: "npm", tip });
    assert.ok(result.released, "positive control: a release was made, so the reads below are of a release commit and not of nothing");
    return result.sha;
  } finally {
    git(root, "checkout", "-q", "-f", "main");
  }
}

test("a release commit takes the tip's workflows, so GitHub reads no workflow change, while its parent stays the merge released", () => {
  inScratch((root) => {
    const tip = releasedBehindATip(root, { after: "name: after\n" });
    const released = git(root, "rev-parse", "main").trim();
    const sha = cutWithTip(root, tip);
    assert.equal(git(root, "show", `${sha}:${WORKFLOW_FILE}`), "name: after\n", "the tip's workflow file, not the merge released's");
    assert.equal(workflowsTree(root, sha), workflowsTree(root, tip), "the same directory object, which is what GitHub compares");
    assert.equal(git(root, "rev-parse", `${sha}^`).trim(), released, "the parent is still the merge released");
    assert.equal(versionOf(root, sha, "a"), "1.1.0", "the versions are still written");
    assert.deepEqual(git(root, "diff", "--name-only", "--diff-filter=D", `${sha}^`, sha, "--", ".changeset").split("\n").filter(Boolean), [".changeset/one.md"], "what the release consumed is still read off its deletions");
  });
});

test("without a tip the release commit keeps the workflows of the merge released, and a tip that agrees changes nothing", () => {
  inScratch((root) => {
    releasedBehindATip(root, { after: "name: after\n" });
    const { result } = cut(root);
    assert.ok(result.released, "positive control");
    assert.equal(git(root, "show", `${result.sha}:${WORKFLOW_FILE}`), "name: before\n", "no tip, no graft");
  });
  inScratch((root) => {
    const tip = releasedBehindATip(root, "unchanged");
    const sha = cutWithTip(root, tip);
    assert.equal(git(root, "show", `${sha}:${WORKFLOW_FILE}`), "name: before\n");
    assert.equal(git(root, "rev-list", "--count", `${sha}^..${sha}`).trim(), "1", "one commit, amended in place or not at all");
  });
});

test("a tip with no workflows directory removes it from the release commit", () => {
  inScratch((root) => {
    const tip = releasedBehindATip(root, "removed");
    assert.equal(workflowsTree(root, tip), "", "positive control: the tip really has none");
    const sha = cutWithTip(root, tip);
    assert.equal(workflowsTree(root, sha), "");
  });
});

test("the tag job's check refuses, in words, a release commit whose workflows the tip has moved, and passes one whose they are", () => {
  inScratch((root) => {
    const tip = releasedBehindATip(root, { after: "name: after\n" });
    const grafted = cutWithTip(root, tip);
    assert.doesNotThrow(() => assertWorkflowsHeld({ cwd: root, commit: grafted, tip }));
    git(root, "switch", "-q", "tip");
    write(root, WORKFLOW_FILE, "name: moved again\n");
    commit(root, "the workflows move while the release runs");
    assert.throws(() => assertWorkflowsHeld({ cwd: root, commit: grafted, tip }), /moved on the default branch after this release commit was built.*no tag is pushed/);
  });
});

test("the workflow reads the tip after the caller's code has run, hands it to the version step, and checks it before the tags are pushed", () => {
  const { jobs } = real();
  const versionSteps = jobs.version.steps ?? [];
  const index = (steps: Step[], pattern: RegExp): number => steps.findIndex((step) => pattern.test(step.run ?? ""));
  const install = index(versionSteps, /pnpm install/);
  const fetchTip = index(versionSteps, /git fetch .*refs\/heads\/main:refs\/remotes\/tip\/main/);
  const release = index(versionSteps, /release-per-merge\.ts version/);
  assert.ok(install >= 0 && fetchTip >= 0 && release >= 0, "positive control: the three steps were found");
  assert.ok(install < fetchTip && fetchTip < release, "the tip is read after the install (which runs the caller's code) and before the release commit");
  assert.equal((versionSteps[release] as { env?: Record<string, string> }).env?.TIP, "refs/remotes/tip/main", "the version step is told where the tip is");
  assert.equal(versionSteps[install].run?.includes("TOKEN"), false, "the step that runs the caller's code holds no token");
  const tagSteps = jobs.tag.steps ?? [];
  const check = index(tagSteps, /release-per-merge\.ts check-workflows/);
  const push = index(tagSteps, /\bgit push\b/);
  assert.ok(check >= 0 && push >= 0 && check < push, "the tag job checks the tip's workflows before it pushes");
});

// ---- the SBOM a release carries (A11-546) -----------------------------------------------------------------------------------------------------

type Released = { name: string; version: string; dir: string; tag: string };
const RELEASED: Released[] = [
  { name: "@a11ign/judge", version: "0.4.0", dir: "packages/judge", tag: "@a11ign/judge@0.4.0" },
  { name: "@a11ign/scorer", version: "0.2.2", dir: "packages/scorer", tag: "@a11ign/scorer@0.2.2" },
];

/** What syft writes for a directory scan: each package a `library`, and each `package.json` it read a `file` with no version. Both are in `components`. */
const bom = (...names: string[]) => ({
  bomFormat: "CycloneDX",
  specVersion: "1.7",
  components: [
    ...names.map((name) => ({ type: "library", name, version: "1.0.0" })),
    ...names.map((name) => ({ type: "file", name: `/node_modules/.pnpm/${name}/package.json` })),
  ],
});

/** A checkout with the two packages' manifests and a requirements file, and a directory of SBOM files the test fills. */
function inSbomScratch(body: (root: string, sboms: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "release-per-merge-sbom-"));
  try {
    write(root, "packages/judge/package.json", JSON.stringify({ name: "@a11ign/judge", dependencies: { "@a11ign/evidence": "workspace:^", yaml: "2.9.1" }, devDependencies: { vitest: "1.0.0" } }));
    write(root, "packages/scorer/package.json", JSON.stringify({ name: "@a11ign/scorer", dependencies: { "@a11ign/evidence": "workspace:^" } }));
    write(root, "packages/scorer/requirements.txt", "# pins\nhuggingface-hub==0.36.2\nNumPy==2.5.1  # the arrays\n-r other.txt\n\ntorch==2.13.0\n");
    mkdirSync(join(root, "sboms"));
    body(root, join(root, "sboms"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Every file a release of RELEASED owes, in a state `sbomCheck` passes. */
function writeGoodSboms(root: string, sboms: string): void {
  write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "@a11ign/evidence", "yaml")));
  write(sboms, "a11ign-scorer-0.2.2.cdx.json", JSON.stringify(bom("@a11ign/scorer", "@a11ign/evidence")));
  write(sboms, "a11ign-scorer-0.2.2.python.cdx.json", JSON.stringify(bom("huggingface-hub", "numpy", "torch")));
}

const planFor = (root: string, pythonRequirements = "packages/scorer/requirements.txt") => sbomPlan({ cwd: root, packages: RELEASED, pythonRequirements });

test("sbomPlan names each package's file from its npm name, and the python file beside the package whose directory holds the requirements", () => {
  inSbomScratch((root) => {
    const plan = planFor(root);
    assert.deepEqual(plan.map(({ file }) => file), ["a11ign-judge-0.4.0.cdx.json", "a11ign-scorer-0.2.2.cdx.json"], "`@` dropped and `/` turned to `-`");
    assert.deepEqual(plan.map(({ pythonFile }) => pythonFile), ["", "a11ign-scorer-0.2.2.python.cdx.json"], "only the scorer's directory holds the file");
    assert.deepEqual(plan.map(({ files }) => files), [["a11ign-judge-0.4.0.cdx.json"], ["a11ign-scorer-0.2.2.cdx.json", "a11ign-scorer-0.2.2.python.cdx.json"]]);
    assert.deepEqual(plan[1], { name: "@a11ign/scorer", version: "0.2.2", dir: "packages/scorer", tag: "@a11ign/scorer@0.2.2", safe: "a11ign-scorer", file: "a11ign-scorer-0.2.2.cdx.json", pythonFile: "a11ign-scorer-0.2.2.python.cdx.json", requirements: "packages/scorer/requirements.txt", files: ["a11ign-scorer-0.2.2.cdx.json", "a11ign-scorer-0.2.2.python.cdx.json"] });
  });
});

test("sbomPlan: an unscoped name is its own safe name, no input owes no python file, and one the release does not move is owed to no one", () => {
  inSbomScratch((root) => {
    assert.equal(sbomPlan({ cwd: root, packages: [{ name: "plain", version: "1.0.0", dir: ".", tag: "v1.0.0" }] })[0].file, "plain-1.0.0.cdx.json");
    assert.deepEqual(planFor(root, "").map(({ pythonFile }) => pythonFile), ["", ""]);
    assert.deepEqual(sbomPlan({ cwd: root, packages: [RELEASED[0]], pythonRequirements: "packages/scorer/requirements.txt" }).map(({ pythonFile }) => pythonFile), [""], "the scorer is not in this release");
  });
});

test("sbomPlan gives the python file to the deepest package that holds the file, and the root package holds every path", () => {
  inSbomScratch((root) => {
    const nested = [{ name: "outer", version: "1.0.0", dir: ".", tag: "v1.0.0" }, { name: "inner", version: "2.0.0", dir: "packages/scorer", tag: "inner@2.0.0" }];
    assert.deepEqual(sbomPlan({ cwd: root, packages: nested, pythonRequirements: "packages/scorer/requirements.txt" }).map(({ pythonFile }) => pythonFile), ["", "inner-2.0.0.python.cdx.json"]);
    assert.deepEqual(sbomPlan({ cwd: root, packages: nested.slice(0, 1), pythonRequirements: "packages/scorer/requirements.txt" }).map(({ pythonFile }) => pythonFile), ["outer-1.0.0.python.cdx.json"]);
    assert.equal(sbomPlan({ cwd: root, packages: [{ name: "scorer-two", version: "1.0.0", dir: "packages/scorer-two", tag: "t" }], pythonRequirements: "packages/scorer/requirements.txt" })[0].pythonFile, "", "a directory whose name only starts the same does not hold the file");
  });
});

test("sbomPlan refuses a requirements file that is not there, and one outside the repository", () => {
  inSbomScratch((root) => {
    assert.throws(() => planFor(root, "packages/scorer/requirement.txt"), /python-requirements is 'packages\/scorer\/requirement\.txt', and no file is there/);
    for (const outside of ["/etc/passwd", "../x.txt", ".."]) assert.throws(() => planFor(root, outside), /it is a file inside the repository/, outside);
  });
});

test("requirementNames reads the names pip would, and none of a comment, an option, a blank line or a bare URL", () => {
  assert.deepEqual(requirementNames("# c\nFoo_Bar==1.0\nbaz.qux>=2  # x\n  spaced == 3\nextra[all]==1\n-r other.txt\n--index-url https://x\n\ngit+https://example.test/r.git\nhttps://example.test/p.whl\n"), ["foo-bar", "baz-qux", "spaced", "extra"]);
});

test("sbomCheck passes a release that has every file, each listing its package's direct dependencies, and says what it read", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    const { problems, checked } = sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) });
    assert.deepEqual(problems, []);
    assert.equal(checked.length, 3, "positive control: the three files were read, so no problem is not an empty read");
    assert.match(checked[0], /^@a11ign\/judge@0\.4\.0 a11ign-judge-0\.4\.0\.cdx\.json: 3 components, lists 2 direct dependencies$/);
  });
});

test("sbomCheck refuses a missing file, naming it, for the npm one and for the python one", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    rmSync(join(sboms, "a11ign-judge-0.4.0.cdx.json"));
    rmSync(join(sboms, "a11ign-scorer-0.2.2.python.cdx.json"));
    assert.deepEqual(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems, [
      "@a11ign/judge@0.4.0 a11ign-judge-0.4.0.cdx.json: missing, no such file",
      "@a11ign/scorer@0.2.2 a11ign-scorer-0.2.2.python.cdx.json: missing, no such file",
    ]);
  });
});

test("sbomCheck refuses a file that is not JSON, not CycloneDX, or lists nothing, and a list of only the files syft read", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    const bad = (file: string, text: string) => write(sboms, file, text);
    const problemsOf = () => sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems;
    bad("a11ign-judge-0.4.0.cdx.json", "{ not json");
    assert.match(problemsOf()[0], /^@a11ign\/judge@0\.4\.0 a11ign-judge-0\.4\.0\.cdx\.json: unreadable, not JSON/);
    bad("a11ign-judge-0.4.0.cdx.json", "null");
    assert.match(problemsOf()[0], /bomFormat is not "CycloneDX"/);
    bad("a11ign-judge-0.4.0.cdx.json", JSON.stringify({ bomFormat: "SPDX", components: [{ type: "library", name: "yaml" }] }));
    assert.match(problemsOf()[0], /bomFormat is not "CycloneDX"/);
    bad("a11ign-judge-0.4.0.cdx.json", JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.7" }));
    assert.match(problemsOf()[0], /empty, it lists no component$/);
    bad("a11ign-judge-0.4.0.cdx.json", JSON.stringify({ bomFormat: "CycloneDX", components: [] }));
    assert.match(problemsOf()[0], /empty, it lists no component$/);
    bad("a11ign-judge-0.4.0.cdx.json", JSON.stringify({ bomFormat: "CycloneDX", components: [{ type: "file", name: "/package.json" }] }));
    assert.match(problemsOf()[0], /empty, it lists no component$/, "the one `package.json` syft lists as a file is not a dependency");
  });
});

test("sbomCheck refuses a file that omits a direct dependency, names it, and does not ask for a dev dependency", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "@a11ign/evidence")));
    assert.deepEqual(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems, ["@a11ign/judge@0.4.0 a11ign-judge-0.4.0.cdx.json: does not list its direct dependency yaml"]);
    write(sboms, "a11ign-scorer-0.2.2.python.cdx.json", JSON.stringify(bom("numpy", "torch")));
    assert.deepEqual(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems.at(-1), "@a11ign/scorer@0.2.2 a11ign-scorer-0.2.2.python.cdx.json: does not list its direct dependency huggingface-hub");
  });
});

test("sbomCheck does not ask for an aliased dependency by its alias, which the SBOM lists by the package it installs", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    write(root, "packages/judge/package.json", JSON.stringify({ name: "@a11ign/judge", dependencies: { yaml: "2.9.1", renamed: "npm:left-pad@1.3.0" } }));
    write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "yaml", "left-pad")));
    assert.deepEqual(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems, []);
    write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "yaml")));
    assert.equal(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems.length, 0, "the alias is skipped, not replaced by the package it installs");
  });
});

test("sbomCheck reads a python name as pip does, so `NumPy` is `numpy`, and an npm name exactly", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    write(sboms, "a11ign-scorer-0.2.2.python.cdx.json", JSON.stringify(bom("Huggingface_Hub", "NUMPY", "Torch")));
    assert.deepEqual(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems, []);
    write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "@a11ign/evidence", "YAML")));
    assert.equal(sbomCheck({ cwd: root, dir: sboms, entries: planFor(root) }).problems.length, 1, "npm names are case-sensitive");
  });
});

// RUN, NOT CALLED: the script as the workflow starts it, over a manifest `release.json` and a directory, and the exit status and words the step ends with.
function runSbomCommand(command: "sbom-plan" | "sbom-check", root: string, args: string[], env: Record<string, string> = {}) {
  const toolDir = join(root, ".release-tool", "scripts");
  mkdirSync(toolDir, { recursive: true });
  declareModule(join(root, ".release-tool"));
  writeFileSync(join(toolDir, "release-per-merge.ts"), readFileSync(fileURLToPath(new URL("./release-per-merge.ts", import.meta.url))));
  write(root, "release.json", JSON.stringify({ released: true, sha: "x", packages: RELEASED }));
  const run = spawnSync("node", [join(toolDir, "release-per-merge.ts"), command, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...TYPE_STRIPPING_ENV, PYTHON_REQUIREMENTS: "packages/scorer/requirements.txt", ...env } });
  return { status: run.status, out: run.stdout, err: run.stderr };
}

test("sbom-check run as the workflow runs it exits 0 and prints a line per file for a good release", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    const { status, out } = runSbomCommand("sbom-check", root, [sboms, join(root, "release.json")]);
    assert.equal(status, 0);
    assert.equal(out.trim().split("\n").length, 3);
  });
});

test("sbom-check run as the workflow runs it exits 1, names each problem and what is withheld, for a release with a file missing and a dependency absent", () => {
  inSbomScratch((root, sboms) => {
    writeGoodSboms(root, sboms);
    rmSync(join(sboms, "a11ign-scorer-0.2.2.cdx.json"));
    write(sboms, "a11ign-judge-0.4.0.cdx.json", JSON.stringify(bom("@a11ign/judge", "@a11ign/evidence")));
    const { status, err } = runSbomCommand("sbom-check", root, [sboms, join(root, "release.json"), "Nothing published."]);
    assert.equal(status, 1);
    assert.match(err, /::error::@a11ign\/scorer@0\.2\.2 a11ign-scorer-0\.2\.2\.cdx\.json: missing, no such file/);
    assert.match(err, /::error::@a11ign\/judge@0\.4\.0 a11ign-judge-0\.4\.0\.cdx\.json: does not list its direct dependency yaml/);
    assert.match(err, /2 problems above\. Nothing published\.$/m);
  });
});

test("sbom-check with no SBOM directory at all is refused for every file, not read as nothing to check", () => {
  inSbomScratch((root) => {
    const { status, err } = runSbomCommand("sbom-check", root, [join(root, "no-such-dir"), join(root, "release.json")]);
    assert.equal(status, 1);
    assert.equal((err.match(/missing, no such file/g) ?? []).length, 3);
  });
});

test("sbom-plan run as the workflow runs it prints a tab-separated line per package, and writes the matrix to GITHUB_OUTPUT", () => {
  inSbomScratch((root) => {
    const output = join(root, "github-output");
    writeFileSync(output, "");
    const { status, out } = runSbomCommand("sbom-plan", root, [join(root, "release.json")], { GITHUB_OUTPUT: output });
    assert.equal(status, 0);
    assert.deepEqual(out.trim().split("\n").map((line) => line.split("\t")), [
      ["@a11ign/judge", "0.4.0", "packages/judge", "@a11ign/judge@0.4.0", "a11ign-judge-0.4.0.cdx.json"],
      ["@a11ign/scorer", "0.2.2", "packages/scorer", "@a11ign/scorer@0.2.2", "a11ign-scorer-0.2.2.cdx.json", "a11ign-scorer-0.2.2.python.cdx.json"],
    ]);
    const [line] = readFileSync(output, "utf8").trim().split("\n");
    assert.ok(line.startsWith("packages="), "one output line, which a matrix reads with fromJSON");
    assert.deepEqual(JSON.parse(line.slice("packages=".length)).map((entry: { file: string }) => entry.file), ["a11ign-judge-0.4.0.cdx.json", "a11ign-scorer-0.2.2.cdx.json"]);
  });
});

// ---- the workflow's side of it, read as YAML ---------------------------------------------------------------------------------------------------

const SHA_PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const usesOf = (job: Job): string[] => (job.steps ?? []).flatMap((step) => step.uses ?? []);
const stepIndex = (steps: Step[], test: (step: Step) => boolean): number => steps.findIndex(test);

test("the publish job builds and checks every SBOM before it publishes, and uploads them for the jobs after it", () => {
  const { jobs } = real();
  const steps = jobs.publish.steps ?? [];
  const run = (step: Step) => step.run ?? "";
  const deploy = stepIndex(steps, (step) => /pnpm --filter "\$name" deploy --legacy --prod/.test(run(step)));
  const scan = stepIndex(steps, (step) => /"\$SYFT" scan "dir:/.test(run(step)));
  const check = stepIndex(steps, (step) => /release-per-merge\.ts sbom-check/.test(run(step)));
  const upload = stepIndex(steps, (step) => /^actions\/upload-artifact@/.test(step.uses ?? "") && step.with?.name === "release-sboms");
  const publish = stepIndex(steps, (step) => /changeset publish/.test(run(step)));
  assert.ok([deploy, scan, check, upload, publish].every((index) => index >= 0), `positive control: every step was found (${[deploy, scan, check, upload, publish]})`);
  assert.ok(deploy === scan && scan === check && check < upload && upload < publish, "one step deploys, scans and then refuses, the upload follows, and the publish is last: nothing is published without an SBOM");
  assert.ok(run(steps[check]).indexOf("deploy --legacy") < run(steps[check]).indexOf("sbom-check"), "within that step the refusal reads files already written");
  assert.equal(steps[upload].with?.["if-no-files-found"], "error");
  assert.equal(steps[upload].with?.["retention-days"], 7);
  assert.equal(steps[upload].with?.overwrite, true, "a re-run of a failed publish uploads the same artifact name into the same run");
  assert.match(run(steps[check]), /sbom-check "\$sboms" "\$RUNNER_TEMP\/carry\/release\.json" "Nothing published\."/);
  assert.match(run(steps[scan]), /--select-catalogers \+javascript-package-cataloger/, "a directory scan reads lockfiles, and the deployed tree has none: without this its SBOM is empty");
  assert.match(run(steps[scan]), /"file:\$requirements"/, "the python pins are scanned too");
});

test("syft is pinned by an exact version and its action by commit, and the attestation action by commit", () => {
  const { jobs } = real();
  const syft = (jobs.publish.steps ?? []).find((step) => (step.uses ?? "").startsWith("anchore/sbom-action/download-syft@"));
  assert.ok(syft, "positive control: the syft step was found");
  assert.match(syft.uses ?? "", /^anchore\/sbom-action\/download-syft@[0-9a-f]{40}$/);
  assert.match(String(syft.with?.["syft-version"]), /^v\d+\.\d+\.\d+$/);
  const pinned = [...usesOf(jobs.publish), ...usesOf(jobs.attest)].filter((uses) => /attest-sbom|sbom-action/.test(uses));
  assert.equal(pinned.length, 3, "positive control: the syft download and the two attestations");
  for (const uses of pinned) assert.match(uses, SHA_PINNED);
});

test("the attest job runs after the publish, only when it succeeded, over a matrix of the planned packages, and attests the tarball the registry serves", () => {
  const workflow = real();
  const attest = workflow.jobs.attest as Job & { strategy?: { matrix?: { package?: string }; "fail-fast"?: boolean } };
  assert.deepEqual(needsOf(attest).sort(), ["publish", "version"]);
  assert.match(attest.if ?? "", /needs\.publish\.result == 'success'/);
  assert.match(attest.if ?? "", /inputs\.kind == 'npm'/);
  assert.deepEqual(permissionsOf(attest, workflow), { contents: "read", "id-token": "write", attestations: "write" });
  assert.equal(attest.strategy?.matrix?.package, "${{ fromJSON(needs.version.outputs.packages) }}");
  assert.equal(attest.strategy?.["fail-fast"], false, "one package's attestation failing does not leave the others unattested");
  const steps = attest.steps ?? [];
  const pack = steps.find((step) => /npm pack/.test(step.run ?? ""));
  assert.match(pack?.run ?? "", /seq 1 10/);
  assert.match(pack?.run ?? "", /sleep 15/);
  const attests = steps.filter((step) => (step.uses ?? "").startsWith("actions/attest-sbom@"));
  assert.deepEqual(attests.map((step) => step.with?.["sbom-path"]), ["${{ runner.temp }}/release-sboms/${{ matrix.package.file }}", "${{ runner.temp }}/release-sboms/${{ matrix.package.pythonFile }}"]);
  for (const step of attests) assert.equal(step.with?.["subject-path"], "${{ steps.pack.outputs.tarball }}");
  assert.equal(attests[0].if, undefined);
  assert.equal(attests[1].if, "matrix.package.pythonFile != ''", "the python SBOM is attested only where there is one");
  assert.ok(stepIndex(steps, (step) => step === pack) < stepIndex(steps, (step) => step === attests[0]), "the tarball is fetched before it is attested");
});

test("the tag job checks the SBOMs again before its first tag, and attaches each package's own files to its Release", () => {
  const { jobs } = real();
  const steps = jobs.tag.steps ?? [];
  const check = stepIndex(steps, (step) => /release-per-merge\.ts sbom-check/.test(step.run ?? ""));
  const push = stepIndex(steps, (step) => /\bgit push\b/.test(step.run ?? ""));
  const download = stepIndex(steps, (step) => /^actions\/download-artifact@/.test(step.uses ?? "") && step.with?.name === "release-sboms");
  const release = steps.find((step) => /gh release create/.test(step.run ?? ""));
  assert.ok(download >= 0 && check >= 0 && push >= 0 && release, "positive control: the steps were found");
  assert.ok(download < check && check < push, "the files are downloaded, checked, and only then is a tag pushed");
  assert.match(steps[check].run ?? "", /"No tag is pushed\."/);
  for (const step of [steps[download], steps[check]]) assert.equal(step.if, "inputs.kind == 'npm'", "kind tag releases nothing to a registry and makes no SBOM");
  assert.match(release.run ?? "", /sbom-plan/);
  assert.ok((release.run ?? "").indexOf("assets+=(") < (release.run ?? "").indexOf("gh release create"), "the files are on the command line of the call that creates the Release, so no Release exists without them");
});

test("the python-requirements input is a string that defaults to empty, so a caller that names none is unchanged", () => {
  const inputs = (real().on?.workflow_call as { inputs: Record<string, { type?: string; default?: string; required?: boolean }> }).inputs;
  const { type, default: fallback, required } = inputs["python-requirements"];
  assert.deepEqual({ type, default: fallback, required }, { type: "string", default: "", required: false });
});

test("the version job plans the SBOM files for npm releases only, and exports them for the attest matrix", () => {
  const { jobs } = real();
  const plan = (jobs.version.steps ?? []).find((step) => /release-per-merge\.ts sbom-plan/.test(step.run ?? ""));
  assert.match(plan?.if ?? "", /inputs\.kind == 'npm'/);
  assert.equal((jobs.version as { outputs?: Record<string, string> }).outputs?.packages, "${{ steps.sboms.outputs.packages }}");
});
