import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { GeminiClient, readGeminiConfig } from '@/lib/ai/gemini'
import { SupabaseBookRepository } from '@/lib/books/book-repository'
import { Dictionary, getDictionary } from '@/lib/i18n'
import { OrderNotifier } from '@/lib/orders/order-notifier'
import { SupabaseOrderRepository } from '@/lib/orders/order-repository'
import { readSiteLocale } from '@/lib/settings/site-settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { webhookSecret } from '@/lib/telegram/bot-link'
import { SupabaseBotSessionStore } from '@/lib/telegram/bot-sessions'
import { TelegramClient, TelegramUpdate } from '@/lib/telegram/client'
import { readTelegramConfig } from '@/lib/telegram/config'
import { OrderBot } from '@/lib/telegram/order-bot'
import { isWorkshopUser } from '@/lib/workshop/access'
import { WorkshopAssistant } from '@/lib/workshop/assistant'
import { WorkshopMemory } from '@/lib/workshop/memory'
import { WorkshopRepository } from '@/lib/workshop/repository'
import { WorkshopBot } from '@/lib/workshop/workshop-bot'

// Voice notes go through Gemini, which can take several seconds and falls back between models.
export const maxDuration = 60

function workshopBot(client: TelegramClient, supabase: SupabaseClient, repo: WorkshopRepository, t: Dictionary, origin: string) {
  const gemini = readGeminiConfig()
  return new WorkshopBot({
    client,
    repo,
    memory: new WorkshopMemory(supabase),
    assistant: gemini ? new WorkshopAssistant(new GeminiClient(gemini.apiKey, gemini.model)) : null,
    t,
    boardUrl: `${origin}/workshop`,
  })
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

  // Telegram retries any update that does not get a 200, so failures are logged, not returned.
  try {
    const supabase = createAdminClient()
    const client = new TelegramClient(botToken)
    const t = getDictionary(await readSiteLocale(supabase))
    const workshopRepo = new WorkshopRepository(supabase)

    if (await isWorkshopUser(senderId, workshopRepo)) {
      const bot = workshopBot(client, supabase, workshopRepo, t, req.nextUrl.origin)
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
    console.error('Telegram webhook failed:', error)
  }
  return NextResponse.json({ ok: true })
}
