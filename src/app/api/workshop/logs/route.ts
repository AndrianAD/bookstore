import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { readGeminiConfig } from '@/lib/ai/gemini'
import { logsAccessToken } from '@/lib/logger'
import { createAdminClient } from '@/lib/supabase/admin'
import { TelegramClient } from '@/lib/telegram/client'
import { readTelegramConfig } from '@/lib/telegram/config'

const RETENTION_DAYS = 14
const MAX_LIMIT = 200

function authorized(req: NextRequest) {
  const gemini = readGeminiConfig()
  const given = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
  if (!gemini || !given) return false
  const expected = Buffer.from(logsAccessToken(gemini.apiKey))
  const actual = Buffer.from(given)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Debug view for the developer: recent bot log lines and the Telegram webhook state.
 * GET /api/workshop/logs?limit=50&level=error&scope=webhook with "Authorization: Bearer <token>".
 */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ ok: false }, { status: 401 })

  const params = req.nextUrl.searchParams
  const limit = Math.min(Number(params.get('limit')) || 50, MAX_LIMIT)
  const supabase = createAdminClient()

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString()
  await supabase.from('workshop_logs').delete().lt('created_at', cutoff)

  let query = supabase.from('workshop_logs').select('*').order('created_at', { ascending: false }).limit(limit)
  const level = params.get('level')
  const scope = params.get('scope')
  if (level) query = query.eq('level', level)
  if (scope) query = query.like('scope', `${scope}%`)
  const logs = await query

  const { botToken } = readTelegramConfig()
  const webhook = botToken
    ? await new TelegramClient(botToken).getWebhookInfo().catch((error: Error) => ({ error: error.message }))
    : null

  return NextResponse.json({
    ok: true,
    webhook,
    env: {
      gemini: Boolean(readGeminiConfig()),
      geminiModel: readGeminiConfig()?.model ?? null,
      workshopAllowlist: (process.env.WORKSHOP_TELEGRAM_USER_IDS ?? '').split(',').filter(Boolean).length,
      serviceRole: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
    },
    logs: logs.error ? { error: logs.error.message } : logs.data,
  })
}
