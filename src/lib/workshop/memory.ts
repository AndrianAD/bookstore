import type { SupabaseClient } from '@supabase/supabase-js'

/** Sections of the memory document, in the order they appear. Headings are what the owner reads and edits. */
export const MEMORY_SECTIONS = {
  style: 'Стиль відповідей',
  company: 'Компанія',
  owner: 'Власник',
  team: 'Команда',
  suppliers: 'Постачальники',
  rules: 'Ціни та правила',
  clients: 'Особливості клієнтів',
  other: 'Інше',
} as const

export type MemorySection = keyof typeof MEMORY_SECTIONS
export const MEMORY_SECTION_KEYS = Object.keys(MEMORY_SECTIONS) as MemorySection[]

export interface MemoryFact {
  section: MemorySection
  fact: string
}

/** Keeps the prompt affordable; the owner is asked to tidy the document when it grows past this. */
export const MEMORY_SOFT_LIMIT = 12_000

const NON_WORD = new RegExp('[^\\p{L}\\p{N}]+', 'gu')
const normalize = (value: string) => value.toLowerCase().replace(NON_WORD, ' ').trim()

/**
 * Adds facts as bullets under their section headings and skips ones already written down.
 * Unknown headings the owner added by hand are left alone.
 */
export function mergeFacts(content: string, facts: MemoryFact[]) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const known = new Set(lines.map((line) => normalize(line.replace(/^\s*[-*]\s*/, ''))))
  const added: MemoryFact[] = []

  for (const { section, fact } of facts) {
    const text = fact.trim().replace(/\s+/g, ' ')
    if (!text || known.has(normalize(text))) continue

    const heading = `# ${MEMORY_SECTIONS[section]}`
    let start = lines.findIndex((line) => line.trim().toLowerCase() === heading.toLowerCase())
    if (start === -1) {
      lines.push('', heading)
      start = lines.length - 1
    }
    let end = start + 1
    while (end < lines.length && !lines[end].startsWith('#')) end++
    while (end > start + 1 && lines[end - 1].trim() === '') end--

    lines.splice(end, 0, `- ${text}`)
    known.add(normalize(text))
    added.push({ section, fact: text })
  }

  return { content: lines.join('\n').replace(/\n{3,}/g, '\n\n'), added }
}

export class WorkshopMemory {
  constructor(private readonly supabase: SupabaseClient) {}

  async read() {
    const { data, error } = await this.supabase.from('workshop_memory').select('content').eq('id', 1).maybeSingle()
    if (error) throw new Error(error.message)
    return (data?.content as string | undefined) ?? ''
  }

  async write(content: string) {
    const { error } = await this.supabase
      .from('workshop_memory')
      .upsert({ id: 1, content, updated_at: new Date().toISOString() })
    if (error) throw new Error(error.message)
  }

  /** Returns the facts that were actually new. */
  async remember(facts: MemoryFact[]) {
    if (facts.length === 0) return []
    const current = await this.read()
    const { content, added } = mergeFacts(current, facts)
    if (added.length) await this.write(content)
    return added
  }
}
