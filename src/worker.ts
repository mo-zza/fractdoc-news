// Cloudflare Worker: cron(30분)이 수집해 KV에 쓰고, fetch가 /feed.json으로 서빙한다.
// 두 번째 cron(WIKI_CRON, 3시간)은 위키 → GitHub 동기화(src/wiki.ts). 상태는 /wiki-sync.json
// 세 번째 cron(WARM_CRON, 10분)은 사이트 배포 변화 시 CDN 캐시 워밍(src/warm.ts)
import { notify } from './alert.ts'
import { joinMonth } from './archive.ts'
import { type RunOptions, runAll } from './run.ts'
import { type KV, kvStore } from './store.ts'
import { syncWiki, WIKI_CRON } from './wiki.ts'
import { WARM_CRON, warmSite } from './warm.ts'

export interface Env {
  NEWS: KV
  ANTHROPIC_API_KEY?: string
  GITHUB_TOKEN?: string
  SLACK_WEBHOOK?: string
}

/** scheduled 본체. deps로 fetchFn·sleep 등을 주입한다(테스트) */
export function handleScheduled(env: Env, deps: RunOptions = {}) {
  // '' = 키 없음. undefined면 runAll이 process.env를 읽는데 Worker엔 process가 없다
  return runAll(kvStore(env.NEWS), { apiKey: env.ANTHROPIC_API_KEY ?? '', ...deps }).then(async (r) => {
    if (r.results.length > 0 && r.results.every((x) => x.outcome === 'failed'))
      await notify(env, env.NEWS, 'all-failed', `전 소스 실패: ${r.results[0]?.err ?? '?'}`, deps.now ?? Date.now())
    return r
  })
}

export const STALE_MS = 90 * 60_000

/** 워밍 cron에 얹은 심장박동: 마지막 수집 실행(run:at)이 90분 넘게 없으면 알림 */
export async function checkStale(env: Env, now = Date.now()) {
  const text = await kvStore(env.NEWS).readRunAt()
  const at = Date.parse(text ?? '')
  const d = now - at
  if (Number.isNaN(at) || d < STALE_MS) return
  // 상태 없는 억제: 임계 90·180·360…분을 막 넘은 첫 20분(워밍 cron 10분 ×2: 지터·틱 누락 여유) 창에서만 알린다. KV 쓰기가 막혀도 반복되지 않는다
  let t = STALE_MS
  while (t * 2 <= d) t *= 2
  if (d - t >= 20 * 60_000) return
  await notify(env, env.NEWS, 'stale', `수집 정체 ${Math.round((now - at) / 60_000)}분 (runAt=${new Date(at).toISOString()})`, now)
}

/** cron 분기 하나를 감싼다. 예외는 로그 + 알림으로 끝내고 다시 던지지 않는다 */
async function guard(env: Env, cron: string | undefined, fn: () => Promise<unknown>) {
  try {
    await fn()
  } catch (e) {
    console.error(`${cron} failed`, e)
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200)
    await notify(env, env.NEWS, `crash:${cron}`, `${cron} 실패: ${msg}`, Date.now())
  }
}

const FEED_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=300',
}

// workers-types는 Node 타입(URL 등)과 충돌해 쓰지 않고 필요한 모양만 적는다
export default {
  async scheduled(event: { cron?: string }, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    if (event.cron === WARM_CRON) {
      ctx.waitUntil(
        guard(env, event.cron, async () => {
          await checkStale(env) // 먼저: 워밍이 서브리퀘스트 한도를 쓰기 전에 알림을 보낸다
          console.log('warm', JSON.stringify(await warmSite(kvStore(env.NEWS))))
        }),
      )
      return
    }
    ctx.waitUntil(guard(env, event.cron, () => (event.cron === WIKI_CRON ? syncWiki(env) : handleScheduled(env))))
  },
  async fetch(req: Request, env: Env) {
    if (req.method !== 'GET') return new Response('not found', { status: 404 })
    const { pathname } = new URL(req.url)
    if (pathname === '/') return Response.redirect(new URL('/feed.json', req.url).href, 302)
    if (pathname === '/wiki-sync.json') {
      const status = await env.NEWS.get('wiki:status')
      return status
        ? new Response(status, { headers: { ...FEED_HEADERS, 'cache-control': 'no-store' } })
        : new Response('{"error":"no status yet"}', { status: 503, headers: { ...FEED_HEADERS, 'cache-control': 'no-store' } })
    }
    if (pathname === '/archive/index.json') {
      const index = (await env.NEWS.get('archive:index')) ?? '{"v":1,"months":[],"counts":{}}'
      return new Response(index, { headers: FEED_HEADERS })
    }
    const month = /^\/archive\/(\d{4}-(?:0[1-9]|1[0-2]))\.json$/.exec(pathname)?.[1]
    if (month) {
      const weeks = await Promise.all([1, 2, 3, 4, 5].map((n) => env.NEWS.get(`archive:${month}:w${n}`).then((t) => t ?? undefined)))
      const body = joinMonth(month, weeks)
      // 과거월 200만 길게 캐시한다(현재월 이상·404는 5분)
      const past = month < new Date().toISOString().slice(0, 7)
      const cache = body && past ? 'public, max-age=86400, stale-while-revalidate=604800' : FEED_HEADERS['cache-control']
      return new Response(body ?? '{"error":"no such month"}', { status: body ? 200 : 404, headers: { ...FEED_HEADERS, 'cache-control': cache } })
    }
    if (pathname !== '/feed.json') return new Response('not found', { status: 404 })
    const feed = await env.NEWS.get('feed')
    if (!feed)
      return new Response('{"error":"no feed yet"}', { status: 503, headers: { ...FEED_HEADERS, 'cache-control': 'no-store' } })
    return new Response(feed, { headers: FEED_HEADERS })
  },
}
