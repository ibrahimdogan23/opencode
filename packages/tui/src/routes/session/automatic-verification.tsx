import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { useClient } from "../../context/client"
import { useConfig } from "../../config"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { useToast } from "../../ui/toast"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { executionSummary } from "./execution-summary"
import { CheckDetails, resultTitle, TestWarnings } from "./execution-summary-view"
import {
  compareProjectChecks,
  projectPlan,
  runProjectChecks,
  selectedTests,
  type Plan,
  type CheckOptions,
} from "./project-checks"
import { integrityWarnings, testEdits } from "./test-integrity"
import { currentEvidence } from "./test-evidence"
import { coverageGap, exampleSummary, fingerprint } from "./test-coverage"
import { addExample, candidate, failedExample, propose, testOutcome, type Proposal } from "./contrast-test"
import type { CheckResult } from "./verification"
import { checklist, reviewTask, taskSince, type Task, type TaskReview } from "./task-review"
import { RepairFeedback, ReviewDetails, ReviewTitle } from "./task-review-view"
import {
  autoBlock,
  autoDecision,
  canRepair,
  changedTests,
  recheck,
  sendRepair,
  validatePlan,
  type Repair,
} from "./task-repair"

type Mode = "checks" | "review" | "auto"
type Snapshot = { plan: Plan; before: CheckResult[]; boundary?: string; tests: Map<string, string>; mode: Mode }
type Session = {
  id: () => string
  model: () => SessionInfo["model"]
  directory: () => string | undefined
  busy: () => boolean
  messages: () => readonly SessionMessageInfo[]
}

function quota(error: unknown) {
  return (
    !!error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string" &&
    /free usage limit|rate limit|quota exceeded|too many requests/i.test(error.message)
  )
}

function reportTitle(checks: CheckResult[]) {
  const counts = checks.length === 1 && checks[0].totals
  if (counts)
    return [
      counts.passed + "/" + (counts.passed + counts.failed + counts.skipped) + " passed",
      counts.failed && counts.failed + " failed",
      counts.skipped && counts.skipped + " skipped",
    ]
      .filter(Boolean)
      .join(" · ")
  const passed = checks.filter((item) => item.outcome === "passed").length
  const failed = checks.filter((item) => item.outcome === "failed").length
  const unavailable = checks.filter((item) => item.outcome === "unavailable").length
  const missing = checks.length - passed - failed - unavailable
  return (
    [
      passed + " passed",
      failed && failed + " failed",
      unavailable && unavailable + " unavailable",
      missing && missing + " incomplete",
    ]
      .filter(Boolean)
      .join(" · ") + " (commands)"
  )
}

export function useAutomaticVerification(session: Session) {
  const config = useConfig()
  const generation = () => config.data.experimental?.["verification-test-generation"] === true
  const client = useClient()
  const toast = useToast()
  const dialog = useDialog()
  const [active, setActive] = createSignal<AbortController>()
  const [progress, setProgress] = createSignal("")
  const [snapshot, setSnapshot] = createSignal<Snapshot>()
  const [after, setAfter] = createSignal<CheckResult[]>()
  const [full, setFull] = createSignal<CheckResult[]>()
  const [edits, setEdits] = createSignal<string[]>([])
  const [added, setAdded] = createSignal<Pick<Proposal, "name" | "path" | "after">>()
  const warnings = createMemo(() => integrityWarnings(after() ?? [], edits()))
  const [runningFull, setRunningFull] = createSignal(false)
  const [messageID, setMessageID] = createSignal<string>()
  const [problem, setProblem] = createSignal("")
  const [task, setTask] = createSignal<Task>()
  const [review, setReview] = createSignal<TaskReview>()
  const [notice, setNotice] = createSignal("")
  const [reviewing, setReviewing] = createSignal(false)
  const [repairing, setRepairing] = createSignal(false)
  const [attempts, setAttempts] = createSignal<Repair[]>([])
  const feedback = createMemo(() => {
    const id = task()?.to
    if (!id || !attempts().length || review()?.local) return
    const message = session.messages().findLast((item) => item.id === id)
    if (message?.type === "user" && message.metadata?.verificationRepair === true) return message.text
  })
  const showFeedback = () => {
    const text = feedback()
    if (!text) return warn("No repair feedback for this comparison.")
    dialog.replace(() => <RepairFeedback text={text} />, undefined, { size: "large" })
  }
  const [earlier, setEarlier] = createSignal(new Map<string, { checks: CheckResult[]; review: TaskReview }>())
  const [fullPlan, setFullPlan] = createSignal<Plan>()
  const latest = () => session.messages().at(-1)?.id
  const [measured, setMeasured] = createSignal<string>()
  const current = () => !!after() && !problem() && !session.busy() && measured() === latest()
  const clearReview = () => {
    setAdded(undefined)
    setRepairing(false)
    setAttempts([])
    setEarlier(new Map())
    setFullPlan(undefined)
    setTask(undefined)
    setReview(undefined)
    setNotice("")
    setReviewing(false)
    setMeasured(undefined)
  }
  const reset = () => {
    clearReview()
    active()?.abort()
    setActive(undefined)
    setProgress("")
    setSnapshot(undefined)
    setAfter(undefined)
    setFull(undefined)
    setEdits([])
    setRunningFull(false)
    setMessageID(undefined)
    setProblem("")
  }
  const stop = () => {
    if (repairing()) {
      active()?.abort()
      setRepairing(false)
      setActive(undefined)
      setProgress("")
      setNotice("Repair stopped · no further attempts")
      return
    }
    if (!runningFull() && !reviewing()) return reset()
    active()?.abort()
    if (reviewing()) setNotice("AI review stopped. Checks retained.")
    setReviewing(false)
    setActive(undefined)
    setRunningFull(false)
    setProgress("")
  }
  onCleanup(reset)
  const identity = createMemo(() => JSON.stringify([session.id(), session.directory()]))
  createEffect(on(identity, reset, { defer: true }))
  const warn = (message: string) => toast.show({ variant: "warning", message })
  const example = () => {
    if (!generation()) return
    if (!current() || active() || added() || warnings().length || full()) return
    if (review() && review()?.title !== "Coverage limited") return
    return candidate(after() ?? [], review()?.gaps)
  }
  const checkAdded = async (start: Snapshot, results: CheckResult[], signal: AbortSignal) => {
    const test = added()
    if (!test) return
    const bytes = await client.api.file.read(
      { location: { directory: start.plan.directory }, path: test.path },
      { signal },
    )
    if (fingerprint(bytes) !== test.after || testOutcome(results, test.name, test.path) === "unknown")
      throw new Error("Approved test changed or missing. Run /verify new.")
  }
  const applyTest = async (start: Snapshot, previous: CheckResult[], proposal: Proposal) => {
    if (!example() || snapshot() !== start || after() !== previous) return warn("Results changed. Run /verify new.")
    const controller = new AbortController()
    setActive(controller)
    const signal = controller.signal
    const directory = session.directory()
    const prior = review()
    setProgress("Checking the approved test file…")
    try {
      if (!directory) return
      await validatePlan(client.api, directory, start.plan, signal)
      if (!generation() || !current() || signal.aborted) return
      await addExample(client.api, start.plan.directory, proposal, signal)
      if (signal.aborted) return
      setAdded({ name: proposal.name, path: proposal.path, after: proposal.after })
      setReview(undefined)
      setNotice("")
      const measured = await recheck(
        client.api,
        directory,
        { ...start, before: previous },
        undefined,
        signal,
        (command) => setProgress("Testing the new example · " + command),
      )
      await checkAdded(start, measured.after, signal)
      if (!current() || signal.aborted) return
      const changes = changedTests(start.plan, start.tests, measured.tests, edits()).filter(
        (warning) => warning !== "Test file modified · " + proposal.path,
      )
      setEdits(integrityWarnings(measured.after, changes))
      const next = measured.after.map((item) => ({ ...item, comparison: undefined }))
      setSnapshot({ ...start, tests: measured.tests, before: next })
      setAfter(next)
      const outcome = testOutcome(next, proposal.name, proposal.path)
      if (outcome === "failed" && prior && !warnings().length) setReview(failedExample(prior, next, proposal))
      setNotice(
        outcome === "failed" ? "New test failed · " + proposal.name : "New test passed · review the expanded suite",
      )
    } catch (error) {
      if (!signal.aborted) {
        setReview(undefined)
        setProblem(
          error instanceof Error && error.message.includes("Nothing written")
            ? error.message
            : "Test update incomplete. Check " + proposal.path + " and run /verify new.",
        )
      }
    } finally {
      if (active() === controller) {
        setActive(undefined)
        setProgress("")
      }
    }
  }
  const askTest = async (custom?: string) => {
    if (!generation()) return warn("Test generation is off. Enable Suggest a test in Experiments.")
    const group = example()
    const start = snapshot()
    const previous = after()
    if (!group || !start || !previous) return warn("No eligible example. Review the current test scope first.")
    try {
      const bytes = await client.api.file.read(
        { location: { directory: start.plan.directory }, path: group.path },
        { signal: AbortSignal.timeout(5000) },
      )
      if (!generation() || snapshot() !== start || after() !== previous || !current() || active()) return
      const proposal = propose(group, bytes, custom)
      dialog.replace(
        () => (
          <DialogConfirm
            title="Add this test and run checks?"
            message={[
              "Confirm the expected value. This example is a suggestion.",
              "Append to " + proposal.path,
              proposal.code,
              "Run " + start.plan.commands.join(", "),
              "The test stays in your project. Agent repair needs separate approval.",
            ].join("\n")}
            label={{ confirm: "Add and run" }}
            onConfirm={() => void applyTest(start, previous, proposal)}
          />
        ),
        undefined,
        { size: "large" },
      )
    } catch (error) {
      warn(
        error instanceof SyntaxError
          ? 'Use /verify add ["input","expected"]'
          : error instanceof Error
            ? error.message
            : "Cannot preview test.",
      )
    }
  }
  const evaluate = async (goal: Task, controller: AbortController) => {
    const model = session.model()
    setTask(goal)
    setReview(undefined)
    setNotice("")
    setReviewing(true)
    setProgress("Reviewing task requirements…")
    try {
      const directory = session.directory()
      if (!directory || !model || !current())
        return setNotice("Review unavailable. Check the model and start a fresh comparison.")
      const start = snapshot()
      if (start) await checkAdded(start, after() ?? [], controller.signal)
      const result = await reviewTask(
        client.api,
        {
          sessionID: session.id(),
          directory,
          model,
          task: goal,
          checks: [...(after() ?? []), ...(full() ?? [])],
          warnings: warnings(),
        },
        AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
      )
      if (!controller.signal.aborted && current()) setReview(result)
    } catch (error) {
      if (!controller.signal.aborted)
        setNotice(
          quota(error)
            ? "AI review unavailable · model limit reached. Local checks retained."
            : "AI review unavailable or invalid. Checks retained · /verify review",
        )
    } finally {
      if (active() === controller) {
        setReviewing(false)
        setActive(undefined)
        setProgress("")
      }
    }
  }
  const askReview = (text?: string) => {
    if (!current() || active()) return warn("Complete a fresh /verify comparison first.")
    const goal = text ? { ...task(), text, end: latest() } : task()
    if (!goal) return warn("Provide the task with /verify review <task>.")
    const start = snapshot()
    dialog.replace(() => (
      <DialogConfirm
        title="Review task with AI?"
        message={
          "Send the task, session diff, checks, test names, assertion locations and example counts to " +
          (session.model()?.id ?? "the selected model") +
          ". One read-only review uses model quota.\n\n" +
          goal.text.slice(0, 220)
        }
        label={{ confirm: "Review" }}
        onConfirm={() => {
          if (active() || !current() || start !== snapshot()) return
          const controller = new AbortController()
          setActive(controller)
          void evaluate(goal, controller)
        }}
      />
    ))
  }
  const eligible = () => {
    const result = review()
    return !!result && result.title !== "Coverage limited" && !!task() && current() && !active() && canRepair(result)
  }
  const fix = async (start: Snapshot, goal: Task, before: TaskReview, automatic = false) => {
    const directory = session.directory()
    const model = session.model()
    if (automatic) {
      const block = autoBlock(before)
      if (block) {
        if (block !== "Verified in tests") setNotice("Auto stopped · " + block)
        return
      }
    }
    if (!directory || !model || !eligible() || snapshot() !== start || review() !== before || task() !== goal) return
    const controller = new AbortController()
    const signal = controller.signal
    setActive(controller)
    setRepairing(true)
    setNotice("")
    setProgress("Checking repair scope…")
    try {
      let prior = before
      let original = goal
      for (let attempt = 1; attempt <= (automatic ? 2 : 1); attempt++) {
        await validatePlan(client.api, directory, start.plan, signal)
        const fullScope = fullPlan()
        if (fullScope) await validatePlan(client.api, directory, fullScope, signal)
        await checkAdded(start, after() ?? [], signal)
        const checked = await currentEvidence(client.api, combined(), signal)
        if (checked.some((check) => check.stale)) {
          setReview(undefined)
          setProblem("Files changed after checks. Run /verify new.")
          return
        }
        if (!current() || signal.aborted) return
        setProgress(
          automatic
            ? "Auto repair " + attempt + "/2 · waiting for agent…"
            : "Waiting for the agent to repair the task…",
        )
        const result = await sendRepair(
          client.api,
          session,
          original,
          prior,
          AbortSignal.any([signal, AbortSignal.timeout(180000)]),
        )
        if (signal.aborted) return
        if (typeof result === "string") {
          setNotice(
            result === "unchanged"
              ? "No changes made · repair stopped"
              : result === "other"
                ? "New request · repair stopped"
                : "Repair interrupted · start a new comparison",
          )
          return
        }
        if (session.busy() || latest() !== result.end) return setNotice("Session changed · repair stopped")
        const next = { ...original, to: result.id, end: result.end, from: original.from ?? result.id }
        setProgress("Rechecking repair…")
        const measured = await recheck(client.api, directory, start, fullPlan(), signal, (command) =>
          setProgress("Rechecking · " + command),
        )
        if (signal.aborted || session.busy() || latest() !== result.end) return
        await checkAdded(start, measured.after, signal)
        const changes = [...new Set([...edits(), ...result.edits])]
        const id = messageID()
        if (id) setEarlier((items) => new Map(items).set(id, { checks: combined(), review: prior }))
        setEdits(changedTests(start.plan, start.tests, measured.tests, changes))
        setReview(undefined)
        setTask(next)
        setFull(measured.full)
        setAfter(measured.after)
        setMeasured(result.end)
        setMessageID(result.target)
        setProgress("Reviewing repair…")
        const updated = await reviewTask(
          client.api,
          {
            sessionID: session.id(),
            directory,
            model,
            task: next,
            checks: [...measured.after, ...(measured.full ?? [])],
            warnings: warnings(),
            fixed: before.requirements.map((item) => item.requirement),
          },
          AbortSignal.any([signal, AbortSignal.timeout(60000)]),
        )
        if (signal.aborted || !current()) return
        setReview(updated)
        const entry = { before: prior, after: updated }
        setAttempts((items) => [...items, entry])
        if (!automatic) {
          setNotice("Repair reviewed · " + prior.title + " → " + updated.title)
          return
        }
        const reason = autoDecision(entry, attempt)
        if (reason) {
          setNotice(
            reason === "Verified in tests"
              ? "Auto complete · " + attempt + "/2 repairs used"
              : "Auto stopped · " + attempt + "/2 repairs used · " + reason,
          )
          return
        }
        prior = updated
        original = next
      }
    } catch (error) {
      if (signal.aborted) return
      setNotice(
        quota(error)
          ? "Model limit reached · no further attempts"
          : error instanceof Error && error.message.endsWith("Run /verify new.")
            ? error.message
            : "Repair or review incomplete · no further attempts",
      )
    } finally {
      if (active() === controller) {
        setRepairing(false)
        setActive(undefined)
        setProgress("")
      }
    }
  }
  const askFix = (automatic = false) => {
    const start = snapshot()
    const goal = task()
    const result = review()
    if (!start || !goal || !result || !eligible()) return warn("Review a current, actionable task first.")
    if (automatic && autoBlock(result)) return warn("Auto unavailable · " + autoBlock(result))
    dialog.replace(
      () => (
        <DialogConfirm
          title={automatic ? "Allow up to two repairs?" : "Fix with agent?"}
          message={[
            "The current agent can edit with existing permissions.",
            automatic
              ? "Up to two repairs with checks and AI review. Uses model quota. /verify stop to cancel."
              : "One repair, checks and AI review. Uses model quota.",
            ...start.plan.commands,
            ...(fullPlan()?.commands ?? []),
            goal.text.slice(0, 180),
            ...(result.gaps.length ? [result.gaps[0]] : []),
            result.next.slice(0, 180),
          ].join("\n")}
          label={{ confirm: automatic ? "Auto fix" : "Fix once" }}
          onConfirm={() => void fix(start, goal, result, automatic)}
        />
      ),
      undefined,
      { size: "large" },
    )
  }
  const run = async (
    input?: Plan | { workspace?: string; options: CheckOptions },
    previous?: Snapshot,
    target?: string,
    changes: string[] = [],
    mode: Mode = "checks",
  ) => {
    const plan = input && "signature" in input ? input : undefined
    const standalone = !!input?.options.full
    const original = snapshot()
    const directory = session.directory()
    if (!directory || session.busy()) return warn("Wait until the session is idle.")
    if (active()) return warn("Verification is already running.")
    const controller = new AbortController()
    const signal = controller.signal
    setProblem("")
    setRunningFull(standalone)
    setProgress("Discovering project checks…")
    setActive(controller)
    let timer: ReturnType<typeof setInterval> | undefined
    try {
      const discovery = AbortSignal.any([signal, AbortSignal.timeout(30000)])
      const options = !plan && mode !== "checks" ? { ...input?.options, namedTests: true } : input?.options
      const current = await projectPlan(client.api, directory, discovery, input?.workspace, options)
      if (signal.aborted) return
      if (!plan) {
        if (!current.commands.length)
          return warn(
            standalone
              ? "No test commands found."
              : (current.notices[0] ?? "No supported checks found in this directory."),
          )
        const id = session.id()
        const lines = [
          current.directory,
          current.seconds + "s per check · /verify stop to cancel",
          "",
          ...current.commands,
          ...(current.commands.some((command) => /^(?:bun (?:run )?test|python -m pytest)/.test(command))
            ? ["Inspect test assertions and fingerprint local imports for changes."]
            : []),
          ...current.notices,
          ...(current.targets.length ? current.reasons.slice(0, 2) : []),
          ...(current.reasons.length > 2 ? ["More matches in Details."] : []),
          ...(mode !== "checks"
            ? [
                "AI review · send task, diff, checks, test names, example counts and assertion locations to the session model. Uses model quota.",
              ]
            : []),
          ...(mode === "auto"
            ? ["Auto fix · repair confirmed failures up to twice. Recheck after each repair. Keep tests unchanged."]
            : []),
          "",
          standalone
            ? "Run once on the current code. No full baseline. Only approve a trusted project."
            : "Run project code now and once after the next edited turn. Only approve a trusted project. For manual edits use /verify after.",
        ]
        dialog.replace(() => (
          <DialogConfirm
            title={
              standalone ? "Run full tests?" : mode === "auto" ? "Enable automatic repairs?" : "Verify this project?"
            }
            message={lines.join("\n")}
            label={{ confirm: standalone ? "Run full tests" : mode === "auto" ? "Allow auto fix" : "Run checks" }}
            onConfirm={() => {
              if (id === session.id() && directory === session.directory() && original === snapshot())
                void run(current, undefined, undefined, [], mode)
            }}
          />
        ))
        return
      }
      if (current.signature !== plan.signature) {
        const changed = current.targets.join() !== plan.targets.join()
        const message = changed
          ? "Test selection changed. Run /verify new."
          : "Project configuration changed. Run /verify new."
        if (standalone) return warn(message)
        setProblem(message)
        return
      }
      if (!previous && !standalone) {
        clearReview()
        setSnapshot(undefined)
        setAfter(undefined)
        setFull(undefined)
        setEdits([])
        setMessageID(undefined)
      }
      const tests = await selectedTests(client.api, plan, discovery)
      if (signal.aborted) return
      if (standalone) {
        setFull(undefined)
        setFullPlan(undefined)
        setReview(undefined)
        setNotice("")
      }
      const phase = standalone ? "Full tests" : previous ? "After" : "Before"
      const results = await runProjectChecks(
        client.api,
        plan,
        signal,
        (command, index) => {
          clearInterval(timer)
          const start = Date.now()
          const update = () => {
            if (!signal.aborted)
              setProgress(
                phase +
                  " " +
                  index +
                  "/" +
                  plan.commands.length +
                  " · " +
                  Math.floor((Date.now() - start) / 1000) +
                  "/" +
                  plan.seconds +
                  "s · " +
                  command,
              )
          }
          update()
          timer = setInterval(update, 1000)
        },
        previous?.before,
      )
      clearInterval(timer)
      if (signal.aborted) return
      if (standalone) {
        setFull(results)
        setFullPlan(plan)
        return
      }
      if (previous) {
        setEdits(changedTests(plan, previous.tests, tests, changes))
        setMessageID(target)
        setMeasured(latest())
        setAfter(compareProjectChecks(previous.before, results))
        const goal = taskSince(session.messages(), previous.boundary)
        setTask(goal)
        if (previous.mode !== "checks") {
          if (!goal) return setNotice("No task text found · /verify review <task>")
          await evaluate(goal, controller)
          const assessed = review()
          const last = session.messages().at(-1)
          if (previous.mode === "auto" && assessed && !signal.aborted) {
            if (!target || last?.type !== "idle" || last.outcome !== "succeeded")
              return setNotice("Auto stopped · no completed agent edit")
            await fix(previous, goal, assessed, true)
          }
        }
      } else setSnapshot({ plan, before: results, boundary: latest(), tests, mode })
    } catch (error) {
      if (signal.aborted) return
      if (!standalone) setProblem("Verification incomplete. Run /verify new.")
      toast.error(error)
    } finally {
      clearInterval(timer)
      if (active() === controller) {
        setRunningFull(false)
        setActive(undefined)
        setProgress("")
      }
    }
  }

  // Changes during a run make its baseline ambiguous. Cancel instead of reporting it as a clean measurement.
  createEffect(() => {
    if (!active() || !session.busy() || repairing()) return
    reset()
    setProblem("Session started during checks. Run /verify new.")
  })
  createEffect(() => {
    const start = snapshot()
    if (!start || active() || after() || problem() || session.busy()) return
    const messages = session.messages()
    if (messages.at(-1)?.type !== "idle" || messages.at(-1)?.id === start.boundary) return
    const index = start.boundary ? messages.findIndex((item) => item.id === start.boundary) : -1
    if (start.boundary && index < 0) return
    const changes = messages.slice(index + 1).filter((item) => item.type === "assistant")
    const summary = executionSummary(changes)
    if (summary.edited || changes.some((step) => step.snapshot?.files?.length))
      void run(start.plan, start, changes.at(-1)?.id, testEdits(summary.details))
  })
  const canRunFull = () => !!snapshot()?.plan.targets.length && current() && !active()
  const runFull = (seconds?: number) => {
    const start = snapshot()
    if (!start || !canRunFull()) return warn("Finish a targeted comparison with /verify smart first.")
    dialog.clear()
    void run({ workspace: start.plan.workspace, options: { full: true, seconds: seconds ?? start.plan.seconds } })
  }
  const showChanges = () => {
    const patches = review()?.evidence.patches
    if (!current() || !patches?.length) return warn("No reviewed changes for this comparison.")
    const text = patches
      .map((patch) => patch.file + (patch.partial ? " · partial" : "") + "\n" + patch.patch)
      .join("\n\n")
    dialog.replace(() => <RepairFeedback text={text} changes />, undefined, { size: "large" })
  }
  const pending = createMemo(() => {
    const goal = task()
    if (!goal || review() || !current()) return []
    try {
      return checklist(goal.text) ?? []
    } catch {
      return []
    }
  })
  const show = () => {
    const start = snapshot()
    if (!start) return
    const checks = combined()
    const result = review()
    if (result && current() && !active()) {
      const invalidate = () => {
        if (snapshot() !== start || review() !== result || !current() || active()) return
        setReview(undefined)
        setNotice("")
        setProblem("Files changed or unavailable · run /verify new")
        setAfter((items) => items?.map((item) => ({ ...item, stale: true })))
        setFull((items) => items?.map((item) => ({ ...item, stale: true })))
      }
      void currentEvidence(client.api, checks, AbortSignal.timeout(8000)).then((items) => {
        if (items.some((item) => item.stale)) invalidate()
      }, invalidate)
    }
    dialog.replace(
      () => (
        <VerificationReport
          start={start}
          after={after()}
          warnings={warnings()}
          review={review()}
          pending={pending()}
          attempts={attempts()}
          fix={eligible() ? askFix : undefined}
          full={full()}
          runFull={canRunFull() ? runFull : undefined}
        />
      ),
      undefined,
      { size: "large" },
    )
  }
  const compare = () => {
    const start = snapshot()
    if (!start || after() || problem()) return warn("Start a new baseline with /verify new.")
    void run(start.plan, start)
  }
  const command = (input?: string) => {
    dialog.clear()
    const value = input?.trim() ?? ""
    if (value === "fix") return askFix()
    if (value === "changes") return showChanges()
    if (value === "add" || value.startsWith("add ")) return void askTest(value.slice(3).trim() || undefined)
    if (value === "feedback") return showFeedback()
    if (value === "auto") return askFix(true)
    if (repairing() && value !== "stop" && value !== "clear") return warn("Repair in progress · /verify stop")
    if (value === "review" || value.startsWith("review ")) return askReview(value.slice(6).trim())
    const modes = value.split(/\s+/).filter((item) => item === "--review" || item === "--auto")
    if (modes.length > 1) return warn("Choose either --review or --auto.")
    const mode: Mode = modes[0] === "--auto" ? "auto" : modes[0] === "--review" ? "review" : "checks"
    const raw = value.replace(/(?:^|\s)--(?:review|auto)(?=\s|$)/, "").trim()
    const timeout = /(?:^|\s)--timeout\s+(\d+)$/.exec(raw)
    const action = timeout ? raw.slice(0, timeout.index).trim() : raw
    const seconds = timeout ? Number(timeout[1]) : undefined
    if (action.includes("--timeout") || (seconds !== undefined && (seconds < 5 || seconds > 600)))
      return warn("Use /verify --timeout 5 to 600 (seconds).")
    if (action === "stop") return stop()
    if (action === "clear") return reset()
    if (action === "full") return runFull(seconds)
    if (action === "after") return compare()
    if (action === "smart" || action.startsWith("smart ")) {
      const paths = action.split(/\s+/).slice(1)
      const messages = session.messages()
      const last = messages.findLastIndex((message) => message.type === "user")
      const sources = paths.length ? paths : executionSummary(messages.slice(Math.max(0, last))).files
      if (!sources.length) return warn("Specify a file, e.g. /verify smart src/parser.ts")
      return void run({ options: { sources, seconds } }, undefined, undefined, [], mode)
    }
    if (mode === "checks" && !action && !timeout && snapshot() && !problem()) return show()
    void run(
      { workspace: action && action !== "new" ? action : undefined, options: { seconds } },
      undefined,
      undefined,
      [],
      mode,
    )
  }
  const combined = createMemo(() => [...(after() ?? []), ...(full() ?? [])])
  const forMessage = (id: string) => (id === messageID() ? combined() : earlier().get(id)?.checks)
  return {
    progress,
    snapshot,
    after,
    full,
    warnings,
    problem,
    stop,
    command,
    show,
    showChanges,
    pending,
    compare,
    forMessage,
    runFull,
    canRunFull,
    review,
    notice,
    askReview,
    askFix,
    example,
    askTest,
    added,
    feedback,
    showFeedback,
    canAuto: () => {
      const result = review()
      return result && !autoBlock(result)
    },
    eligible,
    current,
    reviewForMessage: (id: string) => (id === messageID() ? review() : earlier().get(id)?.review),
  }
}

export function VerificationDock(props: { state: ReturnType<typeof useAutomaticVerification> }) {
  const theme = useTheme()
  const state = props.state
  const firstFailure = () => state.snapshot()?.before.flatMap((run) => run.failuresByName ?? [])[0]
  const localGap = () =>
    (state.after() ?? state.snapshot()?.before ?? [])
      .flatMap((run) => run.examples ?? [])
      .map(coverageGap)
      .find(Boolean)
  const color = () => {
    if (state.problem()) return theme.text.feedback.warning.base
    if (state.progress()) return theme.text.base
    const checks = [...(state.after() ?? state.snapshot()?.before ?? []), ...(state.full() ?? [])]
    if (checks.some((check) => check.outcome === "failed")) return theme.text.feedback.error.base
    if (
      (state.review() && state.review()?.title !== "Verified in tests") ||
      localGap() ||
      checks.some((run) => run.deselected || run.incomplete)
    )
      return theme.text.feedback.warning.base
    if (
      state.warnings().length ||
      checks.some((check) => check.outcome !== "passed" || (check.targeted && !state.full()?.some((run) => run.full)))
    )
      return theme.text.feedback.warning.base
    return theme.text.feedback.success.base
  }
  const label = () => {
    if (state.progress()) return state.progress()
    if (state.problem()) return state.problem()
    if (state.review()?.evidence.runs.some((item) => item.outcome === "outdated"))
      return "Files changed after checks · /verify new"
    const results = state.after()
    const incomplete = results?.find((item) => item.incomplete)
    if (incomplete && results) return "After · " + reportTitle(results) + " · " + incomplete.incomplete
    if (results?.length === 1 && results[0].totals && results[0].comparison?.priorTotals) {
      const prior = results[0].comparison.priorTotals
      return (
        "Tests · " + prior.passed + "/" + (prior.passed + prior.failed + prior.skipped) + " → " + reportTitle(results)
      )
    }
    const added = state.added()
    if (results && added) {
      const suite = results.find((item) => item.examples?.some((group) => group.tests.includes(added.name)))
      if (suite) {
        const rest = results.filter((item) => item !== suite).map((item) => item.kind + " " + item.outcome)
        return ["Expanded suite", reportTitle([suite]), ...rest].join(" · ")
      }
    }
    if (results) return "After · " + reportTitle(results)
    const before = state.snapshot()?.before ?? []
    return "Before · " + (before.length === 1 && before[0].totals ? "Tests " : "") + reportTitle(before)
  }
  return (
    <Show when={state.progress() || state.problem() || state.snapshot()}>
      <box flexDirection="column" paddingLeft={2}>
        <text fg={color()} onMouseUp={state.show}>
          Verify · {state.snapshot()?.plan.workspace ? state.snapshot()?.plan.workspace + " · " : ""}
          {state.snapshot()?.plan.targets.length || state.snapshot()?.plan.filtered ? "Targeted · " : ""}
          {!state.after() && state.snapshot()?.mode === "auto"
            ? "Auto fix armed · "
            : !state.after() && state.snapshot()?.mode === "review"
              ? "AI review armed · "
              : ""}
          {label()}
        </text>
        <Show when={!state.after() && !state.progress() && !state.problem() && state.snapshot()}>
          <text fg={theme.text.muted}>
            {firstFailure() ? "Failed · " + firstFailure() + " · " : ""}
            Send your task below. Checks rerun after edits.
          </text>
        </Show>
        <Show when={!state.progress() && state.current() && !state.review() && state.pending().length}>
          <text fg={theme.text.feedback.warning.base} onMouseUp={state.show}>
            Task not reviewed · {state.pending().length} requirements unchecked
          </text>
        </Show>
        <Show
          when={
            !state.progress() &&
            state.current() &&
            !state.review() &&
            !state.pending().length &&
            !state.notice() &&
            !localGap()
          }
        >
          <text fg={theme.text.muted}>Checks only · Task requirements not reviewed</text>
        </Show>
        <Show when={!state.progress() && !state.problem() && !state.review() && localGap()}>
          {(gap) => (
            <text fg={theme.text.feedback.warning.base} onMouseUp={state.show}>
              Coverage · {gap()}
            </text>
          )}
        </Show>
        <Show when={!state.progress() && !state.review() && state.after()}>
          {(results) => (
            <For each={results().filter((item) => item.comparison?.regression)}>
              {(item) => (
                <text fg={theme.text.feedback.error.base}>
                  New failure · {item.comparison?.names?.added[0] ?? item.command}
                  <Show
                    when={
                      item.comparison?.failed &&
                      item.comparison.failed.before !== item.comparison.failed.after &&
                      item.comparison.failed
                    }
                  >
                    {(counts) => " · " + counts().before + " → " + counts().after + " failed"}
                  </Show>
                </text>
              )}
            </For>
          )}
        </Show>
        <Show
          when={
            !state.progress() &&
            !state.problem() &&
            (state.after() ?? state.snapshot()?.before)?.find((run) => run.deselected)
          }
        >
          {(run) => (
            <text fg={theme.text.feedback.warning.base}>Selected tests only · {run().deselected} deselected</text>
          )}
        </Show>
        <Show when={!state.progress() && state.warnings().length}>
          <text fg={theme.text.feedback.warning.base}>
            {state.warnings()[0]}
            {state.warnings().length > 1 ? " · +" + (state.warnings().length - 1) + " more" : ""}
          </text>
        </Show>
        <Show when={!state.progress() && state.full()}>
          {(results) => (
            <text fg={color()} onMouseUp={state.show}>
              {results().every((item) => item.full) ? "Full tests" : "Filtered tests"} · {reportTitle(results())} ·
              current code only
            </text>
          )}
        </Show>
        <Show when={!state.progress() && state.after() && !state.current() && !state.problem()}>
          <text fg={theme.text.feedback.warning.base}>Earlier result · /verify new</text>
        </Show>
        <Show when={!state.progress() && state.current() && state.review()}>
          {(review) => <ReviewTitle review={review()} />}
        </Show>
        <Show
          when={!state.progress() && state.notice() && (state.current() || !state.notice().startsWith("Auto complete"))}
        >
          <text fg={state.notice().startsWith("Auto complete") ? theme.text.feedback.success.base : theme.text.muted}>
            {state.notice()}
          </text>
        </Show>
        <box flexDirection="row" gap={2} flexWrap="wrap">
          <Show when={state.snapshot() && !state.progress()}>
            <text fg={theme.text.action.primary.focused} onMouseUp={state.show}>
              {state.example() || (state.review() && state.review()?.title !== "Verified in tests")
                ? "[Show evidence]"
                : "[Details]"}
            </text>
            <Show when={state.example()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={() => void state.askTest()}>
                [Add test]
              </text>
            </Show>
            <Show when={state.current() && state.review()?.evidence.patches.length}>
              <text fg={theme.text.action.primary.focused} onMouseUp={state.showChanges}>
                [Review changes]
              </text>
            </Show>
            <Show when={state.feedback()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={state.showFeedback}>
                [Show feedback]
              </text>
            </Show>
            <Show when={!state.after() && !state.problem()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={state.compare}>
                [Run after]
              </text>
            </Show>
            <Show when={state.canRunFull()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={() => state.runFull()}>
                [Run full tests]
              </text>
            </Show>
            <Show when={state.current() && !state.review()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={() => state.askReview()}>
                [AI review]
              </text>
            </Show>
            <Show when={state.eligible() && !state.example()}>
              <text fg={theme.text.action.primary.focused} onMouseUp={() => state.askFix()}>
                [Fix with agent]
              </text>
              <Show when={state.canAuto()}>
                <text fg={theme.text.action.primary.focused} onMouseUp={() => state.askFix(true)}>
                  [Auto fix]
                </text>
              </Show>
            </Show>
          </Show>
          <text fg={theme.text.muted} onMouseUp={state.stop}>
            {state.progress() ? "[Stop]" : "[Clear]"}
          </text>
        </box>
      </box>
    </Show>
  )
}

function VerificationReport(props: {
  pending: string[]
  start: Snapshot
  attempts: Repair[]
  fix?: () => void
  review?: TaskReview
  after?: CheckResult[]
  warnings: string[]
  full?: CheckResult[]
  runFull?: () => void
}) {
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  let scroll: ScrollBoxRenderable | undefined
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", title: "Scroll up", group: "Verification", run: () => scroll?.scrollBy(-1) },
      { bind: "down", title: "Scroll down", group: "Verification", run: () => scroll?.scrollBy(1) },
    ],
  }))
  return (
    <DialogLayout header={<DialogHeader title="Project verification" />}>
      <scrollbox
        ref={(value) => {
          scroll = value
        }}
        height={Math.max(5, Math.min(24, dimensions().height - 10))}
      >
        <box gap={1} flexDirection="column">
          <box flexDirection="column">
            <text fg={theme.text.base}>
              <b>
                {props.after
                  ? resultTitle([...props.after, ...(props.full ?? [])], false, 0, props.warnings.length)
                  : "Baseline · " + reportTitle(props.start.before)}
              </b>
            </text>
            <Show when={!props.after}>
              <text fg={theme.text.muted}>Esc to send a task. Use /verify after for manual changes.</text>
            </Show>
          </box>
          <TestWarnings warnings={props.warnings} />
          <Show when={props.pending.length}>
            <box flexDirection="column">
              <text fg={theme.text.muted}>
                <b>TASK REQUIREMENTS · NOT REVIEWED</b>
              </text>
              <For each={props.pending}>
                {(line) => <text fg={theme.text.feedback.warning.base}>Unchecked · {line}</text>}
              </For>
            </box>
          </Show>
          <Show when={!props.review}>
            <For each={(props.after ?? props.start.before).flatMap((check) => check.examples ?? [])}>
              {(group) => (
                <text fg={coverageGap(group) ? theme.text.feedback.warning.base : theme.text.base}>
                  {group.path} · {coverageGap(group) ?? exampleSummary(group)}
                </text>
              )}
            </For>
          </Show>
          <For each={props.attempts}>
            {(item, index) => (
              <box flexDirection="column">
                <text fg={theme.text.base}>
                  Repair {index() + 1} · {item.before.title} → {item.after.title}
                </text>
                <For each={item.after.requirements}>
                  {(criterion, i) => (
                    <text fg={theme.text.muted}>
                      {criterion.requirement} · {item.before.requirements[i()].status} → {criterion.status}
                    </text>
                  )}
                </For>
              </box>
            )}
          </For>
          <Show when={props.fix}>
            <text fg={theme.text.action.primary.focused} onMouseUp={() => props.fix?.()}>
              [Fix with agent] /verify fix
            </text>
          </Show>
          <Show when={props.review}>{(review) => <ReviewDetails review={review()} />}</Show>
          <CheckDetails
            items={props.after ?? props.start.before}
            before={props.after ? props.start.before : undefined}
            baseline={!props.after}
            fullShown={props.full?.every((item) => item.full)}
            report
          />
          <Show when={props.full}>
            {(results) => (
              <CheckDetails
                items={results()}
                report
                source={
                  results().every((item) => item.full)
                    ? "Full tests · current code only"
                    : "Filtered tests · current code only"
                }
              />
            )}
          </Show>
          <Show when={props.runFull}>
            <text fg={theme.text.action.primary.focused} onMouseUp={() => props.runFull?.()}>
              [Run full tests] /verify full
            </text>
          </Show>
          <Show when={props.start.plan.reasons.length}>
            <box flexDirection="column">
              <text fg={theme.text.muted}>
                <b>WHY THESE TESTS</b>
              </text>
              <For each={props.start.plan.reasons}>{(reason) => <text fg={theme.text.base}>{reason}</text>}</For>
            </box>
          </Show>
          <box flexDirection="column">
            <text fg={theme.text.muted}>
              <b>CHECK SCOPE</b>
            </text>
            <text fg={theme.text.base}>{props.start.plan.directory}</text>
            <For each={props.start.plan.commands}>{(command) => <text fg={theme.text.muted}>{command}</text>}</For>
            <For each={props.full}>
              {(item) => (
                <text fg={theme.text.muted}>
                  {item.full ? "Full" : "Filtered"} · {item.command}
                </text>
              )}
            </For>
          </box>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}
