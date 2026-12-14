import { describe, expect, it } from 'vitest'
import { type KV, kvStore } from '../src/store.ts'
import worker, { type Env, handleScheduled } from '../src/worker.ts'
import { WARM_CRON } from '../src/warm.ts'
import { WIKI_CRON } from '../src/wiki.ts'
import { FIXTURE_ROUTES, fakeFetch, fx } from './helpers.ts'

/** Map 기반 최소 KV */
const fakeKv = () => {
  const m = new Map<string, string>()
  const kv: KV = {
    get: async (k) => m.get(k) ?? null,
    put: async (k, v) => void m.set(k, v),
  }
  return Object.assign(kv, { m })
}
const env = (kv = fakeKv()): Env & { NEWS: ReturnType<typeof fakeKv> } => ({ NEWS: kv })
const get = (path: string) => new Request(`https://news.example${path}`)

describe('kvStore', () => {
  it('소스·robots·번역·피드를 약속한 키로 쓰고 되읽는다', async () => {
    const kv = fakeKv()
    const s = kvStore(kv)
    expect(await s.readSource('rss-59')).toBeUndefined()
    expect(await s.readFeed()).toBeUndefined()
    await s.writeSource('rss-59', { rows: [], raw: 3 })
    await s.writeRobots('a.example', { at: 'x', disallow: ['/a'] })
    await s.writeTranslations({ v: 1, items: {} })
    await s.writeFeed('{"v":1}\n')
    expect(await s.readSource('rss-59')).toEqual({ rows: [], raw: 3 })
    expect(await s.readRobots('a.example')).toEqual({ at: 'x', disallow: ['/a'] })
    expect(await s.readRobots('b.example')).toBeUndefined()
    expect(await s.readTranslations()).toEqual({ v: 1, items: {} })
    expect(await s.readFeed()).toBe('{"v":1}\n')
    expect([...kv.m.keys()].sort()).toEqual(['feed', 'robots:a.example', 'src:rss-59', 'translations'])
  })

  it('깨진 JSON은 없는 것으로 본다', async () => {
    const kv = fakeKv()
    kv.m.set('src:x', '{not json')
    expect(await kvStore(kv).readSource('x')).toBeUndefined()
  })
})

describe('fetch 핸들러', () => {
  it('GET /feed.json: KV feed를 200 + CORS + 캐시 헤더로 돌려준다', async () => {
    const e = env()
    e.NEWS.m.set('feed', '{"v":1}')
    const res = await worker.fetch(get('/feed.json'), e)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"v":1}')
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
  })

  it('feed가 없으면 503 {"error":"no feed yet"}', async () => {
    const res = await worker.fetch(get('/feed.json'), env())
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'no feed yet' })
  })

  it('/ 는 /feed.json 으로 302', async () => {
    const res = await worker.fetch(get('/'), env())
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://news.example/feed.json')
  })

  it('GET /wiki-sync.json: KV wiki:status를 no-store로, 없으면 503', async () => {
    const e = env()
    const none = await worker.fetch(get('/wiki-sync.json'), e)
    expect(none.status).toBe(503)
    expect(await none.json()).toEqual({ error: 'no status yet' })
    e.NEWS.m.set('wiki:status', '{"v":1}')
    const res = await worker.fetch(get('/wiki-sync.json'), e)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"v":1}')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('그 외 경로와 POST /run 은 404', async () => {
    expect((await worker.fetch(get('/nope'), env())).status).toBe(404)
    expect((await worker.fetch(new Request('https://news.example/run', { method: 'POST' }), env())).status).toBe(404)
  })
})

describe('archive 라우트', () => {
  const cur = new Date().toISOString().slice(0, 7)
  const chunk = (id: string) => `[{"id":"${id}"}]\n[]\n[]`
  const seed = (e: ReturnType<typeof env>, m: string) => {
    e.NEWS.m.set(`archive:${m}:w1`, chunk('a'))
    e.NEWS.m.set(`archive:${m}:w3`, chunk('b'))
  }

  it('index: 없으면 200 빈 index, 있으면 원문. CORS·max-age=300', async () => {
    const e = env()
    const none = await worker.fetch(get('/archive/index.json'), e)
    expect(none.status).toBe(200)
    expect(await none.json()).toEqual({ v: 1, months: [], counts: {} })
    expect(none.headers.get('access-control-allow-origin')).toBe('*')
    expect(none.headers.get('cache-control')).toBe('public, max-age=300')
    e.NEWS.m.set('archive:index', '{"v":1,"months":["2026-12"],"counts":{}}')
    expect(await (await worker.fetch(get('/archive/index.json'), e)).text()).toBe('{"v":1,"months":["2026-12"],"counts":{}}')
  })

  it('월: chunk 5개를 조립해 200, 현재월은 max-age=300, 과거월은 86400+swr', async () => {
    const e = env()
    seed(e, cur)
    seed(e, '2020-01')
    const now = await worker.fetch(get(`/archive/${cur}.json`), e)
    expect(now.status).toBe(200)
    expect(await now.json()).toEqual({ v: 1, month: cur, news: [{ id: 'b' }, { id: 'a' }], issues: [], releases: [] })
    expect(now.headers.get('cache-control')).toBe('public, max-age=300')
    expect(now.headers.get('access-control-allow-origin')).toBe('*')
    const past = await worker.fetch(get('/archive/2020-01.json'), e)
    expect(past.headers.get('cache-control')).toBe('public, max-age=86400, stale-while-revalidate=604800')
  })

  it('없는 유효 월은 404 JSON + CORS + max-age=300 (과거월도), 형식 틀리면 기존 404 text', async () => {
    const e = env()
    for (const m of ['2099-01', '2020-01']) {
      const res = await worker.fetch(get(`/archive/${m}.json`), e)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'no such month' })
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    }
    for (const p of ['/archive/2026-13.json', '/archive/x.json', '/archive/']) {
      const res = await worker.fetch(get(p), e)
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('not found')
    }
  })

  it('kvStore 키 = archive:<name>', async () => {
    const kv = fakeKv()
    const s = kvStore(kv)
    expect(await s.readArchive('2026-12:w1')).toBeUndefined()
    await s.writeArchive('2026-12:w1', 'x')
    expect(kv.m.get('archive:2026-12:w1')).toBe('x')
    expect(await s.readArchive('2026-12:w1')).toBe('x')
  })
})

describe('scheduled', () => {
  const deps = () => ({
    fetchFn: fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined)),
    sleep: async () => {},
  })

  it('handleScheduled가 수집해 KV에 feed·robots·src를 채운다 (키 없으면 번역 없이)', async () => {
    const e = env()
    const r = await handleScheduled(e, deps())
    expect(r.requests).toBe(20)
    const feed = JSON.parse(e.NEWS.m.get('feed') ?? '')
    expect(feed.v).toBe(1)
    expect(feed.news.items.length).toBeGreaterThan(0)
    expect(e.NEWS.m.has('robots:forum.fractalaudio.com')).toBe(true)
    expect(e.NEWS.m.has('src:rss-59')).toBe(true)
  })

  it('scheduled 훅은 ctx.waitUntil에 수집 Promise를 넘긴다', async () => {
    const waited: Promise<unknown>[] = []
    // 실제 포럼 요청이 나가지 않게 전역 fetch를 막는다
    const real = globalThis.fetch
    globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch
    try {
      await worker.scheduled({}, env(), { waitUntil: (p) => void waited.push(p) })
      expect(waited).toHaveLength(1)
      await waited[0]
    } finally {
      globalThis.fetch = real
    }
  }, 60_000)
})

describe('worker-dispatch', () => {
  // 전역 fetch를 막고 호출 URL을 센다. 토큰이 없으면 syncWiki는 fetch 0회 + err 'no token'
  const withFetch = async (cron: string | undefined) => {
    const real = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (u: string) => (urls.push(String(u)), new Response('', { status: 503 }))) as unknown as typeof fetch
    const waited: Promise<unknown>[] = []
    const e = env()
    try {
      await worker.scheduled({ cron }, e, { waitUntil: (p) => void waited.push(p) })
      await Promise.all(waited)
    } finally {
      globalThis.fetch = real
    }
    return { e, urls, n: waited.length }
  }

  it('cron WIKI_CRON → syncWiki만 (뉴스 수집 없음)', async () => {
    const { e, urls, n } = await withFetch(WIKI_CRON)
    expect(n).toBe(1)
    expect(urls).toEqual([])
    expect(JSON.parse(e.NEWS.m.get('wiki:status') ?? '').err).toBe('no token')
    expect([...e.NEWS.m.keys()].some((k) => k.startsWith('src:') || k.startsWith('robots:'))).toBe(false)
  }, 60_000)

  it('cron WARM_CRON → warmSite만 (build.json 1건, 수집·위키 없음)', async () => {
    const { e, urls, n } = await withFetch(WARM_CRON)
    expect(n).toBe(1)
    expect(urls).toEqual(['https://www.fractdoc.com/build.json'])
    expect(e.NEWS.m.size).toBe(0)
  }, 60_000)

  it('그 외 cron → runAll만 (wiki:status 없음)', async () => {
    const { e, urls } = await withFetch('*/30 * * * *')
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith('https://forum.fractalaudio.com/'))).toBe(true)
    expect(e.NEWS.m.has('wiki:status')).toBe(false)
    expect(e.NEWS.m.has('robots:forum.fractalaudio.com')).toBe(true)
  }, 60_000)
})
