# Goal Lite for OpenCode V2

Goal Lite is an **OpenCode V2 plugin** that tracks one goal per session. Use `/goal` to start or continue work with your agent.

**The live goal panel is now available in OpenCode Desktop.** [Enable it from the source checkout](#enable-the-desktop-panel), then select **Goal** in the title bar. The read-only panel updates beside your conversation as the agent saves progress. You can [inspect the evidence for each criterion](#inspect-a-goal-in-desktop), see which tasks are blocked and check the latest review.

![Goal Lite’s Tasks tab in OpenCode Desktop showing five completed tasks and recorded evidence for all five criteria](docs/images/goal-lite-tasks.jpg)

_Example: The Tasks tab shows the work on [issue #5](https://github.com/andremolnar/opencode-goal-lite/issues/5). The summary records the PR handoff as it stood when the goal was completed._

## Install (from source)

Use OpenCode 2.6.6, Node.js 24, npm and Git. For a new installation, build the checkout and link the skill and command into your global OpenCode directory. For an existing installation, [upgrade in place](#upgrade-or-reload).

```sh
git clone https://github.com/andremolnar/opencode-goal-lite.git
cd opencode-goal-lite
npm ci --ignore-scripts
npm run build
mkdir -p "$HOME/.config/opencode/skills" "$HOME/.config/opencode/commands"
(
for target in "$HOME/.config/opencode/skills/goal-crafting" "$HOME/.config/opencode/commands/goal.md"; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    printf 'Already exists: %s\n' "$target" >&2
    exit 1
  fi
done
ln -s "$PWD/.opencode/skills/goal-crafting" "$HOME/.config/opencode/skills/goal-crafting"
ln -s "$PWD/.opencode/commands/goal.md" "$HOME/.config/opencode/commands/goal.md"
)
pwd
```

The link step stops if either destination exists. Inspect existing links before changing them. Both links are needed for `/goal`.

### Enable the Desktop panel

Add the absolute **checkout directory** printed by `pwd` to `plugins` in `~/.config/opencode/opencode.json` or `opencode.jsonc`. Keep your other settings and plugins. OpenCode discovers both the server loader and Desktop panel through the package exports.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-goal-lite"]
}
```

Use `/reload` if needed. Run `opencode plugin list` to check that `goal-lite` loaded. In Desktop, check **Settings → Extensions → Plugins**, enable Goal Lite and approve `server-rpc` when prompted. Open a session and select **Goal** in the title bar or **Goal Lite: Open panel** in the command palette.

For a server-only installation, you can instead link this checkout's `loader.js` to `~/.config/opencode/plugins/goal-lite.js`. A single JavaScript file exposes only the server. Use one registration per workspace.

### Upgrade or reload

1. In the existing checkout, run `npm ci --ignore-scripts` and `npm run build`. Keep the checkout and build output in place.
2. For Desktop, inspect `~/.config/opencode/plugins/goal-lite.js` with `ls -l`. Remove that symlink **only** if it points to this checkout's `dist/plugin.js` or `loader.js`. Leave regular files, other installations, the skill and the command alone. [Register the directory](#enable-the-desktop-panel) once, preserving any reviewer options. The plugin ID remains `goal-lite`, so stored goals stay in place.
3. Use `/reload` and open a session with a known goal. Compare the objective and recorded progress. If you use the server alone, point the verified old symlink at `loader.js` and reload.

**If only the server loads after upgrading:** OpenCode 2.6.6 can retain the earlier package exports for the checkout path. Run `opencode api get '/api/plugin/gui?id=goal-lite'` to check discovery. If the manifest is missing, give the checkout a fresh path. From the checkout, first check that `~/.config/opencode/goal-lite` is unused, then run `ln -s "$PWD" "$HOME/.config/opencode/goal-lite"`. In the global `plugins` list, replace the checkout path with `"./goal-lite"` and check discovery again. This directory link exposes both parts and lets the service stay running.

To uninstall, remove this checkout's plugin entry, its verified directory or server link if present, and its two verified skill and command links. OpenCode manages goal storage separately. Removing the registration and links leaves saved goals intact.

Run `npm run build` after updating the checkout. The build publishes a complete, immutable module graph under `dist/builds/<buildID>/` and atomically selects it in `dist/build.json`. The stable loader imports that versioned path. Reloading a fixed entry URL, or changing only the entry's query string, can retain old transitive modules in a warm host.

On a subsequent tool turn, check `tools.goal.status`: require all five goal tools, no setup diagnostic, and a `runtime.buildID` matching `dist/build.json`. Check `runtime.hostVersion` too. A missing or mismatched build ID can indicate an old installation. Status can recover a delivered review; use the panel for read-only inspection.

The loader never installs or builds at startup. An absent or incomplete versioned build exposes a setup diagnostic instead of silently loading an older implementation. The package's direct `dist/plugin.js` factory remains available for integrations; a custom loader must select a versioned graph if it needs cache-safe reloads.

## OpenCode 2.x compatibility

The current checkout builds against `@opencode/plugin` 2.6.6. The native panel uses OpenCode's experimental GUI contract 1.22. The [isolated server tests](#develop-and-limits) passed on OpenCode 2.6.6, including package discovery, session inspection, change notifications and a server-only upgrade.

Unit tests cover earlier foreground results, 2.3 background launches and 2.4 completion notices. Those tests do not establish host compatibility for this build on other versions. Rerun the integration tests after a host upgrade. Goal Lite has no OpenCode V1 entrypoint.

### Dependency overrides

The checkout pins three transitive dependencies for security updates:

| Package     | Override  |
| ----------- | --------- |
| `glob`      | `14.0.9`  |
| `minimatch` | `11.0.21` |
| `tar`       | `8.1.12`  |

These overrides apply to the npm installation in this checkout. They do not change dependencies bundled into the OpenCode executable. npm ignores a dependency's overrides when another project installs that dependency; this is one reason the supported installation uses a source checkout.

The SDK now resolves a patched `cross-spawn` without an override. The tar 8 override replaces the streaming extraction API used by the SDK's internal `pacote` installer. Goal Lite does not call that installer. Users of the installer must manage its compatibility separately.

Review these pins when updating the SDK. Remove them only when the dependency tree resolves patched versions without them. Use `npm audit` to check current advisories.

## What it does

- **Start a goal:** `/goal <desired outcome>` helps the agent record an objective, observable success criteria, constraints, and tasks. The agent begins the first actionable task in the same turn.
- **Continue a goal:** `/goal` continues the active goal in the current session. The agent can change the task list and record evidence as work progresses.
- **Follow progress in Desktop:** Open **Goal** beside the conversation to inspect criteria, tasks, review findings and completion history as they change.
- **Correct a completed goal:** If you identify missing work on that same goal, `/goal <missing work>` can reopen it. Start a different goal in a new session.
- **Keep context:** The plugin stores goal state for the session. After compaction, a short reminder directs the agent to the full state. A readiness report checks the recorded state but does not run tests or verify the evidence.

For example, in an OpenCode session in your own project:

```text
/goal Add input validation to the signup form and tests for invalid submissions
```

## Inspect a goal in Desktop

Select **Goal** while a session is open. The panel shows the objective, completion state, goal revision and count of criteria with evidence. It follows saves in that session and clears the previous view when you switch sessions. **Refresh goal** reads the same saved state on demand.

- **Criteria:** Select an outcome to see the citation, summary and recording time. Use **Enter** on a focused criterion or file reference and **Escape** to go back. The reference view groups all criteria that cite that exact path. **Open in workspace** checks current access and opens the current file in a separate tab.
- **Tasks:** Check required and optional work and the recorded reasons for blocked, cancelled or removed tasks. Goal Lite keeps only the ID, reason and removal time for a removed task.
- **Review:** Inspect goal-wide findings, the configured reviewer's status, constraint notes and saved policy links. If capture fails, the panel shows the reason and the recovery step. Wait, retry capture or request another reviewer from the conversation as directed.
- **History:** Check completion summaries, previous review records and reopening reasons. A completed goal can still have a pending PR handoff. Approval and merge are separate decisions.

Goal Lite stores **one current evidence record per criterion**. To link a file or test, record `kind: "file"` and a single project-relative `reference` such as `test/panel.test.mjs`. Absolute paths, traversal, URLs and line suffixes stay plain text. The panel never guesses links from commands or prose. A cited command gives no verified test result. Goal Lite has no structured test result or Git commit field. An observation recorded on commit A remains the original observation when the workspace changes to B.

Changing the objective resets tasks to **To do** and clears evidence and constraint reviews. Reopening a completed goal retains task progress and saves the prior completion, its review and the reopening reason. The panel shows the new gaps. It cannot reconstruct earlier edits or overwritten citations.

**No goal in this session** means the read succeeded and no goal was saved. **Goal Lite unavailable** means the session or server plugin could not be reached or accessed. **Saved goal unreadable** means the stored state could not be read or validated. Check the connection, plugin version and [project precedence](#project-precedence) before retrying.

The panel uses a session-scoped [plugin RPC](https://opencode.ai/docs/build/plugins/rpc) to read saved state and apply the same readiness rules as the agent. Each save sends a change event containing only the session ID. Inspection never calls `goal.status`, captures a receipt, starts a model, launches a reviewer or runs a command. The response excludes transcripts, raw tool output and reviewer invocation identifiers.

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

Review is optional by default. To require a reviewer in a project's `plugins` configuration, use `{ "package": "/absolute/path/to/opencode-goal-lite", "options": { "requiredReviewer": "reviewer-agent-id" } }` as the registration. A custom loader can also use `createGoalLitePlugin({ requiredReviewer: "reviewer-agent-id" })`. Before `finish`, that reviewer must complete its review. The host observes the reviewer invocation and completion; an agent-written review note is not a substitute.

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

If a project has `.opencode/plugins/goal-lite.js` or `.ts`, the global plugin defers to that loader. The panel needs the `goal-lite.inspect` RPC in that workspace. Check the local loader if the panel reports that Goal Lite is unavailable. Keep the project's loader in place because existing goals may use a different storage ID. A project skill or command with the same ID also takes precedence over its global counterpart.

## Develop and limits

`npm run check` runs strict TypeScript and type-aware ESLint for the server and [native GUI](https://opencode.ai/docs/build/plugins/gui) with zero warnings allowed. CI and the pre-commit hook both run this check and the tests. The hook also formats staged files. To reproduce CI after a clean install:

```sh
npm run format:check
npm run check
npm run build
npm test
```

The five tools stay available through [Code Mode](https://anoma.ly/notes/codemode/). The same schemas describe and validate the write inputs, including each `goal.update` change type and its fields. The panel uses its own read-only RPC so browsing does not consume model turns.

To exercise the server and Desktop locally after building:

```sh
OPENCODE_BIN="$(command -v opencode)" npm run test:runtime
GOAL_SNAPSHOTS=test-results npm run test:desktop
```

The server tests use isolated installations and a local fake model endpoint. They exercise package discovery, RPC reads, change events, reviewer capture, warm reloads and migration from the old global link while retaining a goal. `npm test` skips the server cases unless `OPENCODE_BIN` is set. No provider credentials or paid model calls are needed.

The separate Desktop test runs the native renderer with synthetic goal data in light and dark themes. It checks navigation, keyboard focus, refresh, history and empty and unreadable states. Set `OPENCODE_DESKTOP` if the executable is outside `/Applications/OpenCode.app/Contents/MacOS/OpenCode`. Omit `GOAL_SNAPSHOTS` to discard the captures. The renderer test replaces the server connection with a fixture; the server tests exercise the real RPC separately.

Tests cover transitions, stale revisions, explicit reopening, repeated completion, and concurrent updates within one process. They also cover native-history and status-only recovery, failed capture stages, immutable builds, global/local precedence, missing invocation boundaries, replay after reload, queued notices from untracked invocations within one parent message, invocation markers, identity checks, partial and failed output, parallel finish rejection, deletion cleanup, capacity recovery, and transport failures. Contrasting project policy fixtures and older foreground reviewer results remain covered by unit tests. An earlier live-host test exercised manual compaction and restart. Pending-review recovery through compaction and automatic overflow compaction have not been tested on a disposable live V2 host.

OpenCode V2 plugin storage has no documented cross-process compare-and-swap. Concurrent writes to the same session from two server processes are unsupported. A session has one goal; completion can be explicitly reopened, but it cannot be replaced with a different goal in that session.

This is not a fork or restoration of the removed Goal package. It has no V1 entrypoint, autonomous verifier, shell executor, push, merge, or deployment authority.
