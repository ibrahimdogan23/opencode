import type { OpenCodeClient } from "@opencode/client"
import { safeLine } from "./check-output"
import { literal } from "./related-tests"
import { coverageGap, directCases, fingerprint, type Examples } from "./test-coverage"
import { reviewEvidence, type TaskReview } from "./task-review"
import type { CheckResult } from "./verification"

export function candidate(checks: CheckResult[], gaps?: string[]) {
  if (checks.some((check) => check.stale || check.timedOut || check.outcome !== "passed")) return
  return checks
    .flatMap((check) => check.examples ?? [])
    .find((group) => {
      const gap = coverageGap(group)
      return gap && (!gaps || gaps.includes(gap))
    })
}

// Suggest a contrasting example from the tests, never from the implementation under test.
export function propose(group: Examples[number], bytes: Uint8Array, custom?: string) {
  const path = group.path
  if (
    !literal(path) ||
    !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ||
    !/^[a-zA-Z_$][\w$]*$/.test(group.subject) ||
    bytes.length > 64000
  )
    throw new Error("Choose a small, project-local Bun test file.")
  const before = fingerprint(bytes)
  if (group.digest && group.digest !== before) throw new Error("Test file changed since checks. Run /verify new.")
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const cases = directCases(source, group.tests).filter((item) => item.subject === group.subject)
  const first = cases[0]
  if (
    !first ||
    !coverageGap(group) ||
    new Set(cases.map((item) => item.input)).size !== group.inputs ||
    !group.tests.every((name) => cases.some((item) => item.name === name)) ||
    !cases.every((item) => item.expected === first.expected && item.runner === first.runner)
  )
    throw new Error("Test examples changed. Run /verify new.")
  const name = group.subject + " preserves a different value"
  if (source.includes(name)) throw new Error("This test already exists. Run /verify new.")
  const email = /^[\w.+-]+@[\w.-]+$/.test(first.expected)
  if (!custom && !email && !/^[a-zA-Z][a-zA-Z0-9]*$/.test(first.expected))
    throw new Error('Use /verify add ["input","expected"] for structured values.')
  const sample = email ? "MiXeD42@example.org" : "MiXeD42"
  const lower = cases.every((item) => item.input.trim().toLowerCase() === item.expected)
  const upper = cases.every((item) => item.input.trim().toUpperCase() === item.expected)
  const trim = cases.every((item) => item.input.trim() === item.expected)
  const newlineOnly = cases.every((item) => item.input.replace(/\r?\n$/, "") === item.expected)
  const pair: unknown = custom
    ? JSON.parse(custom)
    : newlineOnly
      ? [sample + "\n", sample]
      : trim
        ? ["  " + sample + "  ", sample]
        : lower
          ? [sample, sample.toLowerCase()]
          : upper
            ? [sample, sample.toUpperCase()]
            : undefined
  if (
    !Array.isArray(pair) ||
    pair.length !== 2 ||
    !pair.every(
      (s: unknown) =>
        typeof s === "string" && s.length <= 80 && safeLine(custom ? s : s.trim()) && !/['"\\\u2028\u2029\x60]/.test(s),
    ) ||
    cases.some((item) => item.input === pair[0] || item.expected === pair[1])
  )
    throw new Error('Supply a different example with /verify add ["input","expected"]')
  const code =
    first.runner +
    '("' +
    name +
    '", () => expect(' +
    group.subject +
    "(" +
    JSON.stringify(pair[0]) +
    ")).toBe(" +
    JSON.stringify(pair[1]) +
    "))"
  const newline = source.includes("\r\n") ? "\r\n" : "\n"
  const extra = new TextEncoder().encode((source.endsWith("\n") ? "" : newline) + code + newline)
  if (bytes.length + extra.length > 64000) throw new Error("Test file too large for a checked edit.")
  const payload = new Uint8Array(bytes.length + extra.length)
  payload.set(bytes)
  payload.set(extra, bytes.length)
  return { path, name, code, payload, before, after: fingerprint(payload) }
}

export type Proposal = ReturnType<typeof propose>

export async function addExample(api: OpenCodeClient, directory: string, proposal: Proposal, signal: AbortSignal) {
  const file = { location: { directory }, path: proposal.path }
  const bytes = await api.file.read(file, { signal })
  signal.throwIfAborted()
  if (fingerprint(bytes) !== proposal.before) throw new Error("Test changed during preview. Nothing written.")
  await api.experimental.file.write({ ...file, payload: proposal.payload }, { signal })
  const saved = await api.file.read(file, { signal })
  if (fingerprint(saved) !== proposal.after) throw new Error("Could not verify the saved test. Inspect the file.")
}

export function testOutcome(checks: CheckResult[], name: string, path: string) {
  const seen = checks.filter(
    (check) =>
      !check.stale &&
      !check.timedOut &&
      check.examples?.some((g) => g.path === path && g.tests.includes(name) && g.outputs > 1),
  )
  if (seen.some((check) => check.outcome === "failed" && check.failuresByName?.includes(name))) return "failed"
  if (seen.some((check) => check.outcome === "passed" && check.passesByName?.includes(name))) return "passed"
  return "unknown"
}

// Only an observed failure can reopen repair. Do not fabricate a successful AI review.
export function failedExample(review: TaskReview, checks: CheckResult[], proposal: Proposal): TaskReview {
  const evidence = reviewEvidence(checks, [], [])
  const run = evidence.runs.find(
    (item) =>
      item.failed?.includes(proposal.name) &&
      item.examples?.some((group) => group.path === proposal.path && group.tests.includes(proposal.name)),
  )
  if (!run || testOutcome(checks, proposal.name, proposal.path) !== "failed")
    throw new Error("Missing failure evidence.")
  return {
    local: true,
    title: "Task checks failed",
    gaps: [],
    evidence: { ...evidence, patches: review.evidence.patches, partial: review.evidence.partial },
    requirements: review.requirements.map((item) =>
      item.status !== "unverified" || !item.evidence.includes(run.id)
        ? item
        : {
            ...item,
            status: "unverified",
            evidence: [run.id],
            reason: "New test failed · " + proposal.name,
          },
    ),
    next: "Fix the implementation. Keep the approved test unchanged in " + proposal.path + ".",
  }
}
