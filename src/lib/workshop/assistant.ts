import { GeminiClient, GeminiPart, GeminiSchema } from '@/lib/ai/gemini'
import { MEMORY_SECTION_KEYS, MEMORY_SECTIONS, MemoryFact } from './memory'
import {
  ITEM_KINDS, ItemKind, PAYMENT_METHODS, PaymentKind, PaymentMethod, WorkshopCurrency, WorkshopMember,
  WorkshopOrderDetails, WorkshopStage, assigneeLabel, balanceDue, paidAmount,
} from './types'

export type Intent = 'create_order' | 'update_order' | 'add_payment' | 'change_stage' | 'question' | 'remember' | 'unclear'

/** What Gemini understood from one message. Every field it could not hear is null or empty. */
export interface Interpretation {
  transcript: string
  intent: Intent
  order_id: number | null
  client: { name: string | null; phone: string | null; address: string | null; telegram: string | null } | null
  order: {
    title: string | null
    total_amount: number | null
    currency: WorkshopCurrency | null
    deadline: string | null
    assignee_name: string | null
    notes: string | null
  } | null
  items: Array<{ kind: ItemKind; details: string; quantity: number | null; unit: string | null }>
  materials: Array<{ name: string; quantity: number | null; unit: string | null; supplier: string | null }>
  payment: { amount: number; kind: PaymentKind; method: PaymentMethod | null } | null
  stage: string | null
  /** Lasting facts about the company, team, suppliers, or rules worth keeping in memory. */
  memory_facts: MemoryFact[]
  /** Answer to a question, or a clarifying question when the intent is unclear. */
  reply: string
}

export interface AssistantInput {
  text?: string
  audio?: { data: Buffer; mimeType: string }
  image?: { data: Buffer; mimeType: string }
  forwardedFrom?: string | null
}

export interface AssistantContext {
  today: string
  language: string
  /** The long-term memory document (Markdown). */
  memory: string
  stages: WorkshopStage[]
  members: WorkshopMember[]
  orders: WorkshopOrderDetails[]
}

const nullableString: GeminiSchema = { type: 'STRING', nullable: true }
const nullableNumber: GeminiSchema = { type: 'NUMBER', nullable: true }

function buildSchema(stageIds: string[]): GeminiSchema {
  return {
    type: 'OBJECT',
    properties: {
      transcript: { type: 'STRING', description: 'Exact transcript of the voice message, or the text as received' },
      intent: { type: 'STRING', enum: ['create_order', 'update_order', 'add_payment', 'change_stage', 'question', 'remember', 'unclear'] },
      order_id: { type: 'INTEGER', nullable: true, description: 'Number of the existing order the message is about' },
      client: {
        type: 'OBJECT', nullable: true,
        properties: {
          name: nullableString,
          phone: nullableString,
          address: { type: 'STRING', nullable: true, description: 'City, street, building, apartment' },
          telegram: nullableString,
        },
        // Listing every field makes lighter fallback models fill each one instead of skipping it.
        required: ['name', 'phone', 'address', 'telegram'],
      },
      order: {
        type: 'OBJECT', nullable: true,
        properties: {
          title: { type: 'STRING', nullable: true, description: 'Short and specific, e.g. "Кухня кутова 3,2×1,8"' },
          total_amount: nullableNumber,
          currency: { type: 'STRING', enum: ['UAH', 'EUR', 'USD'], nullable: true },
          deadline: { type: 'STRING', nullable: true, description: 'YYYY-MM-DD, e.g. the installation date' },
          assignee_name: { type: 'STRING', nullable: true, description: 'Who does the job ("Робить Микола")' },
          notes: nullableString,
        },
        required: ['title', 'total_amount', 'currency', 'deadline', 'assignee_name', 'notes'],
      },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            kind: { type: 'STRING', enum: ITEM_KINDS },
            details: { type: 'STRING' },
            quantity: nullableNumber,
            unit: nullableString,
          },
          required: ['kind', 'details'],
        },
      },
      materials: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { name: { type: 'STRING' }, quantity: nullableNumber, unit: nullableString, supplier: nullableString },
          required: ['name'],
        },
      },
      payment: {
        type: 'OBJECT', nullable: true,
        properties: {
          amount: { type: 'NUMBER' },
          kind: { type: 'STRING', enum: ['prepayment', 'payment'] },
          method: { type: 'STRING', enum: PAYMENT_METHODS, nullable: true },
        },
        required: ['amount', 'kind'],
      },
      stage: { type: 'STRING', enum: stageIds, nullable: true },
      memory_facts: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { section: { type: 'STRING', enum: MEMORY_SECTION_KEYS }, fact: { type: 'STRING' } },
          required: ['section', 'fact'],
        },
      },
      reply: { type: 'STRING' },
    },
    required: ['transcript', 'intent', 'items', 'materials', 'memory_facts', 'reply'],
  }
}

/** A compact view of open orders so Gemini can match "Петренко" to an order and answer questions. */
function describeOrders(context: AssistantContext) {
  return context.orders.map((order) => ({
    id: order.id,
    title: order.title,
    stage: order.stage,
    client: order.client ? { name: order.client.name, phone: order.client.phone, address: order.client.address } : null,
    total: order.total_amount,
    currency: order.currency,
    paid: paidAmount(order),
    balance_due: balanceDue(order),
    deadline: order.deadline,
    assignee: assigneeLabel(order, context.members, order.assignee_id),
    items: order.items.map((item) => item.details),
    materials: order.materials.map((m) => `${m.name} (${m.status})`),
    last_events: order.events.slice(0, 3).map((event) => event.text),
  }))
}

function buildSystemPrompt(context: AssistantContext) {
  return [
    'You are the assistant of a small furniture workshop (kitchens, wardrobes, custom furniture).',
    'The owner talks to you in a Telegram chat by voice or text, or forwards client messages and photos.',
    'Turn each message into structured data. Never invent facts that were not said.',
    '',
    'Rules:',
    '- create_order: a new job from a new or existing client. Fill client, order, items, and payment if mentioned.',
    '- add_payment: money received for an existing order ("Петренко доплатив 55" means 55000 if prices are in thousands).',
    '- change_stage: the order moved forward. A stage is the step currently in progress, so when the work of a',
    '  stage is reported done, move to the NEXT stage ("заміри зроблені" → the stage after measuring). Use stage ids exactly.',
    '- update_order: any other change to an existing order (new deadline, price, assignee, items, materials).',
    '- question: the owner asks about orders, money, schedule, or the company. Answer from the data and memory below in "reply".',
    '- remember: the owner only shares a fact to keep ("запам\'ятай…", "наш постачальник…"); put it in memory_facts.',
    '- unclear: you cannot tell what to do; ask one short clarifying question in "reply".',
    '- memory_facts (any intent): lasting facts about the company, owner, team (names, roles, phones, skills),',
    '  suppliers, prices, working rules, or a client\'s lasting preferences. Not order details, amounts, or dates —',
    '  those go to the order. Skip facts the memory already contains. Usually empty. One short sentence per fact.',
    `  Sections: ${JSON.stringify(MEMORY_SECTIONS)}.`,
    '- Never store passport data or card numbers anywhere.',
    '- Match existing orders by number, client name, phone, or address; set order_id. Do not create a duplicate order.',
    '- Amounts are plain numbers; "85 тисяч" is 85000. Default currency is UAH.',
    '- Phone numbers in international format, e.g. +380671234567.',
    `- Dates as YYYY-MM-DD. Today is ${context.today}; "до 20 грудня" means the nearest future 20 December.`,
    `- Write "reply" and any text you compose (titles, notes) in ${context.language}. Keep "reply" short.`,
    '- For create_order and updates, "reply" is a one-line summary of what you understood (nothing is saved yet).',
    '',
    'Workshop memory (what you know about the company; trust it, the owner keeps it up to date):',
    context.memory.trim() || '(empty)',
    '',
    `Stages: ${JSON.stringify(context.stages.map((s) => ({ id: s.id, label: s.label })))}`,
    `Team: ${JSON.stringify(context.members.map((m) => ({ name: m.name, role: m.role })))}`,
    `Open orders: ${JSON.stringify(describeOrders(context))}`,
  ].join('\n')
}

export class WorkshopAssistant {
  constructor(private readonly gemini: GeminiClient) {}

  interpret(input: AssistantInput, context: AssistantContext) {
    const parts: GeminiPart[] = []
    if (input.forwardedFrom) parts.push({ text: `Forwarded message from: ${input.forwardedFrom}` })
    if (input.text) parts.push({ text: input.text })
    if (input.audio) parts.push({ inlineData: { mimeType: input.audio.mimeType, data: input.audio.data.toString('base64') } })
    if (input.image) parts.push({ inlineData: { mimeType: input.image.mimeType, data: input.image.data.toString('base64') } })

    return this.gemini.generateJson<Interpretation>({
      system: buildSystemPrompt(context),
      parts,
      schema: buildSchema(context.stages.map((stage) => stage.id)),
    })
  }
}
