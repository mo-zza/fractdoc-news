import { describe, expect, it } from 'vitest'
import { excerptOf, excerptOfThread } from '../src/parse.ts'
import { FORUM_HOST } from '../src/rules.ts'
import { runAll } from '../src/run.ts'
import type { TranslateFetch } from '../src/translate.ts'
import type { NewsFeed } from '../src/types.ts'
import { FIXTURE_ROUTES, fakeFetch, fx, memoryStore } from './helpers.ts'

const NOW = Date.parse('2026-12-09T05:10:00Z')
const KEY = 'test-key-not-real'
const SECRET = 'UNIQUE-THREAD-BODY-MARKER'

const threadHtml = (body: string) =>
  `<html><article class="message-body js-selectToQuote"><div class="bbWrapper">${body}</div></article>` +
  `<article class="message-body"><div class="bbWrapper">SECOND POST</div></article></html>`

describe('excerptOfThread', () => {
  it('첫 글만, 인용 제거, 태그·공백 정리, 240자', () => {
    const html = threadHtml(
      `<blockquote class="x">quoted <b>text</b></blockquote><p>${SECRET}&nbsp;hi</p>\n<p>${'y'.repeat(300)}</p>`,
    )
    const e = excerptOfThread(html) as string
    expect(e.startsWith(`${SECRET} hi y`)).toBe(true)
    expect(e).toHaveLength(240)
    expect(e).not.toMatch(/quoted|SECOND|</)
  })
  it('본문을 못 찾으면 undefined', () => {
    expect(excerptOfThread('<html></html>')).toBeUndefined()
    expect(excerptOfThread('<article class="message-body"></article>')).toBeUndefined()
  })
})

describe('runAll 스레드 발췌', () => {
  // 본문(content:encoded) 없는 뉴스 RSS 12건 → 스레드 발췌 대상
  const bareRss = `<rss><channel>${Array.from(
    { length: 12 },
    (_, i) =>
      `<item><title>Bare ${i}</title><link>https://forum.fractalaudio.com/threads/bare-${i}.${9000 + i}/</link>` +
      `<guid>https://forum.fractalaudio.com/threads/bare-${i}.${9000 + i}/</guid>` +
      `<pubDate>Tue, 08 Dec 2026 12:${10 + i}:00 +0000</pubDate></item>`,
  ).join('')}</channel></rss>`
  const NEWS_RSS = 'https://forum.fractalaudio.com/forums/news.59/index.rss'
  const bare = (u: string) => (u === NEWS_RSS ? { body: bareRss } : undefined)
  const setup = (route: (u: string) => { status?: number; body?: string } | undefined, disallow?: string) => {
    const store = memoryStore()
    if (disallow) store.robots.set(FORUM_HOST, { at: new Date(NOW).toISOString(), disallow: [disallow] })
    const fetchFn = fakeFetch((u) => route(u) ?? (FIXTURE_ROUTES[u] ? { body: fx(FIXTURE_ROUTES[u]) } : undefined))
    const sent: { title: string; forum?: string; excerpt?: string }[] = []
    const translateFetchFn: TranslateFetch = async (_u, init) => {
      const items = JSON.parse(JSON.parse(init.body).messages[0].content).items
      sent.push(...items)
      const t = items.map((i: { title: string }) => i.title)
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ ko: t, ja: t }) }] }),
      )
    }
    const sleeps: number[] = []
    const run = () =>
      runAll(store, { now: NOW, fetchFn, translateFetchFn, apiKey: KEY, sleep: async (ms) => void sleeps.push(ms) })
    return { store, fetchFn, sent, sleeps, run }
  }
  const threadCalls = (f: { calls: string[] }) => f.calls.filter((u) => u.includes('/threads/'))

  it('RSS 발췌 없는 화제만 5초 간격으로 받고, 발췌는 저장되지 않는다', async () => {
    const t = setup((u) => (u.includes('/threads/') ? { body: threadHtml(`<p>${SECRET}</p>`) } : bare(u)))
    await t.run()
    const calls = threadCalls(t.fetchFn)
    // 피드의 뉴스 섹션이 8건 상한이라 10건 상한(THREAD_MAX)은 안전장치로만 존재한다
    expect(calls.length).toBe(8)
    expect(t.sent.filter((i) => i.excerpt === SECRET)).toHaveLength(8)
    expect(t.sleeps.filter((ms) => ms === 5000)).toHaveLength(8)
    // RSS 발췌가 있는 글은 스레드를 받지 않는다
    const feed = JSON.parse(t.store.feed() ?? '') as NewsFeed
    for (const it of feed.news.items) if (!it.title.startsWith('Bare')) expect(calls).not.toContain(it.url)
    expect(t.store.feed()).not.toContain(SECRET)
    expect(JSON.stringify(t.store.translations())).not.toContain(SECRET)
  })

  it('robots 불허면 스레드를 받지 않는다', async () => {
    const t = setup(bare, '/threads/')
    await t.run()
    expect(threadCalls(t.fetchFn)).toHaveLength(0)
  })

  it('스레드 fetch 실패(404)여도 forum만으로 번역한다', async () => {
    const t = setup(bare)
    await t.run()
    expect(threadCalls(t.fetchFn).length).toBeGreaterThan(0)
    expect(t.sent.length).toBeGreaterThan(0)
    expect(t.sent.some((i) => i.forum && !i.excerpt)).toBe(true)
  })
})

it('excerptOf: 이모지가 240자 경계에 걸려도 반 토막 나지 않고, 본문의 &lt;는 태그로 오인되지 않는다', () => {
  const ex = excerptOf(`${'a'.repeat(239)}😀b`)
  expect(ex.length).toBe(241) // 239 + 서로게이트 쌍 2
  expect(/[\uD800-\uDBFF]$/.test(ex)).toBe(false)
  expect(excerptOf('x &lt; y &gt; z')).toBe('x < y > z')
})
