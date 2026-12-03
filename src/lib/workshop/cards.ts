import type { Dictionary } from '@/lib/i18n'
import { InlineKeyboardMarkup, escapeHtml } from '@/lib/telegram/client'
import type { Interpretation } from './assistant'
import { formatLocal, localToIso } from './dates'
import {
  ItemKind, WorkshopCurrency, WorkshopMember, WorkshopOrderDetails, WorkshopStage, assigneeLabel, balanceDue, paidAmount,
} from './types'

const CURRENCY_SYMBOLS: Record<WorkshopCurrency, string> = { UAH: '₴', EUR: '€', USD: '$' }

export function formatMoney(amount: number, currency: WorkshopCurrency = 'UAH') {
  return `${amount.toLocaleString('uk-UA', { maximumFractionDigits: 2 })} ${CURRENCY_SYMBOLS[currency]}`
}

export function formatDate(isoDate: string) {
  const [year, month, day] = isoDate.slice(0, 10).split('-')
  return `${day}.${month}.${year}`
}

/** The fields an order card shows, whether it is a saved order or a draft awaiting confirmation. */
interface CardView {
  id: number | null
  title: string | null
  stageLabel: string | null
  client: { name: string | null; phone: string | null; address: string | null } | null
  total: number | null
  paid: number
  currency: WorkshopCurrency
  deadline: string | null
  measureAt: string | null
  installAt: string | null
  assignee: string | null
  items: Array<{ kind: ItemKind; details: string }>
  notes: string | null
}

/** Long notes would push the buttons off screen; the full text is on the board and in summaries. */
const NOTES_PREVIEW_CHARS = 400

function renderCard(view: CardView, t: Dictionary) {
  const w = t.workshop
  const header = [view.id ? `#${view.id}` : null, escapeHtml(view.title || w.noTitle)].filter(Boolean).join(' · ')
  const lines = [`<b>${header}</b>`]

  if (view.stageLabel) lines.push(`🏷 ${escapeHtml(view.stageLabel)}`)
  if (view.client?.name || view.client?.phone) {
    lines.push(`👤 ${[view.client.name, view.client.phone].filter(Boolean).map((v) => escapeHtml(v!)).join(' · ')}`)
  }
  if (view.client?.address) lines.push(`📍 ${escapeHtml(view.client.address)}`)

  if (view.total !== null || view.paid > 0) {
    const money = [view.total !== null ? formatMoney(view.total, view.currency) : null]
    if (view.paid > 0) money.push(`${w.paid} ${formatMoney(view.paid, view.currency)}`)
    if (view.total !== null && view.paid > 0) money.push(`${w.due} ${formatMoney(Math.max(0, view.total - view.paid), view.currency)}`)
    lines.push(`💰 ${money.filter(Boolean).join(' · ')}`)
  }
  if (view.measureAt) lines.push(`📏 ${w.measure}: ${formatLocal(view.measureAt)}`)
  if (view.installAt) lines.push(`🛠 ${w.install}: ${formatLocal(view.installAt)}`)
  if (view.deadline) lines.push(`📅 ${w.until} ${formatDate(view.deadline)}`)
  if (view.assignee) lines.push(`🔧 ${escapeHtml(view.assignee)}`)

  if (view.items.length) {
    lines.push('')
    for (const item of view.items) lines.push(`• <b>${w.itemKinds[item.kind]}:</b> ${escapeHtml(item.details)}`)
  }
  if (view.notes?.trim()) {
    const notes = view.notes.trim()
    const preview = notes.length > NOTES_PREVIEW_CHARS ? `${notes.slice(0, NOTES_PREVIEW_CHARS)}…` : notes
    lines.push('', `📝 <i>${escapeHtml(preview)}</i>`)
  }
  return lines.join('\n')
}

export function renderOrderCard(order: WorkshopOrderDetails, stages: WorkshopStage[], members: WorkshopMember[], t: Dictionary) {
  return renderCard({
    id: order.id,
    title: order.title,
    stageLabel: stages.find((stage) => stage.id === order.stage)?.label ?? order.stage,
    client: order.client,
    total: order.total_amount === null ? null : Number(order.total_amount),
    paid: paidAmount(order),
    currency: order.currency,
    deadline: order.deadline,
    measureAt: order.measure_at,
    installAt: order.install_at,
    assignee: assigneeLabel(order, members, order.assignee_id),
    items: order.items,
    notes: order.notes,
  }, t)
}

export function renderDraftCard(draft: Interpretation, stages: WorkshopStage[], t: Dictionary) {
  const card = renderCard({
    id: null,
    title: draft.order?.title ?? null,
    stageLabel: stages.find((stage) => stage.id === (draft.stage ?? stages[0]?.id))?.label ?? null,
    client: draft.client,
    total: draft.order?.total_amount ?? null,
    paid: draft.payment?.amount ?? 0,
    currency: draft.order?.currency ?? 'UAH',
    deadline: draft.order?.deadline ?? null,
    measureAt: localToIso(draft.order?.measure_at),
    installAt: localToIso(draft.order?.install_at),
    assignee: draft.order?.assignee_name ?? null,
    items: draft.items,
    notes: draft.order?.notes ?? null,
  }, t)
  return `${card}\n\n<b>${t.workshop.confirmTitle}</b>`
}

/** Callback data stays under Telegram's 64-byte limit: a uuid draft id is 36 characters. */
export const CALLBACK = {
  confirm: (draftId: string) => `wk:ok:${draftId}`,
  cancel: (draftId: string) => `wk:no:${draftId}`,
  stage: (orderId: number, stageId: string) => `wk:st:${orderId}:${stageId}`,
  paid: (orderId: number) => `wk:pd:${orderId}`,
}

export type ParsedCallback =
  | { action: 'confirm' | 'cancel'; draftId: string }
  | { action: 'stage'; orderId: number; stageId: string }
  | { action: 'paid'; orderId: number }

export function parseCallback(data: string | undefined): ParsedCallback | null {
  const [prefix, action, a, b] = data?.split(':') ?? []
  if (prefix !== 'wk') return null
  if (action === 'ok' && a) return { action: 'confirm', draftId: a }
  if (action === 'no' && a) return { action: 'cancel', draftId: a }
  if (action === 'st' && a && b) return { action: 'stage', orderId: Number(a), stageId: b }
  if (action === 'pd' && a) return { action: 'paid', orderId: Number(a) }
  return null
}

export function draftKeyboard(draftId: string, t: Dictionary): InlineKeyboardMarkup {
  return { inline_keyboard: [[
    { text: t.workshop.confirm, callback_data: CALLBACK.confirm(draftId) },
    { text: t.workshop.cancel, callback_data: CALLBACK.cancel(draftId) },
  ]] }
}

export function orderKeyboard(order: WorkshopOrderDetails, stages: WorkshopStage[], boardUrl: string | null, t: Dictionary): InlineKeyboardMarkup {
  const current = stages.findIndex((stage) => stage.id === order.stage)
  const next = current >= 0 ? stages[current + 1] : undefined
  const due = balanceDue(order)

  const row = []
  if (next) row.push({ text: t.workshop.nextStage(next.label), callback_data: CALLBACK.stage(order.id, next.id) })
  if (due !== null && due > 0) row.push({ text: t.workshop.markPaid, callback_data: CALLBACK.paid(order.id) })

  const rows: InlineKeyboardMarkup['inline_keyboard'] = row.length ? [row] : []
  if (boardUrl) rows.push([{ text: t.workshop.openBoard, url: `${boardUrl}/orders/${order.id}` }])
  return { inline_keyboard: rows }
}
