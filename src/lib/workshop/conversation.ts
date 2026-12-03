import type { SupabaseClient } from '@supabase/supabase-js'

export type ChatRole = 'owner' | 'assistant'

export interface ChatTurn {
  role: ChatRole
  text: string
  created_at: string
}

/** Enough to resolve follow-ups ("а дату постав на перше"), small enough to keep prompts cheap. */
const RECENT_TURNS = 20
const RECENT_HOURS = 48
const MAX_TURN_CHARS = 1200
/** Old turns are pruned now and then so the table does not grow forever. */
const KEEP_DAYS = 30

/** The last few turns of the chat with the bot, oldest first. */
export class WorkshopConversation {
  constructor(private readonly supabase: SupabaseClient) {}

  async recent(chatId: number) {
    const since = new Date(Date.now() - RECENT_HOURS * 3_600_000).toISOString()
    const { data, error } = await this.supabase
      .from('workshop_chat_messages')
      .select('role, text, created_at')
      .eq('chat_id', chatId)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(RECENT_TURNS)
    if (error) throw new Error(error.message)
    return ((data ?? []) as ChatTurn[]).reverse()
  }

  async add(chatId: number, role: ChatRole, text: string) {
    const clean = text.trim()
    if (!clean) return
    const { error } = await this.supabase
      .from('workshop_chat_messages')
      .insert({ chat_id: chatId, role, text: clean.slice(0, MAX_TURN_CHARS) })
    if (error) throw new Error(error.message)
    if (Math.random() < 0.05) await this.prune()
  }

  private async prune() {
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString()
    await this.supabase.from('workshop_chat_messages').delete().lt('created_at', cutoff)
  }
}
