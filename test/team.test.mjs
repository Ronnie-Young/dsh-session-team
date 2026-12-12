/**
 * dsh-session-team Host 半的行为测试：名单、汇报排序、空闲投递、工具与面板路由。
 * 用假的 Cordis 上下文驱动，不接触任何真实会话。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../index.js'

/** 构造一个只实现插件用到的服务的假上下文。 */
async function harness(configInput, options = {}) {
  const stateDir = options.stateDir ?? await mkdtemp(join(tmpdir(), 'session-team-test-'))
  const config = Config({ stateDir, ...configInput })
  const prompts = []
  const tools = []
  const routes = new Map()
  const listeners = new Map()
  const status = new Map()
  let currentConfig = {}
  let savedConfig = null

  const selections = new Map()
  const cancels = []
  const renames = []
  const createdRequests = []
  let createdSessions = 0
  const presetList = [
    { id: 'ptc', name: 'PTC 模式', order: 2 },
    { id: 'standard', name: '标准模式', order: 1 },
  ]
  const catalog = {
    default: { provider: 'p1', model: 'm1' },
    routableProviders: ['p1'],
    groups: [
      {
        id: 'p1',
        name: 'Provider 1',
        models: [
          { id: 'm1', name: 'Model 1', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
          { id: 'm2', name: 'Model 2' },
        ],
      },
    ],
    failures: [],
  }
  const controller = {
    async modelCatalog() {
      return catalog
    },
    async projections({ sessionId }) {
      return {
        kind: 'sequenced',
        asOfSeq: 0,
        values: selections.has(sessionId)
          ? { modelSelection: { lastUsed: selections.get(sessionId), next: null } }
          : {},
      }
    },
    async create(request = {}) {
      createdRequests.push(request)
      createdSessions += 1
      return { sessionId: `session-new-${createdSessions}` }
    },
    async rename(request) {
      renames.push(request)
      return { title: request.title, seq: 0 }
    },
    async resolveAgent(sessionId) {
      return {
        agent: {
          id: sessionId,
          model: {
            select(selection) {
              selections.set(sessionId, selection)
            },
          },
        },
      }
    },
    async state({ sessionId }) {
      const entry = status.get(sessionId) ?? { active: false, running: false }
      return {
        active: entry.active,
        running: entry.running,
        pendingInput: entry.pendingInput ?? [],
        queue: entry.queue ?? [],
      }
    },
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async cancel(request) {
      cancels.push(request)
      return { accepted: true }
    },
    follow(_request, signal) {
      return (async function* generate() {
        yield {
          type: 'snapshot',
          header: { id: 'x' },
          cursor: 0,
          records: [],
          hasMore: false,
          projections: { asOfSeq: 0, values: {} },
          assistantStream: {
            revision: 1,
            activeAttempt: {
              attemptId: 'a1',
              startedAfterSeq: 0,
              turn: 1,
              step: 1,
              nextIndex: 0,
              stream: [{ type: 'text-delta', index: 0, text: '流式片段' }]
            }
          }
        }
        yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a2', revision: 1, startedAfterSeq: 0, turn: 1, step: 1 } }
        yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '输出中' } } }
        yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a2', revision: 1, index: 1, time: 2, chunk: { type: 'tool-call-delta', index: 1, id: 'c9', name: 'read', argumentsDelta: '{}' } } }
        await new Promise(resolve => {
          if (signal.aborted) { resolve(); return }
          signal.addEventListener('abort', resolve)
          setTimeout(resolve, 200)
        })
      })()
    },
    async events() {
      return {
        records: [
          { type: 'event', event: { type: 'user/message', seq: 1, time: 1795000000000, data: { content: [{ type: 'text', text: '开始做首页' }] } } },
          {
            type: 'event',
            event: {
              type: 'assistant/message',
              seq: 2,
              time: 1795000001000,
              data: { message: { content: [{ type: 'text', text: '收到，先看目录' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } }
            }
          },
          { type: 'event', event: { type: 'tool/call', seq: 3, time: 1795000002000, data: { name: 'bash', arguments: '{"command":"ls"}' } } },
        ],
        cursor: 3,
        hasMore: false,
      }
    },
    async list() {
      return {
        items: [...status.entries()].map(([sessionId, entry]) => ({
          sessionId,
          agentAvailable: entry.active === true,
          running: entry.running === true,
          updatedAt: 0,
          blank: false,
        })),
      }
    },
  }
  const workspaces = []
  const workspaceRegistry = {
    async create(path, title) {
      const existing = workspaces.find(item => item.path === path)
      if (existing !== undefined) return existing
      const workspace = {
        id: `ws-${workspaces.length + 1}`,
        path,
        title: title ?? path,
        sessionIds: [],
        async attachSession(sessionId) {
          if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
        },
      }
      workspaces.push(workspace)
      return workspace
    },
    list() {
      return workspaces
    },
  }
  const registrations = []
  const toolsService = {
    register(definition, options = {}) {
      tools.push(definition)
      registrations.push({ definition, options })
      return () => {}
    },
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => {}
    },
  }
  const editor = {
    entries: () => [{ id: 'session-team', name: 'dsh-session-team' }],
    async edit(_entry, change) {
      savedConfig = change(currentConfig, {})
      currentConfig = savedConfig
    },
  }
  const webCtx = {
    effect(fn) { return fn() },
    webServer,
  }
  const exposeEditor = options.editor !== false
  const ctx = {
    webServer,
    configEditor: exposeEditor ? editor : undefined,
    get(name) {
      if (name === 'tools') return toolsService
      if (name === 'sessionController') return controller
      if (name === 'configEditor') return exposeEditor ? editor : undefined
      if (name === 'webServer') return webServer
      if (name === 'agentPresets') return { async list() { return presetList } }
      if (name === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      return () => disposer?.()
    },
    on(name, fn) {
      listeners.set(name, fn)
      return () => {}
    },
    inject(names, callback) {
      if (Array.isArray(names) && names.includes('configEditor') && !exposeEditor) return
      callback(ctx)
    },
  }

  await apply(ctx, config)

  const tool = name => {
    const definition = tools.find(candidate => candidate.name === name)
    assert.ok(definition, `tool ${name} must be registered`)
    return definition
  }
  const whenOf = name => registrations.find(item => item.definition.name === name)?.options?.when
  const exec = sessionId => ({ agent: { id: sessionId }, signal: new AbortController().signal })
  const setStatus = (sessionId, entry) => status.set(sessionId, entry)
  const emit = (name, payload) => {
    const listener = listeners.get(name)
    if (listener) listener(payload)
  }

  async function callRoute(path, options = {}) {
    const [routePath, query = ''] = path.split('?')
    const handler = routes.get(routePath)
    assert.ok(handler, `route ${path} must be registered`)
    const req = { method: options.method ?? 'GET', url: query === '' ? routePath : `${routePath}?${query}` }
    if (options.body !== undefined) {
      req[Symbol.asyncIterator] = async function* iterator() {
        yield Buffer.from(JSON.stringify(options.body))
      }
    }
    const res = {
      writableEnded: false,
      once() {},
      writeHead() {},
      end(text) {
        this.payload = text === undefined || text === '' ? null : JSON.parse(text)
      },
    }
    await handler(req, res)
    return res.payload
  }

  return {
    config,
    stateDir,
    teamsFile: join(stateDir, 'teams.json'),
    ledgerFile: join(stateDir, 'ledger.json'),
    registrations,
    selections,
    cancels,
    renames,
    workspaces,
    createdRequests,
    prompts,
    tools,
    routes,
    tool,
    whenOf,
    exec,
    setStatus,
    emit,
    callRoute,
    async readTeams() {
      await tick(400)
      return JSON.parse(await readFile(join(stateDir, 'teams.json'), 'utf8'))
    },
    async readLedger() {
      // 台账是防抖写入：短暂轮询等待文件出现，避免测试抖动。
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await tick(100)
        try {
          return JSON.parse(await readFile(join(stateDir, 'ledger.json'), 'utf8'))
        } catch {
          // 还没写出来，继续等
        }
      }
      return JSON.parse(await readFile(join(stateDir, 'ledger.json'), 'utf8'))
    },
  }
}

/** 等一个宏任务窗口，让 0ms 的防抖定时器跑完。 */
function tick(ms = 10) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const TEAM = {
  teamName: '演示团队',
  leadSessionId: 'session-lead',
  digestDebounceMs: 0,
  members: [
    { sessionId: 'session-lead', name: 'lead', role: '统筹', stage: 0, lead: true },
    { sessionId: 'session-a', name: 'backend', role: '实现', stage: 2, lead: false },
    { sessionId: 'session-b', name: 'qa', role: '验收', stage: 1, lead: false },
  ],
}

test('Config 提供可用的默认值', () => {
  const defaults = Config({})
  assert.equal(defaults.teamName, '新团队')
  assert.deepEqual(defaults.members, [])
  assert.equal(defaults.deliverOnIdle, true)
  assert.equal(defaults.routePath, '/session-team')
})

test('注册工具：编排/验收类给 Lead，汇报类给成员', async () => {
  const h = await harness(TEAM)
  assert.deepEqual(h.tools.map(definition => definition.name).sort(),
    ['team_accept', 'team_ask', 'team_collect', 'team_context', 'team_dispatch', 'team_doc', 'team_models', 'team_recover', 'team_reject', 'team_report', 'team_roster', 'team_summary'])
})

test('工具可见性按角色分流：Lead 看编排类，成员只看汇报', async () => {
  const h = await harness(TEAM)
  const leadContext = { agent: { id: 'session-lead' } }
  const memberContext = { agent: { id: 'session-b' } }
  for (const name of ['team_roster', 'team_dispatch', 'team_collect', 'team_models', 'team_recover', 'team_accept', 'team_reject']) {
    assert.equal(h.whenOf(name)(leadContext), true, `${name} 对 Lead 可见`)
    assert.equal(h.whenOf(name)(memberContext), false, `${name} 对成员隐藏`)
  }
  assert.equal(h.whenOf('team_report')(memberContext), true)
  assert.equal(h.whenOf('team_report')(leadContext), false)
  assert.equal(h.whenOf('team_ask')(memberContext), true)
  assert.equal(h.whenOf('team_ask')(leadContext), false)
})

test('汇报按阶段排序，且只在 Lead 空闲时成批投递', async () => {
  const h = await harness(TEAM)
  h.setStatus('session-lead', { active: true, running: true })

  await h.tool('team_report').execute({ subject: 'A 完成', body: '后端接口', state: 'done', evidence: 'npm test: 32/32' }, h.exec('session-a'))
  await h.tool('team_report').execute({ subject: 'B 完成', body: '验收通过', state: 'done', evidence: 'npm test: 32/32' }, h.exec('session-b'))
  await tick()
  assert.equal(h.prompts.length, 0, 'Lead 运行中不得投递')

  h.setStatus('session-lead', { active: true, running: false })
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick()

  assert.equal(h.prompts.length, 1, '空闲后合并成一条摘要')
  const [message] = h.prompts
  assert.equal(message.sessionId, 'session-lead')
  assert.equal(message.mode, 'queue')
  assert.match(message.content[0].text, /qa/)
  assert.match(message.content[0].text, /backend/)
  assert.ok(
    message.content[0].text.indexOf('B 完成') < message.content[0].text.indexOf('A 完成'),
    '阶段小的先出现',
  )
})

test('team_collect 自己按阶段消费汇报', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.tool('team_report').execute({ subject: '后端', body: 'ok', state: 'done', evidence: 'npm test: 32/32', stage: 3 }, h.exec('session-a'))
  await h.tool('team_report').execute({ subject: '验收', body: 'ok', state: 'done', evidence: 'npm test: 32/32', stage: 1 }, h.exec('session-b'))

  const first = await h.tool('team_collect').execute({ limit: 1 }, h.exec('session-lead'))
  assert.equal(first.reports.length, 1)
  assert.equal(first.reports[0].subject, '验收')
  assert.equal(first.remaining, 1)

  const second = await h.tool('team_collect').execute({}, h.exec('session-lead'))
  assert.equal(second.reports[0].subject, '后端')
  assert.equal(second.remaining, 0)
  assert.equal(h.prompts.length, 0, '主动收集不应触发自动投递')
})

test('team_dispatch 给所有非 Lead 成员派活，并附带身份说明', async () => {
  const h = await harness({ ...TEAM, briefOnDispatch: true })
  const result = await h.tool('team_dispatch').execute(
    { tasks: [{ target: 'all', text: '实现登录接口' }], mode: 'queue' },
    h.exec('session-lead'),
  )
  assert.equal(result.results.length, 2)
  assert.deepEqual(result.results.map(item => item.name).sort(), ['backend', 'qa'])
  assert.equal(h.prompts.length, 2)
  for (const message of h.prompts) {
    const text = message.content[0].text
    assert.match(text, /演示团队/)
    assert.match(text, /team_report/)
    assert.match(text, /实现登录接口/)
  }
  assert.equal(h.prompts[0].mode, 'queue')
})

test('team_roster 汇总每个成员的在线状态与待读汇报', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  h.setStatus('session-a', { active: true, running: true })
  await h.tool('team_report').execute({
    subject: '进度', body: '一半', state: 'progress', evidence: 'npm test: 32/32', needsDecision: true
  }, h.exec('session-b'))
  const view = await h.tool('team_roster').execute({}, h.exec('session-lead'))
  assert.equal(view.pendingReports, 1)
  assert.equal(view.lead, 'session-lead')
  assert.equal(view.members.length, 3)
  const backend = view.members.find(member => member.name === 'backend')
  assert.equal(backend.running, true)
  const qa = view.members.find(member => member.name === 'qa')
  assert.equal(qa.reports, 1)
})

test('一次投递的条数受 maxReportsPerDigest 限制', async () => {
  const h = await harness({ ...TEAM, maxReportsPerDigest: 1 })
  h.setStatus('session-lead', { active: true, running: false })
  for (const [index, sessionId] of ['session-a', 'session-b'].entries()) {
    await h.tool('team_report').execute({
      subject: `第 ${index + 1} 条`, body: 'x', state: 'done', evidence: 'npm test: 32/32'
    }, h.exec(sessionId))
  }
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick()
  assert.equal(h.prompts.length, 1)
  assert.match(h.prompts[0].content[0].text, /还有 1 条/)

  // 冷却窗口内再次空闲不会立刻再唤醒（预算生效）
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick()
  assert.equal(h.prompts.length, 1, '最小间隔内不得再次唤醒')

  // 手动投递（force）可以突破冷却
  const flushed = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  assert.equal(flushed.ok, true)
  assert.equal(h.prompts.length, 2)
})

test('每小时唤醒次数受 maxPushesPerHour 限制', async () => {
  const h = await harness({ ...TEAM, maxPushesPerHour: 1, minPushIntervalMs: 0, maxReportsPerDigest: 1 })
  h.setStatus('session-lead', { active: true, running: false })
  for (const [index, sessionId] of ['session-a', 'session-b'].entries()) {
    await h.tool('team_report').execute({
      subject: `第 ${index + 1} 条`, body: 'x', state: 'done', evidence: 'npm test: 32/32'
    }, h.exec(sessionId))
  }
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick()
  assert.equal(h.prompts.length, 1)
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick()
  assert.equal(h.prompts.length, 1, '超过每小时预算后不再自动唤醒')

  const flushed = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  assert.equal(flushed.reason, 'budget', '手动投递也受预算约束')
})

test('面板路由：读取快照、改名单、指定 Lead', async () => {
  const h = await harness(TEAM)
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.ok, true)
  assert.equal(state.team.lead, 'session-lead')
  assert.equal(state.team.members.length, 3)

  const lead = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'set-lead', sessionId: 'session-b' },
  })
  assert.equal(lead.ok, true)
  const savedLead = await h.readTeams()
  const legacyTeam = savedLead.teams.find(team => team.id === 'team-legacy')
  assert.equal(legacyTeam.lead, 'session-b')

  const added = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'add-member', sessionId: 'session-c', name: 'docs', role: '文档', stage: 3 },
  })
  assert.equal(added.ok, true)
  const savedAdded = await h.readTeams()
  assert.equal(savedAdded.teams.find(team => team.id === 'team-legacy').members.length, 4)

  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.members.length, 4)
  assert.equal(after.team.members[3].name, 'docs')

  const removed = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'remove-member', sessionId: 'session-c' },
  })
  assert.equal(removed.ok, true)
  const savedRemoved = await h.readTeams()
  assert.equal(savedRemoved.teams.find(team => team.id === 'team-legacy').members.length, 3)
})

test('名单与台账都写进插件私有数据文件（与 configEditor 无关）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-team-file-'))
  const h = await harness({ ...TEAM, deliverOnIdle: false }, { stateDir: dir })
  const added = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'add-member', sessionId: 'session-file-only', name: 'file-only' },
  })
  assert.equal(added.ok, true)
  await tick(400)
  const saved = JSON.parse(await readFile(h.teamsFile, 'utf8'))
  assert.equal(saved.teams[0].members.length, 4)
  assert.equal(saved.teams[0].members[3].sessionId, 'session-file-only')
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.members.length, 4)
  await rm(dir, { recursive: true, force: true })
})

test('读取可用模型，并按成员切换（只改该会话）', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.models.providers.length, 1)
  assert.equal(state.models.providers[0].models.length, 2)
  assert.equal(state.models.default.model, 'm1')
  assert.equal(state.team.members.find(member => member.name === 'qa').model, null)

  const switched = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'select-model', sessionId: 'session-b', provider: 'p1', model: 'm2' },
  })
  assert.equal(switched.ok, true)
  assert.equal(switched.selected.model, 'm2')
  assert.equal(h.selections.get('session-b').model, 'm2')

  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.members.find(member => member.name === 'qa').model.model, 'm2')
})

test('team_models 列出目录，也能给成员指派模型', async () => {
  const h = await harness(TEAM)
  const listed = await h.tool('team_models').execute({}, h.exec('session-lead'))
  assert.equal(listed.providers[0].models.length, 2)
  assert.equal(listed.defaultModel.model, 'm1')
  assert.equal(listed.assigned, undefined)

  const assigned = await h.tool('team_models').execute(
    { member: 'qa', provider: 'p1', model: 'm1', reasoning_effort: 'high' },
    h.exec('session-lead'),
  )
  assert.equal(assigned.assigned.model, 'm1')
  assert.equal(assigned.assigned.reasoningEffort, 'high')
  assert.equal(h.selections.get('session-b').reasoningEffort, 'high')
})

test('派活记入任务台账，done 汇报后关闭', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.tool('team_dispatch').execute(
    { tasks: [{ target: 'qa', text: '做验收清单' }], mode: 'queue' },
    h.exec('session-lead'),
  )
  const state = await h.callRoute('/session-team/state')
  assert.ok(state.team)
  assert.equal(state.team.openTasks, 1)
  const task = state.team.tasks.find(item => item.name === 'qa')
  assert.match(task.subject, /验收清单/)
  assert.equal(task.state, 'dispatched')

  await h.tool('team_report').execute({ subject: '验收完成', body: 'ok', state: 'done', evidence: 'npm test: 32/32' }, h.exec('session-b'))
  const awaiting = await h.callRoute('/session-team/state')
  const pendingTask = awaiting.team.tasks.find(item => item.name === 'qa')
  assert.equal(pendingTask.state, 'awaiting-acceptance')
  assert.equal(awaiting.team.awaitingAcceptance, 1)

  const accepted = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'accept-task', taskId: pendingTask.id },
  })
  assert.equal(accepted.ok, true)
  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.openTasks, 0)
  assert.equal(after.team.awaitingAcceptance, 0)
  assert.equal(after.team.tasks.find(item => item.name === 'qa').state, 'accepted')
})

test('中断后可恢复：dry-run 只报告，恢复会发「先汇报再继续」提示', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, resumeStaleMs: 0 })
  await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '实现接口' }] }, h.exec('session-lead'))
  await tick(20)

  const dry = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'recover', dryRun: true } })
  assert.equal(dry.ok, true)
  assert.equal(dry.results.length, 1)
  assert.equal(dry.results[0].skipped, 'dry-run')
  assert.equal(h.prompts.filter(message => message.content[0].text.includes('团队恢复')).length, 0)

  const resumed = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'recover' } })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.results[0].skipped, '')
  const recovery = h.prompts.filter(message => message.content[0].text.includes('团队恢复'))
  assert.equal(recovery.length, 1)
  assert.match(recovery[0].content[0].text, /不要从头重做/)
})

test('重启后从台账恢复未送达汇报与未完成任务', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-team-ledger-'))
  const first = await harness({ ...TEAM, deliverOnIdle: false }, { stateDir: dir })
  await first.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '实现接口' }] }, first.exec('session-lead'))
  await first.tool('team_report').execute({ subject: '进行中', body: 'x', state: 'progress', evidence: 'npm test: 32/32' }, first.exec('session-a'))
  await tick(500)
  const second = await harness({ ...TEAM, deliverOnIdle: false }, { stateDir: dir })
  const state = await second.callRoute('/session-team/state')
  assert.equal(state.team.pendingReports, 0, 'progress 只更新看板，不进待读')
  assert.equal(state.team.openTasks, 1)
  assert.equal(state.team.tasks[0].name, 'backend')
  assert.match(second.teamsFile, /teams.json/)
  await rm(dir, { recursive: true, force: true })
})

test('可以手动登记已在进行的任务，并参与恢复', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, resumeStaleMs: 100_000 })
  const recorded = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'record-task', sessionId: 'session-b', subject: '历史任务', text: '旧任务正文' },
  })
  assert.equal(recorded.ok, true)
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.openTasks, 1)
  assert.equal(state.team.tasks[0].subject, '历史任务')
  await tick(20)
  assert.equal(state.team.tasks[0].stale, false)
  // done 汇报后自动关闭
  await h.tool('team_report').execute({ subject: '收尾', body: 'ok', state: 'done', evidence: 'npm test: 32/32' }, h.exec('session-b'))
  const awaiting = await h.callRoute('/session-team/state')
  assert.equal(awaiting.team.awaitingAcceptance, 1)
  const taskId = awaiting.team.tasks[0].id
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-task', taskId } })
  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.openTasks, 0)
})

test('可以从零创建团队成员并设置模型', async () => {
  const h = await harness({ ...TEAM, members: [], leadSessionId: '' })
  const result = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-team',
      teamName: '新队',
      cwd: '/tmp/proj',
      members: [
        { name: 'lead', role: '统筹', stage: 0, lead: true, provider: 'p1', model: 'm1' },
        { name: 'dev', role: '实现', stage: 1, provider: 'p1', model: 'm2', reasoningEffort: 'high' },
      ],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.created.length, 2)
  assert.equal(result.team.lead, 'session-new-1')
  assert.equal(h.selections.get('session-new-1').model, 'm1')
  assert.equal(h.selections.get('session-new-2').reasoningEffort, 'high')

  const saved = await h.readTeams()
  assert.equal(saved.teams.length, 1)
  const newTeam = saved.teams.find(team => team.id === result.team.id)
  assert.equal(newTeam.members.length, 2)
  assert.equal(saved.activeTeamId, result.team.id)

  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.members.length, 2)
  assert.equal(state.team.lead, 'session-new-1')
  assert.equal(state.creations.canCreate, true)
})

test('成员还有排队输入时不算「待恢复」', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, resumeStaleMs: 0 })
  await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '实现接口' }] }, h.exec('session-lead'))
  await tick(20)

  h.setStatus('session-a', { active: true, running: false, queue: [{}] })
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.tasks[0].stale, false)

  h.setStatus('session-a', { active: true, running: false, queue: [] })
  await tick(10)
  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.tasks[0].stale, true)
})

test('多团队：工具与会话按调用者所在团队隔离', async () => {
  const h = await harness({ ...TEAM, members: [], leadSessionId: '' })
  const teamA = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-team',
      name: 'Team A',
      cwd: '/tmp/a',
      members: [
        { name: 'leadA', role: '统筹', stage: 0, lead: true },
        { name: 'devA', role: '实现', stage: 1 },
      ],
    },
  })
  const teamB = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-team',
      name: 'Team B',
      cwd: '/tmp/b',
      members: [
        { name: 'leadB', role: '统筹', stage: 0, lead: true },
        { name: 'devB', role: '验收', stage: 1 },
      ],
    },
  })
  assert.equal(teamA.ok, true)
  assert.equal(teamB.ok, true)
  assert.notEqual(teamA.team.id, teamB.team.id)

  const rosterA = await h.tool('team_roster').execute({}, h.exec(teamA.team.lead))
  assert.equal(rosterA.team, 'Team A')
  assert.deepEqual(rosterA.members.map(member => member.name).sort(), ['devA', 'leadA'])
  const rosterB = await h.tool('team_roster').execute({}, h.exec(teamB.team.lead))
  assert.equal(rosterB.team, 'Team B')
  assert.deepEqual(rosterB.members.map(member => member.name).sort(), ['devB', 'leadB'])

  await h.tool('team_report').execute({
    subject: 'A 进度', body: 'x', state: 'progress', evidence: 'npm test: 32/32', needsDecision: true
  }, h.exec('session-new-2'))
  const stateA = await h.callRoute(`/session-team/state?team=${teamA.team.id}`)
  assert.equal(stateA.team.pendingReports, 1)
  const stateB = await h.callRoute(`/session-team/state?team=${teamB.team.id}`)
  assert.equal(stateB.team.pendingReports, 0)

  const selected = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'select-team', teamId: teamA.team.id },
  })
  assert.equal(selected.activeTeamId, teamA.team.id)
})

test('已有团队中可以新建智能体角色（等价于新建 session）', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const result = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-members',
      cwd: '/tmp/proj',
      items: [
        { name: 'designer', role: '设计', stage: 9, provider: 'p1', model: 'm1' },
        { name: 'docs', role: '文档', stage: 10, lead: true },
      ],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.created.length, 2)
  assert.equal(h.selections.get(result.created[0].sessionId).model, 'm1')

  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.members.length, 5)
  assert.equal(state.team.lead, result.created[1].sessionId)

  const saved = await h.readTeams()
  assert.equal(saved.teams[0].cwd, '/tmp/proj')
  assert.equal(saved.teams[0].members.length, 5)
})

test('新建成员时可选择 Agent 模式，状态里暴露模式目录', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.presets.length, 2)
  assert.equal(state.presets[0].id, 'standard')
  assert.equal(state.presets[1].id, 'ptc')

  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-team',
      name: 'M',
      cwd: '/tmp/m',
      members: [
        { name: 'lead', lead: true, agentPreset: 'standard' },
        { name: 'dev', agentPreset: 'ptc' },
      ],
    },
  })
  assert.equal(h.createdRequests[0].agentPreset, 'standard')
  assert.equal(h.createdRequests[1].agentPreset, 'ptc')

  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-members', cwd: '/tmp/m', items: [{ name: 'qa', agentPreset: 'standard' }] },
  })
  assert.equal(h.createdRequests[2].agentPreset, 'standard')
})

test('状态里的 version 直接来自 package.json', async () => {
  const h = await harness(TEAM)
  const state = await h.callRoute('/session-team/state')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(state.version, pkg.version)
})

test('拖动排序：reorder-members 重写成员顺序与优先级', async () => {
  const h = await harness(TEAM)
  const order = ['session-b', 'session-lead', 'session-a']
  const result = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'reorder-members', order },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.members.map(member => member.sessionId), order)
  assert.deepEqual(result.members.map(member => member.stage), [0, 1, 2])

  const state = await h.callRoute('/session-team/state')
  assert.deepEqual(state.team.members.map(member => member.sessionId), order)
  assert.deepEqual(state.team.members.map(member => member.stage), [0, 1, 2])

  const saved = await h.readTeams()
  assert.deepEqual(saved.teams[0].members.map(member => member.sessionId), order)
})

test('新增成员/新建团队会向 Lead 发送成员变动通知（含角色）', async () => {
  const h = await harness({ digestDebounceMs: 0 })
  const created = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'create-team',
      name: '通知团队',
      cwd: '/tmp/notify',
      members: [
        { name: 'lead', role: '统筹', lead: true },
        { name: 'dev', role: '实现' },
      ],
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const state = await h.callRoute('/session-team/state')
  assert.ok(state.team.pendingNotices >= 1, '创建团队后应有成员变动通知')
  h.setStatus(created.created[0].sessionId, { active: true, running: false })
  const flush = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  assert.equal(flush.notices.delivered >= 1, true)
  const text = h.prompts.at(-1).content[0].text
  assert.match(text, /dev（实现）/, '通知里要带新成员的名字与角色')
  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.pendingNotices, 0)

  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-members', cwd: '/tmp/notify', items: [{ name: 'qa', role: '验收', stage: 3 }] },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const ledger = await h.readLedger()
  const texts = ledger.notices.map(notice => notice.text).join('\n')
  assert.match(texts, /qa（验收）/, '新增成员通知里要有新成员角色')
})

test('新建的会话会带上 workspaceId，落到项目分组', async () => {
  const h = await harness({ digestDebounceMs: 0 })
  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-team', name: '分组团队', cwd: '/tmp/ws-team', members: [{ name: 'lead', lead: true }, { name: 'dev' }] },
  })
  assert.equal(h.createdRequests.length, 2)
  assert.equal(h.createdRequests[0].workspaceId, 'ws-1', '新建团队时必须带项目分组 id')
  assert.equal(h.createdRequests[1].workspaceId, 'ws-1')
  assert.equal(h.workspaces[0].sessionIds.length, 2, '新会话要挂进项目分组')

  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-members', cwd: '/tmp/ws-team', items: [{ name: 'qa', role: '验收' }] },
  })
  assert.equal(h.createdRequests[2].workspaceId, 'ws-1', '团队内新增角色也要落进同一分组')
})

test('attach-workspace 会补齐未归组的成员', async () => {
  const h = await harness({ digestDebounceMs: 0 })
  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-team', name: '整理团队', cwd: '/tmp/ws-team2', members: [{ name: 'lead', lead: true }, { name: 'dev' }] },
  })
  const workspace = h.workspaces.find(item => item.path === '/tmp/ws-team2')
  assert.equal(workspace.sessionIds.length, 2, '新建时已经归组')
  workspace.sessionIds.length = 0 // 模拟修复前的老成员：还没挂进分组
  const result = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'attach-workspace' } })
  assert.equal(result.ok, true)
  assert.equal(result.attached, 2)
  assert.equal(result.skipped, 0)
  assert.equal(workspace.sessionIds.length, 2, '补齐后成员都归组')
})

test('transcript 路由返回精简对话（用户/助手/工具）', async () => {
  const h = await harness(TEAM)
  const payload = await h.callRoute('/session-team/transcript?session=session-a&limit=10')
  assert.equal(payload.ok, true)
  assert.equal(payload.messages.length, 3)
  assert.deepEqual(payload.messages.map(item => item.role), ['user', 'assistant', 'tool'])
  assert.match(payload.messages[0].text, /开始做首页/)
  assert.deepEqual(payload.messages[1].tools, ['read'])
  assert.equal(payload.messages[2].name, 'bash')
  assert.match(payload.messages[2].text, /ls/)
  const missing = await h.callRoute('/session-team/transcript')
  assert.equal(missing.ok, false)
})

test('派活可以把 Lead 作为目标', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const result = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'dispatch', mode: 'queue', tasks: [{ target: 'lead', text: '汇总进度' }] },
  })
  assert.equal(result.ok, true)
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].sessionId, 'session-lead')
  const prompt = h.prompts.at(-1)
  assert.equal(prompt.sessionId, 'session-lead')
  assert.match(prompt.content[0].text, /汇总进度/)
})

test('给角色发消息 / 中断 / 订阅流式输出', async () => {
  const h = await harness(TEAM)
  const sent = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'message', sessionId: 'session-a', text: '看一下登录页', mode: 'steer' },
  })
  assert.equal(sent.ok, true)
  const prompt = h.prompts.at(-1)
  assert.equal(prompt.sessionId, 'session-a')
  assert.equal(prompt.mode, 'steer')
  assert.match(prompt.content[0].text, /登录页/)

  const cancelled = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'cancel', sessionId: 'session-a' },
  })
  assert.equal(cancelled.ok, true)
  assert.equal(h.cancels.length, 1)
  assert.equal(h.cancels[0].sessionId, 'session-a')

  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'watch', sessionId: 'session-a' } })
  await new Promise(resolve => setTimeout(resolve, 30))
  const live = await h.callRoute('/session-team/live?session=session-a')
  assert.equal(live.ok, true)
  assert.equal(live.watching, true)
  assert.match(live.streamText, /输出中/)
  assert.deepEqual(live.tools, ['read'])

  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'unwatch', sessionId: 'session-a' } })
  const after = await h.callRoute('/session-team/live?session=session-a')
  assert.equal(after.watching, false)
})

test('client.js 里用 h() 引用的组件都有定义（防止改名后白屏）', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const used = new Set([...source.matchAll(/h\(([A-Z][A-Za-z0-9]*)\s*,/g)].map(match => match[1]))
  const defined = new Set([
    ...[...source.matchAll(/function\s+([A-Z][A-Za-z0-9]*)\s*\(/g)].map(match => match[1]),
    ...[...source.matchAll(/class\s+([A-Z][A-Za-z0-9]*)/g)].map(match => match[1]),
    ...[...source.matchAll(/const\s+([A-Z][A-Za-z0-9]*)\s*=/g)].map(match => match[1]),
  ])
  const missing = [...used].filter(name => !defined.has(name))
  assert.deepEqual(missing, [], `未定义的组件：${missing.join(', ')}`)
})

test('创建成员时不会同时传 workspaceId 和 cwd（session.create 只接受其一）', async () => {
  const h = await harness({ digestDebounceMs: 0 })
  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'create-team', name: '分组校验', cwd: '/tmp/ws-both', members: [{ name: 'lead', lead: true }] },
  })
  for (const request of h.createdRequests) {
    const both = request.workspaceId !== undefined && request.cwd !== undefined
    assert.equal(both, false, `create 请求不能同时带 workspaceId 与 cwd：${JSON.stringify(request)}`)
  }
})

test('client.js 里每个 setter 都有对应的 useState/useRef 声明（防止 ReferenceError）', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  // 本文件约定：局部状态一律 `const [name, setName] = useState|useRef`。
  const declared = new Set(
    [...source.matchAll(/const\s*\[[^\],]*,\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\]\s*=\s*use(?:State|Ref)/g)]
      .map(match => match[1]),
  )
  const ignored = new Set(['setInterval', 'setTimeout', 'setItem', 'getItem', 'setImmediate'])
  const used = new Set(
    [...source.matchAll(/\b(set[A-Z][A-Za-z0-9_$]*)\b/g)]
      .map(match => match[1])
      .filter(name => ignored.has(name) === false),
  )
  // 组件 props 传入的回调也可能以 set 开头（例如 setRows/setCwd 作为 props 名），排除形参声明。
  const params = new Set(
    [...source.matchAll(/\b(set[A-Z][A-Za-z0-9_$]*)\s*(?:,|\}\s*=\s*\{|=|:)/g)]
      .map(match => match[1]),
  )
  const missing = [...used].filter(name => !declared.has(name) && !params.has(name))
  assert.deepEqual(missing, [], `使用了未声明/未传入的 setter：${missing.join(', ')}`)
})

test('成员改名会同步会话标题', async () => {
  const h = await harness(TEAM)
  const result = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'update-member', sessionId: 'session-a', name: '新名字', syncSessionTitle: true },
  })
  assert.equal(result.ok, true)
  assert.equal(result.name, '新名字')
  assert.equal(result.previousName, 'backend')
  assert.equal(result.title, '演示团队 · 新名字')
  assert.equal(h.renames.length, 1)
  assert.equal(h.renames[0].title, '演示团队 · 新名字')

  const noSync = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'update-member', sessionId: 'session-a', name: '再改一次', syncSessionTitle: false },
  })
  assert.equal(noSync.ok, true)
  assert.equal(noSync.title, '')
  assert.equal(h.renames.length, 1, '关闭同步时不应调用 rename')

  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.members.find(m => m.sessionId === 'session-a').name, '再改一次')
})

test('批量更新成员：一次保存，且可选择是否通知 Lead', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const before = await h.readLedger().catch(() => ({ notices: [] }))

  const silent = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: {
      kind: 'update-members',
      notify: false,
      items: [
        { sessionId: 'session-a', name: '后端A', role: '服务端', stage: 3 },
        { sessionId: 'session-b', name: '测试B', role: '质量', stage: 4 },
      ],
    },
  })
  assert.equal(silent.ok, true)
  assert.equal(silent.updated, 2)
  assert.equal(h.renames.length, 2, '改名会同步会话标题')

  const state1 = await h.callRoute('/session-team/state')
  assert.equal(state1.team.members.find(m => m.sessionId === 'session-a').name, '后端A')
  assert.equal(state1.team.pendingNotices, 0, '未勾选通知时不应产生待发送通知')

  const notified = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'update-members', notify: true, items: [{ sessionId: 'session-a', role: '后端' }] },
  })
  assert.equal(notified.ok, true)
  const state2 = await h.callRoute('/session-team/state')
  assert.equal(state2.team.pendingNotices, 1, '勾选通知时应只产生一条合并通知')
  assert.equal(state2.team.notifyMode, 'manual', '默认手动发送')
})

test('通知模式切换与手动发送', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const auto = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-notify-mode', mode: 'auto' } })
  assert.equal(auto.mode, 'auto')
  const manual = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-notify-mode', mode: 'manual' } })
  assert.equal(manual.mode, 'manual')

  await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'update-members', notify: true, items: [{ sessionId: 'session-b', role: '验收改' }] },
  })
  h.setStatus('session-lead', { active: true, running: false })
  const flushed = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  assert.equal(flushed.ok, true)
  const after = await h.callRoute('/session-team/state')
  assert.equal(after.team.pendingNotices, 0, '手动发送后应清空待通知')
})

test('team_report 强制 evidence，progress 不进待读', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await assert.rejects(
    () => h.tool('team_report').execute({ taskId: 'adhoc', state: 'done', summary: '完成' }, h.exec('session-a')),
    /evidence 必填/,
  )

  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'progress', summary: '做了一半', evidence: 'git diff --stat: 3 files'
  }, h.exec('session-a'))
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.pendingReports, 0, 'progress 只更新看板')
  assert.equal(h.prompts.length, 0)
})

test('done 缺证据被拒；带证据后进入待验收，打回会重新派活', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const dispatched = await h.tool('team_dispatch').execute(
    { tasks: [{ target: 'backend', text: '实现接口' }] },
    h.exec('session-lead'),
  )
  const taskId = dispatched.results[0].taskId
  assert.match(String(taskId), /^task-/)

  await h.tool('team_report').execute({
    taskId, state: 'done', summary: '接口完成', evidence: 'npm test: 40/40'
  }, h.exec('session-a'))

  let state = await h.callRoute('/session-team/state')
  let task = state.team.tasks.find(item => item.id === taskId)
  assert.equal(task.state, 'awaiting-acceptance')
  assert.equal(task.evidence, 'npm test: 40/40')
  assert.equal(state.team.awaitingAcceptance, 1)

  const rejected = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'reject-task', taskId, reason: '缺少错误分支测试' },
  })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.state, 'dispatched')
  const reminder = h.prompts.at(-1)
  assert.match(reminder.content[0].text, /缺少错误分支测试/)

  // 打回后再次汇报（带新证据）可再次进入待验收
  await h.tool('team_report').execute({
    taskId, state: 'done', summary: '补了错误分支', evidence: 'npm test: 42/42'
  }, h.exec('session-a'))
  state = await h.callRoute('/session-team/state')
  task = state.team.tasks.find(item => item.id === taskId)
  assert.equal(task.state, 'awaiting-acceptance')
  assert.equal(task.rejectReason, '缺少错误分支测试')

  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-task', taskId } })
  state = await h.callRoute('/session-team/state')
  assert.equal(state.team.tasks.find(item => item.id === taskId).state, 'accepted')
  assert.equal(state.team.openTasks, 0)
})

test('按 id 回取汇报：正文不截断，且被归档后仍可取回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-team-archive-'))
  const longBody = 'x'.repeat(3000)
  const h = await harness({ ...TEAM, deliverOnIdle: false, maxReportsPerDigest: 200 }, { stateDir: dir })
  const first = await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '长正文', evidence: 'npm test: 1/1', body: longBody
  }, h.exec('session-a'))
  assert.equal(first.queued, true)

  const listed = await h.tool('team_collect').execute({ limit: 5 }, h.exec('session-lead'))
  const id = listed.reports[0].id
  const fetched = await h.tool('team_collect').execute({ ids: [id] }, h.exec('session-lead'))
  assert.equal(fetched.reports.length, 1)
  assert.equal(fetched.reports[0].body.length, 3000, '回取不得截断正文')

  const missing = await h.tool('team_collect').execute({ ids: ['report-does-not-exist'] }, h.exec('session-lead'))
  assert.deepEqual(missing.missing, ['report-does-not-exist'])
  await rm(dir, { recursive: true, force: true })
})

test('Lead 用 team_accept / team_reject 闭环验收', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const dispatched = await h.tool('team_dispatch').execute(
    { tasks: [{ target: 'backend', text: '实现接口' }, { target: 'qa', text: '写验收脚本' }] },
    h.exec('session-lead'),
  )
  const [taskA, taskB] = dispatched.results.map(item => item.taskId)

  await h.tool('team_report').execute({
    taskId: taskA, state: 'done', summary: '接口完成', evidence: 'npm test: 40/40'
  }, h.exec('session-a'))
  await h.tool('team_report').execute({
    taskId: taskB, state: 'done', summary: '脚本完成', evidence: 'npm test: 12/12'
  }, h.exec('session-b'))

  const dry = await h.tool('team_accept').execute({ dry_run: true }, h.exec('session-lead'))
  assert.equal(dry.results.length, 2)
  assert.equal(dry.accepted, 0, 'dry-run 不改变状态')

  const accepted = await h.tool('team_accept').execute({ member: 'backend' }, h.exec('session-lead'))
  assert.equal(accepted.accepted, 1)
  assert.equal(accepted.remaining, 1)

  const rejected = await h.tool('team_reject').execute(
    { taskIds: [taskB], reason: '缺少失败用例' },
    h.exec('session-lead'),
  )
  assert.equal(rejected.rejected, 1)
  const reminder = h.prompts.at(-1)
  assert.match(reminder.content[0].text, /缺少失败用例/)

  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.awaitingAcceptance, 0)
  assert.equal(state.team.tasks.find(item => item.id === taskA).state, 'accepted')
  assert.equal(state.team.tasks.find(item => item.id === taskB).state, 'dispatched')
})

test('成员没有回执就停下时会被催报一次（仅一次）', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '实现接口' }] }, h.exec('session-lead'))
  h.emit('agent/status', { agent: { id: 'session-a' }, status: 'idle' })
  await tick(20)
  const nudges = h.prompts.filter(message => message.content[0].text.includes('还没有回执'))
  assert.equal(nudges.length, 1, '回合结束且无回执时要催一次')
  assert.match(nudges[0].content[0].text, /taskId/)

  h.emit('agent/status', { agent: { id: 'session-a' }, status: 'idle' })
  await tick(20)
  assert.equal(h.prompts.filter(message => message.content[0].text.includes('还没有回执')).length, 1, '同一任务只催一次')

  // 已汇报的任务不再催
  const taskId = h.prompts.at(-1).content[0].text.match(/task-[\w-]+/)[0]
  await h.tool('team_report').execute({
    taskId, state: 'progress', summary: '一半', evidence: 'git diff --stat'
  }, h.exec('session-a'))
  h.emit('agent/status', { agent: { id: 'session-a' }, status: 'idle' })
  await tick(20)
  assert.equal(h.prompts.filter(message => message.content[0].text.includes('还没有回执')).length, 1)
})

test('派活消息把「必须汇报」放在正文之后（避免被正文覆盖）', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.tool('team_dispatch').execute(
    { tasks: [{ target: 'backend', text: '只改一个文件，不写汇报' }] },
    h.exec('session-lead'),
  )
  const message = h.prompts.at(-1).content[0].text
  const bodyAt = message.indexOf('只改一个文件')
  const ruleAt = message.indexOf('必须汇报')
  assert.ok(bodyAt >= 0 && ruleAt > bodyAt, '汇报要求必须出现在任务正文之后')
  assert.match(message, /team_report/)
  assert.match(message, /evidence/)
})

test('摘要末尾带验收纪律提醒', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  h.setStatus('session-lead', { active: true, running: false })
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '完成', evidence: 'npm test: 1/1'
  }, h.exec('session-a'))
  const flushed = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  assert.equal(flushed.ok, true)
  const text = h.prompts.at(-1).content[0].text
  assert.match(text, /team_accept/)
  assert.match(text, /team_reject/)
  assert.match(text, /验收/)
})

test('预算挡下后会自动重试，积压不会永久卡住', async () => {
  const h = await harness({
    ...TEAM,
    maxPushesPerHour: 1,
    pushWindowMs: 400,
    retryDelayMs: 50,
    minPushIntervalMs: 0,
    maxReportsPerDigest: 1,
    deliverOnIdle: true,
    digestDebounceMs: 0,
  })
  h.setStatus('session-lead', { active: true, running: false })
  for (const [index, sessionId] of ['session-a', 'session-b'].entries()) {
    await h.tool('team_report').execute({
      taskId: 'adhoc', state: 'done', summary: `第 ${index + 1} 条`, evidence: 'npm test: 1/1'
    }, h.exec(sessionId))
  }
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick(60)
  assert.equal(h.prompts.length, 1, '第一次投递成功')
  const afterFirst = await h.callRoute('/session-team/state')
  assert.equal(afterFirst.team.pendingReports, 1, '预算用完时还剩 1 条')
  assert.equal(afterFirst.debug.lastFlush.reason, 'budget')

  // 等预算窗口滑过 + 重试定时器触发
  await tick(600)


  assert.equal(h.prompts.length, 2, '窗口滑过后应自动补投，而不是永久卡住')
  const finalState = await h.callRoute('/session-team/state')
  assert.equal(finalState.team.pendingReports, 0)
})

test('Lead 忙碌时投递会被挡下并安排重试', async () => {
  const h = await harness({
    ...TEAM, deliverOnIdle: true, digestDebounceMs: 0, retryDelayMs: 40, minPushIntervalMs: 0,
  })
  h.setStatus('session-lead', { active: true, running: true })
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '完成', evidence: 'npm test: 1/1'
  }, h.exec('session-a'))
  await tick(20)
  assert.equal(h.prompts.length, 0, 'Lead 运行中不得投递')
  const busy = await h.callRoute('/session-team/state')
  assert.equal(busy.debug.lastFlush.reason, 'lead-busy')

  h.setStatus('session-lead', { active: true, running: false })
  await tick(80)
  assert.equal(h.prompts.length, 1, '重试应在 Lead 空闲后补投')
})

test('兜底巡检：重启后没有任何事件也会把积压投出去', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-team-sweep-'))
  const first = await harness({ ...TEAM, deliverOnIdle: false }, { stateDir: dir })
  await first.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '重启前的积压', evidence: 'npm test: 1/1'
  }, first.exec('session-a'))
  await tick(600)
  assert.equal(first.prompts.length, 0, 'deliverOnIdle 关闭时不推送')
  assert.equal((await first.callRoute('/session-team/state')).team.pendingReports, 1)

  // 重启：新的插件实例只从台账恢复积压，没有任何事件触发
  const second = await harness({ ...TEAM, deliverOnIdle: true, sweepIntervalMs: 5_000 }, { stateDir: dir })
  second.setStatus('session-lead', { active: true, running: false })
  await tick(3_000)
  assert.equal(second.prompts.length, 1, '兜底巡检应把积压投出去')
  assert.equal((await second.callRoute('/session-team/state')).team.pendingReports, 0)
  await rm(dir, { recursive: true, force: true })
})

test('一次派活给同一成员的多个任务会合并成一条消息', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const result = await h.tool('team_dispatch').execute({
    tasks: [
      { target: 'backend', text: '任务一：接口' },
      { target: 'backend', text: '任务二：文档' },
      { target: 'backend', text: '任务三：测试' },
    ],
  }, h.exec('session-lead'))
  assert.equal(result.results.length, 3)
  assert.equal(h.prompts.length, 1, '三条任务合并成一条消息')
  const text = h.prompts[0].content[0].text
  assert.match(text, /本次共 3 个任务/)
  assert.match(text, /任务一/)
  assert.match(text, /任务三/)
  const ids = result.results.map(item => item.taskId)
  for (const id of ids) assert.match(text, new RegExp(id))
})

test('stop 叫停会立刻打断，并带原因；缺 reason 被拒', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const rejected = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '停', urgency: 'stop' }],
  }, h.exec('session-lead'))
  assert.equal(rejected.results[0].ok, false, '缺 reason 的任务被拒')
  assert.match(rejected.results[0].error, /reason/)
  assert.equal(h.prompts.length, 0)
  const result = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '接口签名错了，先停', urgency: 'stop', reason: '签名错误会导致全队白做' }],
  }, h.exec('session-lead'))
  assert.equal(result.results[0].urgency, 'stop')
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].mode, 'steer', '叫停必须插入当前回合')
  const text = h.prompts[0].content[0].text
  assert.match(text, /叫停/)
  assert.match(text, /接口签名错了/)
})

test('叫停超出预算会降级为修正（不丢失、不打断）', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, stopBudgetPerMember: 1 })
  await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '停一', urgency: 'stop', reason: 'r1' }],
  }, h.exec('session-lead'))
  const second = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '停二', urgency: 'stop', reason: 'r2' }],
  }, h.exec('session-lead'))
  assert.equal(second.results[0].urgency, 'correction', '预算用完降级')
  assert.equal(second.results[0].degraded, true)
  const steerCount = h.prompts.filter(message => message.mode === 'steer').length
  assert.equal(steerCount, 1, '只有第一次真正打断')
})

test('成员忙碌时任务留在出站队列，空闲后按紧急度合并下发', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0, retryDelayMs: 30 })
  h.setStatus('session-a', { active: true, running: true })
  await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '常规任务', urgency: 'normal' }],
  }, h.exec('session-lead'))
  await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '修正任务', urgency: 'correction', reason: '变量名不一致' }],
  }, h.exec('session-lead'))
  await tick(20)
  assert.equal(h.prompts.length, 0, '成员运行中不下发')

  let state = await h.callRoute('/session-team/state')
  assert.equal(state.team.outboxQueued, 2, '两条都在出站队列')

  h.setStatus('session-a', { active: true, running: false })
  h.emit('agent/status', { agent: { id: 'session-a' }, status: 'idle' })
  await tick(40)
  assert.equal(h.prompts.length, 1, '空闲后合并成一条')
  const text = h.prompts[0].content[0].text
  assert.ok(text.indexOf('修正任务') < text.indexOf('常规任务'), '修正排在常规之前')
  state = await h.callRoute('/session-team/state')
  assert.equal(state.team.outboxQueued, 0)
})

test('blocked 汇报会绕过常规冷却立刻唤醒 Lead', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: true, digestDebounceMs: 0, minPushIntervalMs: 3_600_000, urgentWakePerHour: 4 })
  h.setStatus('session-lead', { active: true, running: false })
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '完成', evidence: 'npm test: 1/1'
  }, h.exec('session-a'))
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick(20)
  assert.equal(h.prompts.length, 1)
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'blocked', summary: '卡住了', evidence: 'error: build failed'
  }, h.exec('session-b'))
  h.emit('agent/status', { agent: { id: 'session-lead' }, status: 'idle' })
  await tick(20)
  assert.equal(h.prompts.length, 2, 'blocked 不受 60 秒冷却限制')
  assert.match(h.prompts[1].content[0].text, /卡住了/)
})

test('摘要按 blocked > done 排序', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, maxReportsPerDigest: 5 })
  h.setStatus('session-lead', { active: true, running: false })
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'done', summary: '完成项', evidence: 'x'
  }, h.exec('session-a'))
  await h.tool('team_report').execute({
    taskId: 'adhoc', state: 'blocked', summary: '阻塞项', evidence: 'y'
  }, h.exec('session-b'))
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  const text = h.prompts.at(-1).content[0].text
  assert.ok(text.indexOf('阻塞项') < text.indexOf('完成项'), '卡住的排前面')
})

test('需要文档的任务：生成工单、验收被文档口挡住、文档角色完成后放行', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'set-doc-owner', sessionId: 'session-b' },
  })
  const state0 = await h.callRoute('/session-team/state')
  assert.equal(state0.team.docOwner, 'session-b')

  const dispatched = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '改登录接口', docs: true }],
  }, h.exec('session-lead'))
  const taskId = dispatched.results[0].taskId

  await h.tool('team_report').execute({
    taskId, state: 'done', summary: '登录接口已改', evidence: 'npm test: 41/41'
  }, h.exec('session-a'))

  const state1 = await h.callRoute('/session-team/state')
  assert.equal(state1.team.docPending, 1, '生成一张文档工单')
  const task = state1.team.tasks.find(item => item.id === taskId)
  assert.equal(task.docStatus, 'pending')

  await assert.rejects(
    () => h.tool('team_accept').execute({ taskIds: [taskId] }, h.exec('session-lead')),
    /缺文档/,
  )

  const list = await h.tool('team_doc').execute({ action: 'list' }, h.exec('session-b'))
  assert.equal(list.tickets.length, 1)
  const ticketId = list.tickets[0].id
  const done = await h.tool('team_doc').execute({
    action: 'complete', ticketId, summary: '接口文档已更新', paths: ['docs/api.md'],
  }, h.exec('session-b'))
  assert.equal(done.completed, ticketId)

  const accepted = await h.tool('team_accept').execute({ taskIds: [taskId] }, h.exec('session-lead'))
  assert.equal(accepted.accepted, 1)
  const state2 = await h.callRoute('/session-team/state')
  assert.equal(state2.team.docPending, 0)
  assert.equal(state2.team.tasks.find(item => item.id === taskId).docStatus, 'done')
})

test('无文档标记的任务不受文档口影响', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-doc-owner', sessionId: 'session-b' } })
  const dispatched = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '纯调研' }],
  }, h.exec('session-lead'))
  await h.tool('team_report').execute({
    taskId: dispatched.results[0].taskId, state: 'done', summary: '调研完成', evidence: '结论见正文'
  }, h.exec('session-a'))
  const accepted = await h.tool('team_accept').execute({ taskIds: [dispatched.results[0].taskId] }, h.exec('session-lead'))
  assert.equal(accepted.accepted, 1)
})

test('文档工单会合并，且只下发给文档角色', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-doc-owner', sessionId: 'session-b' } })
  h.setStatus('session-b', { active: true, running: false })
  const d = await h.tool('team_dispatch').execute({
    tasks: [
      { target: 'backend', text: 'A', docs: true },
      { target: 'backend', text: 'B', docs: true },
    ],
  }, h.exec('session-lead'))
  for (const item of d.results) {
    await h.tool('team_report').execute({ taskId: item.taskId, state: 'done', summary: item.taskId, evidence: 'x' }, h.exec('session-a'))
  }
  await tick(30)
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.docPending, 1, '两张任务合成一张工单')
  const ticket = (await h.tool('team_doc').execute({ action: 'list' }, h.exec('session-b'))).tickets[0]
  assert.equal(ticket.taskIds.length, 2)
  const docMessages = h.prompts.filter(message => message.sessionId === 'session-b' && message.content[0].text.includes('文档工单'))
  assert.equal(docMessages.length, 1, '文档角色收到一条合并消息')
  assert.equal(h.prompts.filter(message => message.content[0].text.includes('文档工单') && message.sessionId !== 'session-b').length, 0)
})

test('任务依赖：前置未验收时挂起，验收后自动放行', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
  const first = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '前置' }] }, h.exec('session-lead'))
  const dep = first.results[0].taskId
  const second = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'qa', text: '后续', after: [dep] }],
  }, h.exec('session-lead'))
  const follow = second.results[0].taskId
  const s1 = await h.callRoute('/session-team/state')
  assert.equal(s1.team.tasks.find(item => item.id === follow).state, 'waiting')
  assert.equal(h.prompts.filter(m => m.content[0].text.includes('后续')).length, 0, '前置未完成不派后续')

  await h.tool('team_report').execute({ taskId: dep, state: 'done', summary: '前置完成', evidence: 'x' }, h.exec('session-a'))
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-task', taskId: dep } })
  await tick(20)
  const s2 = await h.callRoute('/session-team/state')
  assert.equal(s2.team.tasks.find(item => item.id === follow).state, 'dispatched')
  assert.equal(h.prompts.filter(m => m.content[0].text.includes('后续')).length, 1, '前置通过后自动放行')
})

test('WIP 上限：在手任务满了就不再下发新任务', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0, maxOpenPerMember: 1 })
  const a = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '任务一' }] }, h.exec('session-lead'))
  const b = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '任务二' }] }, h.exec('session-lead'))
  await tick(20)
  const state = await h.callRoute('/session-team/state')
  const t1 = state.team.tasks.find(item => item.id === a.results[0].taskId)
  const t2 = state.team.tasks.find(item => item.id === b.results[0].taskId)
  assert.equal(t1.state, 'dispatched')
  assert.equal(t2.state, 'queued', '超过 WIP 上限的任务留在队列')
})

test('取消与改派', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
  const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '会被取消' }] }, h.exec('session-lead'))
  const taskId = d.results[0].taskId
  const cancelled = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'cancel-task', taskId, reason: '需求变了' },
  })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'cancelled')
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.tasks.find(item => item.id === taskId).state, 'cancelled')

  const d2 = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '改派' }] }, h.exec('session-lead'))
  const id2 = d2.results[0].taskId
  const moved = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'reassign-task', taskId: id2, member: 'qa' },
  })
  assert.equal(moved.ok, true)
  await tick(20)
  assert.equal(h.prompts.filter(m => m.content[0].text.includes('改派') && m.sessionId === 'session-b').length, 1)
})

test('团队上下文：首次派活注入，之后可用 team_context 读取', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
  await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'set-context', context: '只改 packages/web；测试命令 npm test' },
  })
  await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '按约定改' }] }, h.exec('session-lead'))
  const first = h.prompts.find(m => m.content[0].text.includes('按约定改'))
  assert.match(first.content[0].text, /团队约定/)
  assert.match(first.content[0].text, /packages\/web/)

  await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '第二个任务' }] }, h.exec('session-lead'))
  const later = h.prompts.filter(m => m.content[0].text.includes('第二个任务')).at(-1)
  assert.equal(later.content[0].text.includes('团队约定'), false, '只在首次注入')

  const view = await h.tool('team_context').execute({}, h.exec('session-a'))
  assert.match(view.context, /packages\/web/)
})

test('成员报 done 时插件自动跑验证命令并附结果', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, verifyCommand: 'node -e "process.exit(0)"' })
  const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '验证' }] }, h.exec('session-lead'))
  const taskId = d.results[0].taskId
  await h.tool('team_report').execute({ taskId, state: 'done', summary: '完成', evidence: 'npm test: 1/1' }, h.exec('session-a'))
  const state = await h.callRoute('/session-team/state')
  const task = state.team.tasks.find(item => item.id === taskId)
  assert.equal(task.verify.ok, true, '验证命令通过后标记 ok')
  assert.equal(task.verify.exitCode, 0)
})

test('批量通过：一次验收多个任务，并尊重文档口', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const d = await h.tool('team_dispatch').execute({
    tasks: [
      { target: 'backend', text: 'A' },
      { target: 'backend', text: 'B', docs: true },
    ],
  }, h.exec('session-lead'))
  const [idA, idB] = d.results.map(item => item.taskId)
  await h.tool('team_report').execute({ taskId: idA, state: 'done', summary: 'A 完成', evidence: 'x' }, h.exec('session-a'))
  await h.tool('team_report').execute({ taskId: idB, state: 'done', summary: 'B 完成', evidence: 'y' }, h.exec('session-a'))

  const refused = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'accept-tasks', taskIds: [idA, idB] },
  })
  assert.equal(refused.ok, false, '缺文档时批量通过被拒')
  assert.match(String(refused.error?.message ?? refused.error), /缺文档/)
  const forced = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'accept-tasks', taskIds: [idA, idB], force: true },
  })
  assert.equal(forced.ok, true)
  assert.equal(forced.accepted, 2)
  assert.equal(forced.remaining, 0)
})

test('DoD 清单：未逐项确认时拒绝验收', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const d = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: '改登录页', dod: ['只改 login.wxml', '测试 exit=0'] }],
  }, h.exec('session-lead'))
  const taskId = d.results[0].taskId
  assert.match(h.prompts[0].content[0].text, /验收项/)

  await h.tool('team_report').execute({
    taskId, state: 'done', summary: '改完', evidence: 'x', checked: ['只改 login.wxml'],
  }, h.exec('session-a'))
  const refused = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] },
  })
  assert.equal(refused.ok, false)
  assert.match(String(refused.error?.message ?? refused.error), /验收清单/)

  await h.tool('team_report').execute({
    taskId, state: 'done', summary: '补全', evidence: 'y',
    checked: ['只改 login.wxml', '测试 exit=0'],
  }, h.exec('session-a'))
  const ok = await h.callRoute('/session-team/action', {
    method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.accepted, 1)
})

test('成员提问进入摘要队列，优先级高于普通完成', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false, maxReportsPerDigest: 5 })
  const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '任务' }] }, h.exec('session-lead'))
  const taskId = d.results[0].taskId
  await h.tool('team_report').execute({ taskId, state: 'done', summary: '完成', evidence: 'x' }, h.exec('session-a'))
  const asked = await h.tool('team_ask').execute({ taskId, question: '登录接口要不要兼容旧版本？', options: ['要', '不要'] }, h.exec('session-a'))
  assert.equal(asked.queued, true)

  h.setStatus('session-lead', { active: true, running: false })
  await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
  const text = h.prompts.at(-1).content[0].text
  assert.ok(text.indexOf('登录接口要不要') < text.indexOf('完成'), '提问排在完成之前')
  assert.match(text, /候选答案/)
})

test('导出周报包含摘要与任务记录', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '导出任务' }] }, h.exec('session-lead'))
  await h.tool('team_report').execute({
    taskId: d.results[0].taskId, state: 'done', summary: '结论', evidence: '证据', changed: ['pages/a.wxml'],
  }, h.exec('session-a'))
  const exported = await h.callRoute('/session-team/export')
  assert.equal(exported.ok, true)
  assert.match(exported.markdown, /团队摘要/)
  assert.match(exported.markdown, /pages\/a.wxml/)
  assert.match(exported.markdown, /结论/)
})

test('并行冲突检测：两人改同一文件会被标出', async () => {
  const h = await harness({ ...TEAM, deliverOnIdle: false })
  const d = await h.tool('team_dispatch').execute({
    tasks: [{ target: 'backend', text: 'A' }, { target: 'qa', text: 'B' }],
  }, h.exec('session-lead'))
  const [idA, idB] = d.results.map(item => item.taskId)
  await h.tool('team_report').execute({
    taskId: idA, state: 'done', summary: 'A', evidence: 'x', changed: ['pages/login.wxml'],
  }, h.exec('session-a'))
  await h.tool('team_report').execute({
    taskId: idB, state: 'done', summary: 'B', evidence: 'y', changed: ['pages/login.wxml'],
  }, h.exec('session-b'))
  const state = await h.callRoute('/session-team/state')
  assert.equal(state.team.conflicts.length, 1)
  assert.deepEqual(state.team.conflicts[0].paths, ['pages/login.wxml'])
  assert.match((await h.tool('team_summary').execute({}, h.exec('session-lead'))).text, /并行冲突/)
})

test('未知操作返回错误而不是抛出面板路由', async () => {
  const h = await harness(TEAM)
  const payload = await h.callRoute('/session-team/action', {
    method: 'POST',
    body: { kind: 'nope' },
  })
  assert.equal(payload.ok, false)
  assert.match(payload.error.message, /未知操作/)
})
