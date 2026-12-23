import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { canonicalToolName, executeCalls, finiteNumber } from "../../util/tool-display"
import { changesFor, type FileChange, mergeChange, readSnapshot, sumLines } from "./change-summary"
import { directCheck, type Outcome, Verification, verificationLabel } from "./verification"

export function toolOutcome(tool: SessionMessageAssistantTool): Outcome {
  const state = tool.state
  if (state.status === "running" || state.status === "streaming") return "running"
  const meta = state.metadata
  if (meta?.interrupted || meta?.signal || meta?.timeout || meta?.killed) return "interrupted"
  if (state.status === "error") return "failed"
  if (canonicalToolName(tool.name) !== "shell") return "passed"
  if (meta?.status === "running") return "unknown"
  const exit = finiteNumber(meta?.exit)
  if (exit === undefined) return "unknown"
  return exit === 0 ? "passed" : "failed"
}

export function checkKind(command: unknown) {
  return directCheck(command)?.kind
}

// Only native shell checks immediately following this response can update its verification.
export function followupChecks(messages: readonly SessionMessageInfo[], index = -1) {
  const checks: SessionMessageInfo[] = []
  if (index < 0) return checks
  for (let i = index + 1; i < messages.length; i++) {
    const message = messages[i]
    if (message.type === "idle") continue
    if (message.type !== "shell" || !directCheck(message.command)) break
    checks.push(message)
  }
  return checks
}

// A claim can prompt a review, but never supplies evidence that a command succeeded.
function reportsPassingTests(message: SessionMessageInfo | undefined) {
  if (message?.type !== "assistant") return false
  return message.content.some((part) => {
    if (part.type !== "text") return false
    return part.text.split(/```/).some((block, index) => {
      if (index % 2) return false
      return block.split(/(?:[.!?]\s+|\n)/).some((sentence) => {
        if (
          /^\s*>|\b(?:if|when|should|would|could|might|will|not|never|expect|expected|assuming|except)\b/i.test(
            sentence,
          )
        )
          return false
        if (/\b[1-9]\d*\s+(?:tests?\s+)?fail(?:ed|ing|ures?)?\b/i.test(sentence)) return false
        if (/\btests?\b.*\b[1-9]\d*\s+pass(?:ed)?\s*,\s*0\s+fail(?:ed)?\b/i.test(sentence)) return true
        if (
          /^(?:tüm |bütün )?testler(?:in tamamı)? (?:başarıyla )?(?:geçti|başarılı)(?:[.!]|$)/iu.test(sentence.trim())
        )
          return true
        return /\btests?\s+(?:`[^`\n]{1,160}`\s+)?(?:now )?pass(?:es|ed)?\b|^\s*passes\s+`?test[\w./-]*\b/i.test(
          sentence,
        )
      })
    })
  })
}

export function executionSummary(steps: readonly SessionMessageInfo[]) {
  const changes = new Map<string, FileChange>()
  const verification = new Verification()
  const counts = { passed: 0, failed: 0, interrupted: 0, unknown: 0 }
  const issues: string[] = []
  const denied: string[] = []
  let first: { time: number; order: number } | undefined
  let last: { time: number; order: number } | undefined
  let order = 0
  let snapshot: ReturnType<typeof readSnapshot>
  for (const message of steps) {
    if (message.type === "shell") {
      snapshot = undefined
      const exit = finiteNumber(message.exit)
      const outcome =
        message.status === "running"
          ? "running"
          : message.status !== "exited"
            ? "interrupted"
            : exit === undefined
              ? "unknown"
              : exit === 0
                ? "passed"
                : "failed"
      verification.record(
        message.command,
        undefined,
        {
          outcome,
          exit,
          order: ++order,
          start: message.time.created,
          end: message.time.completed ?? message.time.created,
        },
        message.output?.output ?? "",
        !!message.output?.truncated,
      )
      continue
    }
    if (message.type !== "assistant") continue
    for (const tool of message.content) {
      if (tool.type !== "tool" || tool.state.status === "streaming" || tool.state.status === "running") continue
      order++
      const name = canonicalToolName(tool.name)
      const prior = snapshot
      snapshot = name === "read" ? readSnapshot(tool) : undefined
      if (tool.state.status === "error" && tool.state.error.type === "permission.rejected") {
        denied.push(name)
        continue
      }
      const outcome = toolOutcome(tool)
      const meta = tool.state.metadata
      const input = tool.state.input
      const end = tool.time.completed ?? tool.time.created
      if (outcome === "running") continue
      const calls = name === "execute" ? executeCalls(meta?.toolCalls) : []
      if (!calls.length || outcome !== "passed") counts[outcome]++
      if (name === "shell") {
        const output = tool.state.content?.[0]
        if (
          verification.record(
            input.command,
            input.workdir,
            {
              outcome,
              start: tool.time.ran ?? tool.time.created,
              end,
              order,
              exit: finiteNumber(meta?.exit),
            },
            output?.type === "text" ? output.text : "",
            !!meta?.truncated,
          )
        )
          continue
      }
      if (outcome === "failed" || outcome === "interrupted") issues.push(name + " " + outcome)
      for (const call of calls) {
        if (call.status === "completed") counts.passed++
        if (call.status === "error" || call.status === "interrupted") {
          const status = call.status === "error" ? "failed" : "interrupted"
          counts[status]++
          issues.push(call.tool + " " + status)
        }
      }
      if (name !== "execute" && (outcome !== "passed" || !["write", "edit", "patch"].includes(name))) continue
      const changed = changesFor(tool, name, prior)
      if (!changed.length && name === "execute") continue
      for (const change of changed) changes.set(change.path, mergeChange(changes.get(change.path), change, end, order))
      const start = tool.time.ran ?? tool.time.created
      if (!first || start < first.time) first = { time: start, order }
      if (!last || end >= last.time) last = { time: end, order }
    }
  }

  const details = [...changes.values()]
  const checks = verification.results(first, last, details)
  const claimed = !!last && reportsPassingTests(steps.findLast((step) => step.type === "assistant"))
  const unverified = claimed && !checks.some((item) => item.kind === "Tests")
  const attention =
    Number(unverified) +
    denied.length +
    issues.length +
    checks.filter((check) => check.stale || check.outcome !== "passed").length
  return {
    files: [...changes.keys()],
    details,
    total: sumLines(details),
    checks,
    counts,
    edited: !!last,
    issues,
    denied,
    label: verificationLabel(checks, unverified, issues.length),
    claimed,
    unverified,
    attention,
  }
}
