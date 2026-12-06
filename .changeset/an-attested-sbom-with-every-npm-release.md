---
"@a11ign/toolchain": minor
---

`release-per-merge.yml` makes a CycloneDX SBOM for every package a `kind: npm` release publishes, and refuses a release that has none (A11-546). The `publish` job lays each package's production dependency tree down with `pnpm deploy --legacy --prod` and reads it with syft (`v1.57.0`, its action pinned by commit), before `changeset publish`, so a package whose SBOM is missing, empty, not CycloneDX, or without one of its direct `dependencies` stops the release with nothing published. The `tag` job checks again before it pushes a tag and attaches each package's `<name>-<version>.cdx.json` to its GitHub Release. A new `attest` job fetches each published tarball back from the registry and runs `actions/attest-sbom` on it, so `gh attestation verify <tarball> --owner <org> --predicate-type https://cyclonedx.org/bom` passes on what a consumer installs.

A new input, `python-requirements`, names a requirements file inside a released package's directory; its pins get a second file, `<name>-<version>.python.cdx.json`, beside that package's, checked and attested the same way. Empty by default.

Each caller's `release` job needs `attestations: write` beside `id-token: write`: a called workflow can keep or reduce a permission and never gain one, so a caller that moves to this release without it fails the `attest` job. `scripts/release-per-merge.ts` gains `sbom-plan` and `sbom-check`. `kind: tag` makes no SBOM.
