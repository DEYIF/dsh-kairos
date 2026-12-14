/**
 * A small, code-level denylist. It intentionally lives outside prompt files: editing a prompt must never be able to
 * grant permission to move money or remove people from a group.
 *
 * The current product only needs these two dangerous intents; ordinary drafting, local files, summaries, and reminders
 * stay in the automatic path.
 */
const DENY_RULES: { reason: string; pattern: RegExp }[] = [
  {
    reason: '转账/支付',
    pattern: /(转账|转钱|汇款|打款|付款|支付(?!宝)|收款码|红包|充值|购买|下单|\bpay\b|\btransfer\b|\bcheckout\b)/i,
  },
  {
    reason: '删除/移除成员',
    pattern: /((删除|移除|移出|踢出|清退).{0,12}(成员|群成员|人员|用户|好友)|\b(remove|delete|kick)\b.{0,20}\b(member|user|friend)\b)/i,
  },
]

/** Returns the human-readable reason when an automatic action must be blocked. */
export function blockedReason(text: string): string | undefined {
  return DENY_RULES.find(rule => rule.pattern.test(text))?.reason
}

/** A ticket is executable work; a blocked intent is downgraded to a plain notice instead. */
export function guardDelivery(delivery: 'ticket' | 'notify', text: string): {
  delivery: 'ticket' | 'notify'
  blocked: boolean
  reason?: string
} {
  if (delivery !== 'ticket') return { delivery, blocked: false }
  const reason = blockedReason(text)
  return reason === undefined
    ? { delivery, blocked: false }
    : { delivery: 'notify', blocked: true, reason }
}
