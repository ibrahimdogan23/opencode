import { shortPath, type FileChange } from "./change-summary"
import type { CheckResult } from "./verification"
import { preserved } from "./test-evidence"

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
  const covered = new Set<string>()
  const tests = checks.filter((item) => item.kind === "Tests" && !item.stale && !item.timedOut)
  for (const item of tests) {
    const before = item.comparison?.priorTotals
    const after = item.totals
    if (!before || !after || item.incomplete) continue
    for (const file of item.comparison?.files ?? []) {
      const observed = item.proof?.tests.find((test) => test.path === file.path)
      if (observed && preserved(file, observed)) {
        if (file.hash !== observed.hash) covered.add("Test file modified · " + shortPath(file.path))
        continue
      }
      if (observed) {
        warnings.push("Test file changed · review assertions · " + shortPath(file.path))
        covered.add("Test file modified · " + shortPath(file.path))
      } else if (!item.incomplete) warnings.push("Test file no longer observed · " + shortPath(file.path))
    }
    const previous = before.passed + before.failed + before.skipped
    const current = after.passed + after.failed + after.skipped
    const suffix = tests.length > 1 ? " · " + item.command : ""
    const excluded = item.comparison?.priorDeselected ?? 0
    if ((item.deselected ?? 0) > excluded)
      warnings.push("More tests deselected · " + excluded + " → " + item.deselected + suffix)
    if (current < previous) warnings.push("Fewer tests reported · " + previous + " → " + current + suffix)
    const missing = item.comparison?.missing
    if (missing?.length && current >= previous)
      warnings.push("Baseline tests no longer listed · " + missing.slice(0, 3).join(", ") + suffix)
    if (after.skipped > before.skipped)
      warnings.push("More tests skipped · " + before.skipped + " → " + after.skipped + suffix)
  }
  return [...new Set([...warnings, ...edits.filter((edit) => !covered.has(edit))])]
}
