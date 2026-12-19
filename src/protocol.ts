export type RoutingMode = 'unified' | 'direct'

export type ConnectionState =
  | 'unbound'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'qr_verify_code'
  | 'stopped'
  | 'connected'
  | 'token_expired'
  | 'error'

export interface OrcaBotInfo {
  id: string
  name: string
  agent: string
}

export interface ActivityEntry {
  id: string
  timestamp: number
  direction: 'inbound' | 'outbound' | 'system'
  botName: string
  snippet: string
  status: 'ok' | 'pending' | 'error'
}

export interface QrViewState {
  active: boolean
  status:
    | 'idle'
    | 'wait'
    | 'scaned'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'expired'
    | 'confirmed'
    | 'error'
  message: string
  qrcodeUrl: string
  /** Relative path inside plugin assets/ for <Image>, or empty if unavailable. */
  imagePath: string
  /** Compact Unicode half-block QR fallback (also scannable in terminals/panels). */
  unicodeQr: string
  /** Pure inline SVG QR string for download/export. */
  svgQr: string
  startedAt: number
  needsVerifyCode: boolean
  verifyError: string | null
}

export interface BridgeConfigView {
  routingMode: RoutingMode
  entryBot: string
  defaultBot: string
  autoStart: boolean
}

export interface AccountSummary {
  slot: string
  botId: string | null
  bot: string
  connectionState: ConnectionState
}

export interface WeixinSnapshot {
  slot?: string
  accounts?: AccountSummary[]
  listVersion?: string
  removeToken?: string
  sequence?: number
  removedSlot?: string
  workerId?: string
  connectionState: ConnectionState
  bound: boolean
  running: boolean
  botId: string | null
  maskedOwnerUserId: string | null
  baseUrl: string
  savedAt: string | null
  lastError: string | null
  stateDir: string
  qr: QrViewState
  config: BridgeConfigView
  bots: OrcaBotInfo[]
  activity: ActivityEntry[]
}

export interface ConfigUpdateInput {
  routingMode?: RoutingMode
  entryBot?: string
  defaultBot?: string
  autoStart?: boolean
}

export interface PendingReplyInfo {
  requestId: string
  botName: string
  explicit: boolean
  fromUserId: string
  createdAt: number
}

export interface DrainResponse {
  snapshot: WeixinSnapshot
  remainingPending: PendingReplyInfo[]
  pendingReqsFile: string
}

declare module 'orca' {
  interface PluginRequests {
    'weixin.account.add': { input: { bot?: string; listVersion: string }; output: WeixinSnapshot }
    'weixin.account.remove': { input: { slot: string; token: string }; output: WeixinSnapshot }
    'weixin.snapshot': {
      input: { slot?: string; restore?: boolean; select?: boolean }
      output: WeixinSnapshot
    }
    'weixin.bots.refresh': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.qr.generate': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.qr.verify': { input: { slot?: string; code: string }; output: WeixinSnapshot }
    'weixin.qr.cancel': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.daemon.start': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.daemon.stop': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.daemon.drain': { input: { slot?: string; timeoutMs?: number }; output: DrainResponse }
    'weixin.daemon.restart': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.pending': {
      input: { slot?: string }
      output: { pending: PendingReplyInfo[]; pendingReqsFile: string }
    }
    'weixin.account.logout': { input: { slot?: string }; output: WeixinSnapshot }
    'weixin.config.update': { input: ConfigUpdateInput & { slot?: string }; output: WeixinSnapshot }
    'weixin.activity.clear': { input: { slot?: string }; output: WeixinSnapshot }
  }
  interface PluginPanelEvents {
    'weixin.state': WeixinSnapshot
  }
}
