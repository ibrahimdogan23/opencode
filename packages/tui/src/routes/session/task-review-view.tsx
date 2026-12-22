import { For, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import type { TaskReview } from "./task-review"

const labels = { verified: "Verified", failed: "Failed", unverified: "Unverified", clarify: "Needs clarification" }

export function ReviewTitle(props: { review: TaskReview }) {
  const theme = useTheme()
  const color = () =>
    props.review.title === "Task verified"
      ? theme.text.feedback.success.base
      : props.review.title === "Task checks failed"
        ? theme.text.feedback.error.base
        : theme.text.feedback.warning.base
  return (
    <text fg={color()}>
      <b>{props.review.title}</b> · {props.review.requirements.filter((item) => item.status === "verified").length}/
      {props.review.requirements.length} requirements verified
    </text>
  )
}

export function ReviewDetails(props: { review: TaskReview }) {
  const theme = useTheme()
  const data = () => props.review.evidence
  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        <text fg={theme.text.muted}>
          <b>AI REVIEW · TASK REQUIREMENTS</b>
        </text>
        <ReviewTitle review={props.review} />
      </box>
      <For each={props.review.requirements}>
        {(item) => (
          <box flexDirection="column">
            <text
              fg={
                item.status === "verified"
                  ? theme.text.feedback.success.base
                  : item.status === "failed"
                    ? theme.text.feedback.error.base
                    : theme.text.feedback.warning.base
              }
            >
              <b>{labels[item.status]}</b> · {item.requirement}
            </text>
            <text fg={theme.text.base}>{item.reason}</text>
            <Show when={item.status === "verified" && item.test}>
              <text fg={theme.text.muted}>Passed · {item.test}</text>
            </Show>
            <For each={item.evidence}>
              {(id) => {
                const run = data().runs.find((r) => r.id === id)
                const patch = data().patches.find((p) => p.id === id)
                return (
                  <text fg={theme.text.muted}>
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
