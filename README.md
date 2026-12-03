# Goal Lite for OpenCode V2

Goal Lite is an **OpenCode V2 plugin** that helps an agent work toward one goal per session. Use `/goal` to start a goal or continue the goal already active in that session. The plugin stores the goal and tracks recorded progress. The agent does the work with its normal tools.

## Install (from source)

You need OpenCode V2, Node.js 24, npm, and Git. Install Goal Lite from a checkout, **not from npm**. Clone the repository, build the plugin, and link these files into your global OpenCode directory:

```sh
git clone https://github.com/andremolnar/opencode-goal-lite.git
cd opencode-goal-lite
npm ci --ignore-scripts
npm run build
mkdir -p "$HOME/.config/opencode/plugins" "$HOME/.config/opencode/skills" "$HOME/.config/opencode/commands"
(
for target in "$HOME/.config/opencode/plugins/goal-lite.js" "$HOME/.config/opencode/skills/goal-crafting" "$HOME/.config/opencode/commands/goal.md"; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    printf 'Already exists: %s\n' "$target" >&2
    exit 1
  fi
done
ln -s "$PWD/loader.js" "$HOME/.config/opencode/plugins/goal-lite.js"
ln -s "$PWD/.opencode/skills/goal-crafting" "$HOME/.config/opencode/skills/goal-crafting"
ln -s "$PWD/.opencode/commands/goal.md" "$HOME/.config/opencode/commands/goal.md"
)
```

The link step stops if any destination already exists. Check an existing installation before you change it; do not overwrite it. Keep this checkout because the links point to files inside it. Rebuild the plugin in this checkout after you update it. The plugin is not installed or built at startup.

If OpenCode does not find the new files, use `/reload`. Run `opencode plugin list` to check that `goal-lite` loaded. Then start a new session in a project and try `/goal <desired outcome>`. You need the skill and command links to use `/goal`; the plugin link alone does not add the command.

To uninstall, first verify that the three links point to this checkout. Then remove only those links. OpenCode V2 plugin storage manages goal state; removing the links does not erase it. Do not delete this checkout or its build output while the links are in use.

### Build and reload an existing installation

The global plugin link now targets `loader.js`, not `dist/plugin.js`. For an older installation, verify that the existing plugin link points to this checkout's `dist/plugin.js`. Replace only that verified symlink with one pointing to this checkout's `loader.js`. Do not overwrite a regular file or another checkout's link. The plugin ID remains `goal-lite`, so this change does not reset its stored goals.

Run `npm run build` after updating the checkout. The build publishes a complete, immutable module graph under `dist/builds/<buildID>/` and atomically selects it in `dist/build.json`. The stable loader imports that versioned path. Reloading a fixed entry URL, or changing only the entry's query string, can retain old transitive modules in a warm host.

For an already loaded installation, touch the linked `loader.js` or use `/reload` after building. No shared-service restart is needed. On a subsequent tool turn, check `tools.goal.status`: require all five goal tools, no setup diagnostic, and a `runtime.buildID` matching `dist/build.json`. Check `runtime.hostVersion` too. Missing runtime fields or a mismatched build ID do not establish readiness. Existing goals and recorded work must remain intact.

The loader never installs or builds at startup. An absent or incomplete versioned build exposes a setup diagnostic instead of silently loading an older implementation. The package's direct `dist/plugin.js` factory remains available for integrations; a custom loader must select a versioned graph if it needs cache-safe reloads.

## OpenCode 2.x compatibility

Goal Lite 0.1.2 builds against `@opencode/plugin` 2.3.0. It handles OpenCode 2.3 background reviewer launches and OpenCode 2.4 completion notices. The older foreground-result path remains covered by unit tests; that does not establish live-host compatibility with older releases.

Release validation passed the isolated integration test on OpenCode 2.4.1. Unit tests also cover the 2.3 notification format.

The unreleased receipt-recovery port passed both isolated integration cases on OpenCode 2.4.3, including the real global loader's warm-host upgrade. This does not establish the build active during the historical CreativeXHub failure.

Compatibility with later OpenCode 2.x releases is not automatic. After a host upgrade, run the isolated integration test described in [Develop and limits](#develop-and-limits). Goal Lite has no OpenCode V1 entrypoint.

### Dependency overrides

The root `package.json` overrides four vulnerable transitive dependencies instead of accepting the SDK's pinned versions:

| Package       | Override  |
| ------------- | --------- |
| `cross-spawn` | `7.1.0`   |
| `glob`        | `14.0.7`  |
| `minimatch`   | `11.0.10` |
| `tar`         | `8.0.5`   |

These overrides apply to the npm installation in this checkout. They do not change dependencies bundled into the OpenCode executable. npm ignores a dependency's overrides when another project installs that dependency; this is one reason the supported installation uses a source checkout.

These are version overrides, not an SDK compatibility patch. In particular, tar 8 replaces the streaming extraction API used by the SDK's internal `pacote` installer. Goal Lite does not call that installer. Users who call it must manage its compatibility separately; the overrides do not make it tar-8-compatible. No dependency is vendored or bundled by this change.

Review these pins when updating the SDK. Remove them only when the dependency tree resolves patched versions without them. Use `npm audit` to check current advisories.

## What it does

- **Start a goal:** `/goal <desired outcome>` helps the agent record an objective, observable success criteria, constraints, and tasks. The agent begins the first actionable task in the same turn.
- **Continue a goal:** `/goal` continues the active goal in the current session. The agent can change the task list and record evidence as work progresses.
- **Correct a completed goal:** If you identify missing work on that same goal, `/goal <missing work>` can reopen it. Start a different goal in a new session.
- **Keep context:** The plugin stores goal state for the session. After compaction, a short reminder directs the agent to the full state. A readiness report checks the recorded state but does not run tests or verify the evidence.

For example, in an OpenCode session in your own project:

```text
/goal Add input validation to the signup form and tests for invalid submissions
```

## Use

In the session where you want to work, run `/goal <desired outcome>`. The agent checks `tools.goal.status` first. It shows a short goal contract, records the goal, and starts its first actionable task in the same turn.

If the session has an active goal, `/goal` continues its next task instead of creating another goal. You can also ask the agent to check `tools.goal.status` and continue. If the agent only drafts a goal when you wanted it to start, ask it to check `tools.goal.status`, save the goal if none exists, and start the first task. A request for a draft only does not start or execute a goal.

If a completed goal has a gap, describe the missing work in `/goal <the missing work>`. This explicitly reopens **that same goal**. An empty `/goal` does not reopen it. A different goal needs a new session.

Goal tools use session-scoped state. `tools.goal.start`, `tools.goal.status`, `tools.goal.update`, `tools.goal.reopen`, and `tools.goal.finish` use revision-checked updates where they change state. The `policy.set` change can save up to 10 relative ADR paths and 10 relative review-policy paths. These paths are pointers, not copies of the policies or proof of compliance.

Status reports the loaded host version and build identity. It first attempts to recover already delivered review receipts from native host history. Recovery can save a receipt and advance the goal revision; repeated status calls after capture do not rewrite it. Status never runs tests, polls a child, starts a reviewer or accepts a parent-written receipt.

To reopen a goal directly, first read `tools.goal.status` in the same session. Then call `tools.goal.reopen({ expectedRevision: <current revision>, reason: "What the user found missing" })`. Reopening keeps the plan and completed tasks. It also keeps the previous completion and reviewer receipt in a bounded history of up to 50 reopenings. It clears recorded criterion evidence and constraint reviews, so the agent must check them again. It retains outstanding findings, and a configured reviewer must give a new pass. Reopening cannot overwrite the goal or use a stale revision. `goal.resume` applies only to paused goals.

The readiness report checks recorded criterion coverage, constraint review notes, and required task status. It does not run tests, commands, models, or reviewers. It does not schedule background work or verify the agent's evidence. Completion is the agent's attestation of work within the agreed scope; human approval, merge, and deployment are separate. Use "ready for human review" only when a PR is open and no **known** P0/P1 (or equivalent blocking) findings remain after applicable checks and review. If PR creation is not authorized, report that the handoff is pending.

The context hook adds only bounded metadata to ordinary agent-loop requests. After compaction, use `tools.goal.status` to recover the full contract and saved policy paths. Read the applicable project guidance again when the scope or guidance changes, not on every turn. Completed goals do not add reminders. Do not store secrets in goals or evidence.

## Optional reviewer gate

By default, the global plugin has **no universal reviewer requirement**. A project-local loader can require one with `createGoalLitePlugin({ requiredReviewer: "reviewer-agent-id" })`. Before `finish`, that reviewer must complete its review. The host observes the reviewer invocation and completion; an agent-written review note is not a substitute.

OpenCode 2.3 returns a background handle when `subagent` launches. Goal Lite closes any earlier passing gate before the call runs. It then correlates the host's completion notification with the parent session, child session, reviewer, and saved goal revision. It reads the completed child's actual assistant output, not the launch message or parent-authored text. Partial reports with outstanding background work cannot pass. Wait for OpenCode's automatic report; do not poll the reviewer.

Before 0.1.2, Goal Lite tried to parse that launch message as a finished review, leaving the gate blocked. The agent could then request reviews repeatedly. Recording more evidence or task status after a successful review could also invalidate the pass and restart the cycle. The final review sequence below prevents these accidental bookkeeping updates and makes waiting, readiness, and completion explicit.

The reviewer must end with one line: `GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}`. Each finding has a stable `id`, a `summary`, a severity (`P0`, `P1`, `high`, `medium`, or `low`), and a status (`open` or `resolved`). Open high/P0/P1 findings remain across goal edits until the reviewer explicitly reports those IDs as resolved in a later review. Work updates invalidate a passing receipt. A goal change during a review prevents that review from passing. Missing, failed, or malformed reviews block completion.

### Complete a goal with a required review

1. Record criterion evidence, constraint notes, and required task completion before requesting the final review. The review gate records the independent judgment; do not record that result again as evidence or a task update.
2. If `assessment.reviewGate.pending` exists, follow its `recovery` action before requesting another review. `wait` means await the automatic host result without changing the work or goal. `retry-capture` means repair the reported capture stage, then call status once to recover the existing result. `new-reviewer` means use a new child because the original invocation cannot be verified. If capture remains unavailable, report the blocker rather than repeating reviews. Without pending tracking, request one review when `assessment.completionState` is `needs-review` and the work is final.
3. When the state is `ready` and the receipt covers the final work, call `finish` at the current revision without more bookkeeping. The result reports `completionState: "complete"` with `readyForCompletion: false` because the completed goal cannot finish again.

Goal Lite rejects `criterion.record`, `constraint.review`, and `task.status` during a current review of a prepared goal and after a current pass. The rejected update makes no write. For a necessary correction, pass `allowReviewInvalidation: true` alongside `expectedRevision` and `change`, then request a fresh review after preparing the final work. Other edits still invalidate the exact revision. An early review is allowed, but later goal updates can make its result stale. When `assessment.reviewGate.stale` is present, it reports the expected and actual revisions at invalidation, not a reviewer finding.

`assessment.reviewGate.pending.stale` identifies a review that no longer matches the goal revision. `pending.problem` identifies the failed capture stage without including transcript text. Native-history, child-session and child-output read failures, unsupported envelopes and output mismatches permit capture recovery. Missing invocation boundaries and invalid or misordered invocation markers require a new child unless the original native evidence becomes available. Session deletion removes the affected pending state without clearing any known blocker. `wait` does not independently prove the reviewer is still running.

### Review receipt binding

For each invocation, Goal Lite adds a fresh random marker to the review prompt and description. The reviewer must echo the requested `GOAL_LITE_REVIEW_INVOCATION` line exactly once in text before the final JSON line. This does not change the JSON contract. Missing, wrong, duplicate, or reasoning-only markers cannot pass or retire pending tracking. The description marker can attribute failures that have no assistant output; unmatched failures remain pending with the gate closed. Some later automatic reports use the child's original title, so successful review capture requires the output marker rather than relying on the description.

When a reviewer is configured, `finish` also requires `prHandoff: "open" | "pending" | "not-applicable"`. The `pending` value records PR creation in the completion summary and next steps without blocking completion. The reviewer's findings remain its judgment; the plugin does not verify later code changes or whether a PR exists. Check the final diff, and report an unopened PR as a handoff step when the project requires one.

Pending correlation survives plugin reloads in OpenCode plugin storage. It contains identifiers, revisions, timestamps, the invocation marker, the invoking parent assistant-message ID, and an optional previous child assistant-message ID, not copied transcripts. Host events, ordinary parent context requests and status calls trigger recovery. Recovery reads ordered native parent history, not model-context messages. It accepts only synthetic completion messages after the saved invocation boundary whose text matches the child's completed output and current marker. Timestamps are consistency checks, not invocation identity: synthetic timestamps record inbox delivery. The fresh output marker prevents an older queued report from passing a partial follow-up, including within one parent message.

If the invocation boundary or matching output is unavailable, including after history compaction, the gate stays closed. Pending entries from earlier builds without the boundary or marker are retired without changing goal attestations or granting a pass. Request a fresh review on a new child when an existing entry cannot be verified. Duplicate reports cannot restore a pass after a goal update.

Each plugin storage scope supports up to 128 pending reviewer sessions. Session deletion removes affected tracking, not goal state. Setup and capacity checks also remove entries whose parent or child returns a typed not-found response; transport failures retain entries. Cleanup never grants a pass. Concurrent reviews can invalidate one another's revision checks; use one review at a time for a goal. A follow-up on the same reviewer session must wait until Goal Lite consumes its previous completion report.

## Project precedence

OpenCode loads the linked JavaScript file as a global plugin. It also discovers the linked global skill and command. If a project has `.opencode/plugins/goal-lite.js` or `.ts`, the global plugin does not register tools or a context hook there. A project skill or command with the same ID also takes precedence over its global counterpart. Do not remove a project's local loader to activate the global plugin; existing goals may use a different storage ID.

## Develop and limits

Contributors can run the same checks used by CI. The repository also runs staged formatting, type checking, and tests before a commit.

```sh
npm run format:check
npm run check
npm run build
npm test
```

To run the disposable OpenCode V2 integration test after building, set `OPENCODE_BIN` to an OpenCode 2.3 or 2.4 executable:

```sh
OPENCODE_BIN="$(command -v opencode)" npm run test:runtime
```

The two integration cases use isolated servers, fresh storage and a local fake model endpoint. One loads the package directly. The other exercises the real global loader with an explicitly configured fixture reviewer, upgrades an older capture implementation in a warm host, and checks the new transitive modules, build identity and retained goal. Both cases finish after exactly one passing review, reopen for follow-up checks, reject an older queued notice and a partial pass, and require explicit blocker resolution. Bookkeeping stays protected during review, across reload and after the pass. The tests do not use provider credentials or paid model calls. `npm test` skips these cases unless `OPENCODE_BIN` is set.

Tests cover transitions, stale revisions, explicit reopening, repeated completion, and concurrent updates within one process. They also cover native-history and status-only recovery, failed capture stages, immutable builds, global/local precedence, missing invocation boundaries, replay after reload, queued notices from untracked invocations within one parent message, invocation markers, identity checks, partial and failed output, parallel finish rejection, deletion cleanup, capacity recovery, and transport failures. Contrasting project policy fixtures and older foreground reviewer results remain covered by unit tests. An earlier live-host test exercised manual compaction and restart. Pending-review recovery through compaction and automatic overflow compaction have not been tested on a disposable live V2 host.

OpenCode V2 plugin storage has no documented cross-process compare-and-swap. Concurrent writes to the same session from two server processes are unsupported. A session has one goal; completion can be explicitly reopened, but it cannot be replaced with a different goal in that session.

This is not a fork or restoration of the removed Goal package. It has no V1 entrypoint, autonomous verifier, shell executor, push, merge, or deployment authority.
