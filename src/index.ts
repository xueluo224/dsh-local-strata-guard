/**
 * Host half of dsh-local-strata-guard.
 *
 * This layer only adapts DSH's prompt and tool hooks to the pure state
 * machine in guard-state-machine.ts. No runtime package imports are needed:
 * the plugin builds the small notice-object shape itself, mirroring
 * createUserMessage, so the bundle stays Host-only and dependency-free.
 */

import { randomUUID } from 'node:crypto'
import type {
  ConvergenceReason,
  GuardConfig,
  GuardState,
  GuardTelemetryEvent,
  ModelSelection,
  PostExecuteInput,
} from './guard-state-machine.js'
import {
  GUARD_NOTICE_SOURCE,
  GUARD_SYSTEM_PROMPT,
  createInitialGuardState,
  handlePostExecute,
  handlePreExecute,
  handlePreStep,
  isTargetModelSelection,
  validateGuardConfig,
} from './guard-state-machine.js'

export const name = 'local-strata-guard'
export const inject = ['tools', 'systemPrompt']

/** Stable section identity and early placement before tool guidance. */
export const GUARD_SECTION_NAME = 'local-strata-guard:stop-loss'
export const GUARD_SECTION_ORDER = 50

export interface ModelSelectionLike {
  readonly provider?: string
  readonly model?: string
}

export interface RequestHeaderLike {
  readonly config?: ModelSelectionLike
}

interface SessionEventLike {
  readonly type?: string
  readonly data?: {
    readonly turn?: number
    readonly step?: number
  }
}

export interface SessionLike {
  requestHeader?(): RequestHeaderLike | undefined
  snapshotEvents?(): readonly unknown[]
}

export interface AgentLike {
  readonly id?: string
  readonly session?: SessionLike
}

export interface PromptContextLike {
  readonly modelSelection?: ModelSelectionLike
  readonly agent?: AgentLike
}

export interface PromptSectionLike {
  readonly name: string
  readonly order: number
  readonly interpolate?: boolean
  readonly text: string | ((context: PromptContextLike) => string)
}

interface LoggerLike {
  info(message: string): void
  warn?(message: string): void
}

export interface ToolExecutionLike {
  readonly name: string
  readonly agent?: AgentLike
  readonly parent?: unknown
  readonly arguments?: unknown
}

export interface ToolResultLike {
  readonly isError: boolean
  readonly error?: {
    readonly message?: string
    readonly info?: {
      readonly code?: string
      readonly reason?: string
    }
  }
  readonly content?: readonly unknown[]
}

export interface PostToolDecisionLike {
  readonly kind: 'accept' | 'block'
  readonly additionalContexts?: readonly unknown[]
  readonly [key: string]: unknown
}

export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: { name: string; code: string } }

interface PreStepPayloadLike {
  readonly agent: AgentLike
  readonly messages: readonly unknown[]
  readonly turn: number
  readonly step: number
}

type PreStepListener = (
  payload: PreStepPayloadLike,
  next: () => Promise<unknown>,
) => unknown

type PostExecuteListener = (
  exec: ToolExecutionLike,
  result: ToolResultLike,
  next: () => Promise<PostToolDecisionLike>,
) => Promise<PostToolDecisionLike>

type PreExecuteListener = (
  exec: ToolExecutionLike,
  next: () => Promise<PreToolDecisionLike>,
) => Promise<PreToolDecisionLike>

/** Structural subset of the Cordis context used by this Host-only plugin. */
export interface PluginContextLike {
  readonly systemPrompt: {
    section(section: PromptSectionLike): () => void
  }
  readonly logger?: LoggerLike
  effect(callback: () => () => void, label?: string): () => void
  on(event: 'agent/pre-step', listener: PreStepListener): () => void
  on(event: 'tools/post-execute', listener: PostExecuteListener): () => void
  on(event: 'tools/pre-execute', listener: PreExecuteListener): () => void
}

interface GuardNoticeMessageLike {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: 'local-strata-guard'
    readonly form: 'notice'
    readonly summary: string
  }
}

function routeOf(agent: AgentLike | undefined): ModelSelection | undefined {
  const config = agent?.session?.requestHeader?.()?.config
  if (!config) return undefined
  return { provider: config.provider, model: config.model }
}

function latestPosition(agent: AgentLike): { turn: number; step: number } {
  const events = agent.session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEventLike | undefined
    if (event?.type !== 'step/start') continue
    const turn = event.data?.turn
    const step = event.data?.step
    if (typeof turn === 'number' && typeof step === 'number') return { turn, step }
  }
  return { turn: 0, step: 0 }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as unknown as Record<string, unknown>)) {
      deepFreeze((value as unknown as Record<string, unknown>)[key])
    }
  }
  return value
}

function createNoticeMessage(text: string, summary: string): GuardNoticeMessageLike {
  return deepFreeze({
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: {
      ...GUARD_NOTICE_SOURCE,
      summary,
    },
  })
}

function errorMessageOf(result: ToolResultLike): string | null {
  const infoReason = result.error?.info?.reason
  if (infoReason) return infoReason
  const message = result.error?.message
  if (message) return message
  for (const block of result.content ?? []) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') return candidate.text
  }
  return null
}

function telemetrySummary(
  event: GuardTelemetryEvent,
  config: Readonly<GuardConfig>,
): string {
  return event.reason === 'max_tool_steps'
    ? `工具调用已暂停 · 步数 ${event.toolSteps}/${config.max_tool_steps}`
    : `工具调用已暂停 · 同一错误 ${event.errorCount}/${config.same_error_limit}`
}

function logTelemetry(
  ctx: PluginContextLike,
  agent: AgentLike,
  config: Readonly<GuardConfig>,
  event: GuardTelemetryEvent,
): void {
  const payload = {
    type: 'converged',
    sessionId: agent.id ?? null,
    reason: event.reason as ConvergenceReason,
    turn: event.turn,
    step: event.step,
    toolSteps: event.toolSteps,
    maxToolSteps: config.max_tool_steps,
    errorCount: event.errorCount,
    sameErrorLimit: config.same_error_limit,
    elapsedMs: event.elapsedMs,
  }
  ctx.logger?.info(`local-strata-guard: ${JSON.stringify(payload)}`)
}

function isRealUserMessage(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false
  const source = (message as { source?: unknown }).source
  if (source === null || typeof source !== 'object') return false
  return (source as { kind?: unknown }).kind === 'user'
}

/**
 * Mount the guard on the current Cordis context.
 *
 * @param ctx - Host plugin context.
 * @param rawConfig - The four public guard fields; missing fields use defaults.
 */
export function apply(
  ctx: PluginContextLike,
  rawConfig: Partial<GuardConfig> | null | undefined = {},
): void {
  const config = validateGuardConfig(rawConfig)
  const states = new WeakMap<AgentLike, GuardState>()

  function stateFor(agent: AgentLike): GuardState {
    const existing = states.get(agent)
    if (existing) return existing
    const position = latestPosition(agent)
    const initial = createInitialGuardState(position.turn, position.step, Date.now())
    states.set(agent, initial)
    return initial
  }

  ctx.effect(
    () => ctx.systemPrompt.section({
      name: GUARD_SECTION_NAME,
      order: GUARD_SECTION_ORDER,
      interpolate: false,
      text: (context) => {
        const selection = context.modelSelection ?? routeOf(context.agent)
        return isTargetModelSelection(selection, config) ? GUARD_SYSTEM_PROMPT : ''
      },
    }),
    'local-strata-guard: stop-loss prompt instance',
  )

  // Keep the per-turn position current and reset on a new turn or real user
  // message. Always delegate so later pre-step listeners keep their decision.
  ctx.on('agent/pre-step', ({ agent, messages, turn, step }, next) => {
    const previous = states.get(agent)
    states.set(
      agent,
      handlePreStep(previous, {
        turn,
        step,
        hasUserMessage: messages.some(isRealUserMessage),
        now: Date.now(),
      }),
    )
    return next()
  })

  // Observe and enrich after a dispatched (or denied) top-level call. Never
  // replace another plugin's tool result or context.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    let notice: GuardNoticeMessageLike | undefined
    const agent = exec.agent
    if (agent && isTargetModelSelection(routeOf(agent), config)) {
      const previous = stateFor(agent)
      const input: PostExecuteInput = {
        isTargetModel: true,
        isTopLevelAgent: true,
        isTopLevelTool: exec.parent === undefined,
        step: previous.step,
        toolName: exec.name,
        isError: result.isError,
        errorCode: result.error?.info?.code ?? null,
        errorMessage: errorMessageOf(result),
        now: Date.now(),
      }
      const observed = handlePostExecute(previous, input, config)
      if (observed.state !== previous) states.set(agent, observed.state)
      if (observed.telemetryEvent) {
        logTelemetry(ctx, agent, config, observed.telemetryEvent)
      }
      if (observed.shouldInjectNotice && observed.noticeText) {
        const summary = observed.telemetryEvent
          ? telemetrySummary(observed.telemetryEvent, config)
          : '工具调用已暂停'
        notice = createNoticeMessage(observed.noticeText, summary)
      }
    }

    const downstream = await next()
    if (!notice) return downstream
    return {
      ...downstream,
      additionalContexts: [
        notice,
        ...(downstream.additionalContexts ?? []),
      ],
    }
  })

  // Hard stop in the converged state: only the target's top-level calls are
  // denied. Nested run_code subcalls and unrelated models keep running.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (!agent || exec.parent !== undefined) return next()
    if (!isTargetModelSelection(routeOf(agent), config)) return next()

    const decision = handlePreExecute(
      states.get(agent),
      { isTargetModel: true, isTopLevelAgent: true, isTopLevelTool: true },
      config,
    )
    if (decision.decision === 'allow') return next()
    return {
      kind: 'deny',
      reason: decision.reason,
      info: { name: 'local-strata-guard', code: 'CONVERGED' },
    }
  })
}
