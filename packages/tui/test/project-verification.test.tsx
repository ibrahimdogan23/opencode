import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { discoverChecks } from "../src/routes/session/project-checks"

test("uses declared managers over lock files and runs only recognized scripts", () => {
  const manifest = JSON.stringify({
    packageManager: "pnpm@10",
    scripts: {
      start: "web",
      test: "vitest run",
      lint: "eslint .",
      build: "tsc",
      typecheck: "tsc --noEmit",
      "test;other": "anything",
    },
  })
  expect(discoverChecks(["bun.lock"], manifest).commands).toEqual([
    "pnpm run test",
    "pnpm run lint",
    "pnpm run build",
    "pnpm run typecheck",
  ])
})
test.each([
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
])("infers %s", (lock, manager) => {
  expect(discoverChecks([lock], JSON.stringify({ scripts: { test: "test" } })).commands).toEqual([
    manager + " run test",
  ])
})
test("skips placeholders, write modes and ambiguous managers", () => {
  const manifest = JSON.stringify({
    scripts: { test: "echo no test specified", lint: "eslint . --fix", build: "tsc --watch" },
  })
  expect(discoverChecks([], manifest).commands).toEqual([])
  expect(discoverChecks(["yarn.lock", "bun.lock"], '{"scripts":{"test":"jest"}}').commands).toEqual([])
  expect(discoverChecks([], '{"packageManager":"npm & echo hi","scripts":{"test":"bad"}}').commands).toEqual([])
})
test("combines Python, Go and Rust checks, with no guesses for an empty directory", () => {
  expect(discoverChecks(["Cargo.toml", "go.mod", "test_api.py", "pytest.ini"]).commands).toEqual([
    "python -m pytest -q",
    "go test ./...",
    "cargo test",
  ])
  expect(discoverChecks([], undefined, "[tool.pytest.ini_options]").commands).toEqual(["python -m pytest -q"])
  expect(discoverChecks([]).commands).toEqual([])
})

const sessionID = "ses_verify_project"
const location = { directory }
const model = { providerID: "provider", id: "model" }
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const session = {
  id: sessionID,
  title: "Local checks",
  agent: "build",
  model,
  location,
  projectID: "proj",
  tokens,
  cost: 0,
  time: { created: 0, updated: 0 },
}

function render() {
  const calls: string[] = []
  const files = ["package.json", "package-lock.json"]
  const config = { scripts: { test: "node test.js", build: "tsc" } }
  const app = createAppFixture({
    args: { sessionID },
    height: 44,
    config: { animations: false, tabs: { mode: "on" } },
    fetch: async (url, request) => {
      const path = url.pathname
      if (path === "/api/fs/list") return json({ location, data: files.map((path) => ({ path, type: "file" })) })
      if (path === "/api/fs/read/package.json") return new Response(JSON.stringify(config))
      if (path === "/api/session") return json({ data: [session], cursor: {} })
      if (path === "/api/session/" + sessionID) return json({ data: session })
      if (path.startsWith("/api/session/" + sessionID + "/")) return json({ data: [], cursor: {} })
      if (path === "/api/shell" && request.method === "POST") {
        const body = await request.json()
        calls.push(body.command)
        const exit = calls.length === 1 || calls.length === 4 ? 1 : 0
        return json({
          location,
          data: { id: "sh_" + calls.length, status: "exited", exit, time: { started: 1, completed: 2 } },
        })
      }
      if (path.startsWith("/api/shell/") && path.endsWith("/output")) {
        const output = calls.length === 4 ? "parser.ts(1,14): error TS2322: Type mismatch" : ""
        return json({ location, data: { output, cursor: output.length, size: output.length, truncated: false } })
      }
      if (path.startsWith("/api/shell/") && request.method === "DELETE") return new Response(null, { status: 204 })
      if (path === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (path === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (path === "/api/model") return json({ location, data: [{ ...model, name: "Model", variants: [] }] })
    },
  })
  return { app, calls, config }
}

type Setup = Awaited<ReturnType<typeof createAppFixture>>
async function slash(setup: Setup, text: string) {
  await setup.mockInput.typeText(text)
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
}

async function baseline(setup: Setup, calls: string[]) {
  await setup.waitForFrame((frame) => frame.includes("Local checks"), { maxPasses: 150 })
  await slash(setup, "/verify")
  const frame = await setup.waitForFrame((frame) => frame.includes("Verify this project?"), { maxPasses: 120 })
  expect(frame).toContain("npm run test")
  expect(frame).toContain("npm run build")
  expect(calls).toEqual([])
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Before · 1 passed · 1 failed"), { maxPasses: 120 })
  expect(calls).toEqual(["npm run test", "npm run build"])
}

test("manual /verify after reruns the same checks and shows the changed outcome per command", async () => {
  const { app, calls } = render()
  await using setup = await app
  await baseline(setup, calls)
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("After · 1 passed · 1 failed"), { maxPasses: 120 })
  expect(calls).toEqual(["npm run test", "npm run build", "npm run test", "npm run build"])
  await slash(setup, "/verify")
  const report = await setup.waitForFrame((frame) => frame.includes("Project verification"), { maxPasses: 120 })
  expect(report).toContain("TS2322")
  expect(report).toContain("Before edits · passed")
  expect(report).toContain("Before edits · failed")
})

test("does not run modified package scripts against an approved baseline", async () => {
  const { app, calls, config } = render()
  await using setup = await app
  await baseline(setup, calls)
  config.scripts.test = "node replaced.js"
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("Project configuration changed"), { maxPasses: 120 })
  expect(calls.length).toBe(2)
})

test("after an edited agent turn checks run once without another prompt", async () => {
  const { app, calls } = render()
  await using setup = await app
  await baseline(setup, calls)
  const assistantMessageID = "msg_verify"
  const step = { sessionID, assistantMessageID }
  const tool = { ...step, id: "call_a" }
  const event = (seq: number) => ({
    id: "evt_" + seq,
    created: seq,
    durable: { aggregateID: sessionID, seq, version: 1 as const },
  })
  setup.events.emit({ ...event(1), type: "session.execution.started", data: { sessionID } })
  setup.events.emit({ ...event(2), type: "session.step.started", data: { ...step, agent: "build", model, started: 2 } })
  setup.events.emit({ ...event(3), type: "session.tool.input.started", data: { ...tool, name: "edit" } })
  setup.events.emit({
    ...event(4),
    type: "session.tool.called",
    data: { ...tool, input: { path: "src/a.ts" }, executed: false },
  })
  setup.events.emit({
    ...event(5),
    durable: { ...event(5).durable, version: 2 },
    type: "session.tool.success",
    data: { ...tool, executed: false, content: [{ type: "text", text: "edited" }] },
  })
  setup.events.emit({ ...event(6), type: "session.step.ended", data: { ...step, finish: "stop", cost: 0, tokens } })
  setup.events.emit({ ...event(7), type: "session.execution.succeeded", data: { sessionID } })
  await setup.waitForFrame((frame) => frame.includes("After · 1 passed · 1 failed"), { maxPasses: 120 })
  expect(calls.length).toBe(4)
  const frame = setup.captureCharFrame()
  expect(frame).toContain("New failure · npm run build")
  expect(frame).toContain("src/a.ts · Build failed")
  expect(frame).not.toContain("Not verified")
})

test("cancelling approval leaves the project untouched", async () => {
  const { app, calls } = render()
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Local checks"), { maxPasses: 120 })
  await slash(setup, "/verify")
  await setup.waitForFrame((frame) => frame.includes("Verify this project?"), { maxPasses: 120 })
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Verify this project?"))
  expect(calls).toEqual([])
})

test("clearing a baseline prevents an accidental after run", async () => {
  const { app, calls } = render()
  await using setup = await app
  await baseline(setup, calls)
  await slash(setup, "/verify clear")
  await setup.waitForFrame((frame) => !frame.includes("Before · 1 passed"))
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("Start a new baseline"))
  expect(calls.length).toBe(2)
})
