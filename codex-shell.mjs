import { randomUUID } from 'node:crypto'
import { readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const start = '# >>> Relay Switch Codex >>>'
const end = '# <<< Relay Switch Codex <<<'

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

export async function installCodexShell(configFile, launcher) {
  let target = configFile
  let contents = ''
  let mode = 0o600
  try {
    target = await realpath(configFile)
    contents = await readFile(target, 'utf8')
    mode = (await stat(target)).mode & 0o777
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const newline = contents.includes('\r\n') ? '\r\n' : '\n'
  const current = contents.split(/\r?\n/)
  const first = current.indexOf(start)
  const last = current.indexOf(end)
  if (first > last || (first === -1) !== (last === -1) ||
      first !== current.lastIndexOf(start) || last !== current.lastIndexOf(end)) {
    throw new Error('终端配置里的 Relay Switch 标记不完整，请检查后再运行。')
  }
  const block = [
    start,
    'unalias codex 2>/dev/null || true',
    'codex() {',
    `  command node ${shellQuote(launcher)} "$@"`,
    '}',
    end
  ].join(newline)
  const next = first === -1
    ? contents + (contents && !contents.endsWith('\n') ? newline : '') + block + newline
    : [...current.slice(0, first), block, ...current.slice(last + 1)].join(newline)
  if (next === contents) return

  const temp = `${target}.relay-${randomUUID()}.tmp`
  await writeFile(temp, next, { flag: 'wx', mode, flush: true })
  try {
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const shell = process.argv[2] ?? basename(process.env.SHELL || 'bash')
    if (!['bash', 'zsh'].includes(shell)) throw new Error('此命令支持 Bash 和 Zsh。可指定 npm run codex:install -- bash 或 zsh。')
    const configFile = shell === 'zsh' ? join(process.env.ZDOTDIR || homedir(), '.zshrc') : join(homedir(), '.bashrc')
    await installCodexShell(configFile, fileURLToPath(new URL('codex.mjs', import.meta.url)))
    console.log(`终端接入已配置。当前终端运行 source ${shellQuote(configFile)}，然后运行 codex --relay-status。`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
