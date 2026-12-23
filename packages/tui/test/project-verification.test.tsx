import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { createApi, createFetch, directory, json } from "./fixture/tui-client"
import { discoverChecks, projectPlan } from "../src/routes/session/project-checks"
import { compareChecks, Verification, verificationLabel } from "../src/routes/session/verification"
import { relatedName } from "../src/routes/session/related-tests"
import { integrityWarnings, testEdits } from "../src/routes/session/test-integrity"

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

test("recognizes Windows test directories and ignores the root test guard", () => {
  expect(discoverChecks([".\\tests\\", "pyproject.toml"]).commands).toEqual(["python -m pytest -q"])
  const manifest = JSON.stringify({ scripts: { test: "echo 'do not run tests from root' && exit 1", lint: "oxlint" } })
  expect(discoverChecks(["bun.lock"], manifest).commands).toEqual(["bun run lint"])
})

test("requests named pytest evidence only on review plans and signs the exact command", async () => {
  const api = createApi(
    createFetch((url) => {
      if (url.pathname === "/api/fs/list") return json({ location, data: [{ path: "pytest.ini", type: "file" }] })
      if (url.pathname === "/api/fs/read/pytest.ini") return new Response("[pytest]")
    }).fetch,
  )
  const signal = AbortSignal.timeout(5000)
  const plain = await projectPlan(api, directory, signal)
  const named = await projectPlan(api, directory, signal, undefined, { namedTests: true })
  expect(plain.commands).toEqual(["python -m pytest -q"])
  expect(named.commands).toEqual(["python -m pytest -v"])
  expect(plain.signature).not.toBe(named.signature)
})

test("resolves the server workspace, respects exclusions and signs the inherited configuration", async () => {
  const root = { packageManager: "bun@1.4", workspaces: { packages: ["packages/*", "!packages/private"] } }
  const child = { scripts: { test: "bun test" } }
  const queue: unknown[] = []
  const api = createApi(
    createFetch((url) => {
      if (url.pathname === "/api/fs/list") {
        if (queue[0] !== null) return json({ location, data: [{ path: "package.json", type: "file" }] })
        queue.shift()
        return json({ location, data: [] })
      }
      if (url.pathname === "/api/fs/read/package.json") return json(queue.shift())
    }).fetch,
  )
  const signal = AbortSignal.timeout(5000)
  queue.push(child, null, root)
  const local = await projectPlan(api, "C:\\repo\\packages\\ui", signal)
  expect(local.commands).toEqual(["bun run test"])
  queue.push(root, child)
  const selected = await projectPlan(api, "C:\\repo", signal, "packages/ui")
  expect(selected.directory).toBe(local.directory)
  expect(selected.signature).toBe(local.signature)
  queue.push({ ...root, packageManager: "yarn@4" }, child)
  expect((await projectPlan(api, "C:\\repo", signal, "packages/ui")).signature).not.toBe(local.signature)
  queue.push(root, { ...child, packageManager: "pnpm@9" })
  expect((await projectPlan(api, "/repo", signal, "packages/ui")).commands).toEqual(["pnpm run test"])
  queue.push(root)
  await expect(projectPlan(api, "/repo", signal, "packages/private")).rejects.toThrow("declared workspace")
  await expect(projectPlan(api, "/repo", signal, "packages/../private")).rejects.toThrow("Invalid workspace path")
})

function result(output: string, exit = 1, truncated = false) {
  const verification = new Verification()
  verification.record(
    "bun run test",
    directory,
    { start: 1, end: 2, order: 0, exit, outcome: exit ? "failed" : "passed" },
    output,
    truncated,
  )
  return verification.results(undefined, undefined, [])[0]
}

test("compares Bun recaps, including failures added to an already failing command", () => {
  const one = result("(fail) original [1.2ms]\n2 pass\n1 skip\n1 fail\nRan 4 tests across 1 file.")
  const two = result(
    "(fail) original [3ms]\n(fail) added\n(fail) added\n1 pass\n1 skip\n2 fail\nRan 4 tests across 1 file.",
  )
  expect(two.totals).toEqual({ passed: 1, skipped: 1, failed: 2 })
  expect(compareChecks(one, two)).toMatchObject({
    regression: true,
    failed: { before: 1, after: 2 },
    names: { added: ["added"], remaining: ["original"], removed: [] },
  })
  const clipped = result("1 pass\n1 skip\n2 fail\nRan 4 tests across 1 file.", 1, true)
  expect(compareChecks(one, clipped)?.regression).toBe(true)
  expect(compareChecks(one, clipped)?.names).toBeUndefined()
  const repeated = result("(fail) original\n(fail) original\n1 pass\n1 skip\n2 fail\nRan 4 tests across 1 file.")
  expect(compareChecks(one, repeated)?.names).toEqual({ added: ["original"], remaining: ["original"], removed: [] })
  expect(result("2 pass\n2 fail\nRan 8 tests across 1 file.").totals).toBeUndefined()
})

test("a replacement test cannot silently take the place of a failing baseline case", () => {
  const before = result("(pass) lower\n(fail) upper\n1 pass\n1 fail\nRan 2 tests across 1 file.")
  const green = "(pass) lower\n(pass) unrelated\n2 pass\n0 fail\nRan 2 tests across 1 file."
  const warnings = (check: ReturnType<typeof result>) =>
    integrityWarnings([{ ...check, comparison: compareChecks(before, check) }])
  expect(warnings(result(green, 0))).toEqual(["Baseline tests no longer listed · upper"])
  expect(warnings(result(green.replace("unrelated", "upper"), 0))).toEqual([])
  expect(warnings(result(green, 0, true))).toEqual([])
  expect(warnings(result(green.replace("unrelated", "lower"), 0))).toEqual([])
})

test("handles skipped tests and pytest parameters without revealing unsafe values", () => {
  const output =
    "FAILED tests/test_utils.py::test_name[Foo.Bar-foo-bar] - AssertionError\n1 failed, 669 passed, 1 skipped, 8 warnings, 12037 subtests passed in 78.22s"
  expect(result(output)).toMatchObject({
    totals: { passed: 669, failed: 1, skipped: 1 },
    failuresByName: ["tests/test_utils.py::test_name[Foo.Bar-foo-bar]"],
  })
  expect(result(output.replace("Foo.Bar", "password=42")).failuresByName).toBeUndefined()
})

test.each([
  "+ FullyQualifiedErrorId : CommandNotFoundException",
  "sh: 1: bun: not found",
  "python: No module named pytest",
])("separates unavailable tools from regressions (%s)", (output) => {
  const missing = result(output)
  expect(missing.outcome).toBe("unavailable")
  expect(verificationLabel([missing], false, 0)).toBe("Check unavailable")
  expect(compareChecks(result("", 0), missing)).toBeUndefined()
})

test("keeps shell arguments literal and excludes generated files", () => {
  for (const path of [
    "../ui.test.ts",
    "dist/ui.test.ts",
    "x & echo/ui.test.ts",
    "/tmp/ui.test.ts",
    "node_modules/ui.test.ts",
    "a/ui.test.ts;echo",
  ]) {
    expect(relatedName(path, "ui", false)).toBe(false)
  }
  expect(relatedName("a/ui.test.tsx", "ui", false)).toBe(true)
  expect(relatedName("tests/test_utils.py", "utils", true)).toBe(true)
})

test("resolves smart scope across imports and falls back when a target is missing", async () => {
  const api = createApi(
    createFetch((url) => {
      const path = url.pathname
      if (path === "/api/fs/list")
        return json({
          location,
          data: url.searchParams.get("path")
            ? [{ path: "src\\parser.ts", type: "file" }]
            : [
                { path: "package.json", type: "file" },
                { path: "bun.lock", type: "file" },
              ],
        })
      if (path === "/api/fs/read/package.json")
        return json({ scripts: { test: "bun test --only-failures", lint: "oxlint" } })
      if (decodeURIComponent(path) === "/api/fs/read/src/parser.ts")
        return new Response('import { token } from "./token"')
      if (path === "/api/fs/find") return json({ location, data: [{ path: "test\\parser.test.ts", type: "file" }] })
    }).fetch,
  )
  const signal = AbortSignal.timeout(5000)
  const create = (sources: string[], seconds = 120) =>
    projectPlan(api, directory, signal, undefined, { sources, seconds })
  const plan = await create(["src/token.ts"])
  expect(plan.reasons).toEqual(["test/parser.test.ts · src/parser.ts imports src/token.ts"])
  expect((await create(["src/parser.ts"])).reasons).toEqual(["test/parser.test.ts · filename matches src/parser.ts"])
  expect((await create(["src/parser.ts", "src/other.ts"])).reasons[0]).toContain("No reliable test match")
  expect(plan.commands).toEqual(["bun run test ./test/parser.test.ts", "bun run lint"])
  expect((await create(["src/token.ts"], 300)).signature).not.toBe(plan.signature)
  expect((await create(["src/parser.ts", "src/other.ts"])).commands).toEqual(["bun run test", "bun run lint"])
  await expect(create(["src/token.ts"], 601)).rejects.toThrow("seconds")
})

test("shows assertion evidence and hides sensitive output", () => {
  const check = result("Expected: 8\nReceived: 9\nat <anonymous> (C:\\app\\src\\a.test.ts:8:2)")
  expect(check.assertion).toBe("Expected: 8 · Received: 9")
  expect(check.diagnostic).toContain("a.test.ts:8:2")
  expect(result("Expected: 8\nReceived: password=private").assertion).toBeUndefined()
})

test("a successful command with only skipped tests does not verify the changes", () => {
  const skipped = result("0 pass\n3 skip\n0 fail\nRan 3 tests across 1 file.", 0)
  expect(skipped.outcome).toBe("unknown")
  expect(compareChecks(result("", 0), skipped)).toBeUndefined()
  expect(verificationLabel([skipped], false, 0)).toBe("Check incomplete")
  expect(verificationLabel([{ ...result("", 0), targeted: true }], false, 0)).toBe(
    "Targeted test command passed · counts unknown",
  )
  const observed = result("2 pass\n0 fail\nRan 2 tests across 1 file.", 0)
  expect(verificationLabel([{ ...observed, targeted: true }], false, 0)).toBe("Targeted checks passed")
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

function render(outputs?: string[], smart = false, exits?: number[], narrow = false, generation = false) {
  const calls: string[] = []
  const files = ["package.json", smart ? "bun.lock" : "package-lock.json"]
  const config = { scripts: { test: smart ? "bun test" : "node test.js", build: "tsc" } }
  const limits: number[] = []
  const target = {
    content: smart
      ? "test('parser', () => {})"
      : 'import {normalize} from "../src/a"\ntest("uppercase login", () => expect(normalize("A")).toBe("a"))',
    present: true,
  }
  const reviews: string[] = []
  const answers: string[] = []
  const sent: { id: string; text: string }[] = []
  const received = [
    Promise.withResolvers<{ id: string; text: string }>(),
    Promise.withResolvers<{ id: string; text: string }>(),
  ]
  const cancelled = Promise.withResolvers<string>()
  const diffs: (string | null)[][] = []
  const app = createAppFixture({
    args: { sessionID },
    width: narrow ? 80 : 110,
    height: narrow ? 24 : 44,
    // The session tab store writes asynchronously and can outlive this temporary project.
    config: {
      animations: false,
      tabs: { mode: "off" },
      ...(generation && { experimental: { "verification-test-generation": true } }),
    },
    fetch: async (url, request) => {
      const path = url.pathname
      if (path === "/api/fs/list") return json({ location, data: files.map((path) => ({ path, type: "file" })) })
      if (path === "/api/fs/read/package.json") return new Response(JSON.stringify(config))
      if (path === "/api/fs/find")
        return json({ location, data: target.present ? [{ path: "test/parser.test.ts", type: "file" }] : [] })
      if (decodeURIComponent(path) === "/api/fs/read/test/parser.test.ts") return new Response(target.content)
      if (decodeURIComponent(path) === "/api/fs/read/src/a.ts")
        return new Response("export function normalize(email) { return email.toLowerCase() }")
      if (path === "/api/experimental/fs/write") {
        expect(url.searchParams.get("path")).toBe("test/parser.test.ts")
        target.content = await request.text()
        return json({ location, data: { path: directory + "/test/parser.test.ts" } })
      }
      if (path === "/api/session" && request.method === "POST") {
        const body = await request.json()
        expect(body.parentID).toBe(sessionID)
        expect(body.location).toEqual(location)
        expect(body.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
        expect(body.agent).toBe("general")
        expect(body.model.id).toBe(model.id)
        return json({ data: { ...session, id: "ses_reviewer", parentID: sessionID } })
      }
      if (path === "/api/session/ses_reviewer" && request.method === "DELETE")
        return new Response(null, { status: 204 })
      if (path === "/api/session") return json({ data: [session], cursor: {} })
      if (path === "/api/session/" + sessionID) return json({ data: session })
      if (path === "/api/session/" + sessionID + "/prompt" && request.method === "POST") {
        const body = await request.json()
        sent.push(body)
        received[sent.length - 1]?.resolve(body)
        return json({
          data: {
            id: body.id,
            sessionID,
            type: "user",
            payload: { text: body.text },
            time: { created: 10 },
            delivery: body.delivery,
          },
        })
      }
      if (path.startsWith("/api/session/" + sessionID + "/inbox/") && request.method === "DELETE") {
        cancelled.resolve(path)
        return new Response(null, { status: 204 })
      }
      if (path === "/api/session/" + sessionID + "/diff") {
        diffs.push([url.searchParams.get("from"), url.searchParams.get("to")])
        return json({
          data: [{ file: "src/a.ts", patch: "+ email.toLowerCase()", status: "modified", additions: 1, deletions: 0 }],
        })
      }
      if (path === "/api/session/ses_reviewer/generate") {
        const body = await request.json()
        reviews.push(body.prompt)
        const text = answers.shift() ?? "invalid"
        if (text === "quota")
          return Response.json(
            {
              _tag: "ServiceUnavailableError",
              message: "Free usage limit reached.",
              service: "session generation",
            },
            { status: 503 },
          )
        return json({ data: { text } })
      }
      if (path.startsWith("/api/session/" + sessionID + "/")) return json({ data: [], cursor: {} })
      if (path === "/api/shell" && request.method === "POST") {
        const body = await request.json()
        calls.push(body.command)
        limits.push(body.timeout)
        const exit =
          exits?.[calls.length - 1] ??
          (outputs ? Number(!!outputs[calls.length - 1]) : calls.length === 1 || calls.length === 4 ? 1 : 0)
        return json({
          location,
          data: { id: "sh_" + calls.length, status: "exited", exit, time: { started: 1, completed: 2 } },
        })
      }
      if (path.startsWith("/api/shell/") && path.endsWith("/output")) {
        const output =
          outputs?.[calls.length - 1] ?? (calls.length === 4 ? "parser.ts(1,14): error TS2322: Type mismatch" : "")
        return json({ location, data: { output, cursor: output.length, size: output.length, truncated: false } })
      }
      if (path.startsWith("/api/shell/") && request.method === "DELETE") return new Response(null, { status: 204 })
      if (path === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (path === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (path === "/api/model") return json({ location, data: [{ ...model, name: "Model", variants: [] }] })
    },
  })
  return { app, calls, config, limits, target, reviews, answers, diffs, sent, received, cancelled }
}

type Setup = Awaited<ReturnType<typeof createAppFixture>>
async function slash(setup: Setup, text: string) {
  await setup.mockInput.typeText(text)
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
}

async function baseline(setup: Setup, calls: string[]) {
  await setup.waitForFrame((frame) => frame.includes("Build · Model"), { maxPasses: 150 })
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
  expect(report).toMatch(/CHECK +BEFORE +AFTER/)
  expect(report).toMatch(/Build +passed +failed/)
  expect(report).toMatch(/Tests +failed +passed/)
  expect(report).toContain("Build failed after edits")
  expect(report).not.toContain("Before edits ·")
})

test("plain verification checks examples without sending a prompt and retains the measured scope", async () => {
  const green = "test/parser.test.ts:\n(pass) first\n(pass) second\n2 pass\n0 fail\nRan 2 tests across 1 file."
  const { app, target, calls, reviews, sent } = render([green, "", green, ""], false, [0, 0, 0, 0], false, true)
  target.content = [
    'test("first", () => expect(format("A")).toBe("a"))',
    'test("second", () => expect(format("a")).toBe("a"))',
  ].join("\n")
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  await slash(setup, "/verify")
  await setup.waitForFrame((frame) => frame.includes("Verify this project?"))
  setup.mockInput.pressEnter()
  const before = await setup.waitForFrame((frame) => frame.includes("A constant could pass"))
  expect(before).toContain("Send your task below")
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("After · 2 passed"))
  const source = target.content
  target.content = ""
  await slash(setup, "/verify")
  const detail = await setup.waitForFrame((frame) => frame.includes("Project verification"))
  expect(detail).toContain("format() · 2 inputs")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => frame.includes("[Add test]"))
  target.content = source
  await slash(setup, "/verify add")
  await setup.waitForFrame((frame) => frame.includes("Add this test"))
  target.content += "\n// user edit"
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Nothing written"))
  expect(target.content).toBe(source + "\n// user edit")
  expect(calls).toHaveLength(4)
  expect(reviews).toHaveLength(0)
  expect(sent).toHaveLength(0)
})

test("tracks pytest failure identity in filtered runs and reports changing selection", () => {
  const run = (name: string, excluded: number) =>
    result(
      "FAILED tests/test_more.py::WindowedTests::" +
        name +
        " - AssertionError\n1 failed, 6 passed, " +
        excluded +
        " deselected, 14 subtests passed in 0.55s",
    )
  const before = run("test_fillvalue", 528)
  const after = run("test_fillvalue_step", 528)
  const comparison = compareChecks(before, after)
  expect(comparison?.regression).toBe(true)
  expect(comparison?.names?.added).toEqual(["tests/test_more.py::WindowedTests::test_fillvalue_step"])
  expect(after.deselected).toBe(528)
  expect(after.totals?.passed).toBe(6)
  expect(integrityWarnings([{ ...after, comparison }])).toHaveLength(0)
  expect(integrityWarnings([{ ...after, deselected: 529, comparison }])).toContain("More tests deselected · 528 → 529")
})

test("shows the new failure even though the tests already failed and the build is unavailable", async () => {
  const { app, calls } = render([
    "(fail) old\n2 pass\n1 fail\nRan 3 tests across 1 file.",
    "",
    "(fail) old\n(fail) new\n1 pass\n2 fail\nRan 3 tests across 1 file.",
    "sh: tsc: not found",
  ])
  await using setup = await app
  await baseline(setup, calls)
  await slash(setup, "/verify after")
  const dock = await setup.waitForFrame((frame) => frame.includes("1 → 2 failed"), { maxPasses: 120 })
  expect(dock).toContain("1 unavailable")
  expect(dock).toContain("New failure · new")
  expect(dock).not.toContain("New failure · npm run build")
  await slash(setup, "/verify")
  const report = await setup.waitForFrame((frame) => frame.includes("Project verification"), { maxPasses: 120 })
  expect(report).toContain("New failure · new")
  expect(report).toContain("1 new test failure")
  expect(report).toContain("Still failing · old")
  expect(report).toContain("1 passed · 2 failed · 0 skipped")
  expect(report).toContain("Build unavailable")
})

test("previews and reuses the same targeted command and timeout across edits", async () => {
  const { app, calls, limits } = render(
    ["", "", "Expected: 8\nReceived: 9\n(fail) parse\n2 pass\n1 fail\nRan 3 tests across 1 file.", ""],
    true,
  )
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Build · Model"), { maxPasses: 150 })
  await slash(setup, "/verify smart src/parser.ts --timeout 90")
  const command = "bun run test ./test/parser.test.ts"
  const preview = await setup.waitForFrame((frame) => frame.includes("Verify this project?"), { maxPasses: 150 })
  expect(preview).toContain(command)
  expect(preview).toContain("90s per check")
  expect(calls).toEqual([])
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Targeted · Before · 2 passed"), { maxPasses: 150 })
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("Targeted · After · 1 passed"), { maxPasses: 150 })
  await slash(setup, "/verify")
  const report = await setup.waitForFrame((frame) => frame.includes("Project verification"), { maxPasses: 150 })
  expect(report).toContain("full suite unchecked")
  expect(report).toContain("Expected: 8 · Received: 9")
  expect(calls).toEqual([command, "bun run build", command, "bun run build"])
  expect(limits).toEqual([90000, 90000, 90000, 90000])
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

function emitEdit(
  setup: Setup,
  path = "src/a.ts",
  prompt?: { id: string; text: string; metadata?: { verificationRepair: boolean } },
  offset = 0,
) {
  const assistantMessageID = "msg_verify" + offset
  const step = { sessionID, assistantMessageID }
  const tool = { ...step, id: "call_a" }
  const event = (index: number) => ({
    id: "evt_" + (index + offset),
    created: index + offset,
    durable: { aggregateID: sessionID, seq: index + offset, version: 1 as const },
  })
  if (prompt) {
    setup.events.emit({
      ...event(1),
      type: "session.inbox.enqueued",
      data: {
        sessionID,
        inboxID: prompt.id,
        item: { type: "user", payload: { text: prompt.text, metadata: prompt.metadata }, delivery: "steer" },
      },
    })
    setup.events.emit({ ...event(2), type: "session.inbox.delivered", data: { sessionID, inboxID: prompt.id } })
    offset += 2
  }
  setup.events.emit({ ...event(1), type: "session.execution.started", data: { sessionID } })
  setup.events.emit({ ...event(2), type: "session.step.started", data: { ...step, agent: "build", model, started: 2 } })
  setup.events.emit({ ...event(3), type: "session.tool.input.started", data: { ...tool, name: "edit" } })
  setup.events.emit({
    ...event(4),
    type: "session.tool.called",
    data: { ...tool, input: { path }, executed: false },
  })
  setup.events.emit({
    ...event(5),
    durable: { ...event(5).durable, version: 2 },
    type: "session.tool.success",
    data: { ...tool, executed: false, content: [{ type: "text", text: "edited" }] },
  })
  setup.events.emit({ ...event(6), type: "session.step.ended", data: { ...step, finish: "stop", cost: 0, tokens } })
  setup.events.emit({ ...event(7), type: "session.execution.succeeded", data: { sessionID } })
}

test("an unverified turn opens a preview without executing project commands", async () => {
  const { app, calls } = render()
  await using setup = await app
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  emitEdit(setup)
  const click = async (label: string) => {
    const frame = await setup.waitForFrame((text) => text.includes(label))
    const lines = frame.split("\n")
    const row = lines.findIndex((line) => line.includes(label))
    setup.renderer.clearSelection()
    await setup.mockMouse.click(lines[row].indexOf(label) + 1, row)
  }
  await click("[Details]")
  await click("[Preview checks]")
  const preview = await setup.waitForFrame((frame) => frame.includes("Verify this project?"))
  expect(preview).toContain("npm run test")
  expect(calls).toEqual([])
})

const login = { id: "msg_login", text: "Allow uppercase email at login" }
const passedLogin = "test/parser.test.ts:\n(pass) uppercase login [1.2ms]\n1 pass\n0 fail\nRan 1 test across 1 file."
const failedLogin = "test/parser.test.ts:\n(fail) uppercase login\n0 pass\n1 fail\nRan 1 test across 1 file."
const answer = (status: string) =>
  JSON.stringify({
    requirements: [
      {
        requirement: "Uppercase email",
        status,
        reason: "Check email normalization",
        evidence: ["D1", "C1"],
        test: "uppercase login",
      },
    ],
    next: "Exercise the login flow",
  })

test("opt-in review inspects only the new turn and links named proof in the report", async () => {
  const { app, calls, answers, reviews, diffs } = render([failedLogin, "", passedLogin, ""], false, [1, 0, 0, 0])
  answers.push(answer("verified"))
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  await slash(setup, "/verify --review")
  await setup.waitForFrame((frame) => frame.includes("Uses model quota"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Before · 1 passed"), { maxPasses: 150 })
  expect(reviews).toHaveLength(0)
  emitEdit(setup, "src/a.ts", login)
  await setup.waitForFrame((frame) => frame.includes("Verified in tests"), { maxPasses: 150 })
  expect(calls).toHaveLength(4)
  expect(diffs).toEqual([[login.id, login.id]])
  expect(reviews).toHaveLength(1)
  expect(reviews[0]).toContain(login.text)
  expect(reviews[0]).toContain("email.toLowerCase")
  await slash(setup, "/verify")
  const report = await setup.waitForFrame((frame) => frame.includes("AI REVIEW"))
  expect(report).toContain("Verified · Uppercase email")
  expect(report).toContain("Passed · uppercase login")
  expect(report).toContain("D1 · src/a.ts")
})

test("reopening Details invalidates an earlier positive review when a test changed on disk", async () => {
  const { app, calls, answers, reviews, target, sent } = render([failedLogin, "", passedLogin, ""], false, [1, 0, 0, 0])
  answers.push(answer("verified"))
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  await slash(setup, "/verify --review")
  await setup.waitForFrame((frame) => frame.includes("Uses model quota"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Before · 1 passed"), { maxPasses: 150 })
  emitEdit(setup, "src/a.ts", login)
  await setup.waitForFrame((frame) => frame.includes("Verified in tests"), { maxPasses: 150 })
  target.content = target.content.replace('.toBe("a")', ".toBeTruthy()")
  await slash(setup, "/verify")
  const details = await setup.waitForFrame((frame) => frame.includes("Recheck needed"), { maxPasses: 150 })
  expect(details).not.toContain("Verified in tests")
  setup.mockInput.pressEscape()
  const final = await setup.waitForFrame((frame) => frame.includes("Files changed or unavailable"))
  expect(final).not.toContain("[Auto fix]")
  expect(calls).toHaveLength(4)
  expect(reviews).toHaveLength(1)
  expect(sent).toHaveLength(0)
})

test("ordinary checks use no AI and an invalid review never erases the comparison", async () => {
  const { app, calls, reviews } = render()
  await using setup = await app
  await baseline(setup, calls)
  emitEdit(setup, "src/a.ts", login)
  await setup.waitForFrame((frame) => frame.includes("[AI review]"), { maxPasses: 150 })
  expect(reviews).toHaveLength(0)
  await slash(setup, "/verify review")
  await setup.waitForFrame((frame) => frame.includes("Review task with AI?"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Review task with AI?"))
  expect(reviews).toHaveLength(0)
  await slash(setup, "/verify review")
  await setup.waitForFrame((frame) => frame.includes("Review task with AI?"))
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((frame) => frame.includes("AI review unavailable"), { maxPasses: 150 })
  expect(frame).toContain("After · 1 passed · 1 failed")
  expect(reviews).toHaveLength(1)
})

test("without AI a checklist remains visible as unchecked and no model is contacted", async () => {
  const { app, reviews, sent } = render([passedLogin, "", passedLogin, ""], false, [0, 0, 0, 0])
  await using setup = await app
  await setup.waitForFrame((f) => f.includes("Build · Model"))
  await slash(setup, "/verify")
  await setup.waitForFrame((f) => f.includes("Verify this project?"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((f) => f.includes("Before ·"))
  emitEdit(setup, "src/a.ts", {
    ...login,
    text: "Fix sign-in\nRequirements:\n- Uppercase email\n- Preserve tenant isolation",
  })
  const frame = await setup.waitForFrame((f) => f.includes("2 requirements unchecked"))
  expect(frame).not.toContain("Verified in tests")
  await slash(setup, "/verify")
  const details = await setup.waitForFrame((f) => f.includes("Unchecked · Preserve tenant isolation"))
  expect(details).toContain("Unchecked · Uppercase email")
  expect(reviews).toHaveLength(0)
  expect(sent).toHaveLength(0)
})

test("default mode keeps weak evidence visible but cannot create tests or auto-repair uncertainty", async () => {
  const green =
    "test/parser.test.ts:\n(pass) uppercase login\n(pass) lowercase login\n2 pass\n0 fail\nRan 2 tests across 1 file."
  const { app, target, answers, calls, sent, reviews } = render([green, "", green, ""], false, [0, 0, 0, 0])
  const original = [
    'test("uppercase login", () => expect(format("A")).toBe("a"))',
    'test("lowercase login", () => expect(format("a")).toBe("a"))',
  ].join("\n")
  target.content = original
  answers.push(answer("verified"))
  await using setup = await app
  await enableAuto(setup)
  const status = await setup.waitForFrame((f) => f.includes("Auto stopped"))
  expect(status).toContain("Coverage limited")
  expect(status).toContain("[Show evidence]")
  expect(status).not.toContain("[Add test]")
  expect(status).not.toContain("[Fix with agent]")
  await slash(setup, '/verify add ["B","b"]')
  const disabled = await setup.waitForFrame((f) => f.includes("Test generation is off"))
  expect(disabled).not.toContain("Add this test")
  expect(target.content).toBe(original)
  expect(sent).toHaveLength(0)
  expect(reviews).toHaveLength(1)
  expect(calls).toHaveLength(4)
})

test("checklist keeps omitted items visible and separates a recovered test from missing evidence", async () => {
  const { app, answers, reviews, sent } = render([failedLogin, "", passedLogin, ""], false, [1, 0, 0, 0])
  answers.push(answer("verified"))
  await using setup = await app
  await setup.waitForFrame((f) => f.includes("Build · Model"))
  await slash(setup, "/verify --auto")
  await setup.waitForFrame((f) => f.includes("Enable automatic repairs?"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((f) => f.includes("Auto fix armed · Before"))
  emitEdit(setup, "src/a.ts", {
    ...login,
    text: "Fix sign-in\nRequirements:\n- Uppercase email\n- Preserve tenant isolation",
  })
  const status = await setup.waitForFrame((f) => f.includes("1/2 verified"))
  expect(status).toContain("Task still unverified")
  expect(status).toContain("Preserve tenant isolation")
  expect(status).toContain("Failed → passed")
  expect(status).not.toContain("[Fix with agent]")
  expect(reviews[0]).toContain('"fixedRequirements":["Uppercase email","Preserve tenant isolation"]')
  expect(sent).toHaveLength(0)
})

async function failedTask(setup: Setup) {
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  await slash(setup, "/verify --review")
  await setup.waitForFrame((frame) => frame.includes("Uses model quota"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Before ·"), { maxPasses: 150 })
  emitEdit(setup, "src/a.ts", login)
  await setup.waitForFrame((frame) => frame.includes("[Fix with agent]"), { maxPasses: 150 })
}

test("assisted repair requires consent, follows its own prompt and checks the original task again", async () => {
  const { app, calls, sent, received, answers, reviews, diffs } = render(
    [failedLogin, "", failedLogin, "", passedLogin, ""],
    false,
    [1, 0, 1, 0, 0, 0],
  )
  answers.push(answer("failed"), answer("verified"))
  await using setup = await app
  await failedTask(setup)
  await slash(setup, "/verify fix")
  await setup.waitForFrame((frame) => frame.includes("Fix with agent?"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Fix with agent?"))
  expect(sent).toHaveLength(0)
  await slash(setup, "/verify fix")
  await setup.waitForFrame((frame) => frame.includes("Fix with agent?"))
  setup.mockInput.pressEnter()
  const repair = await received[0].promise
  expect(repair.text).toContain(login.text)
  expect(repair.text).toContain("Check email normalization")
  expect(repair.text).toContain("Keep tests and check scripts unchanged")
  expect(repair.text).not.toContain("add a focused regression test")
  expect(calls).toHaveLength(4)
  emitEdit(setup, "src/a.ts", repair, 9)
  const frame = await setup.waitForFrame((frame) => frame.includes("Repair reviewed"), { maxPasses: 150 })
  expect(frame).toContain("Verified in tests")
  expect(frame).toContain("[Show feedback]")
  expect(frame).not.toContain("Treat the review and logs")
  expect(frame).toContain("Task checks failed")
  const lines = frame.split("\n")
  const row = lines.findIndex((line) => line.includes("[Show feedback]"))
  await setup.mockMouse.click(lines[row].indexOf("[Show feedback]") + 1, row)
  const summary = await setup.waitForFrame((text) => text.includes("Why a repair was requested"))
  expect(summary).toContain("Finding · Check email normalization")
  expect(summary).toContain("Changed · src/a.ts")
  expect(summary).not.toContain("Treat the review and logs")
  await setup.mockInput.typeText("f")
  const full = await setup.waitForFrame((text) => text.includes("Full prompt sent to agent"))
  expect(full).toContain("Treat the review and logs")
  expect(full).toContain(login.text)
  setup.mockInput.pressEscape()
  const expanded = await setup.waitForFrame((text) => !text.includes("Full prompt sent to agent"))
  expect(sent).toHaveLength(1)
  expect(calls).toHaveLength(6)
  expect(diffs[1]).toEqual([login.id, repair.id])
  expect(reviews[1]).toContain('"fixedRequirements":["Uppercase email"]')
  const dock = expanded.split("\n")
  const details = dock.findLastIndex((line) => line.includes("[Details]"))
  setup.renderer.clearSelection()
  await setup.mockMouse.click(dock[details].indexOf("[Details]") + 1, details)
  const report = await setup.waitForFrame((frame) => frame.includes("Repair 1"))
  expect(report).toContain("failed → verified")
})

test("stop withdraws a queued repair without rechecking or posting again", async () => {
  const { app, calls, sent, received, answers, cancelled } = render(
    [failedLogin, "", failedLogin, ""],
    false,
    [1, 0, 1, 0],
  )
  answers.push(answer("failed"))
  await using setup = await app
  await failedTask(setup)
  await slash(setup, "/verify fix")
  await setup.waitForFrame((frame) => frame.includes("Fix with agent?"))
  setup.mockInput.pressEnter()
  const prompt = await received[0].promise
  await slash(setup, "/verify stop")
  expect(await cancelled.promise).toEndWith("/" + prompt.id)
  await setup.waitForFrame((frame) => frame.includes("Repair stopped"))
  expect(sent).toHaveLength(1)
  expect(calls).toHaveLength(4)
})

test("a provider limit preserves the local measurements without retrying the reviewer or requesting a repair", async () => {
  const { app, calls, reviews, answers, sent } = render([failedLogin, "", passedLogin, ""], false, [1, 0, 0, 0])
  answers.push("quota")
  await using setup = await app
  await enableAuto(setup)
  const frame = await setup.waitForFrame((text) => text.includes("AI review unavailable"), { maxPasses: 150 })
  expect(frame).toContain("model limit reached")
  expect(frame).toContain("After · 2 passed")
  expect(frame).not.toContain("Verified in tests")
  expect(reviews).toHaveLength(1)
  expect(calls).toHaveLength(4)
  expect(sent).toHaveLength(0)
})

async function enableAuto(setup: Setup) {
  await setup.waitForFrame((frame) => frame.includes("Build · Model"))
  await slash(setup, "/verify --auto")
  const preview = await setup.waitForFrame((frame) => frame.includes("Enable automatic repairs?"))
  expect(preview).toContain("up to twice")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Auto fix armed · Before"), { maxPasses: 150 })
  emitEdit(setup, "src/a.ts", login)
}

test("auto repair retries only on progress and can complete on the second edit", async () => {
  const two = "test/parser.test.ts:\n(fail) uppercase login\n(fail) logout\n0 pass\n2 fail\nRan 2 tests across 1 file."
  const one = "test/parser.test.ts:\n(fail) uppercase login\n(pass) logout\n1 pass\n1 fail\nRan 2 tests across 1 file."
  const ok = "test/parser.test.ts:\n(pass) uppercase login\n(pass) logout\n2 pass\n0 fail\nRan 2 tests across 1 file."
  const { app, calls, received, sent, answers, reviews, diffs } = render(
    [two, "", two, "", one, "", ok, ""],
    false,
    [1, 0, 1, 0, 1, 0, 0, 0],
  )
  answers.push(answer("failed"), answer("failed"), answer("verified"))
  await using setup = await app
  await enableAuto(setup)
  const first = await received[0].promise
  emitEdit(setup, "src/a.ts", first, 9)
  const second = await received[1].promise
  expect(second.id).not.toBe(first.id)
  emitEdit(setup, "src/a.ts", second, 18)
  const frame = await setup.waitForFrame((frame) => frame.includes("Auto complete · 2/2"), { maxPasses: 150 })
  expect(frame).toContain("Verified in tests")
  expect(frame).not.toContain("[Auto fix]")
  expect(sent).toHaveLength(2)
  expect(calls).toHaveLength(8)
  expect(reviews).toHaveLength(3)
  expect(diffs[2]).toEqual([login.id, second.id])
})

test("auto repair halts after one unproductive attempt", async () => {
  const { app, calls, received, sent, answers } = render(
    [failedLogin, "", failedLogin, "", failedLogin, ""],
    false,
    [1, 0, 1, 0, 1, 0],
  )
  answers.push(answer("failed"), answer("failed"))
  await using setup = await app
  await enableAuto(setup)
  emitEdit(setup, "src/a.ts", await received[0].promise, 9)
  await setup.waitForFrame((frame) => frame.includes("No measurable progress"), { maxPasses: 150 })
  expect(sent).toHaveLength(1)
  expect(calls).toHaveLength(6)
})

test("a narrow terminal separates a green run from weak examples and keeps repair feedback in reach", async () => {
  const failed =
    "test/parser.test.ts:\n(fail) uppercase login\n(pass) lowercase login\n1 pass\n1 fail\nRan 2 tests across 1 file."
  const passed = failed.replace("(fail)", "(pass)").replace("1 pass\n1 fail", "2 pass\n0 fail")
  const expanded = passed
    .replace("2 pass", "(fail) normalize preserves a different value\n2 pass")
    .replace("0 fail", "1 fail")
    .replace("Ran 2", "Ran 3")
  const repaired = expanded.replace("(fail)", "(pass)").replace("2 pass", "3 pass").replace("1 fail", "0 fail")
  const { app, target, received, answers, reviews, sent, calls } = render(
    [failed, "", failed, "", passed, "", expanded, "", repaired, ""],
    false,
    [1, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    true,
    true,
  )
  target.content = [
    'import {normalize} from "../src/a"',
    'test("uppercase login", () => expect(normalize("UPPER")).toBe("upper"))',
    'test("lowercase login", () => expect(normalize("upper")).toBe("upper"))',
  ].join("\n")
  answers.push(answer("failed"), answer("verified"))
  await using setup = await app
  await enableAuto(setup)
  const repair = await received[0].promise
  expect(repair.text).toContain("Keep passing · lowercase login")
  expect(repair.text).toContain("A constant could pass")
  emitEdit(setup, "src/a.ts", repair, 9)
  const frame = await setup.waitForFrame((f) => f.includes("Auto stopped"))
  expect(frame).toContain("Coverage limited")
  expect(frame).not.toContain("Verified in tests")
  expect(frame).not.toContain("[Auto fix]")
  expect(frame).toContain("[Show feedback]")
  expect(reviews[1]).toContain('"inputs":2,"outputs":1')
  expect(reviews[1]).not.toContain("UPPER")
  await slash(setup, "/verify feedback")
  const summary = await setup.waitForFrame((f) => f.includes("Why a repair was requested"))
  expect(summary).toContain("A constant")
  expect(summary).toContain("Full prompt")
  expect(sent).toHaveLength(1)
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => f.includes("[Add test]"))
  await slash(setup, "/verify changes")
  const diff = await setup.waitForFrame((f) => f.includes("Reviewed changes"))
  expect(diff).toContain("email.toLowerCase")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => !f.includes("Reviewed changes"))
  const original = target.content
  await slash(setup, "/verify add")
  const preview = await setup.waitForFrame((f) => f.includes("Add this test"))
  expect(preview).toContain("MiXeD42")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => !f.includes("Add this test"))
  expect(target.content).toBe(original)
  expect(calls).toHaveLength(6)
  await slash(setup, "/verify add")
  await setup.waitForFrame((f) => f.includes("Add this test"))
  setup.mockInput.pressEnter()
  const worse = await setup.waitForFrame((f) => f.includes("New test failed"), { maxPasses: 150 })
  expect(worse).toContain("2/3 passed")
  expect(worse).toContain("[Show evidence]")
  expect(worse).toContain("[Fix with agent]")
  expect(worse.slice(worse.lastIndexOf("Verify ·"))).not.toContain("[Show feedback]")
  expect(worse).not.toContain("New failure · npm")
  expect(target.content.startsWith(original)).toBe(true)
  expect(target.content).toContain("mixed42")
  expect(reviews).toHaveLength(2)
  expect(sent).toHaveLength(1)
  answers.push(answer("verified"))
  await slash(setup, "/verify fix")
  await setup.waitForFrame((f) => f.includes("Fix with agent?"))
  setup.mockInput.pressEnter()
  const fix = await received[1].promise
  expect(fix.text).toContain("normalize preserves a different value")
  expect(fix.text).toContain("Keep the approved test unchanged")
  emitEdit(setup, "src/a.ts", fix, 18)
  const done = await setup.waitForFrame((f) => f.includes("Repair reviewed"), { maxPasses: 150 })
  expect(done).toContain("Verified in tests")
  expect(reviews[2]).toContain('"fixedRequirements":["Uppercase email"]')
  expect(calls).toHaveLength(10)
})

test("permission to review does not authorize automatic repair and a changed test script blocks it", async () => {
  const { app, calls, config, sent, answers } = render([failedLogin, "", failedLogin, ""], false, [1, 0, 1, 0])
  answers.push(answer("failed"))
  await using setup = await app
  await failedTask(setup)
  expect(sent).toHaveLength(0)
  await slash(setup, "/verify auto")
  await setup.waitForFrame((frame) => frame.includes("Allow up to two repairs?"))
  config.scripts.test = "node replacement.js"
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Checks changed."), { maxPasses: 150 })
  expect(sent).toHaveLength(0)
  expect(calls).toHaveLength(4)
})

test("after an edited agent turn checks run once without another prompt", async () => {
  const { app, calls } = render()
  await using setup = await app
  await baseline(setup, calls)
  emitEdit(setup)
  await setup.waitForFrame((frame) => frame.includes("After · 1 passed · 1 failed"), { maxPasses: 120 })
  expect(calls.length).toBe(4)
  const frame = setup.captureCharFrame()
  expect(frame).toContain("New failure · npm run build")
  expect(frame).toContain("src/a.ts")
  expect(frame).toContain("Build failed after edits")
  expect(frame).not.toContain("Not verified")
})

test("cancelling approval leaves the project untouched", async () => {
  const { app, calls } = render()
  await using setup = await app
  await setup.waitForFrame((frame) => frame.includes("Build · Model"), { maxPasses: 120 })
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

test("distinguishes smaller totals from increased skips and ignores missing, stale and unrelated evidence", () => {
  const before = result("1 failed, 99 passed in 0.2s")
  const after = result("99 passed in 0.1s", 0)
  const skipped = result("99 passed, 1 skipped in 0.1s", 0)
  const fewer = { ...after, comparison: compareChecks(before, after) }
  expect(integrityWarnings([fewer])).toEqual(["Fewer tests reported · 100 → 99"])
  expect(integrityWarnings([{ ...skipped, comparison: compareChecks(before, skipped) }])).toEqual([
    "More tests skipped · 0 → 1",
  ])
  expect(
    integrityWarnings([after, { ...fewer, stale: true }, { ...fewer, timedOut: true }, { ...fewer, kind: "Build" }]),
  ).toEqual([])
  expect(
    testEdits([
      { path: "test/parser.spec.tsx", status: "modified" },
      { path: "tests\\test_api.py", status: "deleted" },
      { path: "tests/readme.md", status: "modified" },
      { path: "test_api.py", status: "added" },
      { path: "src/contest.ts", status: "written" },
    ]),
  ).toEqual(["Test file modified · test/parser.spec.tsx", "Test file deleted · tests/test_api.py"])
})

async function targeted(setup: Setup) {
  await setup.waitForFrame((frame) => frame.includes("Build · Model"), { maxPasses: 150 })
  await slash(setup, "/verify smart src/parser.ts --timeout 90")
  await setup.waitForFrame((frame) => frame.includes("filename matches src/parser.ts"), { maxPasses: 150 })
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Targeted · Before"), { maxPasses: 150 })
}

test("shows reduced scope and manual test edits, then runs full tests only after separate approval", async () => {
  const { app, calls, target, limits } = render(
    [
      "(fail) parser\n99 pass\n1 fail\nRan 100 tests across 1 file.",
      "",
      "99 pass\n0 fail\nRan 99 tests across 1 file.",
      "",
      "(fail) other\n110 pass\n1 fail\nRan 111 tests across 2 files.",
    ],
    true,
    [1, 0, 0, 0, 1],
  )
  await using setup = await app
  await targeted(setup)
  target.content = "test('different', () => {})"
  await slash(setup, "/verify after")
  const dock = await setup.waitForFrame((frame) => frame.includes("[Run full tests]"), { maxPasses: 150 })
  expect(dock).toContain("100 → 99")
  const lines = dock.split("\n")
  const index = lines.findIndex((line) => line.includes("[Run full tests]"))
  await setup.mockMouse.click(lines[index].indexOf("[Run full tests]") + 2, index)
  const confirm = await setup.waitForFrame((frame) => frame.includes("Run full tests?"), { maxPasses: 150 })
  expect(confirm).toContain("90s per check")
  expect(confirm).not.toContain("bun run build")
  expect(calls).toHaveLength(4)
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Run full tests?"))
  expect(calls).toHaveLength(4)
  await slash(setup, "/verify")
  const report = await setup.waitForFrame((frame) => frame.includes("Project verification"))
  expect(report).toContain("Passed · review test changes")
  expect(report).toContain("Test file modified · test/parser.test.ts")
  expect(report).toContain("WHY THESE TESTS")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Project verification"))
  await slash(setup, "/verify full --timeout 150")
  await setup.waitForFrame((frame) => frame.includes("Run full tests?"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Full tests · 110/111 passed · 1 failed"), { maxPasses: 150 })
  expect(calls).toHaveLength(5)
  expect(calls[4]).toBe("bun run test")
  expect(limits[4]).toBe(150000)
  await slash(setup, "/verify")
  const final = await setup.waitForFrame((frame) => frame.includes("Project verification"))
  expect(final).toContain("Full tests · current code only")
  expect(final).toContain("Full tests failed")
  expect(final).toMatch(/Tests +99\/100 +99\/99/)
  expect(final).not.toContain("full suite unchecked")
  expect(final).not.toContain("New failure")
})

test("blocks a changed selection before executing another check", async () => {
  const { app, calls, target } = render([], true)
  await using setup = await app
  await targeted(setup)
  target.present = false
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("Test selection changed"), { maxPasses: 150 })
  expect(calls).toHaveLength(2)
})

test("revalidates the approved full command and retains the targeted results", async () => {
  const { app, calls, config } = render([], true)
  await using setup = await app
  await targeted(setup)
  await slash(setup, "/verify after")
  await setup.waitForFrame((frame) => frame.includes("[Run full tests]"), { maxPasses: 150 })
  await slash(setup, "/verify full")
  await setup.waitForFrame((frame) => frame.includes("Run full tests?"))
  config.scripts.test = "bun replacement.js"
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((frame) => frame.includes("Project configuration changed"), { maxPasses: 150 })
  expect(frame).toContain("Targeted · After")
  expect(calls).toHaveLength(4)
})

test("flags edits to test files in an otherwise passing agent turn", async () => {
  const { app, calls } = render(["", "", "", ""], false, [1, 0, 0, 0])
  await using setup = await app
  await baseline(setup, calls)
  emitEdit(setup, "src/a.test.ts")
  const frame = await setup.waitForFrame((frame) => frame.includes("After · 2 passed"), { maxPasses: 150 })
  expect(frame).toContain("Passed · review test changes")
  expect(frame).toContain("Test file modified · src/a.test.ts")
})
