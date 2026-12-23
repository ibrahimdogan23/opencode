// Replay recorded Bun output and scripted reviewer responses at the OpenCode client boundary.
// Absolute machine paths in stack traces have been removed. Expected results are never sent to reviewTask.
import assert from "node:assert/strict"
import {
  projectPlan,
  selectedTests,
  runProjectChecks,
  compareProjectChecks,
} from "../../src/routes/session/project-checks"
import { autoBlock, changedTests } from "../../src/routes/session/task-repair"
import { reviewTask } from "../../src/routes/session/task-review"
import { integrityWarnings, testEdits } from "../../src/routes/session/test-integrity"

type Files = Record<string, string>
type Run = { cmd: string[]; exit: number; ms: number; output: string }
type Input = {
  id: string
  task: string
  before: Files
  after: Files
  latest?: Files
  during?: Files
  targeted?: boolean
  clip?: boolean
  cmd: string
  prev: string
  runs: Run[]
  answer: unknown
  patches: { file: string; status: "modified" }[]
}
type Case = { input: Input; expected: { accepted: boolean; [key: string]: unknown } }
const cases: Case[] = await Bun.file(import.meta.dir + "/cases.json").json()
const blobs: Files = await Bun.file(import.meta.dir + "/files.json").json()
const directory = "/example/utility"

async function replay(input: Input) {
  let files = input.before
  let phase = 0
  const api = {
    file: {
      list: async () => ({
        data: [...new Set(Object.keys(files).map((file) => file.split("/")[0]))].map((path) => ({ path })),
      }),
      find: async ({ query }: { query: string }) => ({
        data: Object.keys(files)
          .filter((key) => key.includes(query))
          .map((path) => ({ path })),
      }),
      read: async ({ path }: { path: string }) => {
        const text = blobs[files[path]]
        if (text === undefined) throw new Error("File missing in fixture")
        return new TextEncoder().encode(text)
      },
    },
    shell: {
      create: async ({ command }: { command: string }) => {
        const run = input.runs[phase]
        assert.equal(command, run.cmd.join(" "))
        const started = phase * 10000
        return {
          data: {
            id: "run-" + phase,
            status: "exited",
            exit: run.exit,
            time: { started, completed: started + run.ms },
          },
        }
      },
      output: async () => {
        const { output } = input.runs[phase]
        return { data: { output, size: output.length, cursor: output.length, truncated: !!input.clip && phase === 1 } }
      },
      remove: async () => {},
    },
    session: {
      diff: async () => input.patches,
      create: async ({ permissions }: { permissions: { effect: string }[] }) => {
        assert.equal(permissions[0].effect, "deny")
        return { id: "review" }
      },
      generate: async () => {
        files = { ...files, ...input.during }
        return { text: JSON.stringify(input.answer) }
      },
      remove: async () => {},
    },
  } as unknown as Parameters<typeof projectPlan>[0]

  const signal = AbortSignal.timeout(10000)
  const options = { namedTests: true, sources: input.targeted ? ["src/path.ts"] : undefined }
  const plan = await projectPlan(api, directory, signal, undefined, options)
  assert.deepEqual(plan.commands, [input.cmd])
  const initial = await selectedTests(api, plan, signal)
  const before = await runProjectChecks(api, { ...plan, commands: [input.prev] }, signal, () => {})
  files = input.after
  phase = 1
  const current = await projectPlan(api, directory, signal, undefined, options)
  assert.equal(current.signature, plan.signature)
  const measured = await selectedTests(api, plan, signal)
  const after = await runProjectChecks(api, plan, signal, () => {})
  const checks = compareProjectChecks(before, after)
  const edits = testEdits(input.patches.map(({ status, file }) => ({ status, path: file })))
  const warnings = integrityWarnings(checks, changedTests(plan, initial, measured, edits))
  files = { ...files, ...input.latest }
  phase = 2
  const review = await reviewTask(
    api,
    {
      sessionID: "session",
      directory,
      task: { text: input.task, from: "user", to: "user" },
      model: { id: "frozen-answer", providerID: "fixture" },
      checks,
      warnings,
    },
    signal,
  )
  const stop = autoBlock(review)
  const comparison = checks[0].comparison
  const result = {
    title: review.title,
    requirements: review.requirements.map((item) => item.status),
    regression: !!comparison?.regression,
    warnings,
    automatic: stop === undefined,
  }
  return { result, before: before[0].outcome, after: after[0].outcome, comparison, review, stop }
}

const ids = new Set(process.argv.slice(2))
const selected = cases.filter(({ input }) => !ids.size || ids.has(input.id))
if (ids.size && selected.length !== ids.size)
  throw new Error("Available cases: " + cases.map((c) => c.input.id).join(", "))
console.log("Offline replay | recorded checks | scripted reviewer | independent acceptance recorded separately")
for (const { input, expected } of selected) {
  const { result, before, after, comparison, review, stop } = await replay(input)
  const { accepted, ...snapshot } = expected
  assert.deepEqual(result, snapshot, input.id)
  console.log(
    "\n%s  %s -> %s  |  %s  |  acceptance: %s",
    input.id,
    before,
    after,
    result.title,
    accepted ? "pass" : "fail",
  )
  if (!accepted && result.title === "Verified in tests") console.log("  KNOWN FALSE VERIFICATION")
  for (const item of review.requirements) console.log(" ", item.status, "|", item.requirement, "|", item.reason)
  for (const warning of result.warnings) console.log(" ", warning)
  if (comparison?.names) {
    for (const name of comparison.names.added) console.log("  New failure:", name)
    for (const name of comparison.names.remaining) console.log("  Existing failure:", name)
  }
  console.log("  Repair:", stop ?? "eligible (not executed)")
}
console.log("\n%d replay observations matched the recorded snapshot.", selected.length)
