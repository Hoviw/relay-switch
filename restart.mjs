import { execFile, spawn } from 'node:child_process'
import { open, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseEnv, promisify } from 'node:util'
import { configFromEnvironment, makeServer } from './server.mjs'

const deploymentKeys = new Set([
  'ADMIN_TOKEN', 'RELAY_TOKEN', 'STORE_KEY', 'APP_HOST', 'APP_PORT', 'DATA_DIR',
  'UPSTREAM_HEADER_TIMEOUT_SECONDS', 'SECURE_COOKIE', 'NODE_EXTRA_CA_CERTS'
])
const exec = promisify(execFile)

async function identify(pid, script) {
  const proc = `/proc/${pid}`
  try {
    if ((await stat(proc)).uid !== process.getuid()) return null
    const [node, first, second] = (await readFile(join(proc, 'cmdline'), 'utf8')).split('\0')
    const entry = first === '--' ? second : first
    if (!['node', 'nodejs'].includes(basename(node)) || !entry || entry.startsWith('-')) return null
    const cwd = await readlink(join(proc, 'cwd'))
    if (await realpath(resolve(cwd, entry)) !== script) return null
    const identity = await readFile(join(proc, 'stat'), 'utf8')
    return identity.slice(identity.lastIndexOf(')') + 2).split(' ')[19]
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return null
    throw error
  }
}

async function portConflict(port) {
  const command = `ss -ltnp 'sport = :${port}'`
  const lines = [`端口 ${port} 仍被占用（EADDRINUSE）。请通过监听进程原来的部署方式重启。`]
  try {
    const { stdout } = await exec('ss', ['-H', '-ltnp', `sport = :${port}`], { timeout: 2000 })
    const pids = [...new Set(Array.from(stdout.matchAll(/\bpid=(\d+)/g), match => match[1]))]
    for (const pid of pids) {
      const proc = `/proc/${pid}`
      const [name, cwd] = await Promise.all([
        readFile(join(proc, 'comm'), 'utf8').catch(() => '未知进程'),
        readlink(join(proc, 'cwd')).catch(() => '未知目录')
      ])
      const processName = name.trim()
      lines.push(`PID ${pid} · ${processName} · ${cwd}`)
      if (processName === 'docker-proxy' && pids[0] === pid) {
        lines.push('Docker 正在发布此端口。使用 docker ps 查看容器，使用原 Compose 项目或原容器配置更新。')
      }
    }
  } catch {
    // The diagnostic command remains useful when ss is unavailable to this process.
  }
  lines.push(`再次查看监听进程可运行 ${command}`)
  return lines.join('\n')
}

async function startBackground(script, cwd, env, log, port) {
  const child = spawn(process.execPath, [script], {
    cwd, env, detached: true, stdio: ['ignore', log.fd, log.fd, 'ipc']
  })
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('启动超时。')), 15_000)
      child.once('error', reject)
      child.once('exit', (code, signal) => reject(new Error(`服务在启动时退出（${signal ?? code}）。`)))
      child.once('message', message => {
        if (message?.ready === true) resolve()
        else reject(Object.assign(new Error('服务未确认启动。'), { code: message?.code }))
      })
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(await portConflict(port))
    child.kill('SIGTERM')
    throw new Error(`${error.message} 请查看 relay-switch.log。`)
  } finally {
    clearTimeout(timer)
    if (child.connected) child.disconnect()
    child.unref()
  }
  return child.pid
}

async function restart() {
  if (process.platform !== 'linux') throw new Error('npm restart 用于 Linux 上通过 npm start 部署的服务。')
  const project = await realpath(fileURLToPath(new URL('.', import.meta.url)))
  const script = await realpath(join(project, 'server.mjs'))
  process.chdir(project)

  const running = []
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const identity = await identify(pid, script)
    if (identity) running.push({ pid: Number(pid), identity })
  }
  if (running.length > 1) throw new Error('此目录有多个 Relay Switch 进程，请先确认要重启的实例。')
  const old = running[0]
  const inherited = {}
  if (old) {
    const entries = (await readFile(`/proc/${old.pid}/environ`, 'utf8')).split('\0')
    for (const entry of entries) {
      const index = entry.indexOf('=')
      const key = entry.slice(0, index)
      if (deploymentKeys.has(key)) inherited[key] = entry.slice(index + 1)
    }
  }
  const env = { ...inherited, ...process.env }
  let fileEnv = {}
  try {
    fileEnv = parseEnv(await readFile('.env', 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const config = configFromEnvironment({ ...fileEnv, ...env })
  await makeServer(config)

  const log = await open('relay-switch.log', 'a', 0o600)
  try {
    if (old) {
      if (await identify(old.pid, script) !== old.identity) throw new Error('旧进程已变化，请重新执行 npm restart。')
      console.log(`正在停止 Relay Switch（PID ${old.pid}）…`)
      process.kill(old.pid, 'SIGTERM')
      const deadline = Date.now() + 15_000
      while (await identify(old.pid, script) === old.identity) {
        if (Date.now() >= deadline) throw new Error('旧进程尚未退出，请检查后再重试。')
        await delay(100)
      }
    }
    const pid = await startBackground(script, project, env, log, config.port)
    console.log(`Relay Switch 已在后台运行（PID ${pid}），日志见 relay-switch.log。`)
  } finally {
    await log.close()
  }
}

try {
  await restart()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
