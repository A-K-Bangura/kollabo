import type { NotificationEvent } from '../../shared/constants.js'

/**
 * The words of each message. They carry a task's title and date (that is the point of a reminder)
 * and the Collabo's name, and nothing else: never a description, a note, an access code, an owner
 * secret or a one-time secret. Titles are shortened and flattened to one line. The one link a message
 * carries, the website's own address, is added at the end by `composeWhatsappBody` (notifications/footer.ts),
 * so these texts stay free of it and it can never appear twice.
 */
const TITLE_LIMIT = 80

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1).trimEnd()}…` : flat
}

/** "Tue 6 Oct" from a calendar date, with no time zone involved. */
export function formatDay(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number)
  if (!year || !month || !day) return isoDate
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
    new Date(Date.UTC(year, month - 1, day)),
  )
}

export interface TaskMessageInput {
  projectName: string
  taskTitle: string
  dueDate?: string | null
}

export function messageText(event: Exclude<NotificationEvent, 'verification_otp'>, input: TaskMessageInput): string {
  const project = oneLine(input.projectName, 40)
  const title = `“${oneLine(input.taskTitle, TITLE_LIMIT)}”`
  const due = input.dueDate ? formatDay(input.dueDate) : null
  switch (event) {
    case 'assignment':
      return `Collabo · ${project}\nYou’ve been assigned a task: ${title}${due ? `, due ${due}` : ''}.`
    case 'upcoming':
      return `Collabo · ${project}\nReminder: ${title} is due tomorrow${due ? ` (${due})` : ''}.`
    case 'overdue':
      return `Collabo · ${project}\nOverdue: ${title} was due ${due ?? 'yesterday'} and isn’t finished yet.`
    case 'completion':
      return `Collabo · ${project}\nDone: ${title} has been completed.`
  }
}

/** A phone check. It is the only message that carries a secret, and only the secret it was made for. */
export function otpText(code: string, minutes: number): string {
  return `Your Collabo verification code is ${code}. It expires in ${minutes} minutes. If you didn’t ask for it, ignore this message.`
}
