import type { OpenCodeClient } from "@opencode/client"
import { posix } from "node:path"

// Paths returned by the server can become shell arguments. Only pass literal relative test paths.
export function literal(path: string) {
  return (
    path.length <= 220 &&
    path.split("/").every((part) => /^[\w@-][\w@.-]*$/.test(part)) &&
    !/(^|\/)(?:node_modules|dist|build|vendor|coverage)(?:\/|$)/.test(path)
  )
}

export function relatedName(path: string, name: string, python: boolean) {
  if (!literal(path)) return false
  const file = posix.basename(path)
  if (python) return file === "test_" + name + ".py" || file === name + "_test.py"
  return file.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, "") === name && file !== name
}

export async function relatedTests(api: OpenCodeClient, directory: string, files: string[], signal: AbortSignal) {
  if (!files.length || files.length > 6 || !files.every(literal)) return
  const location = { directory }
  const python = files.every((file) => file.endsWith(".py"))
  if (!python && !files.every((file) => /\.[cm]?[jt]sx?$/.test(file))) return
  const find = async (name: string) => {
    const queries = python ? ["test_" + name, name + "_test"] : [name]
    const results = await Promise.all(
      queries.map((query) => api.file.find({ location, query, type: "file", limit: 50 }, { signal })),
    )
    return results
      .flatMap((result) => result.data)
      .map((entry) => entry.path.replaceAll("\\", "/"))
      .filter((path) => relatedName(path, name, python))
  }
  const matches = new Set<string>()
  const reasons = new Set<string>()
  for (const file of files) {
    const leaf = posix.basename(file)
    const stem = leaf.replace(/(?:\.(?:test|spec))?\.[^.]+$/, "")
    const name = python
      ? stem.replace(/^test_|_test$/g, "")
      : stem === "index"
        ? posix.basename(directory.replaceAll("\\", "/"))
        : stem
    const direct = await find(name)
    if (direct.length) {
      for (const path of direct) {
        matches.add(path)
        const why = !python && stem === "index" ? "package name for " : "filename matches "
        reasons.add(path + " · " + why + file)
      }
      continue
    }
    // A module without its own test may be covered through a sibling that imports it.
    if (python || !stem || stem === "index" || files.length > 1) return
    const folder = posix.dirname(file)
    const entries = await api.file.list({ location, path: folder === "." ? undefined : folder }, { signal })
    const siblings = entries.data
      .map((entry) => entry.path.replaceAll("\\", "/"))
      .filter(
        (path) =>
          literal(path) &&
          path !== file &&
          posix.dirname(path) === folder &&
          /^[\w-]+\.[jt]sx?$/.test(posix.basename(path)),
      )
    if (siblings.length > 36) return
    for (let i = 0; i < siblings.length; i += 6) {
      const group = await Promise.all(
        siblings.slice(i, i + 6).map(async (path) => {
          const data = await api.file.read({ location, path }, { signal })
          const code = new TextDecoder().decode(data.subarray(0, 64000))
          const imports = [...code.matchAll(/\bfrom\s+["']\.\/([\w-]+)(?:\.[jt]sx?)?["']/g)]
          if (!imports.some((match) => match[1] === stem)) return []
          const tests = await find(posix.parse(path).name)
          return tests.map((test) => ({ test, via: path }))
        }),
      )
      for (const { test, via } of group.flat()) {
        matches.add(test)
        reasons.add(test + " · " + via + " imports " + file)
      }
    }
    if (!matches.size) return
  }
  if (matches.size > 8) return
  return { python, paths: [...matches].sort(), reasons: [...reasons].sort() }
}
