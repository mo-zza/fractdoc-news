// Slack 알림(Incoming Webhook). 같은 kind는 6시간에 한 번만. 알림 실패가 수집을 죽이면 안 되므로 절대 throw 하지 않는다.
import type { KV } from './store.ts'

export const ALERT_QUIET_MS = 6 * 3_600_000

export async function notify(
  env: { SLACK_WEBHOOK?: string },
  kv: KV,
  kind: string,
  text: string,
  now: number,
  fetchFn: typeof fetch = (...a) => fetch(...a),
): Promise<boolean> {
  if (!env.SLACK_WEBHOOK) return false
  try {
    const last = Date.parse((await kv.get(`alert:${kind}`)) ?? '')
    if (now - last < ALERT_QUIET_MS) return false
    await fetchFn(env.SLACK_WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[fractdoc-news] ${text}` }),
    })
    await kv.put(`alert:${kind}`, new Date(now).toISOString())
    return true
  } catch {
    return false
  }
}
