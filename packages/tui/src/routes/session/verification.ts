import { shortPath } from "./change-summary"
import type { Examples } from "./test-coverage"
import type { TestEvidence } from "./test-evidence"
import { safeLine, testOutput, unavailable, type Totals } from "./check-output"

type Kind = "Tests" | "Build" | "Type check" | "Lint"
export type Outcome = "passed" | "failed" | "interrupted" | "unknown" | "running"
type Run = {
  kind: Kind
  command: string
  abbreviated?: boolean
  prepare?: string
  outcome: Outcome | "unavailable"
  totals?: Totals
  deselected?: number
  timedOut?: boolean
  targeted?: boolean
  full?: boolean
  start: number
  end: number
  order: number
  exit?: number
  diagnostic?: string
  assertion?: string
  excerpt?: string[]
  failuresByName?: string[]
  passesByName?: string[]
  namesComplete?: boolean
  testFiles?: string[]
  examples?: Examples
  proof?: TestEvidence
  incomplete?: string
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

function assertion(lines: string[]) {
  const expected = lines.findIndex((line) => /^Expected: /.test(line))
  const received = lines[expected + 1]
  if (expected >= 0 && received?.startsWith("Received: ")) {
    const pair = lines[expected] + " · " + received
    if (safeLine(pair)) return pair.slice(0, 180)
  }
  const reason = lines.find((line) => /^E\s+(?:assert |AssertionError: )/.test(line) && safeLine(line))
  return reason?.replace(/^E\s+/, "").slice(0, 180)
}

function diagnostic(lines: string[]) {
  const frame = lines.find((line) => /^at .*\.[jt]sx?:\d+:\d+\)?$/.test(line) && safeLine(line))
  if (frame && lines.some((line) => line.startsWith("Expected: "))) {
    const path = frame
      .slice(frame.lastIndexOf("(") + 1)
      .replace(/^at /, "")
      .replace(/\)$/, "")
      .replaceAll("\\", "/")
    return shortPath(path).slice(0, 180)
  }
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
    const lines = data.outcome === "failed" || check.kind === "Tests" ? outputLines(output) : []
    const tests =
      check.kind === "Tests" && (data.outcome === "passed" || data.outcome === "failed")
        ? testOutput(lines, data.exit, truncated || output.length > 32000)
        : undefined
    const missing = data.outcome === "failed" && !tests ? unavailable(lines, data.exit) : undefined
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
      abbreviated: check.command !== command,
      prepare: workdir === undefined ? check.prepare : undefined,
      outcome: missing
        ? "unavailable"
        : tests && tests.totals.passed + tests.totals.failed === 0
          ? "unknown"
          : data.outcome,
      diagnostic: missing ?? (data.outcome === "failed" ? diagnostic(lines) : undefined),
      assertion:
        data.outcome === "failed" && check.kind === "Tests" && !missing && !output.includes("-----BEGIN")
          ? assertion(lines)
          : undefined,
      excerpt,
      ...tests,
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

function compareNames(previous: string[], current: string[]) {
  const removed = [...previous]
  const added: string[] = []
  const remaining: string[] = []
  for (const id of current) {
    const index = removed.indexOf(id)
    if (index < 0) added.push(id)
    else remaining.push(...removed.splice(index, 1))
  }
  return { added, remaining, removed }
}

function completeNames(run: Run) {
  if (!run.totals || run.totals.skipped || !run.failuresByName) return
  const passed = run.passesByName ?? []
  if (passed.length !== run.totals.passed || run.failuresByName.length !== run.totals.failed) return
  const names = [...passed, ...run.failuresByName]
  if (new Set(names).size === names.length) return names
}

export function compareChecks(before: Run, after: Run) {
  if (![before, after].every((run) => (run.outcome === "passed" || run.outcome === "failed") && run.exit !== undefined))
    return
  const previous = before.failuresByName
  const current = after.failuresByName
  const names = previous && current && compareNames(previous, current)
  const failed =
    before.totals && after.totals ? { before: before.totals.failed, after: after.totals.failed } : undefined
  const regression =
    (before.outcome === "passed" && after.outcome === "failed") ||
    !!names?.added.length ||
    !!(failed && failed.after > failed.before)
  const baseline = completeNames(before)
  const observed = completeNames(after)
  const missing = baseline && observed && baseline.filter((name) => !observed.includes(name))
  // A disappearing failure can mean a removed test. Only report transitions we observed twice.
  const unique = (run: Run, name: string) =>
    [...(run.passesByName ?? []), ...(run.failuresByName ?? [])].filter((test) => test === name).length === 1
  const passed =
    before.namesComplete && after.namesComplete
      ? after.passesByName?.filter((name) => unique(before, name) && unique(after, name))
      : undefined
  return {
    before: before.outcome,
    after: after.outcome,
    names,
    failed,
    regression,
    priorTotals: before.totals,
    priorDeselected: before.deselected,
    files: before.proof?.tests,
    sources: before.proof?.sources,
    incomplete: before.incomplete,
    missing,
    recovered: passed?.filter((name) => previous?.includes(name)),
    retained: passed?.filter((name) => before.passesByName?.includes(name)),
  }
}

export type CheckResult = ReturnType<Verification["results"]>[number]

export function verificationLabel(checks: CheckResult[], unverified: boolean, issues: number) {
  const failed = checks.filter((item) => item.outcome === "failed" && !item.stale)
  if (failed.length > 1) return failed.length + " checks failed"
  if (failed.length) return failed[0].kind + " failed"
  if (checks.some((item) => item.outcome === "running")) return "Checking…"
  if (checks.some((item) => item.timedOut)) return "Check timed out"
  if (checks.some((item) => item.outcome === "unavailable")) return "Check unavailable"
  if (checks.some((item) => item.outcome === "interrupted" || item.outcome === "unknown")) return "Check incomplete"
  if (checks.some((item) => item.stale)) return "Recheck needed"
  if (checks.some((item) => item.incomplete)) return "Test results incomplete"
  if (unverified) return "Tests unverified"
  if (issues) return "Review tool errors"
  if (!checks.length) return "Not verified"
  const opaque = checks.find((item) => item.kind === "Tests" && !item.totals)
  if (opaque) return (opaque.targeted ? "Targeted test" : "Test") + " command passed · counts unknown"
  if (checks.some((item) => item.targeted) && !checks.some((item) => item.full)) return "Targeted checks passed"
  return (checks.length === 1 ? checks[0].kind : "Checks") + " passed"
}
