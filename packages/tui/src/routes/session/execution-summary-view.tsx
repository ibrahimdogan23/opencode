import type { SessionMessageInfo } from "@opencode/client"
import { createMemo, createSignal, For, Show } from "solid-js"
import { SplitBorder } from "../../ui/border"
import { usePromptRef } from "../../context/prompt"
import { emptyPrompt } from "../../prompt/history"
import { useToast } from "../../ui/toast"
import { type CheckResult, verificationLabel } from "./verification"
import { useTheme } from "../../context/theme"
import { stringWidth } from "../../util/string-width"
import { shortPath } from "./change-summary"
import { executionSummary } from "./execution-summary"
import { integrityWarnings, testEdits } from "./test-integrity"
import type { TaskReview } from "./task-review"
import { ReviewSummary, ReviewDetails } from "./task-review-view"

const labels = { added: "Added", deleted: "Deleted", modified: "Modified", written: "Written" }

function score(outcome: string, totals: CheckResult["totals"]) {
  if (!totals) return outcome
  const ran = totals.passed + totals.failed
  return ran ? totals.passed + "/" + ran : "none ran"
}

function checkColor(theme: ReturnType<typeof useTheme>, item: CheckResult) {
  if (item.stale || item.incomplete) return theme.text.feedback.warning.base
  if (item.outcome === "failed") return theme.text.feedback.error.base
  if (item.outcome === "passed") return theme.text.feedback.success.base
  return theme.text.feedback.warning.base
}

export function resultTitle(items: CheckResult[], unverified = false, issues = 0, warnings = 0) {
  const failures = items.filter((item) => item.outcome === "failed" && !item.stale)
  const changed = failures.filter((item) => item.comparison?.regression)
  if (failures.length && failures.every((item) => item.full)) return "Full tests failed"
  if (changed.length === 1 && failures.length === 1) {
    const item = changed[0]
    const count = item.comparison?.names?.added.length
    if (count) return count + " new test failure" + (count === 1 ? "" : "s")
    if (item.comparison?.before === "failed") return "More tests failed"
    return item.kind + " failed after edits"
  }
  if (failures.length === 1 && failures[0].comparison?.before === "failed") return failures[0].kind + " still failing"
  if (items.some((item) => item.totals && !item.totals.passed && !item.totals.failed) && !failures.length)
    return "No tests ran"
  if (
    warnings &&
    !unverified &&
    !issues &&
    items.length &&
    items.every((item) => !item.stale && item.outcome === "passed")
  )
    return "Passed · review test changes"
  return verificationLabel(items, unverified, issues)
}

export function TestWarnings(props: { warnings: string[] }) {
  const theme = useTheme()
  return (
    <Show when={props.warnings.length}>
      <box flexDirection="column">
        <For each={props.warnings}>{(message) => <text fg={theme.text.feedback.warning.base}>{message}</text>}</For>
      </box>
    </Show>
  )
}

function ResultTable(props: { items: CheckResult[]; before?: CheckResult[]; baseline?: boolean; fullShown?: boolean }) {
  const theme = useTheme()
  const compare = () => !!props.before || props.items.some((item) => item.comparison)
  const prior = (item: CheckResult) => {
    const check = props.before?.find((other) => other.command === item.command)
    if (check) return check.timedOut ? "timeout" : score(check.outcome, check.totals)
    return item.comparison ? score(item.comparison.before, item.comparison.priorTotals) : "—"
  }
  return (
    <box flexDirection="column">
      <text fg={theme.text.muted}>
        <b>
          {"CHECK".padEnd(12) + (compare() ? "BEFORE".padEnd(13) + "AFTER" : props.baseline ? "BASELINE" : "RESULT")}
        </b>
      </text>
      <For each={props.items}>
        {(item) => (
          <text fg={theme.text.base}>
            {(item.full ? "Full tests" : item.kind).padEnd(12) + (compare() ? prior(item).padEnd(13) : "")}
            <span style={{ fg: checkColor(theme, item) }}>
              {item.stale
                ? "outdated"
                : item.timedOut
                  ? "timeout"
                  : item.incomplete
                    ? item.outcome + " (command only)"
                    : score(item.outcome, item.totals)}
            </span>
          </text>
        )}
      </For>
      <For each={props.items.filter((item) => item.incomplete)}>
        {(item) => (
          <text fg={theme.text.feedback.warning.base}>
            {item.command} · {item.incomplete}
          </text>
        )}
      </For>
      <Show when={props.items.some((item) => item.targeted)}>
        <text fg={theme.text.feedback.warning.base}>
          {props.fullShown || props.items.some((item) => item.full)
            ? "Targeted comparison · full tests run separately"
            : "Targeted tests · full suite unchecked"}
        </text>
      </Show>
    </box>
  )
}

export function CheckDetails(props: {
  items: CheckResult[]
  before?: CheckResult[]
  report?: boolean
  baseline?: boolean
  fullShown?: boolean
  source?: string
}) {
  const theme = useTheme()
  const details = createMemo(() => {
    const kinds = props.items.map((item) => item.kind)
    return props.items
      .filter(
        (item) =>
          item.outcome !== "passed" ||
          item.incomplete ||
          item.stale ||
          item.comparison?.before === "failed" ||
          item.attempts > 1 ||
          item.totals?.skipped ||
          kinds.indexOf(item.kind) !== kinds.lastIndexOf(item.kind),
      )
      .toSorted((a, b) => priority(a) - priority(b))
  })
  return (
    <Show when={props.items.length}>
      <box flexDirection="column" gap={1}>
        <box flexDirection="column">
          <Show when={props.source}>
            <text fg={theme.text.base}>
              <b>{props.source}</b>
            </text>
          </Show>
          <ResultTable
            items={props.items}
            before={props.before}
            baseline={props.baseline}
            fullShown={props.fullShown}
          />
        </box>
        <For each={details()}>{(item) => <CheckRow item={item} report={props.report} />}</For>
      </box>
    </Show>
  )
}

export function ExecutionSummary(props: {
  steps: readonly SessionMessageInfo[]
  width: number
  projectChecks?: CheckResult[]
  review?: TaskReview
  previewChecks?: () => void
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
  const warnings = createMemo(() => integrityWarnings(checks(), testEdits(summary().details)))
  const measured = () => (props.projectChecks?.length ? props.projectChecks : checks())
  const status = () => resultTitle(measured(), unverified(), summary().issues.length, warnings().length)
  const command = () => {
    const runs = props.projectChecks
    if (!runs?.length) {
      const checks = summary().checks
      if (!checks.length) return ""
      const item = checks[0]
      return (
        item.command +
        (item.abbreviated ? " …" : "") +
        (checks.length > 1 ? " · +" + (checks.length - 1) + " in Details" : "")
      )
    }
    if (runs.length === 1) return runs[0].command
    const text = runs.map((run) => run.command).join(" · ")
    return text.length + 22 < props.width ? text : runs[0].command + " · +" + (runs.length - 1) + " in Details"
  }
  const failed = () => checks().some((item) => item.outcome === "failed" && !item.stale)
  const focus = createMemo(() => {
    const item = measured().find((check) => check.comparison?.regression && !check.stale)
    if (item) return "New failure · " + (item.comparison?.names?.added[0] ?? item.diagnostic ?? item.command)
    const failure = measured().find((check) => !check.stale && check.outcome === "failed")
    if (failure?.comparison?.names?.remaining.length)
      return "Already failing · " + failure.comparison.names.remaining[0]
    if (failure)
      return (
        [
          failure.failuresByName?.length === 1 ? failure.failuresByName[0] : undefined,
          failure.assertion ?? failure.diagnostic,
        ]
          .filter(Boolean)
          .join(" · ") || "Review failed check · " + failure.command
      )
    if (unverified()) return "No test run detected · /verify"
    const incomplete = measured().find((item) => item.incomplete)
    if (incomplete) return props.review ? "" : incomplete.incomplete
    if (checks().some((check) => check.timedOut)) return "Timed out · try /verify smart"
    if (checks().some((check) => check.stale)) return "Edited after checks · run again"
    if (warnings().length) return warnings()[0]
    if (checks().some((check) => check.deselected)) return "Selected tests only · other cases were deselected"
    if (checks().some((check) => check.full)) return "Full tests run separately · current code only"
    if (checks().some((check) => check.targeted)) return "Targeted tests only · full suite unchecked"
    return ""
  })
  const stats = createMemo(() => {
    const lines = summary().total
    if (!lines) return ""
    const text =
      (summary().details.some((file) => file.estimated) ? "  ≈ +" : "  +") + lines.additions + " −" + lines.deletions
    return title().length + text.length + 8 <= props.width ? text : ""
  })
  const hint = createMemo(() => {
    const files = summary().details
    if (expanded() || !files.length) return ""
    const text =
      " · " +
      (files.length > 1
        ? files
            .slice(0, 2)
            .map((file) => shortPath(file.path))
            .join(", ") + (files.length > 2 ? "…" : "")
        : [shortPath(files[0].path), ...files[0].symbols].join(" "))
    const room = props.width - title().length - stats().length - 8
    if (stringWidth(text) <= room) return text
    const file = " · " + shortPath(files[0].path)
    return stringWidth(file) <= room ? file : ""
  })
  const color = () =>
    failed() || props.review?.title === "Task checks failed" || props.review?.title === "Project checks failed"
      ? theme.text.feedback.error.base
      : (props.review && props.review.title !== "Verified in tests") ||
          warnings().length ||
          unverified() ||
          summary().issues.length ||
          checks().some(
            (item) =>
              item.incomplete ||
              item.stale ||
              item.deselected ||
              (item.kind === "Tests" && !item.totals) ||
              item.outcome !== "passed",
          )
        ? theme.text.feedback.warning.base
        : checks().length
          ? theme.text.feedback.success.base
          : theme.text.muted
  const toggle = () => setExpanded((value) => !value)
  return (
    <Show when={summary().edited || summary().attention || checks().length}>
      <box
        marginLeft={2}
        paddingLeft={1}
        border={["left"]}
        customBorderChars={SplitBorder.customBorderChars}
        borderColor={color()}
        flexDirection="column"
      >
        <Show when={command() || summary().claimed}>
          <text fg={theme.text.muted}>
            {summary().claimed ? "Agent claim · tests passed" : ""}
            {summary().claimed && command() ? "   " : ""}
            {command() ? "Ran · " + command() : ""}
          </text>
        </Show>
        <box flexDirection="row" columnGap={2} flexWrap="wrap" onMouseUp={toggle}>
          <text fg={color()}>
            <b>
              {props.review && !failed() && props.review.title !== "Verified in tests"
                ? status() +
                  " · " +
                  (props.review.title === "Task checks failed"
                    ? "Task requirement failed"
                    : props.review.title === "Needs clarification"
                      ? "Needs clarification"
                      : "Task still unverified")
                : status()}
            </b>
          </text>
          <text flexShrink={0} fg={theme.text.action.primary.focused}>
            {expanded() ? "[Hide]" : "[Details]"}
          </text>
        </box>
        <text fg={theme.text.base} onMouseUp={toggle}>
          {expanded() ? "− " : "+ "}
          {title()}
          {stats()}
          <span style={{ fg: theme.text.muted }}>{hint()}</span>
        </text>
        <Show when={!expanded() && focus() && (!props.review || !warnings().length)}>
          <text fg={theme.text.base} onMouseUp={toggle}>
            {focus()}
          </text>
        </Show>
        <Show when={!expanded() && props.review}>{(review) => <ReviewSummary review={review()} />}</Show>
        <Show when={summary().denied.length}>
          <text fg={theme.text.feedback.warning.base}>
            {summary().denied.length} tool {summary().denied.length === 1 ? "request" : "requests"} denied · did not run
          </text>
        </Show>
        <Show when={expanded()}>
          <box flexDirection="column" gap={1} marginTop={1}>
            <Show when={unverified() || (summary().edited && !checks().length)}>
              <box flexDirection="column">
                <Show
                  when={unverified()}
                  fallback={<text fg={theme.text.base}>No checks recorded for these edits.</text>}
                >
                  <text fg={theme.text.feedback.warning.base}>The agent reported passing tests.</text>
                  <text fg={theme.text.base}>No test run detected.</text>
                </Show>
                <text fg={theme.text.action.primary.focused} onMouseUp={() => props.previewChecks?.()}>
                  [Preview checks] /verify new
                </text>
              </box>
            </Show>
            <TestWarnings warnings={warnings()} />
            <Show when={props.review}>{(review) => <ReviewDetails review={review()} />}</Show>
            <Show when={props.projectChecks}>
              {(results) => (
                <CheckDetails
                  items={results()}
                  report
                  source={summary().checks.length ? "Project checks" : undefined}
                />
              )}
            </Show>
            <CheckDetails items={summary().checks} source={props.projectChecks ? "Agent checks" : undefined} />
            <For each={summary().issues}>
              {(issue) => <text fg={theme.text.feedback.warning.base}>Review tool log · {issue}</text>}
            </For>
            <Show when={summary().details.length}>
              <box flexDirection="column">
                <text fg={theme.text.muted}>
                  <b>{summary().details.some((file) => file.edits > 1) ? "CHANGES · cumulative edits" : "CHANGES"}</b>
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
                              {file.estimated ? " ≈" : ""}
                              <span style={{ fg: theme.text.feedback.success.base }}> +{lines().additions}</span>
                              <span style={{ fg: theme.text.feedback.error.base }}> −{lines().deletions}</span>
                            </>
                          )}
                        </Show>
                      </text>
                      <Show when={file.symbols.length || file.edits > 1}>
                        <text fg={theme.text.muted}>
                          {" "}
                          {[file.symbols.join(", "), file.edits > 1 && file.edits + " edits"]
                            .filter(Boolean)
                            .join(" · ")}
                        </text>
                      </Show>
                    </box>
                  )}
                </For>
                <Show when={summary().details.some((file) => file.estimated)}>
                  <text fg={theme.text.muted}>≈ Compared with the last file read</text>
                </Show>
              </box>
            </Show>
          </box>
        </Show>
      </box>
    </Show>
  )
}

function priority(item: CheckResult) {
  if (item.stale) return 2
  if (item.comparison?.regression) return -1
  if (item.outcome === "failed") return 0
  if (item.outcome === "passed") return 3
  return 1
}

function CheckRow(props: { item: CheckResult; report?: boolean }) {
  const theme = useTheme()
  const [open, setOpen] = createSignal(false)
  const prompt = props.report ? undefined : usePromptRef()
  const toast = useToast()
  const item = () => props.item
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
      <Show when={!item().totals || item().stale || item().timedOut}>
        <text fg={checkColor(theme, item())}>
          <b>
            {item().targeted ? "Targeted " : ""}
            {item().kind}{" "}
            {item().timedOut ? "timed out" : item().outcome === "unknown" ? "result unknown" : item().outcome}
            {item().outcome === "failed" && item().exit !== undefined ? " (exit " + item().exit + ")" : ""}
            {item().stale ? " · earlier run" : ""}
          </b>
        </text>
      </Show>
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
      <Show when={item().comparison?.names}>
        {(names) => (
          <box flexDirection="column">
            <FailureNames label="New failure" names={names().added} alert />
            <FailureNames label="Still failing" names={names().remaining} />
            <FailureNames label="Only failed before" names={names().removed} />
          </box>
        )}
      </Show>
      <Show when={!item().comparison?.names && item().failuresByName?.length}>
        <FailureNames label="Failed" names={item().failuresByName ?? []} alert={!item().stale} />
      </Show>
      <Show when={item().diagnostic}>{(message) => <text fg={theme.text.base}>{message()}</text>}</Show>
      <Show when={item().assertion}>{(message) => <text fg={theme.text.base}>{message()}</text>}</Show>
      <Show when={!item().diagnostic && !item().excerpt?.length && item().outcome === "failed" && !item().stale}>
        <text fg={theme.text.muted}>Review the command output for details.</text>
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
        fallback={
          <Show when={!props.report}>
            <text fg={theme.text.muted}>{item().command}</text>
          </Show>
        }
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
