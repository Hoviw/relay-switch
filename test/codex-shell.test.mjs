import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installCodexShell } from '../codex-shell.mjs'

test('终端接入保留已有设置，支持含引号的路径并可重复执行', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-shell-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, '.bashrc')
  const original = 'export CUSTOM=1\n'
  await writeFile(config, original)
  await installCodexShell(config, "/home/user's dir/relay-switch/codex.mjs")
  const first = await readFile(config, 'utf8')
  assert.ok(first.startsWith(original))
  assert.ok(first.includes(`  command node '/home/user'"'"'s dir/relay-switch/codex.mjs' "$@"`))
  await installCodexShell(config, "/home/user's dir/relay-switch/codex.mjs")
  assert.equal(await readFile(config, 'utf8'), first)
  await installCodexShell(config, '/opt/relay-switch/codex.mjs')
  const updated = await readFile(config, 'utf8')
  assert.ok(updated.startsWith(original))
  assert.ok(updated.includes("'/opt/relay-switch/codex.mjs'"))
  assert.equal(updated.match(/codex\(\) \{/g)?.length, 1)
})
