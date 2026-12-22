import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { canonicalToolName, executeCalls, finiteNumber } from "../../util/tool-display"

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
export function checkKind(command: unknown): Check | undefined {
  if (typeof command !== "string" || /[;&|<>$#\x60\r\n()]/.test(command)) return
  const line = command.trim().replace(/[ \t]+/g, " ")
  if (/(?:^| )(?:--help|-h|--version|--dry-run|--collect-only|--if-present|--list)(?: |$)/.test(line)) return
  if (/^(?:(?:bun|npm|pnpm|yarn) (?:run )?test|(?:python3? -m )?pytest|cargo test|go test)(?: |$)/.test(line))
    return "Tests"
  if (/^(?:(?:bun|npm|pnpm|yarn) run build|(?:pnpm|yarn|cargo|go) build)(?: |$)/.test(line)) return "Build"
}

type Evidence = {
  kind: Check
  outcome: Outcome
  start: number
  order: number
  exit?: number
}

function paths(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return []
    if ("file" in entry && typeof entry.file === "string") return [entry.file]
    if ("relativePath" in entry && typeof entry.relativePath === "string") return [entry.relativePath]
    return []
  })
}

export function executionSummary(steps: readonly SessionMessageInfo[]) {
  const files = new Set<string>()
  const evidence = new Map<string, Evidence>()
  const counts = { passed: 0, failed: 0, interrupted: 0, unknown: 0 }
  const last = { time: -Infinity, order: -1 }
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
      if (name === "shell") {
        const kind = checkKind(input.command)
        if (!kind) continue
        const key = JSON.stringify([input.workdir, input.command])
        const start = tool.time.ran ?? tool.time.created
        const previous = evidence.get(key)
        if (!previous || previous.start <= start)
          evidence.set(key, { kind, outcome, start, order, exit: finiteNumber(meta?.exit) })
        continue
      }
      const changed = paths(meta?.files)
      if (name === "execute") {
        for (const call of calls) {
          if (call.status === "completed") counts.passed++
          if (call.status === "error") counts.failed++
          if (call.status === "interrupted") counts.interrupted++
        }
        if (!changed.length) continue
      } else if (outcome !== "passed" || !["write", "edit", "patch"].includes(name)) continue
      if (!changed.length && typeof input.path === "string") changed.push(input.path)
      for (const path of changed) files.add(path.replaceAll("\\", "/").replace(/^\.\//, ""))
      if (end >= last.time) {
        last.time = end
        last.order = order
      }
    }
  }

  const checks = Array.from(evidence.values(), (item) => ({
    kind: item.kind,
    outcome: item.outcome,
    exit: item.exit,
    stale: last.time > item.start || (last.time === item.start && last.order > item.order),
  }))
  return { files: [...files], checks, counts, edited: last.order !== -1 }
}
