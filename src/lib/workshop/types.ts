export type WorkshopCurrency = 'UAH' | 'EUR' | 'USD'
export type ItemKind = 'cabinet' | 'facades' | 'countertop' | 'hardware' | 'other'
export type PaymentKind = 'prepayment' | 'payment'
export type PaymentMethod = 'cash' | 'card' | 'transfer'
export type MaterialStatus = 'needed' | 'ordered' | 'received'
export type OrderSource = 'voice' | 'text' | 'photo' | 'manual'
export type MemberRole = 'owner' | 'master' | 'installer' | 'designer'

export const ITEM_KINDS: ItemKind[] = ['cabinet', 'facades', 'countertop', 'hardware', 'other']
export const PAYMENT_METHODS: PaymentMethod[] = ['cash', 'card', 'transfer']

export interface WorkshopStage {
  id: string
  label: string
  position: number
  is_closed: boolean
}

export interface WorkshopMember {
  id: string
  telegram_user_id: number
  name: string
  role: MemberRole
  active: boolean
}

export interface WorkshopClient {
  id: string
  name: string
  phone: string | null
  address: string | null
  telegram: string | null
  notes: string | null
}

export interface WorkshopOrderItem {
  id: string
  kind: ItemKind
  details: string
  quantity: number | null
  unit: string | null
}

export interface WorkshopPayment {
  id: string
  amount: number
  paid_at: string
  kind: PaymentKind
  method: PaymentMethod | null
  note: string | null
}

export interface WorkshopMaterial {
  id: string
  name: string
  quantity: number | null
  unit: string | null
  supplier: string | null
  status: MaterialStatus
}

export interface WorkshopEvent {
  id: string
  kind: string
  text: string
  raw_input: string | null
  created_at: string
}

export interface WorkshopFile {
  id: string
  storage_path: string
  kind: 'measurement' | 'design' | 'photo' | 'other'
  created_at: string
}

export interface WorkshopOrder {
  id: number
  public_token: string
  client_id: string | null
  title: string
  stage: string
  total_amount: number | null
  currency: WorkshopCurrency
  deadline: string | null
  /** Local midnight means the day is known but not the time (see dates.ts). */
  measure_at: string | null
  install_at: string | null
  assignee_id: string | null
  assignee_name: string | null
  source: OrderSource
  notes: string | null
  created_at: string
  updated_at: string
}

/** An order with everything the board and the bot cards show. */
export interface WorkshopOrderDetails extends WorkshopOrder {
  client: WorkshopClient | null
  items: WorkshopOrderItem[]
  payments: WorkshopPayment[]
  materials: WorkshopMaterial[]
  events: WorkshopEvent[]
  files: WorkshopFile[]
}

export function paidAmount(order: Pick<WorkshopOrderDetails, 'payments'>) {
  return order.payments.reduce((sum, payment) => sum + Number(payment.amount), 0)
}

/** What the client still owes; null when the order has no agreed price yet. */
export function balanceDue(order: Pick<WorkshopOrderDetails, 'payments' | 'total_amount'>) {
  if (order.total_amount === null) return null
  return Math.max(0, Number(order.total_amount) - paidAmount(order))
}

export function assigneeLabel(order: Pick<WorkshopOrder, 'assignee_name'>, members: WorkshopMember[], assigneeId: string | null) {
  return members.find((member) => member.id === assigneeId)?.name ?? order.assignee_name
}
