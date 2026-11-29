import { describe, expect, it } from 'vitest'
import { parseForumList, parseForumRss } from '../src/parse.ts'
import {
  buildFeed,
  isRelease,
  issueScore,
  JOBS,
  mergeReleases,
  OFFICIAL,
  toRelease,
} from '../src/rules.ts'
import type { NewsItem, SourceState } from '../src/types.ts'
import { fx } from './helpers.ts'

const NOW = Date.parse('2026-12-09T05:00:00Z')
const H = 3_600_000
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

const item = (o: Partial<NewsItem> & { id: string }): NewsItem => ({
  source: 'forum',
  title: o.id,
  url: `https://x/${o.id}`,
  publishedAt: iso(H),
  lastReplyAt: iso(H),
  kind: 'issue',
  forum: { id: 164, name: 'AM4 Discussion' },
  ...o,
})
const state = (rows: NewsItem[], o: Partial<SourceState> = {}): SourceState => ({
  rows,
  raw: rows.length,
  okAt: iso(H),
  ...o,
})

describe('news rules — 소스 목록', () => {
  it('JOBS는 20개(rss 2 + list 7 + rel 11)이고 id·URL이 모두 다르다', () => {
    expect(JOBS).toHaveLength(20)
    expect(JOBS.slice(0, 2).map((j) => j.id)).toEqual(['rss-59', 'rss-all'])
    expect(new Set(JOBS.map((j) => j.id)).size).toBe(20)
    expect(new Set(JOBS.map((j) => j.url)).size).toBe(20)
    expect(JOBS.some((j) => j.id.startsWith('yt'))).toBe(false)
    expect(JOBS.filter((j) => j.kind === 'rss')).toHaveLength(2)
    expect(JOBS.filter((j) => j.kind === 'list')).toHaveLength(7)
    expect(JOBS.filter((j) => j.kind === 'rel')).toHaveLength(11)
  })
})

describe('news rules — 이슈 점수', () => {
  it('score = (2ln(1+replies)+ln(1+views))·0.5^(publishedAt 경과 h/48)', () => {
    const it0 = item({ id: 'a', replies: 10, views: 1000, publishedAt: iso(0) })
    expect(issueScore(it0, NOW)).toBeCloseTo(2 * Math.log(11) + Math.log(1001), 10)
    const it48 = { ...it0, publishedAt: iso(48 * H) }
    expect(issueScore(it48, NOW)).toBeCloseTo(issueScore(it0, NOW) / 2, 10)
  })

  it('오래된 대형 스레드는 시작일 기준으로 감쇠해 새 스레드보다 아래로 간다 (최근 답글이 있어도)', () => {
    const old = item({
      id: 'old',
      replies: 600,
      views: 70000,
      publishedAt: iso(60 * 24 * H),
      lastReplyAt: iso(H),
    })
    const fresh = item({
      id: 'fresh',
      replies: 30,
      views: 2000,
      publishedAt: iso(6 * H),
      lastReplyAt: iso(H),
    })
    const feed = buildFeed({ 'list-164': state([old, fresh]) }, NOW)
    expect(feed.issues.items.map((i) => i.id)).toEqual(['fresh', 'old'])
    expect(feed.issues.items[0]?.score).toBeGreaterThan(feed.issues.items[1]?.score ?? 0)
  })

  it('고정글·제외 포럼·72h 넘게 조용한 스레드는 이슈에서 뺀다', () => {
    const rows = [
      item({ id: 'ok', replies: 5, views: 100 }),
      item({ id: 'sticky', replies: 900, views: 90000, sticky: true }),
      item({ id: 'lounge', replies: 900, views: 90000, forum: { id: 41, name: 'The Lounge' } }),
      item({ id: 'quiet', replies: 900, views: 90000, lastReplyAt: iso(73 * H) }),
    ]
    const feed = buildFeed({ 'list-164': state(rows) }, NOW)
    expect(feed.issues.items.map((i) => i.id)).toEqual(['ok'])
    expect(feed.issues.items[0]).not.toHaveProperty('sticky')
  })

  it('목록 7개의 합집합을 id로 중복 제거하고 상위 8개만 남긴다', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      item({ id: `t${i}`, replies: i, views: i * 10 }),
    )
    const feed = buildFeed({ 'list-164': state(many), 'list-100': state(many.slice(0, 3)) }, NOW)
    expect(feed.issues.items).toHaveLength(8)
    expect(new Set(feed.issues.items.map((i) => i.id)).size).toBe(8)
    expect(feed.issues.items[0]?.id).toBe('t11')
  })
})

describe('news rules — 릴리스 판별', () => {
  const rel = parseForumRss(fx('forum-100.rss'), { id: 100, name: 'Axe-Fx III Discussion' }).filter(
    isRelease,
  )

  it('픽스처(Axe-Fx III RSS)에서 공식 작성자의 펌웨어 릴리스·베타만 잡고 사용자 글은 거른다', () => {
    expect(rel.map((r) => r.title)).toEqual([
      'Axe-Fx III Firmware 34.00 Public Beta',
      'Axe-Fx III Firmware 33.02 Release',
    ])
    // amandio의 "USB Firmware V 1.20 Release"는 제목은 맞지만 작성자가 공식이 아니다
    const usb = parseForumRss(fx('forum-100.rss'), { id: 100, name: 'x' }).find((r) =>
      r.title.startsWith('USB Firmware'),
    )
    expect(usb?.author).toBe('amandio')
    expect(usb && isRelease(usb)).toBe(false)
  })

  it('OFFICIAL은 픽스처의 username--staff 작성자와 일치한다 (iaresee 같은 일반 관리자는 제외)', () => {
    const staff = new Set<string>()
    for (const f of ['forum-59.html', 'forum-100.html', 'forum-164.html']) {
      for (const m of fx(f).matchAll(/<span class="username--staff[^"]*">([^<]+)</g))
        staff.add(m[1] as string)
    }
    expect([...staff].sort()).toEqual([...OFFICIAL].sort())
  })

  it('제품·채널: beta/rc → beta, 그 외 stable, 제품은 포럼 id 매핑', () => {
    const job = JOBS.find((j) => j.id === 'rel-100')
    const [beta, stable] = rel.map((r) => toRelease(r, job as NonNullable<typeof job>))
    expect(beta).toMatchObject({ kind: 'release', channel: 'beta', product: 'Axe-Fx III' })
    expect(stable).toMatchObject({ channel: 'stable' })
    const bot = parseForumRss(fx('forum-76.rss'), { id: 76, name: 'Fractal-Bot' }).filter(isRelease)
    expect(bot.map((r) => r.title)).toContain('Fractal-Bot 3.01.00')
    expect(bot.every((r) => r.author === 'Michael Pickens')).toBe(true)
  })

  it('AM4 Firmware V3.00 Beta 4(Joe Rogers)는 목록 HTML 작성자로도 판별된다', () => {
    const row = parseForumList(fx('forum-164.html'), { id: 164, name: 'AM4' }).find(
      (r) => r.id === 'forum:223681',
    )
    expect(row && isRelease(row)).toBe(true)
  })
})

describe('news rules — 릴리스 누적', () => {
  const r = (id: string, ageDays: number, extra: Partial<NewsItem> = {}) =>
    item({ id, kind: 'release', publishedAt: iso(ageDays * 24 * H), ...extra })

  it('기존 ∪ 신규를 id로 합치고 제목은 최신, 최초 관측 시각은 유지한다', () => {
    const merged = mergeReleases(
      [r('a', 5, { title: 'old title' })],
      [r('a', 1, { title: 'new title' }), r('b', 2)],
      NOW,
    )
    expect(merged.map((x) => x.id)).toEqual(['b', 'a'])
    const a = merged.find((x) => x.id === 'a')
    expect(a?.title).toBe('new title')
    expect(a?.publishedAt).toBe(iso(5 * 24 * H))
  })

  it('180일을 넘긴 항목은 버리고 소스당 20개까지만 보관한다', () => {
    const many = Array.from({ length: 25 }, (_, i) => r(`m${i}`, i + 1))
    expect(mergeReleases([], many, NOW)).toHaveLength(20)
    expect(mergeReleases([r('ancient', 181)], [r('fresh', 1)], NOW).map((x) => x.id)).toEqual([
      'fresh',
    ])
  })
})

describe('news rules — 피드 병합', () => {
  it('RSS 항목의 publishedAt을 같은 스레드의 목록 시작일로 보정한다(RSS pubDate=마지막 글)', () => {
    const rss = item({ id: 'forum:1', kind: 'news', publishedAt: iso(H), lastReplyAt: iso(H) })
    const list = item({ id: 'forum:1', publishedAt: iso(500 * H), sticky: true }) // 이슈에는 안 나옴(고정글)
    const feed = buildFeed({ 'rss-59': state([rss]), 'list-59': state([list]) }, NOW)
    expect(feed.news.items[0]?.publishedAt).toBe(iso(500 * H))
  })

  it('오늘의 뉴스: 잡담·거래·번역·벤더 포럼 글은 뺀다', () => {
    const f = (id: number, name: string) => ({ id, name })
    const rows = [
      item({ id: 'ok', kind: 'news', forum: f(164, 'AM4 Discussion') }),
      item({ id: 'lounge', kind: 'news', forum: f(41, 'The Lounge') }),
      item({ id: 'babel', kind: 'news', forum: f(47, "Babel's Corner") }),
      item({ id: 'tr', kind: 'news', forum: f(97, 'Translations') }),
      item({ id: 'vendor', kind: 'news', forum: f(137, 'Vendors') }),
      item({ id: 'sale', kind: 'news', forum: f(1, 'Gear For Sale') }),
    ]
    const feed = buildFeed({ 'rss-all': state(rows) }, NOW)
    expect(feed.news.items.map((i) => i.id)).toEqual(['ok'])
  })

  it('오늘의 뉴스 = rss-all ∪ rss-59 중 릴리스·이슈에 이미 나온 id는 빼고, id 중복 제거 후 최신순 10건', () => {
    const rel = item({ id: 'r1', kind: 'release', product: 'AM4', publishedAt: iso(H) })
    const hot = item({ id: 'i1', replies: 50, views: 5000 })
    const mk = (id: string, ageH: number): NewsItem =>
      item({ id, kind: 'news', publishedAt: iso(ageH * H), lastReplyAt: iso(ageH * H) })
    const rssAll = [
      mk('r1', 1),
      mk('i1', 1),
      ...Array.from({ length: 8 }, (_, i) => mk(`a${i}`, i + 2)),
    ]
    const rss59 = [mk('a0', 2), ...Array.from({ length: 4 }, (_, i) => mk(`b${i}`, i + 12))]
    const feed = buildFeed(
      {
        'rss-all': state(rssAll),
        'rss-59': state(rss59),
        'rel-164': state([rel]),
        'list-164': state([hot]),
      },
      NOW,
    )
    const ids = feed.news.items.map((i) => i.id)
    expect(ids).not.toContain('r1')
    expect(ids).not.toContain('i1')
    expect(feed.releases.items.map((i) => i.id)).toEqual(['r1'])
    expect(feed.issues.items.map((i) => i.id)).toEqual(['i1'])
    expect(ids.filter((i) => i === 'a0')).toHaveLength(1)
    expect(ids).toHaveLength(10)
    expect(ids.slice(0, 3)).toEqual(['a0', 'a1', 'a2'])
    const times = feed.news.items.map((i) => i.publishedAt)
    expect([...times].sort().reverse()).toEqual(times)
  })

  it('릴리스 소스 raw 합 > 0인데 매칭 0건이면 unclassified + probe 5건', () => {
    const probe = ['a — x', 'b — y', 'c — z']
    const feed = buildFeed(
      {
        'rel-100': state([], { raw: 20, probe }),
        'rel-164': state([], { raw: 20, probe: ['d — w', 'e — v', 'f — u'] }),
      },
      NOW,
    )
    expect(feed.releases.status).toBe('unclassified')
    expect(feed.releases.items).toEqual([])
    expect(feed.releases.probe).toHaveLength(5)
  })

  it('수집 전(raw 0)이거나 매칭이 있으면 unclassified가 아니다', () => {
    expect(buildFeed({}, NOW).releases.status).toBeUndefined()
    const feed = buildFeed(
      { 'rel-100': state([item({ id: 'r', kind: 'release' })], { raw: 20 }) },
      NOW,
    )
    expect(feed.releases.status).toBeUndefined()
    expect(feed.releases.items).toHaveLength(1)
  })

  it('stale: failing = errAt > okAt 인 소스 수, oldestOkAt = 가장 오래된 okAt, 시간 기반 stale은 없다', () => {
    const feed = buildFeed(
      {
        'list-59': state([], { okAt: iso(3 * H), errAt: iso(H), err: 'http 503' }), // failing
        'list-100': state([], { okAt: iso(2 * H), errAt: iso(5 * H), err: 'old' }), // 이후 성공
        'list-139': state([], { okAt: iso(10 * H) }), // 오래됐지만 정상
        'list-114': state([], { okAt: undefined, errAt: iso(H), err: 'robots' }), // 한 번도 성공 못 함
      },
      NOW,
    )
    expect(feed.issues).toMatchObject({ sources: 7, failing: 2, oldestOkAt: iso(10 * H) })
    expect(buildFeed({}, NOW).issues).toMatchObject({ sources: 7, failing: 0, oldestOkAt: null })
    expect(feed.news.sources).toBe(2)
    expect(feed.releases.sources).toBe(11)
  })
})
