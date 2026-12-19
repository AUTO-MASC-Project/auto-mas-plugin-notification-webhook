import { randomUUID } from 'node:crypto'
import { type Context } from 'cordis'
import type { MasDatabase, Row } from '@auto-mas/plugin-sdk/server/database'
import type { SettingsService } from '@auto-mas/plugin-sdk/server/settings'
import { type Component, type Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import { deliveryError, NotificationError, type NotificationChannel, type NotificationService, type OutgoingNotification } from '@auto-mas/plugin-sdk/server/notifications/service'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'

type Target = Row & { name: string; secret?: EncryptedCredential; enabled: boolean }
type Result = Row & { status: string; time: string; error?: string }

declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasTables {
    notifications: Target
    /** The last delivery outcome of each target. */
    'notification-results': Result
  }
}
const webhookKey = (id: string) => `notification-webhook:${id}`

/** The documented webhook body (docs/contracts/notifications.md §2.10). Attachments are described, never posted. */
function webhookPayload(message: OutgoingNotification) {
  const { id, kind, source, level, title, text, fields, sections, context, time, test, attachments } = message
  return { version: 2, id, kind, source, level, title, text, ...fields ? { fields } : {}, ...sections ? { sections } : {},
    context, time, ...test ? { test: true } : {}, ...attachments.length ? { attachments } : {} }
}

function configured(input: Input, name: string): string {
  const value = input[name]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少配置: ${name}`)
  return value.trim()
}

export async function notifications(ctx: Context, dataDir: string) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = ctx.get('mas.database') as MasDatabase
  const targets = await database.mirror('notifications')
  const results = await database.mirror('notification-results').catch(error => {
    targets.dispose()
    throw error
  })
  ctx.effect(() => () => {
    targets.dispose()
    results.dispose()
  })
  const notifications = ctx.get('mas.notifications') as NotificationService
  const vault = new CredentialVault(dataDir, 'plugin')

  /** The latest status is informational: failing to save it does not change the delivery outcome. */
  async function record(result: Result) {
    await database.put('notification-results', result).catch(error => ctx.logger.warn('无法保存 Webhook 发送状态', error))
  }

  async function deliver(target: Target, payload: unknown, signal: AbortSignal) {
    try {
      if (!target.secret) throw new NotificationError('Webhook 地址未配置')
      const address = await vault.reveal(webhookKey(target.id), target.secret).catch(() => {
        throw new NotificationError('Webhook 地址无法读取，请重新配置')
      })
      const response = await fetch(address, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      })
      await response.body?.cancel()
      if (!response.ok) throw new NotificationError(`Webhook 返回 HTTP ${response.status}`)
      if (!signal.aborted) await record({ id: target.id, status: '已送达', time: new Date().toISOString() })
    } catch (error) {
      if (!signal.aborted) await record({ id: target.id, status: '发送失败', time: new Date().toISOString(), error: deliveryError(error) })
      throw error
    }
  }

  const channel: NotificationChannel = {
    id: 'notifications', label: 'Webhook 通知', capabilities: { format: 'text' },
    recipient: { label: 'Webhook 目标', source: 'notifications.targets', hint: '选择在 Webhook 通知中配置的目标' },
    // Only a channel without any target cannot send: a disabled target still serves tests and account recipients that name it.
    unavailable: () => targets.size ? undefined : '尚未添加 Webhook 目标',
    async send(message, { signal, recipient }) {
      // A named target (tests, or an account's own recipient) is used alone, even if it is switched off for the shared fan-out.
      const selected = targets.list().filter(target => recipient ? target.id === recipient : target.enabled)
      if (recipient && !selected.length) throw new NotificationError('Webhook 目标不存在')
      if (!selected.length) return 'skipped'
      const payload = webhookPayload(message)
      const outcomes = await Promise.allSettled(selected.map(target => deliver(target, payload, signal)))
      const failed = outcomes.filter(outcome => outcome.status === 'rejected')
      if (failed.length === 1 && selected.length === 1) throw failed[0].reason
      if (failed.length) throw new NotificationError(`${failed.length} 个 Webhook 发送失败`)
      return 'sent'
    },
  }
  notifications.register(ctx, channel)
  // Account forms pick a target from this list; target names are not secret, so the default workspace access applies.
  ui.optionSource(ctx, 'notifications.targets', { cache: false,
    resolve: () => targets.list().map(target => ({ value: target.id, label: target.name })) })
  const components: Component[] = [
    { type: 'table', title: 'Webhook 通知', query: 'notifications.list', columns: [
      { key: 'name', label: '名称' }, { key: 'enabled', label: '启用', toggle: 'notifications.toggle' },
      { key: 'status', label: '最新发送' },
    ], rowActions: [{ id: 'notifications.test', label: '测试' }, { id: 'notifications.toggle', label: '切换启用' }] },
    { type: 'form', title: '新增 Webhook', action: 'notifications.add', initial: { name: '新 Webhook' }, fields: [
      { key: 'name', label: '名称', required: true }, { key: 'url', label: 'Webhook URL', kind: 'password', required: true },
    ] },
  ]
  ctx.inject(['mas.settings'], nested => {
    const settings = nested.get('mas.settings') as SettingsService
    settings.section(nested, 'notifications', { title: '通知设置', description: '配置任务运行结果的通知方式', aliases: ['/notifications'], pluginId: 'notifications', components })
  })
  ui.panel(ctx, 'notifications', components, { 'notifications.list': () => targets.list().map(target => ({
    id: target.id, name: target.name, enabled: Boolean(target.enabled),
    status: results.get(target.id)?.status,
  })) }, {
    'notifications.add': async input => {
      const url = new URL(configured(input, 'url'))
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入有效的 HTTP(S) Webhook')
      const id = randomUUID()
      const secret = await vault.seal(webhookKey(id), url.href)
      await database.put('notifications', { id, name: configured(input, 'name'), secret, enabled: true })
      return { id }
    },
    'notifications.test': async input => {
      const target = targets.get(configured(input, 'id'))
      if (!target) throw new Error('Webhook 不存在')
      return notifications.test('notifications', target.id)
    },
    'notifications.toggle': async input => {
      const id = configured(input, 'id')
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return database.transaction(async tx => {
        const target = await tx.get('notifications', id)
        if (!target) throw new Error('Webhook 不存在')
        const enabled = value ?? !target.enabled
        await tx.put('notifications', { ...target, enabled })
        return { enabled }
      })
    },
  })
}
