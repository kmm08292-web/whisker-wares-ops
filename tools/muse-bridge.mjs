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
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const MUSE_DIR = process.env.MUSE_DIR || String.raw`D:\工作空间\2026-10-21-20-16-08\tools\Muse-Chat-MCP`
const BASE = process.env.MUSE_BASE || 'http://127.0.0.1:8787'
const MODEL = process.env.MUSE_MODEL || 'muse-spark-1.3'
const TIMEOUT = Number(process.env.MUSE_TIMEOUT_MS || 240_000)

// ── 固定节点方案 ────────────────────────────────────────────────
// 为什么必须固定：Muse 账号是 Meta 的，风控看「账号 + 设备指纹 + 出口 IP」的三元组稳定性。
// 换节点 = 换 IP = 看起来像账号被盗用，最容易被风控。所以这里只认一个节点，
// 永不自动轮换；节点失效就报错停下，由主人来换。
//
// 节点来源（优先级）：
//   1. $MUSE_NODE_CONFIG —— 指向 Hiddify 的配置文件 json
//   2. ~/dsh-muse/node.txt —— 订阅链接（tuic://…），这里自动生成 sing-box 配置
//   3. 已经在跑的本地代理 —— 直接用，不接管
const HIDDIFY_CLI = process.env.HIDDIFY_CLI || String.raw`D:\Hiddify\HiddifyCli.exe`
const NODE_FILE = process.env.MUSE_NODE_FILE || join(process.env.USERPROFILE || '', 'dsh-muse', 'node.txt')
const NODE_CONFIG = process.env.MUSE_NODE_CONFIG || ''

// 探测代理是否真的可用。
//
// 两个坑：
// 1) Node 内置 fetch 不认 HTTP_PROXY（Node 26 连 NODE_USE_ENV_PROXY 也不认），
//    用 fetch 探测等于在直连，必然误判成「节点失效」。
// 2) muse.ai 对 HEAD 的响应不完整，也不能拿来判断。
// 所以探测一律走 curl -x，明确指定代理；curl 用绝对路径，避免 spawn 找不到。
const CURL = process.env.CURL_PATH || 'C:\\WINDOWS\\system32\\curl.exe'
function proxyAlive(p) {
  // p === 'DIRECT' 表示不走任何代理，直接测试直连是否可达。
  // 直连测 api.ipify.org 会被墙（假阴性），改测 muse.ai 本身——
  // 我们真正关心的就是它能不能通。
  const target = p === 'DIRECT' ? 'https://muse.ai/' : 'https://api.ipify.org'
  const args = p === 'DIRECT'
    ? ['-s', '-o', 'NUL', '-w', '%{http_code}', '--max-time', '10', target]
    : ['-s', '-o', 'NUL', '-w', '%{http_code}', '--max-time', '8', '-x', p, target]
  return new Promise(resolve => {
    const child = spawn(CURL, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', d => { out += d })
    const timer = setTimeout(() => { try { child.kill() } catch {} resolve(false) }, 15000)
    child.on('close', () => { clearTimeout(timer); resolve(out.trim() === '200') })
    child.on('error', () => { clearTimeout(timer); resolve(false) })
  })
}

const log = (...a) => process.stderr.write(`[muse-bridge] ${a.join(' ')}\n`)

async function nodeAlive() {
  const candidates = [
    process.env.MUSE_PROXY,
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    ...systemProxies(),
    'http://127.0.0.1:12334',
    'http://127.0.0.1:7890',
    'http://127.0.0.1:7897',
  ].filter(Boolean)
  for (const p of [...new Set(candidates)]) {
    if (await proxyAlive(p)) return p
  }
  return null
}

// 读 Windows 系统代理（设置 → 网络和 Internet → 代理）。
// 软路由上跑 Clash 时把系统代理指向它，这里就会自动跟着用，不需要改代码。
function systemProxies() {
  if (process.platform !== 'win32') return []
  try {
    const { execFileSync } = createRequire(import.meta.url)('node:child_process')
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8' })
    const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/)
    if (!m) return []
    const raw = m[1]
    const list = []
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=')
      const host = eq >= 0 ? part.slice(eq + 1) : part
      list.push(`http://${host.replace(/^https?:\/\//, '')}`)
    }
    return list
  } catch { return []
  }
}

// 把 tuic:// 订阅链接写成 sing-box 能用的配置
async function configFromNodeUrl(url) {
  const u = new URL(url)
  const q = u.searchParams
  const cfg = {
    log: { level: 'warn' },
    outbounds: [{
      type: 'tuic',
      tag: 'muse-node',
      server: u.hostname,
      server_port: Number(u.port || 443),
      uuid: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      congestion_control: q.get('congestion_control') || 'bbr',
      udp_relay_mode: q.get('udp_relay_mode') || 'native',
      heartbeat: '10s',
      tls: {
        enabled: true,
        server_name: q.get('sni') || u.hostname,
        insecure: q.get('allowInsecure') === '1',
        alpn: (q.get('alpn') || 'h3').split(','),
      },
    }],
    route: {
      rules: [{ action: 'hijack-dns' }, { protocol: 'dns', action: 'hijack-dns' }],
      final: 'muse-node',
      auto_detect_interface: true,
    },
    dns: { servers: [{ tag: 'dns-out', address: '1.1.1.1', detour: 'muse-node' }] },
  }
  const out = join(tmpdir(), 'muse-node-config.json')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(out, JSON.stringify(cfg, null, 2), 'utf8')
  return out
}

// 起代理：只用固定节点。失败就报告，不换别的节点。
//
// ⚠️ 重要：这个函数默认不执行。
// 之前它会自动拉起 HiddifyCli，而 HiddifyCli 会占用 12334 和 17078 端口，
// 导致用户自己的 Hiddify GUI 起不来（显示「无法连接」）——这是踩过的坑。
// 现在只在显式设置 MUSE_AUTOSTART_PROXY=1 时才自动起。
// 默认行为：只用用户已经开好的代理；没开就报错，让用户自己开。
async function startFixedNode() {
  if (process.env.MUSE_AUTOSTART_PROXY !== '1') {
    log('不自动起代理（默认关闭，避免占用用户 Hiddify 的端口）')
    return false
  }
  const { existsSync, readFileSync } = await import('node:fs')
  if (!existsSync(HIDDIFY_CLI)) { log('没有 HiddifyCli，无法自动起代理'); return false }

  let cfg = NODE_CONFIG
  if (!cfg && existsSync(NODE_FILE)) {
    try {
      const url = readFileSync(NODE_FILE, 'utf8').trim()
      if (url.startsWith('tuic://') || url.startsWith('vless://') || url.startsWith('vmess://')) {
        cfg = await configFromNodeUrl(url)
        log('已从 node.txt 生成固定节点配置')
      } else if (url.endsWith('.json') && existsSync(url)) {
        cfg = url
      }
    } catch (e) { log('读 node.txt 失败:', e.message) }
  }
  if (!cfg) { log('找不到固定节点配置（node.txt 或 MUSE_NODE_CONFIG）'); return false }

  log('启动固定节点代理…')
  try {
    const child = spawn(HIDDIFY_CLI, ['run', '-c', cfg, '--in-proxy-port', '12334', '--web-port', '6757', '--log', 'warn'], {
      cwd: tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    for (let i = 0; i < 25; i++) {
      await new Promise(r => setTimeout(r, 1000))
      if (await proxyAlive('http://127.0.0.1:12334')) { log('固定节点已就绪'); return true }
    }
  } catch (e) {
    log('代理启动失败:', e.message)
  }
  log('固定节点没起来 —— 节点可能已失效，请换一个节点（改 ~/dsh-muse/node.txt）')
  return false
}

let PROXY = await nodeAlive()

// 直连探测：如果 muse.ai 本来就能通（比如软路由网关模式 / 透明代理），
// 就不需要任何本地代理，直接用直连。
// 这个必须放在「找不到本地代理就报错」之前，否则软路由场景会误判。
if (!PROXY && await proxyAlive('DIRECT')) {
  PROXY = 'DIRECT'
  log('muse.ai 可直连（软路由网关模式或透明代理），不用本地代理')
}
if (!PROXY && await startFixedNode()) {
  PROXY = 'http://127.0.0.1:12334'
}
if (PROXY) log(`使用代理 ${PROXY}`)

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
  log(`shim 未启动，用 ${PROXY === 'DIRECT' ? '直连' : PROXY} 拉起…`)
  const child = spawn(process.execPath, [server, '--serve-only'], {
    cwd: MUSE_DIR,
    detached: true,
    stdio: 'ignore',
    // DIRECT 时不要传 MUSE_PROXY，让 shim 自己直连
    env: PROXY === 'DIRECT'
      ? { ...process.env, MUSE_PROXY: '', MUSE_HEADLESS: process.env.MUSE_HEADLESS || '1' }
      : { ...process.env, MUSE_PROXY: PROXY, MUSE_HEADLESS: process.env.MUSE_HEADLESS || '1' },
  })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1000))
    if (await shimUp()) { log('shim 就绪'); return true }
  }
  log('shim 启动失败')
  return false
}

if (!PROXY) {
  console.error(
    '【连不上 Muse】本机没有可用的代理。\n' +
    '  · 请先自己打开 Hiddify（或你用的代理软件）并连上，\n' +
    '    然后重试 —— 这个脚本不会再自动替你启动代理（会占掉你 Hiddify 的端口）\n' +
    '  · 如果你想让它自动起代理，设环境变量 MUSE_AUTOSTART_PROXY=1（会占用 12334/17078）\n' +
    '  · muse.ai 在国内被墙，没有代理一定连不上'
  )
  process.exit(3)
}

if (!(await ensureShim())) {
  console.error('【Muse 浏览器通道起不来】代理是通的，但 shim 启动失败。检查 Muse 的 Chrome profile 是否被占用。')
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
