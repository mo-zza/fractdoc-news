import { describe, expect, it, vi } from 'vitest'
import { runAll } from '../src/run.ts'
import { emptyCache, PROMPT_V, type TranslateFetch, translateFeed } from '../src/translate.ts'
import type { NewsFeed, NewsItem, TranslationCache } from '../src/types.ts'
import { FIXTURE_ROUTES, fakeFetch, fx, memoryStore } from './helpers.ts'

const NOW = Date.parse('2026-12-09T05:10:00Z')
const DAY = 86_400_000
const KEY = 'test-key-not-real'

const item = (id: string, title: string, kind: NewsItem['kind'] = 'news'): NewsItem => ({
  source: 'forum',
  id,
  title,
  url: `https://forum.fractalaudio.com/threads/${id}/`,
  publishedAt: '2026-12-09T00:00:00.000Z',
  kind,
})
const section = (items: NewsItem[]) => ({ items, sources: 1, failing: 0, oldestOkAt: null })
const feedOf = (news: NewsItem[], issues: NewsItem[] = [], releases: NewsItem[] = []): NewsFeed => ({
  v: 1,
  generatedAt: '2026-12-09T05:10:00.000Z',
  news: section(news),
  issues: section(issues),
  releases: section(releases),
})
const cacheOf = (items: TranslationCache['items']): TranslationCache => ({ v: 1, items })
const bodyOf = (init: Parameters<TranslateFetch>[1] | undefined) => JSON.parse(init?.body ?? '{}')
const itemsOf = (init: Parameters<TranslateFetch>[1] | undefined): { title: string; forum?: string; excerpt?: string }[] =>
  JSON.parse(bodyOf(init).messages[0].content).items
const titlesOf = (init: Parameters<TranslateFetch>[1] | undefined): string[] => itemsOf(init).map((i) => i.title)

/** 요청을 기록하고 reply를 돌려주는 가짜 번역 fetch */
const mockApi = (text: string | ((titles: string[]) => string), status = 200) => {
  const calls: { url: string; init: Parameters<TranslateFetch>[1] }[] = []
  const fn: TranslateFetch = async (url, init) => {
    calls.push({ url, init })
    const t = typeof text === 'function' ? text(titlesOf(init)) : text
    return new Response(JSON.stringify({ content: [{ type: 'text', text: t }] }), { status })
  }
  return Object.assign(fn, { calls })
}
const echo = (titles: string[]) =>
  JSON.stringify({ ko: titles.map((t) => `ko:${t}`), ja: titles.map((t) => `ja:${t}`) })

describe('translateFeed', () => {
  it('키가 없으면 호출 0, 캐시 히트는 tr로 채운다', async () => {
    const api = mockApi(echo)
    const cache = cacheOf({ a: { ko: '가', ja: 'あ', at: new Date(NOW).toISOString(), pv: PROMPT_V } })
    const out = await translateFeed(feedOf([item('a', 'A'), item('b', 'B')]), { cache, fetchFn: api, now: NOW })
    expect(api.calls).toHaveLength(0)
    expect(out.news.items[0]?.tr).toEqual({ ko: '가', ja: 'あ' })
    expect(out.news.items[0]?.title).toBe('A')
    expect(out.news.items[1]?.tr).toBeUndefined()
  })

  it('캐시에 없는 id만 1회 호출한다 (영어 제목 본문, 키는 헤더)', async () => {
    const api = mockApi(echo)
    const cache = cacheOf({ a: { ko: '가', ja: 'あ', at: new Date(NOW).toISOString(), pv: PROMPT_V } })
    const out = await translateFeed(feedOf([item('a', 'A')], [item('b', 'FM9 firmware 12 bug')]), {
      apiKey: KEY,
      cache,
      fetchFn: api,
      now: NOW,
    })
    expect(api.calls).toHaveLength(1)
    const c = api.calls[0]
    expect(c?.url).toBe('https://api.anthropic.com/v1/messages')
    expect(c?.init.headers['x-api-key']).toBe(KEY)
    expect(c?.init.headers['anthropic-version']).toBe('2023-06-01')
    expect(c?.init.headers['content-type']).toBe('application/json')
    expect(titlesOf(c?.init)).toEqual(['FM9 firmware 12 bug'])
    expect(bodyOf(c?.init).max_tokens).toBe(4096)
    expect(c?.init.body).not.toContain(KEY)
    expect(out.issues.items[0]?.tr).toEqual({ ko: 'ko:FM9 firmware 12 bug', ja: 'ja:FM9 firmware 12 bug' })
    expect(cache.items.b?.at).toBe(new Date(NOW).toISOString())
  })

  it('코드펜스로 감싼 응답도 파싱하고 줄바꿈은 공백으로 바꾼다', async () => {
    const api = mockApi('```json\n{"ko":["가\\n나"],"ja":["あ"]}\n```')
    const out = await translateFeed(feedOf([item('a', 'A')]), {
      apiKey: KEY,
      cache: emptyCache(),
      fetchFn: api,
      now: NOW,
    })
    expect(out.news.items[0]?.tr).toEqual({ ko: '가 나', ja: 'あ' })
  })

  it.each([
    ['길이 불일치', '{"ko":["가","나"],"ja":["あ"]}'],
    ['빈 문자열', '{"ko":["가","  "],"ja":["あ","い"]}'],
    ['201자', `{"ko":["가","${'x'.repeat(201)}"],"ja":["あ","い"]}`],
    ['JSON 아님', 'sorry, cannot'],
  ])('%s → 배치 전부 버리고 캐시에 쓰지 않는다', async (_n, reply) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const cache = emptyCache()
    const feed = feedOf([item('a', 'A'), item('b', 'B')])
    const out = await translateFeed(feed, { apiKey: KEY, cache, fetchFn: mockApi(reply), now: NOW })
    expect(out).toEqual(feed)
    expect(cache.items).toEqual({})
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).not.toContain(KEY)
    log.mockRestore()
  })

  it('HTTP 500·타임아웃이면 피드를 그대로 돌려준다', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const feed = feedOf([item('a', 'A')])
    const c1 = emptyCache()
    expect(await translateFeed(feed, { apiKey: KEY, cache: c1, fetchFn: mockApi('x', 500), now: NOW })).toEqual(feed)
    const timeout: TranslateFetch = async () => {
      throw new DOMException('timed out', 'TimeoutError')
    }
    const c2 = emptyCache()
    expect(await translateFeed(feed, { apiKey: KEY, cache: c2, fetchFn: timeout, now: NOW })).toEqual(feed)
    expect(c1.items).toEqual({})
    expect(c2.items).toEqual({})
    log.mockRestore()
  })

  it('릴리스는 번역 대상이 아니다', async () => {
    const api = mockApi(echo)
    const rel = item('r', 'FM9 Firmware 12.00', 'release')
    const out = await translateFeed(feedOf([item('a', 'A'), rel], [], [rel]), {
      apiKey: KEY,
      cache: emptyCache(),
      fetchFn: api,
      now: NOW,
    })
    expect(titlesOf(api.calls[0]?.init)).toEqual(['A'])
    expect(out.news.items[1]?.tr).toBeUndefined()
    expect(out.releases.items[0]?.tr).toBeUndefined()
  })

  it('한 번에 최대 60건만 보낸다', async () => {
    const api = mockApi(echo)
    const many = Array.from({ length: 70 }, (_, i) => item(`n${i}`, `T${i}`))
    await translateFeed(feedOf(many), { apiKey: KEY, cache: emptyCache(), fetchFn: api, now: NOW })
    expect(titlesOf(api.calls[0]?.init)).toHaveLength(60)
  })

  it('현재 피드에 없고 14일 지난 캐시만 지운다', async () => {
    const at = (d: number) => new Date(NOW - d * DAY).toISOString()
    const cache = cacheOf({
      old: { ko: 'x', ja: 'x', at: at(15) },
      recent: { ko: 'x', ja: 'x', at: at(13) },
      live: { ko: 'x', ja: 'x', at: at(30) },
    })
    await translateFeed(feedOf([item('live', 'L')]), { cache, now: NOW })
    expect(Object.keys(cache.items).sort()).toEqual(['live', 'recent'])
  })
})

describe('맥락·프롬프트 버전', () => {
  it('forum·excerpt가 요청 items에 실리고 없으면 생략한다', async () => {
    const api = mockApi(echo)
    const a = { ...item('a', 'New FM3 on the way'), forum: { id: 1, name: 'FM3 Discussion' } }
    await translateFeed(feedOf([a, item('b', 'B')]), {
      apiKey: KEY,
      cache: emptyCache(),
      fetchFn: api,
      now: NOW,
      excerpts: new Map([['a', 'sold my Helix']]),
    })
    expect(itemsOf(api.calls[0]?.init)).toEqual([
      { title: 'New FM3 on the way', forum: 'FM3 Discussion', excerpt: 'sold my Helix' },
      { title: 'B' },
    ])
  })

  it('pv 불일치 항목은 재번역하고 성공 시 pv를 갱신한다', async () => {
    const api = mockApi(echo)
    const at = new Date(NOW).toISOString()
    const cache = cacheOf({ a: { ko: '옛', ja: '旧', at } })
    const out = await translateFeed(feedOf([item('a', 'A')]), { apiKey: KEY, cache, fetchFn: api, now: NOW })
    expect(titlesOf(api.calls[0]?.init)).toEqual(['A'])
    expect(out.news.items[0]?.tr).toEqual({ ko: 'ko:A', ja: 'ja:A' })
    expect(cache.items.a?.pv).toBe(PROMPT_V)
  })

  it('재번역 실패 시 옛 번역을 유지한다', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const at = new Date(NOW).toISOString()
    const cache = cacheOf({ a: { ko: '옛', ja: '旧', at } })
    const out = await translateFeed(feedOf([item('a', 'A')]), { apiKey: KEY, cache, fetchFn: mockApi('x', 500), now: NOW })
    expect(out.news.items[0]?.tr).toEqual({ ko: '옛', ja: '旧' })
    expect(cache.items.a?.pv).toBeUndefined()
    log.mockRestore()
  })
})

describe('runAll 통합', () => {
  it('본문 발췌는 요청에만 실리고 feed.json·캐시에는 없다', async () => {
    const store = memoryStore()
    const fetchFn = fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const api = mockApi(echo)
    await runAll(store, { now: NOW, sleep: async () => {}, apiKey: KEY, translateFetchFn: api, fetchFn })
    const sent = itemsOf(api.calls[0]?.init)
    const ex = sent.find((i) => i.excerpt)?.excerpt as string
    expect(ex).toBeTruthy()
    expect(ex.length).toBeLessThanOrEqual(240)
    expect(ex).not.toMatch(/<[a-z/]/i)
    expect(sent.some((i) => i.forum)).toBe(true)
    expect(store.feed()).not.toContain(ex.slice(0, 40))
    expect(JSON.stringify(store.translations())).not.toContain(ex.slice(0, 40))
    expect(store.feed()).not.toContain('excerpt')
  })

  it('키를 주입하면 feed.json에 tr이 실리고 캐시가 저장된다. 두 번째 실행은 호출 0', async () => {
    const store = memoryStore()
    const forum = () => fakeFetch((u) => (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const api = mockApi(echo)
    const opts = { now: NOW, sleep: async () => {}, apiKey: KEY, translateFetchFn: api }
    await runAll(store, { ...opts, fetchFn: forum() })
    expect(api.calls).toHaveLength(1)
    const feed = JSON.parse(store.feed() ?? '') as NewsFeed
    const all = [...feed.news.items, ...feed.issues.items]
    expect(all.length).toBeGreaterThan(0)
    for (const it of all) expect(it.tr).toEqual({ ko: `ko:${it.title}`, ja: `ja:${it.title}` })
    expect(Object.keys(store.translations()?.items ?? {})).toHaveLength(new Set(all.map((i) => i.id)).size)

    await runAll(store, { ...opts, fetchFn: forum() })
    expect(api.calls).toHaveLength(1)
  })
})
