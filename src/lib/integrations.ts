import { randomUUID } from 'node:crypto'
import { type Context } from 'cordis'
import { errorText } from '@auto-mas/plugin-sdk/server/logging'
import type { MasDatabase, Row } from '@auto-mas/plugin-sdk/server/database'
import { network } from '@auto-mas/plugin-sdk/server/network'
import type { SettingsService } from '@auto-mas/plugin-sdk/server/settings'
import { type Component, type Input, type Page, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import { fillJsonTemplate, parseJsonTemplate, templateValues } from '@auto-mas/plugin-sdk/server/notifications/channel'
import { deliveryError, NotificationError, type NotificationService, type OutgoingNotification } from '@auto-mas/plugin-sdk/server/notifications/service'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'

type Target = Row & { name: string; secret?: EncryptedCredential; enabled: boolean
  /** JSON text sent instead of the documented body, with placeholders in its strings. */
  template?: string
}
type Result = Row & { status: string; time: string; error?: string }

declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasTables {
    notifications: Target
    /** The last delivery outcome of each target. */
    'notification-results': Result
  }
}
const channelId = 'notifications'
const settingsPath = '/settings?tab=notifications'
const targetPath = '/notification-webhooks'
const maxTemplate = 20000
const webhookKey = (id: string) => `notification-webhook:${id}`

/** The documented webhook body (docs/contracts/notifications.md §2.10). Attachments are described, never posted. */
function webhookPayload(message: OutgoingNotification) {
  const { id, kind, source, level, title, text, fields, sections, context, time, test, attachments } = message
  return { version: 2, id, kind, source, level, title, text, ...fields ? { fields } : {}, ...sections ? { sections } : {},
    context, time, ...test ? { test: true } : {}, ...attachments.length ? { attachments } : {} }
}

/** What a target receives: its own JSON template filled in, or the documented body. */
function payloadFor(target: Target, message: OutgoingNotification) {
  return target.template ? fillJsonTemplate(parseJsonTemplate(target.template), templateValues(message, message.text)) : webhookPayload(message)
}

function webhookAddress(value: string) {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入有效的 HTTP(S) Webhook')
  return url.href
}

/** Checks the JSON template of a form. Blank means the documented body. */
function templateText(input: Input) {
  const { template } = input
  if (template === undefined || template === null || template === '') return undefined
  if (typeof template !== 'string') throw new Error('JSON 模板必须是文本')
  if (!template.trim()) return undefined
  if (template.length > maxTemplate) throw new Error(`JSON 模板不能超过 ${maxTemplate} 个字符`)
  parseJsonTemplate(template)
  return template
}

function configured(input: Input, name: string): string {
  const value = input[name]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少配置: ${name}`)
  return value.trim()
}

export async function notifications(ctx: Context, dataDir: string) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = ctx.get('mas.database') as MasDatabase
  // 释放动作在读取之前就登记，启动途中停用插件时镜像照样归还。
  function mirrored<K extends 'notifications' | 'notification-results'>(collection: K) {
    let opening: Promise<{ dispose(): void }> | undefined
    ctx.effect(() => async () => { await opening?.then(mirror => mirror.dispose(), () => {}) })
    const loading = database.mirror(collection)
    opening = loading
    return loading
  }
  const targets = await mirrored('notifications')
  const results = await mirrored('notification-results')
  const notifications = ctx.get('mas.notifications') as NotificationService
  const vault = new CredentialVault(dataDir, 'plugin')
  const { fetch } = network(ctx)

  /** The latest status is informational: failing to save it does not change the delivery outcome. */
  async function record(result: Result) {
    await database.put('notification-results', result).catch(error => ctx.logger('notifications').warn('无法保存 Webhook 发送状态：%s', errorText(error)))
  }

  async function deliver(target: Target, message: OutgoingNotification, signal: AbortSignal) {
    try {
      const payload = payloadFor(target, message)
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

  // Serves account recipients, workflows and tests, which name a target or mean every enabled one. Shared notices go through
  // the channels below, so each target has its own rules.
  notifications.register(ctx, {
    id: channelId, label: 'Webhook 通知', capabilities: { format: 'text' }, shared: false,
    recipient: { label: 'Webhook 目标', source: 'notifications.targets', hint: '选择在 Webhook 通知中配置的目标' },
    // Only a channel without any target cannot send: a disabled target still serves tests and account recipients that name it.
    unavailable: () => targets.size ? undefined : '尚未添加 Webhook 目标',
    async send(message, { signal, recipient }) {
      const selected = targets.list().filter(target => recipient ? target.id === recipient : target.enabled)
      if (recipient && !selected.length) throw new NotificationError('Webhook 目标不存在')
      if (!selected.length) return 'skipped'
      const outcomes = await Promise.allSettled(selected.map(target => deliver(target, message, signal)))
      const failed = outcomes.filter(outcome => outcome.status === 'rejected')
      if (failed.length === 1 && selected.length === 1) throw failed[0].reason
      // 合并成一条错误后看不出是哪个目标，原因先逐个记下。
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status === 'rejected') ctx.logger('notifications').warn('Webhook「%s」发送失败：%s', selected[index].name, deliveryError(outcome.reason))
      }
      if (failed.length) throw new NotificationError(`${failed.length} 个 Webhook 发送失败`)
      return 'sent'
    },
  })

  /** One channel per enabled target, with the function that removes it. */
  const channels = new Map<string, () => Promise<void>>()
  function addChannel(id: string) {
    channels.set(id, notifications.register(ctx, {
      id: `${channelId}.${id}`, capabilities: { format: 'text' },
      // Read on every use, so a rename needs no new registration, which would stop a delivery in progress.
      get label() { return `Webhook · ${targets.get(id)?.name ?? '已删除'}` },
      async send(message, { signal }) {
        const target = targets.get(id)
        if (!target) throw new NotificationError('Webhook 目标不存在')
        await deliver(target, message, signal)
        return 'sent'
      },
    }))
  }
  /** Follows the saved targets: a target that is switched off or removed leaves the rules page. */
  function syncChannels() {
    const enabled = new Set(targets.list().filter(target => target.enabled).map(target => target.id))
    for (const [id, remove] of channels) {
      if (enabled.has(id)) continue
      channels.delete(id)
      // The channel is gone at once; only its unfinished deliveries are waited for.
      void remove().catch(error => ctx.logger('notifications').warn('无法注销 Webhook 通知渠道：%s', errorText(error)))
    }
    for (const id of enabled) if (!channels.has(id)) addChannel(id)
  }
  syncChannels()

  // Account forms pick a target from this list; target names are not secret, so the default workspace access applies.
  ui.optionSource(ctx, 'notifications.targets', { cache: false,
    resolve: () => targets.list().map(target => ({ value: target.id, label: target.name })) })
  const templateField = { key: 'template', label: 'JSON 模板', kind: 'textarea' as const, maxLength: maxTemplate,
    hint: '留空时发送默认内容。填写后按这份 JSON 发送，字符串里可以使用 {title}、{content}、{body}、{level}、{script}、{account}、{field:名称} 等占位符，例如 {"msgtype":"text","text":{"content":"{title}\\n{content}"}}。模板不加密保存，不要写入密钥。' }
  const components: Component[] = [
    { type: 'table', title: 'Webhook 通知', query: 'notifications.list', columns: [
      { key: 'name', label: '名称' }, { key: 'enabled', label: '启用', toggle: 'notifications.toggle' },
      { key: 'format', label: '内容' }, { key: 'status', label: '最新发送' },
    ], rowActions: [{ id: 'notifications.test', label: '测试' }, { href: `${targetPath}/{id}/edit`, label: '编辑' }, { id: 'notifications.remove', label: '删除', confirm: '删除这个 Webhook？它的推送规则不再生效，选了它的账号接收方也收不到通知。' }] },
    { type: 'form', dialog: true, title: '新增 Webhook', action: 'notifications.add', submitLabel: '新增', initial: { name: '新 Webhook' }, fields: [
      { key: 'name', label: '名称', required: true }, { key: 'url', label: 'Webhook URL', kind: 'password', required: true }, templateField,
    ] },
  ]
  ui.pageRoutes(ctx, (path): Page | undefined => {
    const match = /^\/notification-webhooks\/([\w-]+)\/edit$/u.exec(path)
    const target = match && targets.get(match[1])
    if (!match || !target) return
    return { id: 'notification-webhook-edit', path, nav: false, parent: settingsPath, icon: 'notifications', title: '编辑 Webhook', components: [{
      type: 'form', title: target.name, action: 'notifications.update', submitLabel: '保存', successHref: settingsPath,
      fixed: { id: target.id }, initial: { name: target.name, template: target.template ?? '' }, fields: [
        { key: 'name', label: '名称', required: true },
        { key: 'url', label: 'Webhook URL', kind: 'password', hint: '留空则保留原来的地址' }, templateField,
      ],
    }] }
  })
  ctx.inject(['mas.settings'], nested => {
    const settings = nested.get('mas.settings') as SettingsService
    settings.section(nested, 'notifications', { title: '通知设置', description: '配置任务运行结果的通知方式', aliases: ['/notifications'], pluginId: 'notifications', components })
  })
  ui.panel(ctx, 'notifications', components, { 'notifications.list': () => targets.list().map(target => ({
    id: target.id, name: target.name, enabled: Boolean(target.enabled),
    format: target.template ? '自定义 JSON' : '默认', status: results.get(target.id)?.status,
  })) }, {
    'notifications.add': async input => {
      const address = webhookAddress(configured(input, 'url'))
      const name = configured(input, 'name')
      const template = templateText(input)
      const id = randomUUID()
      const secret = await vault.seal(webhookKey(id), address)
      await database.put('notifications', { id, name, secret, enabled: true, ...template ? { template } : {} })
      syncChannels()
      return { id }
    },
    'notifications.update': async input => {
      const id = configured(input, 'id')
      const name = configured(input, 'name')
      const template = templateText(input)
      const secret = input.url ? await vault.seal(webhookKey(id), webhookAddress(configured(input, 'url'))) : undefined
      return database.transaction(async tx => {
        const target = await tx.get('notifications', id)
        if (!target) throw new Error('Webhook 不存在')
        const { template: _template, ...rest } = target
        await tx.put('notifications', { ...rest, name, ...secret ? { secret } : {}, ...template ? { template } : {} })
        return { id }
      })
    },
    'notifications.remove': async input => {
      const id = configured(input, 'id')
      if (!targets.get(id)) throw new Error('Webhook 不存在')
      await database.transaction(async tx => {
        await tx.remove('notifications', id)
        await tx.remove('notification-results', id)
      })
      syncChannels()
      return { id }
    },
    'notifications.test': async input => {
      const target = targets.get(configured(input, 'id'))
      if (!target) throw new Error('Webhook 不存在')
      return notifications.test(channelId, target.id)
    },
    'notifications.toggle': async input => {
      const id = configured(input, 'id')
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      const result = await database.transaction(async tx => {
        const target = await tx.get('notifications', id)
        if (!target) throw new Error('Webhook 不存在')
        const enabled = value ?? !target.enabled
        await tx.put('notifications', { ...target, enabled })
        return { enabled }
      })
      syncChannels()
      return result
    },
  })
}
