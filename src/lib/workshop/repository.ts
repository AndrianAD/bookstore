import type { SupabaseClient } from '@supabase/supabase-js'
import {
  ItemKind, MaterialStatus, OrderSource, PaymentKind, PaymentMethod, WorkshopClient, WorkshopCurrency,
  WorkshopMember, WorkshopOrder, WorkshopOrderDetails, WorkshopStage,
} from './types'

const ORDER_DETAILS = `*,
  client:workshop_clients(*),
  items:workshop_order_items(*),
  payments:workshop_payments(*),
  materials:workshop_materials(*),
  events:workshop_events(*),
  files:workshop_files(*)`

export interface NewClient {
  name: string
  phone?: string | null
  address?: string | null
  telegram?: string | null
}

export interface OrderPatch {
  title?: string
  stage?: string
  total_amount?: number | null
  currency?: WorkshopCurrency
  deadline?: string | null
  measure_at?: string | null
  install_at?: string | null
  assignee_id?: string | null
  assignee_name?: string | null
  notes?: string | null
}

export interface NewOrder extends OrderPatch {
  title: string
  client_id: string | null
  source: OrderSource
}

export interface NewItem { kind: ItemKind; details: string; quantity?: number | null; unit?: string | null }
export interface NewMaterial { name: string; quantity?: number | null; unit?: string | null; supplier?: string | null; status?: MaterialStatus }
export interface NewPayment { amount: number; kind: PaymentKind; method?: PaymentMethod | null; note?: string | null }
export interface NewEvent { kind: string; text: string; raw_input?: string | null; telegram_file_id?: string | null; actor_telegram_id?: number | null }

export interface StoredDraft<T> {
  id: string
  chat_id: number
  telegram_user_id: number
  payload: T
  message_id: number | null
  created_at: string
}

function check<T>(result: { data: T; error: { message: string } | null }) {
  if (result.error) throw new Error(result.error.message)
  return result.data
}

function sortDetails(order: WorkshopOrderDetails): WorkshopOrderDetails {
  return {
    ...order,
    payments: [...order.payments].sort((a, b) => a.paid_at.localeCompare(b.paid_at)),
    events: [...order.events].sort((a, b) => b.created_at.localeCompare(a.created_at)),
  }
}

/** All database access for the workshop; works with the service role (bot) or a signed-in user (board). */
export class WorkshopRepository {
  constructor(private readonly supabase: SupabaseClient) {}

  async listStages() {
    const data = check(await this.supabase.from('workshop_stages').select('*').order('position'))
    return (data ?? []) as WorkshopStage[]
  }

  async listMembers() {
    const data = check(await this.supabase.from('workshop_members').select('*').eq('active', true).order('name'))
    return (data ?? []) as WorkshopMember[]
  }

  async findMember(telegramUserId: number) {
    const data = check(
      await this.supabase.from('workshop_members').select('*').eq('telegram_user_id', telegramUserId).eq('active', true).maybeSingle(),
    )
    return (data as WorkshopMember | null) ?? null
  }

  async listOpenOrders() {
    const stages = await this.listStages()
    const closed = stages.filter((stage) => stage.is_closed).map((stage) => stage.id)
    let query = this.supabase.from('workshop_orders').select(ORDER_DETAILS).order('deadline', { ascending: true, nullsFirst: false })
    if (closed.length) query = query.not('stage', 'in', `(${closed.join(',')})`)
    const data = check(await query)
    return ((data ?? []) as WorkshopOrderDetails[]).map(sortDetails)
  }

  async listOrders() {
    const data = check(await this.supabase.from('workshop_orders').select(ORDER_DETAILS).order('created_at', { ascending: false }))
    return ((data ?? []) as WorkshopOrderDetails[]).map(sortDetails)
  }

  async getOrder(id: number) {
    const data = check(await this.supabase.from('workshop_orders').select(ORDER_DETAILS).eq('id', id).maybeSingle())
    return data ? sortDetails(data as WorkshopOrderDetails) : null
  }

  /** Reuses a client with the same phone number so repeat customers keep one record. */
  async findOrCreateClient(client: NewClient) {
    if (client.phone) {
      const existing = check(
        await this.supabase.from('workshop_clients').select('*').eq('phone', client.phone).limit(1).maybeSingle(),
      )
      if (existing) return existing as WorkshopClient
    }
    const created = check(await this.supabase.from('workshop_clients').insert(client).select('*').single())
    return created as WorkshopClient
  }

  async updateClient(id: string, patch: Partial<NewClient>) {
    check(await this.supabase.from('workshop_clients').update(patch).eq('id', id))
  }

  async createOrder(order: NewOrder) {
    const created = check(await this.supabase.from('workshop_orders').insert(order).select('*').single())
    return created as WorkshopOrder
  }

  async updateOrder(id: number, patch: OrderPatch) {
    if (Object.keys(patch).length === 0) return
    check(await this.supabase.from('workshop_orders').update(patch).eq('id', id))
  }

  async addItems(orderId: number, items: NewItem[]) {
    if (items.length === 0) return
    check(await this.supabase.from('workshop_order_items').insert(items.map((item) => ({ ...item, order_id: orderId }))))
  }

  async addMaterials(orderId: number, materials: NewMaterial[]) {
    if (materials.length === 0) return
    check(await this.supabase.from('workshop_materials').insert(materials.map((m) => ({ ...m, order_id: orderId }))))
  }

  async setMaterialStatus(id: string, status: MaterialStatus) {
    check(await this.supabase.from('workshop_materials').update({ status }).eq('id', id))
  }

  async addPayment(orderId: number, payment: NewPayment) {
    check(await this.supabase.from('workshop_payments').insert({ ...payment, order_id: orderId }))
  }

  async addEvent(orderId: number | null, event: NewEvent) {
    check(await this.supabase.from('workshop_events').insert({ ...event, order_id: orderId }))
  }

  async addFile(orderId: number, file: { storage_path: string; kind: string; telegram_file_id?: string | null }) {
    check(await this.supabase.from('workshop_files').insert({ ...file, order_id: orderId }))
  }

  async uploadFile(path: string, data: Buffer, contentType: string) {
    const { error } = await this.supabase.storage.from('workshop-files').upload(path, data, { contentType, upsert: false })
    if (error) throw new Error(error.message)
  }

  async signedFileUrl(path: string, expiresInSeconds = 3600) {
    const { data, error } = await this.supabase.storage.from('workshop-files').createSignedUrl(path, expiresInSeconds)
    if (error) throw new Error(error.message)
    return data.signedUrl
  }

  /** Voice replies are on unless the owner turned them off; a missing settings row counts as on. */
  async voiceRepliesEnabled() {
    const data = check(await this.supabase.from('workshop_settings').select('voice_replies').eq('id', 1).maybeSingle())
    return (data as { voice_replies: boolean } | null)?.voice_replies ?? true
  }

  async setVoiceReplies(enabled: boolean) {
    check(await this.supabase.from('workshop_settings').upsert({ id: 1, voice_replies: enabled, updated_at: new Date().toISOString() }))
  }

  async saveDraft<T>(draft: { chat_id: number; telegram_user_id: number; payload: T }) {
    const created = check(await this.supabase.from('workshop_drafts').insert(draft).select('id').single())
    return (created as { id: string }).id
  }

  async attachDraftMessage(id: string, messageId: number) {
    check(await this.supabase.from('workshop_drafts').update({ message_id: messageId }).eq('id', id))
  }

  /** Returns the draft and deletes it, so a double tap on "confirm" cannot create the order twice. */
  async takeDraft<T>(id: string) {
    const data = check(
      await this.supabase.from('workshop_drafts').delete().eq('id', id).select('*').maybeSingle(),
    )
    return (data as StoredDraft<T> | null) ?? null
  }

  /** Puts a taken draft back, so the owner can tap "confirm" again after a failure. */
  async restoreDraft<T>(draft: StoredDraft<T>) {
    check(await this.supabase.from('workshop_drafts').insert(draft))
  }
}
