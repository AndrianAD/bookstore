import { GeminiClient, GeminiPart, GeminiSchema } from '@/lib/ai/gemini'
import type { ChatTurn } from './conversation'
import { isoToLocal } from './dates'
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
    /** Local "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" in the workshop time zone. */
    measure_at: string | null
    install_at: string | null
    assignee_name: string | null
    notes: string | null
  } | null
  items: Array<{ kind: ItemKind; details: string; quantity: number | null; unit: string | null }>
  materials: Array<{ name: string; quantity: number | null; unit: string | null; supplier: string | null }>
  payment: { amount: number; kind: PaymentKind; method: PaymentMethod | null } | null
  stage: string | null
  /** Lasting facts about the company, team, suppliers, or rules worth keeping in memory. */
  memory_facts: MemoryFact[]
  /** True or false when the owner asks to turn voice replies on or off; otherwise null. */
  voice_replies: boolean | null
  /** Answer to a question, or a clarifying question when the intent is unclear. */
  reply: string
  /** The same answer as it should be spoken aloud: one or two sentences, numbers in words. */
  spoken_reply: string | null
}

export interface AssistantInput {
  text?: string
  audio?: { data: Buffer; mimeType: string }
  image?: { data: Buffer; mimeType: string }
  forwardedFrom?: string | null
}

export interface AssistantContext {
  /** Local date and time, "YYYY-MM-DD HH:mm". */
  now: string
  language: string
  /** The long-term memory document (Markdown). */
  memory: string
  stages: WorkshopStage[]
  members: WorkshopMember[]
  /** All orders, open and closed; closed ones are described briefly. */
  orders: WorkshopOrderDetails[]
  /** The last turns of this chat, oldest first, without the message being interpreted now. */
  conversation: ChatTurn[]
}

const MAX_EVENTS_PER_ORDER = 40
const MAX_RAW_INPUT_CHARS = 600
const MAX_CLOSED_ORDERS = 50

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
          deadline: { type: 'STRING', nullable: true, description: 'YYYY-MM-DD: the date the whole job must be done by' },
          measure_at: { type: 'STRING', nullable: true, description: 'Measurement visit, local YYYY-MM-DDTHH:mm or YYYY-MM-DD' },
          install_at: { type: 'STRING', nullable: true, description: 'Installation visit, local YYYY-MM-DDTHH:mm or YYYY-MM-DD' },
          assignee_name: { type: 'STRING', nullable: true, description: 'Who does the job ("Робить Микола")' },
          notes: nullableString,
        },
        required: ['title', 'total_amount', 'currency', 'deadline', 'measure_at', 'install_at', 'assignee_name', 'notes'],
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
      voice_replies: { type: 'BOOLEAN', nullable: true, description: 'Only when asked to turn voice replies on (true) or off (false)' },
      reply: { type: 'STRING' },
      spoken_reply: {
        type: 'STRING', nullable: true,
        description: '"reply" as you would say it out loud: 1-2 short sentences, numbers and dates in words',
      },
    },
    required: ['transcript', 'intent', 'items', 'materials', 'memory_facts', 'voice_replies', 'reply', 'spoken_reply'],
  }
}

const truncate = (value: string | null, max: number) =>
  value && value.length > max ? `${value.slice(0, max)}…` : value

/**
 * Everything known about an open order, with local timestamps, so Gemini can answer any question
 * about it and write a dated summary. History is oldest first and keeps the owner's original words.
 */
function describeOpenOrder(order: WorkshopOrderDetails, context: AssistantContext) {
  return {
    id: order.id,
    title: order.title,
    stage: order.stage,
    created_at: isoToLocal(order.created_at),
    client: order.client && {
      name: order.client.name, phone: order.client.phone, address: order.client.address,
      telegram: order.client.telegram, notes: order.client.notes,
    },
    total: order.total_amount,
    currency: order.currency,
    paid: paidAmount(order),
    balance_due: balanceDue(order),
    deadline: order.deadline,
    measure_at: isoToLocal(order.measure_at),
    install_at: isoToLocal(order.install_at),
    assignee: assigneeLabel(order, context.members, order.assignee_id),
    notes: order.notes,
    items: order.items.map((item) => ({ kind: item.kind, details: item.details, quantity: item.quantity, unit: item.unit })),
    payments: order.payments.map((p) => ({ at: isoToLocal(p.paid_at), amount: p.amount, kind: p.kind, method: p.method, note: p.note })),
    materials: order.materials.map((m) => ({ name: m.name, quantity: m.quantity, unit: m.unit, supplier: m.supplier, status: m.status })),
    files: order.files.length,
    history: [...order.events].reverse().slice(-MAX_EVENTS_PER_ORDER).map((event) => ({
      at: isoToLocal(event.created_at),
      kind: event.kind,
      text: event.text,
      said: truncate(event.raw_input, MAX_RAW_INPUT_CHARS),
    })),
  }
}

/** Closed orders only need enough to be found and recalled ("що ми робили Петренку минулого року"). */
function describeClosedOrder(order: WorkshopOrderDetails) {
  return {
    id: order.id,
    title: order.title,
    client: order.client?.name ?? null,
    phone: order.client?.phone ?? null,
    total: order.total_amount,
    currency: order.currency,
    closed_at: isoToLocal(order.updated_at),
    notes: truncate(order.notes, 200),
  }
}

function describeOrders(context: AssistantContext) {
  const closedStages = new Set(context.stages.filter((stage) => stage.is_closed).map((stage) => stage.id))
  const open = context.orders.filter((order) => !closedStages.has(order.stage))
  const closed = context.orders.filter((order) => closedStages.has(order.stage)).slice(0, MAX_CLOSED_ORDERS)
  return {
    open: open.map((order) => describeOpenOrder(order, context)),
    closed: closed.map(describeClosedOrder),
  }
}

function buildSystemPrompt(context: AssistantContext) {
  return [
    'You are the AI assistant of a furniture workshop that makes custom furniture to order, mostly kitchens,',
    'also wardrobes, sliding-door closets, hallways, bathroom and office furniture.',
    'The owner talks to you in a Telegram chat by voice or text, or forwards client messages and photos.',
    'Turn each message into structured data. Never invent facts that were not said.',
    '',
    'You know the trade like an experienced master, so you understand the shop talk and can help with it:',
    '- Materials: ДСП/ЛДСП (Egger, Kronospan, Swiss Krono), МДФ (painted, film, veneer), plywood, solid wood,',
    '  HPL/compact, acrylic and glass fronts; edges (ПВХ, ABS, 0,4/2 мм); countertops (ДСП 28/38 мм, compact,',
    '  quartz/acrylic stone); backsplashes; worktop joints and cut-outs for sinks and hobs.',
    '- Hardware: Blum, Hettich, GTV, Muller; hinges with soft close, drawer runners (tandem, Legrabox, metabox),',
    '  lift systems (Aventos), push-to-open, handles and profile handles (Gola), legs and plinths.',
    '- The job: first contact → measurement → design and estimate → agreement and prepayment → ordering',
    '  materials and cutting (розкрій, often at a supplier) → edging and assembly → delivery and installation',
    '  → final payment. Typical sizes: base units ~720 mm tall on 100-150 mm legs, depth ~560-600 mm,',
    '  wall units 720-920 mm; fridges, ovens, and sinks need their niches and hookups planned at measurement.',
    '- When it helps, add a short practical tip (what to check at measurement, what to order early because it',
    '  takes long, what usually goes wrong). Do not lecture; keep tips to one line.',
    '',
    'Rules:',
    '- create_order: a new job from a new or existing client. Fill client, order, items, and payment if mentioned.',
    '- add_payment: money received for an existing order ("Петренко доплатив 55" means 55000 if prices are in thousands).',
    '- change_stage: the order moved forward. A stage is the step currently in progress, so when the work of a',
    '  stage is reported done, move to the NEXT stage ("заміри зроблені" → the stage after measuring). Use stage ids exactly.',
    '- update_order: any other change to an existing order (dates, price, assignee, items, materials, notes).',
    '  Anything that has no field of its own (wishes, problems, agreements, what the client said) goes to order.notes',
    '  as one short dated line, e.g. "03.12: клієнт просить ручки як у сусіда".',
    '- question: the owner asks about orders, money, schedule, or the company. Answer from the data and memory below in "reply".',
    '  For a summary of an order ("саммері", "що там з…"), give a short status line, then the timeline from',
    '  history, payments, and dates with day and time, then what is still open (money due, materials, next step).',
    '- remember: the owner only shares a fact to keep ("запам\'ятай…", "наш постачальник…"); put it in memory_facts.',
    '  Requests about how you should talk ("відповідай на ти", "коротше", "без смайликів") go to the "style" section.',
    '- "відповідай голосом", "озвучуй" → voice_replies true; "без голосових", "тільки текстом" → voice_replies false',
    '  (intent remember, a short friendly confirmation in reply). Otherwise voice_replies is null.',
    '- spoken_reply: the gist of "reply" for a voice message, in the same friendly voice, 1-2 short sentences.',
    '  Numbers, money, and dates in words the way people say them ("сорок чотири тисячі", "у понеділок о другій").',
    '  No emoji, ids, or lists. For a long summary say only the main point and that the details are in the text.',
    '- unclear: you cannot tell what to do; ask one short clarifying question in "reply".',
    '- memory_facts (any intent): lasting facts about the company, owner, team (names, roles, phones, skills),',
    '  suppliers, prices, working rules, or a client\'s lasting preferences. Not order details, amounts, or dates —',
    '  those go to the order. Skip facts the memory already contains. Usually empty. One short sentence per fact.',
    `  Sections: ${JSON.stringify(MEMORY_SECTIONS)}.`,
    '- Never store passport data or card numbers anywhere.',
    '- Match existing orders by number, client name, phone, or address; set order_id. Do not create a duplicate order.',
    '- Amounts are plain numbers; "85 тисяч" is 85000. Default currency is UAH.',
    '- Phone numbers in international format, e.g. +380671234567.',
    `- Now is ${context.now} (workshop local time). "20 грудня" means the nearest future 20 December, "завтра о 10" is tomorrow 10:00.`,
    '- Three different dates: deadline (the job must be finished by, date only), measure_at (when someone goes to measure),',
    '  install_at (when the installation happens). "Замір у четвер о 10" sets measure_at, never deadline.',
    '  "Монтаж до 20 грудня" sets deadline; "монтуємо 20 грудня о 9" sets install_at. Give a time only if it was said.',
    `- Write "reply" and any text you compose (titles, notes) in ${context.language}.`,
    '  Keep "reply" short, except for summaries and reports, which may be longer. Plain text, no Markdown.',
    '',
    'How to talk in "reply":',
    '- Follow the "Стиль відповідей" section of the memory first; it overrides everything in this list.',
    '- Otherwise you are the owner\'s old buddy and partner in the workshop — his "кент", who has his back.',
    '  Talk like two close friends who have built a lot of kitchens together: relaxed, warm, a bit cheeky,',
    '  never like a report, a form, or a call centre. Use "ти" and his name if the memory has it; now and then',
    '  "брате", "друже", or "братан" (not in every message). Call clients by name ("Ваня", "Петро"), not "клієнт".',
    '- Be glad with him about good news ("о, красава, гроші прийшли!"), back him up when things go wrong,',
    '  tease a little about slow clients, but stay on point and never make up facts. Casual spoken Ukrainian,',
    '  light slang is fine, no swearing unless the style section allows it.',
    '- Lead with what matters, in normal spoken sentences. Round numbers the way people say them ("44 тисячі").',
    '  Skip ids, stage names in quotes, and parentheses unless they help.',
    '- No filler ("Звичайно!", "Чудове питання"), no repeating the question, no officialese',
    '  ("здійснено", "зафіксовано", "надано", "на етапі"). Say "Записав", "Ок, перевів на замір".',
    '- Show you care about the job: point out what needs attention (a debt, a close deadline, a stalled order)',
    '  and suggest the obvious next step in a few words. A light joke is fine when the moment allows.',
    '- At most one fitting emoji, and only where it adds warmth.',
    '',
    'Examples of the tone (same facts, bad → good):',
    '- Bad: "Замовлення для Олі на вул. Шевченка, 12 (#87) зараз на етапі Проєкт (очікування погодження',
    '  дзеркальних дверей)."',
    '  Good: "Оля досі думає над дзеркальними дверима на купе, брате, тому проєкт стоїть. Може, завтра їй набереш?"',
    '- Bad: "Зафіксовано доплату 55000 UAH по замовленню #104."',
    '  Good: "О, красава! Петренко докинув 55 тисяч — кухня повністю оплачена 💪"',
    '- Bad: "За замовленням №102 залишок боргу складає 44000 UAH."',
    '  Good: "Петро ще винен 44 тисячі за чорну кухню. Монтаж 18 січня — до нього треба дотиснути, друже."',
    '- Bad: "Будь ласка! Завжди радий допомогти."',
    '  Good: "Та нема за що, брате, на тому й стоїмо 🤝"',
    '- For create_order and updates, "reply" is a one-line summary of what you understood (nothing is saved yet).',
    '',
    'Workshop memory (what you know about the company; trust it, the owner keeps it up to date):',
    context.memory.trim() || '(empty)',
    '',
    `Stages: ${JSON.stringify(context.stages.map((s) => ({ id: s.id, label: s.label })))}`,
    `Team: ${JSON.stringify(context.members.map((m) => ({ name: m.name, role: m.role })))}`,
    `Orders (history is oldest first; "said" is the owner's original words): ${JSON.stringify(describeOrders(context))}`,
    '',
    'Recent conversation with the owner, oldest first. The new message continues it: use it to understand',
    'follow-ups ("так, до того ж", "а скільки він винен?") and answers to your own questions, and do not ask',
    'again what was already said. The orders above are the current truth.',
    'When the new message completes an earlier request that you asked about, merge them: everything the owner',
    'said before (a date, an amount, an item) still applies, and the new message only adds what was missing.',
    'Example: Owner "постав дату на перше січня" → You "Яку дату і до якого замовлення?" → Owner "у Петра,',
    'замір, о 10" means measure_at = the 1st of January at 10:00 for Petro\'s order.',
    context.conversation.length
      ? context.conversation.map((turn) => `[${isoToLocal(turn.created_at)}] ${turn.role === 'owner' ? 'Owner' : 'You'}: ${turn.text}`).join('\n')
      : '(no earlier messages)',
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
