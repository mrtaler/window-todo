import { OBSERVER_MODEL, OBSERVER_MAX_TOKENS, OBSERVER_EFFORT, OBSERVER_TIMEOUT_MS } from './observer-config'
import { atom, read, update } from 'claude-code'
import type { CommandPresentation, EngineInterface, Register } from 'claude-code'
import type { ActivityState, Plan, PlanToolState, TaskState } from '../shared/types'
import { emptyActivity, reduceActivity } from '../shared/activity'
import type { ActivityEvent } from '../shared/activity'
import { needsRefit } from './fit'
import type { PaneFit } from './fit'
import type { GateDecision, GateTransition } from './gate'
import { INSTRUCTION_ID, INSTRUCTION_TEXT, onNewPrompt, onPlanTouched, planContext, transition } from './gate'
import { DROPPED_NOT_MIRRORED, DROPPED_UNRECOGNISED, ingestTaskCreate, ingestTaskUpdate, ingestTodoWrite } from './ingest'
import type { IngestResult } from './ingest'
import { emptyPlan } from '../shared/plan'
import type { PlanApplied } from '../shared/plan-tool'
import {
  applyPlanOp,
  formatForModel,
  parsePlanInput,
  PLAN_INPUT_SCHEMA,
  PLAN_TOOL_DESCRIPTION,
  PLAN_TOOL_SHORT_NAME,
  touchesPlan,
} from '../shared/plan-tool'
import { taskCreateFrom, taskUpdateFailed, taskUpdateFrom, todosFrom } from './post-tool'
import { clean } from '../shared/sanitize'
import { ACCENT_STORE_KEY, resolveAccent, validAccent } from './accent'
import { buildTree, DEFAULT_ACCENT, DEFAULT_WIDTH, PANE_MAX_ROWS, paneRows, statusLine } from '../shared/tree'
import type { TreeLine, TreeOptions } from '../shared/tree'
import {
  addItem,
  closeItems,
  describeOpenWindow,
  hasOpenQuestion,
  KIND_NAMES,
  parseKind,
  pruneDone,
  setDue,
  skipItems,
  windowLines,
  windowRowCount,
  windowStatus,
} from '../shared/window'
import { DUE_FORMS, localDay } from '../shared/due'
import { sessionsReport } from './sessions'
import type { WindowList, WindowResult } from '../shared/window'
import { changeWindow, currentWindow, dropCarry, forgetWindow, readWindow, stashCarry, sweepWindows } from './window-store'
import {
  applyObserverChange,
  OBSERVER_SYSTEM,
  observerPrompt,
  parseObserverReply,
} from '../shared/observer'
import type { ObserverTurn } from '../shared/observer'
import { asksUser, STOP_NUDGE } from './stop'
import {
  parseWindowInput,
  readDue,
  WINDOW_INPUT_SCHEMA,
  WINDOW_TOOL_DESCRIPTION,
  WINDOW_TOOL_SHORT_NAME,
} from '../shared/window-tool'
import { WINDOW_TOOL_FULL_NAME } from './tool-names'
import { drainInbox, INBOX_POLL_MS, mirrorBehind, mirrorTarget, publishMirror } from './mirror'
import type { MirrorSnapshot } from './mirror'

// D4: the registered name is `mcp__<plugin>__<name>`, confirmed by the T01 spike (Q1).
const PLAN_TOOL_FULL_NAME = `mcp__window-todo__${PLAN_TOOL_SHORT_NAME}`
const PANE = 'todo'
const PANE_ROWS = 20
const PANE_COLUMNS = 56
const DOCK_TIP = ' Tip: the fullscreen layout docks this pane beside the transcript.'
const DOCK_MIN_COLUMNS = 110
// The host drops $.ui.log text over 4096 characters (T01 extra findings).
const LOG_LIMIT = 4000
const ASK_TOOL = 'AskUserQuestion'
const USAGE =
  'Usage: /todo (opens the pane) | /todo clear | /todo off | /todo on | /todo color <name|#hex|reset>' +
  ' | /todo add <T|F|Q|W> <title> [--on <date>] | /todo done <ids> | /todo skip <ids> | /todo due <ids> <date|clear>' +
  ` | /todo prune | /todo sessions (a date is ${DUE_FORMS})`
const unknownColorText = (value: string): string =>
  `Unknown color "${value}". Use a name (red, green, yellow, blue, magenta, cyan, white, gray, claude, or a ...Bright variant) or #rrggbb. For orange, try claude.`
const NOT_OWNER_TEXT =
  'Error: the plan is owned by the main session. Subagents cannot change it; report your progress in your result instead.'

const EMPTY_TASK: TaskState = { open: false, planned: false, denies: 0 }
const plan = atom({ plugin: 'window-todo', key: 'plan' } as const, emptyPlan())
const task = atom({ plugin: 'window-todo', key: 'task' } as const, EMPTY_TASK)
const activity = atom({ plugin: 'window-todo', key: 'activity' } as const, emptyActivity(0))
// D8: the session half of the enforcement switch; `/todo on|off` flips it. The other half is the
// plugin option `enforce`.
const enforceSession = atom({ plugin: 'window-todo', key: 'enforceSession' } as const, true as boolean)
// The accent set by `/todo color`, loaded from the plugin store at session start so it applies to
// every session; null defers to the plugin option `accentColor`.
const accentOverride = atom({ plugin: 'window-todo', key: 'accentOverride' } as const, null as string | null)
// Whether the dropped-mirror toast has shown this session. Claimed with a compare-and-set update so
// only one of several concurrent drops toasts. The host resets atoms on /clear (T01 Q7), and the
// session.end clear path resets it too.
const dropShown = atom({ plugin: 'window-todo', key: 'dropShown' } as const, false as boolean)
const planTool = atom({ plugin: 'window-todo', key: 'planTool' } as const, {
  name: null,
  offered: false,
} as PlanToolState)

// What the pane was last re-opened for; null until the first re-open. Written only from refitPane
// (state writes are refused while a render draws).
const paneFit = atom({ plugin: 'window-todo', key: 'paneFit' } as const, null as PaneFit | null)

// Whether the first prompt may still open the pane: 'armed' at an eligible session.start, 'done'
// once the first prompt has had its one chance. Never re-armed, so a pane the person closes stays
// closed. A /clear resets it to 'idle' and no session.start follows, so a cleared session does not re-open.
const firstPromptOpen = atom({ plugin: 'window-todo', key: 'firstPromptOpen' } as const, 'idle' as 'idle' | 'armed' | 'done')

// Runs a hook body and returns its fallback on any throw. Top-level function declaration because
// `$` is passed to it (plugin validate rule).
async function guard<T>(
  $: EngineInterface,
  name: string,
  fallback: T | (() => T),
  body: () => Promise<T> | T,
): Promise<T> {
  try {
    return await body()
  } catch (error) {
    try {
      $.ui.log(`window-todo: ${name} threw ${String(error)}`, { to: 'debug' })
    } catch {
      // Logging must never throw out of a hook.
    }
    return typeof fallback === 'function' ? (fallback as () => T)() : fallback
  }
}

// Matches the plan tool by its literal name as well as the stored one. The atoms reset on
// /clear (T01 Q7) while the registration persists (Q1), so the stored name alone would stop
// matching after a /clear. The literal is safe: D4 fixes the name and Q1 confirmed it.
function isPlanTool(tool: string, stored: string | null): boolean {
  return tool === PLAN_TOOL_FULL_NAME || (stored !== null && tool === stored)
}

// Today's local date, which the window list's days are read and coloured against.
async function today($: EngineInterface): Promise<string> {
  return localDay(await $.clock.now())
}

async function refreshStatus($: EngineInterface): Promise<void> {
  const [p, a, w, day] = await Promise.all([read($, plan), read($, activity), readWindow($), today($)])
  const parts = [statusLine(p, a), windowStatus(w, day)].filter((part): part is string => part !== undefined)
  $.ui.status(parts.length === 0 ? undefined : parts.join(' · '))
  // Every change to the plan, the activity or the window list redraws the status line, so this is
  // the one place the terminal pane's file mirror is kept up to date. Off unless WINDOW_TODO_PANE=1.
  await publishMirror($, () => snapshotOf($))
}

// The plan and the activity as they are now, for the file mirror (its atoms are read in this file).
async function snapshotOf($: EngineInterface): Promise<MirrorSnapshot> {
  const [p, a] = await Promise.all([read($, plan), read($, activity)])

  return { plan: p, activity: a }
}

// Applies the changes the terminal pane left in its inbox (marked done, skipped, pruned).
async function applyInbox($: EngineInterface): Promise<void> {
  if (await drainInbox($)) await refreshStatus($)
}

// Between turns nothing else reads the inbox, so a timer does; it also moves the pane to the new
// session after a /clear. One per loaded module: a hot reload cancels the old module's timers and
// the new module starts its own.
let inboxPoll: { cancel: () => void } | null = null

async function pollPane($: EngineInterface): Promise<void> {
  if (await drainInbox($)) await refreshStatus($)
  else if (await mirrorBehind($)) {
    // Loads the new session's list (a /clear's carry included) before the status line is drawn.
    await currentWindow($)
    await refreshStatus($)
  }
}

function startInboxPoll($: EngineInterface): void {
  if (inboxPoll !== null) return
  inboxPoll = $.clock.every(INBOX_POLL_MS, () => {
    void guard($, 'inbox poll', undefined, () => pollPane($))
  })
}

// The plan tree, then the window section below a blank row. The window section is kept whole
// while the plan has room for at least its header; the plan is the part that shrinks.
const paneLines = (p: Plan, a: ActivityState, w: WindowList, opts: TreeOptions, day: string): TreeLine[] => {
  const section = windowLines(w, opts.width ?? DEFAULT_WIDTH, opts.accent ?? DEFAULT_ACCENT, day)
  if (section.length === 0) return buildTree(p, a, opts)
  const planRoom = Math.max(2, opts.maxLines - section.length - 1)

  return [...buildTree(p, a, { ...opts, maxLines: planRoom }), { text: '', segments: [{ text: '', bold: false, dim: false }] }, ...section]
}

// The body height to ask the host for: the plan's rows plus the window section, clamped.
const wantRows = (p: Plan, a: ActivityState, w: WindowList): number =>
  Math.min(PANE_MAX_ROWS, paneRows(p, a) + windowRowCount(w))

// Feeds one event to the activity reducer and redraws the status line. Top-level function
// declaration because `$` is passed to it (plugin validate rule).
async function applyActivity($: EngineInterface, event: ActivityEvent): Promise<void> {
  const now = await $.clock.now()
  await update($, activity, cur => reduceActivity(cur, event, now))
  await refreshStatus($)
}

// Ends the permission label only when it belongs to `tool`. The check runs inside the update so a
// concurrent permissionAsk for another call cannot slip between a read and the write. A call denied by
// a rule (no dialog) must not clear the live dialog of a different call.
async function endPermissionFor($: EngineInterface, tool: string): Promise<void> {
  const now = await $.clock.now()
  const name = clean(tool) || 'tool'
  await update($, activity, cur =>
    cur.phase === 'permission' && cur.tool !== name ? cur : reduceActivity(cur, { type: 'permissionEnd' }, now),
  )
  await refreshStatus($)
}

// A debug line must never stop what follows it (a toast, a gate decision), so a throwing log is swallowed.
function debugLog($: EngineInterface, text: string): void {
  try {
    $.ui.log(text.slice(0, LOG_LIMIT), { to: 'debug' })
  } catch {
    // Logging must never throw out of a hook.
  }
}

// Inline the pane is as tall as the tree wants (a short plan wastes no rows); docked it is
// PANE_COLUMNS wide. Both are requests: the host decides the placement and may keep a size
// the person dragged.
//
// `rows` only counts when the pane opens: one already open keeps the size it opened at (the
// session-start open sees an empty plan, so 6 rows). `resize` closes it first so the person's
// `/todo` re-opens at the height the plan wants now.
async function openPane($: EngineInterface, resize = false): Promise<void> {
  const [p, a, w] = await Promise.all([read($, plan), read($, activity), readWindow($)])
  const rows = wantRows(p, a, w)
  if (resize && (await $.ui.panes()).some(pane => pane.id === PANE)) await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: 'Plan', rows, columns: PANE_COLUMNS })
}

// Re-opens the listed pane so the host sizes it for the terminal and plan as they are now.
// The fit is recorded first: the re-open redraws the pane, and that render must find the same
// fit and stop. A pane the person closed is not listed and is left closed.
async function refitPane($: EngineInterface, fit: PaneFit): Promise<void> {
  if (!(await $.ui.panes()).some(pane => pane.id === PANE)) return
  await update($, paneFit, () => fit)
  await $.ui.close({ id: PANE })
  const opened = await $.ui.open({ id: PANE, title: 'Plan', rows: fit.wantRows, columns: PANE_COLUMNS })
  // The fit stays recorded, so a render that finds it unchanged does not try again.
  if (!opened.isPlaced) $.ui.log(`window-todo: refit open not placed: ${opened.reason}`.slice(0, LOG_LIMIT), { to: 'debug' })
}

async function runTodoCommand(
  $: EngineInterface,
  args: string,
  presentation: CommandPresentation,
): Promise<{ text: string }> {
  const raw = args.trim()
  const word = raw.toLowerCase()
  if (word === 'color' || word.startsWith('color ')) {
    const value = raw.slice('color'.length).trim()
    if (value.toLowerCase() === 'reset') {
      await update($, accentOverride, () => null)
      try {
        await $.store.delete(ACCENT_STORE_KEY)
      } catch (error) {
        $.ui.log(`window-todo: accent store delete failed ${String(error)}`, { to: 'debug' })

        return { text: 'Accent color reset for this session only; the saved color could not be cleared.' }
      }

      return { text: 'Accent color reset. The saved color is cleared for future sessions.' }
    }
    if (value === '') return { text: USAGE }
    const accent = validAccent(value)
    if (accent === null) return { text: unknownColorText(value) }
    await update($, accentOverride, () => accent)
    try {
      await $.store.set(ACCENT_STORE_KEY, accent)
    } catch (error) {
      $.ui.log(`window-todo: accent store write failed ${String(error)}`, { to: 'debug' })

      return { text: `Accent color set to ${accent} for this session only; it could not be saved.` }
    }

    return { text: `Accent color set to ${accent}. Saved for future sessions.` }
  }
  if (word === '') {
    await openPane($, true)
    const tip = !presentation.isFullscreen && presentation.columns >= DOCK_MIN_COLUMNS ? DOCK_TIP : ''

    return { text: `Plan pane opened.${tip}` }
  }
  if (word === 'prune') return runWindowCommand($, 'prune', '')
  if (word === 'sessions') return { text: await sessionsReport($) }
  const windowCommand = /^(add|done|skip|due)(?:\s+|$)(.*)$/s.exec(raw)
  if (windowCommand !== null) return runWindowCommand($, (windowCommand[1] ?? '').toLowerCase(), windowCommand[2] ?? '')
  if (word === 'off' || word === 'on') {
    await update($, enforceSession, () => word === 'on')

    return { text: word === 'on' ? 'Plan enforcement is on.' : 'Plan enforcement is off for this session.' }
  }
  if (word !== 'clear') return { text: USAGE }
  await update($, plan, () => emptyPlan())
  await update($, task, () => EMPTY_TASK)
  await refreshStatus($)

  return { text: 'Plan cleared.' }
}

// Takes `--on <date>` (or `--on=<date>`) out of the words of an add: the words left, and the date
// as written; null when the flag has no date after it.
const takeOnFlag = (words: string[]): { words: string[]; on?: string } | null => {
  const at = words.findIndex(word => word === '--on' || word.startsWith('--on='))
  if (at < 0) return { words }
  const flag = words[at] ?? ''
  const on = flag === '--on' ? words[at + 1] : flag.slice('--on='.length)
  if (on === undefined || on === '') return null

  return { words: words.filter((_, index) => index !== at && !(flag === '--on' && index === at + 1)), on }
}

// `/todo add <kind> <title> [--on <date>]`, `/todo done <ids>`, `/todo skip <ids>`,
// `/todo due <ids> <date|clear>` and `/todo prune` on the window list.
async function runWindowCommand($: EngineInterface, verb: string, rest: string): Promise<{ text: string }> {
  if (verb === 'prune') {
    let pruned: WindowResult | null = null
    await changeWindow($, list => {
      pruned = pruneDone(list)

      return pruned.list
    })
    await refreshStatus($)

    return { text: windowReply(verb, pruned) }
  }
  if (verb === 'add') {
    const [rawKind = '', ...allWords] = rest.trim().split(/\s+/)
    const kind = parseKind(rawKind)
    const flagged = takeOnFlag(allWords)
    if (kind === null || flagged === null) return { text: USAGE }
    const day = flagged.on === undefined ? undefined : readDue(flagged.on, await today($))
    if (day !== undefined && 'error' in day) return { text: `${day.error} Nothing was added.` }
    const due = day?.due ?? undefined
    let reply = ''
    await changeWindow($, list => {
      const added = addItem(list, kind, flagged.words.join(' '), due)
      if ('error' in added) {
        reply = `${added.error} Nothing was added.`

        return list
      }
      reply = `Added ${added.id} (${KIND_NAMES[kind]})${due !== undefined ? `, come back on ${due}` : ''}.`

      return added.list
    })
    await refreshStatus($)

    return { text: reply }
  }
  const rawIds = rest.split(/[\s,]+/).filter(id => id !== '')
  if (rawIds.length === 0) return { text: USAGE }
  if (verb === 'due') {
    // The last word is the day; the words before it are the ids.
    const rawDay = rawIds.pop() ?? ''
    if (rawIds.length === 0) return { text: USAGE }
    const day = readDue(rawDay, await today($))
    if ('error' in day) return { text: `${day.error} Nothing was changed.` }
    let dated: WindowResult | null = null
    await changeWindow($, list => {
      dated = setDue(list, rawIds, day.due)

      return dated.list
    })
    await refreshStatus($)

    return { text: windowReply(day.due === null ? 'undue' : 'due', dated, day.due) }
  }
  let result: WindowResult | null = null
  await changeWindow($, list => {
    result = verb === 'done' ? closeItems(list, rawIds) : skipItems(list, rawIds)

    return result.list
  })
  await refreshStatus($)

  return { text: windowReply(verb, result) }
}

const windowReply = (verb: string, result: WindowResult | null, due: string | null = null): string => {
  if (result === null) return 'Nothing was changed.'
  const parts: string[] = []
  const label =
    verb === 'done' ? 'Closed' : verb === 'prune' ? 'Removed' : verb === 'due' ? `Come back on ${due ?? ''}` : verb === 'undue' ? 'Day cleared' : 'Moved down'
  if (result.changed.length > 0) parts.push(`${label}: ${result.changed.join(', ')}.`)
  if (result.unknown.length > 0) parts.push(`Not in the list: ${result.unknown.join(', ')}.`)

  return parts.length === 0 ? 'Nothing was changed.' : parts.join(' ')
}

// A toast failure must never change the deny/allow outcome of the gate. Answers whether it was shown.
function safeToast($: EngineInterface, text: string): boolean {
  try {
    $.ui.toast(text)

    return true
  } catch (error) {
    debugLog($, `window-todo: toast threw ${String(error)}`)

    return false
  }
}

// The gate (D8). Runs for main-loop calls other than the plan tool, inside guard(): any throw,
// including one from the state, allows the call; a toast failure is caught and does not. `denies` counts blocked calls in this turn
// (turn.start resets it); after MAX_DENIES the gate pauses, and the pause toast shows once
// because the pausing call moves `denies` past MAX_DENIES.
async function runGate($: EngineInterface, tool: string, enforceConfig: boolean): Promise<GateDecision> {
  const [stored, session, snapshot] = await Promise.all([read($, planTool), read($, enforceSession), read($, task)])
  const input = {
    tool,
    isPlanTool: false,
    planToolName: stored.name ?? PLAN_TOOL_FULL_NAME,
    enforceConfig,
    enforceSession: session,
    toolRegistered: stored.name !== null,
    toolOffered: stored.offered,
  }
  // Fast path: within a turn `planned` only goes false to true, so a snapshot that allows with no
  // denies counted is final and needs no write. Any other snapshot goes through the transition.
  const early = transition({ ...snapshot, denies: 0 }, input)
  if (early.decision.kind === 'allow') return early.decision
  // The decision and the deny count come from one transition on the value the write is checked
  // against. `update` reruns the reducer when its write misses ifVersion, so `out` is reassigned on
  // every attempt and only the attempt that landed is acted on. Toasts fire after update resolves.
  let out: GateTransition | undefined
  await update($, task, cur => {
    out = transition(cur, input)

    return out.next
  })
  if (out === undefined) {
    debugLog($, `window-todo: gate reducer did not run, allowing ${tool}`)

    return { kind: 'allow' }
  }
  if (out.toast === 'deny') safeToast($, `Blocked ${tool}: no plan yet. /todo off turns this off.`)
  else if (out.toast === 'pause' && out.decision.kind === 'pause') safeToast($, out.decision.toast)

  return out.decision
}

// Tells the person once per session that a task call was not mirrored. The reason is one of the
// fixed DROPPED_* strings. Must run after the mirror's own update() has resolved, never inside a
// reducer. `update` reruns the reducer when its write misses ifVersion, so `won` is reassigned on
// every attempt and only the attempt that flipped false to true toasts. A claim whose toast failed is released.
async function reportDrop($: EngineInterface, reason: string): Promise<void> {
  let won = false
  await update($, dropShown, cur => {
    won = !cur

    return true
  })
  // A toast that did not show gives the claim back, so the next drop can still tell the person.
  if (won && !safeToast($, `Plan not updated: ${reason}`)) await update($, dropShown, () => false)
}

// A tool response the narrowing does not know: logged with detail, and reported once.
async function dropUnrecognised($: EngineInterface, name: string): Promise<void> {
  debugLog($, `window-todo: ${name} response not recognised, not mirrored`)
  await reportDrop($, DROPPED_UNRECOGNISED)
}

// Answers a call to the plan tool with the text the model reads. The plan tool's tool.call hook
// answers itself and never calls next(e) (T01 Q1/Q3): a result from the hook reaches the model
// verbatim, and an error is result text starting "Error:".
async function answerPlanCall($: EngineInterface, input: unknown, agentId: string | undefined): Promise<string> {
  // Only the main loop owns the plan; a subagent's call changes nothing.
  if (agentId !== undefined) return NOT_OWNER_TEXT
  const parsed = parsePlanInput(input)
  if ('error' in parsed) return parsed.error
  const now = await $.clock.now()
  let applied = { error: 'Error: plan unchanged.' } as PlanApplied
  await update($, plan, (cur: Plan) => {
    applied = applyPlanOp(cur, parsed.parsed, now)

    return 'error' in applied ? cur : applied.plan
  })
  if ('error' in applied) return applied.error
  if (touchesPlan(parsed.parsed)) await update($, task, onPlanTouched)
  await refreshStatus($)

  return applied.text
}

// Mirrors a successful TaskCreate/TaskUpdate/TodoWrite call into the plan (D10). The call has
// already run; a rejected mapping (a limit, say) leaves the plan alone and is only logged. An
// ignored call (a TaskUpdate for an id the plan does not hold) is also only logged: it changes
// nothing, so it neither counts as having a plan nor redraws the status line.
async function mirror($: EngineInterface, name: string, apply: (cur: Plan, now: number) => IngestResult): Promise<void> {
  const now = await $.clock.now()
  // `update` runs the reducer again when its write misses ifVersion, so every attempt assigns the
  // whole outcome: a result from an earlier attempt must not outlive a retry that differs.
  let outcome = { kind: 'failed', text: 'plan unchanged' } as { kind: 'ok' | 'failed' | 'ignored'; text: string }
  await update($, plan, (cur: Plan) => {
    const out = apply(cur, now)
    if ('error' in out) {
      outcome = { kind: 'failed', text: out.error }

      return cur
    }
    if ('ignored' in out) {
      outcome = { kind: 'ignored', text: out.ignored }

      return cur
    }
    outcome = { kind: 'ok', text: '' }

    return out.plan
  })
  if (outcome.kind === 'failed') {
    debugLog($, `window-todo: ${name} not mirrored: ${outcome.text}`)
    await reportDrop($, DROPPED_NOT_MIRRORED)

    return
  }
  if (outcome.kind === 'ignored') {
    debugLog($, `window-todo: ${name} ignored: ${outcome.text}`)

    return
  }
  await update($, task, onPlanTouched)
  await refreshStatus($)
}

// The call id as the activity reducer should see it: a blank id is absent, so the name fallback applies.
const presentId = (id: string | undefined): string | undefined => (id !== undefined && id.trim() !== '' ? id : undefined)

// Ends the activity a finished call started, by its tool_use_id so a parallel batch keeps the calls
// still running. A subagent's call never started one; it only clears a permission label (its own
// ask may be the one shown) and leaves a main-loop tool phase alone. The plan tool never showed as
// Running.
async function endTool(
  $: EngineInterface,
  tool: string,
  toolUseId: string | undefined,
  agentId: string | undefined,
): Promise<void> {
  if (isPlanTool(tool, (await read($, planTool)).name)) return
  if (agentId !== undefined) {
    // Only redraws when a permission label is up, so an ordinary subagent call stays silent.
    if ((await read($, activity)).phase === 'permission') await applyActivity($, { type: 'permissionEnd' })

    return
  }
  const id = presentId(toolUseId)
  await applyActivity($, tool === ASK_TOOL ? { type: 'questionClose' } : { type: 'toolEnd', tool, ...(id !== undefined ? { id } : {}) })
}

// A call finished: ends its activity, then mirrors a main-loop TaskCreate, TaskUpdate or TodoWrite
// into the plan (D10). The hook only runs for a call that succeeded; a response in a shape the
// narrowing does not know is logged and skipped. `input` and `response` are `unknown` because the
// host types tool_input and tool_response that way; post-tool.ts narrows them.
async function afterTool(
  $: EngineInterface,
  tool: string,
  toolUseId: string | undefined,
  input: unknown,
  response: unknown,
  agentId: string | undefined,
): Promise<void> {
  await endTool($, tool, toolUseId, agentId)
  if (agentId !== undefined) return
  if (tool === 'TaskCreate') {
    const created = taskCreateFrom(input, response)
    if (created === null) return dropUnrecognised($, 'TaskCreate')
    await mirror($, 'TaskCreate', (cur, now) => ingestTaskCreate(cur, created, now))
  } else if (tool === 'TaskUpdate') {
    // The tool said the update failed: nothing to mirror and nothing to report.
    if (taskUpdateFailed(response)) return debugLog($, 'window-todo: TaskUpdate reported failure, not mirrored')
    const updated = taskUpdateFrom(input, response)
    if (updated === null) return dropUnrecognised($, 'TaskUpdate')
    await mirror($, 'TaskUpdate', (cur, now) => ingestTaskUpdate(cur, updated, now))
  } else if (tool === 'TodoWrite') {
    const todos = todosFrom(input, response)
    if (todos === null) return dropUnrecognised($, 'TodoWrite')
    await mirror($, 'TodoWrite', (cur, now) => ingestTodoWrite(cur, todos, now))
  }
}

// Loads the colour saved by `/todo color` into the atom. A store error or a bad value keeps the
// default. Atoms reset on /clear after session.end and no session.start fires for it, so the first
// turn.start after a /clear calls this too.
async function loadSavedAccent($: EngineInterface): Promise<void> {
  await guard($, 'accent load', undefined, async () => {
    const saved = validAccent(await $.store.get(ACCENT_STORE_KEY))
    if (saved !== null) await update($, accentOverride, () => saved)
  })
}

// The observer's state outside the atoms: the user text of each running main-loop turn, the
// answer of the last observed turn, a queue that runs one observation at a time, and a
// generation that /clear and /resume bump so a reply arriving after them is dropped.
const turnTexts = new Map<string, string>()
let lastAnswer = ''
let observerQueue: Promise<unknown> = Promise.resolve()
let observerGeneration = 0

// One observation: the small model reads the turn and the list, and its change is applied.
// A reply that is missing or not a change leaves the list as it was.
async function observeTurn($: EngineInterface, turn: ObserverTurn, generation: number): Promise<void> {
  const list = await currentWindow($)
  const reply = await $.model.complete({
    model: OBSERVER_MODEL,
    system: OBSERVER_SYSTEM,
    prompt: observerPrompt(list, turn),
    effort: OBSERVER_EFFORT,
    maxTokens: OBSERVER_MAX_TOKENS,
    timeoutMs: OBSERVER_TIMEOUT_MS,
  })
  if (!reply.isAnswered) {
    debugLog($, `window-todo: observer got no reply (${reply.reason})`)

    return
  }
  const change = parseObserverReply(reply.text)
  if (change === null) {
    debugLog($, `window-todo: observer reply is not a change: ${reply.text}`)

    return
  }
  if (generation !== observerGeneration) return
  await changeWindow($, current => applyObserverChange(current, change))
  await refreshStatus($)
}

// Runs the observation from a timer, outside the hook, so the answer shows without waiting on
// the model; the queue keeps two turns from racing over the list.
function scheduleObservation($: EngineInterface, turn: ObserverTurn): void {
  const generation = observerGeneration
  $.clock.after(0, () => {
    observerQueue = observerQueue.then(() => guard($, 'observer', undefined, () => observeTurn($, turn, generation)))
  })
}

// Answers one call of the window tool: the change it asked for, then the open items as they are now.
async function answerWindowCall($: EngineInterface, input: unknown, agentId: string | undefined): Promise<string> {
  if (agentId !== undefined) return 'Error: the window list belongs to the main conversation; a subagent cannot change it.'
  const parsed = parseWindowInput(input)
  if ('error' in parsed) return `Error: ${parsed.error}`
  let reply = ''
  const day = 'due' in parsed && parsed.due !== undefined ? readDue(parsed.due, await today($)) : undefined
  if (day !== undefined && 'error' in day) return `Error: ${day.error} Nothing was changed.`
  if (parsed.op === 'add') {
    const due = day?.due ?? undefined
    await changeWindow($, list => {
      const added = addItem(list, parsed.kind, parsed.title, due)
      if ('error' in added) {
        reply = `Error: ${added.error} Nothing was added.`

        return list
      }
      reply = `Added ${added.id}.`

      return added.list
    })
  } else if (parsed.op === 'done' || parsed.op === 'skip') {
    let result: WindowResult | null = null
    const ids = parsed.ids
    const verb = parsed.op
    await changeWindow($, list => {
      result = verb === 'done' ? closeItems(list, ids) : skipItems(list, ids)

      return result.list
    })
    reply = windowReply(verb, result)
  } else if (parsed.op === 'due') {
    let dated: WindowResult | null = null
    const ids = parsed.ids
    const due = day?.due ?? null
    await changeWindow($, list => {
      dated = setDue(list, ids, due)

      return dated.list
    })
    reply = windowReply(due === null ? 'undue' : 'due', dated, due)
  } else if (parsed.op === 'prune') {
    let pruned: WindowResult | null = null
    await changeWindow($, list => {
      pruned = pruneDone(list)

      return pruned.list
    })
    reply = windowReply('prune', pruned)
  }
  await refreshStatus($)

  return [reply, describeOpenWindow(await currentWindow($))].filter(part => part !== '').join('\n')
}

export const register: Register = (on, options) => {
  // A missing value counts as on (D8).
  const enforceConfig = options.enforce !== false
  // Effective accent = saved `/todo color` (accentOverride) ?? plugin option ?? default; see resolveAccent.
  const accentConfig = resolveAccent(null, options.accentColor)

  on('session.start', async ($, e, next) => {
    // Load the colour saved by `/todo color`. A store error or a bad value keeps the default.
    await loadSavedAccent($)
    await guard($, 'window load', undefined, async () => {
      await sweepWindows($)
      await currentWindow($)
      await refreshStatus($)
    })
    // Under the tmux launcher the terminal pane shows the plan, so the pane inside Claude does not
    // open unasked (`/todo` still opens it).
    const externalPane = (await mirrorTarget($)) !== null
    if (externalPane) {
      startInboxPoll($)
      await guard($, 'inbox', undefined, () => applyInbox($))
    }
    await guard($, 'session.start', undefined, async () => {
      try {
        const registered = await $.tool.register({
          name: PLAN_TOOL_SHORT_NAME,
          description: PLAN_TOOL_DESCRIPTION,
          inputSchema: PLAN_INPUT_SCHEMA,
        })
        await update($, planTool, cur => ({ ...cur, name: registered.tool }))
        // The describe answer is cached per session: after a hot reload it may have been computed
        // before this module's pin existed, which leaves the tool deferred behind ToolSearch.
        try {
          $.ui.invalidate('tool.describe')
        } catch (error) {
          $.ui.log(`window-todo: tool.describe invalidate failed ${String(error)}`, { to: 'debug' })
        }
      } catch (error) {
        // The name stays null: the gate and the instruction both fail open without the tool.
        $.ui.log(`window-todo: plan tool registration failed ${String(error)}`, { to: 'debug' })
      }
      try {
        await $.tool.register({
          name: WINDOW_TOOL_SHORT_NAME,
          description: WINDOW_TOOL_DESCRIPTION,
          inputSchema: WINDOW_INPUT_SCHEMA,
        })
      } catch (error) {
        $.ui.log(`window-todo: window tool registration failed ${String(error)}`, { to: 'debug' })
      }
      await $.command.register({
        name: 'todo',
        description: 'Show the plan pane, clear the plan, turn plan enforcement off or on, keep the window list, or list the sessions with open items',
        argumentHint: 'clear | off | on | color <name|#hex|reset> | add | done | skip | due | prune | sessions',
      })
      // The pane opens unasked only on the terminal under a person at the prompt. The host leaves
      // an unasked open undrawn below 110 columns, so the first prompt (an open the person asked
      // for, placed at any width) opens it again if it is still unplaced.
      if (e.isInteractive && e.surface === 'terminal' && !externalPane) {
        await update($, firstPromptOpen, () => 'armed')
        await openPane($)
      }
    })

    return next(e)
  })

  on('command.run', { command: 'todo' }, async ($, e) =>
    guard($, 'command.run', { text: 'Todo command failed.' }, () => runTodoCommand($, e.args, e.presentation)),
  )

  // Without the pin the tool is deferred behind ToolSearch and the model does not see it on
  // turn one (T01 Q2).
  on('tool.describe', async ($, e, next) => {
    const stored = await guard($, 'tool.describe', null as string | null, async () => (await read($, planTool)).name)
    if (!isPlanTool(e.tool, stored) && e.tool !== WINDOW_TOOL_FULL_NAME) return next(e)

    return { ...e, isDeferred: false }
  })

  // Session activity (T09). Observe-only hooks: each records an event and returns the event it was
  // given, unchanged; a guard failure never blocks or alters the call. The tool.call and
  // PostToolUse hooks below record tool start and end.
  //
  // The permission signal. Recorded before next: the chain may wait on the dialog itself.
  // Repeating permissionAsk is idempotent in the reducer.
  on('classic.PermissionRequest', async ($, e, next) => {
    await guard($, 'PermissionRequest', undefined, () => applyActivity($, { type: 'permissionAsk', tool: e.tool_name }))

    return next(e)
  })

  // A denied permission never reaches PostToolUse, so this ends the call's activity and clears the
  // permission label that would otherwise stay up for the rest of the turn.
  on('classic.PermissionDenied', async ($, e, next) => {
    await guard($, 'PermissionDenied', undefined, async () => {
      await endTool($, e.tool_name, e.tool_use_id, e.agent_id)
      if (e.agent_id === undefined) await endPermissionFor($, e.tool_name)
    })

    return next(e)
  })

  on('classic.SubagentStart', async ($, e, next) => {
    await guard($, 'SubagentStart', undefined, () => applyActivity($, { type: 'subagentStart', id: e.agent_id }))

    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    await guard($, 'SubagentStop', undefined, () => applyActivity($, { type: 'subagentStop', id: e.agent_id }))

    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    await guard($, 'StopFailure', undefined, () =>
      applyActivity($, { type: 'stopFailure', detail: e.error_details ?? e.error }),
    )

    return next(e)
  })

  // Only the notification type is logged for now (spike: only permission_prompt observed).
  on('classic.Notification', async ($, e, next) => {
    await guard($, 'Notification', undefined, () => {
      debugLog($, `window-todo: notification ${clean(e.notification_type)}`)
    })

    return next(e)
  })

  // A subagent's compaction carries agent_id and is not shown.
  on('classic.PreCompact', async ($, e, next) => {
    if (e.agent_id === undefined) await guard($, 'compact start', undefined, () => applyActivity($, { type: 'compactStart' }))

    return next(e)
  })

  on('classic.PostCompact', async ($, e, next) => {
    if (e.agent_id === undefined) await guard($, 'compact end', undefined, () => applyActivity($, { type: 'compactEnd' }))

    return next(e)
  })

  // The subagent's turn.complete carries agentId; the reducer ignores it (T01 Q7).
  on('turn.complete', async ($, e, next) => {
    await guard($, 'turn.complete', undefined, () =>
      applyActivity($, { type: 'turnComplete', reason: e.reason, agentId: e.agentId }),
    )
    if (e.agentId === undefined) {
      // The end of a turn: the terminal pane gets the final state now rather than after the interval.
      await publishMirror($, () => snapshotOf($), true)
      const userText = turnTexts.get(e.turnId) ?? ''
      turnTexts.delete(e.turnId)
      if (e.reason === 'answer') {
        const turn: ObserverTurn = { userText, answer: e.answer, previousAnswer: lastAnswer }
        lastAnswer = e.answer
        await guard($, 'observer schedule', undefined, () => scheduleObservation($, turn))
      }
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // The next session (a /clear, or the one /resume opens) loads its own list on first use. A
    // /clear first leaves the open items for it; a /resume keeps the resumed session's own list.
    if (e.reason === 'clear' || e.reason === 'resume') {
      observerGeneration += 1
      lastAnswer = ''
      turnTexts.clear()
      if (e.reason === 'clear') await guard($, 'window carry', undefined, () => stashCarry($, e.sessionId))
      else await guard($, 'window carry', undefined, () => dropCarry($))
      await guard($, 'window forget', undefined, () => forgetWindow($))
    }
    if (e.reason === 'clear') {
      await guard($, 'session.end', undefined, () => applyActivity($, { type: 'sessionClear' }))
      await guard($, 'session.end', undefined, () => update($, dropShown, () => false))
    }

    return next(e)
  })

  // The gate and the start of the activity. The catch-all form is used because the registered name
  // is known only after session.start.
  //
  // The host refuses two tool.call hooks without a matcher, so this is the only one. It passes
  // every call on with next(e) except a gate deny. Subagent calls and the plan tool go straight to
  // next(e): the plan tool is answered by the matcher hook below, which is registered after this
  // one so that this one sees the call first. Other main-loop calls run the gate and, once
  // allowed, record Running (or Waiting for your answer). The end of the call is recorded by
  // classic.PostToolUse and classic.PostToolUseFailure.
  on('tool.call', async ($, e, next) => {
    const kind = await guard($, 'tool.call', 'skip' as 'skip' | 'tool' | 'question', async () => {
      if (e.agentId !== undefined) return 'skip'
      if (isPlanTool(e.tool, (await read($, planTool)).name)) return 'skip'

      return e.tool === ASK_TOOL ? 'question' : 'tool'
    })
    if (kind !== 'tool' && kind !== 'question') return next(e)
    // A guard failure allows the call.
    const gated = await guard($, 'gate', { kind: 'allow' } as GateDecision, () => runGate($, e.tool, enforceConfig))
    // This text is gate.ts's denyText without the tool name (the hook must return a fixed string);
    // register.test.ts checks the two stay in step.
    if (gated.kind === 'deny') {
      return { deny: 'Blocked: there is no plan for this task yet. Call mcp__window-todo__plan with {"op":"set","title":"<task>","nodes":[{"title":"<step>"}]} first, then retry the tool. If the tool is not loaded, load it first with ToolSearch (query "select:mcp__window-todo__plan").' }
    }
    // A denied call never shows as Running.
    // AskUserQuestion only opens the question phase; it has no running entry to end.
    const id = presentId(e.tool_use_id)
    const open: ActivityEvent =
      kind === 'question' ? { type: 'questionOpen' } : { type: 'toolStart', tool: e.tool, ...(id !== undefined ? { id } : {}) }
    await guard($, 'tool start', undefined, () => applyActivity($, open))

    return next(e)
  })

  // The plan tool. The API serves a plugin's own tool only from a tool.call hook, so this one answers
  // every call to it and never reads `next`. The model reads the returned text as the tool result.
  on('tool.call', { tool: 'mcp__window-todo__window' }, async ($, e) => {
    const text = await guard($, 'window tool', 'Error: the window tool failed. Try again.', () =>
      answerWindowCall($, e, e.agentId),
    )

    return { result: text }
  })

  // A question left only in the reply scrolls away: an answer that ends on one while the window
  // list holds no open Q item is sent back once (after sirkitree/pinboard).
  on('classic.Stop', async ($, e, next) => {
    const ran = await next(e)
    if (ran.block || e.stop_hook_active || !asksUser(e.last_assistant_message ?? '')) return ran
    const hasQuestion = await guard($, 'stop', true, async () => hasOpenQuestion(await currentWindow($)))

    return hasQuestion ? ran : { ...ran, block: STOP_NUDGE }
  })

  on('tool.call', { tool: 'mcp__window-todo__plan' }, async ($, e) => {
    const text = await guard($, 'plan tool', 'Error: the plan tool failed. Try again.', () =>
      answerPlanCall($, e, e.agentId),
    )

    return { result: text }
  })

  // The end of a call, and D10: mirror TaskCreate, TaskUpdate and TodoWrite into the tree. The hook
  // runs after the tool succeeded and changes nothing in what the model sees.
  on('classic.PostToolUse', async ($, e, next) => {
    await guard($, 'PostToolUse', undefined, () =>
      afterTool($, e.tool_name, e.tool_use_id, e.tool_input, e.tool_response, e.agent_id),
    )

    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    await guard($, 'PostToolUseFailure', undefined, () => endTool($, e.tool_name, e.tool_use_id, e.agent_id))

    return next(e)
  })

  // The instruction is added only when the plan tool is in the request's tool list. The pin
  // (tool.describe above) always applies to a registered plan tool, so membership in e.tools
  // means the tool is loaded. The name found here also repairs planTool after a /clear.
  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)

    return guard($, 'prompt.compose', result, async () => {
      const stored = (await read($, planTool)).name
      const found = [stored, PLAN_TOOL_FULL_NAME].find(n => n !== null && e.tools.includes(n)) ?? null
      await update($, planTool, cur => ({ name: found ?? cur.name, offered: found !== null }))
      if (found === null) return result

      return {
        sections: [
          ...result.sections.filter(s => s.id !== INSTRUCTION_ID),
          { id: INSTRUCTION_ID, text: INSTRUCTION_TEXT(found), scope: 'session' as const },
        ],
      }
    })
  })

  on('prompt.submit', async ($, e, next) => {
    await guard($, 'inbox', undefined, () => applyInbox($))
    await guard($, 'first prompt open', undefined, async () => {
      if ((await read($, firstPromptOpen)) !== 'armed') return
      await update($, firstPromptOpen, () => 'done')
      if (!(await $.ui.panes()).some(pane => pane.id === PANE && pane.isPlaced)) await openPane($)
    })

    return next(e)
  })

  // turn.start fires once per prompt of the main loop and not for subagents (T01 Q7).
  on('turn.start', async ($, e, next) => {
    turnTexts.set(e.turnId, e.text)
    if ((await read($, accentOverride)) === null) await loadSavedAccent($)
    await guard($, 'turn.start', undefined, async () => {
      const current = await read($, plan)
      await update($, task, t => onNewPrompt(t, current, e.text))
    })
    await guard($, 'turn.start activity', undefined, () => applyActivity($, { type: 'turnStart' }))
    // After a /resume this is the first point where $.session.id() names the resumed session.
    await guard($, 'window load', undefined, async () => {
      await currentWindow($)
      await refreshStatus($)
    })
    await guard($, 'inbox', undefined, () => applyInbox($))
    // D12: the plan rides each new prompt as a user-role row the model reads (the person does not
    // see it as typed), which also resyncs ids after a compaction.
    await guard($, 'plan context', undefined, async () => {
      const name = (await read($, planTool)).name ?? PLAN_TOOL_FULL_NAME
      const text = planContext(await read($, plan), name, formatForModel)
      if (text !== undefined) await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
    })

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) =>
    guard(
      $,
      'ui.render',
      () => {
        const { Text } = $.ui.resolve(e)
        return <Text>Plan failed to draw.</Text>
      },
      async () => {
        const { Box, Text } = $.ui.resolve(e)
        const [p, a, override, w, day] = await Promise.all([
          read($, plan),
          read($, activity),
          read($, accentOverride),
          readWindow($),
          today($),
        ])
        // The engine clips the body to scroll.bodyRows, so the tree must fit that and not the
        // whole terminal, or the bottom (usually the current step) is cut off silently.
        const bodyRows = e.props.scroll?.bodyRows ?? 0
        const maxLines = bodyRows > 0 ? bodyRows : Math.max(6, (e.viewport?.rows ?? PANE_ROWS) - 4)
        // bodyColumns is the room inside the pane frame; the viewport is the whole terminal.
        const width = e.props.bodyColumns > 0 ? e.props.bodyColumns : DEFAULT_WIDTH
        const accent = override ?? accentConfig
        // The host keeps the size a pane opened at, and a change of height alone does not redraw
        // it. A render that sees another terminal size, placement or plan height re-opens it.
        // Fired and not awaited: the re-open closes the instance being drawn. Main view only.
        if (e.viewport !== undefined && e.props.view?.agentId === undefined) {
          const fit: PaneFit = {
            columns: e.viewport.columns,
            rows: e.viewport.rows,
            placement: e.props.placement,
            wantRows: wantRows(p, a, w),
          }
          const prev = await read($, paneFit)
          if (needsRefit(prev, fit)) {
            void guard($, 'refit pane', undefined, () => refitPane($, fit))
          }
        }

        return (
          <Box flexDirection="column">
            {paneLines(p, a, w, { maxLines, width, accent }, day).map((line, i) => (
              <Text key={`line-${i}`} wrap="truncate-end">
                {line.segments.length === 1 && line.text === ''
                  ? ' '
                  : line.segments.map((s, k) => (
                      <Text
                        key={`seg-${k}`}
                        color={s.color}
                        bold={s.bold}
                        dimColor={s.dim}
                        strikethrough={s.strikethrough}
                      >
                        {s.text}
                      </Text>
                    ))}
              </Text>
            ))}
          </Box>
        )
      },
    ),
  )
}
