/**
 * 测试与验证共用的假 Cordis 上下文（不接触真实会话）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../index.js'

/** 构造一个只实现插件用到的服务的假上下文。 */
export async function harness(configInput, options = {}) {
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
      if (name === 'modelController') return options.modelController ?? undefined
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
export function tick(ms = 10) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export const TEAM = {
  teamName: '演示团队',
  leadSessionId: 'session-lead',
  digestDebounceMs: 0,
  members: [
    { sessionId: 'session-lead', name: 'lead', role: '统筹', stage: 0, lead: true },
    { sessionId: 'session-a', name: 'backend', role: '实现', stage: 2, lead: false },
    { sessionId: 'session-b', name: 'qa', role: '验收', stage: 1, lead: false },
  ],
}
