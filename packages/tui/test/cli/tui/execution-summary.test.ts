import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool } from "@opencode/client"
import { SessionTurn } from "@opencode/util/session-turn"
import { checkKind, executionSummary, toolOutcome } from "../../../src/routes/session/execution-summary"

function step(...content: SessionMessageAssistantTool[]): SessionMessageAssistant {
  return {
    id: "a",
    type: "assistant",
    model: { id: "a", providerID: "p" },
    agent: "build",
    time: { created: 1 },
    content,
  }
}

function call(
  name: string,
  at: number,
  input: Record<string, string>,
  metadata: Record<string, number | boolean | string | { file: string }[]> = {},
): SessionMessageAssistantTool {
  return {
    type: "tool",
    name,
    id: String(at),
    time: { created: at, ran: at, completed: at + 1 },
    state: { status: "completed", input, metadata, content: [{ type: "text", text: "exit code 0" }] },
  }
}

const edit = call("edit", 5, { path: "src/a.ts" })
const pass = call("bash", 2, { command: "bun test" }, { exit: 0 })
const fail = call("shell", 8, { command: "npm run build" }, { exit: 2 })
const error: SessionMessageAssistantTool = {
  ...edit,
  state: { status: "error", input: { path: "other" }, error: { type: "Fixture", message: "failed" } },
}

test("no checks inferred from file changes", () => {
  expect(executionSummary([step(edit)])).toMatchObject({ edited: true, checks: [] })
  expect(executionSummary([])).toMatchObject({ edited: false, files: [], checks: [] })
})

test("a new turn after idle excludes checks from the previous one", () => {
  const next = step(edit)
  const history = [
    step(pass),
    { id: "i", type: "idle" as const, outcome: "succeeded" as const, time: { created: 3 } },
    { id: "u", type: "user" as const, time: { created: 4 }, text: "Next" },
    next,
  ]
  expect(executionSummary(SessionTurn.turnSteps(history, next, { index: 3 })).checks).toEqual([])
})

test("Code Mode file metadata invalidates an earlier check", () => {
  const script = call("execute", 8, {}, { files: [{ file: "index.ts" }] })
  expect(executionSummary([step(pass, script)])).toMatchObject({
    files: ["index.ts"],
    checks: [{ kind: "Tests", stale: true }],
  })
})

test("a new run after an edit restores freshness without erasing failure history", () => {
  const before = call("shell", 2, { command: "pytest" }, { exit: 1 })
  const after = call("shell", 9, { command: "pytest" }, { exit: 0 })
  expect(executionSummary([step(before, edit, after)])).toMatchObject({
    checks: [{ kind: "Tests", outcome: "passed", stale: false }],
    counts: { failed: 1, passed: 2 },
  })
})

test("a command with no exit code remains unknown despite its text output", () => {
  const result = executionSummary([step(call("shell", 1, { command: "pytest" }))])
  expect(result.checks[0]?.outcome).toBe("unknown")
  expect(result.counts.unknown).toBe(1)
})

test("counts paths once across writes, edits and multi-file patches", () => {
  const write = call("write", 1, { path: ".\\src\\a.ts" })
  const patch = call("apply_patch", 8, {}, { files: [{ file: "src/a.ts" }, { file: "src/b.ts" }] })
  expect(executionSummary([step(write, edit), step(patch, error)]).files).toEqual(["src/a.ts", "src/b.ts"])
})
test("later edits invalidate tests across steps, build has its own status", () => {
  const summary = executionSummary([step(pass), step(edit, fail)])
  expect(summary.checks).toEqual([
    { kind: "Tests", outcome: "passed", stale: true, exit: 0 },
    { kind: "Build", outcome: "failed", stale: false, exit: 2 },
  ])
  expect(summary.counts.failed).toBe(1)
})
test("overlapping edit invalidates even if the command completes last", () => {
  const overlap = { ...pass, time: { created: 1, ran: 2, completed: 9 } }
  expect(executionSummary([step(edit, overlap)]).checks[0]?.stale).toBe(true)
})
test("reads and failed edits do not invalidate a passing test", () => {
  const r = executionSummary([step(pass, error, call("read", 7, { path: "b" }))])
  expect(r.checks[0]?.stale).toBe(false)
  expect(r.files).toEqual([])
  expect(r.counts.failed).toBe(1)
})
test("retry replaces only the matching command and workdir", () => {
  const build = call("shell", 10, { command: "npm run build" }, { exit: 0 })
  const other = call("shell", 12, { command: "npm run build", workdir: "web" }, { exit: 1 })
  const r = executionSummary([step(fail, build, other)])
  expect(r.checks.map((x) => x.outcome)).toEqual(["passed", "failed"])
  expect(r.counts.failed).toBe(2)
})
test("missing exit and background dispatch do not count as passes", () => {
  expect(toolOutcome(call("shell", 1, { command: "bun test" }))).toBe("unknown")
  expect(toolOutcome(call("shell", 1, { command: "bun test" }, { status: "running", exit: 0 }))).toBe("unknown")
})
test("interruption and timeout take precedence over a zero exit", () => {
  for (const key of ["interrupted", "timeout", "signal", "killed"])
    expect(toolOutcome(call("shell", 1, {}, { [key]: true, exit: 0 }))).toBe("interrupted")
})
test("only explicit direct checks provide evidence", () => {
  for (const cmd of [
    "echo npm test",
    "npm test && echo ok",
    "bun test | cat",
    "pytest --collect-only",
    "npm run build --help",
    "npm test; true",
    "printf 'pytest'",
    "go test\nfoo",
    "test -f foo",
  ])
    expect(checkKind(cmd)).toBeUndefined()
  for (const cmd of ["npm test", "python -m pytest -q", "bun test src", "pnpm run test", "cargo test", "go test ./..."])
    expect(checkKind(cmd)).toBe("Tests")
  expect(checkKind("npm run build")).toBe("Build")
})
test("a new prompt in legacy sessions starts a clean summary", () => {
  const next = step(edit)
  const history = [step(pass), { id: "u", type: "user" as const, time: { created: 4 }, text: "Next" }, next]
  expect(executionSummary(SessionTurn.turnSteps(history, next, { index: 2, legacy: true })).checks).toEqual([])
})
