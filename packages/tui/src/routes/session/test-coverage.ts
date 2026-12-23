import { createHash } from "node:crypto"
import { safeLine } from "./check-output"

// Read only literal assertions. Reject the whole body if it contains other statements.
export function directCases(source: string, names: string[]) {
  if (source.length > 64000 || /\/\*|\x60/.test(source)) return []
  const test = /^[ \t]*(?:test|it)\(\s*(['"])([^'"\\\r\n]{1,180})\1\s*,\s*\(\s*\)\s*=>\s*(\{)?/gm
  const assertion =
    /^\s*expect\(\s*([\w$]+)\(\s*(['"])((?:[^'"\\\r\n]|\\[rnt]){0,500})\2\s*\)\s*\)\.to(?:Be|Equal)\(\s*(['"])((?:[^'"\\\r\n]|\\[rnt]){0,500})\4\s*\)/
  const decode = (value: string) => value.replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\t", "\t")
  const matches = [...source.matchAll(test)]
  return matches.flatMap((match) => {
    const label = match[2]
    const runs = names.filter((name) => name === label || name.endsWith(" > " + label))
    if (runs.length !== 1 || matches.some((other) => other.index !== match.index && other[2] === label)) return []
    const name = runs[0]
    const runner = match[0].trimStart().split("(")[0]
    const offset = match.index + match[0].length
    let rest = source.slice(offset, offset + 6000)
    const literals = []
    while (literals.length < 32) {
      const found = assertion.exec(rest)
      if (!found || !safeLine(found[1])) return []
      literals.push({
        name,
        subject: found[1],
        input: decode(found[3]),
        expected: decode(found[5]),
        runner,
        exact: found[0].includes(".toBe("),
      })
      rest = rest.slice(found[0].length)
      if (!match[3]) return /^\s*,?\s*\)\s*;?[ \t]*(?:\r?\n|$)/.test(rest) ? literals : []
      if (/^\s*;?\s*\}\s*,?\s*\)\s*;?[ \t]*(?:\r?\n|$)/.test(rest)) return literals
      const separator = /^[ \t]*(?:;|\r?\n)/.exec(rest)
      if (!separator) return []
      rest = rest.slice(separator[0].length)
    }
    return []
  })
}

export function fingerprint(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex")
}

export function examples(path: string, source: string, names: string[], digest?: string) {
  const cases = directCases(source, names)
  return [...new Set(cases.map((item) => item.subject))].flatMap((subject) => {
    const group = cases.filter((item) => item.subject === subject)
    // Multiple assertions in one executed test are examples, not extra passing tests.
    return [
      {
        path,
        ...(digest && { digest }),
        subject,
        tests: [...new Set(group.map((item) => item.name))],
        inputs: new Set(group.map((item) => item.input)).size,
        outputs: new Set(group.map((item) => item.expected)).size,
      },
    ]
  })
}

export type Examples = ReturnType<typeof examples>

export function coverageGap(group: Examples[number]) {
  if (group.inputs >= 2 && group.outputs === 1)
    return group.subject + "() · " + group.inputs + " inputs share one expected value. A constant could pass."
}

export function exampleSummary(group: Examples[number]) {
  return (
    group.subject +
    "() · " +
    group.inputs +
    " distinct input" +
    (group.inputs === 1 ? "" : "s") +
    " · " +
    group.outputs +
    " expected value" +
    (group.outputs === 1 ? "" : "s")
  )
}

export const coverageAction = "Check a different input with a different expected result if the output should vary."
