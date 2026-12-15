// 소식 아카이브(설계서 23.2.6): 월 = publishedAt(UTC), 저장은 주 단위 chunk(3줄 텍스트). 라우트는 파싱 없이 이어 붙인다.
import type { Store } from './run.ts'
import type { ArchiveIndex, ArchiveItem, Chunk, MonthIds, NewsFeed, NewsItem, NewsKind, Section } from './types.ts'

const SECTIONS: Section[] = ['news', 'issues', 'releases']
const SECTION_OF: Record<NewsKind, Section> = { news: 'news', issue: 'issues', release: 'releases' }
const RANK: Record<NewsKind, number> = { news: 1, issue: 2, release: 3 }
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const KEYS = [
  'source', 'id', 'title', 'url', 'author', 'forum', 'publishedAt', 'lastReplyAt',
  'replies', 'kind', 'product', 'channel', 'downloadUrl', 'tr',
] as const

const emptyChunk = (): Chunk => ({ news: [], issues: [], releases: [] })

/** UTC 일 1–7 → 1, … 29–31 → 5 */
export function chunkOf(publishedAt: string): number {
  const day = Number(publishedAt.slice(8, 10)) || 1
  return Math.min(5, Math.ceil(day / 7))
}

export const encodeChunk = (c: Chunk): string => SECTIONS.map((s) => JSON.stringify(c[s])).join('\n')

/** 없음·불량 → 빈 chunk */
export function decodeChunk(text: string | undefined): Chunk {
  const lines = text?.split('\n')
  if (lines?.length !== 3) return emptyChunk()
  try {
    const arrs = lines.map((l) => JSON.parse(l) as unknown)
    if (!arrs.every(Array.isArray)) return emptyChunk()
    return { news: arrs[0] as ArchiveItem[], issues: arrs[1] as ArchiveItem[], releases: arrs[2] as ArchiveItem[] }
  } catch {
    return emptyChunk()
  }
}

/** 화이트리스트만, undefined 키는 생략(parse.ts가 `downloadUrl: undefined`를 명시적으로 넣어 기존 값을 덮어쓰는 것을 막는다) */
function pick(it: NewsItem): ArchiveItem {
  const out: Record<string, unknown> = {}
  for (const k of KEYS) if (it[k] !== undefined) out[k] = it[k]
  return out as unknown as ArchiveItem
}

const byNewest = (a: ArchiveItem, b: ArchiveItem) =>
  a.publishedAt === b.publishedAt ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.publishedAt < b.publishedAt ? 1 : -1

/** 순수. items는 이미 이 chunk로 라우팅돼 있다. 같은 id는 기존 publishedAt·더 높은 kind 유지, 나머지는 새 값(tr은 `new ?? old`) */
export function mergeChunk(c: Chunk, items: NewsItem[]): Chunk {
  const map = new Map<string, ArchiveItem>()
  for (const s of SECTIONS) for (const it of c[s]) map.set(it.id, it)
  for (const it of items) {
    const n = pick(it)
    const o = map.get(n.id)
    map.set(n.id, o ? { ...o, ...n, publishedAt: o.publishedAt, kind: RANK[n.kind] > RANK[o.kind] ? n.kind : o.kind } : n)
  }
  const out = emptyChunk()
  for (const it of map.values()) out[SECTION_OF[it.kind]].push(it)
  for (const s of SECTIONS) out[s].sort(byNewest)
  return out
}

/** [w1..w5] 문자열 → 월 문서 문자열. 전부 없으면 null. JSON 파싱 없이 줄 단위로 이어 붙인다(w5 → w1 = 최신순) */
export function joinMonth(month: string, chunks: (string | undefined)[]): string | null {
  if (chunks.every((t) => t === undefined)) return null
  // 문자열 검사만(파싱 0): 3줄이 아니거나 줄이 [ ]로 안 감싸이면 그 chunk는 건너뛴다
  const ok = (l: string[]) => l.length === 3 && l.every((x) => x.startsWith('[') && x.endsWith(']'))
  const lines = chunks.map((t) => t?.split('\n') ?? []).filter(ok).reverse()
  const part = (s: number) =>
    `[${lines.map((l) => l[s]?.slice(1, -1)).filter(Boolean).join(',')}]`
  return `{"v":1,"month":"${month}","news":${part(0)},"issues":${part(1)},"releases":${part(2)}}`
}

const parseOr = <T>(text: string | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

const countsOf = (ids: MonthIds) => {
  const c = { news: 0, issues: 0, releases: 0 }
  for (const [, s] of Object.values(ids)) c[s]++
  return c
}

/** 최종 feed를 월·주 chunk로 병합 저장. 쓴 이름 목록을 돌려준다. 쓰기 순서 chunk → ids → index, 바뀐 문자열만 쓴다 */
export async function archiveFeed(store: Store, feed: NewsFeed): Promise<string[]> {
  const monthsText = await store.readArchive('months')
  const parsed = parseOr<unknown>(monthsText, {})
  const firstMonth = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<string, string> // id → 최초 관측 월(피드 publishedAt이 월 경계를 넘어 움직여도 한 달에만 기록)
  const byMonth = new Map<string, NewsItem[]>()
  for (const it of [...feed.releases.items, ...feed.issues.items, ...feed.news.items]) {
    const own = Object.hasOwn(firstMonth, it.id) ? firstMonth[it.id] : undefined
    const m = own ?? it.publishedAt.slice(0, 7)
    if (!MONTH.test(m)) continue
    firstMonth[it.id] = m
    byMonth.set(m, [...(byMonth.get(m) ?? []), it])
  }
  const wrote: string[] = []
  const put = async (name: string, next: string, prev: string | undefined) => {
    if (next === prev) return
    await store.writeArchive(name, next)
    wrote.push(name)
  }
  // months 먼저: 이후 중간 실패해도 다음 실행이 같은 월로 기록해 월 간 중복이 없다
  if (byMonth.size) await put('months', JSON.stringify(firstMonth), monthsText)
  const indexText = await store.readArchive('index')
  const counts = { ...parseOr<ArchiveIndex>(indexText, { v: 1, months: [], counts: {} }).counts }

  for (const [m, items] of byMonth) {
    const idsText = await store.readArchive(`${m}:ids`)
    const ids = parseOr<MonthIds>(idsText, {})
    const routed = new Map<number, NewsItem[]>()
    for (const it of items) {
      const n = (ids[it.id] ??= [chunkOf(it.publishedAt), SECTION_OF[it.kind]])[0]
      routed.set(n, [...(routed.get(n) ?? []), it])
    }
    for (const [n, its] of routed) {
      const name = `${m}:w${n}`
      const prev = await store.readArchive(name)
      const merged = mergeChunk(decodeChunk(prev), its)
      for (const s of SECTIONS) for (const it of merged[s]) ids[it.id] = [n, s]
      await put(name, encodeChunk(merged), prev)
    }
    await put(`${m}:ids`, JSON.stringify(ids), idsText)
    counts[m] = countsOf(ids)
  }

  if (byMonth.size) {
    const months = Object.keys(counts).sort().reverse()
    const next = JSON.stringify({ v: 1, months, counts: Object.fromEntries(months.map((m) => [m, counts[m]])) })
    await put('index', next, indexText)
  }
  return wrote
}
