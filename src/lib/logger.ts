import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

export type LogLevel = 'info' | 'warn' | 'error'

const MAX_DATA_CHARS = 4000

/** Errors do not survive JSON.stringify, and long payloads (transcripts, prompts) are cut. */
function serialize(data: unknown): unknown {
  if (data === undefined) return null
  const json = JSON.stringify(data, (_key, value) =>
    value instanceof Error ? { name: value.name, message: value.message, stack: value.stack?.split('\n').slice(0, 6).join('\n') } : value,
  )
  if (json.length <= MAX_DATA_CHARS) return JSON.parse(json)
  return { truncated: json.slice(0, MAX_DATA_CHARS) }
}

/**
 * Logs to the Vercel console and, when a database client is given, to the workshop_logs table,
 * which can be read through /api/workshop/logs. Logging never throws.
 */
export class AppLogger {
  constructor(
    private readonly supabase: SupabaseClient | null,
    private readonly scope: string,
  ) {}

  child(scope: string) {
    return new AppLogger(this.supabase, `${this.scope}.${scope}`)
  }

  info(message: string, data?: unknown) { return this.write('info', message, data) }
  warn(message: string, data?: unknown) { return this.write('warn', message, data) }
  error(message: string, data?: unknown) { return this.write('error', message, data) }

  private async write(level: LogLevel, message: string, data: unknown) {
    const payload = serialize(data)
    const line = `[${this.scope}] ${message}`
    if (level === 'error') console.error(line, payload ?? '')
    else if (level === 'warn') console.warn(line, payload ?? '')
    else console.log(line, payload ?? '')

    if (!this.supabase) return
    try {
      await this.supabase.from('workshop_logs').insert({ level, scope: this.scope, message, data: payload })
    } catch {
      // The log table may not exist yet; the console line above is enough then.
    }
  }
}

/** Derived from the Gemini key, so reading the log needs no extra secret to configure. */
export function logsAccessToken(geminiApiKey: string) {
  return createHash('sha256').update(`workshop-logs:${geminiApiKey}`).digest('hex')
}
