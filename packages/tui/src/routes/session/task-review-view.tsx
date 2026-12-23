import type { ScrollBoxRenderable } from "@opentui/core"
import { createSignal, For, Show } from "solid-js"
import { Keymap } from "../../context/keymap"
import { DialogHeader, DialogLayout } from "../../ui/dialog"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { useTheme } from "../../context/theme"
import { evidenceRows, reviewCounts, type TaskReview } from "./task-review"
import { exampleSummary } from "./test-coverage"

function findingColor(status: string, theme: ReturnType<typeof useTheme>) {
  if (status === "verified") return theme.text.feedback.success.base
  if (status === "failed") return theme.text.feedback.error.base
  return theme.text.feedback.warning.base
}

// Replay the delivered message, including older repairs, without another model request.
export function RepairFeedback(props: { text: string; changes?: boolean }) {
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const marker = "\nReview findings\n"
  const start = props.changes ? -1 : props.text.lastIndexOf(marker)
  const [full, setFull] = createSignal(start < 0)
  let scroll: ScrollBoxRenderable | undefined
  const toggle = () => {
    if (start < 0) return
    setFull((open) => !open)
    scroll?.scrollTo(0)
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", title: "Scroll up", group: "Verification", run: () => scroll?.scrollBy(-1) },
      { bind: "down", title: "Scroll down", group: "Verification", run: () => scroll?.scrollBy(1) },
      { bind: "f", title: "Toggle full prompt", group: "Verification", run: toggle },
    ],
  }))
  return (
    <DialogLayout
      header={
        <DialogHeader
          title={
            props.changes
              ? "Reviewed changes · ↑↓ Scroll"
              : full()
                ? "Full prompt sent to agent"
                : "Why a repair was requested"
          }
        />
      }
    >
      <Show when={start >= 0}>
        <text fg={theme.text.action.primary.focused} onMouseUp={toggle}>
          {full() ? "[f · Show summary]" : "[f · Full prompt]"} ↑↓ Scroll
        </text>
      </Show>
      <scrollbox
        ref={(value) => {
          scroll = value
        }}
        height={Math.max(4, Math.min(22, dimensions().height - 12))}
      >
        <Show when={!full()} fallback={<text fg={theme.text.base}>{props.text}</text>}>
          <box flexDirection="column">
            <For each={props.text.slice(start + marker.length).split("\n")}>
              {(line) => (
                <text
                  fg={
                    line.startsWith("Coverage ·") || line.startsWith("failed ·")
                      ? theme.text.feedback.warning.base
                      : theme.text.base
                  }
                >
                  {line}
                </text>
              )}
            </For>
          </box>
        </Show>
      </scrollbox>
    </DialogLayout>
  )
}

export function ReviewTitle(props: { review: TaskReview }) {
  const theme = useTheme()
  const summary = () => {
    const review = props.review
    if (review.title === "Task not verified" && review.requirements.every((item) => item.status === "verified"))
      return "Selected tests only · check the full suite"
    if (review.title === "Project checks failed" && review.requirements.every((item) => item.status === "verified"))
      return "Requested behavior passed"
    return reviewCounts(review)
  }
  const color = () =>
    props.review.title === "Verified in tests"
      ? theme.text.feedback.success.base
      : props.review.title === "Task checks failed" || props.review.title === "Project checks failed"
        ? theme.text.feedback.error.base
        : theme.text.feedback.warning.base
  return (
    <text fg={color()}>
      <b>{props.review.title}</b> · {summary()}
    </text>
  )
}

export function ReviewSummary(props: { review: TaskReview }) {
  const theme = useTheme()
  const rows = () =>
    evidenceRows(props.review).sort(
      (a, b) => Number(a.item.status === "verified") - Number(b.item.status === "verified"),
    )
  return (
    <box flexDirection="column">
      <For each={rows().slice(0, 3)}>
        {(row) => (
          <text fg={theme.text.base}>
            <span style={{ fg: findingColor(row.item.status, theme) }}>{row.status}</span> · {row.item.requirement}
            {row.item.status === "verified"
              ? " · " + row.item.observation
              : row.item.status === "failed" ||
                  props.review.evidence.runs.some((run) => run.incomplete || run.outcome === "outdated")
                ? ""
                : " · " + row.evidence}
          </text>
        )}
      </For>
      <Show when={rows().length > 3}>
        <text fg={theme.text.muted}>+{rows().length - 3} more in Details</text>
      </Show>
      <Show when={props.review.gaps.length}>
        <CoverageSummary review={props.review} />
      </Show>
      <Show when={props.review.title !== "Verified in tests"}>
        <text fg={theme.text.base}>Next · {props.review.next}</text>
      </Show>
    </box>
  )
}

export function ReviewDetails(props: { review: TaskReview }) {
  const theme = useTheme()
  const data = () => props.review.evidence
  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        <text fg={theme.text.muted}>
          <b>
            {props.review.skipped
              ? "LOCAL EVIDENCE · AI REVIEW SKIPPED"
              : props.review.local
                ? "RECHECK · LOCAL TEST EVIDENCE"
                : "AI REVIEW · TASK REQUIREMENTS"}
          </b>
        </text>
        <ReviewTitle review={props.review} />
        <Show when={!props.review.local && !props.review.skipped}>
          <text fg={theme.text.muted}>
            {props.review.inferred
              ? "AI inferred these requirements · check for omissions and inspect the assertions."
              : "AI interpretation · check the cited tests and assertions."}
          </text>
        </Show>
        <For each={data().runs.filter((run) => run.files && run.files.inspected < run.files.total)}>
          {(run) => (
            <text fg={theme.text.feedback.warning.base}>
              {run.id} · Read {run.files?.inspected}/{run.files?.total} test files for assertions
            </text>
          )}
        </For>
        <CoverageSummary review={props.review} />
      </box>
      <For each={evidenceRows(props.review)}>
        {({ item, status }) => (
          <box flexDirection="column">
            <text fg={findingColor(item.status, theme)}>
              <b>{status}</b> · {item.requirement}
            </text>
            <text fg={theme.text.base}>{item.reason}</text>
            <Show when={item.link}>
              {(link) => (
                <text fg={theme.text.base}>
                  Assertion · {link().path}:{link().line}
                  {link().last && link().last !== link().line ? "–" + link().last : ""} · {link().subject}() →{" "}
                  {link().source}
                </text>
              )}
            </Show>
            <Show when={item.status === "failed" && item.test}>
              <text fg={theme.text.muted}>Failing test · {item.test}</text>
            </Show>
            <Show when={item.status === "verified" && item.test}>
              <text fg={theme.text.muted}>Passed · {item.test}</text>
            </Show>
            <Show when={item.observation}>
              <text fg={theme.text.muted}>Observed · {item.observation}</text>
            </Show>
            <For each={item.evidence}>
              {(id) => {
                const run = data().runs.find((r) => r.id === id)
                const patch = data().patches.find((p) => p.id === id)
                return (
                  <text fg={theme.text.muted}>
                    {run ? "Check " : "Change "}
                    {id} · {run ? run.command + " · " + run.outcome : patch?.file}
                  </text>
                )
              }}
            </For>
          </box>
        )}
      </For>
      <Show when={data().partial}>
        <text fg={theme.text.feedback.warning.base}>Partial or missing diff · verification limited</text>
      </Show>
      <text fg={theme.text.base}>Next · {props.review.next}</text>
    </box>
  )
}

export function CoverageSummary(props: { review: TaskReview }) {
  const theme = useTheme()
  const samples = () => props.review.evidence.runs.flatMap((run) => run.examples ?? [])
  const match = () => {
    const relevant = samples().filter((group) =>
      props.review.requirements.some((item) => item.test && group.tests.includes(item.test)),
    )
    return relevant.length === 1 ? relevant[0] : undefined
  }
  return (
    <Show
      when={props.review.gaps.length}
      fallback={
        <text fg={theme.text.muted}>
          <Show
            when={match()}
            fallback={
              samples().length
                ? "Examples · See individual checks"
                : "Coverage unknown · Test input variety not measured"
            }
          >
            {(item) => "Examples · " + exampleSummary(item())}
          </Show>
        </text>
      }
    >
      <For each={props.review.gaps}>{(gap) => <text fg={theme.text.feedback.warning.base}>Coverage · {gap}</text>}</For>
    </Show>
  )
}
