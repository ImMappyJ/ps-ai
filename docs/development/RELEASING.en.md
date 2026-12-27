# Build and release

[简体中文](RELEASING.md) · [Home](../README.en.md)

## The two workflows

[Build packages](../../.github/workflows/build.yml) runs `npm run check` on pushes to `main` and on PRs. A newer check supersedes older runs for the same event and ref. Each manual build runs `npm run package` once and uploads ordinary Actions artifacts independently. [Release](../../.github/workflows/release.yml) handles `v*` tag pushes and manual requests from the default branch. Changes reach GitHub after a push.

| Local command | Coverage |
| --- | --- |
| `npm run test:critical` | Editing through application, source rechecks, image color, workflow inputs, submission, cancellation, job deduplication and CI routing. [package.json](../../package.json) lists the files explicitly. |
| `npm run check` | Critical tests, TypeScript checking and builds of the plugin and gateway |
| `npm test` | Standalone full regression suite, including large images, history, lighting, transport and release guards. Use for deeper investigations and pre-release checks. |
| `npm run package` | Run `check`, then create and verify all three archives and checksum files |

Critical tests share a Node process. Each panel has its own simulated host, document and storage. The full suite retains file isolation. Prioritize tests that catch incorrect writes, duplicate submissions and broken builds when maintaining the critical list.

The Release build job has `contents: read`. It resolves an existing remote tag, validates the source and version, installs locked dependencies and runs the tagged source’s `npm run package` once. Older tags retain their own scripts. The job verifies archives in a dedicated directory and uploads the batch. Only a non-dry-run publish job gets `contents: write`. It downloads the exact artifact ID, verifies the same bytes, creates a draft, uploads missing assets, checks remote content and publishes the draft. Publication reuses the original build without installing dependencies.

Both jobs pin control scripts directly to the event's `github.workflow_sha`. Manual requests must select the repository default branch's workflow definition, checked before any checkout. Tag requests use the tag's workflow definition and require its control commit to equal the resolved source commit. The resolver also requires control ancestry in the default branch and source ancestry in `main`; the exact source SHA is built in a separate checkout. Publication rechecks the tag object and source; tag drift fails. Per-tag runs and all publication jobs have concurrency protection that does not cancel running work.

## Prepare a version

Tags strictly use `vX.Y.Z`, for example `v0.5.0`, without leading zeroes, `beta` or `rc` suffixes. Before tagging, align and commit these project fields:

- `package.json` → `version`.
- `package-lock.json` → top-level `version` and `packages[""].version`.
- `plugin/manifest.json` → `version`.

Built, CCX and Portable manifests and asset filenames must also match. Validation identifies a mismatched field and never rewrites versions. Dependency, protocol and workflow-template versions are separate.

[config/release.json](../../config/release.json) comes from the target tag, with `{"schemaVersion":1,"channel":"prerelease"}`. A missing file or omitted `channel` defaults to `prerelease`; invalid configuration fails. Only explicit `stable` selects the stable channel. Prereleases never become Latest, and an older stable version cannot move Latest backward. Both channels retain current `experimental` filenames. Channel selection does not expand host or image-quality acceptance. The published experimental v0.4.0 and its existing assets remain historical facts.

Run `npm ci` and `npm run package` on the intended release source. Inspect all three archives, licenses, hashes and the compatibility manifest, and validate CCX and Portable installation separately. Photoshop color, alpha, 16-bit, undo, controls and real inference require manual acceptance. Ordinary CI does not run Photoshop, GPU inference, model downloads or paid providers. Record passed and unverified items, and maintain the [bilingual notes template](../../config/release-notes.md). Notes and guides come from the target tag; newer `main` documentation does not describe an older release.

The full `npm test` suite executes the PowerShell workflow guards and requires PowerShell 7 with `pwsh` on PATH. The fast checks use the project’s Node toolchain.

## First deployment and subsequent releases

1. Commit and push the workflows, release scripts and guides to the default branch. Confirm Actions and the required built-in token permissions are allowed.
2. Prepare the next version's fields, channel and notes. Complete offline checks and required manual acceptance.
3. Commit and push the complete release source so the intended commit belongs to `main` history.
4. Check that commit, create its explicit version tag and push that tag. A new matching tag push immediately requests a real release.
5. Inspect the build and publish results in Actions, then check the Release source, channel and assets.

These are future maintainer operations. Local merges, version updates and test packages do not create remote tags or Releases. Never move a public tag. Fix code or distribution problems in a new version.

## Manual dry run

In **Actions → Release → Run workflow**, select the default branch, enter an existing remote `tag`, and retain `dry_run=true`. It performs the same source, version and archive checks and saves an Actions artifact. It creates no draft, uploads no Release assets, calls no write-permission generated-notes endpoint and changes no Latest selection. Only explicit `dry_run=false` enters publication.

For the first remote dry run, use an **already existing, trustworthy tag that contains the new tooling and has no published Release**, or an isolated test repository. Pushing a new matching tag for a test first triggers real publication; a local-only tag is not an existing remote tag. Do not test by overwriting old public assets. Manual definitions selected outside the default branch are rejected.

## Assets and integrity

Each version `X.Y.Z` publishes:

| File | Purpose |
| --- | --- |
| `ps-ai-X.Y.Z-experimental.ccx` | CCX plugin installation |
| `ps-ai-X.Y.Z-portable-experimental.zip` | Portable package containing `PS-AI-FOR-ME` |
| `ps-ai-X.Y.Z-environment-experimental.zip` | Environment tools, examples, user guides and standalone gateway |
| A matching `.sha256` for each package | Package SHA256 checksum |
| `release-manifest.json` | Source, control commit, channel, original build batch, file sizes and SHA256 hashes |

The manifest does not hash itself. Its hash is bound by the build output and draft identity. SHA256 files and the manifest provide integrity checks, not signatures or build attestations. Remote verification requires the exact asset set, sizes and digests; an unavailable digest requires downloading that asset and hashing its bytes. The outer Actions artifact ZIP is a transport container.

Local `npm run package` defaults to `release/`. Choose a fresh directory. Packaging stops if the directory contains files. For example, in PowerShell

```powershell
$env:PSAI_RELEASE_DIR = 'artifacts/local-packages-01'
npm run package
npm run verify:package -- --dir $env:PSAI_RELEASE_DIR --json
```

The build fingerprints the runtime with a constant identity, then embeds the first 12 characters in the panel build ID. Find the full fingerprint and hashes of the resulting files in `artifacts/build-runtime.json`. Local verification requires matching source, dependencies, Git state and `dist/plugin`. It rebuilds in memory, compares runtime files and verifies the three archives, manifests, resources, licenses, documentation links and SHA-256 hashes. Packaging runs this check automatically. Fixed archive timestamps make it possible to compare bytes across identical inputs. The automated workflow sets `PSAI_SOURCE_REF` to the source SHA. Use the same value when verifying that batch.

`npm run benchmark:imaging` runs five iterations on synthetic 16-bit data and reports median times and output hashes. Use the same machine and Node version, then compare hashes before comparing times. Photoshop interaction, inference, installation and release acceptance need separate checks.

## Failure recovery

- Build failure before a draft exists: address the cause and validate again. Changed version source requires a new version.
- Publication interrupted with an owned draft: open the **original run containing the successful build** and rerun only the failed publish job. Preserve its artifact ID, manifest hash and original build attempt. Missing files are uploaded only after identity and existing bytes match.
- Do not resume a draft with Re-run all jobs, another run or newly rebuilt bytes from the same commit. ZIP timestamps can change hashes; a different batch fails.
- Original artifact expired, deleted or inaccessible on rerun: safely fail and retain the draft. The workflow never selects another run or silently rebuilds. A maintainer must investigate the original failure and draft ownership. If the same bytes cannot be recovered, prepare a new version without mixing assets.
- Unknown/manual drafts, unexpected assets or identity/hash conflicts: stop for maintainer investigation. The workflow never takes over, deletes or overwrites them.
- Published Release: with sufficient evidence, report already complete without writes. A conflict fails and requires a new version. The workflow does not edit published notes, channel or assets and never uses `--clobber`.

Only a confirmed 404 from the specific lookup can mean absence. Authentication failures, 403/429 rate limits, network and service errors fail rather than creating another Release. Consult the safe stage classification in logs; do not share tokens, raw responses or signed download URLs.

## Permissions and acceptance records

Use the built-in `GITHUB_TOKEN`, exposed as `GH_TOKEN` only to API steps. Checkouts do not persist credentials; PRs have no publication rights. A PAT or additional service is normally unnecessary. If organization/repository policy blocks write permissions, or target workflow changes trigger GitHub's additional authorization restriction, address repository policy and stop the restricted publication. Do not bypass it with a long-lived PAT. Optional immutable Releases are compatible with preparing all assets in a draft before publication.

Local tests, workflow static checks, a GitHub dry run, a real publication and Photoshop manual acceptance are separate evidence. Before first deployment there is no online execution evidence. Local success does not establish online or host success. Follow the target version's documented limits and test installation, generation, apply and undo on saved copies.
