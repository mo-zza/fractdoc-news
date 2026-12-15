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
    const res = await fetchFn(env.SLACK_WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[fractdoc-news] ${text}` }),
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return false // 전송 실패: 억제 키를 쓰지 않아 다음 트리거에 재시도
    // 전송은 이미 성공: 억제 키 쓰기 실패(KV 한도 등)는 무시
    await kv.put(`alert:${kind}`, new Date(now).toISOString()).catch(() => {})
    return true
  } catch {
    return false
  }
}
