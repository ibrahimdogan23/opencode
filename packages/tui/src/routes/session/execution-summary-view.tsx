import type { SessionMessageInfo } from "@opencode/client"
import { createMemo, createSignal, For, Show } from "solid-js"
import { usePromptRef } from "../../context/prompt"
import { emptyPrompt } from "../../prompt/history"
import { useToast } from "../../ui/toast"
import { type CheckResult, verificationLabel } from "./verification"
import { useTheme } from "../../context/theme"
import { stringWidth } from "../../util/string-width"
import { shortPath } from "./change-summary"
import { executionSummary } from "./execution-summary"

const labels = { added: "Added", deleted: "Deleted", modified: "Modified", written: "Written" }

function score(outcome: string, totals: CheckResult["totals"]) {
  return totals && totals.passed + totals.failed ? totals.passed + "/" + (totals.passed + totals.failed) : outcome
}

export function ResultTable(props: { items: CheckResult[]; before?: CheckResult[] }) {
  const theme = useTheme()
  const prior = (item: CheckResult) => {
    const check = props.before?.find((other) => other.command === item.command)
    if (check) return check.timedOut ? "timeout" : score(check.outcome, check.totals)
    return item.comparison ? score(item.comparison.before, item.comparison.priorTotals) : "—"
  }
  return (
    <box flexDirection="column">
      <text fg={theme.text.muted}>{"Check".padEnd(12) + "Before".padEnd(13) + "After"}</text>
      <For each={props.items}>
        {(item) => (
          <text fg={theme.text.base}>
            {item.kind.padEnd(12) + prior(item).padEnd(13)}
            <span
              style={{
                fg: item.stale
                  ? theme.text.feedback.warning.base
                  : item.outcome === "failed"
                    ? theme.text.feedback.error.base
                    : item.outcome === "passed"
                      ? theme.text.feedback.success.base
                      : theme.text.feedback.warning.base,
              }}
            >
              {item.stale ? "stale" : item.timedOut ? "timeout" : score(item.outcome, item.totals)}
            </span>
          </text>
        )}
      </For>
      <Show when={props.items.some((item) => item.totals)}>
        <text fg={theme.text.muted}>Tests shown as passed / run</text>
      </Show>
      <Show when={props.items.some((item) => item.targeted)}>
        <text fg={theme.text.feedback.warning.base}>Targeted tests only · full suite unchecked</text>
      </Show>
    </box>
  )
}

export function ExecutionSummary(props: {
  steps: readonly SessionMessageInfo[]
  width: number
  projectChecks?: CheckResult[]
}) {
  const theme = useTheme()
  const [expanded, setExpanded] = createSignal(false)
  const summary = createMemo(() => executionSummary(props.steps))
  const title = createMemo(() => {
    const { files, edited, checks } = summary()
    if (files.length) return files.length + (files.length === 1 ? " file changed" : " files changed")
    if (edited) return "Files changed"
    return checks.length ? "Checks" : "Tool calls"
  })
  const checks = createMemo(() => [...summary().checks, ...(props.projectChecks ?? [])])
  const unverified = () => summary().unverified && !props.projectChecks?.some((check) => check.kind === "Tests")
  const status = () => verificationLabel(checks(), unverified(), summary().issues.length)
  const failed = () => checks().some((item) => item.outcome === "failed" && !item.stale)
  const ordered = createMemo(() => summary().checks.toSorted((a, b) => priority(a) - priority(b)))
  const report = createMemo(() => props.projectChecks ?? ordered())
  const focus = createMemo(() => {
    const item = checks().find((check) => check.comparison?.regression && !check.stale)
    if (item) return "New failure · " + (item.comparison?.names?.added[0] ?? item.diagnostic ?? item.kind)
    if (unverified()) return "No test run detected · /verify to check"
    const failure = checks().find((check) => !check.stale && check.outcome === "failed")
    if (failure) return failure.diagnostic ?? "Review failed check · " + failure.command
    if (checks().some((check) => check.timedOut)) return "Timed out · try /verify smart"
    if (checks().some((check) => check.stale)) return "Edited after checks · run again"
    if (checks().some((check) => check.targeted)) return "Targeted tests only · full suite unchecked"
    return ""
  })
  const stats = createMemo(() => {
    const lines = summary().total
    if (!lines) return ""
    const text = "  +" + lines.additions + " −" + lines.deletions
    return title().length + text.length + status().length + 8 <= props.width ? text : ""
  })
  const hint = createMemo(() => {
    const files = summary().details
    if (expanded() || files.length !== 1) return ""
    const text = " · " + [shortPath(files[0].path), ...files[0].symbols].join(" ")
    return title().length + stats().length + status().length + stringWidth(text) + 8 <= props.width ? text : ""
  })
  const color = () =>
    failed()
      ? theme.text.feedback.error.base
      : unverified() || summary().issues.length || checks().some((item) => item.stale || item.outcome !== "passed")
        ? theme.text.feedback.warning.base
        : checks().length
          ? theme.text.feedback.success.base
          : theme.text.muted
  return (
    <Show when={summary().edited || summary().attention || summary().checks.length}>
      <box paddingLeft={3} flexDirection="column">
        <text fg={theme.text.base} onMouseUp={() => setExpanded(!expanded())}>
          {expanded() ? "− " : "+ "}
          {title()}
          {stats()}
          {hint()}
          <span style={{ fg: color() }}>{" · " + status()}</span>
        </text>
        <Show when={!expanded() && focus()}>
          <text fg={color()} onMouseUp={() => setExpanded(true)}>
            {focus()}
          </text>
        </Show>
        <Show when={expanded()}>
          <Show when={report().some((item) => item.comparison) || report().length > 1}>
            <ResultTable items={report()} />
          </Show>
          <Show when={unverified()}>
            <text fg={theme.text.feedback.warning.base}>The agent reported passing tests.</text>
            <text fg={theme.text.base}>No test run detected. Run tests to verify.</text>
          </Show>
          <Show when={props.projectChecks}>
            {(results) => (
              <box flexDirection="column">
                <text fg={theme.text.base}>Project checks</text>
                <For each={results()}>{(item) => <CheckRow item={item} report />}</For>
                <Show when={ordered().length}>
                  <text fg={theme.text.base}>Agent checks</text>
                </Show>
              </box>
            )}
          </Show>
          <For each={ordered()}>{(item) => <CheckRow item={item} />}</For>
          <For each={summary().issues}>
            {(issue) => <text fg={theme.text.feedback.warning.base}>Review tool log · {issue}</text>}
          </For>
          <Show when={summary().edited && !checks().length && !unverified()}>
            <text fg={theme.text.muted}>No verification command detected.</text>
          </Show>
          <Show when={summary().details.length}>
            <text fg={theme.text.base}>
              {summary().details.some((file) => file.edits > 1) ? "Changes · cumulative edits" : "Changes"}
            </text>
            <For each={summary().details}>
              {(file) => (
                <box flexDirection="column">
                  <text fg={theme.text.base}>
                    <span style={{ fg: theme.text.muted }}>{labels[file.status]} </span>
                    {shortPath(file.path)}
                    <Show when={file.lines}>
                      {(lines) => (
                        <>
                          <span style={{ fg: theme.text.feedback.success.base }}> +{lines().additions}</span>
                          <span style={{ fg: theme.text.feedback.error.base }}> −{lines().deletions}</span>
                        </>
                      )}
                    </Show>
                  </text>
                  <Show when={file.symbols.length || file.edits > 1}>
                    <text fg={theme.text.muted}>
                      {" "}
                      {[file.symbols.join(", "), file.edits > 1 && file.edits + " edits"].filter(Boolean).join(" · ")}
                    </text>
                  </Show>
                </box>
              )}
            </For>
          </Show>
        </Show>
      </box>
    </Show>
  )
}

function priority(item: CheckResult) {
  if (item.stale) return 2
  if (item.outcome === "failed") return 0
  if (item.outcome === "passed") return 3
  return 1
}

export function CheckRow(props: { item: CheckResult; report?: boolean }) {
  const theme = useTheme()
  const [open, setOpen] = createSignal(false)
  const prompt = props.report ? undefined : usePromptRef()
  const toast = useToast()
  const item = () => props.item
  const color = () => {
    if (item().stale) return theme.text.feedback.warning.base
    if (item().outcome === "failed") return theme.text.feedback.error.base
    if (item().outcome === "passed") return theme.text.feedback.success.base
    return theme.text.feedback.warning.base
  }
  const prepare = (command: string) => {
    const target = prompt?.current
    const draft = target?.current
    if (
      !target ||
      !draft ||
      draft.text ||
      draft.files?.length ||
      draft.agents?.length ||
      draft.skills?.length ||
      draft.pasted.length
    ) {
      toast.show({ variant: "warning", message: "Open an empty prompt to prepare a check." })
      return
    }
    target.setMode("shell")
    target.set({ ...emptyPrompt(), text: command })
    target.focus()
    toast.show({ variant: "info", message: "Review the shell command. Press Enter to run it." })
  }
  return (
    <box flexDirection="column">
      <text fg={color()}>
        {item().targeted ? "Targeted " : ""}
        {item().kind} {item().timedOut ? "timed out" : item().outcome === "unknown" ? "result unknown" : item().outcome}
        {item().outcome === "failed" && item().exit !== undefined ? " (exit " + item().exit + ")" : ""}
        {item().stale ? " · earlier run" : ""}
      </text>
      <Show when={item().timedOut}>
        <text fg={theme.text.feedback.warning.base}>Incomplete · Try /verify smart or increase --timeout.</text>
      </Show>
      <Show when={item().stale}>
        <text fg={theme.text.base}>
          {item().paths.join(", ") || "Code"} changed after the check started. Run it again.
        </text>
      </Show>
      <Show when={item().totals}>
        {(counts) => (
          <text fg={theme.text.base}>
            {counts().passed} passed · {counts().failed} failed · {counts().skipped} skipped
          </text>
        )}
      </Show>
      <Show when={item().diagnostic}>{(message) => <text fg={theme.text.base}>{message()}</text>}</Show>
      <Show when={item().assertion}>{(message) => <text fg={theme.text.base}>{message()}</text>}</Show>
      <Show when={!item().diagnostic && !item().excerpt?.length && item().outcome === "failed" && !item().stale}>
        <text fg={theme.text.muted}>Review the command output for details.</text>
      </Show>
      <Show when={item().comparison}>
        {(comparison) => (
          <box flexDirection="column">
            <text fg={theme.text.muted}>
              Before edits · {comparison().before} → Now · {comparison().after}
              <Show when={comparison().failed}>
                {(counts) => " · " + counts().before + " → " + counts().after + " failed"}
              </Show>
            </text>
            <Show when={comparison().names}>
              {(names) => (
                <box flexDirection="column">
                  <FailureNames label="New failure" names={names().added} alert />
                  <FailureNames label="Still failing" names={names().remaining} />
                  <FailureNames label="Only failed before" names={names().removed} />
                </box>
              )}
            </Show>
          </box>
        )}
      </Show>
      <Show when={item().attempts > 1 && !item().comparison}>
        <text fg={theme.text.muted}>
          {item().attempts} runs · {item().failures} failed or interrupted
        </text>
      </Show>
      <Show when={item().excerpt?.length}>
        <text fg={theme.text.action.primary.focused} onMouseUp={() => setOpen(!open())}>
          {open() ? "[Hide output]" : "[Show output excerpt]"}
        </text>
        <Show when={open()}>
          <box paddingLeft={1}>
            <text fg={theme.text.muted}>{item().excerpt?.join("\n")}</text>
          </box>
        </Show>
      </Show>
      <Show
        when={
          !props.report &&
          (item().stale || item().outcome === "failed" || item().outcome === "interrupted") &&
          item().prepare
        }
        fallback={<text fg={theme.text.muted}>{item().command}</text>}
      >
        {(command) => (
          <text fg={theme.text.action.primary.focused} onMouseUp={() => prepare(command())}>
            [Prepare rerun] {command()}
          </text>
        )}
      </Show>
    </box>
  )
}

function FailureNames(props: { label: string; names: string[]; alert?: boolean }) {
  const theme = useTheme()
  const groups = createMemo(() => {
    const counts = new Map<string, number>()
    for (const name of props.names) counts.set(name, (counts.get(name) ?? 0) + 1)
    return [...counts]
  })
  return (
    <>
      <For each={groups().slice(0, 3)}>
        {([id, count]) => (
          <text fg={props.alert ? theme.text.feedback.error.base : theme.text.muted}>
            {props.label} · {id}
            {count > 1 ? " ×" + count : ""}
          </text>
        )}
      </For>
      <Show when={groups().length > 3}>
        <text fg={theme.text.muted}>+{groups().length - 3} more</text>
      </Show>
    </>
  )
}
