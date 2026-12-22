import type { OpenCodeClient } from "@opencode/client"
import { posix, win32 } from "node:path"
import { compareChecks, Verification, type CheckResult } from "./verification"

const managers = [
  ["bun", "bun.lock", "bun.lockb"],
  ["pnpm", "pnpm-lock.yaml"],
  ["yarn", "yarn.lock"],
  ["npm", "package-lock.json", "npm-shrinkwrap.json"],
]

function packageInfo(files: string[], manifest: string) {
  const json: unknown = JSON.parse(manifest)
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Invalid package.json")
  const declared =
    "packageManager" in json && typeof json.packageManager === "string" ? json.packageManager.split("@")[0] : undefined
  const locked = managers.filter(([, ...locks]) => locks.some((name) => files.includes(name)))
  const manager = declared ?? (locked.length > 1 ? "" : locked[0]?.[0])
  const workspaces = "workspaces" in json ? json.workspaces : undefined
  const patterns =
    workspaces && typeof workspaces === "object" && "packages" in workspaces ? workspaces.packages : workspaces
  const scripts = "scripts" in json ? json.scripts : undefined
  return {
    manager,
    scripts,
    patterns: Array.isArray(patterns) ? patterns.filter((p): p is string => typeof p === "string") : [],
  }
}

function member(patterns: string[], path: string) {
  const matches = (pattern: string) => posix.matchesGlob(path, pattern.replace(/^\.\//, "").replace(/\/+$/, ""))
  return (
    patterns.some((p) => !p.startsWith("!") && matches(p)) &&
    !patterns.some((p) => p.startsWith("!") && matches(p.slice(1)))
  )
}

function entryName(path: string) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

// Only construct fixed commands. Script bodies and other manifest values are never interpolated.
export function discoverChecks(entries: string[], manifest?: string, python = "", inherited?: string) {
  const files = entries.map(entryName)
  const commands: string[] = []
  const notices: string[] = []
  if (manifest !== undefined) {
    const { manager: local, scripts, patterns } = packageInfo(files, manifest)
    const manager = local ?? inherited ?? "npm"
    if (patterns.length) notices.push("Choose a package with /verify <workspace path>.")
    if (!managers.some(([name]) => name === manager))
      notices.push("Ambiguous or unsupported package manager. Skipped package scripts.")
    else if (scripts && typeof scripts === "object") {
      for (const [key, body] of Object.entries(scripts)) {
        if (!["test", "build", "typecheck", "lint"].includes(key) || typeof body !== "string" || !body.trim()) continue
        if (
          /no test specified|do not run tests? (?:from|at) (?:the )?root|--(?:watch|fix|write|updateSnapshot)(?:\s|=|$)/i.test(
            body,
          )
        ) {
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

async function inspect(api: OpenCodeClient, directory: string, signal: AbortSignal) {
  const location = { directory }
  const list = await api.file.list({ location }, { signal })
  const files = list.data.map((entry) => entryName(entry.path))
  const read = async (path: string) => {
    if (!files.includes(path)) return
    const bytes = await api.file.read({ location, path }, { signal })
    return new TextDecoder().decode(bytes).replace(/^\uFEFF/, "")
  }
  const manifest = await read("package.json")
  return { files, manifest, info: manifest === undefined ? undefined : packageInfo(files, manifest), read }
}

function paths(directory: string) {
  return directory.includes("\\") || /^[a-z]:\//i.test(directory) ? win32 : posix
}

// Resolve on the connected server, never against the terminal client's filesystem.
async function workspaceRoot(api: OpenCodeClient, directory: string, signal: AbortSignal) {
  const path = paths(directory)
  let parent = path.dirname(directory)
  for (let depth = 0; depth < 5 && parent !== path.dirname(parent); depth++) {
    const root = await inspect(api, parent, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (!root) return
    if (root.info) {
      if (member(root.info.patterns, entryName(path.relative(parent, directory)))) return root
      return
    }
    if (root.files.includes(".git")) return
    parent = path.dirname(parent)
  }
}

export async function projectPlan(api: OpenCodeClient, base: string, signal: AbortSignal, workspace?: string) {
  const selected = workspace?.replaceAll("\\", "/")
  if (selected && !selected.split("/").every((part) => /^[\w@-][\w@.-]*$/.test(part)))
    throw new Error("Invalid workspace path.")
  const root = selected ? await inspect(api, base, signal) : undefined
  if (selected && !member(root?.info?.patterns ?? [], selected)) throw new Error("Select a declared workspace.")
  const directory = selected ? paths(base).join(base, selected) : base
  const { files, manifest, info, read } = await inspect(api, directory, signal)
  if (selected && !info) throw new Error("Workspace package.json not found.")
  const parent =
    root ??
    (info && info.manager === undefined && !info.patterns.length && !files.includes(".git")
      ? await workspaceRoot(api, directory, signal)
      : undefined)
  const python = await read("pyproject.toml")
  const plan = discoverChecks(files, manifest, python, parent?.info?.manager)
  return {
    ...plan,
    directory,
    workspace,
    signature: JSON.stringify([directory, manifest, python, parent?.manifest, plan.commands]),
  }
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
