# Changelog

Goal Lite follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). This changelog records changes relevant to people using the plugin or contributing to the repository.

## [Unreleased]

### Added

- Open **Goal** beside an OpenCode Desktop conversation to follow the current session’s objective, evidence count and remaining work as the agent saves changes. Inspecting the panel leaves pending reviews and saved state untouched. [#5](https://github.com/andremolnar/opencode-goal-lite/issues/5)
- Follow recorded file and test paths with the keyboard, see which criteria cite the same file, and check what remains unverified. Inspect task reasons, constraint notes, policy links, review findings and recovery steps. History keeps prior completions and reopening reasons separate from current evidence.

### Changed

- Build against `@opencode/plugin` 2.6.6 and Desktop GUI contract 1.22. For Desktop, [register the checkout directory](README.md#upgrade-or-reload) in `plugins` and remove the verified server-only symlink. Server-only installations can link `loader.js`. The plugin ID, stored goals and project precedence stay the same.
- Expose typed goal changes to Code Mode, including citation fields. `npm run check` now applies strict TypeScript and type-aware ESLint to the server and Desktop panel.

### Fixed

- Load complete versioned module graphs after a rebuild instead of retaining cached dependency code in a warm host. Recover delivered native review receipts from status without another model turn or reviewer.
- Distinguish waiting from failed capture stages and report whether to recover the existing result or use a new reviewer child. Preserve exact revision, native attribution, invocation binding, replay rejection and unresolved blockers.
- Port the receipt-recovery fix and regression coverage from [CreativeXHub #510](https://github.com/snklinc/creativexhub/issues/510) and [PR #517](https://github.com/snklinc/creativexhub/pull/517). Native-host coverage includes one-review completion, retained goals and a warm-loader upgrade. These checks do not establish which build was active in the historical failure.

### Security

- Update the `glob`, `minimatch` and `tar` security overrides to 14.0.9, 11.0.21 and 8.1.12. The SDK now resolves `cross-spawn` 7.1.2 without an override. The [tar 8 compatibility limit](README.md#dependency-overrides) still applies to users of the SDK's internal `pacote` installer.

## [0.1.2] - 2026-12-02

### Added

- Explicit completion states distinguish unfinished work, a pending review, a goal ready to finish, and a completed goal.
- Pending reviewer tracking survives plugin reloads. An isolated OpenCode V2 integration test checks background review completion without provider credentials or paid model calls.

### Changed

- Updated the plugin SDK and locked dependencies to OpenCode 2.3.0. Reviewer handling supports OpenCode 2.3 background launches and OpenCode 2.4 completion notices. The isolated integration test passed on OpenCode 2.4.1; unit tests also cover the 2.3 notification format. Compatibility with later 2.x releases must be checked rather than assumed.
- Final review now protects recorded evidence, constraint notes, and task status from accidental updates. Necessary corrections require `allowReviewInvalidation: true` and a fresh review.
- Project writing guidance now includes a reader-first clarity check.

### Fixed

- Stop the repeated-review cycle in sessions with a required reviewer. Previously, Goal Lite parsed OpenCode 2.3's background launch message as a finished review, leaving the gate blocked. Extra bookkeeping could also invalidate a valid pass and trigger another review. The workflow now records bookkeeping first, waits for the host result, and finishes directly after a current pass.
- Resuming `/goal` uses the same final review sequence instead of requesting another review solely because a reviewer is configured. Completed goals are explicitly reported as complete, not as work needing another finish.
- Starting a review closes an earlier passing gate before the reviewer runs, so a parallel finish cannot reuse it.
- Stale, partial, failed, unrelated, and duplicate results cannot grant a new pass or incorrectly clear known blockers. An older completion notice cannot pass an unfinished follow-up after reload or delayed inbox delivery.
- Recovery checks native parent history and binds the completed child output and host report to the current invocation. Review output must end with the structured result.
- Deleted parent or reviewer sessions no longer leave tracking that can exhaust pending-review capacity or keep the goal waiting. Unverifiable legacy tracking is retired without granting a pass. Status identifies stale receipts and unverifiable pending reviews separately from reviewer findings.

### Deprecated

### Breaking changes

### Security

- Existing dependency-audit findings remain outside this bug-fix release. Release validation reported 20 findings: 16 moderate, one high, and three critical. The critical dependency chain includes [Windows command injection in `cross-spawn`](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), pinned through the OpenCode SDK. This release does not claim to remediate these findings.

## [0.1.1] - 2026-10-29

### Changed

- Updated Goal Lite to use the OpenCode 2.2.0 plugin SDK and refreshed its locked dependencies. The goal workflow is unchanged.

## [0.1.0] - 2026-10-13

### Added

- A completed session goal can be reopened for missing work without losing its prior completion history. Reopening requires fresh evidence and a new reviewer pass when a reviewer is configured.
- Project-local skills for test-first work, commit checks, clear documentation, changelog entries, and commit messages; a `/shipit` command checks the release gates before remote handoff.
- A pre-commit hook and CI checks for formatting, type checking, builds, and tests.

### Changed

- The README now explains the OpenCode V2 goal workflow and shows how to install the plugin from a checkout.

### Fixed

### Deprecated

### Breaking changes

### Security

- Updated the locked `http-cache-semantics` dependency to a version that fixes [GHSA-ch52-4w7c-c8xp](https://github.com/advisories/GHSA-ch52-4w7c-c8xp).
