/**
 * Pure state machine for dsh-local-strata-guard.
 *
 * The host glue in `index.ts` owns Cordis hook registration and message
 * creation. This module only transforms plain, JSON-like values so every
 * decision can be tested deterministically with `node:test`.
 */

export interface GuardConfig {
  target_provider: string;
  target_model: string;
  max_tool_steps: number;
  same_error_limit: number;
}

export const DEFAULT_GUARD_CONFIG: Readonly<GuardConfig> = Object.freeze({
  target_provider: 'local',
  target_model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
  max_tool_steps: 6,
  same_error_limit: 2,
});

export type ConvergenceReason = 'max_tool_steps' | 'same_error_limit';

export interface GuardState {
  readonly turn: number;
  readonly step: number;
  readonly countedStep: number | null;
  readonly toolSteps: number;
  readonly errorSig: string | null;
  readonly errorCount: number;
  readonly converged: boolean;
  readonly convergedReason: ConvergenceReason | null;
  readonly turnStartedAt: number;
}

export interface ModelSelection {
  provider?: string;
  model?: string;
}

export interface PreStepInput {
  turn: number;
  step: number;
  hasUserMessage?: boolean;
  now?: number;
}

export interface PostExecuteInput {
  isTargetModel: boolean;
  isTopLevelAgent: boolean;
  isTopLevelTool: boolean;
  step: number;
  toolName: string;
  isError: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  now?: number;
}

export interface GuardNoticeSource {
  readonly kind: 'local-strata-guard';
  readonly form: 'notice';
}

export const GUARD_NOTICE_SOURCE: GuardNoticeSource = Object.freeze({
  kind: 'local-strata-guard',
  form: 'notice',
});

export interface GuardTelemetryEvent {
  readonly reason: ConvergenceReason;
  readonly turn: number;
  readonly step: number;
  readonly toolSteps: number;
  readonly errorCount: number;
  readonly elapsedMs: number;
}

export interface PostExecuteResult {
  state: GuardState;
  shouldInjectNotice: boolean;
  noticeSource: GuardNoticeSource;
  noticeText?: string;
  telemetryEvent?: GuardTelemetryEvent;
}

export interface PreExecuteInput {
  isTargetModel: boolean;
  isTopLevelAgent: boolean;
  isTopLevelTool: boolean;
}

export type PreExecuteDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string };

/**
 * Bookkeeping tools never advance the step budget and are transparent to the
 * error chain: an intervening todo/team/goal update must not hide a loop, and
 * a failing bookkeeping call must not count as a tool failure.
 */
export const TRANSPARENT_TOOLS: ReadonlySet<string> = new Set([
  'todo_write',
  'team_task_update',
  'update_goal',
]);

/**
 * Successful calls to these tools observe new state (a child settled, a job
 * produced output, a user answered), so they reset the error chain and never
 * consume the step budget themselves. A failed call still feeds the error
 * chain but consumes no step.
 */
export const RESET_TOOLS: ReadonlySet<string> = new Set([
  'wait_agent',
  'job_output',
  'ask_user_question',
]);

export const GUARD_SYSTEM_PROMPT = [
  '止损与事实清单规则：',
  '- 先给结论；信息不足时只做 1–2 个最便宜的验证，避免在脑内穷举分支。',
  '- 达到工具步数上限、连续同错受阻或卡住时，停止继续试探，直接汇报：已完成 / 卡点 / 下一步建议。',
  '- 持续在回复或工作摘要中维护事实清单：文件路径、关键接口/配置签名、已验证事实、未解决错误、待办事项。',
].join('\n');

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'target_provider',
  'target_model',
  'max_tool_steps',
  'same_error_limit',
]);

function stringSetting(value: unknown, key: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`local-strata-guard: ${key} must be a non-empty string`);
  }
  return value.trim();
}

function integerSetting(value: unknown, key: string, fallback: number, minimum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`local-strata-guard: ${key} must be an integer >= ${minimum}`);
  }
  return value;
}

/**
 * Validate a raw plugin config and fill missing fields with defaults.
 * Present but invalid values fail loud instead of silently falling back.
 */
export function validateGuardConfig(
  raw: Partial<GuardConfig> | null | undefined = {},
): GuardConfig {
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('local-strata-guard: config must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new TypeError(`local-strata-guard: unknown config key "${key}"`);
    }
  }

  return {
    target_provider: stringSetting(
      raw.target_provider,
      'target_provider',
      DEFAULT_GUARD_CONFIG.target_provider,
    ),
    target_model: stringSetting(
      raw.target_model,
      'target_model',
      DEFAULT_GUARD_CONFIG.target_model,
    ),
    max_tool_steps: integerSetting(
      raw.max_tool_steps,
      'max_tool_steps',
      DEFAULT_GUARD_CONFIG.max_tool_steps,
      1,
    ),
    same_error_limit: integerSetting(
      raw.same_error_limit,
      'same_error_limit',
      DEFAULT_GUARD_CONFIG.same_error_limit,
      2,
    ),
  };
}

export function isTargetModelSelection(
  selection: ModelSelection | undefined | null,
  config: Readonly<GuardConfig>,
): boolean {
  if (!selection) return false;
  return (
    selection.provider === config.target_provider &&
    selection.model === config.target_model
  );
}

export function createInitialGuardState(
  turn = 0,
  step = 0,
  now = Date.now(),
): GuardState {
  return {
    turn,
    step,
    countedStep: null,
    toolSteps: 0,
    errorSig: null,
    errorCount: 0,
    converged: false,
    convergedReason: null,
    turnStartedAt: now,
  };
}

/**
 * Build a deterministic signature for a failed top-level call.
 *
 * The signature is intentionally conservative: the tool name, normalized
 * error code, and one cleaned key error line. Volatile paths, line numbers,
 * timestamps, and hex addresses are replaced so the same failure reached
 * through a slightly different location still collapses to one signature.
 */
export function normalizeErrorSignature(
  toolName: string,
  errorCode?: string | null,
  errorMessage?: string | null,
): string {
  const codePart = (errorCode ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_:-]/g, '');

  const rawMsg = (errorMessage ?? '').replace(/\r\n?/g, '\n');
  const lines = rawMsg
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // Prefer the first line that names the failure; fall back to the first line.
  const keyLine =
    lines.find((line) => /(error|failed|exception|errno|denied|timeout|not found)/i.test(line)) ??
    lines[0] ??
    'unknown_error';

  const cleanedLine = keyLine
    .replace(/\b[A-Za-z]:[\\/][^\s:)]+|\/[^\s:)]+/g, '<path>')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/:\d+(?::\d+)?\b/g, ':<line>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  return `${toolName}|${codePart || 'ERR'}|${cleanedLine}`;
}

export function handlePreStep(
  prevState: GuardState | undefined,
  input: PreStepInput,
): GuardState {
  const now = input.now ?? Date.now();
  const shouldReset =
    !prevState ||
    Boolean(input.hasUserMessage) ||
    input.turn !== prevState.turn;

  if (shouldReset) {
    return createInitialGuardState(input.turn, input.step, now);
  }

  return {
    ...prevState,
    turn: input.turn,
    step: input.step,
  };
}

export function buildConvergenceNotice(
  reason: ConvergenceReason,
  state: GuardState,
  config: Readonly<GuardConfig>,
): string {
  const reasonText =
    reason === 'max_tool_steps'
      ? `本轮顶层工具调用额度已用完（步数 ${state.toolSteps}/${config.max_tool_steps}）`
      : `同一工具的相同错误已连续出现 ${state.errorCount} 次（阈值 ${config.same_error_limit}）`;

  return [
    `[本地 Strata 护航] ${reasonText}。`,
    '请立即停止继续调用工具，基于当前已有观察直接输出：',
    '1. 已完成（含已修改文件、关键接口/配置与已验证事实）',
    '2. 卡点（未解决错误与已排除的尝试）',
    '3. 下一步建议（最小可行动作或需用户确认的选项）',
  ].join('\n');
}

function advanceErrorChain(
  state: GuardState,
  input: PostExecuteInput,
): GuardState {
  if (!input.isError) {
    return state.errorSig === null && state.errorCount === 0
      ? state
      : { ...state, errorSig: null, errorCount: 0 };
  }

  const sig = normalizeErrorSignature(
    input.toolName,
    input.errorCode,
    input.errorMessage,
  );
  const nextCount = state.errorSig === sig ? state.errorCount + 1 : 1;
  return { ...state, errorSig: sig, errorCount: nextCount };
}

export function handlePostExecute(
  prevState: GuardState,
  input: PostExecuteInput,
  rawConfig: Partial<GuardConfig> = {},
): PostExecuteResult {
  const config = validateGuardConfig(rawConfig);

  // Non-target models, calls without an agent, and nested program calls do not
  // participate in either budget or loop statistics.
  if (!input.isTargetModel || !input.isTopLevelAgent || !input.isTopLevelTool) {
    return {
      state: prevState,
      shouldInjectNotice: false,
      noticeSource: GUARD_NOTICE_SOURCE,
    };
  }

  // The denial result of an already-converged turn re-enters post-execute;
  // keep it out of the counters and issue no second notice.
  if (prevState.converged) {
    return {
      state: prevState,
      shouldInjectNotice: false,
      noticeSource: GUARD_NOTICE_SOURCE,
    };
  }

  let nextState: GuardState = { ...prevState, step: input.step };

  if (TRANSPARENT_TOOLS.has(input.toolName)) {
    return {
      state: nextState,
      shouldInjectNotice: false,
      noticeSource: GUARD_NOTICE_SOURCE,
    };
  }

  if (RESET_TOOLS.has(input.toolName)) {
    // Waiting/asking never spends the step budget. Success resets the error
    // chain; failure feeds it without turning the wait into a tool step.
    nextState = input.isError
      ? advanceErrorChain(nextState, input)
      : { ...nextState, errorSig: null, errorCount: 0 };
  } else {
    // A step with several parallel top-level calls consumes one step only.
    if (nextState.countedStep !== input.step) {
      nextState = {
        ...nextState,
        countedStep: input.step,
        toolSteps: nextState.toolSteps + 1,
      };
    }
    nextState = advanceErrorChain(nextState, input);
  }

  let reason: ConvergenceReason | null = null;
  if (nextState.toolSteps >= config.max_tool_steps) {
    reason = 'max_tool_steps';
  } else if (nextState.errorCount >= config.same_error_limit) {
    reason = 'same_error_limit';
  }

  if (!reason) {
    return {
      state: nextState,
      shouldInjectNotice: false,
      noticeSource: GUARD_NOTICE_SOURCE,
    };
  }

  const convergedState: GuardState = {
    ...nextState,
    converged: true,
    convergedReason: reason,
  };
  const now = input.now ?? Date.now();

  return {
    state: convergedState,
    shouldInjectNotice: true,
    noticeSource: GUARD_NOTICE_SOURCE,
    noticeText: buildConvergenceNotice(reason, convergedState, config),
    telemetryEvent: {
      reason,
      turn: convergedState.turn,
      step: convergedState.step,
      toolSteps: convergedState.toolSteps,
      errorCount: convergedState.errorCount,
      elapsedMs: Math.max(0, now - convergedState.turnStartedAt),
    },
  };
}

export function handlePreExecute(
  state: GuardState | undefined,
  input: PreExecuteInput,
  rawConfig: Partial<GuardConfig> = {},
): PreExecuteDecision {
  if (!input.isTargetModel || !input.isTopLevelAgent || !input.isTopLevelTool) {
    return { decision: 'allow' };
  }

  if (!state || !state.converged) {
    return { decision: 'allow' };
  }

  const config = validateGuardConfig(rawConfig);
  const reasonDetail =
    state.convergedReason === 'same_error_limit'
      ? `同一工具的相同错误已连续出现 ${state.errorCount}/${config.same_error_limit} 次`
      : `本轮顶层工具步数已达到 ${state.toolSteps}/${config.max_tool_steps} 步`;

  return {
    decision: 'deny',
    reason: [
      `工具调用已暂停（${reasonDetail}），本轮不能继续调用顶层工具。`,
      '请基于现有观察输出：已完成 / 卡点 / 下一步建议。',
      '发送新消息可重新开始；如需放宽限制，可调整插件配置 max_tool_steps 或 same_error_limit。',
    ].join(' '),
  };
}
