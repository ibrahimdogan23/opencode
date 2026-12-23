import type { OpenCodeClient } from "@opencode/client"
import { posix } from "node:path"
import { safeLine } from "./check-output"
import { literal } from "./related-tests"
import { directCases, examples, fingerprint } from "./test-coverage"
import type { CheckResult } from "./verification"

type Stamp = { path: string; hash: string }
type TestStamp = Stamp & { rest?: string; assertions?: string[] }
type Sample = { input: string; expected: string; marks: string }
export type Assertion = {
  name: string
  path: string
  line: number
  subject: string
  source: string
  count: number
  last?: number
  samples?: Sample[]
  siblings?: string[]
  flags?: string[][]
  results?: string[]
  unchanged?: boolean
}
export type TestEvidence = {
  directory: string
  tests: TestStamp[]
  sources: Stamp[]
  settings: Stamp[]
  links: Assertion[]
}

const hash = (text: string) => fingerprint(new TextEncoder().encode(text))

// Recognize additions only if the surrounding code and all prior direct checks survived.
// Unknown edits remain reviewable. Never store literal test inputs in the session.
export function testStamp(path: string, content: string, names: string[]): TestStamp {
  const stamp = { path, hash: hash(content) }
  if (content.length > 64000 || path.endsWith(".py") || /\/\*|\x60/.test(content)) return stamp
  const assertions: string[] = []
  const rest = content.split(/\r?\n/).filter((line) => {
    if (!line.trim() || /^\s*\/\//.test(line)) return false
    if (!/^(?:test|it)\(/.test(line)) return true
    const items = directCases(line, names)
    for (const item of items) assertions.push(hash(JSON.stringify(item)))
    return !items.length
  })
  return { ...stamp, rest: hash(rest.join("\n")), assertions }
}

export function preserved(before: TestStamp, after: TestStamp) {
  if (before.hash === after.hash) return true
  if (!before.rest || before.rest !== after.rest || !before.assertions || !after.assertions) return false
  const remaining = [...after.assertions]
  return before.assertions.every((key) => {
    const index = remaining.indexOf(key)
    if (index < 0) return false
    remaining.splice(index, 1)
    return true
  })
}

// These constraints can disprove a match, never establish a match on their own.
const marks: Record<string, string> = {
  colon: ":",
  comma: ",",
  dash: "-",
  hyphen: "-",
  period: ".",
  dot: ".",
  slash: "/",
  backslash: "\\",
  space: " ",
  tab: "\t",
  newline: "\n",
  underscore: "_",
  semicolon: ";",
  percent: "%",
  hash: "#",
}

// Keep only a fingerprint of a direct scalar expectation and its optional result field.
// A matching literal can hide a missing computation. Never infer a failure from it.
function scalar(field: string | undefined, value: string) {
  const text = value.trim()
  // Only simple, non-interpolated templates have the same value as a quoted string.
  if (/^(['"])[^'"\\\n]{0,500}\1$/.test(text) || (/^\x60[^\x60\\\r\n]{0,500}\x60$/.test(text) && !/\$\{/.test(text)))
    return hash([field, "text", text.slice(1, -1)].join("|"))
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return hash([field, "number", Number(text)].join("|"))
}

function literalRisk(added: string, results: string[]) {
  if (!results.length || results.some((result) => !result)) return
  // Several examples can still be hardcoded. A finite mapping can also be legitimate.
  // Ask for evidence beyond the new literals without reporting a failing test.
  if (new Set(results).size > 1) {
    const tokens =
      added.match(
        /"[^"\\\n]{0,500}"|'[^'\\\n]{0,500}'|\x60[^\x60\\\r\n]{0,500}\x60|(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g,
      ) ?? []
    const literals = new Set(tokens.map((token) => scalar(undefined, token)))
    if (results.every((result) => literals.has(result)))
      return "All expected values appear in the edit. Check the full mapping or a case outside these examples."
    return
  }
  const fixed = added.split("\n").some((line) => {
    const rhs = /\breturn\s+(.+?)\s*;?\s*$/.exec(line)?.[1]
    if (!rhs) return false
    if (scalar(undefined, rhs) === results[0]) return true
    if (!/^\{[^{}]+\}$/.test(rhs)) return false
    return Array.from(rhs.matchAll(/(?:\{|,)\s*(\w+)\s*:\s*([^,}]+)/g)).some(
      (item) => scalar(item[1], item[2]) === results[0],
    )
  })
  if (fixed) return "The only expected value appears in a new literal return. Check a contrasting input."
}

export function missingExample(requirement: string, link: Assertion, patch: string) {
  // An explicit override is not evidence for the default, or for the opposite setting.
  if (link.flags?.length) {
    if (
      /\b(?:by default|default (?:mode|behavior|setting))\b/i.test(requirement) &&
      link.flags.every((flags) => flags.length)
    )
      return "The cited test overrides an option. Check the default behavior without the override."
    const value = /\b(?:disables?|disabled|false)\b/i.test(requirement)
      ? "false"
      : /\b(?:enables?|enabled|true)\b/i.test(requirement)
        ? "true"
        : undefined
    if (
      value &&
      !link.flags.flat().some((flag) => {
        const [option, observed] = flag.split("=")
        const words = option
          .replace(/([a-z])([A-Z])/g, "$1_$2")
          .toLowerCase()
          .split("_")
        return observed === value && words.some((word) => word.length > 2 && requirement.toLowerCase().includes(word))
      })
    )
      return "No matching explicit option value was found in this assertion."
  }
  const added = patch
    .split("\n")
    .filter((line) => /^\+[^+]/.test(line))
    .join("\n")
  const risk = link.results && literalRisk(added, link.results)
  if (risk) return risk
  if (!link.samples?.length) return
  const samples = link.samples
  const examples = Array.from(requirement.matchAll(/"([^"\n]{0,200})"/g), (m) => hash(m[1]))
  if (examples.some((example) => !samples.some((item) => item.input === example || item.expected === example)))
    return "The named test does not contain the requested example."
  const symbols = (requirement.toLowerCase().match(/[a-z]+/g) ?? []).flatMap((word) => {
    const name = word.replace(/s$/, "")
    return Object.hasOwn(marks, name) ? [marks[name]] : []
  })
  if (symbols.some((mark) => mark && !samples.some((item) => item.marks.includes(mark))))
    return "The assertion does not exercise the requested character."
}

export function relatedAssertion(requirement: string, link: Assertion) {
  const identifiers: string[] = requirement.match(/\b[a-z][a-z0-9]*[A-Z_][\w$]*/g) ?? []
  const options = new Set(link.flags?.flat().map((flag) => flag.split("=")[0]))
  if (identifiers.some((id) => !options.has(id)) && !identifiers.includes(link.subject)) return false
  const tokens = new Set(requirement.match(/[a-zA-Z_$][\w$]*/g))
  if (!tokens.has(link.subject) && link.siblings?.some((name) => tokens.has(name))) return false
  const words = (text: string) =>
    (
      text
        .replaceAll(link.subject, " ")
        .toLowerCase()
        .match(/[\p{L}\d]{3,}/gu) ?? []
    )
      .filter(
        (word) =>
          !/^(?:test|the|and|for|with|from|when|this|that|should|keep|preserve|returns?|check|support|works?)$/.test(
            word,
          ),
      )
      .map((word) => word.replace(/s$/, ""))
  const label = words(link.name.split("::").at(-1)?.split("[")[0] ?? "")
  return requirement.split(/\s+(?:and|but|ve)\s+/i).every((part) => words(part).some((word) => label.includes(word)))
}

export async function inspectTests(
  api: OpenCodeClient,
  directory: string,
  check: CheckResult,
  settings: Stamp[],
  signal: AbortSignal,
  baseline?: CheckResult,
) {
  const proof: TestEvidence = { directory, settings, tests: [], sources: [], links: [] }
  const names = [...(check.passesByName ?? []), ...(check.failuresByName ?? [])]
  if (!names.length || !check.testFiles?.length || names.length > 512) return { proof }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  const prior = baseline?.proof?.tests.map((test) => test.path) ?? []
  const paths = [...new Set([...prior.filter((path) => check.testFiles?.includes(path)), ...check.testFiles])].slice(
    0,
    8,
  )
  const files = await Promise.all(
    paths.map(async (path) => {
      const bytes = await read(api, directory, path, deadline)
      if (!bytes) return
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
      const stamp = testStamp(path, text, names)
      return {
        stamp,
        groups: path.endsWith(".py") || !check.namesComplete ? [] : examples(path, text, names, stamp.hash),
        refs: check.namesComplete ? assertions(path, text, names) : [],
      }
    }),
  )
  proof.tests = files.flatMap((file) => (file ? [file.stamp] : []))
  const refs = files.flatMap((file) => file?.refs ?? [])
  const seen = new Map<string, Promise<Uint8Array | undefined>>()
  const symbols = new Map<string, string[]>()
  const resolved = await Promise.all(
    refs.map(async ({ paths, ...item }) => {
      for (const source of paths) {
        if (!seen.has(source) && seen.size >= 16) break
        const pending = seen.get(source) ?? read(api, directory, source, deadline)
        seen.set(source, pending)
        const data = await pending
        if (!data) continue
        if (!symbols.has(source)) {
          proof.sources.push({ path: source, hash: fingerprint(data) })
          const names = new TextDecoder()
            .decode(data)
            .matchAll(/^\s*(?:export (?:async )?(?:function|const)|def)\s+([\w$]+)/gm)
          symbols.set(source, Array.from(names, (match) => match[1]).slice(0, 100))
        }
        return { ...item, source, siblings: symbols.get(source) }
      }
    }),
  )
  proof.links = resolved.flatMap((item) =>
    item && refs.filter((ref) => ref.name === item.name && ref.subject === item.subject).length === 1 ? [item] : [],
  )
  const groups = files.flatMap((file) => file?.groups ?? [])
  return {
    proof,
    examples: groups.filter((group) =>
      group.tests.every((name) => groups.filter((other) => other.tests.includes(name)).length === 1),
    ),
  }
}

async function read(api: OpenCodeClient, directory: string, path: string, signal: AbortSignal) {
  const data = await api.file.read({ location: { directory }, path }, { signal }).catch(() => undefined)
  signal.throwIfAborted()
  if (data && data.length <= 256000) return data
}

export async function currentEvidence(api: OpenCodeClient, checks: CheckResult[], signal: AbortSignal) {
  const seen = new Map<string, Promise<Uint8Array | undefined>>()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  const results = await Promise.all(
    checks.map(async (check) => {
      const proof = check.proof
      if (check.stale || !proof) return check
      const stamps = [...proof.settings, ...proof.tests, ...proof.sources]
      const drift = await Promise.all(
        stamps.map(async (stamp) => {
          const key = JSON.stringify([proof.directory, stamp.path])
          const pending = seen.get(key) ?? read(api, proof.directory, stamp.path, deadline)
          seen.set(key, pending)
          const data = await pending
          return data && stamp.hash === fingerprint(data) ? [] : [stamp.path]
        }),
      )
      const paths = drift.flat()
      if (paths.length) return { ...check, paths, stale: true }
      return check
    }),
  )
  return results
}

// Read local imports only. No module execution, arbitrary paths from logs, or transitive analysis.
function imports(path: string, text: string) {
  const modules = new Map<string, string[]>()
  const python = path.endsWith(".py")
  const pattern = python
    ? /^from ([\w.]+) import (?:\(([^)]+)\)|([^\n]+))/gm
    : /^import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/gm
  for (const match of text.matchAll(pattern)) {
    const names = (python ? (match[2] ?? match[3]) : match[1]).split(",").map((part) => part.trim())
    const module = python
      ? match[1].replaceAll(".", "/")
      : posix.join(posix.dirname(path), match[2]).replace(/\.[jt]sx?$/, "")
    if (!literal(module) || !module.split("/").every(safeLine)) continue
    const stem = posix.basename(path, ".py").replace(/^test_|_test$/g, "")
    const paths = python
      ? [module + ".py", "src/" + module + ".py", module + "/" + stem + ".py"]
      : [module + ".ts", module + ".tsx", module + ".js", module + ".jsx"]
    for (const name of names) {
      if (/^[a-zA-Z_$][\w$]*$/.test(name) && safeLine(name)) modules.set(name, paths)
    }
  }
  return modules
}

// This locates a direct assertion, not execution coverage. Dynamic tests and indirect calls abstain.
export function assertions(path: string, text: string, names: string[]) {
  const modules = imports(path, text)
  const python = path.endsWith(".py")
  const direct = python ? [] : directCases(text, names)
  const lines = text.split(/\r?\n/)
  const cases = lines.flatMap((line, index) => {
    const label = python
      ? /^\s*def (test\w+)\(/.exec(line)?.[1]
      : /^\s*(?:test|it)\(\s*(['"])([^'"\\]+)\1\s*,\s*(?:async\s*)?\(\s*\)\s*=>/.exec(line)?.[2]
    return label ? [{ label, index }] : []
  })
  return cases.flatMap(({ label, index }, n) => {
    if (cases.some((other) => other.index !== index && other.label === label)) return []
    const ids = names.filter((name) =>
      python
        ? name.startsWith(path + "::") && name.split("[")[0].endsWith("::" + label)
        : name === label || name.endsWith(" > " + label),
    )
    if (!ids.length || (!python && ids.length !== 1)) return []
    const found = new Map<
      string,
      { line: number; last: number; count: number; paths: string[]; flags: string[][]; results: string[] }
    >()
    const single = !python && /=>\s*(?:[^{]|\{.*\}\s*\)\s*;?\s*$)/.test(lines[index].replace(/=>\s+/g, "=>"))
    const end = Math.min(cases[n + 1]?.index ?? lines.length, index + (single ? 1 : 80))
    for (let i = index; i < end; i++) {
      const line = lines[i]
      if (i > index && (python ? /^\S/.test(line) : /^\s*\}\s*\)/.test(line))) break
      if (line.length > 2000 || /^\s*(?:\/\/|#|\*)/.test(line)) continue
      if (/\/\*|\*\/|^\s*(?:if|for|while|return)\b/.test(line)) break
      const body = i === index && !python ? line.slice(line.indexOf("=>") + 2) : line
      const pattern = python
        ? /^\s*assert\s+(?:(?:list|tuple|str)\()?(?:\w+\.)?(\w+)\(.*\).*?==\s*.+$/g
        : /(?:^|[;{])\s*(?:await\s+)?expect\(\s*(?:([\w$]+)\.)?([\w$]+)\([^;]*?\)\s*[^;]*?\)\s*\.(?:rejects\.)?to(?:Be|Equal|StrictEqual|Throw|BeUndefined|BeNull)\(/g
      for (const match of body.matchAll(pattern)) {
        const subject = python ? match[1] : match[2]
        const module = modules.get(match[1] ?? subject)
        if (!module || !safeLine(subject)) continue
        const seen = found.get(subject)
        const args = match[0].split("==")[0].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "")
        const values = Array.from(
          args.matchAll(/[({,]\s*(\w+)\s*[:=]\s*(true|false)\b/gi),
          (entry) => entry[1] + "=" + entry[2].toLowerCase(),
        ).filter(safeLine)
        const flags = seen?.flags ?? []
        flags.push(values)
        const results = seen?.results ?? []
        const field = /\)\.(\w+)\s*\)\s*\.to/.exec(match[0])?.[1]
        const expected = python
          ? /==\s*(.+)$/.exec(match[0])?.[1]
          : /^\s*([^()\n]{1,502})\s*\)/.exec(body.slice(match.index + match[0].length))?.[1]
        results.push(expected ? (scalar(field, expected) ?? "") : "")
        found.set(subject, {
          line: seen?.line ?? i + 1,
          last: i + 1,
          count: (seen?.count ?? 0) + 1,
          paths: module,
          flags,
          results,
        })
      }
    }
    return ids.flatMap((name) =>
      Array.from(found, ([subject, value]) => {
        const cases = direct.filter((item) => item.name === name && item.subject === subject)
        if (!cases.length) return { name, path, subject, ...value }
        const samples = cases.map(({ input, expected }) => ({
          input: hash(input),
          expected: hash(expected),
          marks: [...new Set((input + expected).split("").filter((char) => Object.values(marks).includes(char)))]
            .sort()
            .join(""),
        }))
        return { name, path, subject, ...value, samples, count: new Set(samples.map((sample) => sample.input)).size }
      }),
    )
  })
}
