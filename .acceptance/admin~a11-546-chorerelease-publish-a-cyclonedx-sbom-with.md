Refs A11-546

Partial: step 1 of 4 (a11ign/toolchain). Steps 2 to 4 move the pin of `a11ign/a11ign`, `a11ign/screenreader-worker` and `a11ign/screenreader-fleet` to this change's merge commit and grant `attestations: write`.

`release-per-merge.yml`, the one workflow all three repositories publish through, now makes a CycloneDX SBOM per released package before `changeset publish`, refuses the release unless each lists its direct dependencies, attaches the files to the GitHub Release and attests them against the published tarball. `sbom-plan` and `sbom-check` in `scripts/release-per-merge.ts` hold the logic; the tests run them.

Acceptance:

```bash
# the tests: the plan's file names, and the refusal of a missing file, a file that is not JSON or not CycloneDX, an empty list, one of only syft's `file` entries, and an absent direct dependency
npx rstest run scripts/release-per-merge.test.ts
# the workflow's side, read as YAML: SBOM before publish, tag job re-checks before its first tag, attest after publish, every new action pinned by commit
npx rstest run scripts/release-per-merge.test.ts --testNamePattern "SBOM|attest|syft|python-requirements"
# the new workflow steps are in the file
grep -n "attest-sbom@" .github/workflows/release-per-merge.yml
grep -n "sbom-check" .github/workflows/release-per-merge.yml
```

What this cannot show before merge, and where it is shown: that syft, `pnpm deploy` and `actions/attest-sbom` run on a runner in a real release, and that `gh attestation verify` passes. Workers may not start workflow runs, and a release needs a published package. The After-merge check of the ticket shows it once each of the three repositories has released on the new pin.
