import { expect, test } from "bun:test"
import { assess, reviewEvidence, taskSince } from "../src/routes/session/task-review"
import { Verification } from "../src/routes/session/verification"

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
const pass = check("(pass) uppercase login [1.0ms]\n1 pass\n0 fail\nRan 1 test across 1 file.")
const green = check("48 pass\n0 fail\nRan 48 tests across 2 files.")
const failed = check("(fail) uppercase login\n0 pass\n1 fail\nRan 1 test across 1 file.", 1)
const evidence = reviewEvidence([pass], [file], [])
test("requires both a change and a named passing test to verify behavior", () => {
  expect(assess(answer(), evidence).title).toBe("Task verified")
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
  expect(assess(answer({ status: "clarify" }), evidence).title).toBe("Needs clarification")
  expect(assess(answer({ status: "failed" }), evidence).title).toBe("Task checks failed")
  expect(assess(answer(), reviewEvidence([pass, failed], [file], [])).title).toBe("Task checks failed")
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
  expect(assess("\x60\x60\x60json\n" + answer() + "\n\x60\x60\x60", evidence).title).toBe("Task verified")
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
