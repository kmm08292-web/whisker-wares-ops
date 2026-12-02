#!/usr/bin/env node
/**
 * muse-bridge.mjs — 让 DeepSeek Harness 直接和 Muse 对话。
 *
 * Muse 没有 API，它只有网页。这条桥用本机已登录的 Chrome profile 驱动
 * muse.ai，走本地 OpenAI 兼容 shim（muse-server.mjs, 127.0.0.1:8787）。
 *
 * 用法：
 *   node muse-bridge.mjs "你的问题"
 *   node muse-bridge.mjs --file question.md      # 从文件读
 *   echo "问题" | node muse-bridge.mjs
 *
 * 需要 VPN/代理才能访问 muse.ai；shim 未启动时本脚本会自动拉起。
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const MUSE_DIR = process.env.MUSE_DIR || String.raw`D:\工作空间\2026-10-21-20-16-08\tools\Muse-Chat-MCP`
const BASE = process.env.MUSE_BASE || 'http://127.0.0.1:8787'
const MODEL = process.env.MUSE_MODEL || 'muse-spark-1.3'
const TIMEOUT = Number(process.env.MUSE_TIMEOUT_MS || 240_000)

// 代理：优先用环境变量；没有就试几个本机常见端口。
// muse.ai 在国内被墙，所以这一步必须有代理；但端口不该写死——
// 你的代理软件端口会变，或根本不开着。
const PROXY_CANDIDATES = [
  process.env.MUSE_PROXY,
  process.env.HTTPS_PROXY,
  process.env.https_proxy,
  'http://127.0.0.1:12334',
  'http://127.0.0.1:7890',
  'http://127.0.0.1:7897',
].filter(Boolean)

async function proxyAlive(p) {
  try {
    const c = new AbortController()
    const t = setTimeout(() => c.abort(), 1500)
    const r = await fetch('https://muse.ai/', { method: 'HEAD', signal: c.signal })
    clearTimeout(t)
    return r.ok || r.status < 500
  } catch { return false }
}

let PROXY = null
for (const p of [...new Set(PROXY_CANDIDATES)]) {
  if (await proxyAlive(p)) { PROXY = p; break }
}

const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

let question = arg('file') ? readFileSync(arg('file'), 'utf8') : process.argv.slice(2).filter(a => a !== '--file').join(' ')
if (!question && !process.stdin.isTTY) {
  try { question = readFileSync(0, 'utf8') } catch {}
}
question = String(question || '').trim()
if (!question) {
  console.error('用法: node muse-bridge.mjs "问题"')
  process.exit(2)
}

const log = (...a) => process.stderr.write(`[muse-bridge] ${a.join(' ')}\n`)

async function shimUp() {
  try {
    const r = await fetch(`${BASE}/v1/models`, { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

async function ensureShim() {
  if (await shimUp()) return true
  const server = join(MUSE_DIR, 'muse-server.mjs')
  if (!existsSync(server)) { log(`找不到 ${server}`); return false }
  if (!PROXY) {
    log('没有可用代理（muse.ai 在国内被墙，需要代理或 VPN）')
    return false
  }
  log(`shim 未启动，用代理 ${PROXY} 拉起…`)
  const child = spawn(process.execPath, [server, '--serve-only'], {
    cwd: MUSE_DIR,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, MUSE_PROXY: PROXY, MUSE_HEADLESS: process.env.MUSE_HEADLESS || '1' },
  })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1000))
    if (await shimUp()) { log('shim 就绪'); return true }
  }
  log('shim 启动失败')
  return false
}

if (!(await ensureShim())) {
  console.error('无法连接 Muse（shim 起不来）。检查 VPN/代理是否已开启，以及 muse.ai 是否可访问。')
  process.exit(1)
}

try {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: question }] }),
    signal: AbortSignal.timeout(TIMEOUT),
  })
  if (!res.ok) {
    const t = await res.text()
    console.error(`Muse 返回 ${res.status}：${t.slice(0, 500)}`)
    process.exit(1)
  }
  const json = await res.json()
  console.log(json?.choices?.[0]?.message?.content ?? '（无内容）')
} catch (e) {
  log('调用失败:', e.message)
  console.error(`调用 Muse 失败：${e.message}`)
  process.exit(1)
}
