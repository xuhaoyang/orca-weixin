import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { WeixinBridgeService, type WeixinBridgeOptions } from './bridge'
import type { AccountSummary, WeixinSnapshot } from './protocol'
import { StateStore } from './state'

let shutdown: (() => Promise<void>) | undefined
let testOverrides: Partial<WeixinBridgeOptions> | null = null
export function __setBridgeTestOptions(opts: Partial<WeixinBridgeOptions> | null): void {
  testOverrides = opts
}

export default function activate(orca: OrcaWorkerApi): void {
  const root = new StateStore(testOverrides?.stateDir)
  const accounts = root.filePath('accounts')
  const bridges = new Map<string, WeixinBridgeService>()
  const queues = new Map<string, Promise<unknown>>()
  const tokens = new Map<string, string>()
  let listVersion: string = randomUUID()
  const workerId = randomUUID()
  let sequence = 0
  let selected = root.readJson('selection.json', { slot: 'default' }).slot
  function select(slot: string) {
    root.writeJsonSecure('selection.json', { slot })
    selected = slot
  }
  const summaries = (): AccountSummary[] =>
    Array.from(bridges, ([slot, bridge]) => {
      const { botId, config, connectionState } = bridge.getSnapshot()
      return { slot, botId, bot: config.defaultBot, connectionState }
    })
  function status() {
    const rows = summaries()
    const live = rows.filter((row) => row.connectionState === 'connected').length
    const text = `WeChat ${live}/${rows.length}`
    void orca.host
      .call('statusBar.update', {
        id: 'weixin-status',
        text,
        tone: live ? 'success' : 'neutral',
        tooltip: rows
          .map((row) => `${row.botId || '未绑定'} → ${row.bot || '未选择'} · ${row.connectionState}`)
          .join('\n')
      })
      .catch(() => {})
    return text
  }
  function view(slot: string, snapshot: WeixinSnapshot): WeixinSnapshot {
    const removeToken = bridges.get(slot)?.canArchive() ? tokens.get(slot) : undefined
    return {
      ...snapshot,
      slot,
      accounts: summaries(),
      listVersion,
      workerId,
      sequence: ++sequence,
      ...(removeToken ? { removeToken } : {})
    }
  }
  function publish(snapshot: WeixinSnapshot) {
    orca.panels.post('weixin.state', snapshot)
    status()
    return snapshot
  }
  function register(slot: string, bot = '') {
    const stateDir = slot === 'default' ? root.dir : path.join(accounts, slot)
    const bridge = new WeixinBridgeService({
      ...testOverrides,
      stateDir,
      slot,
      duplicate: (candidate) =>
        Array.from(bridges).some(([key, other]) => {
          const saved = other.store.getAccount()
          return (
            key !== slot &&
            (saved?.accountId === candidate.accountId ||
              saved?.ownerUserId === candidate.ownerUserId ||
              saved?.botToken === candidate.botToken)
          )
        }),
      onStateChange(snapshot) {
        if (bridges.get(slot) !== bridge) return
        tokens.set(slot, randomUUID())
        publish(view(slot, snapshot))
        testOverrides?.onStateChange?.(snapshot)
      },
      onNotify(title, body) {
        void orca.host.call('notifications.show', { title, body }).catch(() => {})
      },
      onLog: (msg) => orca.log(`[${slot}] ${msg}`)
    })
    const cfg = bridge.store.getConfig()
    const target =
      bot || (cfg.routingMode === 'unified' ? cfg.entryBot : '') || cfg.defaultBot || cfg.entryBot
    if (
      !fs.existsSync(bridge.store.filePath('config.json')) ||
      cfg.routingMode !== 'direct' ||
      cfg.entryBot !== target ||
      cfg.defaultBot !== target
    ) {
      bridge.store.saveConfig({ routingMode: 'direct', entryBot: target, defaultBot: target })
    }
    tokens.set(slot, randomUUID())
    bridges.set(slot, bridge)
    return bridge
  }

  // The original directory remains the first slot. Only locally generated IDs become paths.
  register('default')
  if (fs.existsSync(accounts)) {
    for (const dir of fs.readdirSync(accounts, { withFileTypes: true })) {
      if (dir.isDirectory() && /^[a-f0-9-]{36}$/.test(dir.name)) register(dir.name)
    }
  }

  if (!bridges.has(selected)) select('default')

  type Action = (bridge: WeixinBridgeService) => WeixinSnapshot | Promise<WeixinSnapshot>
  function run(input: { slot?: string } | undefined, action: Action) {
    const slot = input?.slot ?? 'default'
    const bridge = bridges.get(slot)
    if (!bridge) throw new Error('未知微信账号')
    const result = Promise.resolve(queues.get(slot)).then(async () => {
      if (bridges.get(slot) !== bridge) throw new Error('账号已移除')
      return view(slot, await action(bridge))
    })
    const clear = () => {
      if (queues.get(slot) === tail) queues.delete(slot)
    }
    const tail = result.then(clear, clear)
    queues.set(slot, tail)
    return result
  }
  function refresh(bridge: WeixinBridgeService) {
    bridge.refreshBots()
    return bridge.getSnapshot()
  }
  orca.panels.handle('weixin.account.add', async (input) => {
    if (input.listVersion !== listVersion) throw new Error('账号列表已变化，请刷新')
    const slot = randomUUID()
    const bridge = register(slot, input.bot)
    listVersion = randomUUID()
    select(slot)
    return publish(view(slot, refresh(bridge)))
  })
  orca.panels.handle('weixin.account.remove', async ({ slot, token }) => {
    const bridge = bridges.get(slot)
    if (!bridge || !token || tokens.get(slot) !== token || queues.has(slot) || !bridge.canArchive()) {
      throw new Error('账号已变化或仍有任务，请刷新后重试')
    }
    const sameBot = summaries().find(
      (row) => row.slot !== slot && row.bot === bridge.store.getConfig().defaultBot
    )
    const fallback = sameBot?.slot ?? 'default'
    // No await between the final check, atomic move and registry removal.
    const archive = root.filePath('removed-accounts')
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 })
    if (!fs.lstatSync(archive).isDirectory()) throw new Error('归档目录异常')
    fs.renameSync(bridge.store.dir, path.join(archive, slot + '-' + randomUUID()))
    bridges.delete(slot)
    tokens.delete(slot)
    listVersion = randomUUID()
    if (selected === slot) select(fallback)
    return publish({ ...view(fallback, refresh(bridges.get(fallback)!)), removedSlot: slot })
  })
  orca.panels.handle('weixin.snapshot', async (input) => {
    const slot = input?.restore ? selected : (input?.slot ?? 'default')
    return run({ slot }, (b) => {
      if (input?.select) select(slot)
      return refresh(b)
    })
  })
  orca.panels.handle('weixin.bots.refresh', async (input) => run(input, refresh))
  orca.panels.handle('weixin.qr.generate', async (input) => run(input, (b) => b.generateQr()))
  orca.panels.handle('weixin.qr.verify', async (input) =>
    run(input, (b) => b.submitVerifyCode(input.code))
  )
  orca.panels.handle('weixin.qr.cancel', async (input) => run(input, (b) => b.cancelQr()))
  orca.panels.handle('weixin.daemon.start', async (input) => run(input, (b) => b.start()))
  orca.panels.handle('weixin.daemon.stop', async (input) => run(input, (b) => b.stop()))
  orca.panels.handle('weixin.daemon.restart', async (input) => run(input, (b) => b.restart()))
  orca.panels.handle('weixin.account.logout', async (input) => run(input, (b) => b.logout()))
  orca.panels.handle('weixin.activity.clear', async (input) => run(input, (b) => b.clearActivity()))
  orca.panels.handle('weixin.config.update', async (input) =>
    run(input, (b) => {
      const bot = input.defaultBot ?? input.entryBot
      if (bot !== undefined && !b.refreshBots().some((candidate) => candidate.name === bot)) {
        throw new Error('请选择有效的本地 Bot')
      }
      return b.updateConfig({
        ...(bot ? { defaultBot: bot, entryBot: bot } : {}),
        ...(typeof input.autoStart === 'boolean' ? { autoStart: input.autoStart } : {})
      })
    })
  )
  orca.panels.handle('weixin.pending', async (input) => {
    const b = bridges.get(input?.slot ?? 'default')
    if (!b) throw new Error('未知微信账号')
    return { pending: b.getPendingRequests(), pendingReqsFile: b.store.filePath('pending-reqs.json') }
  })
  orca.panels.handle('weixin.daemon.drain', async (input) => {
    let remainingPending: ReturnType<WeixinBridgeService['getPendingRequests']> = []
    let pendingReqsFile = ''
    const snapshot = await run(input, async (b) => {
      const result = await b.drain({ timeoutMs: input?.timeoutMs })
      remainingPending = result.remainingPending
      pendingReqsFile = result.pendingReqsFile
      return result.snapshot
    })
    return { snapshot, remainingPending, pendingReqsFile }
  })
  async function all(action: Action) {
    await Promise.all(Array.from(bridges.keys(), (slot) => run({ slot }, action)))
    return status()
  }
  orca.commands.register('weixin.status', async () => status())
  orca.commands.register('weixin.start', () =>
    all((b) => (b.getSnapshot().bound ? b.start() : b.getSnapshot()))
  )
  orca.commands.register('weixin.stop', () => all((b) => b.stop()))
  orca.commands.register('weixin.drain', () =>
    all(async (b) => (await b.drain({ timeoutMs: 15000 })).snapshot)
  )
  shutdown = async () => {
    await Promise.all(queues.values())
    await Promise.all(Array.from(bridges.values(), (b) => b.dispose()))
  }
  status()
  for (const [slot, b] of bridges) {
    if (b.store.getConfig().autoStart && b.store.getAccount()?.botToken) {
      void run({ slot }, (bridge) => bridge.start()).catch((err) => orca.log(String(err)))
    }
  }
}

export async function deactivate(): Promise<void> {
  await shutdown?.()
  shutdown = undefined
}
