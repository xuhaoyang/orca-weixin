import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { WeixinSnapshot } from './protocol'

let view: TestPanel | undefined

afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function baseSnapshot(overrides: Partial<WeixinSnapshot> = {}): WeixinSnapshot {
  return {
    connectionState: 'unbound',
    bound: false,
    running: false,
    botId: null,
    maskedOwnerUserId: null,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    savedAt: null,
    lastError: null,
    stateDir: '~/.orca-weixin',
    qr: {
      active: false,
      status: 'idle',
      message: '',
      qrcodeUrl: '',
      imagePath: '',
      unicodeQr: '',
      svgQr: '',
      startedAt: 0,
      needsVerifyCode: false,
      verifyError: null
    },
    config: {
      routingMode: 'unified',
      entryBot: 'WeChat-Bot',
      defaultBot: 'WeChat-Bot',
      autoStart: false
    },
    bots: [
      { id: 'b1', name: 'WeChat-Bot', agent: 'claude' },
      { id: 'b2', name: 'Codex', agent: 'codex' },
      { id: 'b3', name: 'Grok', agent: 'grok' }
    ],
    activity: [],
    ...overrides
  }
}

test('panel drives QR generation, verify code submission, and live scan state updates', async () => {
  let state = baseSnapshot()
  let submittedCode = ''

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.qr.generate': () => {
        state = baseSnapshot({
          connectionState: 'qr_waiting',
          qr: {
            active: true,
            status: 'wait',
            message: '请使用手机微信扫描上方二维码',
            qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
            imagePath: 'assets/qr-demo.png',
            unicodeQr: '██▀▀██',
            svgQr: '<svg></svg>',
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
        })
        return state
      },
      'weixin.qr.verify': ({ code }) => {
        submittedCode = code
        state = baseSnapshot({
          connectionState: 'connected',
          bound: true,
          running: true,
          botId: 'bot_live_99',
          maskedOwnerUserId: 'wxid***123@im.wechat'
        })
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '未绑定微信' }))

  await view.press({ text: '生成微信扫码二维码' })
  assert.ok(view.find({ text: '等待扫码确认' }))
  assert.ok(view.find({ type: 'Image' }))

  // Worker pushes need_verifycode event
  await view.post(
    'weixin.state',
    baseSnapshot({
      connectionState: 'qr_verify_code',
      qr: {
        active: true,
        status: 'need_verifycode',
        message: '请在下方输入手机微信上显示的配对数字',
        qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
        imagePath: 'assets/qr-demo.png',
        unicodeQr: '██▀▀██',
        svgQr: '<svg></svg>',
        startedAt: Date.now(),
        needsVerifyCode: true,
        verifyError: null
      }
    })
  )

  await view.type({ label: '手机微信配对验证码' }, '5678')
  await view.press({ text: '提交验证码' })

  assert.equal(submittedCode, '5678')
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('panel picks bots, clears activity, and confirms logout', async () => {
  let state = baseSnapshot({
    connectionState: 'connected',
    bound: true,
    running: true,
    botId: 'bot_123',
    maskedOwnerUserId: 'wxid***789@im.wechat',
    activity: [
      {
        id: 'a1',
        timestamp: Date.now() - 5000,
        direction: 'inbound',
        botName: 'Codex',
        snippet: '@codex 运行测试',
        status: 'ok'
      }
    ]
  })
  const configCalls: unknown[] = []
  let loggedOut = false

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.config.update': (input) => {
        configCalls.push(input)
        state = {
          ...state,
          config: { ...state.config, ...input }
        }
        return state
      },
      'weixin.activity.clear': () => {
        state = { ...state, activity: [] }
        return state
      },
      'weixin.account.logout': () => {
        loggedOut = true
        state = baseSnapshot()
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.ok(view.find({ text: /1 条记录/ }))

  // Switch routing mode to direct and pick default reply bot
  await view.select({ label: '绑定 Bot' }, 'Codex')
  assert.equal(state.config.defaultBot, 'Codex')

  // Clear activity log
  await view.press({ text: '清空记录' })
  assert.equal(state.activity.length, 0)
  assert.ok(view.find({ type: 'EmptyState' }))

  // Two-step logout confirmation
  await view.press({ text: '退出绑定' })
  assert.ok(view.find({ text: '确认退出绑定' }))
  await view.press({ text: '确认退出绑定' })
  assert.equal(loggedOut, true)
  assert.ok(view.find({ text: '未绑定微信' }))

  assert.ok(configCalls.length >= 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('bot filter, account creation and background events preserve the selected account', async () => {
  const first = baseSnapshot({
    slot: 'default',
    accounts: [
      { slot: 'default', bot: 'Codex', botId: 'wxA', connectionState: 'connected' },
      { slot: 'second', bot: 'Grok', botId: 'wxB', connectionState: 'stopped' }
    ]
  })
  let captured = ''
  const host = mockHost({
    requests: {
      'weixin.snapshot': (input) =>
        input?.slot === 'second' ? { ...first, slot: 'second', botId: 'wxB' } : first,
      'weixin.account.add': (input) => {
        captured = input.bot || ''
        return { ...first, slot: 'third' }
      },
      'weixin.qr.generate': (input) => {
        captured = input.slot || ''
        return { ...first, slot: 'third' }
      }
    }
  })
  view = await mount(panelModule, { host })
  await view.select({ label: '按绑定 Bot 筛选' }, 'Grok')
  assert.ok(view.find({ text: /当前账号 · wxB/ }))
  await view.press({ text: '添加微信账号' })
  assert.equal(captured, 'Grok')
  await view.post('weixin.state', first)
  await view.press({ text: '生成微信扫码二维码' })
  assert.equal(captured, 'third')
  assert.deepEqual(view.errors, [])
})

test('empty account deletion requires confirmation and moves selection, ignoring stale events', async () => {
  let count = 0
  const first = baseSnapshot({
    slot: 'first',
    removeToken: 'once',
    sequence: 1,
    listVersion: 'one',
    accounts: [{ slot: 'first', botId: null, bot: 'Codex', connectionState: 'unbound' }]
  })
  const host = mockHost({
    requests: {
      'weixin.snapshot': () => first,
      'weixin.account.remove': (input) => {
        assert.deepEqual(input, { slot: 'first', token: 'once' })
        count++
        return baseSnapshot({ slot: 'default', sequence: 2, accounts: [] })
      }
    }
  })
  view = await mount(panelModule, { host })
  await view.press({ text: '添加微信账号' })
  assert.ok(view.find({ text: '继续添加' }))
  await view.press({ text: '取消添加' })
  await view.press({ text: '删除空账号' })
  await view.press({ text: '取消删除' })
  assert.equal(count, 0)
  await view.press({ text: '删除空账号' })
  await view.press({ text: '确认删除空账号' })
  assert.equal(count, 1)
  await view.post('weixin.state', first)
  assert.ok(view.find({ text: /当前账号 · 主账号/ }))
  assert.deepEqual(view.errors, [])
})

test('adding under All Bots omits bot at the JSON request boundary', async () => {
  let request: unknown
  const initial = baseSnapshot({ slot: 'default', listVersion: 'v1' })
  const host = mockHost({
    requests: {
      'weixin.snapshot': () => initial,
      'weixin.account.add': (input) => {
        request = input
        return { ...initial, slot: 'extra', listVersion: 'v2' }
      }
    }
  })
  view = await mount(panelModule, { host })
  await view.press({ text: '添加微信账号' })
  assert.deepEqual(request, { listVersion: 'v1' })
  assert.ok(view.find({ text: /当前账号 · extra/ }))
  assert.deepEqual(view.errors, [])
})

test('initial empty binding renders a nonempty placeholder and permits choosing a bot', async () => {
  const initial = baseSnapshot({
    slot: 'default',
    config: { routingMode: 'direct', entryBot: '', defaultBot: '', autoStart: true }
  })
  let chosen = ''
  const host = mockHost({
    requests: {
      'weixin.snapshot': () => initial,
      'weixin.config.update': (input) => {
        chosen = input.defaultBot || ''
        return { ...initial, config: { ...initial.config, defaultBot: chosen } }
      }
    }
  })
  view = await mount(panelModule, { host })
  const select = view.find({ label: '绑定 Bot' })
  assert.ok(select?.props.value)
  const options = select.props.options as { value: string }[]
  assert.ok(options.every(option => option.value))
  assert.ok(view.find({ text: '生成微信扫码二维码' })?.disabled)
  await view.select(select, 'Codex')
  assert.equal(chosen, 'Codex')
  assert.equal(view.find({ text: '生成微信扫码二维码' })?.disabled, false)
  assert.deepEqual(view.errors, [])
})
