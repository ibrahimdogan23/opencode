import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { canonicalToolName, executeCalls, finiteNumber } from "../../util/tool-display"
import { changesFor, type FileChange, mergeChange, shortPath, sumLines } from "./change-summary"

type Check = "Tests" | "Build"
type Outcome = "passed" | "failed" | "interrupted" | "unknown" | "running"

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

// Recognize direct invocations only. A pipeline's exit status may belong to a different command.
function directCheck(command: unknown): { kind: Check; command: string } | undefined {
  if (typeof command !== "string" || /[;&|<>$#\x60\r\n()]/.test(command)) return
  const line = command.trim().replace(/[ \t]+/g, " ")
  if (/(?:^| )(?:--help|-h|--version|--dry-run|--collect-only|--if-present|--list)(?: |$)/.test(line)) return
  const tests = /^((?:bun|npm|pnpm|yarn) (?:run )?test|(?:python3? -m )?pytest|cargo test|go test)(?: |$)/.exec(line)
  if (tests) return { kind: "Tests", command: tests[1] }
  const build = /^((?:bun|npm|pnpm|yarn) run build|(?:pnpm|yarn|cargo|go) build)(?: |$)/.exec(line)
  if (build) return { kind: "Build", command: build[1] }
}

export function checkKind(command: unknown) {
  return directCheck(command)?.kind
}

type Evidence = {
  kind: Check
  command: string
  outcome: Outcome
  start: number
  order: number
  exit?: number
  attempts: number
  failures: number
}

// A claim can prompt a review, but never supplies evidence that a command succeeded.
function reportsPassingTests(message: SessionMessageInfo | undefined) {
  if (message?.type !== "assistant") return false
  return message.content.some((part) => {
    if (part.type !== "text") return false
    return part.text.split(/```/).some((block, index) => {
      if (index % 2) return false
      return block.split(/(?:[.!?]\s+|\n)/).some((sentence) => {
        if (/^\s*>|\b(?:if|when|should|would|could|might|will|not|never|expect|expected|assuming)\b/i.test(sentence))
          return false
        return /\btests?\s+(?:`[^`\n]{1,160}`\s+)?(?:now )?pass(?:es|ed)?\b|^\s*passes\s+`?test[\w./-]*\b/i.test(
          sentence,
        )
      })
    })
  })
}

export function executionSummary(steps: readonly SessionMessageInfo[]) {
  const changes = new Map<string, FileChange>()
  const evidence = new Map<string, Evidence>()
  const counts = { passed: 0, failed: 0, interrupted: 0, unknown: 0 }
  const issues: string[] = []
  let last: { time: number; order: number } | undefined
  let order = 0
  for (const message of steps) {
    if (message.type !== "assistant") continue
    for (const tool of message.content) {
      if (tool.type !== "tool" || tool.state.status === "streaming" || tool.state.status === "running") continue
      order++
      const name = canonicalToolName(tool.name)
      const outcome = toolOutcome(tool)
      const meta = tool.state.metadata
      const input = tool.state.input
      const end = tool.time.completed ?? tool.time.created
      if (outcome === "running") continue
      const calls = name === "execute" ? executeCalls(meta?.toolCalls) : []
      if (!calls.length || outcome !== "passed") counts[outcome]++
      const check = name === "shell" && directCheck(input.command)
      if (check) {
        const key = JSON.stringify([input.workdir, input.command])
        const start = tool.time.ran ?? tool.time.created
        const previous = evidence.get(key)
        const latest =
          previous && previous.start > start
            ? previous
            : { ...check, outcome, start, order, exit: finiteNumber(meta?.exit) }
        evidence.set(key, {
          ...latest,
          attempts: (previous?.attempts ?? 0) + 1,
          failures: (previous?.failures ?? 0) + Number(outcome === "failed" || outcome === "interrupted"),
        })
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
      const changed = changesFor(tool, name)
      if (!changed.length && name === "execute") continue
      for (const change of changed) changes.set(change.path, mergeChange(changes.get(change.path), change, end, order))
      if (!last || end >= last.time) last = { time: end, order }
    }
  }

  const details = [...changes.values()]
  const checks = Array.from(evidence.values(), (item) => {
    const later = (file: { time: number; order: number }) =>
      file.time > item.start || (file.time === item.start && file.order > item.order)
    return { ...item, stale: !!last && later(last), paths: details.filter(later).map((file) => shortPath(file.path)) }
  })
  const unverified = !!last && !checks.some((item) => item.kind === "Tests") && reportsPassingTests(steps.at(-1))
  const attention =
    Number(unverified) + issues.length + checks.filter((check) => check.stale || check.outcome !== "passed").length
  return {
    files: [...changes.keys()],
    details,
    total: sumLines(details),
    checks,
    counts,
    edited: !!last,
    issues,
    unverified,
    attention,
  }
}
