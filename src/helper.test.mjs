import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

test('CLI rejects implicit destination, stale session, and non-owner before sending', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-helper-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(dir, 'account.json'),
    JSON.stringify({
      accountId: 'test',
      ownerUserId: 'owner',
      session: 'current',
      botToken: 'mock',
      baseUrl: 'https://example.invalid'
    })
  )
  const cli = fileURLToPath(new URL('../bin/orca-weixin.mjs', import.meta.url))
  for (const args of [
    [],
    ['--slot', 'default', '--session', 'old'],
    ['--slot', 'default', '--session', 'current', '--to', 'other']
  ]) {
    const result = spawnSync(process.execPath, [cli, 'send', ...args], {
      encoding: 'utf8',
      env: { ...process.env, ORCA_WEIXIN_STATE_DIR: dir }
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Missing or stale|Owner mismatch/)
  }
})
