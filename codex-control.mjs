import { createHmac } from 'node:crypto'

export const codexStatePath = '/api/local/codex'

export function codexControlToken(key) {
  return createHmac('sha256', key).update('relay-switch:codex-launch:v1').digest('hex')
}
