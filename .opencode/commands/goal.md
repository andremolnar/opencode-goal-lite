---
description: Start or continue a Goal Lite goal and work on it in this session
subagent: false
---

Start, continue, or explicitly reopen work on this goal in the current session (not just a draft):

$ARGUMENTS

Load and follow the `goal-crafting` skill. Call `tools.goal.status` first. Use the skill to start, continue, or explicitly reopen the goal. If work can proceed, begin its next actionable task in this turn.

When a reviewer is required, follow the skill's **Final review** procedure. Use the recorded state to decide whether to request a review, wait for its result, or finish with the current pass. Do not launch another review solely because the gate is configured.

An open PR is not required for goal completion. If the project expects one and none is open, list opening it as the next handoff step.
