import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const config = [
  `ADMIN_TOKEN=${randomBytes(32).toString('hex')}`,
  `RELAY_TOKEN=${randomBytes(32).toString('hex')}`,
  `STORE_KEY=${randomBytes(32).toString('hex')}`,
  ''
].join('\n')

try {
  writeFileSync(new URL('.env', import.meta.url), config, { flag: 'wx', mode: 0o600 })
  console.log('已生成 .env。ADMIN_TOKEN 用于登录网页，RELAY_TOKEN 用于客户端接入。')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.log('.env 已存在，请使用其中的配置。')
}
