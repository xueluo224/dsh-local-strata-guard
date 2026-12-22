import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GUARD_CONFIG,
  createInitialGuardState,
  handlePostExecute,
  handlePreExecute,
  handlePreStep,
  isTargetModelSelection,
  normalizeErrorSignature,
  validateGuardConfig,
} from '../src/guard-state-machine.js'
import type {
  GuardState,
  PostExecuteInput,
} from '../src/guard-state-machine.js'

const TARGET = {
  isTargetModel: true,
  isTopLevelAgent: true,
  isTopLevelTool: true,
} as const

function success(step: number, toolName = 'run_command', now?: number): PostExecuteInput {
  return {
    ...TARGET,
    step,
    toolName,
    isError: false,
    ...(now === undefined ? {} : { now }),
  }
}

function failure(
  step: number,
  toolName: string,
  errorCode: string,
  errorMessage: string,
  now?: number,
): PostExecuteInput {
  return {
    ...TARGET,
    step,
    toolName,
    isError: true,
    errorCode,
    errorMessage,
    ...(now === undefined ? {} : { now }),
  }
}

describe('guard config and target matching', () => {
  it('fills missing config fields with defaults', () => {
    assert.deepEqual(validateGuardConfig(), {
      target_provider: 'local',
      target_model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
      max_tool_steps: 6,
      same_error_limit: 2,
    })
    assert.deepEqual(validateGuardConfig({ max_tool_steps: 4 }), {
      ...DEFAULT_GUARD_CONFIG,
      max_tool_steps: 4,
    })
  })

  it('fails loud on invalid or unknown config instead of silently falling back', () => {
    assert.throws(() => validateGuardConfig({ target_provider: '  ' }), /target_provider/)
    assert.throws(() => validateGuardConfig({ target_model: 42 as never }), /target_model/)
    assert.throws(() => validateGuardConfig({ max_tool_steps: 0 }), /max_tool_steps/)
    assert.throws(() => validateGuardConfig({ max_tool_steps: 1.5 }), /max_tool_steps/)
    assert.throws(() => validateGuardConfig({ same_error_limit: 1 }), /same_error_limit/)
    assert.throws(
      () => validateGuardConfig({ target_endpoint: 'http://127.0.0.1:8080' } as never),
      /unknown config key/,
    )
  })

  it('matches only the configured provider and model', () => {
    assert.equal(
      isTargetModelSelection(
        { provider: 'local', model: 'qwen4-35b-a3b-gsq-rco-iq2_s' },
        DEFAULT_GUARD_CONFIG,
      ),
      true,
    )
    assert.equal(
      isTargetModelSelection(
        { provider: 'local', model: 'Qwen3.5-9B-Uncensored' },
        DEFAULT_GUARD_CONFIG,
      ),
      false,
    )
    assert.equal(
      isTargetModelSelection(
        { provider: 'deepseek', model: 'qwen4-35b-a3b-gsq-rco-iq2_s' },
        DEFAULT_GUARD_CONFIG,
      ),
      false,
    )
    assert.equal(isTargetModelSelection(undefined, DEFAULT_GUARD_CONFIG), false)
  })
})

describe('step budget', () => {
  it('counts a step with multiple parallel top-level tool calls only once', () => {
    let state: GuardState = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })

    const first = handlePostExecute(state, success(1, 'read_file', 1100))
    state = first.state
    assert.equal(state.toolSteps, 1)
    assert.equal(first.shouldInjectNotice, false)

    const second = handlePostExecute(state, success(1, 'grep_search', 1200))
    state = second.state
    assert.equal(state.toolSteps, 1)
    assert.equal(second.shouldInjectNotice, false)
  })

  it('ignores nested calls and non-target models', () => {
    const initial = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })
    const nested = handlePostExecute(initial, {
      ...success(1),
      isTopLevelTool: false,
    })
    assert.equal(nested.state, initial)
    assert.equal(nested.shouldInjectNotice, false)

    const otherModel = handlePostExecute(initial, {
      ...success(1),
      isTargetModel: false,
    })
    assert.equal(otherModel.state, initial)
    assert.equal(otherModel.shouldInjectNotice, false)

    const noAgent = handlePostExecute(initial, {
      ...success(1),
      isTopLevelAgent: false,
    })
    assert.equal(noAgent.state, initial)
  })

  it('allows 6 top-level tool steps, converges on the 6th result, and denies step 7', () => {
    let state = createInitialGuardState(1, 0, 1000)

    for (let step = 1; step <= 6; step += 1) {
      state = handlePreStep(state, { turn: 1, step, now: 1000 + step * 100 })
      assert.equal(
        handlePreExecute(state, TARGET).decision,
        'allow',
      )

      const post = handlePostExecute(
        state,
        success(step, 'run_command', 1050 + step * 100),
      )
      state = post.state

      if (step < 6) {
        assert.equal(state.converged, false)
        assert.equal(post.shouldInjectNotice, false)
      } else {
        assert.equal(state.converged, true)
        assert.equal(state.convergedReason, 'max_tool_steps')
        assert.equal(post.shouldInjectNotice, true)
        assert.equal(post.noticeSource.kind, 'local-strata-guard')
        assert.equal(post.noticeSource.form, 'notice')
        assert.match(post.noticeText ?? '', /6\/6/)
        assert.equal(post.telemetryEvent?.reason, 'max_tool_steps')
        assert.equal(post.telemetryEvent?.toolSteps, 6)
        assert.equal(post.telemetryEvent?.elapsedMs, 650)
      }
    }

    state = handlePreStep(state, { turn: 1, step: 7, now: 2000 })
    const pre7 = handlePreExecute(state, TARGET)
    assert.equal(pre7.decision, 'deny')
    if (pre7.decision === 'deny') {
      assert.match(pre7.reason, /6\/6/)
      assert.match(pre7.reason, /已完成 \/ 卡点 \/ 下一步建议/)
    }

    const deniedResult = handlePostExecute(state, {
      ...TARGET,
      step: 7,
      toolName: 'run_command',
      isError: true,
      errorCode: 'CONVERGED',
      errorMessage: 'denied by guard',
      now: 2010,
    })
    assert.equal(deniedResult.state, state)
    assert.equal(deniedResult.state.toolSteps, 6)
    assert.equal(deniedResult.shouldInjectNotice, false)
  })

  it('allows non-target, non-top-level, and not-yet-converged pre-execute calls', () => {
    const fresh = createInitialGuardState(1, 1, 1000)
    assert.equal(handlePreExecute(undefined, TARGET).decision, 'allow')
    assert.equal(handlePreExecute(fresh, TARGET).decision, 'allow')
    assert.equal(
      handlePreExecute({ ...fresh, converged: true, convergedReason: 'max_tool_steps' }, {
        ...TARGET,
        isTargetModel: false,
      }).decision,
      'allow',
    )
    assert.equal(
      handlePreExecute({ ...fresh, converged: true, convergedReason: 'max_tool_steps' }, {
        ...TARGET,
        isTopLevelTool: false,
      }).decision,
      'allow',
    )
  })
})

describe('same-error loop breaker', () => {
  it('triggers convergence on the 2nd normalized occurrence of the same tool error', () => {
    let state = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })

    const first = handlePostExecute(
      state,
      failure(
        1,
        'run_command',
        'ENOENT',
        'Error at E:\\project\\a.ts:42: ENOENT: no such file or directory',
        1200,
      ),
    )
    state = first.state
    assert.equal(state.errorCount, 1)
    assert.equal(state.converged, false)
    assert.equal(first.shouldInjectNotice, false)

    state = handlePreStep(state, { turn: 1, step: 2, now: 1300 })
    const second = handlePostExecute(
      state,
      failure(
        2,
        'run_command',
        'ENOENT',
        'Error at E:\\project\\b.ts:99: ENOENT: no such file or directory',
        1500,
      ),
    )
    state = second.state
    assert.equal(state.errorCount, 2)
    assert.equal(state.converged, true)
    assert.equal(state.convergedReason, 'same_error_limit')
    assert.equal(second.shouldInjectNotice, true)
    assert.match(second.noticeText ?? '', /相同错误/)
    assert.equal(second.telemetryEvent?.reason, 'same_error_limit')
    assert.equal(second.telemetryEvent?.errorCount, 2)

    const blocked = handlePreExecute(state, TARGET)
    assert.equal(blocked.decision, 'deny')
    if (blocked.decision === 'deny') assert.match(blocked.reason, /2\/2/)
  })

  it('does not merge different tools, different error codes, or a success in between', () => {
    let state = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })
    state = handlePostExecute(
      state,
      failure(1, 'run_command', 'ENOENT', 'Error: ENOENT: missing file', 1100),
    ).state

    // Same code and text, different tool.
    state = handlePreStep(state, { turn: 1, step: 2, now: 1200 })
    state = handlePostExecute(
      state,
      failure(2, 'read_file', 'ENOENT', 'Error: ENOENT: missing file', 1300),
    ).state
    assert.equal(state.errorCount, 1)
    assert.equal(state.converged, false)

    // Same tool and text, different code.
    state = handlePreStep(state, { turn: 1, step: 3, now: 1400 })
    state = handlePostExecute(
      state,
      failure(3, 'read_file', 'EACCES', 'Error: ENOENT: missing file', 1500),
    ).state
    assert.equal(state.errorCount, 1)

    // Same signature after a success must start again from one.
    state = handlePreStep(state, { turn: 1, step: 4, now: 1600 })
    state = handlePostExecute(state, success(4, 'read_file', 1700)).state
    assert.equal(state.errorCount, 0)
    state = handlePreStep(state, { turn: 1, step: 5, now: 1800 })
    state = handlePostExecute(
      state,
      failure(5, 'read_file', 'EACCES', 'Error: ENOENT: missing file', 1900),
    ).state
    assert.equal(state.errorCount, 1)
    assert.equal(state.converged, false)
  })

  it('normalizes noisy paths, line numbers, timestamps, and hex addresses', () => {
    const sigA = normalizeErrorSignature(
      'run_code',
      'ERR_SCRIPT',
      'TypeError at /workspace/src/app.ts:128: cannot read property 0x7fff12ab at 2026-12-22T23:00:00Z',
    )
    const sigB = normalizeErrorSignature(
      'run_code',
      'ERR_SCRIPT',
      'TypeError at /workspace/src/other.ts:4: cannot read property 0x998811aa at 2026-12-23T01:02:03Z',
    )
    assert.equal(sigA, sigB)
    assert.match(sigA, /^run_code\|ERR_SCRIPT\|/)
    assert.equal(
      normalizeErrorSignature('tool', undefined, ''),
      'tool|ERR|unknown_error',
    )
  })
})

describe('exempt tools, transparent tools, and resets', () => {
  it('treats todo_write as transparent for both steps and the error chain', () => {
    let state = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })
    state = handlePostExecute(
      state,
      failure(1, 'run_command', 'EXIT_1', 'Command failed with exit code 1', 1050),
    ).state
    assert.equal(state.toolSteps, 1)
    assert.equal(state.errorCount, 1)

    state = handlePreStep(state, { turn: 1, step: 2, now: 1100 })
    state = handlePostExecute(state, success(2, 'todo_write', 1150)).state
    assert.equal(state.toolSteps, 1)
    assert.equal(state.errorCount, 1)
    assert.equal(state.errorSig !== null, true)
  })

  it('lets successful wait_agent, job_output, and ask_user_question reset errors without costing a step', () => {
    for (const toolName of ['wait_agent', 'job_output', 'ask_user_question']) {
      let state = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })
      state = handlePostExecute(
        state,
        failure(1, 'run_command', 'EXIT_1', 'Command failed with exit code 1', 1050),
      ).state
      assert.equal(state.toolSteps, 1)
      assert.equal(state.errorCount, 1)

      state = handlePreStep(state, { turn: 1, step: 2, now: 1100 })
      const reset = handlePostExecute(state, success(2, toolName, 1150))
      state = reset.state
      assert.equal(state.toolSteps, 1, `${toolName} must not consume a step`)
      assert.equal(state.errorCount, 0, `${toolName} success must reset errors`)
      assert.equal(state.errorSig, null)
      assert.equal(reset.shouldInjectNotice, false)
    }
  })

  it('counts failed reset tools in the error chain but not in the step budget', () => {
    let state = handlePreStep(undefined, { turn: 1, step: 1, now: 1000 })
    state = handlePostExecute(
      state,
      failure(1, 'job_output', 'JOB_FAILED', 'Error: job output failed', 1100),
    ).state
    assert.equal(state.toolSteps, 0)
    assert.equal(state.errorCount, 1)

    state = handlePreStep(state, { turn: 1, step: 2, now: 1200 })
    const second = handlePostExecute(
      state,
      failure(2, 'job_output', 'JOB_FAILED', 'Error: job output failed', 1300),
    )
    assert.equal(second.state.toolSteps, 0)
    assert.equal(second.state.errorCount, 2)
    assert.equal(second.state.converged, true)
    assert.equal(second.state.convergedReason, 'same_error_limit')
  })

  it('resets all state on a real user message or a new turn', () => {
    let state: GuardState = {
      turn: 1,
      step: 6,
      countedStep: 6,
      toolSteps: 6,
      errorSig: 'run_command|ERR|fail',
      errorCount: 2,
      converged: true,
      convergedReason: 'max_tool_steps',
      turnStartedAt: 1000,
    }

    state = handlePreStep(state, {
      turn: 1,
      step: 7,
      hasUserMessage: true,
      now: 5000,
    })
    assert.equal(state.converged, false)
    assert.equal(state.convergedReason, null)
    assert.equal(state.toolSteps, 0)
    assert.equal(state.errorCount, 0)
    assert.equal(state.errorSig, null)
    assert.equal(state.step, 7)
    assert.equal(state.turnStartedAt, 5000)

    state = { ...state, converged: true, toolSteps: 6 }
    state = handlePreStep(state, { turn: 2, step: 1, now: 6000 })
    assert.equal(state.turn, 2)
    assert.equal(state.step, 1)
    assert.equal(state.converged, false)
    assert.equal(state.toolSteps, 0)
    assert.equal(state.turnStartedAt, 6000)
  })
})
