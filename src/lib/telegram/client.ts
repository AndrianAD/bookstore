const API_URL = 'https://api.telegram.org'
const MAX_RATE_LIMIT_RETRIES = 2

interface TelegramResponse<T> {
  ok: boolean
  result?: T
  description?: string
  parameters?: { retry_after?: number }
}

export interface TelegramMessage {
  message_id: number
}

export type InlineKeyboardButton =
  | { text: string; url: string }
  | { text: string; callback_data: string }
  | { text: string; web_app: { url: string } }

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][]
}

export interface TelegramUser {
  id: number
  username?: string
  first_name?: string
  last_name?: string
}

export interface TelegramFileRef {
  file_id: string
  file_unique_id: string
  file_size?: number
  mime_type?: string
  duration?: number
}

export interface PhotoSize extends TelegramFileRef {
  width: number
  height: number
}

export interface IncomingMessage {
  message_id: number
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel' }
  from?: TelegramUser
  text?: string
  caption?: string
  contact?: { phone_number: string; user_id?: number }
  voice?: TelegramFileRef
  audio?: TelegramFileRef
  /** Sizes from smallest to largest. */
  photo?: PhotoSize[]
  forward_origin?: { type: string; date: number; sender_user_name?: string; sender_user?: TelegramUser }
}

export interface CallbackQuery {
  id: string
  from: TelegramUser
  data?: string
  message?: { message_id: number; chat: { id: number } }
}

export interface TelegramUpdate {
  update_id: number
  message?: IncomingMessage
  callback_query?: CallbackQuery
}

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly description: string,
  ) {
    super(`${method}: ${description}`)
    this.name = 'TelegramApiError'
  }

  matches(pattern: RegExp) {
    return pattern.test(this.description)
  }
}

export class TelegramClient {
  constructor(private readonly token: string) {}

  async call<T = true>(method: string, params: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${API_URL}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
      const json = (await res.json()) as TelegramResponse<T>
      if (json.ok) return json.result as T

      const retryAfter = json.parameters?.retry_after
      if (!retryAfter || attempt >= MAX_RATE_LIMIT_RETRIES) {
        throw new TelegramApiError(method, json.description ?? 'Unknown error')
      }
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000))
    }
  }

  sendMessage(chatId: string | number, text: string, extra: Record<string, unknown> = {}) {
    return this.call<TelegramMessage>('sendMessage', { chat_id: chatId, text, ...extra })
  }

  getMe() {
    return this.call<TelegramUser>('getMe', {})
  }

  setWebhook(url: string, secretToken: string, allowedUpdates: string[]) {
    return this.call('setWebhook', { url, secret_token: secretToken, allowed_updates: allowedUpdates })
  }

  getWebhookInfo() {
    return this.call<{
      url: string
      pending_update_count: number
      allowed_updates?: string[]
      last_error_date?: number
      last_error_message?: string
    }>('getWebhookInfo', {})
  }

  editMessageText(chatId: number, messageId: number, text: string, extra: Record<string, unknown> = {}) {
    return this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra })
  }

  answerCallbackQuery(callbackQueryId: string, text?: string) {
    return this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) })
  }

  /** Uploads audio as a voice message; Telegram accepts OGG/Opus, MP3, or M4A here. */
  async sendVoice(chatId: number, audio: Buffer, options: { mimeType: string; filename: string; duration?: number }) {
    const form = new FormData()
    form.append('chat_id', String(chatId))
    form.append('voice', new Blob([new Uint8Array(audio)], { type: options.mimeType }), options.filename)
    if (options.duration) form.append('duration', String(options.duration))

    const res = await fetch(`${API_URL}/bot${this.token}/sendVoice`, { method: 'POST', body: form })
    const json = (await res.json()) as TelegramResponse<TelegramMessage>
    if (!json.ok) throw new TelegramApiError('sendVoice', json.description ?? 'Unknown error')
    return json.result as TelegramMessage
  }

  sendChatAction(chatId: number, action: 'typing' | 'record_voice' | 'upload_photo') {
    return this.call('sendChatAction', { chat_id: chatId, action })
  }

  /** Downloads a file the bot received; Telegram serves files up to 20 MB to bots. */
  async downloadFile(fileId: string) {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId })
    if (!file.file_path) throw new TelegramApiError('getFile', 'No file path')
    const res = await fetch(`${API_URL}/file/bot${this.token}/${file.file_path}`)
    if (!res.ok) throw new TelegramApiError('downloadFile', `HTTP ${res.status}`)
    return { data: Buffer.from(await res.arrayBuffer()), path: file.file_path }
  }
}

export function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
