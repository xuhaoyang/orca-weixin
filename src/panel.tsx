import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  files,
  Heading,
  IconButton,
  Image,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import type { ActivityEntry, ConnectionState, WeixinSnapshot } from './protocol'

const snapshotAtom = atom<WeixinSnapshot | null>(null)
const filterAtom = atom('botFilter', '*')
const confirmRemoveAtom = atom<string | null>(null)
const confirmAddAtom = atom<string | null>(null)

function accept(next: WeixinSnapshot, event = false) {
  const current = read(snapshotAtom)
  if (current?.workerId === next.workerId && (current?.sequence ?? 0) > (next.sequence ?? 0)) return
  if (event && current && current.slot !== next.slot && next.removedSlot !== current.slot) {
    set(snapshotAtom, { ...current, accounts: next.accounts, listVersion: next.listVersion })
    return
  }
  if (current?.slot !== next.slot) {
    set(verifyCodeAtom, '')
    set(confirmLogoutAtom, false)
    set(confirmRemoveAtom, null)
    set(confirmAddAtom, null)
    if (next.removedSlot && read(filterAtom) !== next.config.defaultBot) set(filterAtom, '*')
  }
  set(snapshotAtom, next)
}

const busyActionAtom = atom<string | null>(null)
const panelErrorAtom = atom<string | null>(null)
const verifyCodeAtom = atom('verifyCode', '')
const confirmLogoutAtom = atom('confirmLogout', false)

async function runAction(actionName: string, fn: () => Promise<WeixinSnapshot>): Promise<void> {
  if (read(busyActionAtom)) return
  set(confirmRemoveAtom, null)
  set(confirmAddAtom, null)
  set(busyActionAtom, actionName)
  set(panelErrorAtom, null)
  try {
    const next = await fn()
    accept(next)
  } catch (err) {
    set(panelErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function statusBadgeMeta(state: ConnectionState): { label: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { label: '已连接 · 监听中', tone: 'success' }
    case 'stopped':
      return { label: '已绑定 · 已停止', tone: 'warning' }
    case 'qr_waiting':
      return { label: '等待扫码确认', tone: 'accent' }
    case 'qr_scanned':
      return { label: '已扫码 · 请确认', tone: 'accent' }
    case 'qr_verify_code':
      return { label: '需要配对验证码', tone: 'warning' }
    case 'token_expired':
      return { label: '登录已过期', tone: 'danger' }
    case 'error':
      return { label: '连接异常', tone: 'danger' }
    case 'unbound':
    default:
      return { label: '未绑定微信', tone: 'neutral' }
  }
}

function qrStepTone(status: WeixinSnapshot['qr']['status']): Tone {
  if (status === 'scaned' || status === 'scaned_but_redirect') return 'success'
  if (status === 'need_verifycode' || status === 'expired') return 'warning'
  if (status === 'error') return 'danger'
  return 'accent'
}

function qrStepTitle(status: WeixinSnapshot['qr']['status']): string {
  switch (status) {
    case 'scaned':
    case 'scaned_but_redirect':
      return '已扫码，请在手机点确认'
    case 'need_verifycode':
      return '请输入微信配对验证码'
    case 'confirmed':
      return '已连接'
    case 'expired':
      return '二维码已过期'
    case 'error':
      return '登录异常'
    case 'wait':
    default:
      return '等待微信扫码'
  }
}

function activityIcon(dir: ActivityEntry['direction']): IconName {
  if (dir === 'inbound') return 'download'
  if (dir === 'outbound') return 'upload'
  return 'activity'
}

function activityDirectionLabel(dir: ActivityEntry['direction']): string {
  if (dir === 'inbound') return '微信 → Orca'
  if (dir === 'outbound') return 'Orca → 微信'
  return '系统'
}

function activityStatusBadge(status: ActivityEntry['status']): { label: string; tone: Tone } {
  if (status === 'error') return { label: '失败', tone: 'danger' }
  if (status === 'pending') return { label: '进行中', tone: 'accent' }
  return { label: '成功', tone: 'success' }
}

function buildBotOptions(snap: WeixinSnapshot, current: string): { value: string; label: string }[] {
  const seen = new Set<string>()
  const options: { value: string; label: string }[] = []
  for (const bot of snap.bots) {
    if (seen.has(bot.name)) continue
    seen.add(bot.name)
    options.push({ value: bot.name, label: `${bot.name} (${bot.agent})` })
  }
  if (current && !seen.has(current)) {
    options.unshift({ value: current, label: current })
  }
  if (options.length === 0) {
    options.push({ value: 'WeChat-Bot', label: 'WeChat-Bot' })
  }
  return options
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('weixin.state', (next) => {
      accept(next, true)
      if (read(snapshotAtom)?.slot !== next.slot) return
      if (!next.qr.needsVerifyCode) {
        set(verifyCodeAtom, '')
      }
      if (!next.bound) {
        set(confirmLogoutAtom, false)
      }
    })
  )
  void plugin
    .request('weixin.snapshot', { restore: true })
    .then((snap) => accept(snap))
    .catch((err) => set(panelErrorAtom, err instanceof Error ? err.message : String(err)))
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const busy = read(busyActionAtom)
  const panelError = read(panelErrorAtom)
  const verifyCode = read(verifyCodeAtom)
  const confirmingLogout = read(confirmLogoutAtom)

  if (!snap) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>WeChat ClawBot</Heading>
          <Badge tone="neutral">加载中</Badge>
        </Row>
        {panelError ? (
          <Callout tone="danger" title="初始化失败" icon="error">
            <Text size="sm">{panelError}</Text>
          </Callout>
        ) : (
          <Row gap="sm" align="center">
            <Spinner label="正在加载微信桥接状态" labelHidden />
            <Text muted size="sm">
              正在读取本地 iLink 状态...
            </Text>
          </Row>
        )}
      </Stack>
    )
  }

  const slot = snap.slot || 'default'
  const filter = read(filterAtom)
  const rows = snap.accounts || []
  const visible = rows.filter((row) => filter === '*' || row.bot === filter)
  const removing = !!snap.removeToken && read(confirmRemoveAtom) === snap.removeToken
  const adding = !!snap.listVersion && read(confirmAddAtom) === snap.listVersion
  const selectAccount = (id?: string) => {
    if (
      !id &&
      !adding &&
      rows.some((row) => row.slot !== 'default' && !row.botId && (filter === '*' || row.bot === filter))
    ) {
      set(confirmAddAtom, snap.listVersion || null)
      return
    }
    set(confirmLogoutAtom, false)
    set(verifyCodeAtom, '')
    void runAction('select', () =>
      id
        ? plugin.request('weixin.snapshot', { slot: id, select: true })
        : plugin.request('weixin.account.add', {
            listVersion: snap.listVersion || '',
            ...(filter === '*' ? {} : { bot: filter })
          })
    )
  }
  const badge = statusBadgeMeta(snap.connectionState)
  const isBusy = busy !== null
  const defaultBotOptions = buildBotOptions(snap, snap.config.defaultBot)

  const handleGenerateQr = () => {
    set(confirmLogoutAtom, false)
    void runAction('qr', () => plugin.request('weixin.qr.generate', { slot }))
  }

  const handleVerifySubmit = (value?: string) => {
    const code = (value ?? read(verifyCodeAtom)).trim()
    if (!code) return
    void runAction('verify', async () => {
      const next = await plugin.request('weixin.qr.verify', { slot, code })
      set(verifyCodeAtom, '')
      return next
    })
  }

  const handleCancelQr = () => {
    void runAction('cancelQr', () => plugin.request('weixin.qr.cancel', { slot }))
  }

  const handleStart = () => {
    void runAction('start', () => plugin.request('weixin.daemon.start', { slot }))
  }

  const handleStop = () => {
    void runAction('stop', () => plugin.request('weixin.daemon.stop', { slot }))
  }

  const handleRestart = () => {
    void runAction('restart', () => plugin.request('weixin.daemon.restart', { slot }))
  }

  const handleLogout = () => {
    set(confirmLogoutAtom, false)
    void runAction('logout', () => plugin.request('weixin.account.logout', { slot }))
  }

  const handleRefreshBots = () => {
    void runAction('bots', () => plugin.request('weixin.bots.refresh', { slot }))
  }

  const handleDefaultBotChange = (defaultBot: string) => {
    set(filterAtom, '*')
    void runAction('config', () => plugin.request('weixin.config.update', { slot, defaultBot }))
  }

  const handleAutoStartChange = (autoStart: boolean) => {
    void runAction('config', () => plugin.request('weixin.config.update', { slot, autoStart }))
  }

  const handleClearActivity = () => {
    void runAction('clearActivity', () => plugin.request('weixin.activity.clear', { slot }))
  }

  const handleSaveQrSvg = () => {
    if (!snap.qr.svgQr) return
    void files.saveAs({
      suggestedName: 'wechat-clawbot-qrcode.svg',
      mimeType: 'image/svg+xml',
      data: snap.qr.svgQr
    })
  }

  return (
    <Stack gap="md">
      {/* Header */}
      <Row justify="between" align="center" wrap>
        <Stack gap="none">
          <Heading level={2}>WeChat ClawBot</Heading>
          <Text muted size="xs">
            直连官方腾讯 iLink 协议 · 无云端中转
          </Text>
        </Stack>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </Row>

      {(panelError || snap.lastError) && (
        <Callout tone="danger" title="桥接提示" icon="warning">
          <Text size="sm">{panelError || snap.lastError}</Text>
        </Callout>
      )}

      <Card title="微信账号">
        <Stack gap="sm">
          <Select
            label="按绑定 Bot 筛选"
            value={filter}
            disabled={isBusy}
            options={[
              { value: '*', label: '全部 Bot' },
              ...snap.bots.map((b) => ({ value: b.name, label: b.name }))
            ]}
            onChange={(value) => {
              set(confirmAddAtom, null)
              set(confirmRemoveAtom, null)
              set(filterAtom, value)
              const match = rows.find((row) => row.bot === value)
              if (match && match.slot !== slot) selectAccount(match.slot)
            }}
          />
          {visible.map((row) => (
            <Button
              key={row.slot}
              size="sm"
              variant={row.slot === slot ? 'solid' : 'outline'}
              disabled={isBusy || row.slot === slot}
              onPress={() => selectAccount(row.slot)}
            >
              {`${row.botId || (row.slot === 'default' ? '主账号' : row.slot.slice(0, 6))} · ${row.bot || '未选 Bot'} · ${statusBadgeMeta(row.connectionState).label}`}
            </Button>
          ))}
          {!visible.length && (
            <Text muted size="xs">
              此筛选下暂无账号，可添加微信或改绑当前账号。
            </Text>
          )}
          {adding ? (
            <Callout tone="warning" title="已有未绑定账号">
              <Text size="xs">可以直接选择已有空位扫码，也可以继续添加。</Text>
              <Row gap="xs" wrap>
                <Button size="sm" disabled={isBusy} onPress={() => selectAccount()}>
                  继续添加
                </Button>
                <Button size="sm" onPress={() => set(confirmAddAtom, null)}>
                  取消添加
                </Button>
              </Row>
            </Callout>
          ) : (
            <Button icon="add" size="sm" disabled={isBusy} onPress={() => selectAccount()}>
              添加微信账号
            </Button>
          )}
          <Separator />
          <Text size="sm">
            当前账号 · {snap.botId || (slot === 'default' ? '主账号' : slot.slice(0, 8))}
          </Text>
          {snap.removeToken &&
            !snap.bound &&
            !snap.qr.active &&
            slot !== 'default' &&
            (removing ? (
              <Callout tone="warning" title={`删除空账号 ${slot.slice(0, 8)}？`}>
                <Text size="xs">此账号的配置会移入本机归档，其他微信不受影响。</Text>
                <Row gap="xs" wrap>
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={isBusy}
                    onPress={() => {
                      if (
                        read(snapshotAtom)?.removeToken !== snap.removeToken ||
                        read(confirmRemoveAtom) !== snap.removeToken
                      )
                        return
                      void runAction('remove', async () => {
                        const next = await plugin.request('weixin.account.remove', {
                          slot,
                          token: snap.removeToken!
                        })
                        if (filter !== next.config.defaultBot) set(filterAtom, '*')
                        return next
                      })
                    }}
                  >
                    确认删除空账号
                  </Button>
                  <Button size="sm" onPress={() => set(confirmRemoveAtom, null)}>
                    取消删除
                  </Button>
                </Row>
              </Callout>
            ) : (
              <Button
                icon="delete"
                size="sm"
                tone="danger"
                variant="outline"
                disabled={isBusy}
                onPress={() => set(confirmRemoveAtom, snap.removeToken!)}
              >
                删除空账号
              </Button>
            ))}
          <Row justify="between" align="center">
            <Text size="xs" muted>
              每个微信使用独立子会话
            </Text>
            <IconButton
              icon="refresh"
              label="刷新 Orca Bot 列表"
              size="xs"
              variant="ghost"
              disabled={isBusy}
              onPress={handleRefreshBots}
            />
          </Row>
          <Select
            label="绑定 Bot"
            value={snap.config.defaultBot || '*'}
            options={
              snap.config.defaultBot
                ? defaultBotOptions
                : [
                    { value: '*', label: '请选择 Bot', disabled: true },
                    ...snap.bots.map((b) => ({ value: b.name, label: b.name }))
                  ]
            }
            disabled={isBusy}
            onChange={handleDefaultBotChange}
          />
          <Switch
            label="插件启动时自动开始监听"
            checked={snap.config.autoStart}
            disabled={isBusy}
            onChange={handleAutoStartChange}
          />
        </Stack>
      </Card>

      {/* 1. Connection & Daemon Status Card */}
      <Card
        title="连接与监听状态"
        description={
          snap.bound
            ? '仅允许已扫码绑定的微信主人账号收发消息'
            : '点击下方按钮生成二维码，使用手机微信扫码绑定'
        }
      >
        <Stack gap="sm">
          <KeyValue
            label="绑定信息"
            items={[
              {
                label: 'Bot ID',
                value: snap.botId ?? '未绑定',
                code: Boolean(snap.botId),
                tone: snap.bound ? 'neutral' : 'warning'
              },
              {
                label: '主人微信 ID',
                value: snap.maskedOwnerUserId ?? '未锁定',
                code: Boolean(snap.maskedOwnerUserId)
              },
              {
                label: 'iLink 节点',
                value: snap.baseUrl.replace(/^https?:\/\//, ''),
                code: true
              }
            ]}
          />

          <Separator />

          {snap.bound ? (
            <Stack gap="xs">
              <Row gap="xs" wrap>
                {!snap.running ? (
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    icon="play"
                    disabled={isBusy}
                    onPress={handleStart}
                  >
                    启动监听
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    tone="warning"
                    size="sm"
                    icon="stop"
                    disabled={isBusy}
                    onPress={handleStop}
                  >
                    停止监听
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  icon="refresh"
                  disabled={isBusy}
                  onPress={handleRestart}
                >
                  重启
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="link"
                  disabled={isBusy}
                  onPress={handleGenerateQr}
                >
                  重新扫码
                </Button>
                {!confirmingLogout && (
                  <Button
                    variant="ghost"
                    tone="danger"
                    size="sm"
                    icon="delete"
                    disabled={isBusy}
                    onPress={() => set(confirmLogoutAtom, true)}
                  >
                    退出绑定
                  </Button>
                )}
              </Row>

              {confirmingLogout && (
                <Callout tone="danger" title="确认退出微信绑定？" icon="warning">
                  <Stack gap="xs">
                    <Text size="xs">
                      退出后将停止监听并清除本地保存的 Bot Token，下次使用需要重新扫码。
                    </Text>
                    <Row gap="xs">
                      <Button
                        variant="solid"
                        tone="danger"
                        size="xs"
                        disabled={isBusy}
                        onPress={handleLogout}
                      >
                        确认退出绑定
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        onPress={() => set(confirmLogoutAtom, false)}
                      >
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              )}
            </Stack>
          ) : (
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                icon="link"
                disabled={isBusy || !snap.config.defaultBot}
                onPress={handleGenerateQr}
              >
                {snap.qr.active ? '刷新二维码' : '生成微信扫码二维码'}
              </Button>
              {snap.qr.active && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon="close"
                  disabled={isBusy}
                  onPress={handleCancelQr}
                >
                  取消扫码
                </Button>
              )}
            </Row>
          )}
        </Stack>
      </Card>

      {/* 2. QR Code Login Flow Card (shown while QR session is active or expired) */}
      {(snap.qr.active || snap.qr.status === 'expired') && (
        <Card title="微信扫码登录" description="等待微信扫码 → 已扫码，请在手机点确认 → 已连接">
          <Stack gap="sm">
            <Callout tone={qrStepTone(snap.qr.status)} title={qrStepTitle(snap.qr.status)} icon="info">
              <Text size="xs">{snap.qr.message}</Text>
            </Callout>

            {snap.qr.active && snap.qr.imagePath ? (
              <Box padding="sm" radius="md" border background="card" align="center" justify="center">
                <Image
                  src={snap.qr.imagePath}
                  alt="微信 ClawBot 扫码二维码"
                  size="lg"
                  fit="contain"
                  rounded
                />
              </Box>
            ) : null}

            {snap.qr.active && !snap.qr.imagePath && snap.qr.unicodeQr ? (
              <Code block>{snap.qr.unicodeQr}</Code>
            ) : null}

            {snap.qr.needsVerifyCode && (
              <Box padding="sm" radius="md" border="warning" background="muted">
                <Stack gap="xs">
                  <Input
                    label="手机微信配对验证码"
                    placeholder="输入微信上显示的配对数字"
                    value={verifyCode}
                    invalid={Boolean(snap.qr.verifyError)}
                    disabled={isBusy}
                    onChange={(v) => set(verifyCodeAtom, v)}
                    onSubmit={(v) => handleVerifySubmit(v)}
                  />
                  {snap.qr.verifyError && (
                    <Text tone="danger" size="xs">
                      {snap.qr.verifyError}
                    </Text>
                  )}
                  <Row gap="xs">
                    <Button
                      variant="solid"
                      tone="accent"
                      size="sm"
                      icon="check"
                      disabled={isBusy || !verifyCode.trim()}
                      onPress={() => handleVerifySubmit()}
                    >
                      提交验证码
                    </Button>
                  </Row>
                </Stack>
              </Box>
            )}

            <Row gap="xs" wrap>
              <Button
                variant="outline"
                size="xs"
                icon="refresh"
                disabled={isBusy || !snap.config.defaultBot}
                onPress={handleGenerateQr}
              >
                刷新二维码
              </Button>
              {snap.qr.svgQr && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="download"
                  disabled={isBusy}
                  onPress={handleSaveQrSvg}
                >
                  保存 SVG
                </Button>
              )}
              {snap.qr.active && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="close"
                  disabled={isBusy}
                  onPress={handleCancelQr}
                >
                  关闭
                </Button>
              )}
            </Row>

            {snap.qr.active && snap.qr.imagePath && snap.qr.unicodeQr && (
              <Collapsible title="字符二维码备用视图" description="当图片无法显示时可展开扫描">
                <Code block>{snap.qr.unicodeQr}</Code>
              </Collapsible>
            )}
          </Stack>
        </Card>
      )}

      {/* 4. Live Recent Activity Log Card */}
      <Card title="最近桥接动态" description="展示最近 20 条微信与 Orca 双向收发记录">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Badge tone="neutral">{snap.activity.length} 条记录</Badge>
            <Button
              variant="ghost"
              size="xs"
              icon="delete"
              disabled={isBusy || snap.activity.length === 0}
              onPress={handleClearActivity}
            >
              清空记录
            </Button>
          </Row>

          {snap.activity.length === 0 ? (
            <EmptyState
              icon="activity"
              title="暂无桥接记录"
              description="绑定微信并启动监听后，收发消息记录会实时显示在这里。"
            />
          ) : (
            <List label="最近微信桥接动态">
              {snap.activity.map((entry) => {
                const st = activityStatusBadge(entry.status)
                return (
                  <ListItem
                    key={entry.id}
                    icon={activityIcon(entry.direction)}
                    title={`${activityDirectionLabel(entry.direction)} · ${entry.botName}`}
                    description={entry.snippet}
                  >
                    <Row gap="xs" align="center">
                      <Badge tone={st.tone}>{st.label}</Badge>
                      <Text size="xs" muted>
                        <RelativeTime at={entry.timestamp} format="short" />
                      </Text>
                    </Row>
                  </ListItem>
                )
              })}
            </List>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
