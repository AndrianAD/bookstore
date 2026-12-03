import type { Dictionary } from '@/lib/i18n'
import { AppLogger } from '@/lib/logger'
import { CallbackQuery, IncomingMessage, TelegramClient, escapeHtml } from '@/lib/telegram/client'
import { AssistantInput, Interpretation, WorkshopAssistant } from './assistant'
import { draftKeyboard, formatMoney, orderKeyboard, parseCallback, renderDraftCard, renderOrderCard } from './cards'
import { ChatRole, ChatTurn, WorkshopConversation } from './conversation'
import { WORKSHOP_TIMEZONE, localToIso, nowIn } from './dates'
import { MemoryFact, WorkshopMemory } from './memory'
import { OrderPatch, WorkshopRepository } from './repository'
import { OrderSource, WorkshopOrderDetails, balanceDue } from './types'
import type { VoiceReplier } from './voice'

interface WorkshopBotDeps {
  client: TelegramClient
  repo: WorkshopRepository
  memory: WorkshopMemory
  /** Null when GEMINI_API_KEY is not configured. */
  assistant: WorkshopAssistant | null
  t: Dictionary
  /** Base URL of the /workshop board, for the "Board" button. */
  boardUrl: string | null
  timezone?: string
  log?: AppLogger
  /** Null when speech is not configured or switched off with WORKSHOP_VOICE_REPLIES=off. */
  voice?: VoiceReplier | null
  conversation?: WorkshopConversation | null
}

/** What is kept in workshop_drafts until the owner confirms a new order. */
interface Draft {
  interpretation: Interpretation
  source: OrderSource
  telegramFileId: string | null
  photo: { fileId: string; mimeType: string } | null
}

const HTML = { parse_mode: 'HTML' } as const

/** Telegram rejects messages over 4096 characters; long summaries are sent in parts. */
const MESSAGE_LIMIT = 3800

function splitMessage(text: string) {
  const chunks: string[] = []
  let current = ''
  for (const paragraph of text.split('\n')) {
    const candidate = current ? `${current}\n${paragraph}` : paragraph
    if (candidate.length <= MESSAGE_LIMIT) {
      current = candidate
      continue
    }
    if (current) chunks.push(current)
    current = paragraph
    while (current.length > MESSAGE_LIMIT) {
      chunks.push(current.slice(0, MESSAGE_LIMIT))
      current = current.slice(MESSAGE_LIMIT)
    }
  }
  if (current) chunks.push(current)
  return chunks
}

function sourceOf(message: IncomingMessage): OrderSource {
  if (message.voice || message.audio) return 'voice'
  if (message.photo?.length) return 'photo'
  return 'text'
}

/** The largest photo size is often several MB; a mid-size one is enough to read a measurement sheet. */
function pickPhoto(message: IncomingMessage) {
  const sizes = message.photo ?? []
  return [...sizes].reverse().find((size) => Math.max(size.width, size.height) <= 1600) ?? sizes.at(-1) ?? null
}

/**
 * The furniture workshop side of the bot: turns voice notes, texts, forwarded messages, and photos
 * into orders, payments, and stage changes, and answers questions about them.
 */
export class WorkshopBot {
  private readonly log: AppLogger

  constructor(private readonly deps: WorkshopBotDeps) {
    this.log = deps.log ?? new AppLogger(null, 'workshop')
  }

  async handleMessage(message: IncomingMessage) {
    if (message.chat.type !== 'private') return
    const { client, t } = this.deps
    const chatId = message.chat.id

    if (/^\/start(\s|$)/.test(message.text ?? '')) return client.sendMessage(chatId, t.workshop.welcome)
    const voiceCommand = message.text?.trim().match(/^\/voice_(on|off)(@\w+)?$/)
    if (voiceCommand) {
      const enabled = voiceCommand[1] === 'on'
      await this.deps.repo.setVoiceReplies(enabled)
      return client.sendMessage(chatId, enabled ? t.workshop.voiceOn : t.workshop.voiceOff)
    }
    if (!this.deps.assistant) return client.sendMessage(chatId, t.workshop.notConfigured)

    await client.sendChatAction(chatId, 'typing').catch(() => undefined)

    let input: AssistantInput
    let interpretation: Interpretation
    const started = Date.now()
    try {
      input = await this.readInput(message)
      interpretation = await this.deps.assistant.interpret(input, await this.context(chatId))
    } catch (error) {
      await this.log.error('Assistant failed', { chatId, error })
      return client.sendMessage(chatId, t.workshop.failed)
    }
    await this.log.info('Interpreted', {
      ms: Date.now() - started,
      intent: interpretation.intent,
      orderId: interpretation.order_id,
      stage: interpretation.stage,
      payment: interpretation.payment?.amount,
      memoryFacts: interpretation.memory_facts?.length ?? 0,
      transcript: interpretation.transcript?.slice(0, 300),
    })

    const said = interpretation.transcript?.trim() || input.text?.trim() || ''
    await this.addTurn(chatId, 'owner', message.photo?.length ? `[${t.workshop.photoTurn}] ${said}` : said)
    await this.addTurn(chatId, 'assistant', interpretation.reply ?? '')

    const remembered = await this.deps.memory.remember(interpretation.memory_facts ?? [])
    const memoryNote = this.memoryNote(remembered)
    if (typeof interpretation.voice_replies === 'boolean') await this.deps.repo.setVoiceReplies(interpretation.voice_replies)

    switch (interpretation.intent) {
      case 'create_order':
        await this.proposeOrder(message, interpretation, memoryNote)
        break
      case 'add_payment':
      case 'change_stage':
      case 'update_order':
        await this.applyToOrder(message, interpretation, memoryNote)
        break
      default:
        await this.sendLong(chatId, [escapeHtml(interpretation.reply), memoryNote].filter(Boolean).join('\n\n'))
    }
    await this.speak(chatId, interpretation)
  }

  /** Chat history is a convenience: a missing table or a failed write must not break the reply. */
  private async addTurn(chatId: number, role: ChatRole, text: string) {
    if (!this.deps.conversation || !text.trim()) return
    try {
      await this.deps.conversation.add(chatId, role, text)
    } catch (error) {
      await this.log.warn('Could not save a chat turn', { error })
    }
  }

  private async recentTurns(chatId: number): Promise<ChatTurn[]> {
    if (!this.deps.conversation) return []
    try {
      return await this.deps.conversation.recent(chatId)
    } catch (error) {
      await this.log.warn('Could not read the chat history', { error })
      return []
    }
  }

  /** The voice version follows the text; turning voice off in this very message is respected. */
  private async speak(chatId: number, interpretation: Interpretation) {
    if (!this.deps.voice || interpretation.voice_replies === false) return
    const text = interpretation.spoken_reply?.trim() || interpretation.reply?.trim()
    if (!text) return
    try {
      if (!(await this.deps.repo.voiceRepliesEnabled())) return
    } catch (error) {
      await this.log.warn('Could not read the voice setting', { error })
      return
    }
    await this.deps.voice.speak(chatId, text)
  }

  private async sendLong(chatId: number, html: string) {
    for (const chunk of splitMessage(html)) await this.deps.client.sendMessage(chatId, chunk, HTML)
  }

  async handleCallback(query: CallbackQuery) {
    try {
      await this.log.info('Button', { data: query.data })
      await this.runCallback(query)
    } catch (error) {
      await this.log.error('Button failed', { data: query.data, error })
      // Without an answer the button keeps spinning and the owner sees nothing.
      await this.deps.client.answerCallbackQuery(query.id, this.deps.t.workshop.failed).catch(() => undefined)
    }
  }

  private async runCallback(query: CallbackQuery) {
    const { client, repo, t } = this.deps
    const parsed = parseCallback(query.data)
    const chatId = query.message?.chat.id
    const messageId = query.message?.message_id
    if (!parsed || !chatId || !messageId) return client.answerCallbackQuery(query.id)

    if (parsed.action === 'confirm' || parsed.action === 'cancel') {
      const draft = await repo.takeDraft<Draft>(parsed.draftId)
      if (!draft) return client.answerCallbackQuery(query.id, t.workshop.draftExpired)
      if (parsed.action === 'cancel') {
        await this.addTurn(chatId, 'owner', `[${t.workshop.cancel}]`)
        await client.answerCallbackQuery(query.id)
        return client.editMessageText(chatId, messageId, t.workshop.cancelled)
      }

      let orderId: number
      try {
        orderId = await this.createOrder(draft.payload, query.from.id)
      } catch (error) {
        await repo.restoreDraft(draft).catch((restoreError) => this.log.error('Draft could not be restored', { restoreError }))
        throw error
      }
      await this.addTurn(chatId, 'owner', `[${t.workshop.confirm}]`)
      await this.addTurn(chatId, 'assistant', t.workshop.created(orderId))
      await client.answerCallbackQuery(query.id, t.workshop.created(orderId))
      return this.showOrder(chatId, orderId, t.workshop.created(orderId), messageId)
    }
    if (parsed.action !== 'stage' && parsed.action !== 'paid') return client.answerCallbackQuery(query.id)

    const order = await repo.getOrder(parsed.orderId)
    if (!order) return client.answerCallbackQuery(query.id, t.workshop.orderNotFound)

    if (parsed.action === 'stage') {
      const label = await this.changeStage(order, parsed.stageId, query.from.id)
      await this.addTurn(chatId, 'owner', `[#${order.id}: ${t.workshop.nextStage(label)}]`)
      await client.answerCallbackQuery(query.id, t.workshop.stageChanged(label))
      return this.showOrder(chatId, order.id, t.workshop.stageChanged(label), messageId)
    }

    const due = balanceDue(order)
    if (due && due > 0) {
      await repo.addPayment(order.id, { amount: due, kind: 'payment' })
      await repo.addEvent(order.id, { kind: 'payment', text: t.workshop.paymentAdded(formatMoney(due, order.currency)), actor_telegram_id: query.from.id })
      await this.addTurn(chatId, 'owner', `[#${order.id}: ${t.workshop.markPaid}]`)
    }
    await client.answerCallbackQuery(query.id)
    return this.showOrder(chatId, order.id, due ? t.workshop.paymentAdded(formatMoney(due, order.currency)) : null, messageId)
  }

  private async readInput(message: IncomingMessage): Promise<AssistantInput> {
    const { client } = this.deps
    const input: AssistantInput = {
      text: message.text ?? message.caption,
      forwardedFrom: message.forward_origin?.sender_user_name
        ?? [message.forward_origin?.sender_user?.first_name, message.forward_origin?.sender_user?.last_name].filter(Boolean).join(' ')
        ?? null,
    }
    const audio = message.voice ?? message.audio
    if (audio) {
      const file = await client.downloadFile(audio.file_id)
      input.audio = { data: file.data, mimeType: audio.mime_type ?? 'audio/ogg' }
    }
    const photo = pickPhoto(message)
    if (photo) {
      const file = await client.downloadFile(photo.file_id)
      input.image = { data: file.data, mimeType: 'image/jpeg' }
    }
    return input
  }

  private async context(chatId: number) {
    const { repo, memory, t, timezone = WORKSHOP_TIMEZONE } = this.deps
    const [stages, members, orders, memoryText, conversation] = await Promise.all([
      repo.listStages(), repo.listMembers(), repo.listOrders(), memory.read(), this.recentTurns(chatId),
    ])
    return { now: nowIn(timezone) ?? '', language: t.workshop.aiLanguage, memory: memoryText, stages, members, orders, conversation }
  }

  private memoryNote(facts: MemoryFact[]) {
    if (!facts.length) return null
    return `${this.deps.t.workshop.remembered}\n${facts.map((fact) => `• ${escapeHtml(fact.fact)}`).join('\n')}`
  }

  private async proposeOrder(message: IncomingMessage, interpretation: Interpretation, memoryNote: string | null) {
    const { client, repo, t } = this.deps
    const photo = pickPhoto(message)
    const draft: Draft = {
      interpretation,
      source: sourceOf(message),
      telegramFileId: (message.voice ?? message.audio)?.file_id ?? null,
      photo: photo ? { fileId: photo.file_id, mimeType: 'image/jpeg' } : null,
    }
    const draftId = await repo.saveDraft({ chat_id: message.chat.id, telegram_user_id: message.from?.id ?? 0, payload: draft })
    const stages = await repo.listStages()
    const text = [renderDraftCard(interpretation, stages, t), memoryNote].filter(Boolean).join('\n\n')
    const sent = await client.sendMessage(message.chat.id, text, { ...HTML, reply_markup: draftKeyboard(draftId, t) })
    await repo.attachDraftMessage(draftId, sent.message_id)
  }

  private async createOrder(draft: Draft, actorTelegramId: number) {
    const { repo, t } = this.deps
    const { interpretation: data } = draft
    const members = await repo.listMembers()
    const assignee = data.order?.assignee_name
      ? members.find((member) => member.name.toLowerCase().includes(data.order!.assignee_name!.toLowerCase()))
      : undefined

    const client = data.client?.name || data.client?.phone
      ? await repo.findOrCreateClient({
          name: data.client.name ?? data.client.phone!,
          phone: data.client.phone, address: data.client.address, telegram: data.client.telegram,
        })
      : null

    const order = await repo.createOrder({
      client_id: client?.id ?? null,
      title: data.order?.title || t.workshop.noTitle,
      stage: data.stage ?? undefined,
      total_amount: data.order?.total_amount ?? null,
      currency: data.order?.currency ?? 'UAH',
      deadline: data.order?.deadline ?? null,
      measure_at: localToIso(data.order?.measure_at),
      install_at: localToIso(data.order?.install_at),
      assignee_id: assignee?.id ?? null,
      assignee_name: assignee ? null : data.order?.assignee_name ?? null,
      notes: data.order?.notes ?? null,
      source: draft.source,
    })

    // The order row exists now; a failure in the extras must not bring the draft back and create a duplicate.
    try {
      await repo.addItems(order.id, data.items ?? [])
      await repo.addMaterials(order.id, data.materials ?? [])
      if (data.payment?.amount) await repo.addPayment(order.id, data.payment)
      await repo.addEvent(order.id, {
        kind: 'created', text: t.workshop.created(order.id), raw_input: data.transcript,
        telegram_file_id: draft.telegramFileId, actor_telegram_id: actorTelegramId,
      })
      if (draft.photo) await this.saveFile(order.id, draft.photo.fileId)
    } catch (error) {
      await this.log.error(`Order #${order.id} was created, but some details were not saved`, { error })
    }
    return order.id
  }

  private async applyToOrder(message: IncomingMessage, data: Interpretation, memoryNote: string | null) {
    const { client, repo, t } = this.deps
    const order = data.order_id ? await repo.getOrder(data.order_id) : null
    if (!order) return client.sendMessage(message.chat.id, t.workshop.orderNotFound)

    const actor = message.from?.id ?? null
    const notes: string[] = []

    if (data.payment?.amount) {
      await repo.addPayment(order.id, data.payment)
      notes.push(t.workshop.paymentAdded(formatMoney(data.payment.amount, order.currency)))
    }
    if (data.stage && data.stage !== order.stage) {
      notes.push(t.workshop.stageChanged(await this.changeStage(order, data.stage, actor)))
    }

    const patch: OrderPatch = {}
    if (data.order?.title) patch.title = data.order.title
    if (data.order?.total_amount != null) patch.total_amount = data.order.total_amount
    if (data.order?.deadline) patch.deadline = data.order.deadline
    const measureAt = localToIso(data.order?.measure_at)
    const installAt = localToIso(data.order?.install_at)
    if (measureAt) patch.measure_at = measureAt
    if (installAt) patch.install_at = installAt
    if (data.order?.assignee_name) patch.assignee_name = data.order.assignee_name
    if (data.order?.notes) patch.notes = [order.notes, data.order.notes].filter(Boolean).join('\n')
    await repo.updateOrder(order.id, patch)
    await repo.addItems(order.id, data.items ?? [])
    await repo.addMaterials(order.id, data.materials ?? [])
    if (Object.keys(patch).length || data.items?.length || data.materials?.length) notes.push(t.workshop.orderUpdated)

    const photo = pickPhoto(message)
    if (photo) {
      await this.saveFile(order.id, photo.file_id)
      notes.push(t.workshop.fileSaved)
    }

    await repo.addEvent(order.id, {
      kind: data.intent, text: data.reply, raw_input: data.transcript,
      telegram_file_id: (message.voice ?? message.audio)?.file_id ?? photo?.file_id ?? null, actor_telegram_id: actor,
    })

    // The assistant's own words lead the card; the fixed notes are only a fallback when it said nothing.
    const headline = data.reply?.trim() ? escapeHtml(data.reply.trim()) : notes.join('\n')
    const extras = photo ? [t.workshop.fileSaved, memoryNote] : [memoryNote]
    return this.showOrder(message.chat.id, order.id, [headline, ...extras].filter(Boolean).join('\n\n'))
  }

  private async changeStage(order: WorkshopOrderDetails, stageId: string, actor: number | null) {
    const { repo, t } = this.deps
    const stages = await repo.listStages()
    const label = stages.find((stage) => stage.id === stageId)?.label ?? stageId
    await repo.updateOrder(order.id, { stage: stageId })
    await repo.addEvent(order.id, { kind: 'stage', text: t.workshop.stageChanged(label), actor_telegram_id: actor })
    return label
  }

  /** Stores the photo in the private workshop-files bucket so the board can show it. */
  private async saveFile(orderId: number, fileId: string) {
    const { client, repo } = this.deps
    const file = await client.downloadFile(fileId)
    const extension = file.path.split('.').pop() || 'jpg'
    const path = `orders/${orderId}/${Date.now()}.${extension}`
    await repo.uploadFile(path, file.data, 'image/jpeg')
    await repo.addFile(orderId, { storage_path: path, kind: 'photo', telegram_file_id: fileId })
  }

  /** Sends the order card, or rewrites the message the buttons belong to. */
  private async showOrder(chatId: number, orderId: number, note: string | null, editMessageId?: number) {
    const { client, repo, t, boardUrl } = this.deps
    const [order, stages, members] = await Promise.all([repo.getOrder(orderId), repo.listStages(), repo.listMembers()])
    if (!order) return
    const text = [note, renderOrderCard(order, stages, members, t)].filter(Boolean).join('\n\n')
    const extra = { ...HTML, reply_markup: orderKeyboard(order, stages, boardUrl, t) }
    if (editMessageId) return client.editMessageText(chatId, editMessageId, text, extra)
    return client.sendMessage(chatId, text, extra)
  }
}
