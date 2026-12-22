import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { useClient } from "../../context/client"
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
import type { CheckResult } from "./verification"
import { reviewTask, taskSince, type Task, type TaskReview } from "./task-review"
import { ReviewDetails, ReviewTitle } from "./task-review-view"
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

function reportTitle(checks: CheckResult[]) {
  const counts = checks.length === 1 && checks[0].full && checks[0].totals
  if (counts)
    return [
      counts.passed + " passed",
      counts.failed && counts.failed + " failed",
      counts.skipped && counts.skipped + " skipped",
    ]
      .filter(Boolean)
      .join(" · ")
  const passed = checks.filter((item) => item.outcome === "passed").length
  const failed = checks.filter((item) => item.outcome === "failed").length
  const unavailable = checks.filter((item) => item.outcome === "unavailable").length
  const missing = checks.length - passed - failed - unavailable
  return [
    passed + " passed",
    failed && failed + " failed",
    unavailable && unavailable + " unavailable",
    missing && missing + " incomplete",
  ]
    .filter(Boolean)
    .join(" · ")
}

export function useAutomaticVerification(session: Session) {
  const client = useClient()
  const toast = useToast()
  const dialog = useDialog()
  const [active, setActive] = createSignal<AbortController>()
  const [progress, setProgress] = createSignal("")
  const [snapshot, setSnapshot] = createSignal<Snapshot>()
  const [after, setAfter] = createSignal<CheckResult[]>()
  const [full, setFull] = createSignal<CheckResult[]>()
  const [edits, setEdits] = createSignal<string[]>([])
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
  const [earlier, setEarlier] = createSignal(new Map<string, { checks: CheckResult[]; review: TaskReview }>())
  const [fullPlan, setFullPlan] = createSignal<Plan>()
  const latest = () => session.messages().at(-1)?.id
  const [measured, setMeasured] = createSignal<string>()
  const current = () => !!after() && !problem() && !session.busy() && measured() === latest()
  const clearReview = () => {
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
    } catch {
      if (!controller.signal.aborted) setNotice("AI review unavailable or invalid. Checks retained · /verify review")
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
          "Send the task, session diff and check evidence to " +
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
    return !!result && !!task() && current() && !active() && canRepair(result)
  }
  const fix = async (start: Snapshot, goal: Task, before: TaskReview, automatic = false) => {
    const directory = session.directory()
    const model = session.model()
    if (automatic) {
      const block = autoBlock(before)
      if (block) {
        if (block !== "Task verified") setNotice("Auto stopped · " + block)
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
            reason === "Task verified"
              ? "Auto complete · " + attempt + "/2 repairs used"
              : "Auto stopped · " + attempt + "/2 · " + reason,
          )
          return
        }
        prior = updated
        original = next
      }
    } catch (error) {
      if (signal.aborted) return
      setNotice(
        error instanceof Error && error.message === "Checks changed. Run /verify new."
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
    dialog.replace(() => (
      <DialogConfirm
        title={automatic ? "Allow up to two repairs?" : "Fix with agent?"}
        message={[
          "Send structured feedback to the current agent. It can edit files using its existing permissions.",
          automatic
            ? "At most two repairs. Each reruns checks and AI review. Uses model quota. /verify stop to cancel."
            : "One repair, the same checks and a new AI review. Uses model quota.",
          ...start.plan.commands,
          ...(fullPlan()?.commands ?? []),
          "",
          goal.text.slice(0, 180),
          result.next.slice(0, 180),
        ].join("\n")}
        label={{ confirm: automatic ? "Auto fix" : "Fix once" }}
        onConfirm={() => void fix(start, goal, result, automatic)}
      />
    ))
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
      const current = await projectPlan(client.api, directory, discovery, input?.workspace, input?.options)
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
          ...current.notices,
          ...(current.targets.length ? current.reasons.slice(0, 2) : []),
          ...(current.reasons.length > 2 ? ["More matches in Details."] : []),
          ...(mode !== "checks"
            ? ["AI review · send the task, diff and checks to the session model after edits. Uses model quota."]
            : []),
          ...(mode === "auto"
            ? ["Auto fix · allow the agent to edit files up to twice, rerunning these checks and AI review each time."]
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
      const results = await runProjectChecks(client.api, plan, signal, (command, index) => {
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
      })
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
  const show = () => {
    const start = snapshot()
    if (!start) return
    dialog.replace(
      () => (
        <VerificationReport
          start={start}
          after={after()}
          warnings={warnings()}
          review={review()}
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
    compare,
    forMessage,
    runFull,
    canRunFull,
    review,
    notice,
    askReview,
    askFix,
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
  const color = () => {
    if (state.problem()) return theme.text.feedback.warning.base
    if (state.progress()) return theme.text.base
    const checks = [...(state.after() ?? state.snapshot()?.before ?? []), ...(state.full() ?? [])]
    if (checks.some((check) => check.outcome === "failed")) return theme.text.feedback.error.base
    if (
      state.warnings().length ||
      checks.some((check) => check.outcome !== "passed" || (check.targeted && !state.full()))
    )
      return theme.text.feedback.warning.base
    return theme.text.feedback.success.base
  }
  const label = () => {
    if (state.progress()) return state.progress()
    if (state.problem()) return state.problem()
    const results = state.after()
    if (results && state.review() && results.length === 1 && results[0].totals) {
      const counts = results[0].totals
      return (
        "After · " + counts.passed + " tests passed · " + counts.failed + " failed · " + counts.skipped + " skipped"
      )
    }
    if (results) return "After · " + reportTitle(results)
    return "Before · " + reportTitle(state.snapshot()?.before ?? [])
  }
  return (
    <Show when={state.progress() || state.problem() || state.snapshot()}>
      <box flexDirection="column" paddingLeft={2}>
        <text fg={color()} onMouseUp={state.show}>
          Verify · {state.snapshot()?.plan.workspace ? state.snapshot()?.plan.workspace + " · " : ""}
          {state.snapshot()?.plan.targets.length ? "Targeted · " : ""}
          {!state.after() && state.snapshot()?.mode === "auto"
            ? "Auto fix armed · "
            : !state.after() && state.snapshot()?.mode === "review"
              ? "AI review armed · "
              : ""}
          {label()}
        </text>
        <Show when={!state.progress() && state.after()}>
          {(results) => (
            <For each={results().filter((item) => item.comparison?.regression)}>
              {(item) => (
                <text fg={theme.text.feedback.error.base}>
                  New failure · {item.command}
                  <Show when={item.comparison?.failed}>
                    {(counts) => " · " + counts().before + " → " + counts().after + " failed"}
                  </Show>
                </text>
              )}
            </For>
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
              Full tests · {reportTitle(results())} · current code only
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
              [Details]
            </text>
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
            <Show when={state.eligible()}>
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
              <text fg={theme.text.muted}>Waiting for edits. Use /verify after for manual changes.</text>
            </Show>
          </box>
          <TestWarnings warnings={props.warnings} />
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
            fullShown={!!props.full}
            report
          />
          <Show when={props.full}>
            {(results) => <CheckDetails items={results()} report source="Full tests · current code only" />}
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
            <For each={props.full}>{(item) => <text fg={theme.text.muted}>Full · {item.command}</text>}</For>
          </box>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}
