import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  GUARD_SECTION_NAME,
  GUARD_SECTION_ORDER,
  apply,
} from '../src/index.js'
import type {
  AgentLike,
  PluginContextLike,
  PostToolDecisionLike,
  PromptSectionLike,
  ToolExecutionLike,
  ToolResultLike,
} from '../src/index.js'
import { GUARD_SYSTEM_PROMPT } from '../src/guard-state-machine.js'

type Listener = (...args: any[]) => any

class FakeContext {
  readonly sections: PromptSectionLike[] = []
  readonly listeners = new Map<string, Listener[]>()
  readonly disposers: Array<() => void> = []
  readonly logs: string[] = []

  readonly systemPrompt = {
    section: (section: PromptSectionLike): (() => void) => {
      this.sections.push(section)
      return () => {
        const index = this.sections.indexOf(section)
        if (index >= 0) this.sections.splice(index, 1)
      }
    },
  }

  readonly logger = {
    info: (message: string): void => {
      this.logs.push(message)
    },
  }

  effect(callback: () => () => void, _label?: string): () => void {
    const dispose = callback()
    this.disposers.push(dispose)
    return dispose
  }

  on(event: string, listener: Listener): () => void {
    const listeners = this.listeners.get(event) ?? []
    listeners.push(listener)
    this.listeners.set(event, listeners)
    const dispose = (): void => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    }
    this.disposers.push(dispose)
    return dispose
  }

  disposeAll(): void {
    for (const dispose of [...this.disposers].reverse()) dispose()
    this.disposers.length = 0
  }
}

function asContext(ctx: FakeContext): PluginContextLike {
  return ctx as unknown as PluginContextLike
}

function makeAgent(
  provider = 'local',
  model = 'qwen4-35b-a3b-gsq-rco-iq2_s',
): AgentLike {
  const header = { config: { provider, model } }
  return {
    id: `session-${provider}-${model}`,
    session: {
      requestHeader: () => header,
      snapshotEvents: () => [],
    },
  }
}

async function runPreStep(
  ctx: FakeContext,
  agent: AgentLike,
  turn: number,
  step: number,
  messages: unknown[] = [],
): Promise<number> {
  const listener = ctx.listeners.get('agent/pre-step')?.at(-1)
  assert.ok(listener, 'agent/pre-step listener must be registered')
  let nextCalls = 0
  await listener(
    { agent, messages, turn, step },
    async () => {
      nextCalls += 1
      return { kind: 'enter', messages }
    },
  )
  return nextCalls
}

async function runPostExecute(
  ctx: FakeContext,
  exec: ToolExecutionLike,
  result: ToolResultLike = { isError: false },
  downstream: PostToolDecisionLike = { kind: 'accept' },
): Promise<{ decision: PostToolDecisionLike; nextCalls: number }> {
  const listener = ctx.listeners.get('tools/post-execute')?.at(-1)
  assert.ok(listener, 'tools/post-execute listener must be registered')
  let nextCalls = 0
  const decision = await listener(exec, result, async () => {
    nextCalls += 1
    return downstream
  }) as PostToolDecisionLike
  return { decision, nextCalls }
}

async function runPreExecute(
  ctx: FakeContext,
  exec: ToolExecutionLike,
): Promise<{ decision: { kind: string; reason?: string; info?: { name?: string; code?: string } }; nextCalls: number }> {
  const listener = ctx.listeners.get('tools/pre-execute')?.at(-1)
  assert.ok(listener, 'tools/pre-execute listener must be registered')
  let nextCalls = 0
  const decision = await listener(exec, async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }) as { kind: string; reason?: string; info?: { name?: string; code?: string } }
  return { decision, nextCalls }
}

describe('Host hook wiring', () => {
  it('registers one stable prompt section and gates its text by target route', () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), {})

    assert.equal(ctx.sections.length, 1)
    const section = ctx.sections[0]!
    assert.equal(section.name, GUARD_SECTION_NAME)
    assert.equal(section.order, GUARD_SECTION_ORDER)
    assert.equal(section.interpolate, false)
    assert.equal(typeof section.text, 'function')
    const text = section.text as (context: any) => string

    const targetAgent = makeAgent()
    const otherAgent = makeAgent('workbuddy', 'deepseek-v4.1-flash')
    assert.equal(
      text({ modelSelection: { provider: 'local', model: 'qwen4-35b-a3b-gsq-rco-iq2_s' }, agent: targetAgent }),
      GUARD_SYSTEM_PROMPT,
    )
    assert.equal(text({ agent: targetAgent }), GUARD_SYSTEM_PROMPT)
    assert.equal(
      text({ modelSelection: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' }, agent: targetAgent }),
      '',
    )
    assert.equal(text({ agent: otherAgent }), '')
    assert.equal(text({ modelSelection: { provider: 'local' } }), '')
    assert.equal(text({}), '')
  })

  it('injects a notice on the 6th top-level tool step and denies subsequent calls', async () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), {})
    const agent = makeAgent()
    const exec: ToolExecutionLike = {
      name: 'run_command',
      agent,
      arguments: { secret: 'do-not-log-this' },
    }

    for (let step = 1; step <= 6; step += 1) {
      assert.equal(await runPreStep(ctx, agent, 1, step), 1)
      const pre = await runPreExecute(ctx, exec)
      assert.equal(pre.decision.kind, 'allow')
      assert.equal(pre.nextCalls, 1)

      const { decision, nextCalls } = await runPostExecute(ctx, exec, {
        isError: false,
        content: [{ type: 'text', text: 'secret output' }],
      })
      assert.equal(nextCalls, 1)
      if (step < 6) {
        assert.equal(decision.additionalContexts, undefined)
      } else {
        assert.equal(decision.kind, 'accept')
        assert.equal(decision.additionalContexts?.length, 1)
        const notice = decision.additionalContexts![0] as any
        assert.equal(notice.role, 'user')
        assert.equal(typeof notice.id, 'string')
        assert.equal(notice.source.kind, 'local-strata-guard')
        assert.equal(notice.source.form, 'notice')
        assert.match(notice.source.summary, /6\/6/)
        assert.match(notice.content[0].text, /同一工具|顶层工具步数/)
      }
    }

    assert.equal(ctx.logs.length, 1)
    assert.ok(ctx.logs[0]!.startsWith('local-strata-guard: '))
    const telemetry = JSON.parse(ctx.logs[0]!.slice('local-strata-guard: '.length))
    assert.equal(telemetry.type, 'converged')
    assert.equal(telemetry.reason, 'max_tool_steps')
    assert.equal(telemetry.toolSteps, 6)
    assert.equal(telemetry.maxToolSteps, 6)
    assert.equal(ctx.logs[0]!.includes('do-not-log-this'), false)
    assert.equal(ctx.logs[0]!.includes('secret output'), false)

    await runPreStep(ctx, agent, 1, 7)
    const denied = await runPreExecute(ctx, exec)
    assert.equal(denied.nextCalls, 0)
    assert.equal(denied.decision.kind, 'deny')
    assert.equal(denied.decision.info?.code, 'CONVERGED')
    assert.match(denied.decision.reason ?? '', /已完成 \/ 卡点 \/ 下一步建议/)

    const deniedResult = await runPostExecute(ctx, exec, {
      isError: true,
      error: { message: denied.decision.reason, info: { code: 'CONVERGED' } },
    })
    assert.equal(deniedResult.nextCalls, 1)
    assert.equal(deniedResult.decision.additionalContexts, undefined)
    assert.equal(ctx.logs.length, 1)

    // Nested program calls are outside the guard's top-level budget.
    const nested: ToolExecutionLike = {
      name: 'read',
      agent,
      parent: { token: 'parent' },
    }
    const nestedPre = await runPreExecute(ctx, nested)
    assert.equal(nestedPre.decision.kind, 'allow')
    assert.equal(nestedPre.nextCalls, 1)
  })

  it('leaves non-target models unguarded', async () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), {})
    const otherAgent = makeAgent('workbuddy', 'deepseek-v4.1-flash')
    const exec: ToolExecutionLike = { name: 'run_command', agent: otherAgent }

    for (let step = 1; step <= 8; step += 1) {
      await runPreStep(ctx, otherAgent, 1, step)
      assert.equal((await runPreExecute(ctx, exec)).decision.kind, 'allow')
      const { decision } = await runPostExecute(ctx, exec)
      assert.equal(decision.additionalContexts, undefined)
    }
    assert.equal(ctx.logs.length, 0)
  })

  it('triggers the same-error circuit on the second normalized failure', async () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), {})
    const agent = makeAgent()
    const exec: ToolExecutionLike = { name: 'run_command', agent }

    await runPreStep(ctx, agent, 1, 1)
    const first = await runPostExecute(ctx, exec, {
      isError: true,
      error: {
        message: 'Error at E:\\project\\a.ts:42: ENOENT: no such file or directory',
        info: { code: 'ENOENT' },
      },
    })
    assert.equal(first.decision.additionalContexts, undefined)

    await runPreStep(ctx, agent, 1, 2)
    const second = await runPostExecute(ctx, exec, {
      isError: true,
      error: {
        message: 'Error at E:\\project\\b.ts:99: ENOENT: no such file or directory',
        info: { code: 'ENOENT' },
      },
    })
    assert.equal(second.decision.additionalContexts?.length, 1)
    const notice = second.decision.additionalContexts![0] as any
    assert.match(notice.content[0].text, /相同错误/)
    assert.equal(ctx.logs.length, 1)
    const telemetry = JSON.parse(ctx.logs[0]!.slice('local-strata-guard: '.length))
    assert.equal(telemetry.reason, 'same_error_limit')
    assert.equal(telemetry.errorCount, 2)

    await runPreStep(ctx, agent, 1, 3)
    assert.equal((await runPreExecute(ctx, exec)).decision.kind, 'deny')
  })

  it('merges its notice ahead of downstream additional contexts', async () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), { max_tool_steps: 1 })
    const agent = makeAgent()
    const exec: ToolExecutionLike = { name: 'read', agent }
    const existing = { id: 'existing', role: 'user', content: [], source: { kind: 'user' } }

    await runPreStep(ctx, agent, 1, 1)
    const { decision } = await runPostExecute(ctx, exec, { isError: false }, {
      kind: 'accept',
      additionalContexts: [existing],
      marker: 'kept',
    })
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.marker, 'kept')
    assert.equal(decision.additionalContexts?.length, 2)
    assert.equal((decision.additionalContexts![0] as any).source.kind, 'local-strata-guard')
    assert.equal(decision.additionalContexts![1], existing)
  })

  it('resets on a real user message and not on runtime-context user-role messages', async () => {
    const ctx = new FakeContext()
    apply(asContext(ctx), { max_tool_steps: 1 })
    const agent = makeAgent()
    const exec: ToolExecutionLike = { name: 'read', agent }

    await runPreStep(ctx, agent, 1, 1, [{ source: { kind: 'user' }, role: 'user', content: [] }])
    await runPostExecute(ctx, exec, { isError: false })
    await runPreStep(ctx, agent, 1, 2)
    assert.equal((await runPreExecute(ctx, exec)).decision.kind, 'deny')

    // A synthetic user-role context message is not a fresh user instruction.
    await runPreStep(ctx, agent, 1, 3, [{ source: { kind: 'runtime-context' }, role: 'user', content: [] }])
    assert.equal((await runPreExecute(ctx, exec)).decision.kind, 'deny')

    // A real user message in the same turn resets the converged state.
    await runPreStep(ctx, agent, 1, 4, [{ source: { kind: 'user' }, role: 'user', content: [] }])
    assert.equal((await runPreExecute(ctx, exec)).decision.kind, 'allow')
  })

  it('validates config before registering anything and cleans up on unload', () => {
    const invalid = new FakeContext()
    assert.throws(
      () => apply(asContext(invalid), { max_tool_steps: 0 }),
      /max_tool_steps/,
    )
    assert.equal(invalid.sections.length, 0)
    assert.equal(invalid.listeners.size, 0)
    assert.equal(invalid.disposers.length, 0)

    const ctx = new FakeContext()
    apply(asContext(ctx), {})
    assert.equal(ctx.sections.length, 1)
    assert.equal(ctx.listeners.get('agent/pre-step')?.length, 1)
    assert.equal(ctx.listeners.get('tools/post-execute')?.length, 1)
    assert.equal(ctx.listeners.get('tools/pre-execute')?.length, 1)

    ctx.disposeAll()
    assert.equal(ctx.sections.length, 0)
    assert.equal(ctx.listeners.get('agent/pre-step')?.length, 0)
    assert.equal(ctx.listeners.get('tools/post-execute')?.length, 0)
    assert.equal(ctx.listeners.get('tools/pre-execute')?.length, 0)
  })
})
