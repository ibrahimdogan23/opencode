import type { OpenCodeClient } from "@opencode/client"
import { createHash } from "node:crypto"
import { posix, win32 } from "node:path"
import { relatedTests } from "./related-tests"
import { inspectTests } from "./test-evidence"
import { compareChecks, directCheck, Verification, type CheckResult } from "./verification"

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

export type CheckOptions = { sources?: string[]; seconds?: number; full?: boolean; namedTests?: boolean }

export async function projectPlan(
  api: OpenCodeClient,
  base: string,
  signal: AbortSignal,
  workspace?: string,
  options: CheckOptions = {},
) {
  const seconds = options.seconds ?? 120
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600) throw new Error("Choose 5–600 seconds per command.")
  const pathsInSession = options.full
    ? undefined
    : options.sources?.map((file) => entryName(paths(base).isAbsolute(file) ? paths(base).relative(base, file) : file))
  const requested = workspace?.replaceAll("\\", "/")
  const valid = (path: string) => path.split("/").every((part) => /^[\w@-][\w@.-]*$/.test(part))
  if (requested && !valid(requested)) throw new Error("Invalid workspace path.")
  const parentInfo = workspace || pathsInSession ? await inspect(api, base, signal) : undefined
  const first = pathsInSession?.[0]?.split("/") ?? []
  const inferred = first
    .slice(0, -1)
    .map((_, i) => first.slice(0, i + 1).join("/"))
    .findLast(
      (name) =>
        valid(name) &&
        member(parentInfo?.info?.patterns ?? [], name) &&
        pathsInSession?.every((file) => file.startsWith(name + "/")),
    )
  const selected = requested ?? inferred
  const root = selected ? parentInfo : undefined
  if (selected && !member(root?.info?.patterns ?? [], selected)) throw new Error("Select a declared workspace.")
  const directory = selected ? paths(base).join(base, selected) : base
  const { files, manifest, info, read } = !selected && parentInfo ? parentInfo : await inspect(api, directory, signal)
  if (selected && !info) throw new Error("Workspace package.json not found.")
  const parent =
    root ??
    (info && info.manager === undefined && !info.patterns.length && !files.includes(".git")
      ? await workspaceRoot(api, directory, signal)
      : undefined)
  const python = await read("pyproject.toml")
  const settings = await Promise.all(
    [
      "package.json",
      "pyproject.toml",
      "pytest.ini",
      "setup.cfg",
      "tox.ini",
      "conftest.py",
      "bunfig.toml",
      "tsconfig.json",
      "vitest.config.ts",
      "jest.config.js",
      "go.mod",
      "Cargo.toml",
    ]
      .filter((path) => files.includes(path))
      .map(async (path) => {
        const value = path === "package.json" ? manifest : path === "pyproject.toml" ? python : await read(path)
        return {
          path,
          hash: createHash("sha256")
            .update(value ?? "")
            .digest("hex"),
        }
      }),
  )
  const plan = discoverChecks(files, manifest, python, parent?.info?.manager)
  if (options.full) plan.commands = plan.commands.filter((item) => directCheck(item)?.kind === "Tests")
  const sources = pathsInSession?.map((file) =>
    selected && file.startsWith(selected + "/") ? file.slice(selected.length + 1) : file,
  )
  const testScript =
    info?.scripts && typeof info.scripts === "object" && "test" in info.scripts && typeof info.scripts.test === "string"
      ? info.scripts.test.trim()
      : ""
  const bun = /^bun test(?:\s+[\w=.-]+)*$/.test(testScript) && plan.commands.includes("bun run test")
  // A quiet script hides passing identities. Allow only plain Bun invocations without lifecycle hooks.
  const plain = /^bun test(?: --(?:only-failures|timeout[ =]\d+|parallel=\d+|no-isolate|coverage|bail))+$/.test(
    testScript,
  )
  const verbose =
    bun &&
    plain &&
    options.namedTests &&
    testScript.includes(" --only-failures") &&
    info?.scripts &&
    typeof info.scripts === "object" &&
    !("pretest" in info.scripts || "posttest" in info.scripts)
  const bunCommand = verbose ? testScript.replaceAll(" --only-failures", "") : "bun run test"
  if (verbose) {
    plan.commands = plan.commands.map((item) => (item === "bun run test" ? bunCommand : item))
    plan.notices.push("Run Bun directly without --only-failures to see passing test names.")
  }
  const filtered = /^bun test\s/.test(testScript) && !plain
  if (filtered) plan.notices.push("The test script includes filters or custom options. Full scope is unknown.")
  const related =
    sources && (bun || plan.commands.includes("python -m pytest -q"))
      ? await relatedTests(api, directory, sources, signal).catch(() => undefined)
      : undefined
  signal.throwIfAborted()
  // Collect identities in both approved runs. A terse pytest recap only names failures.
  const pythonCommand = options.namedTests ? "python -m pytest -v" : "python -m pytest -q"
  if (options.namedTests)
    plan.commands = plan.commands.map((item) => (item === "python -m pytest -q" ? pythonCommand : item))
  const command = related?.python ? pythonCommand : bunCommand
  const targets = related && (related.python || bun) && plan.commands.includes(command) ? related.paths : []
  const reasons = targets.length && related ? related.reasons : []
  if (targets.length) {
    plan.commands = plan.commands.map((item) =>
      item === command ? item + " " + targets.map((path) => "./" + path).join(" ") : item,
    )
    plan.notices.push("Targeted tests only. Other checks are unchanged.")
  } else if (sources) {
    const reason =
      bun || plan.commands.includes(pythonCommand)
        ? "No reliable test match. Using all discovered checks."
        : "Targeting supports direct Bun tests and pytest. Using all discovered checks."
    plan.notices.push(reason)
    reasons.push(reason)
  }
  return {
    ...plan,
    directory,
    workspace: selected,
    targets,
    reasons,
    targetedCommand: targets.length ? command : undefined,
    filtered,
    options,
    seconds,
    settings,
    signature: JSON.stringify([directory, settings, parent?.manifest, plan.commands, seconds, options.full]),
  }
}

export type Plan = Awaited<ReturnType<typeof projectPlan>>

// Only read the bounded list of selected tests after approval. Never keep their contents in the report.
export async function selectedTests(api: OpenCodeClient, plan: Plan, signal: AbortSignal) {
  const files = new Map<string, string>()
  for (const path of plan.targets) {
    const data = await api.file
      .read({ location: { directory: plan.directory }, path }, { signal })
      .catch(() => undefined)
    signal.throwIfAborted()
    if (data) files.set(path, createHash("sha256").update(data).digest("hex"))
  }
  return files
}

export async function runProjectChecks(
  api: OpenCodeClient,
  plan: Plan,
  signal: AbortSignal,
  progress: (command: string, index: number) => void,
  baseline?: CheckResult[],
) {
  const results: CheckResult[] = []
  const location = { directory: plan.directory }
  for (const command of plan.commands) {
    signal.throwIfAborted()
    progress(command, results.length + 1)
    const verification = new Verification()
    const shell = api.shell
    const timeout = plan.seconds * 1000
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout + 10_000)])
    const { data: created } = await shell.create({ location, command, timeout }, { signal: deadline })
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
      const incomplete =
        check.kind !== "Tests"
          ? undefined
          : info.status === "timeout"
            ? "Check timed out · results unavailable"
            : check.outcome === "unavailable"
              ? "Test results unavailable · check the project tools"
              : clipped || output.data.truncated
                ? "Test output clipped"
                : !check.totals
                  ? "Unrecognized test results"
                  : /^SUBFAILED\b/m.test(output.data.output)
                    ? "Subtest totals not comparable"
                    : undefined
      const evidence =
        check.kind === "Tests" && !incomplete
          ? await inspectTests(
              api,
              plan.directory,
              check,
              plan.settings,
              signal,
              baseline?.find((run) => run.command === command),
            )
          : undefined
      const targeted =
        (!!plan.targetedCommand && command.startsWith(plan.targetedCommand + " ./")) ||
        (plan.filtered && command.endsWith(" run test"))
      results.push({
        ...check,
        ...evidence,
        incomplete,
        command,
        timedOut: info.status === "timeout",
        full: plan.options.full && !targeted && !check.deselected,
        targeted,
      })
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
    const comparison = prior && compareChecks(prior, item)
    return {
      ...item,
      comparison,
      incomplete:
        item.incomplete ??
        (item.kind === "Tests" ? (!comparison ? "No comparable baseline" : comparison.incomplete) : undefined),
    }
  })
}
