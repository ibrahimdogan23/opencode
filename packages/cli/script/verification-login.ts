import assert from "node:assert/strict"
import { OpenCode } from "@opencode/client/promise"
import { isolatedEnv } from "../test/fixture/environment"
import { toolCallStream } from "../test/acp/subprocess"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { mkdir, mkdtemp } from "node:fs/promises"

// Only the editor and reviewer are scripted. The CLI, edits, checks and repair policy run locally.
const scenario = process.argv[2] ?? "strong"
assert(["strong", "weak", "probe"].includes(scenario), "Expected strong, weak or probe")
const weak = scenario === "weak"
const windows = process.platform === "win32"
const target = ["cli", windows ? "windows" : process.platform, process.arch].join("-")
const binary = process.argv[3]
  ? resolve(process.argv[3])
  : resolve(import.meta.dir, "../dist", target, "bin", windows ? "opencode.exe" : "opencode")
assert(await Bun.file(binary).exists(), "Build the local CLI first or pass the binary path after the scenario.")
const mode = "--auto"
const log = (...data: unknown[]) => Bun.write(join(tmp, "state.txt"), data.join(" "))
const tmp = await mkdtemp(join(tmpdir(), "oc-login-"))
const directory = join(tmp, "login")
await mkdir(directory)
await mkdir(join(tmp, "config"))
console.log("OpenCode", "| Local scripted login lab\n", tmp)
const write = async (name: string, contents: string) => Bun.write(join(directory, name), contents)
await write(
  "package.json",
  JSON.stringify({
    name: "login",
    packageManager: "bun@1.4.4",
    scripts: { test: "bun test" },
  }),
)
await write("login.ts", "export function normalize(email:string) {return email}\n")
await write(
  "login.test.ts",
  'import {test,expect} from "bun:test"\nimport {normalize} from "./login"\ntest("uppercase login",()=>expect(normalize("USER@example.com")).toBe("user@example.com"))\ntest("lowercase login",()=>expect(normalize("user@example.com")).toBe("user@example.com"))\n',
)
if (!weak) {
  const source = await Bun.file(join(directory, "login.test.ts")).text()
  await write(
    "login.test.ts",
    source + 'test("mixed case login",()=>expect(normalize("AySe42@Example.com")).toBe("ayse42@example.com"))\n',
  )
}
const git = Bun.spawnSync(["git", "init", "--quiet"], { cwd: directory })
assert.equal(git.exitCode, 0)
await Bun.write(join(tmp, "models.json"), "{}")
let steps = 0,
  reviews = 0

const backend = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions"))
      return new Response("no", { status: 404 })
    const body = (await request.json()) as {
      tools?: unknown[]
      stream?: boolean
      messages: { content: string | { text: string }[] }[]
    }
    const msgs = JSON.stringify(body.messages)
    let text = "Offline example. Send the exact task: Allow uppercase email at login"
    if (msgs.includes("You are a read-only reviewer.")) {
      reviews++
      assert.equal(body.tools?.length ?? 0, 0)
      const last = body.messages.findLast((message) =>
        JSON.stringify(message).includes("You are a read-only reviewer."),
      )?.content
      assert(last)
      const str = typeof last === "string" ? last : last.map((i) => i.text).join("")
      await Bun.write(join(tmp, "review" + reviews + ".txt"), str)
      const line = str.split("\n").find((l) => l.startsWith('{"task":'))
      assert(line)
      const payload = JSON.parse(line)
      const run = payload.runs[0]
      await log("Reviewer", reviews, run.outcome)
      const ok = run.outcome === "passed" && run.passed?.includes("uppercase login")
      const implementation = payload.patches.find((patch: { file: string }) => patch.file === "login.ts")
      text = JSON.stringify({
        requirements: [
          {
            requirement: "Uppercase email login",
            status: ok ? "verified" : "failed",
            reason: ok ? "Uppercase addresses are normalized." : "Whitespace handling does not normalize case.",
            evidence: ["C1", ...(implementation ? [implementation.id] : [])],
            test: "uppercase login",
          },
        ],
        next: ok ? "Ready for human review" : "Normalize the email address before lookup",
      })
    } else if (body.tools?.length && msgs.includes("uppercase email")) {
      const phase = steps++
      await log("Editor step", phase)
      if (phase === 0 || phase === 3)
        return toolCallStream("call_read" + phase, "read", {
          path: "login.ts",
        })
      if (phase === 1 || phase === 4)
        return toolCallStream("call_edit" + phase, "edit", {
          path: "login.ts",
          oldString: phase === 1 ? "return email" : "return email.trim()",
          newString:
            phase === 1
              ? "return email.trim()"
              : weak
                ? 'return "user@example.com"'
                : "return email.trim().toLowerCase()",
        })
      text = phase === 2 ? "Trimmed the input." : "Normalized the email address."
    }
    if (!body.stream)
      return Response.json({
        id: "test",
        model: "test-model",
        object: "chat.completion",
        created: 1,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      })
    const parts = [
      { choices: [{ delta: { role: "assistant" }, finish_reason: null }] },
      { choices: [{ delta: { content: text }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      {
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      },
    ]
    return new Response(parts.map((p) => "data: " + JSON.stringify(p) + "\n\n").join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  },
})
const config = {
  update: "disable",
  model: "test/test-model",
  providers: {
    test: {
      name: "Local Fixture",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: {
        apiKey: "fixture",
        baseURL: "http://127.0.0.1:" + backend.port + "/v1",
      },
      models: {
        "test-model": {
          name: "Local fixture",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: { input: 0, output: 0 },
          limit: { context: 100000, output: 10000 },
        },
      },
    },
  },
}
await Bun.write(join(tmp, "config", "opencode.json"), JSON.stringify(config))
const password = crypto.randomUUID()
// Snapshot storage uses long temporary Git names, which can fail under a synced Windows folder.
const storage = join(tmp, "data")
const env: Record<string, string | undefined> = isolatedEnv(tmp, {
  USERPROFILE: tmp,
  XDG_DATA_HOME: storage,
  OPENCODE_PASSWORD: password,
  OPENCODE_AUTH_CONTENT: undefined,
  OPENCODE_CONFIG: undefined,
  OPENCODE_CONFIG_CONTENT: undefined,
  OPENCODE_FLAGS: "-full_codemode",
  OPENCODE_MODELS_PATH: join(tmp, "models.json"),
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_DISABLE_PROJECT_CONFIG: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_CLAUDE_CODE: "true",
  BUN_INSTALL_AUTO: "disable",
})
for (const name of Object.keys(env))
  if (/OPENAI|ANTHROPIC|AZURE|^GEMINI|^GROQ|COHERE|_TOKEN|API_KEY|^AWS|^GOOGLE|^MISTRAL|^DEEPSEEK/.test(name))
    delete env[name]
const proc = Bun.spawn([binary, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd: directory,
  env,
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
})

try {
  let start = ""
  const reader = proc.stdout.getReader()
  while (!start.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) throw Error("Server unavailable")
    start += new TextDecoder().decode(value)
  }
  const url = JSON.parse(start.trim().split("\n")[0]).url
  const api = OpenCode.make({
    baseUrl: url,
    headers: { authorization: "Basic " + btoa("opencode:" + password) },
  })
  const model = { id: "test-model", providerID: "test" }
  const session = await api.session.create({
    model,
    location: { directory },
    title: "Login · " + (weak ? "Weak tests · scripted" : "Local scripted demo"),
    agent: "build",
    permissions: [
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
    ],
  })

  await log("ready", mode)
  if (scenario === "probe") {
    await api.model.list({ location: { directory } })
    assert.equal(session.model?.id, model.id)
    console.log("Local session ready", session.title)
  } else {
    console.log("Task: Allow uppercase email at login")
    const terminal = Bun.spawn([binary, "--server", url, "--session", session.id, "--prompt", "/verify " + mode], {
      cwd: directory,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    const code = await terminal.exited
    await log("closed", code)
    process.exitCode = code
  }
} finally {
  backend.stop(true)
  proc.stdin.end()
  await proc.exited
}
