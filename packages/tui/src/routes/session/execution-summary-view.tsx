import type { SessionMessageInfo } from "@opencode/client"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { stringWidth } from "../../util/string-width"
import { shortPath } from "./change-summary"
import { executionSummary } from "./execution-summary"

const labels = { added: "Added", deleted: "Deleted", modified: "Modified", written: "Written" }

export function ExecutionSummary(props: { steps: readonly SessionMessageInfo[]; width: number }) {
  const theme = useTheme()
  const [expanded, setExpanded] = createSignal(false)
  const summary = createMemo(() => executionSummary(props.steps))
  const title = createMemo(() => {
    const { files, edited, checks } = summary()
    if (files.length) return files.length + (files.length === 1 ? " file changed" : " files changed")
    if (edited) return "Files changed"
    return checks.length ? "Checks" : "Tool calls"
  })
  const status = createMemo(() => {
    const { attention, checks } = summary()
    if (summary().unverified && attention === 1 && props.width >= 55) return "Unverified tests"
    if (attention)
      return props.width >= 55
        ? "Needs attention (" + attention + ")"
        : attention + (attention === 1 ? " alert" : " alerts")
    if (!checks.length) return "No checks"
    return checks.some((check) => check.failures) ? "Passed on retry" : "Passed"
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
    summary().attention
      ? theme.text.feedback.warning.base
      : summary().checks.length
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
        <Show when={expanded()}>
          <Show when={summary().attention}>
            <text fg={theme.text.feedback.warning.base}>Needs attention</text>
            <Show when={summary().unverified}>
              <text fg={theme.text.base}>Tests reported as passing</text>
              <text fg={theme.text.muted}> No test command detected</text>
              <text fg={theme.text.base}> Run tests to verify</text>
            </Show>
            <For each={summary().checks.filter((item) => item.outcome !== "passed" || item.stale)}>
              {(item) => (
                <box flexDirection="column">
                  <text
                    fg={item.outcome === "failed" ? theme.text.feedback.error.base : theme.text.feedback.warning.base}
                  >
                    {item.kind} · {item.outcome}
                    {item.outcome === "failed" && item.exit !== undefined ? " (exit " + item.exit + ")" : ""}
                    {item.stale ? " · stale" : ""}
                  </text>
                  <Show when={item.stale}>
                    <text fg={theme.text.muted}>
                      {" "}
                      Later edits{item.paths.length ? " · " + item.paths.join(", ") : ""}
                    </text>
                  </Show>
                  <text fg={theme.text.base}>
                    {" "}
                    {item.outcome === "failed"
                      ? "Review"
                      : item.outcome === "unknown"
                        ? "Check status of"
                        : "Rerun"}{" "}
                    {item.command}
                    {item.attempts > 1 ? " (" + item.attempts + " runs)" : ""}
                  </text>
                </box>
              )}
            </For>
            <For each={summary().issues}>
              {(issue) => <text fg={theme.text.feedback.warning.base}>Review tool log · {issue}</text>}
            </For>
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
                    <Show when={file.lines} fallback={<span style={{ fg: theme.text.muted }}> · lines unknown</span>}>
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
          <For each={summary().checks.filter((item) => item.outcome === "passed" && !item.stale)}>
            {(item) => (
              <text fg={theme.text.feedback.success.base}>
                {item.command} · passed
                {item.failures ? " after " + item.failures + (item.failures === 1 ? " issue" : " issues") : ""}
              </text>
            )}
          </For>
          <Show when={summary().edited && !summary().checks.length && !summary().unverified}>
            <text fg={theme.text.muted}>No test or build command detected</text>
          </Show>
        </Show>
      </box>
    </Show>
  )
}
