/**
 * 端到端验证脚本：用假的 Cordis 上下文把 0.3.0 的关键功能跑一遍。
 * 不接触任何真实会话，只在临时目录里读写台账。
 *
 *   node scripts/verify.mjs
 */
import { rm } from 'node:fs/promises'
import { harness, TEAM, tick } from '../test/harness.mjs'

const results = []
function check(name, fn) {
  return { name, fn }
}
async function run(item) {
  try {
    await item.fn()
    results.push({ name: item.name, ok: true, note: '' })
  } catch (error) {
    results.push({ name: item.name, ok: false, note: error instanceof Error ? error.message : String(error) })
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message)
}

const cases = [
  check('派活合并：同一成员 3 个任务只发 1 条消息', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const r = await h.tool('team_dispatch').execute({
      tasks: [
        { target: 'backend', text: '任务一' },
        { target: 'backend', text: '任务二' },
        { target: 'backend', text: '任务三' },
      ],
    }, h.exec('session-lead'))
    expect(r.results.length === 3, '应返回 3 条结果')
    expect(h.prompts.length === 1, `期望 1 条消息，实际 ${h.prompts.length}`)
    const text = h.prompts[0].content[0].text
    expect(text.includes('本次共 3 个任务'), '缺少合并标题')
    expect(text.includes('任务三'), '缺少第三张卡')
  }),

  check('紧急度：stop 用 steer 打断，缺 reason 被拒', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const bad = await h.tool('team_dispatch').execute({
      tasks: [{ target: 'backend', text: '停', urgency: 'stop' }],
    }, h.exec('session-lead'))
    expect(bad.results[0].ok === false, '缺 reason 应被拒')
    const ok = await h.tool('team_dispatch').execute({
      tasks: [{ target: 'backend', text: '签名错了先停', urgency: 'stop', reason: '全队会白做' }],
    }, h.exec('session-lead'))
    expect(ok.results[0].urgency === 'stop', '应保留 stop')
    expect(h.prompts[0].mode === 'steer', `期望 steer，实际 ${h.prompts[0].mode}`)
  }),

  check('紧急度预算：第二次 stop 降级为 correction', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, stopBudgetPerMember: 1 })
    await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '停一', urgency: 'stop', reason: 'r1' }] }, h.exec('session-lead'))
    const second = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '停二', urgency: 'stop', reason: 'r2' }] }, h.exec('session-lead'))
    expect(second.results[0].urgency === 'correction', '应降级')
    expect(second.results[0].degraded === true, '应标记 degraded')
  }),

  check('WIP 背压：超过上限的任务留在出站队列', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0, maxOpenPerMember: 1 })
    const a = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: 'A' }] }, h.exec('session-lead'))
    const b = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: 'B' }] }, h.exec('session-lead'))
    await tick(20)
    const state = await h.callRoute('/session-team/state')
    const t2 = state.team.tasks.find(item => item.id === b.results[0].taskId)
    expect(t2.state === 'queued', `第二个任务应为 queued，实际 ${t2.state}`)
  }),

  check('任务依赖：前置通过后自动放行', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
    const first = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '前置' }] }, h.exec('session-lead'))
    const second = await h.tool('team_dispatch').execute({ tasks: [{ target: 'qa', text: '后续', after: [first.results[0].taskId] }] }, h.exec('session-lead'))
    const follow = second.results[0].taskId
    const s1 = await h.callRoute('/session-team/state')
    expect(s1.team.tasks.find(x => x.id === follow).state === 'waiting', '前置未完成时应 waiting')
    await h.tool('team_report').execute({ taskId: first.results[0].taskId, state: 'done', summary: '完成', evidence: 'x' }, h.exec('session-a'))
    await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-task', taskId: first.results[0].taskId } })
    await tick(30)
    const s2 = await h.callRoute('/session-team/state')
    expect(s2.team.tasks.find(x => x.id === follow).state === 'dispatched', '前置通过后应放行')
  }),

  check('DoD 清单：未逐项确认拒绝验收', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '改', dod: ['只改 A', '测试通过'] }] }, h.exec('session-lead'))
    const taskId = d.results[0].taskId
    await h.tool('team_report').execute({ taskId, state: 'done', summary: '改完', evidence: 'x', checked: ['只改 A'] }, h.exec('session-a'))
    const refused = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] } })
    expect(refused.ok === false, '缺 DoD 项应拒绝')
    await h.tool('team_report').execute({ taskId, state: 'done', summary: '补全', evidence: 'y', checked: ['只改 A', '测试通过'] }, h.exec('session-a'))
    const ok = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] } })
    expect(ok.ok === true && ok.accepted === 1, '补全后应通过')
  }),

  check('文档口：工单未完成拒绝验收，完成后放行', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-doc-owner', sessionId: 'session-b' } })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '改接口', docs: true }] }, h.exec('session-lead'))
    const taskId = d.results[0].taskId
    await h.tool('team_report').execute({ taskId, state: 'done', summary: '完成', evidence: 'x' }, h.exec('session-a'))
    const state = await h.callRoute('/session-team/state')
    expect(state.team.docPending === 1, '应生成文档工单')
    const refused = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] } })
    expect(refused.ok === false, '缺文档应拒绝')
    const list = await h.tool('team_doc').execute({ action: 'list' }, h.exec('session-b'))
    await h.tool('team_doc').execute({ action: 'complete', ticketId: list.tickets[0].id, summary: '已更新', paths: ['docs/api.md'] }, h.exec('session-b'))
    const ok = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'accept-tasks', taskIds: [taskId] } })
    expect(ok.ok === true, '文档完成后应通过')
  }),

  check('自动验证：verifyCommand 结果附在任务上', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, verifyCommand: 'node -e "process.exit(3)"' })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '验证' }] }, h.exec('session-lead'))
    await h.tool('team_report').execute({ taskId: d.results[0].taskId, state: 'done', summary: '完成', evidence: 'x' }, h.exec('session-a'))
    const state = await h.callRoute('/session-team/state')
    const task = state.team.tasks.find(x => x.id === d.results[0].taskId)
    expect(task.verify && task.verify.ok === false, '验证失败应记录')
    expect(task.verify.exitCode === 3, `exitCode 应为 3，实际 ${task.verify.exitCode}`)
  }),

  check('并行冲突：两人改同一文件被标出', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: 'A' }, { target: 'qa', text: 'B' }] }, h.exec('session-lead'))
    const [idA, idB] = d.results.map(x => x.taskId)
    await h.tool('team_report').execute({ taskId: idA, state: 'done', summary: 'A', evidence: 'x', changed: ['pages/login.wxml'] }, h.exec('session-a'))
    await h.tool('team_report').execute({ taskId: idB, state: 'done', summary: 'B', evidence: 'y', changed: ['pages/login.wxml'] }, h.exec('session-b'))
    const state = await h.callRoute('/session-team/state')
    expect(state.team.conflicts.length === 1, '应检出 1 组冲突')
    expect((await h.tool('team_summary').execute({}, h.exec('session-lead'))).text.includes('并行冲突'), '摘要应含冲突')
  }),

  check('成员提问：进队列且排在完成之前', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, maxReportsPerDigest: 5 })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '任务' }] }, h.exec('session-lead'))
    await h.tool('team_report').execute({ taskId: d.results[0].taskId, state: 'done', summary: '完成项', evidence: 'x' }, h.exec('session-a'))
    await h.tool('team_ask').execute({ taskId: d.results[0].taskId, question: '接口要不要兼容旧版本？' }, h.exec('session-a'))
    h.setStatus('session-lead', { active: true, running: false })
    await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'flush' } })
    const text = h.prompts.at(-1).content[0].text
    expect(text.indexOf('接口要不要') < text.indexOf('完成项'), '提问应排在完成之前')
  }),

  check('导出：markdown 含摘要与任务记录', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '导出任务' }] }, h.exec('session-lead'))
    await h.tool('team_report').execute({ taskId: d.results[0].taskId, state: 'done', summary: '结论', evidence: '证据', changed: ['pages/a.wxml'] }, h.exec('session-a'))
    const exported = await h.callRoute('/session-team/export')
    expect(exported.ok === true, '导出应成功')
    expect(exported.markdown.includes('团队摘要'), '缺摘要')
    expect(exported.markdown.includes('pages/a.wxml'), '缺改动文件')
  }),

  check('团队约定：首次派活注入，team_context 可读', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'set-context', context: '只改 packages/web' } })
    await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '按约定做' }] }, h.exec('session-lead'))
    expect(h.prompts[0].content[0].text.includes('团队约定'), '首次应注入约定')
    const view = await h.tool('team_context').execute({}, h.exec('session-a'))
    expect(String(view.context).includes('packages/web'), 'team_context 应读到')
  }),

  check('取消与改派', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false, outboxDebounceMs: 0 })
    const d = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '取消我' }] }, h.exec('session-lead'))
    const cancelled = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'cancel-task', taskId: d.results[0].taskId } })
    expect(cancelled.ok === true && cancelled.state === 'cancelled', '取消失败')
    const d2 = await h.tool('team_dispatch').execute({ tasks: [{ target: 'backend', text: '改派我' }] }, h.exec('session-lead'))
    const moved = await h.callRoute('/session-team/action', { method: 'POST', body: { kind: 'reassign-task', taskId: d2.results[0].taskId, member: 'qa' } })
    expect(moved.ok === true, '改派失败')
    await tick(30)
    expect(h.prompts.some(m => m.sessionId === 'session-b' && m.content[0].text.includes('改派我')), '改派后应发给新成员')
  }),
  check('批量设置模型：只动勾选的成员', async () => {
    const h = await harness({ ...TEAM, deliverOnIdle: false })
    const r = await h.callRoute('/session-team/action', {
      method: 'POST',
      body: { kind: 'set-models', provider: 'p1', model: 'm2', reasoningEffort: 'high', sessionIds: ['session-a'] },
    })
    expect(r.ok === true && r.applied === 1, '应只应用 1 位')
    expect(h.selections.get('session-a').model === 'm2', 'session-a 应换成 m2')
    expect(h.selections.has('session-b') === false, '未勾选的 session-b 不应被改')
  }),
]

let failures = 0
for (const item of cases) {
  await run(item)
  const last = results.at(-1)
  if (!last.ok) failures += 1
  console.log(`${last.ok ? 'PASS' : 'FAIL'}  ${last.name}${last.ok ? '' : `\n      -> ${last.note}`}`)
}
console.log(`\n${results.length - failures}/${results.length} 通过`)
process.exitCode = failures === 0 ? 0 : 1
