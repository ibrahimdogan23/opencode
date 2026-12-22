import type { OpenCodeClient } from "@opencode/client"
import { compareChecks, Verification, type CheckResult } from "./verification"

const managers = [
  ["bun", "bun.lock", "bun.lockb"],
  ["pnpm", "pnpm-lock.yaml"],
  ["yarn", "yarn.lock"],
  ["npm", "package-lock.json", "npm-shrinkwrap.json"],
]

// Only construct fixed commands. Script bodies and other manifest values are never interpolated.
export function discoverChecks(files: string[], manifest?: string, python = "") {
  const commands: string[] = []
  const notices: string[] = []
  if (manifest !== undefined) {
    const json: unknown = JSON.parse(manifest)
    if (!json || typeof json !== "object") throw new Error("Invalid package.json")
    const declared =
      "packageManager" in json && typeof json.packageManager === "string"
        ? json.packageManager.split("@")[0]
        : undefined
    const locked = managers.filter(([, ...locks]) => locks.some((name) => files.includes(name)))
    const manager = declared ?? (locked.length > 1 ? undefined : (locked[0]?.[0] ?? "npm"))
    const scripts = "scripts" in json ? json.scripts : undefined
    if (!managers.some(([name]) => name === manager))
      notices.push("Ambiguous or unsupported package manager. Skipped package scripts.")
    else if (scripts && typeof scripts === "object") {
      for (const [key, body] of Object.entries(scripts)) {
        if (!["test", "build", "typecheck", "lint"].includes(key) || typeof body !== "string" || !body.trim()) continue
        if (/no test specified|--(?:watch|fix|write|updateSnapshot)(?:\s|=|$)/i.test(body)) {
          notices.push("Skipped " + key + " (placeholder, watch or write mode).")
          continue
        }
        commands.push(manager + " run " + key)
      }
    }
  }
  if (
    files.includes("pytest.ini") ||
    files.includes("conftest.py") ||
    /(?:\[tool\.pytest\b|["']pytest(?:[<>=~! "'\[]|$))/m.test(python) ||
    files.some((name) => /^test_.*\.py$|_test\.py$/.test(name)) ||
    (files.includes("tests") &&
      files.some((name) => name.endsWith(".py") || ["pyproject.toml", "requirements.txt", "setup.cfg"].includes(name)))
  ) {
    commands.push("python -m pytest -q")
  }
  if (files.includes("go.mod")) commands.push("go test ./...")
  if (files.includes("Cargo.toml")) commands.push("cargo test")
  return { commands, notices }
}

export async function projectPlan(api: OpenCodeClient, directory: string, signal: AbortSignal) {
  const location = { directory }
  const list = await api.file.list({ location }, { signal })
  const files = list.data.map((entry) => entry.path.replace(/^\.\//, "").replace(/\/$/, ""))
  const read = async (path: string) => {
    if (!files.includes(path)) return
    const bytes = await api.file.read({ location, path }, { signal })
    return new TextDecoder().decode(bytes).replace(/^\uFEFF/, "")
  }
  const [manifest, python] = await Promise.all([read("package.json"), read("pyproject.toml")])
  const plan = discoverChecks(files, manifest, python)
  return { ...plan, directory, signature: JSON.stringify([directory, manifest, python, plan.commands]) }
}

export type Plan = Awaited<ReturnType<typeof projectPlan>>

export async function runProjectChecks(
  api: OpenCodeClient,
  plan: Plan,
  signal: AbortSignal,
  progress: (command: string) => void,
) {
  const results: CheckResult[] = []
  const location = { directory: plan.directory }
  for (const command of plan.commands) {
    signal.throwIfAborted()
    progress(command)
    const verification = new Verification()
    const shell = api.shell
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(130_000)])
    const { data: created } = await shell.create({ location, command, timeout: 120_000 }, { signal: deadline })
    const ref = { location, id: created.id }
    try {
      let info = created
      while (info.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 250))
        deadline.throwIfAborted()
        info = (await shell.get(ref, { signal: deadline })).data
      }
      const exit = info.exit
      const outcome =
        info.status !== "exited" || info.signal
          ? "interrupted"
          : exit === undefined
            ? "unknown"
            : exit === 0
              ? "passed"
              : "failed"
      const page = await shell.output({ ...ref, cursor: 0, limit: 32000 }, { signal: deadline })
      const clipped = page.data.cursor < page.data.size
      const output = clipped
        ? await shell.output(
            { ...ref, cursor: Math.max(0, page.data.size - 32000), limit: 32000 },
            { signal: deadline },
          )
        : page
      verification.record(
        command,
        plan.directory,
        {
          outcome,
          exit,
          start: info.time.started,
          end: info.time.completed ?? info.time.started,
          order: results.length,
        },
        output.data.output,
        clipped || output.data.truncated,
      )
      const check = verification.results(undefined, undefined, [])[0]
      if (!check) throw new Error("Unsupported verification command")
      results.push({ ...check, command })
    } finally {
      await shell.remove(ref, { signal: AbortSignal.timeout(5000) }).catch(() => undefined)
    }
  }
  signal.throwIfAborted()
  return results
}

export function compareProjectChecks(before: CheckResult[], after: CheckResult[]) {
  return after.map((item) => {
    const prior = before.find((run) => run.command === item.command)
    return { ...item, comparison: prior && compareChecks(prior, item) }
  })
}
