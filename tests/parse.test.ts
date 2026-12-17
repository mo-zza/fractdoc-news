import { describe, expect, it } from 'vitest'
import {
  isAllowed,
  parseCount,
  parseForumList,
  excerptOf,
  parseForumRss,
  parseRobots,
} from '../src/parse.ts'
import { fx } from './helpers.ts'

const NEWS = { id: 59, name: 'News' }
const AM4 = { id: 164, name: 'AM4 Discussion' }

describe('news parse — forum RSS', () => {
  const rows = parseForumRss(fx('forum-59.rss'), NEWS)

  it('News 포럼 RSS 20건을 파싱하고 엔티티를 풀고 작성자·replies·ISO 시각을 채운다', () => {
    expect(rows).toHaveLength(20)
    expect(rows[0]).toMatchObject({
      source: 'forum',
      id: 'forum:202435',
      title: 'USB Audio Driver Update for Axe-Fx III, FM3, and FM9',
      author: 'Michael Pickens',
      replies: 86,
      publishedAt: '2026-12-05T17:06:16.000Z',
    })
    expect(
      rows.some((r) => r.title === 'Tim Pierce & Justin Derrico | Fractal Audio Love Letter'),
    ).toBe(true)
    expect(rows.some((r) => r.title.includes('&amp;') || r.title.includes('&#'))).toBe(false)
  })

  it('RSS pubDate는 마지막 글 시각이므로 lastReplyAt에도 같은 값을 둔다', () => {
    expect(rows[0]?.lastReplyAt).toBe(rows[0]?.publishedAt)
  })

  it('content:encoded에서 fractalaudio.com 다운로드 href를 추출한다(없으면 생략)', () => {
    const fw = parseForumRss(fx('forum-100.rss'), { id: 100, name: 'x' })
    const beta = fw.find((r) => r.title === 'Axe-Fx III Firmware 34.00 Public Beta')
    expect(beta?.downloadUrl).toMatch(/\/axefxiii_dsp_rel_34p00_beta1\.zip$/)
    const bot = parseForumRss(fx('forum-76.rss'), { id: 76, name: 'x' }).find(
      (r) => r.title === 'Fractal-Bot 3.01.00',
    )
    expect(bot?.downloadUrl).toBe('http://www.fractalaudio.com/fractal-bot.php')
    expect(fw.find((r) => r.title.startsWith('Green Day'))?.downloadUrl).toBeUndefined()
  })
})

describe('news parse — forum 목록 HTML', () => {
  const rows = parseForumList(fx('forum-164.html'), AM4)

  it('스레드를 파싱하고 고정글을 sticky로 표시한다', () => {
    expect(rows).toHaveLength(5)
    const stickies = rows.filter((r) => r.sticky)
    expect(stickies.map((r) => r.title)).toContain('AM4 Firmware V3.00 Beta 4')
    expect(stickies).toHaveLength(2)
    expect(rows.filter((r) => !r.sticky).length).toBe(rows.length - 2)
  })

  it('시작일(data-timestamp)·마지막 글·replies·views(48K)·작성자·절대 URL을 채운다', () => {
    const beta = rows.find((r) => r.title === 'AM4 Firmware V3.00 Beta 4')
    expect(beta).toMatchObject({
      id: 'forum:223681',
      author: 'Joe Rogers',
      replies: 402,
      views: 48000,
      publishedAt: new Date(1795011698 * 1000).toISOString(),
      lastReplyAt: new Date(1796788290 * 1000).toISOString(),
      url: 'https://forum.fractalaudio.com/threads/am4-firmware-v3-00-beta-4.223681/',
    })
  })

  it('RSS와 목록의 스레드 id가 같은 형식이라 서로 맞춰진다', () => {
    const rss = parseForumRss(fx('forum-164.rss'), AM4)
    const ids = new Set(rows.map((r) => r.id))
    expect(rss.filter((r) => ids.has(r.id)).length).toBeGreaterThanOrEqual(4)
  })
})

describe('news parse — 전체 포럼 RSS', () => {
  it('항목마다 <category domain> 에서 포럼 id·이름을 읽는다', () => {
    const rows = parseForumRss(fx('forum-all.rss'))
    expect(rows).toHaveLength(20)
    const forums = new Map(rows.map((r) => [r.forum?.id, r.forum?.name]))
    expect(forums.get(41)).toBe('The Lounge')
    expect(forums.get(164)).toBe('AM4 Discussion')
    expect(forums.get(100)).toBe('Axe-Fx III Discussion')
    expect(rows.every((r) => r.forum && r.id.startsWith('forum:'))).toBe(true)
  })
})

describe('news parse — 보조', () => {
  it('parseCount', () => {
    expect(parseCount('48K')).toBe(48000)
    expect(parseCount('1.2K')).toBe(1200)
    expect(parseCount('1,234')).toBe(1234)
    expect(parseCount('3M')).toBe(3000000)
    expect(parseCount('abc')).toBeUndefined()
  })

  it('robots: * 그룹 Disallow를 접두·와일드카드로 판정한다 (/whats-new/ 불허, RSS·목록 허용)', () => {
    const dis = parseRobots(fx('robots.txt'))
    expect(dis).toContain('/whats-new/')
    expect(isAllowed(dis, '/whats-new/posts/')).toBe(false)
    expect(isAllowed(dis, '/misc/anything')).toBe(false)
    expect(isAllowed(dis, '/forums/news.59/index.rss')).toBe(true)
    expect(isAllowed(dis, '/forums/am4-discussion.164/')).toBe(true)
  })

  it('robots: 우리 UA 토큰(fractdoc-news) 그룹이 있으면 * 그룹보다 우선한다', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: fractdoc-news\nDisallow: /private/\n'
    expect(parseRobots(txt)).toEqual(['/private/'])
    expect(parseRobots('User-agent: FractdocNewsBot\nDisallow: /\n')).toEqual([])
  })
})

describe('excerptOf', () => {
  it('태그 제거·공백 정리·240자 절단', () => {
    const html = `<![CDATA[<p>Hi&nbsp;<b>all</b></p>\n<p>${'x'.repeat(300)}</p>]]>`
    const e = excerptOf(html)
    expect(e.startsWith('Hi all x')).toBe(true)
    expect(e).toHaveLength(240)
    expect(e).not.toContain('<')
  })
})
