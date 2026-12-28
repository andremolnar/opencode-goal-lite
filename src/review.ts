import { z } from "zod"
import { blocker } from "./schema.js"

const report = z.object({
  verdict: z.enum(["pass", "blocked"]),
  findings: z.array(blocker.extend({
    severity: z.enum(["P0", "P1", "high", "medium", "low"]),
    status: z.enum(["open", "resolved"]),
  })).max(100).refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length, "Duplicate reviewer finding"),
})
export type ReviewReport = z.infer<typeof report>

export function reviewText(content: unknown, separator: string): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  const entries: unknown[] = content
  for (const part of entries) {
    if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
      parts.push(part.text)
    }
  }
  return parts.join(separator)
}

export function parseReviewReport(content: unknown): ReviewReport {
  const lines = reviewText(content, "\n").trimEnd().split(/\r?\n/)
  const reports = lines.filter(line => line.startsWith("GOAL_LITE_REVIEW_JSON:"))
  const last = reports[0]
  const match = last && reports.length === 1 && last === lines.at(-1) && /^GOAL_LITE_REVIEW_JSON: (\{.*\})$/.exec(last)
  if (!match || !match[1]) throw new Error("Reviewer must provide one final GOAL_LITE_REVIEW_JSON line")
  let value: unknown
  try { value = JSON.parse(match[1]) } catch (cause) { throw new Error("Reviewer report is not valid JSON", { cause }) }
  return report.parse(value)
}
