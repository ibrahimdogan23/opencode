import type { SessionMessageAssistantTool } from "@opencode/client"

type Status = "added" | "modified" | "deleted" | "written"
type Lines = { additions: number; deletions: number }
type Change = { path: string; status: Status; lines?: Lines; symbols: string[] }
export type FileChange = Change & { edits: number; time: number; order: number }

function pathOf(value: unknown) {
  if (typeof value !== "string") return ""
  return value
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\p{Cc}/gu, "")
}

export function shortPath(path: string) {
  if (!/^(?:[a-z]:)?\//i.test(path)) return path
  return "…/" + path.split("/").slice(-2).join("/")
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function sumLines(changes: Change[]) {
  if (!changes.length) return
  const total = { additions: 0, deletions: 0 }
  for (const change of changes) {
    if (!change.lines) return
    total.additions += change.lines.additions
    total.deletions += change.lines.deletions
  }
  return total
}

// Hints from visible declarations in a hunk, never a claim about the entire syntax tree.
function symbols(path: string, source: unknown, patch: boolean) {
  if (typeof source !== "string" || source.length > 100_000) return []
  const python = path.endsWith(".py")
  if (!python && !/\.[jt]sx?$/.test(path)) return []
  const found = new Set<string>()
  let scope: { name: string; indent: number } | undefined
  for (const line of source.split("\n")) {
    if (found.size === 4) break
    if (patch && line.startsWith("@@")) scope = undefined
    if (patch && !/^[ +\-]/.test(line)) continue
    const code = patch ? line.slice(1) : line
    const indent = code.search(/\S/)
    if (indent < 0) continue
    const changed = !patch || line[0] !== " "
    if (scope && indent <= scope.indent) scope = undefined
    const text = code.trimStart()
    const fn = python
      ? /^(?:async )?def (\w+)\s*\(/.exec(text)
      : (/^(?:export )?(?:default )?(?:async )?function (\w+)\s*[(<]/.exec(text) ??
        /^(?:export )?const (\w+)\s*=\s*(?:async )?(?:\([^)]*\)|\w+)\s*=>/.exec(text))
    if (fn) scope = { name: fn[1] + "()", indent }
    if (!changed) continue
    if (scope) found.add(scope.name)
    else {
      const key = python ? /^([A-Z][A-Z0-9_]*)\s*=(?!=)/.exec(text) : /^(?:export )?const (\w+)\s*=/.exec(text)
      if (key) found.add(key[1])
    }
  }
  return [...found]
}

function fromMetadata(value: unknown): Change[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item: unknown): Change[] => {
    if (!item || typeof item !== "object") return []
    const path = pathOf("relativePath" in item && item.relativePath) || pathOf("file" in item && item.file)
    if (!path) return []
    const status = "status" in item ? item.status : undefined
    const additions = "additions" in item ? item.additions : undefined
    const deletions = "deletions" in item ? item.deletions : undefined
    return [
      {
        path,
        status: status === "added" || status === "deleted" || status === "modified" ? status : "written",
        lines: count(additions) && count(deletions) ? { additions, deletions } : undefined,
        symbols: symbols(path, "patch" in item && item.patch, true),
      },
    ]
  })
}

export function changesFor(tool: SessionMessageAssistantTool, name: string): Change[] {
  const state = tool.state
  if (state.status === "streaming" || state.status === "running") return []
  const changes = fromMetadata(state.metadata?.files)
  if (changes.length || name === "execute" || state.status !== "completed") return changes
  const output = state.content?.[0]
  const result =
    name === "write" && output?.type === "text"
      ? /^(Wrote|Created) file successfully: ([^\r\n]+)/.exec(output.text)
      : undefined
  const path = pathOf(result?.[2]) || pathOf(state.input.path)
  if (!path) return []
  const status = result?.[1] === "Created" ? "added" : result || name === "edit" ? "modified" : "written"
  return [{ path, status, symbols: symbols(path, state.input.content, false) }]
}

export function mergeChange(previous: FileChange | undefined, change: Change, time: number, order: number): FileChange {
  if (!previous) return { ...change, time, order, edits: 1 }
  const status =
    previous.status === "added" && change.status === "modified"
      ? "added"
      : previous.status === "deleted" && change.status === "added"
        ? "modified"
        : change.status
  return {
    ...change,
    status,
    time: Math.max(previous.time, time),
    order: previous.time > time ? previous.order : order,
    edits: previous.edits + 1,
    lines: sumLines([previous, change]),
    symbols: [...new Set([...previous.symbols, ...change.symbols])].slice(0, 4),
  }
}
