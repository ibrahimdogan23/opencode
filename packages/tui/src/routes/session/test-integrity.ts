import { shortPath, type FileChange } from "./change-summary"
import type { CheckResult } from "./verification"

export function testEdits(files: Pick<FileChange, "status" | "path">[]) {
  return files.flatMap(({ path, status }) => {
    if (status === "added") return []
    const name = path.replaceAll("\\", "/")
    if (
      !/(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|tests\/.+\.rs)$/.test(name)
    )
      return []
    const action = status === "deleted" ? "deleted" : status === "written" ? "written" : "modified"
    return ["Test file " + action + " · " + shortPath(name)]
  })
}

// Compare runner recaps only for the same check. A smaller total does not prove that a test was deleted.
export function integrityWarnings(checks: CheckResult[], edits: string[] = []) {
  const warnings: string[] = []
  const tests = checks.filter((item) => item.kind === "Tests" && !item.stale && !item.timedOut)
  for (const item of tests) {
    const before = item.comparison?.priorTotals
    const after = item.totals
    if (!before || !after) continue
    const previous = before.passed + before.failed + before.skipped
    const current = after.passed + after.failed + after.skipped
    const suffix = tests.length > 1 ? " · " + item.command : ""
    if (current < previous) warnings.push("Fewer tests reported · " + previous + " → " + current + suffix)
    if (after.skipped > before.skipped)
      warnings.push("More tests skipped · " + before.skipped + " → " + after.skipped + suffix)
  }
  return [...new Set([...warnings, ...edits])]
}
