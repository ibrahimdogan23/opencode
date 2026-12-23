import { expect, test } from "bun:test"
import { assess, reviewEvidence, taskSince, checklist, reviewCounts } from "../src/routes/session/task-review"
import { Verification, compareChecks } from "../src/routes/session/verification"
import { autoBlock, autoDecision, canRepair, feedback, repairTurn } from "../src/routes/session/task-repair"
import { examples } from "../src/routes/session/test-coverage"
import { assertions, testStamp } from "../src/routes/session/test-evidence"
import { propose, testOutcome } from "../src/routes/session/contrast-test"

const file = {
  file: "src/login.ts",
  patch: "+ email.toLowerCase()",
  additions: 1,
  deletions: 0,
  status: "modified" as const,
}
const goal = {
  requirement: "Uppercase email",
  status: "verified",
  reason: "Normalizes email",
  evidence: ["D1", "C1"],
  test: "uppercase login",
}
const answer = (item: Partial<typeof goal> = {}) =>
  JSON.stringify({ requirements: [{ ...goal, ...item }], next: "Check login" })
const check = (output: string, exit = 0) => {
  const v = new Verification()
  v.record(
    "bun test",
    undefined,
    { outcome: exit ? "failed" : "passed", exit, start: 1, end: 2, order: 0 },
    output,
    false,
  )
  return v.results(undefined, undefined, [])[0]
}
const source = 'import {normalize} from "./src/login"\ntest("uppercase login", () => expect(normalize("A")).toBe("a"))'
const proof = {
  directory: "/repo",
  tests: [testStamp("login.test.ts", source, [goal.test])],
  sources: [],
  settings: [],
  links: assertions("login.test.ts", source, [goal.test]).map(({ paths, ...item }) => ({ ...item, source: paths[0] })),
}
const pass = { ...check("(pass) uppercase login [1.0ms]\n1 pass\n0 fail\nRan 1 test across 1 file."), proof }
const green = check("48 pass\n0 fail\nRan 48 tests across 2 files.")
const failed = { ...check("(fail) uppercase login\n0 pass\n1 fail\nRan 1 test across 1 file.", 1), proof }
const recovered = { ...pass, comparison: compareChecks(failed, pass) }
const evidence = reviewEvidence([recovered], [file], [])

const cases = [
  'test("uppercase login", () => expect(normalize("A@test.net")).toBe("a@test.net"))',
  'test("lowercase login", () => { expect(normalize("a@test.net")).toEqual("a@test.net"); })',
  'test("other login", () => expect(normalize("B@test.net")).toBe("b@test.net"))',
]

test("a constant could satisfy two green examples until a contrasting case is exercised", () => {
  const build = (names: string[]) => {
    const output = [
      "login.test.ts:",
      ...names.map((name) => "(pass) " + name),
      names.length + " pass",
      "0 fail",
      "Ran " + names.length + " tests across 1 file.",
    ].join("\n")
    const result = check(output)
    expect(result.testFiles).toEqual(["login.test.ts"])
    const groups = examples("login.test.ts", cases.join("\n"), result.passesByName ?? [])
    const data = reviewEvidence(
      [{ ...result, proof, comparison: compareChecks(failed, result), examples: groups }],
      [file],
      [],
    )
    expect(JSON.stringify(data)).not.toContain("@test.net")
    return assess(answer(), data)
  }
  const weak = build(["uppercase login", "lowercase login"])
  expect(weak.title).toBe("Coverage limited")
  expect(weak.requirements[0].status).toBe("unverified")
  expect(autoBlock(weak)).toContain("different expected result")
  expect(weak.next).not.toBe("Check login")
  const prompt = feedback({ text: "Fix case" }, weak)
  expect(prompt).toContain("Changed · src/login.ts")
  expect(prompt).toContain("A constant could pass")
  expect(prompt).toContain("different expected result")
  expect(prompt).not.toContain("@test.net")
  expect(build(["uppercase login", "lowercase login", "other login"]).title).toBe("Verified in tests")
})

test("previews an append-only example with a distinct expectation and preserves CRLF", () => {
  const source = cases.slice(0, 2).join("\r\n")
  const data = new TextEncoder().encode(source)
  const group = examples("test/login.test.ts", source, ["uppercase login", "lowercase login"])[0]
  expect(() => propose({ ...group, digest: "changed" }, data)).toThrow("changed since checks")
  const structured = source
    .replaceAll('"A@test.net"', '"ACME|A@test.net"')
    .replaceAll('"a@test.net"', '"acme|a@test.net"')
  const bytes = new TextEncoder().encode(structured)
  expect(() => propose(group, bytes)).toThrow("structured values")
  expect(propose(group, bytes, '["BETA|A@test.net","beta|a@test.net"]').code).toContain("beta|a@test.net")
  const suggestion = propose(group, data)
  expect(suggestion.code).toContain('normalize("MiXeD42@example.org")).toBe("mixed42@example.org")')
  const custom = propose(group, data, '[" B@test.net ","b@test.net"]')
  expect(new TextDecoder().decode(custom.payload)).toBe(source + "\r\n" + custom.code + "\r\n")
  expect(custom.code).toContain('normalize(" B@test.net ")).toBe("b@test.net")')
  for (const bad of ['["B","a@test.net"]', '["A@test.net","x"]', '["B",1]', '["B","x","y"]', '["B","x\\ny"]']) {
    expect(() => propose(group, data, bad)).toThrow()
  }
  for (const path of ["../login.test.ts", "/login.test.ts", "node_modules/a.test.ts", "src/login.ts"]) {
    expect(() => propose({ ...group, path }, data)).toThrow()
  }
})

test("requires a fresh named execution with varied outputs before accepting the new example", () => {
  const names = ["uppercase login", "lowercase login", "other login"]
  const groups = examples("login.test.ts", cases.join("\n"), names)
  const seen = { ...pass, examples: groups, passesByName: names }
  expect(testOutcome([seen], names[2], "other.test.ts")).toBe("unknown")
  expect(testOutcome([seen], names[2], "login.test.ts")).toBe("passed")
  expect(testOutcome([{ ...seen, stale: true }], names[2], "login.test.ts")).toBe("unknown")
  expect(testOutcome([{ ...seen, passesByName: [] }], names[2], "login.test.ts")).toBe("unknown")
  expect(testOutcome([{ ...seen, examples: [{ ...groups[0], outputs: 1 }] }], names[2], "login.test.ts")).toBe(
    "unknown",
  )
  expect(testOutcome([{ ...failed, examples: groups }], names[2], "login.test.ts")).toBe("unknown")
  expect(testOutcome([{ ...failed, examples: groups, failuresByName: [names[2]] }], names[2], "login.test.ts")).toBe(
    "failed",
  )
})

test("counts multiple assertions in one named Bun test and checks alternate line endings", () => {
  const source = [
    'test("ends", () => {',
    '  expect(clean("hello\\n")).toBe("hello")',
    '  expect(clean("hello\\r\\n")).toBe("hello")',
    "})",
  ].join("\n")
  const names = ["Editor > ends"]
  const group = examples("editor.test.ts", source, names)[0]
  expect(group.tests).toEqual(names)
  expect([group.inputs, group.outputs]).toEqual([2, 1])
  expect(propose(group, new TextEncoder().encode(source)).code).toContain('clean("MiXeD42\\n")).toBe("MiXeD42")')
  expect(examples("editor.test.ts", source.replace('clean("hello\\n")', "clean(other)"), names)).toEqual([])
  expect(examples("editor.test.ts", source, [...names, "Other > ends"])).toEqual([])
})

test("does not pool unrelated functions, ambiguous names or dynamic assertions", () => {
  const names = ["uppercase login", "lowercase login"]
  const sample = (source: string) => examples("user.test.ts", source, names)
  expect(sample(cases[0] + "\n" + cases[0])).toEqual([])
  expect(sample("// " + cases[0])).toEqual([])
  expect(sample(cases[0].replace('"a@test.net"', "expected"))).toEqual([])
  expect(sample(cases[0] + "\n" + cases[1].replace("normalize", "other"))).toHaveLength(2)
  expect(examples("test.ts", cases[0], [names[0], names[0]])).toEqual([])
})

test("does not follow unsafe paths from test logs or incomplete recaps", () => {
  for (const path of [
    "../user.test.ts",
    "C:/outside.test.ts",
    "node_modules/p/a.test.js",
    "/a.test.ts",
    "a.env",
    "..\\a.test.ts",
  ]) {
    expect(check(path + ":\n1 pass\n0 fail\nRan 1 test across 1 file.").testFiles).toBeUndefined()
  }
  expect(check("test/foo.test.ts:\n1 pass\n0 fail\nRan 1 test across 2 files.").testFiles).toBeUndefined()
})
test("requires both a change and a named passing test to verify behavior", () => {
  expect(assess(answer(), evidence).title).toBe("Verified in tests")
  for (const data of [
    reviewEvidence([green], [file], []),
    reviewEvidence([failed], [file], []),
    reviewEvidence([pass], [{ ...file, more: true }], []),
    reviewEvidence([pass], [file], ["Test file deleted"]),
    reviewEvidence([{ ...pass, stale: true }], [file], []),
  ])
    expect(assess(answer(), data).requirements[0].status).toBe("unverified")
  expect(assess(answer({ evidence: ["C1"] }), evidence).title).toBe("Task not verified")
  expect(assess(answer({ test: "fictional" }), evidence).title).toBe("Task not verified")
  const duplicate = check("(pass) uppercase login\n(pass) uppercase login\n2 pass\n0 fail\nRan 2 tests across 1 file.")
  expect(assess(answer(), reviewEvidence([duplicate], [file], [])).title).toBe("Task not verified")
  expect(assess(answer({ status: "clarify" }), evidence).title).toBe("Needs clarification")
  const contradicted = assess(answer({ status: "failed" }), evidence)
  expect(contradicted.title).toBe("Task not verified")
  expect(canRepair(contradicted)).toBe(false)
  expect(assess(answer(), reviewEvidence([{ ...recovered, proof: undefined }], [file], [])).title).toBe(
    "Task not verified",
  )
  expect(assess(answer(), reviewEvidence([pass, failed], [file], [])).title).toBe("Project checks failed")
})

test("preserves the user's criteria and flags an omitted requirement instead of accepting a smaller task", () => {
  const items = checklist("Uygula\nKabul kriterleri:\n1. Uppercase email\n- [ ] Prevent cross-tenant login")
  expect(items).toEqual(["Uppercase email", "Prevent cross-tenant login"])
  expect(checklist("Free text\n- example")).toBeUndefined()
  expect(() => checklist("Requirements:\n- x\n- x")).toThrow()
  const result = assess(answer(), evidence, items)
  expect(result.title).toBe("Task not verified")
  expect(result.requirements[1].reason).toContain("did not assess")
  expect(reviewCounts(result)).toBe("1/2 verified · 1 unverified")
  expect(canRepair(result)).toBe(false)
  expect(result.next).not.toBe("Check login")
})
test("defends against already passing, unverifiable, duplicated and test-only evidence", () => {
  const retained = { ...pass, comparison: compareChecks(pass, pass) }
  for (const run of [pass, retained, { ...recovered, timedOut: true }]) {
    const result = assess(answer(), reviewEvidence([run], [file], []))
    expect(result.title).toBe("Task not verified")
    expect(canRepair(result)).toBe(false)
  }
  expect(assess(answer(), reviewEvidence([retained], [file], [])).requirements[0].observation).toContain(
    "Passed before and after",
  )
  expect(assess(answer(), evidence).requirements[0].observation).toBe("Failed → passed")
  expect(assess(answer(), reviewEvidence([recovered], [{ ...file, file: "login.test.ts" }], [])).title).toBe(
    "Task not verified",
  )
  const same = JSON.stringify({ requirements: [goal, { ...goal, requirement: "Admin access" }], next: "Done" })
  expect(reviewCounts(assess(same, evidence))).toBe("1/2 verified · 1 unverified")
  expect(autoBlock(assess(answer({ status: "failed" }), evidence))).toBe("No confirmed task failure")
})
test("prioritizes late pytest recoveries, preserving redaction and the 40-name review budget", () => {
  const name = "tests/example.py::test_restored"
  const hidden = "tests/example.py::test_secret"
  const lines = [...Array.from({ length: 50 }, (_, i) => "tests/example.py::test_" + i + " PASSED"), hidden + " PASSED"]
  const before = check([...lines, "FAILED " + name, "1 failed, 51 passed in 1.2s"].join("\n"), 1)
  const after = check([...lines, name + " PASSED", "52 passed in 1.2s"].join("\n"))
  const report = reviewEvidence([{ ...after, comparison: compareChecks(before, after) }], [file], [])
  expect(report.runs[0].passed).toHaveLength(40)
  expect(report.runs[0].passed?.[0]).toBe(name)
  expect(report.runs[0].recovered).toEqual([name])
  expect(JSON.stringify(report)).not.toContain(hidden)
  expect(assess(answer({ test: name }), report).title).toBe("Task not verified")
  expect(assess(answer({ test: name }), report).requirements[0].reason).toContain("No direct assertion")
  const without = check("52 passed in 1.2s")
  expect(compareChecks(before, without)?.recovered).toBeUndefined()
})

test("rejects unknown references, shifted criteria and invalid model responses", () => {
  for (const text of [
    "ok",
    "{}",
    answer({ status: "good" }),
    answer({ evidence: ["C7"] }),
    answer({ reason: "\x1b[31m" }),
  ])
    expect(() => assess(text, evidence)).toThrow()
  expect(() => assess(answer(), evidence, ["Lowercase email"])).toThrow()
  expect(assess("\x60\x60\x60json\n" + answer() + "\n\x60\x60\x60", evidence).title).toBe("Verified in tests")
})
test("omits sensitive files, secret assignments and partial test recaps", () => {
  const data = reviewEvidence(
    [pass],
    [
      { ...file, file: ".env.local", patch: "private" },
      { ...file, patch: "+ const apiKey = 'hidden'" },
    ],
    [],
  )
  expect(JSON.stringify(data)).not.toContain("hidden")
  expect(JSON.stringify(data)).not.toContain("private")
  expect(data.partial).toBe(true)
  expect(check("(pass) fake\n1 pass\n0 fail\nRan 2 tests across 1 file.").passesByName).toBeUndefined()
})
test("only uses user requests after the baseline, including steering", () => {
  const user = (id: string) => ({ id, type: "user" as const, time: { created: 1 }, text: id })
  const messages = [user("old"), user("task"), user("detail")]
  expect(taskSince(messages, "old")).toEqual({ text: "task\ndetail", from: "task", to: "detail", end: "detail" })
  expect(taskSince(messages, "absent")).toBeUndefined()
  expect(taskSince(messages, "detail")).toBeUndefined()
})

test("automation stops on ambiguity, reduced coverage, stalled progress or a new regression", () => {
  const initial = assess(answer({ status: "failed" }), reviewEvidence([failed], [file], []))
  expect(autoBlock(initial)).toBeUndefined()
  expect(autoBlock(assess(answer({ status: "clarify" }), evidence))).toBe("Needs clarification")
  expect(autoBlock(assess(answer({ status: "failed", evidence: ["C1"] }), reviewEvidence([failed], [], [])))).toBe(
    "Incomplete diff",
  )
  expect(autoBlock(assess(answer(), reviewEvidence([pass], [file], ["More skipped"])))).toBe("Review test changes")
  const partial = assess(answer({ status: "unverified" }), evidence)
  expect(autoDecision({ before: initial, after: initial }, 1)).toBe("No measurable progress")
  expect(autoDecision({ before: initial, after: partial }, 1)).toBe("No confirmed task failure")
  expect(autoDecision({ before: initial, after: initial }, 2)).toBe("Two attempts reached")
  expect(autoDecision({ before: initial, after: assess(answer(), evidence) }, 1)).toBe("Verified in tests")
  expect(autoDecision({ before: partial, after: initial }, 1)).toBe("New failure")
  expect(autoDecision({ before: assess(answer(), reviewEvidence([green], [file], [])), after: partial }, 1)).toBe(
    "Test evidence decreased",
  )
})

test("a different user request, failed turn or missing edit cannot trigger repair checks", () => {
  const msg = { type: "user" as const, id: "repair", text: "fix", time: { created: 2 } }
  const idle = { type: "idle" as const, id: "idle", outcome: "succeeded" as const, time: { created: 3 } }
  expect(repairTurn([msg, idle], undefined, "other")).toBe("other")
  expect(repairTurn([msg, idle], "lost", "repair")).toBe("lost")
  expect(repairTurn([msg], undefined, "repair")).toBe("running")
  expect(repairTurn([msg, idle], undefined, "repair")).toBe("unchanged")
  expect(repairTurn([msg, { ...idle, outcome: "failed" }], undefined, "repair")).toBe("interrupted")
})
