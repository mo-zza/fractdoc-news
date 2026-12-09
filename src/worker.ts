// Cloudflare Worker: cron(30분)이 수집해 KV에 쓰고, fetch가 /feed.json으로 서빙한다.
import { type RunOptions, runAll } from './run.ts'
import { type KV, kvStore } from './store.ts'

export interface Env {
  NEWS: KV
  ANTHROPIC_API_KEY?: string
}

/** scheduled 본체. deps로 fetchFn·sleep 등을 주입한다(테스트) */
export function handleScheduled(env: Env, deps: RunOptions = {}) {
  // '' = 키 없음. undefined면 runAll이 process.env를 읽는데 Worker엔 process가 없다
  return runAll(kvStore(env.NEWS), { apiKey: env.ANTHROPIC_API_KEY ?? '', ...deps })
}

const FEED_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=300',
}

// workers-types는 Node 타입(URL 등)과 충돌해 쓰지 않고 필요한 모양만 적는다
export default {
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(handleScheduled(env))
  },
  async fetch(req: Request, env: Env) {
    if (req.method !== 'GET') return new Response('not found', { status: 404 })
    const { pathname } = new URL(req.url)
    if (pathname === '/') return Response.redirect(new URL('/feed.json', req.url).href, 302)
    if (pathname !== '/feed.json') return new Response('not found', { status: 404 })
    const feed = await env.NEWS.get('feed')
    if (!feed)
      return new Response('{"error":"no feed yet"}', { status: 503, headers: { ...FEED_HEADERS, 'cache-control': 'no-store' } })
    return new Response(feed, { headers: FEED_HEADERS })
  },
}
