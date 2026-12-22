import type { SessionMessageInfo } from "@opencode/client"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { executionSummary } from "./execution-summary"

export function ExecutionSummary(props: { steps: readonly SessionMessageInfo[] }) {
  const theme = useTheme()
  const [expanded, setExpanded] = createSignal(false)
  const summary = createMemo(() => executionSummary(props.steps))
  const rows = createMemo(() => {
    const feedback = theme.text.feedback
    const result = summary()
    const lines = []
    for (const kind of ["Tests", "Build"] as const) {
      const checks = result.checks.filter((item) => item.kind === kind)
      if (!checks.length) continue
      const failed = checks.filter((item) => item.outcome === "failed")
      const stale = checks.filter((item) => item.stale)
      const issue = checks.find((item) => item.outcome === "interrupted" || item.outcome === "unknown")
      const exit = failed[0]?.exit
      const status = failed.length
        ? checks.length > 1
          ? `${failed.length} of ${checks.length} failed`
          : exit
            ? `failed (exit ${exit})`
            : "failed"
        : issue
          ? issue.outcome
          : "passed"
      const color = failed.length
        ? feedback.error.base
        : stale.length || issue
          ? feedback.warning.base
          : feedback.success.base
      lines.push({ kind, status, color, stale: stale.length > 0 })
    }
    return lines
  })
  const attention = createMemo(() => {
    const counts = summary().counts
    if (!counts.failed && !counts.interrupted) return
    return [
      counts.passed && `${counts.passed} succeeded`,
      counts.failed && `${counts.failed} failed`,
      counts.interrupted && `${counts.interrupted} interrupted`,
      counts.unknown && `${counts.unknown} unknown`,
    ]
      .filter(Boolean)
      .join(" · ")
  })
  return (
    <Show when={summary().edited || attention() || rows().length}>
      <box paddingLeft={3} flexDirection="column">
        <Show when={summary().files.length}>
          <text fg={theme.text.base} onMouseUp={() => setExpanded(!expanded())}>
            {expanded() ? "−" : "+"} {summary().files.length} {summary().files.length === 1 ? "file" : "files"} changed
          </text>
          <Show when={expanded()}>
            <For each={summary().files}>{(file) => <text fg={theme.text.muted}> {file}</text>}</For>
          </Show>
        </Show>
        <Show when={attention()}>
          <text fg={theme.text.feedback.warning.base}>Tool calls · {attention()}</text>
        </Show>
        <For each={rows()}>
          {(row) => (
            <text fg={row.color}>
              {row.kind} · {row.status}
              {row.stale ? " · stale (later edits)" : ""}
            </text>
          )}
        </For>
        <Show when={summary().edited && !rows().length}>
          <text fg={theme.text.muted}>No test or build command detected</text>
        </Show>
      </box>
    </Show>
  )
}
