/**
 * 会话开关持久化：重启后每个会话保持自身状态，而非回落到新会话默认。
 * 直接运行：node test/session-switch-persistence.test.mjs
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mysql-switch-'))
process.env.DSH_HOME = tempHome
const storageDir = path.join(tempHome, 'storages', 'dsh-mysql')
await fs.mkdir(storageDir, { recursive: true })
await fs.writeFile(path.join(storageDir, 'connections.json'), JSON.stringify({
  connections: [{ id: 'c1', name: 'C1', host: 'h', port: 3306, user: 'u', password: 'p', database: 'd', tables: [], allowWrite: false, allowDdl: false }],
}), 'utf8')
// 预置磁盘上的会话开关状态（模拟上一次运行已写入）；全局默认 newSessionEnabled 缺省=开启
await fs.writeFile(path.join(storageDir, 'session-switches.json'), JSON.stringify({
  'keep-on': true,
  'turned-off': false,
}), 'utf8')

const tools = new Map()
const listeners = new Map()
const service = new Map()
const contexts = new Map()
apply({
  tools: { register: (t) => tools.set(t.name, t) },
  get: (k) => (k === 'systemPrompt' ? { context: (e) => contexts.set(e.name, e.text) } : undefined),
  on: (e, f) => listeners.set(e, f),
  provide: (k, v) => service.set(k, v),
})
const mysql = service.get('mysql')
const tick = (ms) => new Promise((r) => setTimeout(r, ms))
await tick(20)

const enabledOf = async (id) => (await mysql.getSelection({ sessionId: id })).enabled

// 1) 重启后按磁盘恢复：各会话保持自身状态，而非回落默认（默认=开启）
assert.equal(await enabledOf('keep-on'), true, 'keep-on 应保持开启')
assert.equal(await enabledOf('turned-off'), false, 'turned-off 应保持关闭（不被默认覆盖）')
// 2) 从未见过的会话回落到当前默认
assert.equal(await enabledOf('never-seen'), true, '未知会话取默认')

// 3) 子 Agent 建立：跟随父会话此刻的生效值（父 turned-off=false）
listeners.get('agent/created')({ agent: { id: 'child-of-off', session: { header: { parentSession: 'turned-off' } } } })
assert.equal(await enabledOf('child-of-off'), false, '子 Agent 应继承父会话关闭状态')

// 4) 新建顶层会话取当前默认（开启）并落盘
listeners.get('agent/created')({ agent: { id: 'fresh', session: { header: {} } } })
assert.equal(await enabledOf('fresh'), true, '新建顶层会话取默认')

// 5) 显式切换会话并落盘
await mysql.selectConnection({ sessionId: 'toggled', enabled: false })
assert.equal(await enabledOf('toggled'), false, '显式关闭生效')

// 等待去抖写入落盘后读取磁盘校验
await tick(350)
const saved = JSON.parse(readFileSync(path.join(storageDir, 'session-switches.json'), 'utf8'))
assert.equal(saved['keep-on'], true)
assert.equal(saved['turned-off'], false)
assert.equal(saved['child-of-off'], false, '子 Agent 状态应被持久化')
assert.equal(saved['fresh'], true, '新建会话状态应被持久化')
assert.equal(saved['toggled'], false, '显式切换应被持久化')

await fs.rm(tempHome, { recursive: true, force: true })
console.log('Session switch persistence passed: per-session state survives restart')
