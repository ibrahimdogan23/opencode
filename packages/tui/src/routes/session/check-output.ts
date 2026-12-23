import { literal } from "./related-tests"

export function safeLine(line: string) {
  return !/[\p{Cc}\p{Cf}]|password|secret|token\s*[=:]|authorization|api[_-]?key|bearer\s|:\/\/|-----BEGIN|[A-Za-z0-9_/-]{48,}/iu.test(
    line,
  )
}

export function unavailable(lines: string[], exit?: number) {
  if (lines.some((line) => /^(?:.*?: )?No module named ['"]?pytest['"]?$/i.test(line)))
    return "pytest is missing from this Python environment."
  if (
    exit === 127 ||
    lines.some((line) =>
      /^(?:\+ FullyQualifiedErrorId\s*:\s*CommandNotFoundException|.*? is not recognized as (?:the name of|an internal or external)|(?:.*?: )?[\w./-]+: (?:command )?not found$|(?:bun: |error: )?command not found: |Python was not found;)/i.test(
        line,
      ),
    )
  )
    return "Command not found. Check the project tools and PATH on the server."
  if (exit === 126 || lines.some((line) => /cannot be loaded because running scripts is disabled/i.test(line)))
    return "Cannot run the command. Check execution permissions on the server."
}

export type Totals = { passed: number; failed: number; skipped: number }

// Allow descriptive pytest function identifiers without relaxing filtering of parameters or log text.
function safeName(name: string) {
  if (/password|secret|token|authorization|api[_-]?key/i.test(name)) return false
  return safeLine(name.replace(/::test_(?:[a-z]{1,20}_){3,}[a-z]{1,20}(?=\[|$)/, "::test_case"))
}

function pytest(lines: string[]) {
  const summary = lines.findLast((line) => /^(?:=+ )?\d+ (?:passed|failed|skipped)\b.* in \d/.test(line))
  if (!summary || /error|xpass|xfail|rerun|interrupted/i.test(summary)) return
  const count = (kind: string) => Number(new RegExp("(\\d+) " + kind + "\\b").exec(summary)?.[1] ?? 0)
  const totals = { passed: count("passed"), failed: count("failed"), skipped: count("skipped") }
  const ids = lines.flatMap((line) => {
    const id = /^FAILED ([\w./-]+\.py::[\w.:/-]+(?:\[.*\])?)(?: - |$)/.exec(line)?.[1]
    return id ? [id] : []
  })
  return { totals, ids, deselected: count("deselected") }
}

function bun(lines: string[]) {
  const end = lines.findLastIndex((line) => /^Ran \d+ tests? across \d+ files?\./.test(line))
  if (end < 0) return
  const summary = lines.slice(Math.max(0, end - 7), end).join("\n")
  const match = /(?:^|\n)(\d+) pass\n(?:(\d+) skip\n)?(\d+) fail(?:\n|$)/.exec(summary)
  if (!match) return
  const totals = { passed: Number(match[1]), skipped: Number(match[2] ?? 0), failed: Number(match[3]) }
  if (totals.passed + totals.skipped + totals.failed !== Number(lines[end].split(" ")[1])) return
  const ids = lines.flatMap((line) => {
    const id = /^\(fail\) (.+?)(?: \[[\d.]+(?:ms|s|µs)\])?$/.exec(line)?.[1]
    return id ? [id] : []
  })
  return { totals, ids }
}

// Runners can repeat names in a final recap. Don't infer identities from a partial list.
export function testOutput(lines: string[], exit: number | undefined, truncated: boolean) {
  const recap = bun(lines)
  const result = recap ?? pytest(lines)
  if (!result || exit !== (result.totals.failed ? 1 : 0)) return
  const ids = result.ids.length === result.totals.failed ? result.ids : [...new Set(result.ids)]
  const complete =
    !truncated && ids.length === result.totals.failed && ids.every((id) => id.length <= 240 && safeName(id))
  const passed = lines.flatMap((line) => {
    const name =
      /^\(pass\) (.+?)(?: \[[\d.]+(?:ms|s|µs)\])?$/.exec(line)?.[1] ??
      /^([\w./-]+\.py::\S+) PASSED(?:\s+\[.*\])?$/.exec(line)?.[1]
    return name ? [name] : []
  })
  const visible = passed.filter((name) => name.length <= 180 && safeName(name))
  const files = [...new Set([...ids, ...visible].map((name) => name.split("::")[0]))]
  return {
    totals: result.totals,
    deselected: "deselected" in result && result.deselected ? Number(result.deselected) : undefined,
    testFiles: !complete
      ? undefined
      : recap
        ? bunFiles(lines)
        : files.length <= 128 &&
            files.every((path) => literal(path) && /(?:^|\/)(?:test_[\w.-]+|[\w.-]+_test)\.py$/.test(path))
          ? files
          : undefined,
    failuresByName: complete ? ids : undefined,
    namesComplete: complete && passed.length === result.totals.passed && passed.length <= 512,
    passesByName:
      !truncated && visible.length && passed.length <= result.totals.passed ? visible.slice(0, 512) : undefined,
  }
}

// Only consider conventional project-relative paths from a complete Bun recap.
function bunFiles(lines: string[]) {
  const failures = new Set<string>()
  let current: string | undefined
  const paths = lines.flatMap((line) => {
    const path = /^(.+\.(?:test|spec)\.[cm]?[jt]sx?):$/.exec(line)?.[1].replaceAll("\\", "/").replace(/^\.\//, "")
    if (path) current = path
    if (current && line.startsWith("(fail) ")) failures.add(current)
    return path && literal(path) && safeLine(path) ? [path] : []
  })
  const count = lines.findLast((line) => /^Ran \d+ tests? across \d+ files?\./.test(line))?.split(" ")[4]
  if (paths.length && paths.length <= 128 && new Set(paths).size === Number(count))
    return [...new Set(paths)].sort((a, b) => Number(failures.has(b)) - Number(failures.has(a)))
}
