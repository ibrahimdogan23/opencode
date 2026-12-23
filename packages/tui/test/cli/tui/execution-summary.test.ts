import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool } from "@opencode/client"
import { SessionTurn } from "@opencode/util/session-turn"
import { shortPath } from "../../../src/routes/session/change-summary"
import { checkKind, executionSummary, followupChecks, toolOutcome } from "../../../src/routes/session/execution-summary"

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
  metadata: Record<string, number | boolean | string | Record<string, string | number>[]> = {},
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

test("a denied command is not an observed test failure or a substitute for a run", () => {
  const blocked: SessionMessageAssistantTool = {
    ...pass,
    state: {
      status: "error",
      input: { command: "bun test" },
      error: { type: "permission.rejected", message: "Blocked" },
    },
  }
  const result = executionSummary([step(blocked)])
  expect(result.checks).toHaveLength(0)
  expect(result.denied).toEqual(["shell"])
  expect(result.counts.failed).toBe(0)
  const next = executionSummary([step(blocked, pass)])
  expect(next.checks).toHaveLength(1)
  expect(next.checks[0].outcome).toBe("passed")
  expect(next.issues).toHaveLength(0)
})

test("estimates a rewrite only from a complete, matching file read", () => {
  const path = "C:\\work\\task.py"
  const read = call("read", 1, { path }, { truncated: false })
  const write = call("write", 5, { path, content: "first\nnew\nother\nlast\n" })
  const content = "Read file " + path + ", lines 1-3\n1: first\r\n2: old\r\n3: last\r"
  if (read.state.status !== "completed") throw new Error("expected completed read")
  read.state.content = [{ type: "text", text: content }]
  const change = executionSummary([step(read, write)])
  expect(change.total).toEqual({ additions: 2, deletions: 1 })
  expect(change.details[0].estimated).toBe(true)
  expect(executionSummary([step(read, pass, write)]).total).toBeUndefined()
  expect(executionSummary([step(read, call("write", 5, { path: "other.py", content: "new" }))]).total).toBeUndefined()
  read.state.content = [{ type: "text", text: content.replace("lines 1-3", "lines 2-4") }]
  expect(executionSummary([step(read, write)]).total).toBeUndefined()
  read.state.content = [{ type: "text", text: content }]
  read.state.metadata = { truncated: true }
  expect(executionSummary([step(read, write)]).total).toBeUndefined()
})

test("flags direct Turkish test claims but ignores negation and instructions", () => {
  const answer = step()
  for (const text of ["Tüm testler geçti.", "Testler başarılı."]) {
    answer.content = [{ type: "text", text }]
    expect(executionSummary([step(edit), answer]).unverified).toBe(true)
  }
  for (const text of ["Testler başarılı olmadı.", "Testler geçerse devam et.", "Testler geçti mi?"]) {
    answer.content = [{ type: "text", text }]
    expect(executionSummary([step(edit), answer]).unverified).toBe(false)
  }
})

test("summarizes per-file activity without counting context as an edited declaration", () => {
  const patch = call(
    "apply_patch",
    1,
    {},
    {
      files: [
        {
          file: "task.py",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1,3 +1,3 @@\n def solve(x):\n-    return x\n+    return x+1\n def untouched():",
        },
        {
          file: "src/ui.ts",
          status: "added",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+export const show = () => 1",
        },
        { file: "obsolete.md", status: "deleted", additions: 0, deletions: 3 },
      ],
    },
  )
  const next = call(
    "edit",
    4,
    {},
    {
      files: [
        {
          file: "./src/ui.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@\n+export function render() {}",
        },
      ],
    },
  )
  expect(executionSummary([step(patch, next)])).toMatchObject({
    attention: 0,
    total: { additions: 3, deletions: 5 },
    details: [
      { path: "task.py", status: "modified", symbols: ["solve()"] },
      {
        path: "src/ui.ts",
        status: "added",
        edits: 2,
        symbols: ["show()", "render()"],
        lines: { additions: 2, deletions: 1 },
      },
      { path: "obsolete.md", status: "deleted", symbols: [] },
    ],
  })
})

test("write output identifies the project file but cannot supply line totals", () => {
  const write = call("write", 1, { path: "C:\\Users\\test\\project\\task.py", content: "def solve(x):\n    return x" })
  if (write.state.status !== "completed") throw new Error("expected completed write")
  write.state.content = [{ type: "text", text: "Wrote file successfully: task.py" }]
  const result = executionSummary([step(write)])
  expect(result.details[0]).toMatchObject({ path: "task.py", status: "modified", symbols: ["solve()"] })
  expect(result.total).toBeUndefined()
  expect(shortPath("C:/Users/test/project/task.py")).toBe("…/project/task.py")
})

test("missing or invalid stats never produce a partial total", () => {
  const patch = call(
    "patch",
    1,
    {},
    {
      files: [
        { file: "one", additions: 2, deletions: 0 },
        { file: "two", additions: -1, deletions: 0 },
      ],
    },
  )
  expect(executionSummary([step(patch)]).total).toBeUndefined()
})

test("a passed retry clears attention, retaining history without exposing arguments", () => {
  const input = { command: "pytest --token private" }
  const result = executionSummary([
    step(call("shell", 1, input, { exit: 1 }), edit, call("shell", 8, input, { exit: 0 })),
  ])
  expect(result).toMatchObject({ attention: 0, checks: [{ command: "pytest", attempts: 2, failures: 1, paths: [] }] })
  expect(JSON.stringify(result)).not.toContain("private")
})

test("a check lists only subsequent edits and counts each outstanding check once", () => {
  const before = call("write", 1, { path: "before.ts" })
  const interrupted = call("shell", 10, { command: "go test" }, { timeout: true })
  const result = executionSummary([step(before, pass, edit, interrupted)])
  expect(result).toMatchObject({
    attention: 2,
    checks: [{ paths: ["src/a.ts"] }, { outcome: "interrupted", paths: [] }],
  })
})
const fail = call("shell", 8, { command: "npm run build" }, { exit: 2 })
const error: SessionMessageAssistantTool = {
  ...edit,
  state: { status: "error", input: { path: "other" }, error: { type: "Fixture", message: "failed" } },
}

test("no checks inferred from file changes", () => {
  expect(executionSummary([step(edit)])).toMatchObject({ edited: true, checks: [] })
  expect(executionSummary([])).toMatchObject({ edited: false, files: [], checks: [] })
})

test("a success claim without a recorded test warrants review, never a pass", () => {
  const answer = step()
  answer.content = [{ type: "text", text: "All tests passed." }]
  expect(executionSummary([step(edit), answer])).toMatchObject({ attention: 1, unverified: true, checks: [] })
  expect(executionSummary([step(edit, call("shell", 8, { command: "pytest" }, { exit: 0 })), answer])).toMatchObject({
    attention: 0,
    unverified: false,
  })
})

test.each(["Tests: bun test — 3 pass, 0 fail.", "bun test — **3 passed, 0 failed**."])(
  "attributes numeric success reports to the agent: %s",
  (text) => {
    const answer = step()
    answer.content = [{ type: "text", text }]
    expect(executionSummary([step(edit), answer])).toMatchObject({ claimed: true, unverified: true, checks: [] })
  },
)

test.each([
  "Tests should pass.",
  "2 tests passed, 1 failed.",
  "All tests passed except the API suite.",
  "Tests: 0 pass, 0 fail.",
  "If tests pass, merge.",
  "```\nTests passed\n```",
  "> All tests passed.",
  "Tests were not run.",
])("does not treat %s as a test claim", (text) => {
  const answer = step()
  answer.content = [{ type: "text", text }]
  expect(executionSummary([step(edit), answer]).attention).toBe(0)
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
  expect(summary.checks).toMatchObject([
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
  expect(r.issues).toEqual(["edit failed"])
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

function run(at: number, command: string, exit: number, text: string, truncated = false) {
  const tool = call("shell", at, { command }, { exit, truncated })
  if (tool.state.status !== "completed") throw new Error("expected a completed shell")
  tool.state.content = [{ type: "text", text }]
  return tool
}

const prior = run(
  1,
  "pytest -q",
  1,
  "FAILED test_a.py::test_old\nFAILED test_a.py::test_same\n2 failed, 1 passed in 0.07s",
)
const current = run(
  10,
  "pytest -q",
  1,
  "FAILED test_a.py::test_new - AssertionError\nFAILED test_a.py::test_same\n2 failed, 1 passed in 0.04s",
)

test("identifies changed pytest failures even when failure counts match", () => {
  const result = executionSummary([step(prior, edit, current)])
  expect(result.label).toBe("Tests failed")
  expect(result.checks[0].comparison).toMatchObject({
    before: "failed",
    after: "failed",
    names: {
      added: ["test_a.py::test_new"],
      remaining: ["test_a.py::test_same"],
      removed: ["test_a.py::test_old"],
    },
  })
})

test("does not promote a retry, a concurrent run or a stale check to an edit comparison", () => {
  const overlap = { ...prior, time: { ...prior.time, completed: 7 } }
  for (const history of [
    [prior, current],
    [overlap, edit, current],
    [prior, edit, current, call("edit", 14, { path: "b" })],
  ]) {
    expect(executionSummary([step(...history)]).checks[0].comparison).toBeUndefined()
  }
})

test("incomplete summaries cannot identify regressions by name", () => {
  for (const next of [
    run(8, "pytest -q", 1, "FAILED test_new.py::test_x\n2 failed in 1s"),
    run(8, "pytest -q", 0, "2 passed in 1s", true),
  ]) {
    const check = executionSummary([step(prior, edit, next)]).checks[0]
    expect(check.comparison).toBeDefined()
    expect(check.comparison?.names).toBeUndefined()
  }
})

test("prioritizes failures, then incomplete and outdated checks", () => {
  const incomplete = call("shell", 9, { command: "npm run lint" }, { timeout: true })
  expect(executionSummary([step(edit)]).label).toBe("Not verified")
  expect(executionSummary([step(pass, edit)]).label).toBe("Recheck needed")
  expect(executionSummary([step(pass, edit, incomplete)]).label).toBe("Check incomplete")
  expect(executionSummary([step(pass, edit, incomplete, fail)]).label).toBe("Build failed")
  expect(executionSummary([step(edit, call("shell", 10, { command: "ruff check" }, { exit: 0 }))]).label).toBe(
    "Lint passed",
  )
})

test("shows a compiler location while suppressing sensitive and irrelevant log lines", () => {
  const compile = run(
    9,
    "tsc --noEmit",
    2,
    "Error: password=private\nsrc/a.ts(12,4): error TS2322: Type mismatch\nSECRET=x",
  )
  const result = executionSummary([step(edit, compile)])
  expect(result.checks[0]).toMatchObject({
    kind: "Type check",
    diagnostic: "src/a.ts(12,4) · error TS2322: Type mismatch",
    prepare: "tsc --noEmit",
  })
  expect(JSON.stringify(result)).not.toContain("private")
})

test("only known, unmodified commands in the default working directory can become shell drafts", () => {
  const other = call("shell", 2, { command: "bun test", workdir: "sub" }, { exit: 1 })
  for (const tool of [other, run(2, "pytest --token foo", 1, ""), run(2, "npm test -- extra", 1, "")])
    expect(executionSummary([step(tool)]).checks[0].prepare).toBeUndefined()
  for (const command of [
    "npm test && echo ok",
    "npm test --help",
    "bun test --watch",
    "pytest --collect-only",
    "tsc --noEmit --showConfig",
    "eslint --fix",
    "pytestx",
  ])
    expect(checkKind(command)).toBeUndefined()
})

test("native shell checks update the last response until another task or unrelated command", () => {
  const assistant = step(pass, edit)
  const check = {
    type: "shell" as const,
    id: "sh",
    shellID: "one",
    command: "bun test",
    status: "exited" as const,
    exit: 0,
    time: { created: 10, completed: 12 },
  }
  const idle = { type: "idle" as const, id: "i", outcome: "succeeded" as const, time: { created: 8 } }
  const next = { type: "user" as const, id: "u", text: "Other task", time: { created: 15 } }
  const runs = followupChecks([assistant, idle, check, next, check], 0)
  expect(runs).toEqual([check])
  expect(followupChecks([assistant, { ...check, command: "echo ok" }, check], 0)).toEqual([])
  expect(executionSummary([assistant, ...runs])).toMatchObject({
    attention: 0,
    label: "Test command passed · counts unknown",
    checks: [{ attempts: 2, comparison: { before: "passed", after: "passed" } }],
  })
  expect(executionSummary([assistant, { ...check, status: "running" }]).label).toBe("Checking…")
})
