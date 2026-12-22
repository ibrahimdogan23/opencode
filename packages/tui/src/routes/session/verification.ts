import { shortPath } from "./change-summary"

type Kind = "Tests" | "Build" | "Type check" | "Lint"
export type Outcome = "passed" | "failed" | "interrupted" | "unknown" | "running"
type Run = {
  kind: Kind
  command: string
  prepare?: string
  outcome: Outcome
  start: number
  end: number
  order: number
  exit?: number
  diagnostic?: string
  excerpt?: string[]
  failuresByName?: string[]
}
type Moment = { time: number; order: number }

const commands: [Kind, RegExp][] = [
  ["Tests", /^(?:bun|npm|pnpm|yarn) (?:run )?test|^(?:python3? -m )?pytest|^(?:cargo|go) test/],
  ["Build", /^(?:bun|npm|pnpm|yarn) run build|^(?:pnpm|yarn|cargo|go) build/],
  ["Type check", /^(?:bun|npm|pnpm|yarn) run typecheck|^(?:pnpm|yarn) typecheck|^(?:bunx |npx )?tsc --noEmit/],
  ["Lint", /^(?:bun|npm|pnpm|yarn) run lint|^(?:pnpm|yarn) lint|^ruff check|^eslint/],
]

// A pipeline's exit status may belong to another command. Never offer arbitrary arguments as a shell draft.
export function directCheck(command: unknown) {
  if (typeof command !== "string" || /[;&|<>$#\x60\r\n()]/.test(command)) return
  const line = command.trim().replace(/[ \t]+/g, " ")
  if (
    /(?:^| )(?:--help|-h|--version|--dry-run|--collect-only|--if-present|--list|--listTests|--fix|--watch|--showConfig)(?:[ =]|$)/.test(
      line,
    )
  )
    return
  for (const [kind, pattern] of commands) {
    const base = pattern.exec(line)?.[0]
    if (!base || (line.length > base.length && line[base.length] !== " ")) continue
    const simple = command === base || (base.endsWith("pytest") && command === base + " -q")
    return {
      kind,
      command: simple ? command : base,
      prepare: simple && !/^(?:npx|bunx) /.test(base) ? command : undefined,
    }
  }
}

function outputLines(output: string) {
  return output
    .slice(-32000)
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
}

function safeLine(line: string) {
  return !/[\p{Cc}\p{Cf}]|password|secret|token\s*[=:]|authorization|api[_-]?key|bearer\s|:\/\/|-----BEGIN|[A-Za-z0-9_/-]{48,}/iu.test(
    line,
  )
}

function diagnostic(lines: string[]) {
  for (const line of lines) {
    if (!safeLine(line)) continue
    const match = /^(.+?\.[\w]+)(\(\d+,\d+\)|:\d+(:\d+)?)(?:\s*:\s*|\s+)(.+)$/.exec(line)
    if (match) return (shortPath(match[1].replaceAll("\\", "/")) + match[2] + " · " + match[4]).slice(0, 180)
    if (
      /^(?:error TS\d+:|Build failed:|(?:Type|Syntax|Assertion|Import|Value|Reference|ModuleNotFound)?Error:|FAILED [\w./-]+\.py::)/i.test(
        line,
      )
    )
      return line.slice(0, 180)
  }
}

// Compare the names only when the failure list agrees with the terminal summary.
function pytestFailures(lines: string[], exit: number | undefined) {
  const summary = lines.findLast((line) => /^(?:=+ )?\d+ (?:passed|failed)\b.* in \d/.test(line))
  if (!summary || /error|deselected|skipped|xpass|xfail|rerun|interrupted/i.test(summary)) return
  const count = Number(/(\d+) failed/.exec(summary)?.[1] ?? 0)
  if (exit !== (count ? 1 : 0)) return
  const ids = new Set<string>()
  for (const line of lines) {
    const id = /^FAILED ([\w./-]+\.py::[\w.:/-]+)(?: - |$)/.exec(line)?.[1]
    if (id) ids.add(id)
  }
  if (ids.size === count) return [...ids]
}

export class Verification {
  private groups = new Map<string, Run[]>()

  record(
    command: unknown,
    workdir: unknown,
    data: Pick<Run, "outcome" | "start" | "end" | "order" | "exit">,
    output: string,
    truncated: boolean,
  ) {
    const check = directCheck(command)
    if (!check) return false
    const key = JSON.stringify([workdir, command])
    const runs = this.groups.get(key) ?? []
    const pytest = check.command.includes("pytest") && !truncated && output.length <= 32000
    const lines = data.outcome === "failed" || pytest ? outputLines(output) : []
    const excerpt =
      data.outcome === "failed" && !output.includes("-----BEGIN")
        ? lines
            .filter((line) => line && safeLine(line))
            .slice(-12)
            .map((line) => line.slice(0, 220))
        : undefined
    runs.push({
      ...check,
      ...data,
      prepare: workdir === undefined ? check.prepare : undefined,
      diagnostic: data.outcome === "failed" ? diagnostic(lines) : undefined,
      excerpt,
      failuresByName: pytest ? pytestFailures(lines, data.exit) : undefined,
    })
    this.groups.set(key, runs)
    return true
  }

  results(first: Moment | undefined, last: Moment | undefined, files: (Moment & { path: string })[]) {
    return Array.from(this.groups.values(), (runs) => {
      runs.sort((a, b) => a.start - b.start || a.order - b.order)
      const item = runs[runs.length - 1]
      const later = (file: Moment) => file.time > item.start || (file.time === item.start && file.order > item.order)
      const stale = !!last && later(last)
      const before =
        first &&
        !stale &&
        runs.slice(0, -1).findLast((run) => run.end < first.time || (run.end === first.time && run.order < first.order))
      return {
        ...item,
        stale,
        paths: files.filter(later).map((file) => shortPath(file.path)),
        attempts: runs.length,
        failures: runs.filter((run) => run.outcome === "failed" || run.outcome === "interrupted").length,
        comparison: before ? compareChecks(before, item) : undefined,
      }
    })
  }
}

export function compareChecks(before: Run, after: Run) {
  if (![before, after].every((run) => (run.outcome === "passed" || run.outcome === "failed") && run.exit !== undefined))
    return
  const previous = before.failuresByName
  const current = after.failuresByName
  const names = previous &&
    current && {
      added: current.filter((id) => !previous.includes(id)),
      remaining: current.filter((id) => previous.includes(id)),
      removed: previous.filter((id) => !current.includes(id)),
    }
  return { before: before.outcome, after: after.outcome, names }
}

export type CheckResult = ReturnType<Verification["results"]>[number]

export function verificationLabel(checks: CheckResult[], unverified: boolean, issues: number) {
  const failed = checks.filter((item) => item.outcome === "failed" && !item.stale)
  if (failed.length > 1) return failed.length + " checks failed"
  if (failed.length) return failed[0].kind + " failed"
  if (checks.some((item) => item.outcome === "running")) return "Checking…"
  if (checks.some((item) => item.outcome === "interrupted" || item.outcome === "unknown")) return "Check incomplete"
  if (checks.some((item) => item.stale)) return "Recheck needed"
  if (unverified) return "Tests unverified"
  if (issues) return "Review tool errors"
  if (!checks.length) return "Not verified"
  return (checks.length === 1 ? checks[0].kind : "Checks") + " passed"
}
