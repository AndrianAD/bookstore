import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { GeminiClient, readGeminiConfig } from '@/lib/ai/gemini'
import { GeminiSpeech, readSpeechConfig } from '@/lib/ai/gemini-speech'
import { SupabaseBookRepository } from '@/lib/books/book-repository'
import { Dictionary, getDictionary } from '@/lib/i18n'
import { AppLogger } from '@/lib/logger'
import { OrderNotifier } from '@/lib/orders/order-notifier'
import { SupabaseOrderRepository } from '@/lib/orders/order-repository'
import { readSiteLocale } from '@/lib/settings/site-settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { webhookSecret } from '@/lib/telegram/bot-link'
import { SupabaseBotSessionStore } from '@/lib/telegram/bot-sessions'
import { IncomingMessage, TelegramClient, TelegramUpdate } from '@/lib/telegram/client'
import { readTelegramConfig } from '@/lib/telegram/config'
import { OrderBot } from '@/lib/telegram/order-bot'
import { isWorkshopUser } from '@/lib/workshop/access'
import { WorkshopAssistant } from '@/lib/workshop/assistant'
import { WorkshopConversation } from '@/lib/workshop/conversation'
import { WorkshopMemory } from '@/lib/workshop/memory'
import { WorkshopRepository } from '@/lib/workshop/repository'
import { VoiceReplier } from '@/lib/workshop/voice'
import { WorkshopBot } from '@/lib/workshop/workshop-bot'

// Voice notes go through Gemini, which can take several seconds and falls back between models.
export const maxDuration = 60

interface WorkshopBotParts {
  client: TelegramClient
  supabase: SupabaseClient
  repo: WorkshopRepository
  t: Dictionary
  origin: string
  log: AppLogger
}

function workshopBot({ client, supabase, repo, t, origin, log }: WorkshopBotParts) {
  const gemini = readGeminiConfig()
  const speech = readSpeechConfig()
  const geminiLog = log.child('gemini')
  const voiceLog = log.child('voice')
  return new WorkshopBot({
    voice: speech
      ? new VoiceReplier(
          new GeminiSpeech(speech.apiKey, speech.model, speech.voice, (message) => void voiceLog.warn(message)),
          client,
          t.workshop.voiceDirection,
          voiceLog,
        )
      : null,
    client,
    repo,
    memory: new WorkshopMemory(supabase),
    conversation: new WorkshopConversation(supabase),
    assistant: gemini
      ? new WorkshopAssistant(new GeminiClient(gemini.apiKey, gemini.model, (message) => void geminiLog.warn(message)))
      : null,
    t,
    boardUrl: `${origin}/workshop`,
    log: log.child('workshop'),
  })
}

/** What arrived, without the content itself, so the log shows traffic at a glance. */
function describeMessage(message: IncomingMessage) {
  return {
    chat: message.chat.type,
    text: message.text ? message.text.slice(0, 80) : undefined,
    voice: Boolean(message.voice || message.audio),
    photo: Boolean(message.photo?.length),
    forwarded: Boolean(message.forward_origin),
  }
}

export async function POST(req: NextRequest) {
  const { botToken, orderChatIds } = readTelegramConfig()
  if (!botToken) return NextResponse.json({ ok: false }, { status: 503 })

  if (req.headers.get('x-telegram-bot-api-secret-token') !== webhookSecret(botToken)) {
    return NextResponse.json({ ok: false }, { status: 401 })
  }

  const update = (await req.json()) as TelegramUpdate
  const senderId = update.message?.from?.id ?? update.callback_query?.from.id
  if (!update.message && !update.callback_query) return NextResponse.json({ ok: true })

  let log = new AppLogger(null, 'webhook')
  // Telegram retries any update that does not get a 200, so failures are logged, not returned.
  try {
    const supabase = createAdminClient()
    log = new AppLogger(supabase, 'webhook')
    const client = new TelegramClient(botToken)
    const t = getDictionary(await readSiteLocale(supabase))
    const workshopRepo = new WorkshopRepository(supabase)
    const workshop = await isWorkshopUser(senderId, workshopRepo)

    await log.info(update.callback_query ? 'callback' : 'message', {
      senderId,
      route: workshop ? 'workshop' : 'bookstore',
      ...(update.message ? describeMessage(update.message) : { data: update.callback_query?.data }),
    })

    if (workshop) {
      const bot = workshopBot({ client, supabase, repo: workshopRepo, t, origin: req.nextUrl.origin, log })
      if (update.callback_query) await bot.handleCallback(update.callback_query)
      else if (update.message) await bot.handleMessage(update.message)
      return NextResponse.json({ ok: true })
    }

    if (!update.message) {
      if (update.callback_query) await client.answerCallbackQuery(update.callback_query.id)
      return NextResponse.json({ ok: true })
    }

    const bot = new OrderBot({
      client,
      books: new SupabaseBookRepository(supabase),
      sessions: new SupabaseBotSessionStore(supabase),
      orders: new SupabaseOrderRepository(supabase),
      notifier: new OrderNotifier(client, orderChatIds, t),
      t,
    })
    await bot.handle(update.message)
  } catch (error) {
    await log.error('Telegram webhook failed', { senderId, error })
  }
  return NextResponse.json({ ok: true })
}
