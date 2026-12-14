// 캐시 워밍: 사이트 배포(build.json builtAt)가 바뀌면 warm.txt의 경로를 한 번씩 GET해 Vercel CDN을 채운다.
import type { Store } from './run.ts'

export const WARM_CRON = '*/10 * * * *' // wrangler.toml crons와 같은 문자열
export const SITE = 'https://www.fractdoc.com'
/** 무료 플랜 서브요청 50 한도 - build.json·warm.txt 2개 - 여유 3 */
export const MAX_URLS = 45
const BATCH = 5

type FetchFn = (url: string) => Promise<Response>

export async function warmSite(
  store: Pick<Store, 'readWarm' | 'writeWarm'>,
  fetchFn: FetchFn = fetch,
): Promise<{ builtAt: string; skipped: boolean; ok: number; fail: number }> {
  const res = await fetchFn(`${SITE}/build.json`)
  if (!res.ok) throw new Error(`build.json ${res.status}`)
  const builtAt = ((await res.json()) as { builtAt?: unknown }).builtAt
  if (typeof builtAt !== 'string' || !builtAt) throw new Error('build.json: no builtAt')
  if (builtAt === (await store.readWarm())) return { builtAt, skipped: true, ok: 0, fail: 0 }

  const list = await fetchFn(`${SITE}/warm.txt`)
  if (!list.ok) throw new Error(`warm.txt ${list.status}`)
  const paths = (await list.text())
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('/'))
    .slice(0, MAX_URLS)

  let ok = 0
  let fail = 0
  for (let i = 0; i < paths.length; i += BATCH) {
    await Promise.all(
      paths.slice(i, i + BATCH).map(async (p) => {
        try {
          const r = await fetchFn(SITE + p)
          await r.arrayBuffer() // 끝까지 받아야 엣지가 캐시한다
          r.ok ? ok++ : fail++
        } catch {
          fail++
        }
      }),
    )
  }
  await store.writeWarm(builtAt)
  return { builtAt, skipped: false, ok, fail }
}
