/**
 * dsh-session-team — 把多个 session 组织成一支支**项目团队**，而不是只有一个全局团队。
 *
 * 数据模型（`$DSH_HOME/session-team/teams.json`，插件自己的数据文件）：
 *   teams: [{ id, name, cwd, lead, members[], createdAt }]
 *   activeTeamId: 面板当前选中的团队
 *   同时 `ledger.json` 按 teamId 记派活台账与未送达汇报。
 *
 * 与 DSH 自带能力的区别：
 *   - 自带 `subagent` / Team 任务板是“当前会话的子代理”，不是侧栏里的独立会话；
 *   - 本插件把已有会话（或由插件新建的会话）登记成团队成员，每个团队一个 Lead；
 *   - 汇报按「阶段 → 先后」排队，只在 Lead 空闲时成批投递，不插进它正在处理的回合。
 *
 * @module dsh-session-team
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import Schema from '@deepseek-ai/schemastery'

/** 插件版本：唯一来源是 package.json；读取带短缓存，版本号改了不用重启也能显示。 */
const require = createRequire(import.meta.url)
const VERSION = require('./package.json').version
let versionCache = { at: 0, value: VERSION }

/** 读 package.json 的 version（10 秒缓存），读不到时回落到加载时读到的值。 */
async function readVersion() {
  const now = Date.now()
  if (now - versionCache.at < 10_000) return versionCache.value
  try {
    const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version !== '') {
      versionCache = { at: now, value: pkg.version }
    }
  } catch { /* 保持旧值 */ }
  return versionCache.value
}

/** 插件名（loader 诊断用）。 */
export const name = 'session-team'

/** 依赖按需注入：缺失时插件照常加载，只是对应能力不可用。 */
export const inject = []

/** 汇报队列上限。 */
const MAX_REPORTS = 200
/** 台账里保留的派活条数。 */
const MAX_ASSIGNMENTS = 100
const MAX_DOC_TICKETS = 100
const MAX_NOTICES = 50
/** 会进入 Lead 上下文的汇报状态。 */
const PUSHABLE_STATES = new Set(['done', 'blocked'])

/** 插件配置。 */
export const Config = Schema.object({
  teamName: Schema.string().default('新团队').description('新建团队时的默认名字。'),
  members: Schema.array(
    Schema.object({
      sessionId: Schema.string().required().description('团队成员 session id。'),
      name: Schema.string().default('').description('成员名。'),
      role: Schema.string().default('').description('分工/角色。'),
      stage: Schema.number().default(0).description('阶段号，小的先处理。'),
      lead: Schema.boolean().default(false).description('是否为 Lead。'),
    }),
  )
    .default([])
    .description('【旧版兼容】单团队名单；首次升级时迁移成一个团队，之后以 teams.json 为准。'),
  leadSessionId: Schema.string().default('').description('【旧版兼容】单团队 Lead；迁移后不再读取。'),
  deliverOnIdle: Schema.boolean().default(true).description('Lead 空闲时自动投递排队中的汇报。'),
  maxReportsPerDigest: Schema.number().default(16).description('一次投递最多合并几条汇报。'),
  digestDebounceMs: Schema.number().default(1200).description('汇报到达后合并投递的防抖窗口（毫秒）。'),
  bodyLimit: Schema.number().default(600).description('单条汇报正文在摘要里保留的字符数。'),
  summaryLimit: Schema.number().default(160).description('汇报 summary 字段的最大字符数。'),
  digestBudget: Schema.number().default(2000).description('一次投递给 Lead 的摘要总字符上限。'),
  maxPushesPerHour: Schema.number().default(12).description('每个预算窗口内最多唤醒 Lead 的次数；0 表示不限。'),
  pushWindowMs: Schema.number().default(3_600_000).description('唤醒预算的窗口长度（毫秒），默认一小时。'),
  retryDelayMs: Schema.number().default(60_000).description('被预算/冷却/Lead 忙碌挡下后多久重试投递（毫秒）。'),
  maxOpenPerMember: Schema.number().default(3).description('每个成员同时在手（未验收）的任务上限；超出时新任务留在出站队列，形成背压。'),
  verifyCommand: Schema.string().default('').description('团队级验证命令（如 "npm test"）：成员报 done 时插件自动执行，结果作为证据附上。'),
  verifyTimeoutMs: Schema.number().default(120_000).description('验证命令超时（毫秒）。'),
  changeBroadcast: Schema.boolean().default(true).description('有人改了某文件时，是否通知任务正文里提到该文件的成员。'),
  changeBroadcastWindowMs: Schema.number().default(600_000).description('同一条变更的广播节流窗口（毫秒）。'),
  standupHour: Schema.number().default(20).description('每天几点发站会摘要（0-23 本地小时）；-1 表示关闭。'),
  dodGate: Schema.boolean().default(true).description('有 DoD 清单的任务，未逐项确认时是否拒绝验收。'),
  checkpointMinutes: Schema.number().default(30).description('长任务多久没有汇报就催一次 progress；0 表示关闭。'),
  maxTasksPerMessage: Schema.number().default(8).description('一条派活消息里最多合并几张任务卡。'),
  outboxDebounceMs: Schema.number().default(500).description('出站队列合并窗口（毫秒）。'),
  stopBudgetPerMember: Schema.number().default(2).description('每人每小时最多几次叫停（stop）；超出降级为修正。'),
  stopBudgetTeam: Schema.number().default(4).description('全队每小时最多几次叫停。'),
  correctionBudgetPerMember: Schema.number().default(6).description('每人每小时最多几次高优先修正（correction）；超出降级为常规。'),
  urgentWakePerHour: Schema.number().default(4).description('每小时允许因为 blocked/需决策 立刻唤醒 Lead 的次数（不受常规冷却限制）。'),
  sweepIntervalMs: Schema.number().default(60_000).description('兜底巡检间隔：定期检查有积压的团队并投递，防止漏事件导致永久卡住；0 表示关闭。'),
  minPushIntervalMs: Schema.number().default(60_000).description('两次唤醒 Lead 之间的最小间隔（毫秒）。'),
  requireEvidence: Schema.boolean().default(true).description('team_report 是否强制填写 evidence（命令/测试结果/commit）。'),
  routePath: Schema.string().default('/session-team').description('面板读取状态的 Host 路由前缀。'),
  tool: Schema.boolean().default(true).description('注册团队工具。'),
  briefOnDispatch: Schema.boolean().default(true).description('首次给成员派活时附带团队身份说明。'),
  stateDir: Schema.string().default('').description('团队与台账文件的目录；留空用 $DSH_HOME/session-team。'),
  resumeStaleMs: Schema.number().default(300_000).description('派活后多久没有汇报且成员不在运行，就视为「可能已被中断」；成员还有排队输入时不算。'),
  checkIntervalMs: Schema.number().default(1_000).description('空闲恢复检查的最小间隔（毫秒），只在有未完成任务时运行。'),
})

/** 号码化成员名。 */
function memberLabel(member) {
  return member.role === '' ? member.name : `${member.name}（${member.role}）`
}

/** 把多行正文压成一行。 */
function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** 一个从不取消的信号。 */
function idleSignal() {
  return new AbortController().signal
}

/** 规范化一个团队成员。 */
function normalizeMember(raw, index) {
  if (raw === null || typeof raw !== 'object') return null
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  if (sessionId === '') return null
  return {
    sessionId,
    name: (typeof raw.name === 'string' ? raw.name.trim() : '') || `成员 ${index + 1}`,
    role: typeof raw.role === 'string' ? raw.role.trim() : '',
    stage: Number.isFinite(raw.stage) ? Number(raw.stage) : index + 1,
  }
}

/** 规范化一个团队。 */
function normalizeTeam(raw, index) {
  if (raw === null || typeof raw !== 'object') return null
  const members = (Array.isArray(raw.members) ? raw.members : [])
    .map(normalizeMember)
    .filter(Boolean)
  const lead = typeof raw.lead === 'string' && raw.lead !== '' && members.some(m => m.sessionId === raw.lead)
    ? raw.lead
    : (members[0]?.sessionId ?? '')
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : `team-${index + 1}`,
    name: (typeof raw.name === 'string' ? raw.name.trim() : '') || `团队 ${index + 1}`,
    cwd: typeof raw.cwd === 'string' ? raw.cwd.trim() : '',
    lead,
    members,
    // 成员变动通知：manual = 只在用户点「发送变更通知」时投递；auto = Lead 空闲即投递。
    notifyMode: raw.notifyMode === 'auto' ? 'auto' : 'manual',
    docOwner: typeof raw.docOwner === 'string' ? raw.docOwner : '',
    context: typeof raw.context === 'string' ? raw.context : '',
    verifyCommand: typeof raw.verifyCommand === 'string' && raw.verifyCommand.trim() !== ''
      ? raw.verifyCommand.trim()
      : null,
    templates: (function () {
      const source = raw.templates
      if (source === null || typeof source !== 'object' || Array.isArray(source)) return {}
      const out = {}
      for (const [key, value] of Object.entries(source)) {
        if (typeof key === 'string' && key !== '' && typeof value === 'string') out[key] = value
      }
      return out
    })(),
    docPaths: Array.isArray(raw.docPaths) ? raw.docPaths.map(item => String(item)).filter(item => item !== '') : [],
    createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : Date.now(),
  }
}

/**
 * 注册团队工具与路由。
 * @param ctx - Cordis 插件上下文。
 * @param config - 已校验的插件配置。
 */
export async function apply(ctx, config) {
  const stateRoot = typeof config.stateDir === 'string' && config.stateDir.trim() !== ''
    ? config.stateDir.trim()
    : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'session-team')
  const teamsFile = join(stateRoot, 'teams.json')
  const ledgerFile = join(stateRoot, 'ledger.json')
  const legacyRosterFile = join(stateRoot, 'roster.json')

  /** 全部团队与当前选中的团队。 */
  let teams = []
  let activeTeamId = ''
  let teamsChain = Promise.resolve()
  let teamsTimer = null

  /** 未送达/未读的汇报与派活台账，都带 teamId。 */
  const reports = []
  const assignments = []
  const notices = []
  /** 文档工单：任务进入待验收且标记需要文档时生成。 */
  const docTickets = []
  let reportSeq = 0
  let taskSeq = 0
  let noticeSeq = 0
  let docSeq = 0
  let ledgerChain = Promise.resolve()
  let reportChain = Promise.resolve()
  const reportsFile = join(stateRoot, 'reports.jsonl')
  const reportsArchiveFile = join(stateRoot, 'reports-archive.jsonl')
  let ledgerTimer = null
  /** 每个团队一个投递防抖定时器。 */
  const deliveryTimers = new Map()
  const retryTimers = new Map()
  const pushLog = new Map()
  let lastFlush = null
  let sweepTimer = null
  const stopLog = new Map()
  const correctionLog = new Map()
  const urgentWakeLog = new Map()
  const outboxTimers = new Map()
  const docTimers = new Map()
  const noticeTimers = new Map()
  let delivering = false
  let noticeDelivering = false
  let lastLayout = null
  let lastClientError = null
  const clientTraces = []
  /** 已附带过身份说明的成员。 */
  const briefed = new Set()

  const teamById = id => teams.find(team => team.id === id) ?? null
  const activeTeam = () => teamById(activeTeamId) ?? teams[0] ?? null
  /** 调用者属于哪个团队：优先其担任 Lead 的团队，其次作为成员的团队。 */
  const teamForAgent = agentId => teams.find(team => team.lead === agentId)
    ?? teams.find(team => team.members.some(member => member.sessionId === agentId))
    ?? null

  // ---- 团队清单持久化 ----

  /** 读取 teams.json；没有就尝试把旧版单团队配置迁移过来。 */
  async function loadTeams() {
    let data
    try {
      data = JSON.parse(await readFile(teamsFile, 'utf8'))
    } catch {
      data = null
    }
    if (data !== null && Array.isArray(data.teams)) {
      teams = data.teams.map(normalizeTeam).filter(Boolean)
      activeTeamId = typeof data.activeTeamId === 'string' ? data.activeTeamId : ''
    }
    if (teams.length === 0) {
      const legacy = await readLegacyTeam()
      if (legacy !== null) teams = [legacy]
    }
    if (teamById(activeTeamId) === null) activeTeamId = teams[0]?.id ?? ''
  }

  /** 旧版单团队：先看 roster.json，再看 Config 里的 members。 */
  async function readLegacyTeam() {
    let rawMembers = []
    let rawLead = ''
    let rawName = ''
    try {
      const legacy = JSON.parse(await readFile(legacyRosterFile, 'utf8'))
      rawMembers = Array.isArray(legacy.members) ? legacy.members : []
      rawLead = typeof legacy.leadSessionId === 'string' ? legacy.leadSessionId : ''
      rawName = typeof legacy.teamName === 'string' ? legacy.teamName : ''
    } catch {
      rawMembers = Array.isArray(config.members) ? config.members : []
      rawLead = typeof config.leadSessionId === 'string' ? config.leadSessionId : ''
      rawName = typeof config.teamName === 'string' ? config.teamName : ''
    }
    const members = rawMembers.map(normalizeMember).filter(Boolean)
    if (members.length === 0) return null
    return normalizeTeam({
      id: 'team-legacy',
      name: rawName || config.teamName || '迁移团队',
      cwd: '',
      lead: rawLead,
      members,
      createdAt: Date.now(),
    }, 0)
  }

  /** 串行、原子地写团队清单。 */
  function persistTeams() {
    const snapshot = JSON.stringify({ version: 1, activeTeamId, teams }, null, 2)
    teamsChain = teamsChain
      .then(async () => {
        await mkdir(dirname(teamsFile), { recursive: true })
        const temporary = `${teamsFile}.tmp`
        await writeFile(temporary, snapshot, 'utf8')
        await rename(temporary, teamsFile)
      })
      .catch(error => {
        console.error('[dsh-session-team] teams write failed:', error)
      })
    return teamsChain
  }

  /** 防抖保存团队清单。 */
  function scheduleTeamsSave() {
    if (teamsTimer !== null) return
    teamsTimer = setTimeout(() => {
      teamsTimer = null
      persistTeams().catch(() => {})
    }, 300)
    if (typeof teamsTimer.unref === 'function') teamsTimer.unref()
  }

  // ---- 台账持久化 ----

  /** 读取汇报队列与派活台账。 */
  async function loadLedger() {
    let data
    try {
      data = JSON.parse(await readFile(ledgerFile, 'utf8'))
    } catch {
      return
    }
    if (Array.isArray(data.reports)) {
      for (const report of data.reports) {
        if (report === null || typeof report !== 'object' || typeof report.sessionId !== 'string') continue
        if (typeof report.teamId !== 'string') report.teamId = ''
        if (reports.length < MAX_REPORTS) reports.push(report)
        reportSeq = Math.max(reportSeq, Number(report.seq) || 0)
      }
    }
    if (Array.isArray(data.assignments)) {
      for (const task of data.assignments) {
        if (task === null || typeof task !== 'object' || typeof task.sessionId !== 'string') continue
        if (typeof task.teamId !== 'string') task.teamId = ''
        assignments.push(task)
        taskSeq = Math.max(taskSeq, Number(task.seq) || 0)
      }
    }
    if (Array.isArray(data.docTickets)) {
      for (const ticket of data.docTickets) {
        if (ticket === null || typeof ticket !== 'object' || typeof ticket.id !== 'string') continue
        if (typeof ticket.teamId !== 'string') ticket.teamId = ''
        if (!Array.isArray(ticket.taskIds)) ticket.taskIds = []
        docTickets.push(ticket)
        docSeq = Math.max(docSeq, Number(String(ticket.id).split('-').pop()) || 0)
      }
    }
    if (Array.isArray(data.notices)) {
      for (const notice of data.notices) {
        if (notice === null || typeof notice !== 'object' || typeof notice.text !== 'string') continue
        if (typeof notice.teamId !== 'string') notice.teamId = ''
        if (notices.length < MAX_NOTICES) notices.push(notice)
        noticeSeq = Math.max(noticeSeq, Number(notice.seq) || 0)
      }
    }
    // 旧版台账没有 teamId：只有一个团队时整体归给它。
    if (teams.length === 1) {
      const onlyTeamId = teams[0].id
      for (const report of reports) if (report.teamId === '') report.teamId = onlyTeamId
      for (const task of assignments) if (task.teamId === '') task.teamId = onlyTeamId
      for (const notice of notices) if (notice.teamId === '') notice.teamId = onlyTeamId
    }
  }

  /** 追加一条汇报到只追加日志（信息安全网：内存淘汰不影响回取）。 */
  function appendReportRecord(report) {
    const line = `${JSON.stringify({
      id: report.id,
      seq: report.seq,
      teamId: report.teamId,
      sessionId: report.sessionId,
      name: report.name,
      taskId: report.taskId,
      state: report.state,
      summary: report.summary,
      evidence: report.evidence,
      changed: report.changed,
      risks: report.risks,
      needsDecision: report.needsDecision,
      body: report.body,
      createdAt: report.createdAt,
    })}\n`
    reportChain = reportChain
      .then(async () => {
        await mkdir(dirname(reportsFile), { recursive: true })
        await appendFile(reportsFile, line, 'utf8')
      })
      .catch(error => {
        console.error('[dsh-session-team] report append failed:', error)
      })
    return reportChain
  }

  /** 内存里的汇报超过上限时，先把最旧的追加进归档文件，再从内存淘汰。 */
  function archiveOldReports() {
    if (reports.length <= MAX_REPORTS) return
    const overflow = reports.splice(0, reports.length - MAX_REPORTS)
    const lines = overflow.map(report => JSON.stringify(report)).join('\n')
    reportChain = reportChain
      .then(async () => {
        await mkdir(dirname(reportsArchiveFile), { recursive: true })
        await appendFile(reportsArchiveFile, `${lines}\n`, 'utf8')
      })
      .catch(error => {
        console.error('[dsh-session-team] report archive failed:', error)
      })
    return reportChain
  }

  /** 按 id 回取一条汇报（内存 → 追加日志 → 归档），保证不丢。 */
  async function findReportById(id) {
    const inMemory = reports.find(report => report.id === id)
    if (inMemory !== undefined) return inMemory
    for (const file of [reportsFile, reportsArchiveFile]) {
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (line.trim() === '' || line.includes(id) === false) continue
        try {
          const record = JSON.parse(line)
          if (record.id === id) return record
        } catch { /* 跳过坏行 */ }
      }
    }
    return null
  }

  /** 串行、原子地写台账。 */
  function persistLedger() {
    const snapshot = JSON.stringify({
      version: 1,
      savedAt: new Date().toISOString(),
      assignments: assignments.slice(-MAX_ASSIGNMENTS),
      docTickets: docTickets.slice(-MAX_DOC_TICKETS),
      reports: [...reports.filter(report => !report.delivered), ...reports.filter(report => report.delivered).slice(-50)],
      notices: [...notices.filter(notice => !notice.delivered), ...notices.filter(notice => notice.delivered).slice(-20)],
    }, null, 2)
    ledgerChain = ledgerChain
      .then(async () => {
        await mkdir(dirname(ledgerFile), { recursive: true })
        const temporary = `${ledgerFile}.tmp`
        await writeFile(temporary, snapshot, 'utf8')
        await rename(temporary, ledgerFile)
      })
      .catch(error => {
        console.error('[dsh-session-team] ledger write failed:', error)
      })
    return ledgerChain
  }

  /** 防抖保存台账。 */
  function scheduleLedgerSave() {
    if (ledgerTimer !== null) return
    ledgerTimer = setTimeout(() => {
      ledgerTimer = null
      persistLedger().catch(() => {})
    }, 300)
    if (typeof ledgerTimer.unref === 'function') ledgerTimer.unref()
  }

  await loadTeams()
  await loadLedger()
  if (teams.length > 0) scheduleTeamsSave()

  // ---- 会话状态与模型 ----

  /** 会话清单摘要（冷会话只读头，不激活 Agent）。 */
  async function sessionSummaries(signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.list !== 'function') return null
    try {
      const value = await controller.list({}, signal ?? idleSignal())
      return new Map(value.items.map(item => [item.sessionId, item]))
    } catch {
      return null
    }
  }

  /** 只对活着的会话问一次精确状态。 */
  async function sessionState(sessionId, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.state !== 'function') return null
    try {
      const state = await controller.state({ sessionId }, signal ?? idleSignal())
      return {
        active: state.active === true,
        running: state.running === true,
        pendingInput: Array.isArray(state.pendingInput) ? state.pendingInput : [],
        queued: Array.isArray(state.queue) ? state.queue.length : 0,
      }
    } catch {
      return null
    }
  }

  /** 精确状态缓存：/state 会被面板高频轮询，缓存 3 秒避免每次问全队。 */
  const stateCache = new Map()
  async function cachedSessionState(sessionId, signal) {
    const now = Date.now()
    const hit = stateCache.get(sessionId)
    if (hit !== undefined && now - hit.at < 3_000) return hit.value
    const value = await sessionState(sessionId, signal)
    if (value !== null) stateCache.set(sessionId, { at: now, value })
    return value
  }

  /** 一个成员的显示状态（含「等待你处理」：审批或提问）。 */
  async function memberState(sessionId, summaries, signal) {
    const summary = summaries?.get(sessionId)
    const base = {
      active: summary?.agentAvailable === true,
      running: summary?.running === true,
      pendingInput: [],
      queued: 0,
    }
    if (base.active) {
      const exact = await cachedSessionState(sessionId, signal)
      return exact ?? base
    }
    // 冷会话虽然读不到 pendingInput，但仍尝试一次（DSH 若已加载会有值）。
    const exact = await cachedSessionState(sessionId, signal)
    return exact ?? base
  }

  /** 某个团队的 Lead 是否活着且空闲。 */
  /**
   * 会话是否可投递：只有「正在跑」才需要等；冷会话（未加载）照样能接收，
   * DSH 会在收到消息时把它唤醒。未知状态按可投递处理。
   */
  async function sessionIdle(sessionId) {
    const summaries = await sessionSummaries()
    const summary = summaries?.get(sessionId)
    if (summary === undefined) return true
    return summary.running !== true
  }

  async function leadIsIdle(team) {
    if (team === null || team.lead === '') return false
    const summaries = await sessionSummaries()
    const summary = summaries?.get(team.lead)
    if (!summary) return false
    return summary.agentAvailable === true && summary.running !== true
  }

  /** 向一个会话投递一条 user 消息。 */
  async function promptSession(sessionId, text, mode, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw new Error('sessionController 不可用，无法投递消息')
    }
    const requestId = `session-team-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await controller.prompt(
      { requestId, sessionId, mode, content: [{ type: 'text', text }] },
      signal ?? idleSignal(),
    )
    return true
  }

  /** 模型目录缓存。 */
  let modelCatalogCache = { at: 0, value: null }

  /** 读取可路由的模型目录。 */
  /**
   * 读取部署的模型目录。
   * 新版 DSH 把目录移到 `modelController.catalog()`；旧版在 `sessionController.modelCatalog()`，
   * 两个都试，避免 DSH 升级后目录变空。
   */
  async function modelCatalog(force) {
    if (!force && modelCatalogCache.value !== null && Date.now() - modelCatalogCache.at < 60_000) {
      return modelCatalogCache.value
    }
    const sessionController = ctx.get('sessionController')
    const modelController = ctx.get('modelController')
    const sources = [
      typeof modelController?.catalog === 'function' ? () => modelController.catalog() : null,
      typeof sessionController?.modelCatalog === 'function' ? () => sessionController.modelCatalog() : null,
    ].filter(source => source !== null)
    if (sources.length === 0) return null
    for (const source of sources) {
      try {
        const value = await source()
        if (value !== null && value !== undefined) {
          modelCatalogCache = { at: Date.now(), value }
          return value
        }
      } catch { /* 试下一个来源 */ }
    }
    return null
  }

  /** 成员模型选择缓存。 */
  const memberModelCache = new Map()

  /** 读成员下一个回合会用的模型。 */
  async function memberModel(sessionId, signal) {
    const cached = memberModelCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < 5_000) return cached.value
    const controller = ctx.get('sessionController')
    let value = null
    if (controller && typeof controller.projections === 'function') {
      try {
        const snapshot = await controller.projections({ sessionId }, signal ?? idleSignal())
        const selection = snapshot?.values?.modelSelection
        const chosen = selection?.next ?? selection?.lastUsed ?? null
        if (chosen && typeof chosen.provider === 'string' && typeof chosen.model === 'string') {
          value = {
            provider: chosen.provider,
            model: chosen.model,
            reasoningEffort: typeof chosen.reasoningEffort === 'string' ? chosen.reasoningEffort : '',
          }
        }
      } catch {
        value = null
      }
    }
    memberModelCache.set(sessionId, { at: Date.now(), value })
    return value
  }

  /** 面板/工具用的模型目录快照。 */
  async function modelSnapshot(force) {
    const catalog = await modelCatalog(force)
    if (catalog === null) return null
    return {
      default: {
        provider: catalog.default?.provider ?? '',
        model: catalog.default?.model ?? '',
      },
      providers: (catalog.groups ?? []).map(group => ({
        id: group.id,
        name: group.name,
        models: (group.models ?? []).map(model => ({
          id: model.id,
          name: model.name,
          description: model.description ?? '',
          efforts: (model.reasoning?.efforts ?? []).map(effort => ({ id: effort.id, name: effort.name })),
          defaultEffort: model.reasoning?.defaultEffort ?? '',
        })),
      })),
      failures: (catalog.failures ?? []).map(failure => failure.message ?? String(failure.id ?? '')),
    }
  }

  /** 当前可用的 Agent 模式（preset）列表，供面板选择。 */
  async function presetCatalog() {
    const presets = ctx.get('agentPresets')
    if (!presets || typeof presets.list !== 'function') return null
    try {
      const list = await presets.list()
      return list
        .filter(preset => preset && typeof preset.id === 'string' && preset.id !== '')
        .map(preset => ({
          id: preset.id,
          name: typeof preset.name === 'string' && preset.name !== '' ? preset.name : preset.id,
          description: typeof preset.description === 'string' ? preset.description : '',
          order: Number.isFinite(preset.order) ? Number(preset.order) : 0,
          broken: preset.broken !== undefined,
        }))
        .sort((left, right) => left.order - right.order)
    } catch {
      return null
    }
  }

  /** 给某个成员换模型（只写该会话，不动全局默认）。 */
  async function selectMemberModel(member, provider, model, reasoningEffort, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.resolveAgent !== 'function') {
      throw new Error('sessionController 不可用，无法切换模型')
    }
    const catalog = await modelCatalog(true)
    const entry = catalog?.groups?.find(group => group.id === provider)?.models?.find(item => item.id === model)
    if (!entry) throw new Error(`模型不在当前可用目录里：${provider} / ${model}`)
    const route = await controller.resolveAgent(member.sessionId)
    if (!route || !route.agent) {
      throw new Error(`无法激活成员会话（${route?.error?.code ?? 'UNKNOWN'}）：${member.sessionId}`)
    }
    const selection = {
      provider,
      model,
      ...(typeof reasoningEffort === 'string' && reasoningEffort !== '' ? { reasoningEffort } : {}),
    }
    route.agent.model.select(selection)
    memberModelCache.delete(member.sessionId)
    return {
      ...selection,
      reasoningEffort: selection.reasoningEffort ?? '',
      label: `${entry.name}${selection.reasoningEffort === undefined ? '' : ` · ${selection.reasoningEffort}`}`,
    }
  }

  // ---- 会话对话预览（右侧抽屉） ----

  /** 把消息 content 里的文本块拼成一段文字。 */
  function textOfBlocks(blocks) {
    if (!Array.isArray(blocks)) return ''
    const parts = []
    for (const block of blocks) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('\n').trim()
  }

  /** 助手消息里请求过的工具名（去重、最多 6 个）。 */
  function toolNamesOf(blocks) {
    if (!Array.isArray(blocks)) return []
    const names = []
    for (const block of blocks) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'tool-call' && typeof block.name === 'string' && !names.includes(block.name)) {
        names.push(block.name)
      }
    }
    return names.slice(0, 6)
  }

  /** 读一个会话最近的消息（只读，不激活 Agent）。 */
  async function transcriptOf(sessionId, limit, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.events !== 'function') throw new Error('sessionController 不可用')
    const page = await controller.events({
      address: { kind: 'session', sessionId },
      maxMessages: limit,
    }, signal ?? idleSignal())
    const messages = []
    for (const record of page?.records ?? []) {
      const event = record?.event
      if (event === null || typeof event !== 'object') continue
      const data = event.data ?? {}
      const seq = Number(event.seq) || 0
      const time = Number(event.time) || 0
      if (event.type === 'user/message') {
        const text = textOfBlocks(data.content)
        if (text !== '') {
          const source = data.source ?? null
          const injected = source !== null && source !== undefined && source.kind !== 'user'
          messages.push({
            seq,
            time,
            role: 'user',
            injected,
            summary: typeof source?.form === 'object' && source.form?.summary !== undefined
              ? String(source.form.summary)
              : '',
            text: text.length > 6000 ? `${text.slice(0, 6000)}\n…` : text,
          })
        }
      } else if (event.type === 'assistant/message') {
        const message = data.message ?? {}
        const text = textOfBlocks(message.content)
        const tools = toolNamesOf(message.content)
        if (text !== '' || tools.length > 0) {
          messages.push({
            seq,
            time,
            role: 'assistant',
            text: text.length > 6000 ? `${text.slice(0, 6000)}\n…` : text,
            tools,
          })
        }
      } else if (event.type === 'tool/call') {
        messages.push({
          seq,
          time,
          role: 'tool',
          name: String(data.name ?? 'tool'),
          text: oneLine(String(data.arguments ?? ''), 300),
          tools: [],
        })
      }
    }
    return {
      sessionId,
      cursor: Number(page?.cursor ?? -1),
      hasMore: page?.hasMore === true,
      messages,
    }
  }

  // ---- 角色对话：发消息 / 中断 / 流式输出 ----

  /** 正在监听的会话：sessionId -> { abort, buffer, lastReadAt }。 */
  const watchers = new Map()
  const LIVE_TEXT_LIMIT = 4000
  let watcherTimer = null

  /** 把 assistant-stream 的 chunk 折进缓冲区。 */
  function applyStreamChunk(buffer, chunk) {
    if (chunk === null || typeof chunk !== 'object') return
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      buffer.text = (buffer.text + chunk.text).slice(-LIVE_TEXT_LIMIT)
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      buffer.reasoning = (buffer.reasoning + chunk.text).slice(-LIVE_TEXT_LIMIT)
    } else if (chunk.type === 'tool-call-delta' && typeof chunk.name === 'string' && chunk.name !== '') {
      if (!buffer.tools.includes(chunk.name)) buffer.tools = [...buffer.tools, chunk.name].slice(-8)
    }
  }

  /** 应用一帧流式输出。 */
  function applyStreamFrame(buffer, frame) {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'start') {
      buffer.text = ''
      buffer.reasoning = ''
      buffer.tools = []
      return
    }
    if (frame.type === 'end') {
      buffer.text = ''
      buffer.reasoning = ''
      buffer.tools = []
      return
    }
    if (frame.type === 'chunk') applyStreamChunk(buffer, frame.chunk)
  }

  /** 订阅一个会话的实时状态与流式文本；重复调用会替换旧订阅。 */
  function startWatch(sessionId) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.follow !== 'function') {
      throw new Error('sessionController.follow 不可用，无法查看流式输出')
    }
    stopWatch(sessionId)
    const abort = new AbortController()
    const buffer = { text: '', reasoning: '', tools: [], updatedAt: Date.now(), error: '' }
    watchers.set(sessionId, { abort, buffer, lastReadAt: Date.now() })
    const signal = abort.signal
    ;(async () => {
      try {
        const stream = controller.follow({
          address: { kind: 'session', sessionId },
          maxMessages: 1,
          activate: false,
          assistantStream: true,
        }, signal)
        for await (const frame of stream) {
          const entry = watchers.get(sessionId)
          if (entry === undefined) break
          entry.buffer.updatedAt = Date.now()
          if (frame?.type === 'assistant-stream') {
            applyStreamFrame(entry.buffer, frame.frame)
          } else if (frame?.type === 'snapshot') {
            entry.buffer.text = ''
            entry.buffer.reasoning = ''
            entry.buffer.tools = []
            const baseline = frame.assistantStream?.activeAttempt
            if (baseline !== undefined && Array.isArray(baseline.stream)) {
              for (const chunk of baseline.stream) applyStreamChunk(entry.buffer, chunk)
            }
          }
        }
      } catch (error) {
        const entry = watchers.get(sessionId)
        if (entry !== undefined && signal.aborted !== true) {
          entry.buffer.error = error instanceof Error ? error.message : String(error)
        }
      }
    })()
    if (watcherTimer === null) {
      watcherTimer = setInterval(() => {
        const now = Date.now()
        for (const [sessionId, entry] of watchers) {
          if (now - entry.lastReadAt > 120_000) stopWatch(sessionId)
        }
      }, 30_000)
      if (typeof watcherTimer.unref === 'function') watcherTimer.unref()
    }
    return { ok: true, sessionId }
  }

  /** 停止监听一个会话。 */
  function stopWatch(sessionId) {
    const entry = watchers.get(sessionId)
    if (entry === undefined) return { ok: true, removed: false }
    watchers.delete(sessionId)
    try { entry.abort.abort() } catch { /* 忽略 */ }
    return { ok: true, removed: true }
  }

  /** 读一个会话的实时状态与流式文本缓冲。 */
  async function liveState(sessionId, signal) {
    const entry = watchers.get(sessionId)
    const controller = ctx.get('sessionController')
    let state = null
    if (controller && typeof controller.state === 'function') {
      try {
        state = await controller.state({ sessionId }, signal ?? idleSignal())
      } catch { /* 保持空 */ }
    }
    if (entry === undefined) {
      return { ok: true, watching: false, running: state?.running === true, active: state?.active === true, pendingInput: state?.pendingInput ?? [] }
    }
    entry.lastReadAt = Date.now()
    return {
      ok: true,
      watching: true,
      running: state?.running === true,
      active: state?.active === true,
      pendingInput: state?.pendingInput ?? [],
      queue: (state?.queue ?? []).length,
      streamText: entry.buffer.text,
      streamReasoning: entry.buffer.reasoning,
      tools: entry.buffer.tools,
      updatedAt: new Date(entry.buffer.updatedAt).toISOString(),
      error: entry.buffer.error,
    }
  }

  /** 给某个角色发一条普通消息（不记派活台账）。 */
  async function sendMessage(sessionId, text, mode, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') throw new Error('sessionController 不可用')
    const body = String(text ?? '').trim()
    if (body === '') throw new Error('消息不能为空')
    await controller.prompt({
      requestId: `session-team-msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionId,
      mode: mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text: body.slice(0, 8000) }],
    }, signal ?? idleSignal())
    return { ok: true, sessionId, mode: mode === 'steer' ? 'steer' : 'queue' }
  }

  // ---- 项目分组（workspace） ----

  /** 团队 cwd 对应的持久工作区：不存在就建一个，让新会话直接落到项目分组里。 */
  async function workspaceFor(cwd, title) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry || typeof registry.create !== 'function') return null
    const path = String(cwd ?? '').trim()
    if (path === '' || !path.startsWith('/')) return null
    try {
      return await registry.create(path, String(title ?? ''))
    } catch {
      return null
    }
  }

  /** 把若干会话挂到团队工作区；已属于其他工作区的会话不搬动。 */
  async function attachSessionsToWorkspace(workspace, sessionIds) {
    if (workspace === null || typeof workspace.attachSession !== 'function') return { attached: 0, skipped: 0 }
    const registry = ctx.get('workspaceRegistry')
    const owned = new Set()
    try {
      for (const item of registry?.list?.() ?? []) {
        for (const id of item.sessionIds ?? []) owned.add(id)
      }
    } catch { /* 忽略 */ }
    let attached = 0
    let skipped = 0
    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (owned.has(sessionId)) { skipped += 1; continue }
      try {
        await workspace.attachSession(sessionId)
        attached += 1
      } catch { skipped += 1 }
    }
    return { attached, skipped }
  }

  // ---- 汇报 ----

  const isPushableReport = report => report.pushable === true
    || PUSHABLE_STATES.has(report.state)
    || report.needsDecision === true
  const pendingReportsOf = team => reports.filter(report => !report.delivered && report.teamId === team.id && isPushableReport(report))
  const REPORT_RANK = { blocked: 0, question: 1, done: 2 }
  /** 汇报投递顺序：卡住的优先，其次需决策，最后已完成；同级按到达顺序。 */
  const sortByOrder = (a, b) => {
    const rank = report => (report.state === 'blocked'
      ? 0
      : report.state === 'question' ? 1
        : report.needsDecision === true ? 2 : REPORT_RANK[report.state] ?? 3)
    return rank(a) - rank(b) || a.stage - b.stage || a.seq - b.seq
  }

  /** 汇总摘要文本。 */
  /**
   * 把待投递汇报渲染成「信封列表」：每行只放 summary 与证据缩写，受 digestBudget 限制。
   * @returns 文本与真正写进去的汇报（只有这些才算已投递）
   */
  function formatDigest(team, batch, total) {
    const head = `[团队汇报] 团队「${team.name}」有 ${total} 条待处理，本次送达：`
    const lines = [head]
    const included = []
    let used = head.length
    for (const report of batch) {
      const evidence = oneLine(report.evidence ?? '', 200)
      const line = `${included.length + 1}. #${report.seq} ${report.name} · ${report.state} · ${report.summary ?? report.subject ?? ''}`
      const extra = evidence === '' ? '' : `\n   证据：${evidence}`
      const cost = line.length + extra.length + 1
      if (used + cost > Math.max(200, config.digestBudget) && included.length > 0) break
      lines.push(line)
      if (extra !== '') lines.push(extra)
      if (report.needsDecision === true) lines.push('   ⚑ 需要你决定')
      used += cost
      included.push(report)
    }
    const remaining = total - included.length
    lines.push(remaining > 0
      ? `（还有 ${remaining} 条：用 team_collect 继续读；要看完整细节用 team_collect { ids: [\"report-…\"] }。）`
      : '（这是当前全部待处理汇报。不要逐条回复汇报者；需要安排下一步时用 team_dispatch。）')
    // 验收纪律：每次读汇报都提醒一次，避免 Lead 读完就忘。
    lines.push('（验收：读完本批汇报后，合格的用 team_accept 通过（可先 dry_run 看清单），'
      + '不合格的用 team_reject 打回并写原因。任务不会自己关闭。）')
    return { text: lines.join('\n'), included }
  }

  /** 投递一批汇报给团队 Lead。 */
  /** 唤醒预算：每小时次数 + 最小间隔（force 时只跳过间隔，不跳过次数上限除非 budget 为 0）。 */
  function pushAllowed(team, force) {
    const windowMs = Math.max(1, config.pushWindowMs)
    const log = (pushLog.get(team.id) ?? []).filter(at => Date.now() - at < windowMs)
    pushLog.set(team.id, log)
    if (log.length > 0) {
      const last = log[log.length - 1]
      if (!force && Date.now() - last < config.minPushIntervalMs) {
        return { ok: false, reason: 'cooldown', waitMs: Math.max(1, config.minPushIntervalMs - (Date.now() - last)) }
      }
    }
    if (config.maxPushesPerHour > 0 && log.length >= config.maxPushesPerHour) {
      const oldest = log[0]
      const waitMs = Math.max(1, Math.max(1, config.pushWindowMs) - (Date.now() - oldest))
      return { ok: false, reason: 'budget', waitMs }
    }
    return { ok: true, reason: '' }
  }

  async function flushReports(team, force) {
    if (delivering) return { delivered: 0, reason: 'busy' }
    if (team === null || team.lead === '') return { delivered: 0, reason: 'no-lead' }
    const pending = pendingReportsOf(team)
    if (pending.length === 0) return { delivered: 0, reason: 'empty' }
    if (!force && !(await leadIsIdle(team))) {
      lastFlush = { reason: 'lead-busy', at: new Date().toISOString() }
      return { delivered: 0, reason: 'lead-busy' }
    }
    const hasUrgent = pending.some(report => report.state === 'blocked' || report.needsDecision === true)
    let urgent = false
    if (hasUrgent && config.urgentWakePerHour > 0) {
      const key = `urgent:${team.id}`
      const used = countWithin(urgentWakeLog, key).length
      if (used < config.urgentWakePerHour) {
        urgent = true
        urgentWakeLog.set(key, [...(urgentWakeLog.get(key) ?? []), Date.now()].slice(-50))
      }
    }
    const budget = pushAllowed(team, force || urgent)
    if (budget.ok !== true) {
      lastFlush = { reason: budget.reason, at: new Date().toISOString(), waitMs: budget.waitMs ?? 0 }
      return { delivered: 0, reason: budget.reason, waitMs: budget.waitMs ?? 0 }
    }
    delivering = true
    try {
      const batch = pending.slice().sort(sortByOrder).slice(0, Math.max(1, config.maxReportsPerDigest))
      const digest = formatDigest(team, batch, pending.length)
      if (digest.included.length === 0) return { delivered: 0, reason: 'empty' }
      await promptSession(team.lead, digest.text, 'queue')
      const deliveredAt = Date.now()
      for (const report of digest.included) {
        report.delivered = true
        report.deliveredAt = deliveredAt
      }
      pushLog.set(team.id, [...(pushLog.get(team.id) ?? []), deliveredAt].slice(-50))
      lastFlush = { reason: 'ok', at: new Date().toISOString(), delivered: digest.included.length, pending: pending.length }
      scheduleLedgerSave()
      return { delivered: digest.included.length, reason: 'ok', remaining: pending.length - digest.included.length }
    } catch (error) {
      lastFlush = { reason: 'failed', at: new Date().toISOString() }
      return { delivered: 0, reason: 'failed', error: error instanceof Error ? error.message : String(error) }
    } finally {
      delivering = false
    }
  }

  /** 一次投递结束后决定是否继续排下一轮（积压未清空就一定要再排）。 */
  function afterFlush(team, result) {
    if (pendingReportsOf(team).length === 0) return
    if (result.reason === 'ok' || result.reason === 'budget'
      || result.reason === 'cooldown' || result.reason === 'lead-busy') {
      scheduleRetry(team, result.reason, result.waitMs ?? 0)
    }
  }

  /** 并行冲突：两个未完成任务改了同一个文件。 */
  function conflictsOf(team) {
    const open = assignments.filter(task => task.teamId === team.id
      && (task.state === 'dispatched' || task.state === 'running' || task.state === 'awaiting-acceptance')
      && Array.isArray(task.changed) && task.changed.length > 0)
    const pairs = []
    for (let i = 0; i < open.length; i += 1) {
      for (let j = i + 1; j < open.length; j += 1) {
        if (open[i].sessionId === open[j].sessionId) continue
        const shared = open[i].changed.filter(path => open[j].changed.includes(path))
        if (shared.length === 0) continue
        pairs.push({
          taskIds: [open[i].id, open[j].id],
          names: [open[i].name, open[j].name],
          paths: shared.slice(0, 6),
        })
      }
    }
    return pairs.slice(0, 10)
  }

  /** 长任务检查点：任务下发很久还没有任何汇报时催一条 progress（每个任务最多催一次）。 */
  async function checkpointLongTasks(team) {
    if (config.checkpointMinutes <= 0) return 0
    const deadline = Date.now() - Math.max(1, config.checkpointMinutes) * 60_000
    let nudged = 0
    for (const task of assignments) {
      if (task.teamId !== team.id) continue
      if (task.state !== 'dispatched' && task.state !== 'running') continue
      if (task.lastReportId !== '' || task.checkpointNudged === true) continue
      if (Number(task.sentAt ?? task.dispatchedAt) > deadline) continue
      task.checkpointNudged = true
      nudged += 1
      try {
        await promptSession(task.sessionId,
          `[团队协作] 任务 ${task.id}「${task.subject}」已经进行一段时间了，还没有回执。`
          + '先报一条 progress（taskId + summary + evidence 说明当前进展与已改文件），再继续，不要中断手上的工作。',
          'queue', idleSignal())
      } catch { /* 下个周期再试 */ }
    }
    if (nudged > 0) scheduleLedgerSave()
    return nudged
  }

  /** 生成一段站会/汇报摘要（也用于导出）。 */
  function buildSummary(team, hours) {
    const since = Date.now() - Math.max(1, hours) * 3_600_000
    const teamTasks = assignments.filter(task => task.teamId === team.id)
    const recent = teamTasks.filter(task => Number(task.acceptedAt ?? task.rejectedAt ?? task.dispatchedAt ?? 0) >= since)
    const done = recent.filter(task => task.state === 'accepted')
    const awaiting = teamTasks.filter(task => task.state === 'awaiting-acceptance')
    const blocked = teamTasks.filter(task => task.state === 'blocked')
    const open = teamTasks.filter(isOpenTask)
    const lines = [
      `[团队摘要] 团队「${team.name}」· 最近 ${hours} 小时`,
      `完成 ${done.length} · 待验收 ${awaiting.length} · 阻塞 ${blocked.length} · 在手 ${open.length}`,
    ]
    if (awaiting.length > 0) {
      lines.push('待验收：')
      for (const task of awaiting.slice(-8)) lines.push(`- ${task.name} · ${task.summary === '' ? task.subject : task.summary}`)
    }
    if (blocked.length > 0) {
      lines.push('阻塞：')
      for (const task of blocked.slice(-6)) lines.push(`- ${task.name} · ${task.subject}（${oneLine(task.evidence, 120)}）`)
    }
    const stale = open.filter(task => (task.state === 'dispatched' || task.state === 'running')
      && Date.now() - Number(task.sentAt ?? task.dispatchedAt ?? 0) > 6 * 3_600_000)
    if (stale.length > 0) {
      lines.push('长时间无进展：')
      for (const task of stale.slice(-6)) lines.push(`- ${task.name} · ${task.subject}`)
    }
    const conflicts = conflictsOf(team)
    if (conflicts.length > 0) {
      lines.push('并行冲突：')
      for (const pair of conflicts) lines.push(`- ${pair.names[0]} 与 ${pair.names[1]} 都在改 ${pair.paths.join('、')}`)
    }
    return lines.join('\n')
  }

  /** 兜底巡检：定期把有积压的团队再试一次，防止「没新事件就永远不投递」。 */
  function sweepPending() {
    for (const team of teams) {
      if (outboxOf(team, '').length > 0) scheduleOutboxFlush(team)
      if (pendingDocTicketsOf(team).length > 0) scheduleDocFlush(team)
      checkpointLongTasks(team).catch(() => { /* 下个周期再试 */ })
      if (pendingReportsOf(team).length === 0) continue
      if (deliveryTimers.has(team.id) || retryTimers.has(team.id)) continue
      scheduleDelivery(team, false)
    }
  }

  /** 投递被挡下时安排一次重试，避免「有积压、Lead 空闲、却再也不会重试」。 */
  function scheduleRetry(team, reason, waitMs) {
    if (retryTimers.has(team.id)) return
    const base = Math.max(50, config.retryDelayMs)
    const wait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : base
    const delay = Math.max(20, Math.min(base, wait))
    const timer = setTimeout(() => {
      retryTimers.delete(team.id)
      if (pendingReportsOf(team).length === 0) return
      flushReports(team, false).then(result => afterFlush(team, result)).catch(error => {
        console.error('[dsh-session-team] retry flush failed:', error)
      })
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    retryTimers.set(team.id, timer)
  }

  /** 防抖调度某个团队的自动投递。 */
  function scheduleDelivery(team, force) {
    if (team === null || team.lead === '') return
    if (!config.deliverOnIdle && !force) return
    if (deliveryTimers.has(team.id)) return
    const timer = setTimeout(() => {
      deliveryTimers.delete(team.id)
      flushReports(team, force).then(result => afterFlush(team, result)).catch(error => {
        console.error('[dsh-session-team] flush failed:', error)
      })
    }, Math.max(0, config.digestDebounceMs))
    if (typeof timer.unref === 'function') timer.unref()
    deliveryTimers.set(team.id, timer)
  }

  // ---- 成员变动通知 ----

  /** 当前团队里未送达的成员变动通知。 */
  const pendingNoticesOf = team => notices.filter(notice => !notice.delivered && notice.teamId === team.id)

  /** 生成一条「成员名单」通知文本；highlight 里的会话会被标记为新成员。 */
  function formatRosterNotice(team, headline, highlight = []) {
    const marks = new Set(highlight.filter(id => typeof id === 'string'))
    const lines = [
      `[团队成员变动] ${headline}`,
      `团队「${team.name}」现在有 ${team.members.length} 位成员：`,
    ]
    for (const member of team.members) {
      const tags = []
      if (marks.has(member.sessionId)) tags.push('新成员')
      if (member.sessionId === team.lead) tags.push('Lead')
      const role = member.role === '' ? '' : `（${member.role}）`
      lines.push(`- ${member.name}${role} · 优先级 ${member.stage}${tags.length === 0 ? '' : ` · ${tags.join(' / ')}`}`)
    }
    lines.push('（这是成员名单变更通知，不需要回复。核对或查看完整名单用 team_roster；'
      + '给新成员安排工作用 team_dispatch，target 写成员名。角色说明见上面的括号。）')
    return lines.join('\n')
  }

  /** 记一条成员变动通知并调度投递。 */
  function queueRosterNotice(team, headline, highlight = []) {
    if (team === null || team.lead === '') return
    notices.push({
      seq: ++noticeSeq,
      teamId: team.id,
      text: formatRosterNotice(team, headline, highlight),
      createdAt: Date.now(),
      delivered: false,
    })
    if (notices.length > MAX_NOTICES) notices.splice(0, notices.length - MAX_NOTICES)
    scheduleLedgerSave()
    if (team.notifyMode === 'auto') scheduleNoticeDelivery(team, false)
  }

  /** 把某个团队未送达的成员变动通知合并成一条发给 Lead。 */
  async function flushNotices(team, force) {
    if (noticeDelivering) return { delivered: 0, reason: 'busy' }
    if (team === null || team.lead === '') return { delivered: 0, reason: 'no-lead' }
    const pending = pendingNoticesOf(team)
    if (pending.length === 0) return { delivered: 0, reason: 'empty' }
    if (!force && !(await leadIsIdle(team))) {
      lastFlush = { reason: 'lead-busy', at: new Date().toISOString() }
      return { delivered: 0, reason: 'lead-busy' }
    }
    noticeDelivering = true
    try {
      const text = pending.map(notice => notice.text).join('\n\n')
      await promptSession(team.lead, text, 'queue')
      const deliveredAt = Date.now()
      for (const notice of pending) {
        notice.delivered = true
        notice.deliveredAt = deliveredAt
      }
      scheduleLedgerSave()
      return { delivered: pending.length, reason: 'ok' }
    } catch (error) {
      return { delivered: 0, reason: 'failed', error: error instanceof Error ? error.message : String(error) }
    } finally {
      noticeDelivering = false
    }
  }

  /** 防抖调度某个团队的成员变动通知投递。 */
  function scheduleNoticeDelivery(team, force) {
    if (team === null || team.lead === '') return
    if (noticeTimers.has(team.id)) return
    const timer = setTimeout(() => {
      noticeTimers.delete(team.id)
      flushNotices(team, force).catch(error => {
        console.error('[dsh-session-team] notice flush failed:', error)
      })
    }, Math.max(0, config.digestDebounceMs))
    if (typeof timer.unref === 'function') timer.unref()
    noticeTimers.set(team.id, timer)
  }

  /** 某个 Lead 变空闲时投递它团队的汇报。 */
  ctx.effect(
    () => ctx.on('agent/status', payload => {
      const agentId = payload?.agent?.id
      if (typeof agentId !== 'string') return
      if (payload.status !== 'idle') return
      const team = teams.find(candidate => candidate.lead === agentId)
      if (team !== undefined) {
        if (pendingReportsOf(team).length > 0) scheduleDelivery(team, false)
        if (team.notifyMode === 'auto' && pendingNoticesOf(team).length > 0) scheduleNoticeDelivery(team, false)
        return
      }
      // 成员空闲：有开放任务但没回执 → 催一次（每个任务最多一次）。
      const owner = teams.find(candidate => candidate.lead !== agentId
        && candidate.members.some(member => member.sessionId === agentId))
      if (owner !== undefined) {
        const member = owner.members.find(candidate => candidate.sessionId === agentId)
        if (member !== undefined && outboxOf(owner, agentId).length > 0) {
          flushOneOutbox(owner, member).catch(error => {
            console.error('[dsh-session-team] outbox flush failed:', error)
          })
        }
        nudgeUnreported(owner, agentId).catch(error => {
          console.error('[dsh-session-team] nudge failed:', error)
        })
      }
    }),
    'session-team: lead idle delivery',
  )

  /** 每天固定时间给 Lead 发一段站会摘要。 */
  let standupDay = ''
  async function maybeStandup() {
    const hour = config.standupHour
    if (hour < 0) return
    const now = new Date()
    if (now.getHours() !== hour) return
    const day = now.toISOString().slice(0, 10)
    if (standupDay === day) return
    standupDay = day
    for (const team of teams) {
      if (team.lead === '') continue
      if (!(await sessionIdle(team.lead))) continue
      try {
        await promptSession(team.lead, buildSummary(team, 24), 'queue', idleSignal())
      } catch { /* 明天再发 */ }
    }
  }

  /** 兜底巡检：即使没有任何事件，也保证积压最终被投递。 */
  if (config.sweepIntervalMs > 0) {
    ctx.effect(
      () => {
        const timer = setInterval(() => {
          sweepPending()
          maybeStandup().catch(() => { /* 忽略 */ })
        }, Math.max(5_000, config.sweepIntervalMs))
        const kick = setTimeout(sweepPending, 2_000)
        if (typeof timer.unref === 'function') timer.unref()
        if (typeof kick.unref === 'function') kick.unref()
        return () => {
          clearInterval(timer)
          clearTimeout(kick)
        }
      },
      'session-team: delivery sweep',
    )
  }

  /** 卸载时清掉所有定时器。 */
  ctx.effect(
    () => () => {
      for (const timer of deliveryTimers.values()) clearTimeout(timer)
      deliveryTimers.clear()
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      for (const timer of outboxTimers.values()) clearTimeout(timer)
      outboxTimers.clear()
      for (const timer of docTimers.values()) clearTimeout(timer)
      docTimers.clear()
      for (const timer of noticeTimers.values()) clearTimeout(timer)
      noticeTimers.clear()
      for (const sessionId of [...watchers.keys()]) stopWatch(sessionId)
      if (watcherTimer !== null) {
        clearInterval(watcherTimer)
        watcherTimer = null
      }
      if (teamsTimer !== null) clearTimeout(teamsTimer)
      if (ledgerTimer !== null) clearTimeout(ledgerTimer)
    },
    'session-team: pending timers',
  )

  // ---- 派活 ----

  const OPEN_TASK_STATES = new Set(['queued', 'outbox', 'waiting', 'dispatched', 'paused', 'running', 'awaiting-acceptance', 'rejected'])
  /**
   * 正在占用成员 WIP 的状态：已经交到手上、还没交回结果的。
   * 待验收/已阻塞/排队的任务不算——否则没人验收时会把成员彻底堵死。
   */
  const ACTIVE_TASK_STATES = new Set(['dispatched', 'paused', 'running', 'rejected'])
  const isOpenTask = task => OPEN_TASK_STATES.has(task.state)

  /** 在团队目录执行验证命令，返回是否通过。 */
  async function runVerify(team) {
    const command = typeof team.verifyCommand === 'string' && team.verifyCommand !== ''
      ? team.verifyCommand
      : (typeof config.verifyCommand === 'string' ? config.verifyCommand.trim() : '')
    if (command === '') return null
    const { spawn } = await import('node:child_process')
    return await new Promise(resolve => {
      let output = ''
      const cwd = team.cwd === '' ? process.cwd() : team.cwd
      const child = spawn(command, { cwd, shell: true, timeout: Math.max(5_000, config.verifyTimeoutMs) })
      const append = chunk => { output = (output + String(chunk)).slice(-4000) }
      child.stdout?.on('data', append)
      child.stderr?.on('data', append)
      child.on('error', error => resolve({ ok: false, exitCode: -1, output: String(error) }))
      child.on('close', code => resolve({ ok: code === 0, exitCode: code ?? -1, output }))
    })
  }

  /** 把一份汇报挂到对应派活：优先按 taskId，其次按该成员最早的未完成任务。 */
  function linkReportToAssignment(team, report) {
    let task
    if (typeof report.taskId === 'string' && report.taskId !== '' && report.taskId !== 'adhoc') {
      task = assignments.find(candidate => candidate.teamId === team.id && candidate.id === report.taskId)
    }
    if (task === undefined) {
      task = assignments.find(candidate => candidate.teamId === team.id
        && candidate.sessionId === report.sessionId
        && (candidate.state === 'dispatched' || candidate.state === 'paused' || candidate.state === 'running'))
    }
    if (task === undefined) return
    task.lastReportId = report.id
    task.reportedAt = Date.now()
    task.summary = report.summary ?? task.summary ?? ''
    if (report.state === 'progress') {
      if (task.state === 'dispatched' || task.state === 'paused') task.state = 'running'
      return
    }
    task.evidence = report.evidence ?? ''
    task.verify = report.verify ?? null
    if (Array.isArray(report.changed)) task.changed = report.changed
    if (Array.isArray(report.checked)) task.checked = report.checked
    task.needsDecision = report.needsDecision === true
    if (report.state === 'blocked') {
      task.state = 'blocked'
      return
    }
    if (report.state === 'done') {
      task.state = 'awaiting-acceptance'
      task.awaitingSince = Date.now()
      enqueueDocTicket(team, task)
    }
  }

  /** 解析派活目标：成员名、session id 或 all。 */
  function resolveTargets(team, target) {
    const text = String(target ?? '').trim()
    if (text === '' || text === 'all' || text === '*') {
      return team.members.filter(member => member.sessionId !== team.lead)
    }
    const byId = team.members.find(member => member.sessionId === text)
    if (byId) return [byId]
    if ((text === 'lead' || text === 'Lead' || text === '管理') && team.lead !== '') {
      return team.members.filter(member => member.sessionId === team.lead)
    }
    const lowered = text.toLowerCase()
    return team.members.filter(member => member.name.toLowerCase() === lowered)
  }

  /** 紧急度：stop 叫停（打断）/ correction 修正 / normal 常规 / defer 延后。 */
  const URGENCY_RANK = { stop: 0, correction: 1, normal: 2, defer: 3 }
  const URGENCY_LABEL = { stop: '叫停', correction: '修正', normal: '常规', defer: '延后' }

  /** 把任意输入规整成合法紧急度。 */
  function normalizeUrgency(value) {
    return URGENCY_RANK[value] === undefined ? 'normal' : value
  }

  /** 预算窗口内的调用次数。 */
  function countWithin(log, key) {
    const windowMs = Math.max(1, config.pushWindowMs)
    const list = (log.get(key) ?? []).filter(at => Date.now() - at < windowMs)
    log.set(key, list)
    return list
  }

  /** 判定一次叫停/修正是否还有预算，超出则降级。 */
  function admitUrgency(team, member, urgency) {
    if (urgency !== 'stop' && urgency !== 'correction') {
      return { urgency, degraded: false, reason: '' }
    }
    const memberKey = `${team.id}:${member.sessionId}`
    if (urgency === 'stop') {
      const memberLimit = Math.max(0, config.stopBudgetPerMember)
      const teamLimit = Math.max(0, config.stopBudgetTeam)
      if (memberLimit > 0 && countWithin(stopLog, memberKey).length >= memberLimit) {
        return { urgency: 'correction', degraded: true, reason: '该成员本小时叫停预算已用完，已降级为修正' }
      }
      if (teamLimit > 0 && countWithin(stopLog, team.id).length >= teamLimit) {
        return { urgency: 'correction', degraded: true, reason: '全队本小时叫停预算已用完，已降级为修正' }
      }
      return { urgency, degraded: false, reason: '' }
    }
    const limit = Math.max(0, config.correctionBudgetPerMember)
    if (limit > 0 && countWithin(correctionLog, memberKey).length >= limit) {
      return { urgency: 'normal', degraded: true, reason: '该成员本小时修正预算已用完，已降级为常规排队' }
    }
    return { urgency, degraded: false, reason: '' }
  }

  /** 记录一次叫停/修正的使用。 */
  function recordUrgency(team, member, urgency) {
    if (urgency === 'stop') {
      stopLog.set(`${team.id}:${member.sessionId}`, [...(stopLog.get(`${team.id}:${member.sessionId}`) ?? []), Date.now()].slice(-50))
      stopLog.set(team.id, [...(stopLog.get(team.id) ?? []), Date.now()].slice(-50))
    }
    if (urgency === 'correction') {
      correctionLog.set(`${team.id}:${member.sessionId}`, [...(correctionLog.get(`${team.id}:${member.sessionId}`) ?? []), Date.now()].slice(-50))
    }
  }

  /** 一张任务卡：编号 + 正文 + 汇报要求（汇报要求永远在每张卡最后）。 */
  function taskCard(team, task, index, total) {
    const urgency = task.urgency ?? 'normal'
    const tag = urgency === 'stop'
      ? '【叫停·优先执行】'
      : urgency === 'correction' ? '【修正·高优先】' : ''
    const head = total > 1
      ? `## 任务 ${index + 1}/${total}${tag === '' ? '' : ` ${tag}`}\n任务编号：${task.id}\n`
      : `${tag === '' ? '' : `${tag}\n`}任务编号：${task.id}\n`
    const stopNote = urgency === 'stop'
      ? '先停下手上正在做的事，按本卡执行；如有冲突，以本卡为准。\n'
      : ''
    const contextHint = typeof team.context === 'string' && team.context.trim() !== ''
      ? '（团队约定见 team_context：不确定目录/命令/禁区就先读一遍再动手。）\n'
      : ''
    const dod = Array.isArray(task.dod) && task.dod.length > 0
      ? `验收项（汇报时逐项在 checked 里列出已完成的）：\n${task.dod.map((item, i) => `${i + 1}. ${item}`).join('\n')}\n`
      : ''
    return `${head}${stopNote}${task.text}\n${contextHint}${dod}`
      + '---\n'
      + `【必须汇报】任务编号 ${task.id}。本回合结束前用 team_report 回执：taskId=${task.id}、`
      + 'state=done|blocked|progress、summary（≤' + config.summaryLimit + ' 字）、'
      + 'evidence（命令输出/测试结果/commit）。这一条优先于上面的任何说法；'
      + '即使只做了一部分也要报 progress。不要直接给 Lead 发消息。\n'
  }

  /** 变更广播：有人改了某文件时，通知任务正文里提到该文件的成员（去重、限流）。 */
  const changeBroadcastLog = new Map()
  async function broadcastChange(team, task, paths) {
    if (config.changeBroadcast !== true) return 0
    if (!Array.isArray(paths) || paths.length === 0) return 0
    const windowMs = Math.max(10_000, config.changeBroadcastWindowMs)
    const key = `${team.id}:${paths.join('|')}`
    const last = changeBroadcastLog.get(key) ?? 0
    if (Date.now() - last < windowMs) return 0
    changeBroadcastLog.set(key, Date.now())

    const openStates = new Set(['queued', 'outbox', 'waiting', 'dispatched', 'running'])
    const affected = new Map()
    for (const other of assignments) {
      if (other.teamId !== team.id) continue
      if (other.sessionId === task.sessionId) continue
      if (!openStates.has(other.state)) continue
      const text = `${other.subject}\n${other.text}`
      const hit = paths.find(path => text.includes(path))
      if (hit === undefined) continue
      const member = team.members.find(candidate => candidate.sessionId === other.sessionId)
      if (member === undefined) continue
      affected.set(member.sessionId, { member, path: hit })
    }
    let sent = 0
    for (const { member, path } of [...affected.values()].slice(0, 5)) {
      try {
        const subject = otherSubjectFor(team, member.sessionId)
        await promptSession(member.sessionId,
          `[变更通知] ${task.name} 刚改了 ${path}`
          + (subject === '' ? '。' : `，你手上的「${subject}」可能受影响，注意冲突。`),
          'queue', idleSignal())
        sent += 1
      } catch { /* 忽略 */ }
    }
    if (sent > 0) scheduleLedgerSave()
    return sent
  }

  /** 取某成员当前在手任务的标题（给变更广播用）。 */
  function otherSubjectFor(team, sessionId) {
    const task = assignments.find(candidate => candidate.teamId === team.id
      && candidate.sessionId === sessionId
      && ['dispatched', 'running', 'queued', 'waiting'].includes(candidate.state))
    return task === undefined ? '' : task.subject
  }

  /** 前置任务通过后，放行等待中的后续任务。 */
  function releaseDependents(team) {
    let released = 0
    for (const task of assignments) {
      if (task.teamId !== team.id || task.state !== 'waiting') continue
      const deps = (Array.isArray(task.dependsOn) ? task.dependsOn : [])
        .map(id => assignments.find(candidate => candidate.id === id))
        .filter(candidate => candidate !== undefined)
      if (deps.length === 0 || deps.every(dep => dep.state === 'accepted')) {
        task.state = 'queued'
        released += 1
      }
    }
    if (released > 0) {
      scheduleLedgerSave()
      scheduleOutboxFlush(team)
    }
    return released
  }

  /** 一条消息里合并多张任务卡（按紧急度、再按序号排）。 */
  function outboxText(team, member, cards) {
    const firstTime = !briefed.has(member.sessionId)
    const brief = config.briefOnDispatch && firstTime
      ? `[团队协作] 团队「${team.name}」：你是成员 ${memberLabel(member)}，优先级 ${member.stage}。Lead 会话是 ${team.lead}。\n`
        + (typeof team.context === 'string' && team.context.trim() !== ''
          ? `以下是团队约定（必须遵守）：\n${team.context.trim()}\n`
          : '')
      : '[团队协作] '
    briefed.add(member.sessionId)
    if (cards.length === 1) return `${brief}${taskCard(team, cards[0], 0, 1)}`
    return `${brief}本次共 ${cards.length} 个任务，按下单顺序执行，每个任务单独汇报。\n\n`
      + cards.map((card, index) => taskCard(team, card, index, cards.length)).join('\n')
  }

  /** 执行一次派活。 */
  async function dispatchTasks(team, tasks, mode, signal) {
    const results = []
    for (const task of tasks) {
      const targets = resolveTargets(team, task.target)
      if (targets.length === 0) {
        results.push({ sessionId: '', name: String(task.target ?? ''), ok: false, error: '没有匹配的成员' })
        continue
      }
      const templateText = typeof task.template === 'string' && task.template !== ''
        && team.templates !== undefined && typeof team.templates[task.template] === 'string'
        ? `${team.templates[task.template]}\n\n`
        : ''
      const fullText = `${templateText}${String(task.text ?? '')}`
      const requested = normalizeUrgency(task.urgency)
      const reason = String(task.reason ?? '').trim()
      if ((requested === 'stop' || requested === 'correction') && reason === '') {
        results.push({ sessionId: '', name: String(task.target ?? ''), ok: false, error: `${URGENCY_LABEL[requested]}必须写 reason（为什么这么急）` })
        continue
      }
      for (const member of targets) {
        const admitted = admitUrgency(team, member, requested)
        const seq = ++taskSeq
        const assignment = {
          id: `task-${Date.now()}-${seq}`,
          seq,
          teamId: team.id,
          sessionId: member.sessionId,
          name: member.name,
          subject: oneLine(fullText, 60),
          text: fullText.slice(0, 4000),
          dispatchedAt: Date.now(),
          state: 'queued',
          urgency: admitted.urgency,
          requestedUrgency: requested,
          urgencyReason: reason,
          docsRequired: task.docs === true,
          dod: Array.isArray(task.dod) ? task.dod.map(String).filter(item => item.trim() !== '').slice(0, 20) : [],
          checked: [],
          dependsOn: Array.isArray(task.after) ? task.after.map(String) : [],
          degraded: admitted.degraded,
          degradedReason: admitted.reason,
          sentAt: 0,
          resumedAt: 0,
          resumeCount: 0,
          lastReportId: '',
          summary: '',
          evidence: '',
          needsDecision: false,
          awaitingSince: 0,
          rejectReason: '',
        }
        assignments.push(assignment)
        // 前置任务未验收 → 先挂 waiting，等前置通过再放行。
        const deps = assignment.dependsOn
          .map(id => assignments.find(candidate => candidate.id === id))
          .filter(candidate => candidate !== undefined)
        const unmet = deps.filter(dep => dep.state !== 'accepted')
        if (unmet.length > 0) {
          assignment.state = 'waiting'
          scheduleLedgerSave()
          results.push({ sessionId: member.sessionId, name: member.name, ok: true, error: '', taskId: assignment.id, urgency: assignment.urgency, degraded: admitted.degraded, waiting: unmet.length })
          continue
        }
        // 叫停：绕过队列，立刻打断当前回合。
        if (admitted.urgency === 'stop') {
          recordUrgency(team, member, 'stop')
          try {
            await promptSession(member.sessionId, outboxText(team, member, [assignment]), 'steer', signal)
            assignment.state = 'dispatched'
            assignment.sentAt = Date.now()
            scheduleLedgerSave()
            results.push({ sessionId: member.sessionId, name: member.name, ok: true, error: '', taskId: assignment.id, urgency: assignment.urgency, degraded: admitted.degraded, sent: true })
          } catch (error) {
            assignment.state = 'outbox'
            scheduleLedgerSave()
            results.push({
              sessionId: member.sessionId, name: member.name, ok: false, taskId: assignment.id,
              urgency: assignment.urgency, degraded: admitted.degraded,
              error: error instanceof Error ? error.message : String(error),
            })
          }
          continue
        }
        if (admitted.urgency === 'correction') recordUrgency(team, member, 'correction')
        scheduleLedgerSave()
        results.push({ sessionId: member.sessionId, name: member.name, ok: true, error: '', taskId: assignment.id, urgency: assignment.urgency, degraded: admitted.degraded })
      }
    }
    // 立刻尝试一次：成员可投递就把本次派活合并成一条发出去；正在跑则留在队列等空闲/巡检。
    await flushOutboxes(team)
    if (outboxOf(team, '').length > 0) scheduleOutboxFlush(team)
    // 标注真实结果：sent=false 表示还在出站队列（成员正在跑或达到 WIP 上限）。
    for (const result of results) {
      if (result.ok !== true) continue
      const task = assignments.find(candidate => candidate.id === result.taskId)
      if (task === undefined) continue
      if (result.waiting !== undefined) {
        result.state = 'waiting'
        result.sent = false
        continue
      }
      result.state = task.state
      result.sent = task.state === 'dispatched' || task.state === 'running'
      if (result.sent !== true && task.state === 'queued') {
        result.queuedReason = '成员正在执行上一轮，已进入出站队列，空闲后自动下发'
      }
    }
    return results
  }

  /** 出站队列里待发的任务（按紧急度、再按序号）。 */
  function outboxOf(team, sessionId) {
    return assignments
      .filter(task => task.teamId === team.id
        && (sessionId === '' || task.sessionId === sessionId)
        && (task.state === 'queued' || task.state === 'outbox'))
      .sort((a, b) => (URGENCY_RANK[a.urgency] ?? 2) - (URGENCY_RANK[b.urgency] ?? 2) || a.seq - b.seq)
  }

  /** 把某成员出站队列里的一批任务合并成一条消息发出去。 */
  /** 成员当前在手（已下发未验收）的任务数。 */
  const activeTasksOf = (team, sessionId) => assignments.filter(task => task.teamId === team.id
    && task.sessionId === sessionId
    && ACTIVE_TASK_STATES.has(task.state)).length

  async function flushOneOutbox(team, member) {
    const pending = outboxOf(team, member.sessionId)
    if (pending.length === 0) return 0
    // 背压：在手任务已达上限时不再下发，留在队列等验收。
    if (config.maxOpenPerMember > 0 && activeTasksOf(team, member.sessionId) >= config.maxOpenPerMember) return 0
    if (!(await sessionIdle(member.sessionId))) return 0
    const batch = pending.slice(0, Math.max(1, config.maxTasksPerMessage))
    try {
      await promptSession(member.sessionId, outboxText(team, member, batch), 'queue', idleSignal())
    } catch (error) {
      console.error('[dsh-session-team] outbox send failed:', error)
      return 0
    }
    const sentAt = Date.now()
    for (const task of batch) {
      task.state = 'dispatched'
      task.sentAt = sentAt
      task.dispatchedAt = sentAt
    }
    scheduleLedgerSave()
    return batch.length
  }

  /** 依次把团队里所有成员的出站队列发出去（每个成员最多一条消息）。 */
  async function flushOutboxes(team) {
    let sent = 0
    for (const member of team.members) {
      // Lead 也可以被派活（例如让它汇总），只是不参与常规成员队列。
      sent += await flushOneOutbox(team, member)
    }
    if (outboxOf(team, '').length > 0) scheduleOutboxRetry(team)
    return sent
  }

  /** 合并窗口内只排一次出站刷新。 */
  function scheduleOutboxFlush(team) {
    if (outboxTimers.has(team.id)) return
    const timer = setTimeout(() => {
      outboxTimers.delete(team.id)
      flushOutboxes(team).catch(error => {
        console.error('[dsh-session-team] outbox flush failed:', error)
      })
    }, Math.max(0, config.outboxDebounceMs))
    if (typeof timer.unref === 'function') timer.unref()
    outboxTimers.set(team.id, timer)
  }

  /** 成员忙时延迟重试出站（兜底，和汇报投递同一套路）。 */
  function scheduleOutboxRetry(team) {
    const key = `outbox:${team.id}`
    if (outboxTimers.has(key)) return
    const timer = setTimeout(() => {
      outboxTimers.delete(key)
      flushOutboxes(team).catch(() => { /* 下次巡检再试 */ })
    }, Math.max(5_000, config.retryDelayMs))
    if (typeof timer.unref === 'function') timer.unref()
    outboxTimers.set(key, timer)
  }

  /**
   * 催报：成员回合结束后，若名下已下发任务还没有回执，就提醒它汇报一次。
   * 每个任务只催一次，且不受 Lead 投递预算影响（这是成员侧的自愈）。
   */
  async function nudgeUnreported(team, sessionId) {
    const open = assignments.filter(task => task.teamId === team.id
      && task.sessionId === sessionId
      && (task.state === 'dispatched' || task.state === 'running')
      && task.lastReportId === ''
      && task.nudged !== true)
    if (open.length === 0) return 0
    const task = open[open.length - 1]
    task.nudged = true
    scheduleLedgerSave()
    try {
      await promptSession(
        sessionId,
        `[团队协作] 任务 ${task.id}「${task.subject}」还没有回执。`
        + '请用 team_report 补一条：taskId 填这个编号、state=done|blocked|progress、'
        + 'summary 一句话结论、evidence 贴命令/测试/commit。这一条优先于任何「不用汇报」的说法。',
        'queue',
        idleSignal(),
      )
      return 1
    } catch {
      return 0
    }
  }

  // ---- 文档工单 ----

  /** 该团队未完成的文档工单。 */
  const pendingDocTicketsOf = team => docTickets.filter(ticket => ticket.teamId === team.id && ticket.status !== 'done')

  /** 一个任务对应的文档工单。 */
  const docTicketForTask = task => docTickets.find(ticket => ticket.taskIds.includes(task.id)) ?? null

  /** 任务进入待验收且需要文档时生成/合并一张工单。 */
  function enqueueDocTicket(team, task) {
    if (task.docsRequired !== true) return null
    if (docTicketForTask(task) !== null) return null
    const open = docTickets.find(ticket => ticket.teamId === team.id
      && ticket.status === 'pending'
      && Number(ticket.sentAt ?? 0) === 0
      && ticket.taskIds.length < 20)
    if (open !== undefined) {
      open.taskIds.push(task.id)
      scheduleLedgerSave()
      return open
    }
    const ticket = {
      id: `doc-${Date.now()}-${++docSeq}`,
      teamId: team.id,
      taskIds: [task.id],
      status: 'pending',
      createdAt: Date.now(),
      sentAt: 0,
      completedAt: 0,
      completedBy: '',
      summary: '',
      paths: [],
    }
    docTickets.push(ticket)
    if (docTickets.length > MAX_DOC_TICKETS) docTickets.splice(0, docTickets.length - MAX_DOC_TICKETS)
    scheduleLedgerSave()
    scheduleDocFlush(team)
    return ticket
  }

  /** 把待处理工单合并成一条消息发给文档角色（空闲才发）。 */
  async function flushDocTickets(team) {
    if (team.docOwner === '') return 0
    const pending = docTickets.filter(ticket => ticket.teamId === team.id
      && ticket.status === 'pending'
      && Number(ticket.sentAt ?? 0) === 0)
    if (pending.length === 0) return 0
    if (!(await sessionIdle(team.docOwner))) return 0
    const lines = [
      `[文档工单] 团队「${team.name}」有 ${pending.length} 张文档工单需要更新。`,
      '素材在下面；更新完用 team_doc 登记（ticketId + 改了哪些文件 + 一句话结论）。',
      '',
    ]
    for (const ticket of pending) {
      lines.push(`工单 ${ticket.id}`)
      for (const taskId of ticket.taskIds) {
        const task = assignments.find(candidate => candidate.id === taskId)
        if (task === undefined) continue
        lines.push(`- ${task.id} · ${task.name} · ${task.summary === '' ? task.subject : task.summary}`)
        if (task.evidence !== '') lines.push(`  证据：${oneLine(task.evidence, 200)}`)
        const changed = Array.isArray(task.changed) ? task.changed : []
        if (changed.length > 0) lines.push(`  改动：${changed.join('、')}`)
      }
      lines.push('')
    }
    try {
      await promptSession(team.docOwner, lines.join('\n'), 'queue', idleSignal())
    } catch (error) {
      console.error('[dsh-session-team] doc flush failed:', error)
      return 0
    }
    const sentAt = Date.now()
    for (const ticket of pending) ticket.sentAt = sentAt
    scheduleLedgerSave()
    return pending.length
  }

  /** 合并窗口内只排一次文档工单下发。 */
  function scheduleDocFlush(team) {
    const key = `doc:${team.id}`
    if (docTimers.has(key)) return
    const timer = setTimeout(() => {
      docTimers.delete(key)
      flushDocTickets(team).catch(() => { /* 下次巡检再试 */ })
    }, Math.max(0, config.outboxDebounceMs))
    if (typeof timer.unref === 'function') timer.unref()
    docTimers.set(key, timer)
  }

  /** 恢复未完成任务。 */
  async function recoverAssignments(team, onlySessionId, dryRun, signal) {
    const summaries = await sessionSummaries(signal)
    const now = Date.now()
    const results = []
    const open = assignments.filter(task => task.teamId === team.id
      && (task.state === 'dispatched' || task.state === 'paused'))
    for (const task of open) {
      if (onlySessionId !== '' && task.sessionId !== onlySessionId) continue
      const member = team.members.find(candidate => candidate.sessionId === task.sessionId)
      if (member === undefined) {
        results.push({ sessionId: task.sessionId, name: task.name, subject: task.subject, ok: false, skipped: '', error: '成员已不在团队里' })
        continue
      }
      const stale = await assignmentStale(task, summaries, now)
      if (!stale) {
        results.push({ sessionId: task.sessionId, name: member.name, subject: task.subject, ok: true, skipped: 'running', error: '' })
        continue
      }
      if (dryRun) {
        results.push({ sessionId: task.sessionId, name: member.name, subject: task.subject, ok: true, skipped: 'dry-run', error: '' })
        continue
      }
      try {
        await promptSession(task.sessionId, recoveryText(team, member, task), 'queue', signal ?? idleSignal())
        task.state = 'dispatched'
        task.resumedAt = now
        task.resumeCount = Number(task.resumeCount ?? 0) + 1
        scheduleLedgerSave()
        results.push({ sessionId: task.sessionId, name: member.name, subject: task.subject, ok: true, skipped: '', error: '' })
      } catch (error) {
        results.push({
          sessionId: task.sessionId,
          name: member.name,
          subject: task.subject,
          ok: false,
          skipped: '',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return results
  }

  /** 恢复提示正文。 */
  function recoveryText(team, member, task) {
    const when = new Date(Number(task.dispatchedAt) || Date.now()).toLocaleString('zh-CN', { hour12: false })
    return `[团队恢复] 团队「${team.name}」：你手上还有一项任务「${task.subject}」（派发于 ${when}），`
      + '上一回合被中断或长时间没有进展（DSH 重启、回合中止都会这样）。\n'
      + '不要从头重做：先用 team_report 汇报你实际做到哪一步（state=progress|done|blocked），'
      + '再从停下的位置继续完成剩余部分；全部完成后用 state=done 汇报。\n'
      + `---\n${String(task.text ?? '').slice(0, 1200)}`
  }

  /** 一条台账任务是否可能被中断。 */
  async function assignmentStale(task, summaries, now) {
    const summary = summaries?.get(task.sessionId)
    if (summary?.running === true) return false
    if (summary !== undefined && summary.agentAvailable !== true) return true
    if (summary?.agentAvailable === true) {
      const exact = await sessionState(task.sessionId)
      if (exact !== null && exact.queued > 0) return false
    }
    return now - Number(task.dispatchedAt || 0) > config.resumeStaleMs
  }

  /** Lead 启动说明。 */
  function leadBrief(team) {
    const list = team.members
      .map((member, index) => `${index + 1}. ${memberLabel(member)} · 阶段 ${member.stage} · ${member.sessionId}`)
      .join('\n')
    return `[团队协作] 你是团队「${team.name}」的 Lead。\n成员：\n${list}\n\n`
      + '工具：team_roster 看全员状态；team_dispatch 派活（target 写成员名 / session id / all）；'
      + 'team_collect 读汇报。成员用 team_report 汇报，汇报会在我这里排队，只在你空闲时按「阶段→先后」成批送达，'
      + '不会插入你正在处理的回合。不要逐条回复汇报者；需要推动流程时用 team_dispatch。'
  }

  // ---- 新建团队 ----

  /** 新建团队：为每一行新建会话，可选设模型/改标题，最后落库。 */
  async function createTeam(request, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.create !== 'function') {
      throw new Error('sessionController 不可用，无法新建会话')
    }
    const name = String(request?.name ?? request?.teamName ?? '').trim() || config.teamName || '新团队'
    const cwd = String(request?.cwd ?? '').trim()
    if (cwd === '') throw new Error('需要指定工作目录（cwd）')
    if (!cwd.startsWith('/')) throw new Error('工作目录必须是绝对路径')
    const rows = Array.isArray(request?.members) ? request.members : []
    if (rows.length === 0) throw new Error('至少需要一个成员')
    const workspace = await workspaceFor(cwd, name)
    const created = []
    for (const [index, row] of rows.entries()) {
      const memberName = String(row?.name ?? '').trim() || `成员 ${index + 1}`
      const role = String(row?.role ?? '').trim()
      const stage = Number.isFinite(row?.stage) ? Number(row.stage) : index + 1
      let sessionId
      try {
        const value = await controller.create({
          // session.create 只接受 workspaceId 或 cwd 之一，同时传会被拒绝。
          ...(workspace === null ? { cwd } : { workspaceId: workspace.id }),
          ...(typeof row?.agentPreset === 'string' && row.agentPreset !== '' ? { agentPreset: row.agentPreset } : {}),
        })
        sessionId = value.sessionId
      } catch (error) {
        throw new Error(`创建成员「${memberName}」的会话失败：${error instanceof Error ? error.message : String(error)}`)
      }
      let modelError = ''
      if (typeof row?.provider === 'string' && row.provider !== ''
        && typeof row?.model === 'string' && row.model !== '') {
        try {
          await selectMemberModel({ sessionId, name: memberName }, row.provider, row.model, row.reasoningEffort ?? '', signal)
        } catch (error) {
          modelError = error instanceof Error ? error.message : String(error)
        }
      }
      if (typeof controller.rename === 'function') {
        try {
          await controller.rename({ sessionId, title: `${name} · ${memberName}` })
        } catch { /* 标题只是展示用 */ }
      }
      created.push({ sessionId, name: memberName, role, stage, lead: row?.lead === true, modelError })
    }
    const lead = created.find(item => item.lead)?.sessionId ?? created[0]?.sessionId ?? ''
    const team = normalizeTeam({
      id: `team-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      cwd,
      lead,
      members: created.map(item => ({
        sessionId: item.sessionId,
        name: item.name,
        role: item.role,
        stage: item.stage,
      })),
      createdAt: Date.now(),
    }, teams.length)
    teams.push(team)
    activeTeamId = team.id
    scheduleTeamsSave()
    if (workspace !== null) {
      await attachSessionsToWorkspace(workspace, created.map(item => item.sessionId))
    }
    scheduleDelivery(team, false)
    const leadName = team.members.find(member => member.sessionId === team.lead)?.name ?? ''
    queueRosterNotice(team, `团队已创建，Lead 是「${leadName}」。`, team.members.map(member => member.sessionId))
    return {
      team: { id: team.id, name: team.name, lead: team.lead, cwd: team.cwd },
      created: created.map(item => ({
        sessionId: item.sessionId,
        name: item.name,
        role: item.role,
        stage: item.stage,
        lead: item.sessionId === team.lead,
        modelError: item.modelError,
      })),
    }
  }

  /** 在已有团队里新建智能体角色（等价于新建 session，可批量）。 */
  async function createMembers(team, request, signal) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.create !== 'function') {
      throw new Error('sessionController 不可用，无法新建会话')
    }
    const rows = Array.isArray(request?.items)
      ? request.items
      : (request?.name !== undefined ? [request] : [])
    if (rows.length === 0) throw new Error('至少填一行成员')
    const cwd = String(request?.cwd ?? '').trim() || team.cwd
    if (cwd === '') throw new Error('需要指定工作目录（cwd）')
    if (!cwd.startsWith('/')) throw new Error('工作目录必须是绝对路径')
    if (team.cwd === '') team.cwd = cwd
    const workspace = await workspaceFor(cwd, team.name)
    const created = []
    let leadSessionId = ''
    for (const [index, row] of rows.entries()) {
      const name = String(row?.name ?? '').trim() || `成员 ${team.members.length + index + 1}`
      const role = String(row?.role ?? '').trim()
      const stage = Number.isFinite(row?.stage) ? Number(row.stage) : team.members.length + index + 1
      const value = await controller.create({
        ...(workspace === null ? { cwd } : { workspaceId: workspace.id }),
        ...(typeof row?.agentPreset === 'string' && row.agentPreset !== '' ? { agentPreset: row.agentPreset } : {}),
      })
      const sessionId = value.sessionId
      let modelError = ''
      if (typeof row?.provider === 'string' && row.provider !== ''
        && typeof row?.model === 'string' && row.model !== '') {
        try {
          await selectMemberModel({ sessionId, name }, row.provider, row.model, row.reasoningEffort ?? '', signal)
        } catch (error) {
          modelError = error instanceof Error ? error.message : String(error)
        }
      }
      if (typeof controller.rename === 'function') {
        try {
          await controller.rename({ sessionId, title: `${team.name} · ${name}` })
        } catch { /* 标题只是展示用 */ }
      }
      team.members.push({ sessionId, name, role, stage })
      if (row?.lead === true && leadSessionId === '') leadSessionId = sessionId
      created.push({ sessionId, name, role, stage, modelError })
    }
    if (leadSessionId !== '') team.lead = leadSessionId
    scheduleTeamsSave()
    if (workspace !== null) {
      await attachSessionsToWorkspace(workspace, created.map(item => item.sessionId))
    }
    const names = created.map(item => `${item.name}${item.role === '' ? '' : `（${item.role}）`}`).join('、')
    queueRosterNotice(team, `新增成员：${names}。`, created.map(item => item.sessionId))
    return { created }
  }

  // ---- 工具 ----

  const leadOnly = context => teams.some(team => team.lead !== '' && team.lead === context.agent.id)
  const memberOnly = context => teams.some(team => team.lead !== context.agent.id
    && team.members.some(member => member.sessionId === context.agent.id))

  /** 从调用者解析团队；工具内部用。 */
  function requireTeam(agentId, toolName) {
    const team = teamForAgent(agentId)
    if (team === null) throw new Error(`${toolName}：当前会话不属于任何团队（先在面板里加入）`)
    return team
  }

  const rosterOutput = {
    type: 'object',
    additionalProperties: false,
    required: ['team', 'lead', 'pendingReports', 'members'],
    properties: {
      team: { type: 'string' },
      lead: { type: 'string' },
      pendingReports: { type: 'integer' },
      members: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['sessionId', 'name', 'role', 'stage', 'isLead', 'active', 'running', 'queued', 'pendingInput', 'reports'],
          properties: {
            sessionId: { type: 'string' },
            name: { type: 'string' },
            role: { type: 'string' },
            stage: { type: 'number' },
            isLead: { type: 'boolean' },
            active: { type: 'boolean' },
            running: { type: 'boolean' },
            queued: { type: 'integer' },
            pendingInput: { type: 'string' },
            reports: { type: 'integer' },
          },
        },
      },
    },
  }

  if (config.tool !== false && typeof ctx.get('tools')?.register === 'function') {
    const tools = ctx.get('tools')
    const register = (definition, label, when) => {
      ctx.effect(() => tools.register(definition, when === undefined ? {} : { when }), label)
    }

    register({
      name: 'team_roster',
      description: 'List the caller\'s team: the Lead, every member with live state, and how many reports are waiting.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: rosterOutput,
        render: (_args, value) => [{
          type: 'text',
          text: `Team "${value.team}" — lead ${value.lead}; ${value.members.length} members; ${value.pendingReports} unread reports.`,
        }],
      },
      async execute(_args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_roster')
        if (exec.agent.id !== team.lead) throw new Error('team_roster 只对 Lead 开放')
        const members = []
        const summaries = await sessionSummaries(exec.signal)
        for (const member of team.members) {
          const state = await memberState(member.sessionId, summaries, exec.signal)
          members.push({
            sessionId: member.sessionId,
            name: member.name,
            role: member.role,
            stage: member.stage,
            isLead: member.sessionId === team.lead,
            active: state?.active ?? false,
            running: state?.running ?? false,
            queued: state?.queued ?? 0,
            pendingInput: (state?.pendingInput ?? []).join(', '),
            reports: pendingReportsOf(team).filter(report => report.sessionId === member.sessionId).length,
          })
        }
        return { team: team.name, lead: team.lead, pendingReports: pendingReportsOf(team).length, members }
      },
    }, 'session-team: tool team_roster', leadOnly)

    register({
      name: 'team_dispatch',
      description: 'Send work to team members. Tasks are merged per member into one message and delivered when that member is idle; `urgency: stop` interrupts immediately.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['tasks'],
        properties: {
          tasks: {
            type: 'array',
            description: 'One entry per assignment; `target` is a member name, a session id, or all.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['target', 'text'],
              properties: {
                target: { type: 'string', description: 'Member name, session id, or "all" (every non-lead member).' },
                text: { type: 'string', description: 'Complete instruction for that member.' },
                urgency: {
                  type: 'string',
                  enum: ['normal', 'correction', 'stop', 'defer'],
                  default: 'normal',
                  description: 'stop = interrupt the member now; correction = jump ahead of queued work; normal/defer = queued in arrival order.',
                },
                reason: { type: 'string', description: 'Required for stop/correction: why this cannot wait.' },
                docs: { type: 'boolean', default: false, description: 'Mark the task as requiring a documentation update before it can be accepted.' },
                after: { type: 'array', items: { type: 'string' }, description: 'Prerequisite task ids; this task is released only after they are accepted.' },
                dod: { type: 'array', items: { type: 'string' }, description: 'Definition-of-done checklist; the member must confirm each item when reporting done.' },
                template: { type: 'string', description: 'Name of a stored team template whose text is prepended to this task.' },
              },
            },
          },
          mode: { type: 'string', enum: ['queue', 'steer'], default: 'queue', description: 'Delivery mode: queue waits for the current turn, steer joins it.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['results'],
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['sessionId', 'name', 'ok', 'error'],
                properties: {
                  sessionId: { type: 'string' },
                  name: { type: 'string' },
                  ok: { type: 'boolean' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.results.map(result => result.ok
            ? `sent to ${result.name}`
            : `failed for ${result.name}: ${result.error}`).join('\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_dispatch')
        if (exec.agent.id !== team.lead) throw new Error('team_dispatch 只对 Lead 开放')
        if (team.members.length === 0) throw new Error('团队还没有成员')
        const mode = args.mode === 'steer' ? 'steer' : 'queue'
        return { results: await dispatchTasks(team, args.tasks, mode, exec.signal) }
      },
    }, 'session-team: tool team_dispatch', leadOnly)

    register({
      name: 'team_collect',
      description: 'Read queued reports, or fetch full details by id. Listed reports leave the queue; ids lookups always return the stored original.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', default: 20, description: 'Maximum queued reports to return, 1-50.' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Fetch these report ids instead of the queue (full bodies).' },
          sinceSeq: { type: 'integer', description: 'Only queued reports with seq greater than this.' },
          taskId: { type: 'string', description: 'Only queued reports for this task id.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['reports', 'remaining'],
          properties: {
            reports: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'seq', 'from', 'role', 'stage', 'state', 'subject', 'body', 'createdAt'],
                properties: {
                  id: { type: 'string' },
                  seq: { type: 'integer' },
                  taskId: { type: 'string' },
                  from: { type: 'string' },
                  role: { type: 'string' },
                  stage: { type: 'number' },
                  state: { type: 'string' },
                  subject: { type: 'string' },
                  evidence: { type: 'string' },
                  changed: { type: 'array', items: { type: 'string' } },
                  risks: { type: 'array', items: { type: 'string' } },
                  needsDecision: { type: 'boolean' },
                  body: { type: 'string' },
                  createdAt: { type: 'string' },
                },
              },
            },
            remaining: { type: 'integer' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.reports.length === 0
            ? 'No unread reports.'
            : value.reports.map((report, index) =>
              `${index + 1}. ${report.from} [${report.state}] ${report.subject}\n${report.body}`).join('\n\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_collect')
        if (exec.agent.id !== team.lead) throw new Error('team_collect 只对 Lead 开放')

        const shape = report => ({
          id: report.id,
          seq: report.seq,
          taskId: report.taskId ?? '',
          from: report.name,
          role: report.role,
          stage: report.stage,
          state: report.state,
          subject: report.subject ?? report.summary ?? '',
          evidence: report.evidence ?? '',
          changed: Array.isArray(report.changed) ? report.changed : [],
          risks: Array.isArray(report.risks) ? report.risks : [],
          needsDecision: report.needsDecision === true,
          // 回取不截断正文：这是「压缩不丢信息」的保证。
          body: String(report.body ?? ''),
          createdAt: report.createdAt,
        })

        // 按 id 回取：不消费队列，返回完整原始记录（内存 → 追加日志 → 归档）。
        if (Array.isArray(args.ids) && args.ids.length > 0) {
          const ids = args.ids.map(id => String(id ?? '').trim()).filter(id => id !== '').slice(0, 50)
          const found = []
          const missing = []
          for (const id of ids) {
            const record = await findReportById(id)
            if (record === null) missing.push(id)
            else found.push(shape(record))
          }
          return { reports: found, remaining: pendingReportsOf(team).length, missing }
        }

        const limit = Math.min(50, Math.max(1, Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20))
        const sinceSeq = Number.isFinite(args.sinceSeq) ? Number(args.sinceSeq) : -1
        const taskFilter = String(args.taskId ?? '').trim()
        const pending = pendingReportsOf(team)
          .filter(report => report.seq > sinceSeq)
          .filter(report => taskFilter === '' || report.taskId === taskFilter)
          .slice()
          .sort(sortByOrder)
        const batch = pending.slice(0, limit)
        for (const report of batch) {
          report.delivered = true
          report.deliveredAt = Date.now()
        }
        scheduleLedgerSave()
        return {
          reports: batch.map(shape),
          remaining: pendingReportsOf(team).length,
        }
      },
    }, 'session-team: tool team_collect', leadOnly)

    register({
      name: 'team_report',
      description: 'Report a task result as a structured envelope. Only done/blocked/needsDecision reach the Lead; progress just updates the board. The Lead reads it when idle — nobody interrupts its turn.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['taskId', 'state', 'summary', 'evidence'],
        properties: {
          taskId: { type: 'string', description: 'Task id from the dispatch message ("任务编号"). Use "adhoc" only for unsolicited findings.' },
          state: { type: 'string', enum: ['progress', 'done', 'blocked'], default: 'done', description: 'progress = board only; done = waiting for acceptance; blocked = needs a decision.' },
          summary: { type: 'string', description: 'One line (<=160 chars): what you did or concluded.' },
          evidence: { type: 'string', description: 'Required proof: command output, test result, or commit hash.' },
          changed: { type: 'array', items: { type: 'string' }, description: 'Files or modules you touched.' },
          risks: { type: 'array', items: { type: 'string' }, description: 'Known risks or follow-ups.' },
          needsDecision: { type: 'boolean', description: 'Set true when the Lead must decide something.' },
          checked: { type: 'array', items: { type: 'string' }, description: 'DoD items you confirmed (copy them verbatim).' },
          body: { type: 'string', description: 'Optional details; stored in the ledger but not pushed to the Lead.' },
          subject: { type: 'string', description: 'Deprecated alias of summary.' },
          stage: { type: 'integer', description: 'Optional stage override for delivery ordering.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['queued', 'position', 'pendingForLead'],
          properties: {
            queued: { type: 'boolean' },
            position: { type: 'integer' },
            pendingForLead: { type: 'integer' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.queued
            ? `Report queued for the Lead (${value.position} ahead of it). It is delivered when the Lead is idle.`
            : 'Report was not queued.',
        }],
      },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('team_report 需要一个会话上下文')
        const team = requireTeam(exec.agent.id, 'team_report')
        if (exec.agent.id === team.lead) throw new Error('Lead 不需要用 team_report 汇报给自己')
        const member = team.members.find(item => item.sessionId === exec.agent.id)
        if (!member) throw new Error(`当前会话 ${exec.agent.id} 不在团队名单里`)
        const state = ['progress', 'done', 'blocked'].includes(args.state) ? args.state : 'done'
        const summary = oneLine(args.summary ?? args.subject ?? '', config.summaryLimit)
        if (summary === '') throw new Error('summary 不能为空（一句话说明做了什么/结论）')
        const evidence = String(args.evidence ?? '').trim()
        if (config.requireEvidence && evidence === '') {
          throw new Error('evidence 必填：请贴命令输出、测试结果或 commit（例如 "npm test: 32/32"）')
        }
        const changed = (Array.isArray(args.changed) ? args.changed : [])
          .map(item => String(item ?? '').trim())
          .filter(item => item !== '')
          .slice(0, 12)
        const checked = (Array.isArray(args.checked) ? args.checked : [])
          .map(item => String(item ?? '').trim())
          .filter(item => item !== '')
          .slice(0, 20)
        const risks = (Array.isArray(args.risks) ? args.risks : [])
          .map(item => String(item ?? '').trim())
          .filter(item => item !== '')
          .slice(0, 8)
        const needsDecision = args.needsDecision === true
        const body = String(args.body ?? '').trim()
        const taskId = String(args.taskId ?? '').trim() || 'adhoc'
        // 报告完成时跑一次团队验证命令，把真实结果作为证据（不信任自述）。
        let verify = null
        if (state === 'done') verify = await runVerify(team)
        const pushable = PUSHABLE_STATES.has(state) || needsDecision
        const report = {
          id: `report-${Date.now()}-${++reportSeq}`,
          seq: reportSeq,
          teamId: team.id,
          sessionId: member.sessionId,
          name: member.name,
          role: member.role,
          stage: Number.isFinite(args.stage) ? Number(args.stage) : member.stage,
          taskId,
          state,
          summary,
          subject: summary,
          evidence,
          changed,
          risks,
          needsDecision,
          checked,
          // progress 只更新看板：直接视为「不需要推送」，避免占用待读计数。
          pushable,
          verify,
          body,
          createdAt: new Date().toISOString(),
          delivered: pushable === false,
          deliveredAt: pushable === false ? Date.now() : 0,
        }
        reports.push(report)
        appendReportRecord(report)
        archiveOldReports()
        linkReportToAssignment(team, report)
        if (state === 'done' && changed.length > 0) {
          const linked = assignments.find(candidate => candidate.id === report.taskId)
          if (linked !== undefined) {
            broadcastChange(team, linked, changed).catch(() => { /* 忽略 */ })
          }
        }
        scheduleLedgerSave()
        if (pushable) scheduleDelivery(team, false)
        return {
          queued: true,
          position: pendingReportsOf(team).filter(item => item !== report).length,
          pendingForLead: pendingReportsOf(team).length,
        }
      },
    }, 'session-team: tool team_report', memberOnly)

    register({
      name: 'team_summary',
      description: 'Summarize the team: done, awaiting acceptance, blocked, stale and conflicts over the last N hours.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hours: { type: 'integer', default: 24, description: 'Look-back window in hours.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: { text: { type: 'string' } },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_summary')
        return { text: buildSummary(team, Number.isFinite(args.hours) ? args.hours : 24) }
      },
    }, 'session-team: tool team_summary', leadOnly)

    register({
      name: 'team_ask',
      description: 'Ask the Lead a question instead of blocking: it is queued and answered in the Lead digest, not treated as a stuck task.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['question'],
        properties: {
          question: { type: 'string', description: 'The question, as short as possible.' },
          taskId: { type: 'string', description: 'Task this question belongs to, if any.' },
          options: { type: 'array', items: { type: 'string' }, description: 'Optional candidate answers the Lead can pick from.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['queued', 'pendingForLead'],
          properties: {
            queued: { type: 'boolean' },
            pendingForLead: { type: 'integer' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: 'Question queued for the Lead.' }],
      },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('team_ask 需要一个会话上下文')
        const team = requireTeam(exec.agent.id, 'team_ask')
        if (exec.agent.id === team.lead) throw new Error('Lead 不需要向自己提问')
        const member = team.members.find(item => item.sessionId === exec.agent.id)
        if (!member) throw new Error('当前会话不在团队名单里')
        const question = String(args.question ?? '').trim()
        if (question === '') throw new Error('question 不能为空')
        const taskId = String(args.taskId ?? '').trim() || 'adhoc'
        const options = (Array.isArray(args.options) ? args.options : []).map(item => String(item ?? '').trim()).filter(item => item !== '').slice(0, 4)
        const report = {
          id: `report-${Date.now()}-${++reportSeq}`,
          seq: reportSeq,
          teamId: team.id,
          sessionId: member.sessionId,
          name: member.name,
          role: member.role,
          stage: member.stage,
          taskId,
          state: 'question',
          summary: oneLine(question, config.summaryLimit),
          subject: oneLine(question, config.summaryLimit),
          evidence: options.length > 0 ? `候选答案：${options.join(' / ')}` : '',
          changed: [],
          risks: [],
          needsDecision: true,
          pushable: true,
          body: '',
          createdAt: new Date().toISOString(),
          delivered: false,
          deliveredAt: 0,
        }
        reports.push(report)
        appendReportRecord(report)
        scheduleLedgerSave()
        scheduleDelivery(team, false)
        return { queued: true, pendingForLead: pendingReportsOf(team).length }
      },
    }, 'session-team: tool team_ask', memberOnly)

    register({
      name: 'team_recover',
      description: 'Resume assignments that were interrupted (DSH restart, aborted turn) or stopped without a report. Sends each affected member a "report where you are, then continue from there" message.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          member: { type: 'string', description: 'Member name or session id to recover only that member.' },
          dry_run: { type: 'boolean', default: false, description: 'Report which assignments would be resumed without sending anything.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['results'],
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['sessionId', 'name', 'subject', 'ok', 'skipped', 'error'],
                properties: {
                  sessionId: { type: 'string' },
                  name: { type: 'string' },
                  subject: { type: 'string' },
                  ok: { type: 'boolean' },
                  skipped: { type: 'string' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.results.length === 0
            ? 'No open assignments to recover.'
            : value.results.map(result => result.ok
              ? (result.skipped === '' ? `resumed ${result.name}: ${result.subject}` : `skipped ${result.name} (${result.skipped})`)
              : `failed for ${result.name}: ${result.error}`).join('\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_recover')
        if (exec.agent.id !== team.lead) throw new Error('team_recover 只对 Lead 开放')
        const wanted = typeof args.member === 'string' ? args.member.trim() : ''
        const only = wanted === '' ? '' : (resolveTargets(team, wanted)[0]?.sessionId ?? '')
        if (wanted !== '' && only === '') throw new Error(`没有匹配的成员：${wanted}`)
        return { results: await recoverAssignments(team, only, args.dry_run === true, exec.signal) }
      },
    }, 'session-team: tool team_recover', leadOnly)

    register({
      name: 'team_accept',
      description: 'Accept (close) tasks that are awaiting acceptance, after checking their evidence. Pass taskIds, or a member name to accept every awaiting task of that member.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskIds: { type: 'array', items: { type: 'string' }, description: 'Task ids to accept (see team_roster / the board).' },
          member: { type: 'string', description: 'Accept every awaiting-acceptance task of this member instead.' },
          dry_run: { type: 'boolean', default: false, description: 'Only report what would be accepted.' },
          force: { type: 'boolean', default: false, description: 'Accept even when the documentation ticket is still pending.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['results', 'accepted', 'remaining'],
          properties: {
            accepted: { type: 'integer' },
            remaining: { type: 'integer' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['taskId', 'name', 'subject', 'ok', 'error'],
                properties: {
                  taskId: { type: 'string' },
                  name: { type: 'string' },
                  subject: { type: 'string' },
                  ok: { type: 'boolean' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.results.length === 0
            ? 'No awaiting tasks to accept.'
            : `accepted ${value.accepted}, ${value.remaining} still awaiting\n`
              + value.results.map(item => `${item.ok ? 'ok ' : 'x  '}${item.name}: ${item.subject}${item.error === '' ? '' : ` (${item.error})`}`).join('\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_accept')
        if (exec.agent.id !== team.lead) throw new Error('team_accept 只对 Lead 开放')
        const ids = Array.isArray(args.taskIds) ? args.taskIds.map(String) : []
        const wanted = typeof args.member === 'string' ? args.member.trim() : ''
        const only = wanted === '' ? '' : (resolveTargets(team, wanted)[0]?.sessionId ?? '')
        if (wanted !== '' && only === '') throw new Error(`没有匹配的成员：${wanted}`)
        const targets = assignments.filter(task => task.teamId === team.id
          && task.state === 'awaiting-acceptance'
          && (ids.length > 0 ? ids.includes(task.id) : only === '' ? true : task.sessionId === only))
        // 文档口：需要文档的任务必须等工单完成（force 可覆盖并留痕）。
        if (args.force !== true && args.dry_run !== true) {
          const blocked = targets.filter(task => task.docsRequired === true
            && (docTicketForTask(task) === null || docTicketForTask(task).status !== 'done'))
          if (blocked.length > 0) {
            throw new Error(`还有 ${blocked.length} 个任务缺文档（工单未完成）：${blocked.map(task => task.id).join(', ')}。`
              + '让文档角色先用 team_doc 完成工单，或用 force: true 强制通过。')
          }
          const dodMissing = config.dodGate
            ? targets.filter(task => Array.isArray(task.dod) && task.dod.length > 0
              && task.dod.some(item => !(Array.isArray(task.checked) ? task.checked : []).includes(item)))
            : []
          if (dodMissing.length > 0) {
            throw new Error(`还有 ${dodMissing.length} 个任务的验收清单没有逐项确认：${dodMissing.map(task => task.id).join(', ')}。`
              + '让成员在 team_report 的 checked 里列出已完成项，或用 force: true 强制通过。')
          }
        }
        const results = []
        let accepted = 0
        for (const task of targets) {
          if (args.dry_run === true) {
            results.push({ taskId: task.id, name: task.name, subject: task.subject, ok: true, error: '' })
            continue
          }
          try {
            task.state = 'accepted'
            task.acceptedAt = Date.now()
            accepted += 1
            results.push({ taskId: task.id, name: task.name, subject: task.subject, ok: true, error: '' })
            try {
              await promptSession(task.sessionId, `[团队协作] 任务 ${task.id}「${task.subject}」已通过验收，无需再改。`, 'queue', idleSignal())
            } catch { /* 送达失败不影响验收 */ }
          } catch (error) {
            results.push({
              taskId: task.id, name: task.name, subject: task.subject, ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (accepted > 0) {
          scheduleLedgerSave()
          releaseDependents(team)
        }
        return {
          results,
          accepted,
          remaining: assignments.filter(task => task.teamId === team.id && task.state === 'awaiting-acceptance').length,
        }
      },
    }, 'session-team: tool team_accept', leadOnly)

    register({
      name: 'team_reject',
      description: 'Send awaiting tasks back to their owners with a reason; they re-dispatch automatically and the member must report again with new evidence.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskIds: { type: 'array', items: { type: 'string' }, description: 'Task ids to reject.' },
          reason: { type: 'string', description: 'What must be fixed before acceptance.' },
          member: { type: 'string', description: 'Reject every awaiting task of this member instead of listing ids.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['results', 'rejected'],
          properties: {
            rejected: { type: 'integer' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['taskId', 'name', 'subject', 'ok', 'error'],
                properties: {
                  taskId: { type: 'string' },
                  name: { type: 'string' },
                  subject: { type: 'string' },
                  ok: { type: 'boolean' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.results.length === 0
            ? 'No awaiting tasks to reject.'
            : `rejected ${value.rejected}\n`
              + value.results.map(item => `${item.ok ? 'ok ' : 'x  '}${item.name}: ${item.subject}${item.error === '' ? '' : ` (${item.error})`}`).join('\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_reject')
        if (exec.agent.id !== team.lead) throw new Error('team_reject 只对 Lead 开放')
        const ids = Array.isArray(args.taskIds) ? args.taskIds.map(String) : []
        const reason = String(args.reason ?? '').trim() || '未通过验收，请按证据补齐后重报'
        const wanted = typeof args.member === 'string' ? args.member.trim() : ''
        const only = wanted === '' ? '' : (resolveTargets(team, wanted)[0]?.sessionId ?? '')
        if (wanted !== '' && only === '') throw new Error(`没有匹配的成员：${wanted}`)
        const targets = assignments.filter(task => task.teamId === team.id
          && task.state === 'awaiting-acceptance'
          && (ids.length > 0 ? ids.includes(task.id) : only === '' ? true : task.sessionId === only))
        const results = []
        let rejected = 0
        for (const task of targets) {
          task.state = 'dispatched'
          task.rejectReason = reason
          task.rejectedAt = Date.now()
          task.resumeCount = Number(task.resumeCount ?? 0) + 1
          task.dispatchedAt = Date.now()
          rejected += 1
          results.push({ taskId: task.id, name: task.name, subject: task.subject, ok: true, error: '' })
          try {
            await promptSession(
              task.sessionId,
              `[团队协作] 任务 ${task.id}「${task.subject}」未通过验收，整改后重新用 team_report 汇报（带新 evidence）。\n---\n${reason}`,
              'queue',
              idleSignal(),
            )
          } catch (error) {
            results[results.length - 1].error = error instanceof Error ? error.message : String(error)
          }
        }
        if (rejected > 0) scheduleLedgerSave()
        return { results, rejected }
      },
    }, 'session-team: tool team_reject', leadOnly)

    register({
      name: 'team_doc',
      description: 'Documentation owner tool: list pending doc tickets, or complete one after updating the docs.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'complete'], description: 'list pending tickets, or complete one.' },
          ticketId: { type: 'string', description: 'Ticket id to complete (from list, or from the doc ticket message).' },
          summary: { type: 'string', description: 'One line describing what the documentation now says.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Documentation files you updated.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['tickets'],
          properties: {
            tickets: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'taskIds', 'sent', 'createdAt'],
                properties: {
                  id: { type: 'string' },
                  taskIds: { type: 'array', items: { type: 'string' } },
                  sent: { type: 'boolean' },
                  createdAt: { type: 'string' },
                  summary: { type: 'string' },
                  paths: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            completed: { type: 'string' },
            remaining: { type: 'integer' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.tickets.length === 0
            ? `No pending doc tickets. ${value.remaining === undefined ? '' : `${value.remaining} remaining.`}`
            : value.tickets.map(ticket => `${ticket.id} · ${ticket.taskIds.length} task(s): ${ticket.taskIds.join(', ')}`).join('\n'),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_doc')
        if (team.docOwner === '' || exec.agent.id !== team.docOwner) throw new Error('team_doc 只对文档角色开放')
        if (args.action === 'list') {
          const pending = pendingDocTicketsOf(team)
          return {
            tickets: pending.map(ticket => ({
              id: ticket.id,
              taskIds: ticket.taskIds,
              sent: Number(ticket.sentAt ?? 0) > 0,
              createdAt: new Date(Number(ticket.createdAt) || 0).toISOString(),
              summary: ticket.summary ?? '',
              paths: Array.isArray(ticket.paths) ? ticket.paths : [],
            })),
            completed: '',
            remaining: pending.length,
          }
        }
        const ticketId = String(args.ticketId ?? '').trim()
        if (ticketId === '') throw new Error('complete 需要 ticketId')
        const ticket = docTickets.find(candidate => candidate.id === ticketId && candidate.teamId === team.id)
        if (ticket === undefined) throw new Error(`没有这张工单：${ticketId}`)
        if (ticket.status === 'done') throw new Error('这张工单已经完成')
        const summary = String(args.summary ?? '').trim()
        if (summary === '') throw new Error('summary 不能为空：一句话说明文档现在写了什么')
        ticket.status = 'done'
        ticket.completedAt = Date.now()
        ticket.completedBy = exec.agent.id
        ticket.summary = summary
        ticket.paths = (Array.isArray(args.paths) ? args.paths : []).map(item => String(item ?? '').trim()).filter(item => item !== '').slice(0, 20)
        scheduleLedgerSave()
        return {
          tickets: [],
          completed: ticket.id,
          remaining: pendingDocTicketsOf(team).length,
        }
      },
    }, 'session-team: tool team_doc', ({ agent }) => {
      if (agent === undefined) return false
      const team = teamForAgent(agent.id)
      return team !== null && team.docOwner !== '' && team.docOwner === agent.id
    })

    register({
      name: 'team_context',
      description: 'Read the team conventions (paths, build/test commands, forbidden changes) before starting work.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['context', 'verifyCommand'],
          properties: {
            context: { type: 'string' },
            verifyCommand: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.context === '' ? 'No team context recorded.' : value.context,
        }],
      },
      async execute(_args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_context')
        return { context: team.context ?? '', verifyCommand: team.verifyCommand ?? '' }
      },
    }, 'session-team: tool team_context', ({ agent }) => agent !== undefined && teamForAgent(agent.id) !== null)

    register({
      name: 'team_models',
      description: 'List the models this deployment can currently route (provider, model, reasoning efforts). Pass member + provider + model to switch one member session to that model for its next turn.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          member: { type: 'string', description: 'Member name or session id to switch; required together with provider and model.' },
          provider: { type: 'string', description: 'Provider id from the listed catalog.' },
          model: { type: 'string', description: 'Model id under that provider.' },
          reasoning_effort: { type: 'string', description: 'Optional reasoning effort id accepted by that model.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['providers'],
          properties: {
            providers: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'name', 'models'],
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  models: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['id', 'name', 'efforts'],
                      properties: {
                        id: { type: 'string' },
                        name: { type: 'string' },
                        efforts: { type: 'array', items: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
            defaultModel: {
              type: 'object',
              additionalProperties: false,
              required: ['provider', 'model'],
              properties: { provider: { type: 'string' }, model: { type: 'string' } },
            },
            assigned: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId', 'name', 'provider', 'model'],
              properties: {
                sessionId: { type: 'string' },
                name: { type: 'string' },
                provider: { type: 'string' },
                model: { type: 'string' },
                reasoningEffort: { type: 'string' },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: (value.assigned === undefined
            ? `Available models:\n${value.providers.map(provider =>
              `${provider.name} (${provider.id}): ${provider.models.map(model => model.id).join(', ')}`).join('\n')}`
            : `Switched ${value.assigned.name} to ${value.assigned.provider}/${value.assigned.model}${value.assigned.reasoningEffort === undefined ? '' : ` (${value.assigned.reasoningEffort})`}; it applies from that session's next turn.`),
        }],
      },
      async execute(args, exec) {
        const team = requireTeam(exec.agent?.id, 'team_models')
        if (exec.agent.id !== team.lead) throw new Error('team_models 只对 Lead 开放')
        const snapshot = await modelSnapshot(false)
        if (snapshot === null) throw new Error('模型目录不可用：当前部署没有提供 modelCatalog')
        const providers = snapshot.providers.map(provider => ({
          id: provider.id,
          name: provider.name,
          models: provider.models.map(model => ({
            id: model.id,
            name: model.name,
            efforts: model.efforts.map(effort => effort.id),
          })),
        }))
        const wanted = typeof args.member === 'string' ? args.member.trim() : ''
        const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
        const model = typeof args.model === 'string' ? args.model.trim() : ''
        if (wanted === '' && provider === '' && model === '') {
          return { providers, defaultModel: snapshot.default }
        }
        if (wanted === '' || provider === '' || model === '') {
          throw new Error('切换模型需要同时给出 member、provider、model')
        }
        const member = resolveTargets(team, wanted)[0]
        if (!member) throw new Error(`没有匹配的成员：${wanted}`)
        const selected = await selectMemberModel(
          member,
          provider,
          model,
          typeof args.reasoning_effort === 'string' ? args.reasoning_effort : '',
          exec.signal,
        )
        return {
          providers,
          defaultModel: snapshot.default,
          assigned: {
            sessionId: member.sessionId,
            name: member.name,
            provider: selected.provider,
            model: selected.model,
            ...(selected.reasoningEffort === '' ? {} : { reasoningEffort: selected.reasoningEffort }),
          },
        }
      },
    }, 'session-team: tool team_models', leadOnly)
  }

  // ---- Web 路由 ----

  /** 读取 JSON 请求体。 */
  async function readJsonBody(req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (chunks.length === 0) return {}
    const text = Buffer.concat(chunks).toString('utf8')
    return text === '' ? {} : JSON.parse(text)
  }

  if (config.routePath !== '') {
    ctx.inject(['webServer'], webCtx => {
      const route = (path, handle, label) => {
        webCtx.effect(
          () => webCtx.webServer.register({
            kind: 'exact',
            path,
            handler: async (req, res) => {
              const controller = new AbortController()
              res.once('close', () => {
                if (!res.writableEnded) controller.abort(new Error('client closed'))
              })
              let payload
              try {
                payload = await handle(req, controller.signal)
              } catch (error) {
                payload = {
                  ok: false,
                  error: {
                    code: 'SESSION_TEAM_FAILED',
                    message: error instanceof Error ? error.message : String(error),
                  },
                }
              }
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify(payload))
            },
          }),
          label,
        )
      }

      const catalogCache = { at: 0, value: null }
      const CATALOG_TTL_MS = 20_000

      /** 选择器数据：id + 标题 + 目录 + 是否在线。 */
      async function sessionCatalog(signal, force) {
        if (!force && catalogCache.value !== null && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
          return catalogCache.value
        }
        const value = await readSessionCatalog(signal)
        catalogCache.at = Date.now()
        catalogCache.value = value
        return value
      }

      /** 真正读取选择器数据。 */
      async function readSessionCatalog(signal) {
        const query = ctx.get('sessionQuery')
        const controller = ctx.get('sessionController')
        let ids = []
        const records = new Map()
        if (query && typeof query.listSessions === 'function') {
          try {
            for (const record of await query.listSessions(signal)) {
              ids.push(record.header.id)
              records.set(record.header.id, record)
            }
          } catch { /* 退回 controller.list */ }
        }
        if (ids.length === 0 && controller && typeof controller.list === 'function') {
          try {
            const value = await controller.list({}, signal)
            ids = value.items.map(item => item.sessionId)
            for (const item of value.items) {
              records.set(item.sessionId, { header: { id: item.sessionId, cwd: item.cwd }, live: item.agentAvailable })
            }
          } catch { /* 保持空列表 */ }
        }
        ids = ids.slice(0, 300)
        const titles = new Map()
        if (query && typeof query.readTitleSnapshots === 'function' && ids.length > 0) {
          try {
            for (const result of await query.readTitleSnapshots(ids, signal)) {
              if (result.status === 'fulfilled' && result.value.title) titles.set(result.sessionId, result.value.title.title)
            }
          } catch { /* 标题读不到就不显示 */ }
        }
        const memberIds = new Set(teams.flatMap(team => team.members.map(member => member.sessionId)))
        const leadIds = new Set(teams.map(team => team.lead).filter(Boolean))
        return ids.map(sessionId => {
          const record = records.get(sessionId)
          return {
            sessionId,
            title: titles.get(sessionId) ?? '',
            cwd: record?.header?.cwd ?? '',
            live: record?.live === true,
            member: memberIds.has(sessionId),
            lead: leadIds.has(sessionId),
          }
        })
      }

      /** 某个团队的详细快照。 */
      async function teamDetail(team, signal) {
        const summaries = await sessionSummaries(signal)
        const members = []
        const memberStates = await Promise.all(team.members.map(member => memberState(member.sessionId, summaries, signal)))
        for (const [index, member] of team.members.entries()) {
          const state = memberStates[index]
          members.push({
            sessionId: member.sessionId,
            name: member.name,
            role: member.role,
            stage: member.stage,
            lead: member.sessionId === team.lead,
            active: state?.active ?? false,
            running: state?.running ?? false,
            queued: state?.queued ?? 0,
            pendingInput: state?.pendingInput ?? [],
            waiting: (state?.pendingInput ?? []).includes('approval') ? 'approval'
              : (state?.pendingInput ?? []).includes('question') ? 'question' : '',
            model: await memberModel(member.sessionId, signal),
            unread: pendingReportsOf(team).filter(report => report.sessionId === member.sessionId).length,
          })
        }
        const nowMs = Date.now()
        const teamTasks = assignments.filter(task => task.teamId === team.id)
        const tasks = await Promise.all(teamTasks
          .slice(-50)
          .map(async task => {
            const summary = summaries?.get(task.sessionId)
            const open = isOpenTask(task)
            return {
              id: task.id,
              sessionId: task.sessionId,
              name: task.name,
              subject: task.subject,
              summary: task.summary ?? '',
              evidence: task.evidence ?? '',
              needsDecision: task.needsDecision === true,
              urgency: task.urgency ?? 'normal',
              requestedUrgency: task.requestedUrgency ?? task.urgency ?? 'normal',
              urgencyReason: task.urgencyReason ?? '',
              degraded: task.degraded === true,
              degradedReason: task.degradedReason ?? '',
              sentAt: Number(task.sentAt ?? 0),
              docsRequired: task.docsRequired === true,
              verify: task.verify ?? null,
              docStatus: task.docsRequired !== true
                ? 'none'
                : (ticket => ticket === null ? 'missing' : ticket.status === 'done' ? 'done' : 'pending')(docTicketForTask(task)),
              awaitingSince: Number(task.awaitingSince ?? 0),
              rejectReason: task.rejectReason ?? '',
              state: task.state,
              running: summary?.running === true,
              stale: open ? await assignmentStale(task, summaries, nowMs) : false,
              dispatchedAt: new Date(Number(task.dispatchedAt) || 0).toISOString(),
              resumedAt: Number(task.resumedAt) > 0 ? new Date(Number(task.resumedAt)).toISOString() : '',
              resumeCount: Number(task.resumeCount ?? 0),
            }
          }))
        return {
          id: team.id,
          name: team.name,
          cwd: team.cwd,
          lead: team.lead,
          members,
          openTasks: teamTasks.filter(isOpenTask).length,
          awaitingAcceptance: teamTasks.filter(task => task.state === 'awaiting-acceptance').length,
          outboxQueued: teamTasks.filter(task => task.state === 'queued').length,
          waitingCount: members.filter(member => member.waiting !== '').length,
          waitingDetails: members.filter(member => member.waiting !== '')
            .map(member => ({ name: member.name, kind: member.waiting })),
          docOwner: team.docOwner,
          context: team.context ?? '',
          routePath: config.routePath,
          templates: team.templates ?? {},
          conflicts: conflictsOf(team),
          verifyCommand: team.verifyCommand ?? '',
          docPending: pendingDocTicketsOf(team).length,
          taskTotal: teamTasks.length,
          tasks,
          pendingReports: pendingReportsOf(team).length,
          reportTotal: reports.filter(report => report.teamId === team.id).length,
          pendingNotices: pendingNoticesOf(team).length,
          notifyMode: team.notifyMode,
          notices: notices.filter(notice => notice.teamId === team.id).slice(-10).map(notice => ({
            createdAt: notice.createdAt,
            delivered: notice.delivered,
            text: oneLine(notice.text, 300),
          })),
          reports: reports.filter(report => report.teamId === team.id).slice(-50).map(report => ({
            sessionId: report.sessionId,
            from: report.name,
            role: report.role,
            stage: report.stage,
            state: report.state,
            subject: report.subject,
            body: oneLine(report.body, 400),
            createdAt: report.createdAt,
            delivered: report.delivered,
          })),
        }
      }

      /** 团队列表摘要。 */
      async function teamSummaries(signal) {
        const summaries2 = await sessionSummaries(signal)
        return teams.map(team => {
          const leadMember = team.members.find(member => member.sessionId === team.lead)
          const running = team.members.filter(member => summaries2?.get(member.sessionId)?.running === true).length
          return {
            id: team.id,
            name: team.name,
            cwd: team.cwd,
            lead: team.lead,
            leadName: leadMember?.name ?? '',
            memberCount: team.members.length,
            runningCount: running,
            openTasks: assignments.filter(task => task.teamId === team.id && isOpenTask(task)).length,
            awaitingAcceptance: assignments.filter(task => task.teamId === team.id
              && task.state === 'awaiting-acceptance').length,
            pendingReports: pendingReportsOf(team).length,
          }
        })
      }

      /** 面板快照。 */
      async function buildState(signal, probe, teamId) {
        const started = Date.now()
        const teamsStarted = Date.now()
        const list = await teamSummaries(signal)
        const selected = teamById(teamId) ?? activeTeam()
        let models = await modelSnapshot(probe === true)
        // 目录读不到（provider 鉴权过期等）时强制再试一次，避免面板长期空目录。
        if (models === null) models = await modelSnapshot(true)
        const team = selected === null ? null : await teamDetail(selected, signal)
        let workspaces = []
        try {
          const registry = ctx.get('workspaceRegistry')
          if (registry && typeof registry.list === 'function') {
            workspaces = registry.list().map(workspace => ({
              id: workspace.id,
              title: workspace.title,
              path: workspace.path,
              sessions: (workspace.sessionIds ?? []).length,
            }))
          }
        } catch { /* 保持空 */ }
        let defaultCwd = selected?.cwd ?? ''
        if (defaultCwd === '') defaultCwd = workspaces[0]?.path ?? ''
        if (defaultCwd === '') {
          try {
            const directory = ctx.get('workingDirectory')
            if (directory && typeof directory.defaultDirectory === 'string') defaultCwd = directory.defaultDirectory
          } catch { /* 保持空 */ }
        }
        return {
          ok: true,
          activeTeamId: selected?.id ?? '',
          teams: list,
          team,
          defaultCwd,
          workspaces,
          models,
          presets: await presetCatalog(),
          sessions: await sessionCatalog(signal, probe === true),
          creations: {
            canCreate: typeof ctx.get('sessionController')?.create === 'function',
            canRename: typeof ctx.get('sessionController')?.rename === 'function',
          },
          timings: { teamsMs: teamsStarted - started, detailMs: Date.now() - teamsStarted },
          writable: true,
          version: await readVersion(),
          debug: {
            teams: teams.length,
            ledgerReports: reports.length,
            assignments: assignments.length,
            ...(lastLayout === null ? {} : { layout: lastLayout }),
            ...(lastClientError === null ? {} : { clientError: lastClientError }),
            ...(clientTraces.length === 0 ? {} : { traces: clientTraces.slice(-12) }),
            ...(lastFlush === null ? {} : { lastFlush }),
          },
          limits: { maxReportsPerDigest: config.maxReportsPerDigest, deliverOnIdle: config.deliverOnIdle },
        }
      }

      /** 解析操作目标团队。 */
      function targetTeam(body) {
        const id = typeof body?.teamId === 'string' && body.teamId !== '' ? body.teamId : activeTeamId
        const team = teamById(id)
        if (team === null) throw new Error('没有这个团队')
        return team
      }

      /** 保存团队清单并同步 activeTeamId。 */
      function persistActive(id) {
        if (teamById(id) !== null) activeTeamId = id
        scheduleTeamsSave()
      }

      /** 应用单个成员改名/改角色，返回变更摘要。 */
      async function applyMemberUpdate(team, member, patch, options) {
        const previous = { name: member.name, role: member.role, stage: member.stage }
        if (typeof patch.name === 'string' && patch.name.trim() !== '') member.name = patch.name.trim()
        if (typeof patch.role === 'string') member.role = patch.role.trim()
        if (Number.isFinite(patch.stage)) member.stage = Number(patch.stage)
        let title = ''
        const renamed = member.name !== previous.name
        if (renamed && options.syncTitle === true) {
          const controller = ctx.get('sessionController')
          if (controller && typeof controller.rename === 'function') {
            title = `${team.name} · ${member.name}`
            try {
              await controller.rename({ sessionId: member.sessionId, title })
            } catch { title = '' }
          }
        }
        return {
          sessionId: member.sessionId,
          from: previous,
          to: { name: member.name, role: member.role, stage: member.stage },
          renamed,
          title,
        }
      }

      /** 把一批成员变更合并成一条通知文本。 */
      function batchHeadline(changes) {
        const parts = changes.map(change => {
          const bits = []
          if (change.from.name !== change.to.name) bits.push(`名称「${change.from.name}」→「${change.to.name}」`)
          if (change.from.role !== change.to.role) bits.push(`角色「${change.from.role || '无'}」→「${change.to.role || '无'}」`)
          if (change.from.stage !== change.to.stage) bits.push(`优先级 ${change.from.stage}→${change.to.stage}`)
          return `${change.to.name}：${bits.join('，') || '（无变化）'}`
        })
        return `批量更新 ${changes.length} 位成员信息：${parts.join('；')}。`
      }

      /** 名单类操作。 */
      async function rosterAction(team, body) {
        const members = team.members.map(member => ({ ...member }))
        const find = sessionId => members.find(member => member.sessionId === sessionId)
        switch (body.kind) {
          case 'add-member':
          case 'add-members': {
            const items = body.kind === 'add-member'
              ? [body]
              : (Array.isArray(body.items) ? body.items : [])
            const added = []
            for (const item of items) {
              const sessionId = String(item?.sessionId ?? '').trim()
              if (sessionId === '' || find(sessionId)) continue
              const member = {
                sessionId,
                name: (typeof item?.name === 'string' ? item.name.trim() : '') || `成员 ${members.length + 1}`,
                role: typeof item?.role === 'string' ? item.role.trim() : '',
                stage: Number.isFinite(item?.stage) ? Number(item.stage) : members.length + 1,
              }
              members.push(member)
              added.push(member)
            }
            team.members = members
            if (team.lead === '' && members.length > 0) team.lead = members[0].sessionId
            scheduleTeamsSave()
            if (added.length > 0) {
              const names = added.map(member => `${member.name}${member.role === '' ? '' : `（${member.role}）`}`).join('、')
              queueRosterNotice(team, `有已有会话加入团队：${names}。`, added.map(member => member.sessionId))
              const workspace = await workspaceFor(team.cwd, team.name)
              await attachSessionsToWorkspace(workspace, added.map(member => member.sessionId))
            }
            return { changed: true, members: members.length, lead: team.lead }
          }
          case 'update-member': {
            const member = find(String(body.sessionId ?? ''))
            if (!member) throw new Error('该会话不在团队里')
            const change = await applyMemberUpdate(team, member, body, { syncTitle: body.syncSessionTitle !== false })
            team.members = members
            scheduleTeamsSave()
            if (body.notify !== false) {
              queueRosterNotice(team, `成员信息更新：${member.name}${member.role === '' ? '' : `（${member.role}）`}。`, [member.sessionId])
            }
            return { changed: true, name: member.name, previousName: change.from.name, title: change.title }
          }
          case 'update-members': {
            const items = Array.isArray(body.items) ? body.items : []
            if (items.length === 0) throw new Error('至少提交一位成员')
            const changes = []
            for (const item of items) {
              const member = find(String(item?.sessionId ?? ''))
              if (!member) continue
              changes.push(await applyMemberUpdate(team, member, item, { syncTitle: body.syncSessionTitle !== false }))
            }
            team.members = members
            scheduleTeamsSave()
            const effective = changes.filter(change =>
              change.from.name !== change.to.name
              || change.from.role !== change.to.role
              || change.from.stage !== change.to.stage)
            if (effective.length > 0 && body.notify === true) {
              queueRosterNotice(team, batchHeadline(effective), effective.map(change => change.sessionId))
            }
            return { changed: true, updated: effective.length, changes }
          }
          case 'cancel-task': {
            const taskId = String(body.taskId ?? '').trim()
            const task = assignments.find(candidate => candidate.id === taskId)
            if (task === undefined) throw new Error('没有这个任务')
            if (task.state === 'accepted') throw new Error('任务已验收，不能取消')
            const previous = task.state
            task.state = 'cancelled'
            task.cancelledAt = Date.now()
            task.cancelReason = String(body.reason ?? '').trim()
            scheduleLedgerSave()
            if (previous === 'dispatched' || previous === 'running') {
              try {
                await promptSession(task.sessionId,
                  `[团队协作] 任务 ${task.id}「${task.subject}」已取消，不要继续做。`
                  + (task.cancelReason === '' ? '' : `\n原因：${task.cancelReason}`),
                  'queue', idleSignal())
              } catch { /* 通知失败不影响取消 */ }
            }
            releaseDependents(team)
            return { ok: true, taskId: task.id, previous, state: task.state }
          }
          case 'reassign-task': {
            const taskId = String(body.taskId ?? '').trim()
            const task = assignments.find(candidate => candidate.id === taskId)
            if (task === undefined) throw new Error('没有这个任务')
            const member = team.members.find(candidate => candidate.sessionId === String(body.sessionId ?? ''))
              ?? team.members.find(candidate => candidate.name === String(body.member ?? ''))
            if (member === undefined) throw new Error('目标成员不在团队里')
            if (task.sessionId === member.sessionId) throw new Error('任务已经在这个成员名下')
            const previous = { sessionId: task.sessionId, name: task.name }
            task.sessionId = member.sessionId
            task.name = member.name
            task.state = 'queued'
            task.reassignedAt = Date.now()
            task.resumeCount = 0
            scheduleLedgerSave()
            scheduleOutboxFlush(team)
            return { ok: true, taskId: task.id, from: previous, to: { sessionId: member.sessionId, name: member.name } }
          }
          case 'set-template': {
            const team = targetTeam(body)
            const name = String(body.name ?? '').trim()
            if (name === '') throw new Error('模板名不能为空')
            if (!team.templates || typeof team.templates !== 'object') team.templates = {}
            if (body.remove === true || String(body.text ?? '').trim() === '') delete team.templates[name]
            else team.templates[name] = String(body.text ?? '')
            scheduleTeamsSave()
            return { changed: true, templates: Object.keys(team.templates) }
          }
          case 'set-context': {
            const team = targetTeam(body)
            team.context = String(body.context ?? '')
            if (typeof body.verifyCommand === 'string') {
              team.verifyCommand = body.verifyCommand.trim() === '' ? null : body.verifyCommand.trim()
            }
            scheduleTeamsSave()
            return { changed: true, context: team.context, verifyCommand: team.verifyCommand }
          }
          case 'set-doc-owner': {
            const team = targetTeam(body)
            const sessionId = String(body.sessionId ?? '').trim()
            if (sessionId !== '' && !team.members.some(member => member.sessionId === sessionId)) {
              throw new Error('该会话不在团队里')
            }
            team.docOwner = sessionId
            scheduleTeamsSave()
            if (sessionId !== '' && pendingDocTicketsOf(team).length > 0) scheduleDocFlush(team)
            return { changed: true, docOwner: team.docOwner }
          }
          case 'set-notify-mode': {
            const team = targetTeam(body)
            team.notifyMode = body.mode === 'auto' ? 'auto' : 'manual'
            scheduleTeamsSave()
            if (team.notifyMode === 'auto' && pendingNoticesOf(team).length > 0) scheduleNoticeDelivery(team, true)
            return { changed: true, mode: team.notifyMode }
          }
          case 'remove-member': {
            const sessionId = String(body.sessionId ?? '')
            const index = members.findIndex(member => member.sessionId === sessionId)
            if (index < 0) throw new Error('该会话不在团队里')
            const removed = members[index]
            members.splice(index, 1)
            team.members = members
            if (team.lead === sessionId) team.lead = members[0]?.sessionId ?? ''
            scheduleTeamsSave()
            queueRosterNotice(team, `成员已移除：${removed.name}。`)
            return { changed: true, members: members.length, lead: team.lead }
          }
          case 'set-lead': {
            const sessionId = String(body.sessionId ?? '')
            if (body.clear === true || sessionId === '') {
              team.lead = ''
            } else {
              if (!find(sessionId)) throw new Error('Lead 必须是团队成员')
              team.lead = sessionId
            }
            scheduleTeamsSave()
            return { changed: true, lead: team.lead }
          }
          default:
            throw new Error(`未知的名单操作 ${body.kind}`)
        }
      }

      /** 面板操作分发。 */
      async function action(body) {
        switch (body.kind) {
          case 'select-team': {
            const id = String(body.teamId ?? '')
            if (teamById(id) === null) throw new Error('没有这个团队')
            persistActive(id)
            return { ok: true, activeTeamId: id }
          }
          case 'create-team': {
            const created = await createTeam(body, idleSignal())
            return { ok: true, ...created }
          }
          case 'watch': {
            const sessionId = String(body.sessionId ?? '').trim()
            if (sessionId === '') throw new Error('缺少 sessionId')
            return startWatch(sessionId)
          }
          case 'unwatch': {
            return stopWatch(String(body.sessionId ?? '').trim())
          }
          case 'message': {
            const sessionId = String(body.sessionId ?? '').trim()
            if (sessionId === '') throw new Error('缺少 sessionId')
            return sendMessage(sessionId, body.text, body.mode, idleSignal())
          }
          case 'cancel': {
            const sessionId = String(body.sessionId ?? '').trim()
            if (sessionId === '') throw new Error('缺少 sessionId')
            const controller = ctx.get('sessionController')
            if (!controller || typeof controller.cancel !== 'function') throw new Error('sessionController.cancel 不可用')
            await controller.cancel({ sessionId })
            return { ok: true, sessionId }
          }
          case 'rename-session': {
            const sessionId = String(body.sessionId ?? '').trim()
            const title = String(body.title ?? '').trim()
            if (sessionId === '' || title === '') throw new Error('需要 sessionId 和 title')
            const controller = ctx.get('sessionController')
            if (!controller || typeof controller.rename !== 'function') throw new Error('sessionController.rename 不可用')
            const value = await controller.rename({ sessionId, title })
            return { ok: true, title: value?.title ?? title }
          }
          case 'archive-session': {
            const sessionId = String(body.sessionId ?? '').trim()
            if (sessionId === '') throw new Error('缺少 sessionId')
            const registry = ctx.get('workspaceRegistry')
            if (!registry || typeof registry.archiveSession !== 'function') throw new Error('workspaceRegistry.archiveSession 不可用')
            await registry.archiveSession(sessionId, { stopActivity: true })
            return { ok: true, sessionId }
          }
          case 'client-trace': {
            clientTraces.push({
              event: String(body.event ?? ''),
              detail: body.detail ?? null,
              at: new Date().toISOString(),
            })
            if (clientTraces.length > 40) clientTraces.splice(0, clientTraces.length - 40)
            return { ok: true }
          }
          case 'client-error': {
            // 前端渲染异常回传（仅排查用）。
            lastClientError = {
              message: String(body.message ?? ''),
              stack: String(body.stack ?? '').slice(0, 4000),
              componentStack: String(body.componentStack ?? '').slice(0, 2000),
              at: new Date().toISOString(),
            }
            return { ok: true }
          }
          case 'layout': {
            // 面板实机尺寸回传（仅用于排查布局问题，不参与业务）。
            if (body.metrics !== undefined && body.metrics !== null) lastLayout = body.metrics
            return { ok: true }
          }
          case 'accept-task': {
            const taskId = String(body.taskId ?? '').trim()
            const task = assignments.find(candidate => candidate.id === taskId)
            if (task === undefined) throw new Error('没有这个任务')
            if (task.state !== 'awaiting-acceptance') throw new Error('只有待验收的任务可以通过验收')
            task.state = 'accepted'
            task.acceptedAt = Date.now()
            scheduleLedgerSave()
            const released = releaseDependents(teamById(task.teamId) ?? targetTeam(body))
            try {
              await promptSession(task.sessionId, `[团队协作] 任务 ${task.id}「${task.subject}」已通过验收，无需再改。`, 'queue', idleSignal())
            } catch { /* 通知失败不影响验收 */ }
            return { ok: true, taskId: task.id, state: task.state, released }
          }
          case 'accept-tasks': {
            const ids = Array.isArray(body.taskIds) ? body.taskIds.map(String) : []
            if (ids.length === 0) throw new Error('至少提交一个任务')
            const team = targetTeam(body)
            const targets = assignments.filter(task => task.teamId === team.id && ids.includes(task.id))
            const blocked = targets.filter(task => task.docsRequired === true
              && (docTicketForTask(task) === null || docTicketForTask(task).status !== 'done'))
            if (blocked.length > 0 && body.force !== true) {
              throw new Error(`还有 ${blocked.length} 个任务缺文档：${blocked.map(task => task.id).join(', ')}（可用 force 强制）`)
            }
            const dodMissing = config.dodGate && body.force !== true
              ? targets.filter(task => Array.isArray(task.dod) && task.dod.length > 0
                && task.dod.some(item => !(Array.isArray(task.checked) ? task.checked : []).includes(item)))
              : []
            if (dodMissing.length > 0) {
              throw new Error(`还有 ${dodMissing.length} 个任务验收清单未确认：${dodMissing.map(task => task.id).join(', ')}（可用 force 强制）`)
            }
            let accepted = 0
            for (const task of targets) {
              if (task.state !== 'awaiting-acceptance') continue
              task.state = 'accepted'
              task.acceptedAt = Date.now()
              accepted += 1
              try {
                await promptSession(task.sessionId, `[团队协作] 任务 ${task.id}「${task.subject}」已通过验收，无需再改。`, 'queue', idleSignal())
              } catch { /* 忽略 */ }
            }
            if (accepted > 0) {
              scheduleLedgerSave()
              releaseDependents(team)
            }
            return { ok: true, accepted, remaining: assignments.filter(task => task.teamId === team.id && task.state === 'awaiting-acceptance').length }
          }
          case 'reject-task': {
            const taskId = String(body.taskId ?? '').trim()
            const task = assignments.find(candidate => candidate.id === taskId)
            if (task === undefined) throw new Error('没有这个任务')
            if (task.state !== 'awaiting-acceptance') throw new Error('只有待验收的任务可以打回')
            const reason = String(body.reason ?? '').trim() || '未通过验收，请按证据补齐后重报'
            task.state = 'dispatched'
            task.rejectReason = reason
            task.rejectedAt = Date.now()
            task.resumeCount = Number(task.resumeCount ?? 0) + 1
            task.dispatchedAt = Date.now()
            scheduleLedgerSave()
            await promptSession(
              task.sessionId,
              `[团队协作] 任务 ${task.id}「${task.subject}」未通过验收，请按下面意见整改后重新用 team_report 汇报（带新的 evidence）。\n---\n${reason}`,
              'queue',
              idleSignal(),
            )
            return { ok: true, taskId: task.id, state: task.state, reason }
          }
          case 'attach-workspace': {
            const team = targetTeam(body)
            if (team.cwd === '') throw new Error('团队还没有工作目录')
            const workspace = await workspaceFor(team.cwd, team.name)
            if (workspace === null) throw new Error('workspaceRegistry 不可用，无法归入项目分组')
            const result = await attachSessionsToWorkspace(workspace, team.members.map(member => member.sessionId))
            return { ok: true, workspaceId: workspace.id, title: workspace.title, ...result }
          }
          case 'delete-team': {
            const id = String(body.teamId ?? '')
            const index = teams.findIndex(team => team.id === id)
            if (index < 0) throw new Error('没有这个团队')
            teams.splice(index, 1)
            if (activeTeamId === id) activeTeamId = teams[0]?.id ?? ''
            for (const report of reports) if (report.teamId === id) report.delivered = true
            for (const notice of notices) if (notice.teamId === id) notice.delivered = true
            for (const task of assignments) {
              if (task.teamId === id && (task.state === 'dispatched' || task.state === 'paused')) task.state = 'done'
            }
            scheduleTeamsSave()
            scheduleLedgerSave()
            return { ok: true, activeTeamId }
          }
          case 'rename-team': {
            const team = targetTeam(body)
            const name = String(body.name ?? '').trim()
            if (name === '') throw new Error('团队名不能为空')
            team.name = name
            scheduleTeamsSave()
            return { ok: true, name }
          }
          case 'reorder-members': {
            const team = targetTeam(body)
            const order = Array.isArray(body.order) ? body.order.filter(id => typeof id === 'string') : []
            if (order.length === 0) throw new Error('order 不能为空')
            const remaining = new Map(team.members.map(member => [member.sessionId, member]))
            const next = []
            for (const id of order) {
              const member = remaining.get(id)
              if (member !== undefined) {
                next.push(member)
                remaining.delete(id)
              }
            }
            for (const member of remaining.values()) next.push(member)
            next.forEach((member, index) => { member.stage = index })
            team.members = next
            scheduleTeamsSave()
            return {
              ok: true,
              members: next.map(member => ({ sessionId: member.sessionId, name: member.name, stage: member.stage })),
            }
          }
          case 'create-member':
          case 'create-members': {
            // 在已有团队里新建智能体角色（等价于新建 session，可批量）。
            const team = targetTeam(body)
            const items = body.kind === 'create-members' && Array.isArray(body.items) ? body.items : [body]
            return { ok: true, ...(await createMembers(team, { cwd: body.cwd, items }, idleSignal())) }
          }
          case 'select-model': {
            const team = targetTeam(body)
            const member = team.members.find(candidate => candidate.sessionId === String(body.sessionId ?? ''))
            if (!member) throw new Error('该会话不在团队里')
            const provider = String(body.provider ?? '').trim()
            const model = String(body.model ?? '').trim()
            if (provider === '' || model === '') throw new Error('provider / model 不能为空')
            const selected = await selectMemberModel(
              member,
              provider,
              model,
              typeof body.reasoningEffort === 'string' ? body.reasoningEffort : '',
              idleSignal(),
            )
            return { ok: true, selected }
          }
          case 'set-models': {
            const team = targetTeam(body)
            const provider = String(body.provider ?? '').trim()
            const model = String(body.model ?? '').trim()
            if (provider === '' || model === '') throw new Error('provider / model 不能为空')
            const ids = Array.isArray(body.sessionIds)
              ? body.sessionIds.map(item => String(item))
              : []
            if (ids.length === 0) throw new Error('至少要勾选一位成员')
            const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort : ''
            const selected = []
            const failed = []
            for (const sessionId of ids) {
              const member = team.members.find(candidate => candidate.sessionId === sessionId)
              if (!member) {
                failed.push({ sessionId, name: '', error: '该会话不在团队里' })
                continue
              }
              try {
                await selectMemberModel(member, provider, model, effort, idleSignal())
                selected.push({ sessionId, name: member.name })
              } catch (error) {
                failed.push({ sessionId, name: member.name, error: error instanceof Error ? error.message : String(error) })
              }
            }
            return { ok: true, applied: selected.length, selected, failed }
          }
          case 'recover': {
            const team = targetTeam(body)
            const only = typeof body.sessionId === 'string' ? body.sessionId : ''
            const results = await recoverAssignments(team, only, body.dryRun === true, idleSignal())
            return { ok: true, results }
          }
          case 'record-task': {
            const team = targetTeam(body)
            const sessionId = String(body.sessionId ?? '')
            const member = team.members.find(candidate => candidate.sessionId === sessionId)
            if (!member) throw new Error('该会话不在团队里')
            const seq = ++taskSeq
            const dispatchedAt = Number(body.dispatchedAt) > 0 ? Number(body.dispatchedAt) : Date.now()
            assignments.push({
              id: `task-${Date.now()}-${seq}`,
              seq,
              teamId: team.id,
              sessionId,
              name: member.name,
              subject: String(body.subject ?? '').trim() || '（未命名任务）',
              text: String(body.text ?? '').slice(0, 2000),
              dispatchedAt,
              state: 'dispatched',
              resumedAt: 0,
              resumeCount: 0,
              lastReportId: '',
            })
            scheduleLedgerSave()
            return { ok: true }
          }
          case 'dispatch': {
            const team = targetTeam(body)
            const tasks = (Array.isArray(body.tasks) ? body.tasks : []).map(task => ({
              target: String(task?.target ?? ''),
              text: String(task?.text ?? ''),
            }))
            if (tasks.length === 0) throw new Error('tasks 不能为空')
            const mode = body.mode === 'steer' ? 'steer' : 'queue'
            return { ok: true, results: await dispatchTasks(team, tasks, mode, idleSignal()) }
          }
          case 'collect': {
            const team = targetTeam(body)
            const pending = pendingReportsOf(team).slice().sort(sortByOrder)
            const limit = Math.min(100, Math.max(1, Number.isFinite(body.limit) ? Math.trunc(body.limit) : 50))
            const batch = pending.slice(0, limit)
            if (body.markRead === true) {
              for (const report of batch) {
                report.delivered = true
                report.deliveredAt = Date.now()
              }
              scheduleLedgerSave()
            }
            return {
              ok: true,
              reports: batch.map(report => ({
                from: report.name,
                role: report.role,
                stage: report.stage,
                state: report.state,
                subject: report.subject,
                body: report.body,
                createdAt: report.createdAt,
              })),
              remaining: pendingReportsOf(team).length,
            }
          }
          case 'flush': {
            const team = targetTeam(body)
            const reportsResult = await flushReports(team, true)
            const noticesResult = await flushNotices(team, true)
            return { ok: true, ...reportsResult, notices: noticesResult }
          }
          case 'brief-lead': {
            const team = targetTeam(body)
            if (team.lead === '') throw new Error('还没有 Lead')
            await promptSession(team.lead, leadBrief(team), 'queue', idleSignal())
            return { ok: true }
          }
          case 'add-member':
          case 'add-members':
          case 'update-member':
          case 'update-members':
          case 'remove-member':
          case 'set-lead':
          case 'set-notify-mode':
          case 'set-doc-owner':
          case 'set-context':
          case 'set-template':
          case 'cancel-task':
          case 'reassign-task':
            return { ok: true, ...(await rosterAction(targetTeam(body), body)) }
          default:
            throw new Error(`未知操作 ${body.kind}`)
        }
      }

      route(`${config.routePath}/state`, async (req, signal) => {
        if (req.method !== 'GET') return { ok: false, error: 'GET only' }
        const probe = typeof req.url === 'string' && req.url.includes('probe=1')
        const query = typeof req.url === 'string' ? req.url.split('?')[1] ?? '' : ''
        const params = new URLSearchParams(query)
        const teamId = params.get('team') ?? ''
        return buildState(signal, probe, teamId)
      }, `session-team: GET ${config.routePath}/state`)

      route(`${config.routePath}/export`, async (req, signal) => {
        if (req.method !== 'GET') return { ok: false, error: 'GET only' }
        const query = typeof req.url === 'string' ? req.url.split('?')[1] ?? '' : ''
        const params = new URLSearchParams(query)
        const team = teamById(params.get('team') ?? '') ?? (activeTeam() ?? null)
        if (team === null) return { ok: false, error: '还没有团队' }
        const hours = Math.min(720, Math.max(1, Number(params.get('hours') ?? 24) || 24))
        const since = Date.now() - hours * 3_600_000
        const lines = [buildSummary(team, hours), '', '# 任务记录', '']
        for (const task of assignments.filter(item => item.teamId === team.id).slice(-200)) {
          if (Number(task.dispatchedAt ?? 0) < since) continue
          lines.push(`## ${task.id} · ${task.name} · ${task.state}`)
          lines.push(`- 任务：${oneLine(task.subject, 200)}`)
          if (task.summary !== '') lines.push(`- 结论：${task.summary}`)
          if (task.evidence !== '') lines.push(`- 证据：${oneLine(task.evidence, 400)}`)
          if (Array.isArray(task.changed) && task.changed.length > 0) lines.push(`- 改动：${task.changed.join('、')}`)
          if (task.verify !== null && task.verify !== undefined) lines.push(`- 验证：exit ${task.verify.exitCode}`)
          if (task.rejectReason !== '') lines.push(`- 打回原因：${task.rejectReason}`)
          lines.push('')
        }
        return { ok: true, markdown: lines.join('\n'), team: team.name }
      }, `session-team: GET ${config.routePath}/export`)

      route(`${config.routePath}/transcript`, async (req, signal) => {
        if (req.method !== 'GET') return { ok: false, error: 'GET only' }
        const query = typeof req.url === 'string' ? req.url.split('?')[1] ?? '' : ''
        const params = new URLSearchParams(query)
        const sessionId = String(params.get('session') ?? '').trim()
        if (sessionId === '') return { ok: false, error: '缺少 session 参数' }
        const limit = Math.min(60, Math.max(5, Number(params.get('limit') ?? 30) || 30))
        try {
          const value = await transcriptOf(sessionId, limit, signal)
          return { ok: true, ...value }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }, `session-team: GET ${config.routePath}/transcript`)

      route(`${config.routePath}/live`, async (req, signal) => {
        if (req.method !== 'GET') return { ok: false, error: 'GET only' }
        const query = typeof req.url === 'string' ? req.url.split('?')[1] ?? '' : ''
        const params = new URLSearchParams(query)
        const sessionId = String(params.get('session') ?? '').trim()
        if (sessionId === '') return { ok: false, error: '缺少 session 参数' }
        try {
          return await liveState(sessionId, signal)
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }, `session-team: GET ${config.routePath}/live`)

      route(`${config.routePath}/action`, async req => {
        if (req.method !== 'POST') return { ok: false, error: 'POST only' }
        let body
        try {
          body = await readJsonBody(req)
        } catch {
          return { ok: false, error: 'invalid json body' }
        }
        return action(body)
      }, `session-team: POST ${config.routePath}/action`)
    })
  }
}
