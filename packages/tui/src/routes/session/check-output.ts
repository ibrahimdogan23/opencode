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

function pytest(lines: string[]) {
  const summary = lines.findLast((line) => /^(?:=+ )?\d+ (?:passed|failed|skipped)\b.* in \d/.test(line))
  if (!summary || /error|deselected|xpass|xfail|rerun|interrupted/i.test(summary)) return
  const count = (kind: string) => Number(new RegExp("(\\d+) " + kind + "\\b").exec(summary)?.[1] ?? 0)
  const totals = { passed: count("passed"), failed: count("failed"), skipped: count("skipped") }
  const ids = lines.flatMap((line) => {
    const id = /^FAILED ([\w./-]+\.py::[\w.:/-]+(?:\[.*\])?)(?: - |$)/.exec(line)?.[1]
    return id ? [id] : []
  })
  return { totals, ids }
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
  const result = bun(lines) ?? pytest(lines)
  if (!result || exit !== (result.totals.failed ? 1 : 0)) return
  const ids = result.ids.length === result.totals.failed ? result.ids : [...new Set(result.ids)]
  const complete =
    !truncated && ids.length === result.totals.failed && ids.every((id) => id.length <= 240 && safeLine(id))
  const passed = lines.flatMap((line) => {
    const name =
      /^\(pass\) (.+?)(?: \[[\d.]+(?:ms|s|µs)\])?$/.exec(line)?.[1] ??
      /^([\w./-]+\.py::\S+) PASSED(?:\s+\[.*\])?$/.exec(line)?.[1]
    return name && name.length <= 180 && safeLine(name) ? [name] : []
  })
  return {
    totals: result.totals,
    failuresByName: complete ? ids : undefined,
    passesByName: passed.length && passed.length <= result.totals.passed ? passed.slice(0, 40) : undefined,
  }
}
