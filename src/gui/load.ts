import type { Inspection, Scope } from "./model/contract"

export async function load(server: ServerService, scope: Scope): Promise<Inspection> {
  const { sessionID, directory } = scope
  const unavailable = { state: "unavailable", sessionID } as const
  try {
    const response = await server.RpcAsync<Inspection | { output: Inspection }>(
      "goal-lite", "inspect", { sessionID }, { server: scope.server, directory, timeout: 10 },
    )
    if (!response.ok || !response.json) return unavailable
    const data = "output" in response.json ? response.json.output : response.json
    if (data?.sessionID !== sessionID) return unavailable
    if (data.state === "empty" || data.state === "unreadable" || data.state === "unavailable") return data
    if (data.state !== "goal" || typeof data.goal?.objective !== "string" || !Number.isSafeInteger(data.goal.revision) ||
      !Array.isArray(data.goal.criteria) || !Array.isArray(data.goal.tasks) || !Array.isArray(data.goal.constraints) ||
      !Array.isArray(data.goal.removedTasks) || !Array.isArray(data.assessment?.missingCriteria) ||
      !Array.isArray(data.assessment.openRequiredTasks) || !Array.isArray(data.assessment.unreviewedConstraints)) {
      return { state: "unreadable", sessionID }
    }
    return data
  } catch {
    return unavailable
  }
}
