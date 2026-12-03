export const WORKSHOP_TIMEZONE = 'Europe/Kyiv'

/** Offset of the time zone at a given moment, in minutes ("GMT+2" → 120), so DST is handled. */
function offsetMinutes(at: Date, timeZone: string) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT'
  const match = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/)
  if (!match) return 0
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0)
  return match[1] === '-' ? -minutes : minutes
}

/**
 * Turns a local "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" (as the owner said it, in Kyiv time) into an ISO
 * timestamp. A date without a time becomes local midnight, which the cards show as a date only.
 */
export function localToIso(local: string | null | undefined, timeZone = WORKSHOP_TIMEZONE) {
  const match = local?.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/)
  if (!match) return null
  const [, y, m, d, hh = '00', mm = '00'] = match
  const asUtc = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm))
  return new Date(asUtc - offsetMinutes(new Date(asUtc), timeZone) * 60_000).toISOString()
}

function localParts(iso: string, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]),
  )
  return parts as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>
}

/** "2026-12-20 10:00" in local time, or "2026-12-20" when the time is unknown. For prompts. */
export function isoToLocal(iso: string | null | undefined, timeZone = WORKSHOP_TIMEZONE) {
  if (!iso) return null
  const p = localParts(iso, timeZone)
  const date = `${p.year}-${p.month}-${p.day}`
  return p.hour === '00' && p.minute === '00' ? date : `${date} ${p.hour}:${p.minute}`
}

/** "20.12.2026, 10:00", or "20.12.2026" when the time is unknown. For cards. */
export function formatLocal(iso: string, timeZone = WORKSHOP_TIMEZONE) {
  const p = localParts(iso, timeZone)
  const date = `${p.day}.${p.month}.${p.year}`
  return p.hour === '00' && p.minute === '00' ? date : `${date}, ${p.hour}:${p.minute}`
}

export function todayIn(timeZone = WORKSHOP_TIMEZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date())
}

export function nowIn(timeZone = WORKSHOP_TIMEZONE) {
  return isoToLocal(new Date().toISOString(), timeZone)
}
