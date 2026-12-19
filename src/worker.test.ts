import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchLike } from './ilink'
import * as main from './worker'

let tmpDir: string | null = null

afterEach(() => {
  main.__setBridgeTestOptions(null)
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = null
  }
})

function makeMockOrca() {
  return (args: string[]) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({
        result: {
          bots: [
            { id: 'b1', name: 'WeChat-Bot', agent: 'claude' },
            { id: 'b2', name: 'Codex', agent: 'codex' },
            { id: 'b3', name: 'Grok', agent: 'grok' }
          ]
        }
      })
    }
    if (args[0] === 'orchestration' && args[1] === 'check') {
      return JSON.stringify({ result: { messages: [] } })
    }
    return JSON.stringify({ result: { messageId: 'msg_test_1' } })
  }
}

test('worker answers snapshot, config updates, QR generation with verify code, and logout cleanly', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-worker-'))
  const stateDir = path.join(tmpDir, 'state')
  const assetsDir = path.join(tmpDir, 'assets')

  let pollStep = 0
  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input)
    if (url.includes('ilink/bot/get_bot_qrcode')) {
      return new Response(
        JSON.stringify({
          qrcode: 'qr_token_123',
          qrcode_img_content: 'https://liteapp.weixin.qq.com/q/test123'
        }),
        { status: 200 }
      )
    }
    if (url.includes('ilink/bot/get_qrcode_status')) {
      if (url.includes('verify_code=4321')) {
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            ilink_bot_id: 'bot_confirmed_1',
            bot_token: 'tok_live_abc',
            baseurl: 'https://ilinkai.weixin.qq.com',
            ilink_user_id: 'wxid_owner_999@im.wechat'
          }),
          { status: 200 }
        )
      }
      pollStep++
      if (pollStep === 1) {
        return new Response(JSON.stringify({ status: 'need_verifycode' }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: 'wait' }), { status: 200 })
    }
    if (url.includes('ilink/bot/msg/notifystart') || url.includes('ilink/bot/msg/notifystop')) {
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }
    if (url.includes('ilink/bot/getupdates')) {
      return await new Promise<Response>((resolve, reject) => {
        const sig = init?.signal
        if (sig?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          return
        }
        sig?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true }
        )
      })
    }
    return new Response('{}', { status: 200 })
  }

  main.__setBridgeTestOptions({
    stateDir,
    assetsDir,
    fetchFn: mockFetch,
    runOrca: makeMockOrca()
  })

  const host = mockHost({
    settings: {
      routingMode: 'unified',
      entryBot: 'WeChat-Bot',
      defaultBot: 'WeChat-Bot',
      autoStart: false
    }
  })
  const worker = await mountWorker(main, { host })

  try {
    const initial = await worker.request('weixin.snapshot', {})
    assert.equal(initial.bound, false)
    assert.equal(initial.running, false)
    assert.equal(initial.connectionState, 'unbound')
    assert.equal(initial.bots.length, 3)

    // Update routing config
    const updated = await worker.request('weixin.config.update', {
      routingMode: 'direct',
      defaultBot: 'Codex'
    })
    assert.equal(updated.config.routingMode, 'direct')
    assert.equal(updated.config.defaultBot, 'Codex')

    // Start QR login
    const qrSnap = await worker.request('weixin.qr.generate', {})
    assert.equal(qrSnap.qr.active, true)
    assert.ok(qrSnap.qr.imagePath.startsWith('assets/qr-live-'))
    assert.ok(qrSnap.qr.svgQr.startsWith('<svg '))
    assert.ok(fs.existsSync(path.join(stateDir, 'qrcode.png')))

    // Wait briefly for poll loop to hit need_verifycode, then submit verify code
    await new Promise((r) => setTimeout(r, 60))
    await worker.request('weixin.qr.verify', { code: '4321' })

    // Wait briefly for confirmation & auto-start of listener
    await new Promise((r) => setTimeout(r, 80))
    const boundSnap = await worker.request('weixin.snapshot', {})
    assert.equal(boundSnap.bound, true)
    assert.equal(boundSnap.botId, 'bot_confirmed_1')
    assert.equal(boundSnap.maskedOwnerUserId, 'wxid***999@im.wechat')
    assert.equal(boundSnap.running, true)

    // Verify state dir has 0700 and account.json has 0600 permissions
    const dirMode = fs.statSync(stateDir).mode & 0o777
    const accMode = fs.statSync(path.join(stateDir, 'account.json')).mode & 0o777
    assert.equal(dirMode, 0o700)
    assert.equal(accMode, 0o600)

    // Stop and clear activity
    const stopped = await worker.request('weixin.daemon.stop', {})
    assert.equal(stopped.running, false)
    assert.equal(stopped.connectionState, 'stopped')

    const cleared = await worker.request('weixin.activity.clear', {})
    assert.equal(cleared.activity.length, 0)

    // Logout removes local account credentials
    const loggedOut = await worker.request('weixin.account.logout', {})
    assert.equal(loggedOut.bound, false)
    assert.equal(loggedOut.connectionState, 'unbound')
    assert.equal(fs.existsSync(path.join(stateDir, 'account.json')), false)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('concurrent accounts isolate QR, same-bot chats, restart replies and rebinding', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-multi-')))
  const assetsDir = path.join(stateDir, 'assets')
  let qrIndex = 0
  let confirm = false
  let reply = false
  const sent: string[] = []
  const requests: { bot: string; title: string; id: string }[] = []
  const cursors = new Set<string>()
  const incoming = new Set(['1', '2'])
  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 25))
    assert.ok(check())
  }
  main.__setBridgeTestOptions({
    stateDir,
    assetsDir,
    runOrca(args) {
      const arg = (key: string) => args[args.indexOf(key) + 1]
      if (args[1] === 'list' && args[0] === 'terminal')
        return JSON.stringify({ terminals: [{ handle: 'term_mock', title: 'WeChat Bridge' }] })
      if (args[1] === 'chats')
        return JSON.stringify({ chats: requests.map((r) => ({ title: r.title, id: r.id })) })
      if (args[1] === 'send') {
        const body = fs.readFileSync(arg('--body-file'), 'utf8')
        const id = /hello-(\d)/.exec(body)?.[1] || 'intruder'
        requests.push({ bot: arg('--to'), title: arg('--subject'), id })
        return JSON.stringify({ messageId: 'req' + id })
      }
      if (args[1] === 'inbox') {
        return JSON.stringify({
          messages: reply
            ? ['2', '1'].flatMap((id) =>
                ['Grok', 'Codex'].map((from) => ({
                  id: 'reply-' + from + id,
                  body: from + id,
                  payload: { requestId: 'req' + id, botAnswer: { from } }
                }))
              )
            : []
        })
      }
      return makeMockOrca()(args)
    },
    async fetchFn(input, init) {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/get_bot_qrcode'))
        return Response.json({
          qrcode: String(++qrIndex),
          qrcode_img_content: 'https://example.invalid/' + qrIndex
        })
      if (url.pathname.endsWith('/get_qrcode_status')) {
        const n = url.searchParams.get('qrcode')
        return Response.json(
          confirm
            ? {
                status: 'confirmed',
                ilink_bot_id: 'acc' + n,
                bot_token: 'token' + n,
                ilink_user_id: 'user' + n
              }
            : { status: 'wait' }
        )
      }
      const key = new Headers(init?.headers).get('authorization')?.slice(-1) || ''
      if (url.pathname.endsWith('/getupdates')) {
        const buf = JSON.parse(String(init?.body)).get_updates_buf
        if (buf) cursors.add(key + ':' + buf)
        if (!incoming.delete(key)) return Response.json({ msgs: [] })
        return Response.json({
          get_updates_buf: 'cursor' + key,
          msgs: ['stranger', 'user' + key].map((from_user_id, i) => ({
            from_user_id,
            message_id: 'same-' + i,
            message_type: 1,
            context_token: 'ctx' + key,
            item_list: [{ type: 1, text_item: { text: i ? 'hello-' + key : 'forbidden' } }]
          }))
        })
      }
      if (url.pathname.endsWith('/sendmessage')) {
        const { msg } = JSON.parse(String(init?.body))
        sent.push([key, msg.to_user_id, msg.context_token, msg.item_list[0].text_item.text].join(':'))
      }
      return Response.json({ ret: 0 })
    }
  })
  let worker = await mountWorker(main, { host: mockHost() })
  try {
    const second = await worker.request('weixin.account.add', {
      bot: 'Codex',
      listVersion: (await worker.request('weixin.snapshot', {})).listVersion!
    })
    const slots = ['default', second.slot!]
    const codes = await Promise.all(
      slots.map(async (slot) => {
        await worker.request('weixin.config.update', { slot, defaultBot: 'Codex', autoStart: true })
        return worker.request('weixin.qr.generate', { slot })
      })
    )
    assert.notEqual(codes[0].qr.imagePath, codes[1].qr.imagePath)
    for (const code of codes) assert.ok(fs.existsSync(path.join(stateDir, code.qr.imagePath)))
    confirm = true
    await until(() => requests.length >= 2)
    assert.deepEqual(requests.map((r) => r.id).sort(), ['1', '2'])
    assert.ok(requests.every((r) => r.bot === 'bot:Codex' && r.title.startsWith('微信 ClawBot · ')))
    assert.notEqual(requests[0].title, requests[1].title)
    await worker.request('weixin.config.update', { slot: second.slot, defaultBot: 'Grok' })
    await worker.deactivate()
    cursors.clear()
    reply = true
    worker = await mountWorker(main, { host: mockHost() })
    await until(() => sent.length >= 2 && cursors.size >= 2)
    assert.deepEqual([...cursors].sort(), ['1:cursor1', '2:cursor2'])
    assert.deepEqual(sent.sort(), ['1:user1:ctx1:Codex1', '2:user2:ctx2:【Codex】\nCodex2'])
    const other = await worker.request('weixin.snapshot', { slot: second.slot })
    assert.equal(other.config.defaultBot, 'Grok')
    incoming.add('2')
    await until(() => requests.length >= 3)
    assert.equal(requests[2].bot, 'bot:Grok')
    await worker.request('weixin.account.logout', { slot: 'default' })
    assert.equal((await worker.request('weixin.snapshot', { slot: second.slot })).running, true)
  } finally {
    await worker.deactivate()
  }
})

test('legacy owner is never trusted and incomplete scans cannot claim a slot', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-legacy-')))
  fs.writeFileSync(
    path.join(stateDir, 'account.json'),
    JSON.stringify({ accountId: 'old', botToken: 'old', ownerUserId: 'first-sender' })
  )
  fs.writeFileSync(
    path.join(stateDir, 'config.json'),
    JSON.stringify({ entryBot: 'Codex', defaultBot: 'Grok', autoStart: true })
  )
  let calls = 0
  main.__setBridgeTestOptions({
    stateDir,
    assetsDir: path.join(stateDir, 'assets'),
    runOrca: makeMockOrca(),
    async fetchFn(url) {
      if (String(url).includes('get_bot_qrcode'))
        return Response.json({ qrcode: 'q', qrcode_img_content: 'https://example.invalid/test' })
      if (String(url).includes('get_qrcode_status'))
        return Response.json({ status: 'confirmed', ilink_bot_id: 'fake', bot_token: 'fake' })
      calls++
      return Response.json({})
    }
  })
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    const old = await worker.request('weixin.daemon.start', {})
    assert.equal(old.running, false)
    assert.equal(old.config.defaultBot, 'Codex')
    await worker.request('weixin.qr.generate', {})
    await new Promise((r) => setTimeout(r, 50))
    const refused = await worker.request('weixin.snapshot', {})
    assert.ok(refused.lastError?.includes('拒绝'))
    assert.equal(refused.botId, 'old')
    assert.equal(calls, 0)
  } finally {
    await worker.deactivate()
  }
})

test('simultaneous duplicate scans admit only one owner and logout rotates the session', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-duplicate-')))
  let qr = 0
  main.__setBridgeTestOptions({
    stateDir,
    assetsDir: path.join(stateDir, 'assets'),
    runOrca: makeMockOrca(),
    async fetchFn(input) {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/get_bot_qrcode')) {
        return Response.json({
          qrcode: String(++qr),
          qrcode_img_content: 'https://example.invalid/' + qr
        })
      }
      if (url.pathname.endsWith('/get_qrcode_status')) {
        const id = url.searchParams.get('qrcode')
        return Response.json({
          status: 'confirmed',
          ilink_bot_id: 'id' + id,
          bot_token: 'token' + id,
          ilink_user_id: 'same-owner'
        })
      }
      return Response.json({ ret: 0, msgs: [] })
    }
  })
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    const added = await worker.request('weixin.account.add', {
      bot: 'Codex',
      listVersion: (await worker.request('weixin.snapshot', {})).listVersion!
    })
    await worker.request('weixin.config.update', { defaultBot: 'Codex' })
    const slots = ['default', added.slot!]
    await Promise.all(slots.map((slot) => worker.request('weixin.qr.generate', { slot })))
    await new Promise((r) => setTimeout(r, 60))
    const snapshots = await Promise.all(slots.map((slot) => worker.request('weixin.snapshot', { slot })))
    assert.equal(snapshots.filter((s) => s.running).length, 1)
    assert.equal(snapshots.filter((s) => !s.bound && s.lastError?.includes('已绑定其他账号')).length, 1)
    const winner = snapshots.find((s) => s.running)!
    const session = () =>
      JSON.parse(fs.readFileSync(path.join(winner.stateDir, 'account.json'), 'utf8')).session
    const original = session()
    await worker.request('weixin.account.logout', { slot: winner.slot })
    await worker.request('weixin.qr.generate', { slot: winner.slot })
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(original && session() && session() !== original)
  } finally {
    await worker.deactivate()
  }
})

test('concurrent add and archive use single-use revisions and persist selection across restart', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-archive-')))
  main.__setBridgeTestOptions({
    stateDir,
    runOrca: makeMockOrca(),
    fetchFn: async () => Response.json({})
  })
  let worker = await mountWorker(main, { host: mockHost() })
  try {
    const initial = await worker.request('weixin.snapshot', {})
    const add = () =>
      worker.request('weixin.account.add', { bot: 'Codex', listVersion: initial.listVersion! })
    const added = await Promise.allSettled([add(), add()])
    assert.equal(added.filter((r) => r.status === 'fulfilled').length, 1)
    const first = await worker.request('weixin.snapshot', { restore: true })
    assert.equal(first.accounts?.length, 2)
    assert.ok(first.removeToken)
    const second = await worker.request('weixin.account.add', {
      bot: 'Codex',
      listVersion: first.listVersion!
    })
    assert.equal(second.accounts?.length, 3)
    assert.notEqual(first.slot, second.slot)
    const slot = second.slot!
    const remove = (token: string) => worker.request('weixin.account.remove', { slot, token })
    await worker.request('weixin.config.update', { slot, autoStart: true })
    await assert.rejects(remove(second.removeToken!))
    const ready = await worker.request('weixin.snapshot', { slot })
    const attempts = await Promise.allSettled([remove(ready.removeToken!), remove(ready.removeToken!)])
    assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
    await assert.rejects(worker.request('weixin.config.update', { slot, autoStart: false }))
    assert.equal(fs.existsSync(second.stateDir), false)
    const archive = path.join(stateDir, 'removed-accounts')
    const dirs = fs.readdirSync(archive)
    assert.equal(dirs.length, 1)
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(archive, dirs[0], 'config.json'), 'utf8')).autoStart,
      true
    )
    await worker.deactivate()
    worker = await mountWorker(main, { host: mockHost() })
    const restored = await worker.request('weixin.snapshot', { restore: true })
    assert.equal(restored.slot, first.slot)
    assert.equal(restored.accounts?.length, 2)
    await assert.rejects(
      worker.request('weixin.account.remove', { slot: 'default', token: first.removeToken! })
    )
    await assert.rejects(
      worker.request('weixin.account.remove', { slot: first.slot!, token: first.removeToken! })
    )
  } finally {
    await worker.deactivate()
  }
})

test('archive refuses active operations, QR, malformed credentials, pending work and attachments', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-guard-')))
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  main.__setBridgeTestOptions({
    stateDir,
    assetsDir: path.join(stateDir, 'assets'),
    runOrca: makeMockOrca(),
    async fetchFn(input) {
      if (String(input).includes('get_bot_qrcode')) {
        await wait
        return Response.json({ qrcode: 'test', qrcode_img_content: 'https://example.invalid/test' })
      }
      return Response.json({ status: 'wait' })
    }
  })
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    const { listVersion } = await worker.request('weixin.snapshot', {})
    const item = await worker.request('weixin.account.add', { listVersion: listVersion! })
    const slot = item.slot!
    const remove = () => worker.request('weixin.account.remove', { slot, token: item.removeToken! })
    for (const name of ['pending-reqs.json', 'account.json', 'inbound/file', 'sync-buf.json']) {
      const file = path.join(item.stateDir, name)
      fs.writeFileSync(file, 'invalid')
      await assert.rejects(remove())
      assert.ok(fs.existsSync(file))
      fs.unlinkSync(file)
    }
    const generating = worker.request('weixin.qr.generate', { slot })
    await assert.rejects(remove())
    release()
    assert.equal((await generating).removeToken, undefined)
    await assert.rejects(remove())
    const cancelled = await worker.request('weixin.qr.cancel', { slot })
    assert.ok(cancelled.removeToken)
    await assert.rejects(remove())
  } finally {
    release()
    await worker.deactivate()
  }
})

test('snapshot replies and panel events survive strict JSON transport with or without a remove token', async () => {
  const stateDir = (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-json-')))
  main.__setBridgeTestOptions({
    stateDir,
    runOrca: makeMockOrca(),
    fetchFn: async () => Response.json({})
  })
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    const initial = await worker.request('weixin.snapshot', { restore: true })
    assert.equal(Object.hasOwn(initial, 'removeToken'), false)
    const extra = await worker.request('weixin.account.add', { listVersion: initial.listVersion! })
    assert.ok(extra.removeToken)
    const restored = await worker.request('weixin.account.remove', {
      slot: extra.slot!,
      token: extra.removeToken
    })
    assert.equal(restored.slot, 'default')
    assert.equal(Object.hasOwn(restored, 'removeToken'), false)
    assert.equal(worker.posts.length, 2)
    for (const value of [initial, extra, restored, ...worker.posts.map((post) => post.payload)]) {
      // JSON.stringify alone silently discards undefined properties rejected by Orca.
      assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
    }
  } finally {
    await worker.deactivate()
  }
})
