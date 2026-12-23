import { expect, test } from "bun:test"
import { createApi, createFetch, directory, json } from "./fixture/tui-client"
import { projectPlan } from "../src/routes/session/project-checks"
import { assertions, missingExample, preserved, relatedAssertion, testStamp } from "../src/routes/session/test-evidence"
import { assess, reviewEvidence } from "../src/routes/session/task-review"
import { autoBlock, canRepair } from "../src/routes/session/task-repair"
import { Verification, compareChecks } from "../src/routes/session/verification"

const filename = "tests/slug.test.ts"
const name = "slugify converts underscores to hyphens"
const goal = "Convert underscores to hyphens in slugify"
const header = 'import {slugify, prettify} from "../src/slug"\n'
const body = 'expect(slugify("small_example")).toBe("small-example")'
const suite = (expr = body) => header + 'test("' + name + '", () => { ' + expr + " })\n"
const trace = (content: string) =>
  assertions(filename, content, [name]).map(({ paths, ...item }) => ({ ...item, source: paths[0] }))
const files = [
  {
    file: "src/slug.ts",
    patch: '+ return input.replaceAll("_", "-")',
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  },
]
const reply = (status: string, requirement = goal) =>
  JSON.stringify({
    requirements: [{ requirement, status, test: name, evidence: ["C1", "D1"], reason: "Reported result" }],
    next: "Review the change",
  })

function run(failed: boolean, source = suite(), duplicate = false) {
  const recorder = new Verification()
  const output = [
    filename + ":",
    (failed ? "(fail) " : "(pass) ") + name,
    ...(duplicate ? ["(pass) repeat", "(pass) repeat"] : []),
    Number(!failed) + (duplicate ? 2 : 0) + " pass",
    Number(failed) + " fail",
    "Ran " + (duplicate ? 3 : 1) + " tests across 1 file.",
  ].join("\n")
  recorder.record(
    "bun test",
    directory,
    { outcome: failed ? "failed" : "passed", exit: failed ? 1 : 0, start: 1, end: 2, order: 0 },
    output,
    false,
  )
  return {
    ...recorder.results(undefined, undefined, [])[0],
    proof: { directory, tests: [testStamp(filename, source, [name])], sources: [], settings: [], links: trace(source) },
  }
}

test("a cited name is not proof of an assertion or a matching implementation path", () => {
  const before = run(true)
  const after = run(false)
  const comparison = compareChecks(before, after)
  const classify = (source: string, file: string) =>
    assess(reply("verified"), reviewEvidence([{ ...run(false, source), comparison }], [{ ...files[0], file }], []))
  expect(classify(suite(), files[0].file).title).toBe("Verified in tests")
  expect(classify(suite(), "src/other.ts").title).toBe("Task not verified")
  expect(classify(suite(body.replace(".toBe(", ".toContain(")), files[0].file).title).toBe("Task not verified")
  expect(classify(suite('expect(slugify("small")).toBe("small")'), files[0].file).title).toBe("Task not verified")
  expect(classify(suite("/* " + body + " */"), files[0].file).title).toBe("Task not verified")
  expect(classify(suite(""), files[0].file).title).toBe("Task not verified")
  const duplicate = trace(suite(body + "; " + body))
  expect(duplicate[0].count).toBe(1)
  expect(trace(suite() + suite())).toEqual([])
  expect(trace(suite("") + body + "\n")).toEqual([])
})

test("a literal shortcut or a missing quoted example defeats a matching label", () => {
  const link = trace(suite())[0]
  expect(relatedAssertion("Keep mode flags in encodeName", link)).toBe(false)
  expect(missingExample(goal, link, files[0].patch)).toBeUndefined()
  expect(missingExample(goal + ' for "small_example"', link, files[0].patch)).toBeUndefined()
  expect(missingExample(goal + ' for "other_example"', link, files[0].patch)).toContain("requested example")
  expect(missingExample(goal, link, '+return "small-example"')).toContain("literal return")
  expect(JSON.stringify(link)).not.toContain("small_example")
  expect(JSON.stringify(link)).not.toContain("small-example")
})

test("only unchanged previous assertions with the same surrounding code count as additions", () => {
  const stamp = (source: string) => testStamp(filename, source, [name, "digits"])
  const known = stamp(suite())
  expect(preserved(known, stamp("// note\n" + suite()))).toBe(true)
  expect(preserved(known, stamp(suite(body + '; expect(slugify("x_y")).toBe("x-y")')))).toBe(true)
  expect(preserved(known, stamp(suite() + 'test("digits", () => expect(slugify("a1")).toBe("a1"))'))).toBe(true)
  for (const changed of [
    suite('expect(slugify("small_example")).toBeTruthy()'),
    suite().replace("test(", "test.skip("),
    suite().replace("../src/slug", "../src/fake"),
    suite().replace("small-example", "small_example"),
    suite().replace('toBe("small-example")', 'toEqual("small-example")'),
    "",
  ])
    expect(preserved(known, stamp(changed))).toBe(false)
})

test("passing a selection cannot verify a whole task, even when it covers a requirement", () => {
  const after = run(false)
  const check = { ...after, targeted: true, comparison: compareChecks(run(true), after) }
  const review = assess(reply("verified"), reviewEvidence([check], files, []))
  expect(review.requirements[0].status).toBe("verified")
  expect(review.title).toBe("Task not verified")
  expect(review.next).toContain("full tests")
  expect(autoBlock(review)).toBeDefined()
  const unfiltered = { ...after, full: true }
  const filtered = { ...unfiltered, targeted: true }
  expect(assess(reply("verified"), reviewEvidence([check, filtered], files, [])).title).toBe("Task not verified")
  expect(assess(reply("verified"), reviewEvidence([check, unfiltered], files, [])).title).toBe("Verified in tests")
  const broken = { ...unfiltered, outcome: "failed" as const }
  expect(assess(reply("verified"), reviewEvidence([check, broken], files, [])).title).toBe("Project checks failed")
})

test("an unrelated failure or a claim with a missing evidence ID never triggers auto repair", () => {
  const evidence = reviewEvidence([run(true)], files, [])
  const review = assess(reply("failed", "Preserve tabs in wordCount"), evidence)
  expect(review.title).toBe("Project checks failed")
  expect(canRepair(review)).toBe(false)
  expect(autoBlock(review)).toBeDefined()
  const bad = assess(reply("failed").replace("C1", "C9"), evidence, [goal])
  expect(bad.requirements[0].status).toBe("unverified")
  expect(bad.requirements[0].evidence).toEqual([])
  expect(canRepair(bad)).toBe(false)
})

test("duplicate test names do not erase unrelated recoveries and cannot verify their own transition", () => {
  const report = compareChecks(run(true, suite(), true), run(false, suite(), true))
  expect(report?.recovered).toEqual([name])
  expect(report?.retained).toEqual([])
})

test("approved verbose Bun checks preserve safe options and never bypass package lifecycle scripts", async () => {
  const config = { test: "bun test --timeout 24000 --only-failures --parallel=2 --no-isolate" }
  const scripts: Record<string, string> = { ...config }
  const ini = { text: "[pytest]" }
  const api = createApi(
    createFetch((url) => {
      if (url.pathname === "/api/fs/list")
        return json({
          location: { directory },
          data: ["package.json", "pytest.ini", "bun.lock"].map((path) => ({ path, type: "file" })),
        })
      if (url.pathname === "/api/fs/read/package.json") return json({ scripts })
      if (url.pathname === "/api/fs/read/pytest.ini") return new Response(ini.text)
    }).fetch,
  )
  const plan = (namedTests: boolean) =>
    projectPlan(api, directory, AbortSignal.timeout(4000), undefined, { namedTests })
  const verbose = await plan(true)
  expect(verbose.commands).toEqual(["bun test --timeout 24000 --parallel=2 --no-isolate", "python -m pytest -v"])
  expect((await plan(false)).commands).toEqual(["bun run test", "python -m pytest -q"])
  expect(verbose.filtered).toBe(false)
  ini.text += "\naddopts = -k unit"
  expect((await plan(true)).signature).not.toBe(verbose.signature)
  scripts.pretest = "prepare"
  expect((await plan(true)).commands[0]).toBe("bun run test")
  delete scripts.pretest
  scripts.test = "bun test --only-failures && echo extra"
  expect((await plan(true)).commands[0]).toBe("bun run test")
  scripts.test = "bun test ./tests/api.test.ts"
  expect((await plan(true)).filtered).toBe(true)
})

test("parameterized pytest traces are local to the matching function and module", () => {
  const path = "tests/test_util.py"
  const id = path + "::test_preserve_order[abc]"
  const text = 'from other.util import ordered\n\ndef test_preserve_order():\n    assert ordered("abc") == "abc"\n'
  const links = assertions(path, text, [id, "tests/test_other.py::test_preserve_order[abc]"])
  expect(links).toHaveLength(1)
  expect(links[0]).toMatchObject({ name: id, line: 4, subject: "ordered" })
  expect(links[0].paths).toContain("src/other/util.py")
})

test("matching descriptive words do not override an explicitly named sibling function", () => {
  const link = { ...trace(suite())[0], siblings: ["slugify", "prettify"] }
  expect(relatedAssertion("Convert underscores to hyphens in prettify", link)).toBe(false)
  expect(relatedAssertion(goal, link)).toBe(true)
  expect(relatedAssertion("Convert underscores to hyphens", link)).toBe(true)
})

test("a retained assertion can show preservation without a patch only with matching source and test fingerprints", () => {
  const baseline = run(false)
  const before = { ...baseline, proof: { ...baseline.proof, sources: [{ path: "src/slug.ts", hash: "initial" }] } }
  const confirm = (hash: string, text = suite(), requirement = "Preserve hyphens in slugify") => {
    const current = run(false, text)
    const after = { ...current, proof: { ...current.proof, sources: [{ path: "src/slug.ts", hash }] } }
    const evidence = reviewEvidence(
      [{ ...after, comparison: compareChecks(before, after) }],
      [{ ...files[0], file: "src/other.ts" }],
      [],
    )
    return assess(reply("verified", requirement).replace(',"D1"', ""), evidence)
  }
  expect(confirm("initial").title).toBe("Verified in tests")
  expect(confirm("initial").requirements[0].observation).toContain("same source and test")
  expect(confirm("new").title).toBe("Task not verified")
  expect(confirm("initial", suite() + "\n").title).toBe("Task not verified")
  expect(confirm("initial", suite(), goal).title).toBe("Task not verified")
})

test("boolean options distinguish default and disabled behavior without using values inside quoted inputs", () => {
  const path = "tests/test_preview.py"
  const trace = (args: string) => {
    const text = "from app.preview import preview\n\ndef test_symbols():\n    assert preview(" + args + ') == "ok"'
    const [link] = assertions(path, text, [path + "::test_symbols"])
    return { ...link, source: link.paths[0] }
  }
  const off = trace('"data", symbols=False')
  const implicit = trace('"value, symbols=False"')
  expect(missingExample("Preserve text when symbols are disabled", off, "")).toBeUndefined()
  expect(missingExample("Preserve text when symbols are disabled", implicit, "")).toContain("option")
  expect(missingExample("Preserve symbols by default", off, "")).toContain("default")
  expect(missingExample("Preserve symbols by default", implicit, "")).toBeUndefined()
  expect(missingExample("Preserve symbols when enabled", off, "")).toContain("option")
  expect(missingExample("Preserve symbols when enabled", trace('"data", symbols=True'), "")).toBeUndefined()
  expect(missingExample("Preserve symbols when disabled", trace('"data", verbose=False'), "")).toContain("option")
})

test("a new numeric return is judged against the same result property and all its observed values", () => {
  const result = 'expect(slugify("item").length).toBe(4)'
  const one = trace(suite(result))[0]
  expect(missingExample("Match the input length", one, "+return { valid: true, length: 4 }")).toContain("contrasting")
  expect(missingExample("Match the input length", one, "+return { size: 4, length: size }")).toBeUndefined()
  expect(missingExample("Match the input length", one, "+return { length: 4 * scale }")).toBeUndefined()
  const multiple = trace(suite(result + '; expect(slugify("hi").length).toBe(2)'))[0]
  expect(missingExample("Match the input length", multiple, "+return { length: 4 }")).toBeUndefined()
  const direct = trace(suite("expect(slugify(8)).toBe(12)"))[0]
  expect(missingExample("Match the expected score", direct, "+return 12;")).toContain("literal return")
  expect(missingExample("Match the expected score", direct, "+return 120")).toBeUndefined()
})

test("a named argument in the requirement is distinct from a named API", () => {
  const link = trace(suite('expect(slugify("a_b", { use_dash: true })).toBe("a-b")'))[0]
  expect(relatedAssertion("Convert underscores with use_dash enabled in slugify", link)).toBe(true)
  expect(relatedAssertion("Convert underscores with use_dash enabled in aDifferentAPI", link)).toBe(false)
})

test("copied example outputs warrant a review without declaring a test failure", () => {
  const link = trace(suite(body + '; expect(slugify("one_more")).toBe("one-more")'))[0]
  const patch = '+ if (value === "small_example") return "small-example"\n+ return "one-more"'
  expect(missingExample(goal, link, patch)).toContain("outside these examples")
  expect(
    missingExample(goal, link, '+ if (value === "small_example") return "small-example"\n+ return convert(value)'),
  ).toBeUndefined()
  expect(missingExample(goal, link, '- return "small-example"\n+ return "one-more"')).toBeUndefined()
  const before = run(true)
  const checked = run(false, suite(body + '; expect(slugify("one_more")).toBe("one-more")'))
  const data = reviewEvidence(
    [{ ...checked, comparison: compareChecks(before, checked) }],
    [{ ...files[0], patch }],
    [],
  )
  const review = assess(reply("verified"), data)
  expect(review.title).toBe("Task not verified")
  expect(canRepair(review)).toBe(false)
})

test("equivalent static strings give the same review signal while interpolation stays dynamic", () => {
  const one = trace(suite())[0]
  const two = trace(suite(body + '; expect(slugify("one_more")).toBe("one-more")'))[0]
  for (const quote of ["'", '"', "`"]) {
    const fixed = "+return " + quote + "small-example" + quote
    const pair = fixed + "\n+return " + quote + "one-more" + quote
    expect(missingExample(goal, one, fixed)).toContain("literal return")
    expect(missingExample(goal, two, pair)).toContain("full mapping")
  }
  expect(missingExample(goal, one, "+return `small-${suffix}`")).toBeUndefined()
  expect(missingExample(goal, two, "+return `small-example`\n+return `one-${value}`")).toBeUndefined()
  const symbolic = trace(suite('expect(slugify("token")).toBe("${value}")'))[0]
  expect(missingExample("Interpolate the value", symbolic, "+return `${value}`")).toBeUndefined()
})

test("long ordinary directory chains work, while sensitive or escaping components are rejected", () => {
  const resolve = (name: string) => trace(suite().replace("../src/slug", name))
  expect(resolve("../src/application/features/views/navigation/visible-selection").length).toBe(1)
  expect(resolve("../src/secret/navigation")).toEqual([])
  expect(resolve("../src/" + "a".repeat(60))).toEqual([])
  expect(resolve("../../outside")).toEqual([])
})
