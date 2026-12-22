import type { SessionMessageInfo } from "@opencode/client"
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
import { CheckDetails, resultTitle } from "./execution-summary-view"
import { compareProjectChecks, projectPlan, runProjectChecks, type Plan, type CheckOptions } from "./project-checks"
import type { CheckResult } from "./verification"

type Snapshot = { plan: Plan; before: CheckResult[]; boundary?: string }
type Session = {
  id: () => string
  directory: () => string | undefined
  busy: () => boolean
  messages: () => readonly SessionMessageInfo[]
}

function reportTitle(checks: CheckResult[]) {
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
  const [messageID, setMessageID] = createSignal<string>()
  const [problem, setProblem] = createSignal("")
  const reset = () => {
    active()?.abort()
    setActive(undefined)
    setProgress("")
    setSnapshot(undefined)
    setAfter(undefined)
    setMessageID(undefined)
    setProblem("")
  }
  onCleanup(reset)
  const identity = createMemo(() => JSON.stringify([session.id(), session.directory()]))
  createEffect(on(identity, reset, { defer: true }))
  const warn = (message: string) => toast.show({ variant: "warning", message })
  const run = async (
    input?: Plan | { workspace?: string; options: CheckOptions },
    previous?: Snapshot,
    target?: string,
  ) => {
    const plan = input && "signature" in input ? input : undefined
    const directory = session.directory()
    if (!directory || session.busy()) return warn("Wait until the session is idle.")
    if (active()) return warn("Verification is already running.")
    const controller = new AbortController()
    const signal = controller.signal
    setProblem("")
    setProgress("Discovering project checks…")
    setActive(controller)
    let timer: ReturnType<typeof setInterval> | undefined
    try {
      const current = await projectPlan(
        client.api,
        directory,
        AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        input?.workspace,
        input?.options,
      )
      if (signal.aborted) return
      if (!plan) {
        if (!current.commands.length) return warn(current.notices[0] ?? "No supported checks found in this directory.")
        const id = session.id()
        const lines = [
          current.directory,
          current.seconds + "s per check · /verify stop to cancel",
          "",
          ...current.commands,
          ...current.notices,
          "",
          "Run project code now and once after the next edited turn. Only approve a trusted project. For manual edits use /verify after.",
        ]
        dialog.replace(() => (
          <DialogConfirm
            title="Verify this project?"
            message={lines.join("\n")}
            label={{ confirm: "Run checks" }}
            onConfirm={() => {
              if (id === session.id() && directory === session.directory()) void run(current)
            }}
          />
        ))
        return
      }
      if (current.signature !== plan.signature) {
        setProblem("Project configuration changed. Run /verify new.")
        return
      }
      if (!previous) {
        setSnapshot(undefined)
        setAfter(undefined)
      }
      const phase = previous ? "After" : "Before"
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
      if (signal.aborted) return
      if (previous) {
        setMessageID(target)
        setAfter(compareProjectChecks(previous.before, results))
      } else setSnapshot({ plan, before: results, boundary: session.messages().at(-1)?.id })
    } catch (error) {
      if (signal.aborted) return
      setProblem("Verification incomplete. Run /verify new.")
      toast.error(error)
    } finally {
      clearInterval(timer)
      if (active() === controller) {
        setActive(undefined)
        setProgress("")
      }
    }
  }

  // Changes during a run make its baseline ambiguous. Cancel instead of reporting it as a clean measurement.
  createEffect(() => {
    if (!active() || !session.busy()) return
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
    if (executionSummary(changes).edited) void run(start.plan, start, changes.at(-1)?.id)
  })
  const show = () => {
    const start = snapshot()
    if (!start) return
    dialog.replace(() => <VerificationReport start={start} after={after()} />, undefined, { size: "large" })
  }
  const compare = () => {
    const start = snapshot()
    if (!start || after() || problem()) return warn("Start a new baseline with /verify new.")
    void run(start.plan, start)
  }
  const command = (input?: string) => {
    dialog.clear()
    const raw = input?.trim() ?? ""
    const timeout = /(?:^|\s)--timeout\s+(\d+)$/.exec(raw)
    const action = timeout ? raw.slice(0, timeout.index).trim() : raw
    const seconds = timeout ? Number(timeout[1]) : undefined
    if (action.includes("--timeout") || (seconds !== undefined && (seconds < 5 || seconds > 600)))
      return warn("Use /verify --timeout 5 to 600 (seconds).")
    if (action === "stop" || action === "clear") return reset()
    if (action === "after") return compare()
    if (action === "smart" || action.startsWith("smart ")) {
      const paths = action.split(/\s+/).slice(1)
      const messages = session.messages()
      const last = messages.findLastIndex((message) => message.type === "user")
      const sources = paths.length ? paths : executionSummary(messages.slice(Math.max(0, last))).files
      if (!sources.length) return warn("Specify a file, e.g. /verify smart src/parser.ts")
      return void run({ options: { sources, seconds } })
    }
    if (!action && !timeout && snapshot() && !problem()) return show()
    void run({ workspace: action && action !== "new" ? action : undefined, options: { seconds } })
  }
  const forMessage = (id: string) => (id === messageID() ? after() : undefined)
  return { progress, snapshot, after, problem, reset, command, show, compare, forMessage }
}

export function VerificationDock(props: { state: ReturnType<typeof useAutomaticVerification> }) {
  const theme = useTheme()
  const state = props.state
  const color = () => {
    if (state.problem()) return theme.text.feedback.warning.base
    if (state.progress()) return theme.text.base
    const checks = state.after() ?? state.snapshot()?.before ?? []
    if (checks.some((check) => check.outcome === "failed")) return theme.text.feedback.error.base
    if (checks.some((check) => check.outcome !== "passed" || check.targeted)) return theme.text.feedback.warning.base
    return theme.text.feedback.success.base
  }
  const label = () => {
    if (state.progress()) return state.progress()
    if (state.problem()) return state.problem()
    const results = state.after()
    if (results) return "After · " + reportTitle(results)
    return "Before · " + reportTitle(state.snapshot()?.before ?? [])
  }
  return (
    <Show when={state.progress() || state.problem() || state.snapshot()}>
      <box flexDirection="column" paddingLeft={2}>
        <text fg={color()} onMouseUp={state.show}>
          Verify · {state.snapshot()?.plan.workspace ? state.snapshot()?.plan.workspace + " · " : ""}
          {state.snapshot()?.plan.targets.length ? "Targeted · " : ""}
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
          </Show>
          <text fg={theme.text.muted} onMouseUp={state.reset}>
            {state.progress() ? "[Stop]" : "[Clear]"}
          </text>
        </box>
      </box>
    </Show>
  )
}

function VerificationReport(props: { start: Snapshot; after?: CheckResult[] }) {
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
              <b>{props.after ? resultTitle(props.after) : "Baseline · " + reportTitle(props.start.before)}</b>
            </text>
            <Show when={!props.after}>
              <text fg={theme.text.muted}>Waiting for edits. Use /verify after for manual changes.</text>
            </Show>
          </box>
          <CheckDetails
            items={props.after ?? props.start.before}
            before={props.after ? props.start.before : undefined}
            baseline={!props.after}
            report
          />
          <box flexDirection="column">
            <text fg={theme.text.muted}>
              <b>CHECK SCOPE</b>
            </text>
            <text fg={theme.text.base}>{props.start.plan.directory}</text>
            <For each={props.start.plan.commands}>{(command) => <text fg={theme.text.muted}>{command}</text>}</For>
          </box>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}
