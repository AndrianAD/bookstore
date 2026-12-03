import type { WorkshopRepository } from './repository'

/** Telegram user ids from WORKSHOP_TELEGRAM_USER_IDS, for use before members are added to the table. */
export function readWorkshopAllowlist() {
  return new Set(
    (process.env.WORKSHOP_TELEGRAM_USER_IDS ?? '')
      .split(',')
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isInteger(id) && id > 0),
  )
}

/**
 * Decides whether a Telegram user talks to the workshop assistant or to the bookstore bot.
 * Any failure (for example, the workshop migration not applied yet) means "bookstore",
 * so customers are never affected.
 */
export async function isWorkshopUser(userId: number | undefined, repo: WorkshopRepository) {
  if (!userId) return false
  if (readWorkshopAllowlist().has(userId)) return true
  try {
    return (await repo.findMember(userId)) !== null
  } catch {
    return false
  }
}
