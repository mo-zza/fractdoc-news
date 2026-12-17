// 정규식·indexOf만 쓴다 (의존성 0, DOM 파서 없음).
import type { NewsItem } from './types.ts'

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

const unCdata = (s: string) => s.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')

const text = (s: string) => decodeEntities(unCdata(s)).trim()

/** `<tag ...>body</tag>`의 body. 없으면 undefined */
function tagBody(xml: string, tag: string): string | undefined {
  const open = xml.indexOf(`<${tag}>`)
  if (open < 0) return undefined
  const start = open + tag.length + 2
  const end = xml.indexOf(`</${tag}>`, start)
  return end < 0 ? undefined : xml.slice(start, end)
}

/** "48K"·"1.2K"·"1,234"·"3M" → 숫자 */
export function parseCount(s: string | undefined): number | undefined {
  if (!s) return undefined
  const m = /^\s*([\d.,]+)\s*([kKmM]?)\s*$/.exec(s)
  if (!m) return undefined
  const n = Number((m[1] as string).replace(/,/g, ''))
  if (!Number.isFinite(n)) return undefined
  return Math.round(n * ((m[2] ?? '').toLowerCase() === 'k' ? 1e3 : m[2] ? 1e6 : 1))
}

const isoOf = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined)

const ORIGIN = 'https://forum.fractalaudio.com'
const abs = (href: string) => (href.startsWith('/') ? ORIGIN + href : href)
const threadIdOf = (s: string) => /(?:thread:|\.)(\d+)\/?(?:["?#]|$)/.exec(s)?.[1]

export interface ForumRef {
  id: number
  name: string
}

const DOWNLOAD_HREF =
  /href="(https?:\/\/(?:www\.)?fractalaudio\.com\/(?:downloads\/|fractal-bot\.php|[a-z0-9-]*-downloads\/)[^"]*)"/i

/** `<category domain=".../forums/<slug>.<id>/"><![CDATA[이름]]></category>` → 포럼 */
function forumOf(item: string): ForumRef | undefined {
  const m = /<category domain="[^"]*\/forums\/[^"/]*?\.(\d+)\/">([\s\S]*?)<\/category>/.exec(item)
  return m ? { id: Number(m[1]), name: text(m[2] as string) } : undefined
}

export const EXCERPT_LEN = 240

/** 본문 HTML → 태그 제거·공백 정리한 앞 240자 (번역 맥락용, 저장하지 않는다) */
export function excerptOf(body: string): string {
  // 앞 4,000자만 본다(긴 글의 O(n²) 방지). 태그를 먼저 지우고 엔티티를 풀어야 본문의 `&lt;`가 태그로 오인되지 않는다
  const text = decodeEntities(unCdata(body).slice(0, 4000).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
  // 코드 포인트 단위로 잘라 서로게이트 쌍(이모지)이 반 토막 나지 않게 한다
  return Array.from(text).slice(0, EXCERPT_LEN).join('')
}

/** XenForo 스레드 HTML → 첫 글 본문 발췌(인용 제거). 못 찾으면 undefined */
export function excerptOfThread(html: string): string | undefined {
  const a = html.indexOf('<article class="message-body')
  if (a < 0) return undefined
  const end = html.indexOf('</article>', a)
  const w = html.indexOf('<div class="bbWrapper">', a)
  // 첫 글 안에 본문이 없으면 다음 글을 잡지 않는다
  if (w < 0 || (end >= 0 && w > end)) return undefined
  const raw = html.slice(w + 23, end < 0 ? w + 23 + 20_000 : end)
  // 인용은 안쪽부터 반복 제거(중첩 인용 대비)
  let body = raw
  for (let prev = ''; prev !== body; ) {
    prev = body
    body = body.replace(/<blockquote(?:(?!<blockquote)[\s\S])*?<\/blockquote>/gi, ' ')
  }
  const ex = excerptOf(body)
  return ex || undefined
}

/** XenForo 포럼 RSS. excerpts를 주면 id별 본문 발췌를 채운다(NewsItem에는 싣지 않음). 주의: 실측상 `pubDate`는 시작일이 아니라 마지막 글 시각이다 */
export function parseForumRss(xml: string, fallback?: ForumRef, excerpts?: Map<string, string>): NewsItem[] {
  const out: NewsItem[] = []
  let pos = 0
  for (;;) {
    const a = xml.indexOf('<item>', pos)
    if (a < 0) break
    const b = xml.indexOf('</item>', a)
    if (b < 0) break
    pos = b + 7
    const item = xml.slice(a + 6, b)
    const title = text(tagBody(item, 'title') ?? '')
    const link = text(tagBody(item, 'link') ?? '')
    const at = isoOf(Date.parse(text(tagBody(item, 'pubDate') ?? '')))
    const tid = threadIdOf(tagBody(item, 'guid') ?? '') ?? threadIdOf(link)
    if (!title || !link || !at || !tid) continue
    const body = tagBody(item, 'content:encoded')
    const forum = forumOf(item) ?? fallback
    const ex = body ? excerptOf(body) : ''
    if (excerpts && ex) excerpts.set(`forum:${tid}`, ex)
    out.push({
      source: 'forum',
      id: `forum:${tid}`,
      title,
      url: link,
      author: text(tagBody(item, 'dc:creator') ?? '') || undefined,
      forum,
      publishedAt: at,
      lastReplyAt: at,
      replies: parseCount(tagBody(item, 'slash:comments')),
      kind: 'news',
      downloadUrl: body ? DOWNLOAD_HREF.exec(body)?.[1] : undefined,
    })
  }
  return out
}

const THREAD_OPEN = '<div class="structItem structItem--thread'
const TITLE_A = /<a href="(\/threads\/[^"]+)"[^>]*data-tp-primary="on"[^>]*>\s*([\s\S]*?)\s*<\/a>/
const START = /structItem-startDate[\s\S]*?data-timestamp="(\d+)"/
const LATEST = /structItem-latestDate[^>]*data-timestamp="(\d+)"/
const meta = (label: string) => new RegExp(`<dt>${label}</dt>\\s*<dd>([^<]*)</dd>`)
const REPLIES = meta('Replies')
const VIEWS = meta('Views')

/** XenForo 포럼 목록 HTML(1페이지). 시작일·replies·views·작성자·고정글 */
export function parseForumList(html: string, forum: ForumRef): NewsItem[] {
  const out: NewsItem[] = []
  let a = html.indexOf(THREAD_OPEN)
  while (a >= 0) {
    const next = html.indexOf(THREAD_OPEN, a + THREAD_OPEN.length)
    const block = html.slice(a, next < 0 ? a + 9000 : Math.min(next, a + 9000))
    a = next
    const t = TITLE_A.exec(block)
    const start = START.exec(block)?.[1]
    if (!t || !start) continue
    const href = t[1] as string
    const tid = threadIdOf(href)
    if (!tid) continue
    const last = LATEST.exec(block)?.[1]
    const author = /data-author="([^"]*)"/.exec(block)?.[1]
    out.push({
      source: 'forum',
      id: `forum:${tid}`,
      title: text(t[2] as string),
      url: abs(href),
      author: author ? decodeEntities(author) : undefined,
      forum,
      publishedAt: isoOf(Number(start) * 1000) as string,
      lastReplyAt: last ? isoOf(Number(last) * 1000) : undefined,
      replies: parseCount(REPLIES.exec(block)?.[1]),
      views: parseCount(VIEWS.exec(block)?.[1]),
      kind: 'issue',
      sticky: block.includes('structItem-status--sticky'),
    })
  }
  return out
}

/** robots.txt → 우리 UA 제품 토큰(`fractdoc-news`) 그룹, 없으면 `*` 그룹의 Disallow 패턴 */
export function parseRobots(txt: string): string[] {
  const groups = new Map<string, string[]>()
  let agents: string[] = []
  let collecting = false
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const i = line.indexOf(':')
    if (i < 0) continue
    const key = line.slice(0, i).trim().toLowerCase()
    const val = line.slice(i + 1).trim()
    if (key === 'user-agent') {
      if (!collecting) agents = []
      agents.push(val.toLowerCase())
      collecting = true
      for (const g of agents) if (!groups.has(g)) groups.set(g, [])
    } else {
      collecting = false
      if (key === 'disallow' && val) for (const g of agents) groups.get(g)?.push(val)
    }
  }
  return groups.get('fractdoc-news') ?? groups.get('*') ?? []
}

/** Disallow 패턴(접두 + `*` 와일드카드 + 끝 `$`) 중 하나라도 맞으면 불허 */
export function isAllowed(disallow: string[], path: string): boolean {
  for (const p of disallow) {
    const end = p.endsWith('$')
    const body = (end ? p.slice(0, -1) : p)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
    if (new RegExp(`^${body}${end ? '$' : ''}`).test(path)) return false
  }
  return true
}
