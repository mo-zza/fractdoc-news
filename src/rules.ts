// 순수 함수: 소스 목록·릴리스 판별·점수·피드 병합 (설계서 §16.4). I/O 없음.
import type { ForumRef } from './parse.ts'
import type { NewsFeed, NewsItem, NewsSection, SourceState } from './types.ts'

export const FORUM_HOST = 'forum.fractalaudio.com'

export const ROBOTS_TTL_MS = 7 * 86_400_000
/** 변경이 없을 때 okAt만 갱신하려고 상태 파일을 다시 쓰는 최소 간격(커밋 수 억제) */
export const OK_REFRESH_MS = 6 * 3_600_000
const DAY = 86_400_000
const HOUR = 3_600_000

export type JobKind = 'rss' | 'list' | 'rel'
export interface Job {
  id: string
  kind: JobKind
  host: string
  url: string
  forum?: ForumRef
  /** 릴리스 제품명 (rel 전용) */
  product?: string
}

/** 포럼 id → [canonical slug, 포럼명, 릴리스 제품명] (slug는 홈 HTML에서 채취, 리다이렉트 방지) */
const FORUMS: Record<number, [string, string, string]> = {
  59: ['news', 'News', 'News'],
  100: ['axe-fx-iii-discussion', 'Axe-Fx III Discussion', 'Axe-Fx III'],
  139: ['fm9-discussion', 'FM9 Discussion', 'FM9'],
  114: ['fm3-discussion', 'FM3 Discussion', 'FM3'],
  164: ['am4-discussion', 'AM4 Discussion', 'AM4'],
  155: ['vp4-discussion', 'VP4 Discussion', 'VP4'],
  168: ['icons-plugins-apps', 'ICONS Plugins & Apps', 'ICONS'],
  106: ['axe-edit-iii', 'Axe-Edit III', 'Axe-Edit III'],
  143: ['fm9-edit', 'FM9-Edit', 'FM9-Edit'],
  132: ['fm3-edit', 'FM3-Edit', 'FM3-Edit'],
  167: ['am4-edit', 'AM4-Edit', 'AM4-Edit'],
  76: ['fractal-bot', 'Fractal-Bot', 'Fractal-Bot'],
}

const LIST_IDS = [59, 100, 139, 114, 164, 155, 168]
const REL_IDS = [100, 139, 114, 164, 155, 168, 106, 143, 132, 167, 76]

function forumJob(kind: 'rss' | 'list' | 'rel', fid: number): Job {
  const [slug, name, product] = FORUMS[fid] as [string, string, string]
  const base = `https://${FORUM_HOST}/forums/${slug}.${fid}/`
  return {
    id: `${kind}-${fid}`,
    kind,
    host: FORUM_HOST,
    url: kind === 'list' ? base : `${base}index.rss`,
    forum: { id: fid, name },
    product: kind === 'rel' ? product : undefined,
  }
}

/** 포럼 전체 최신 RSS (오늘의 뉴스 합류용) */
const RSS_ALL_JOB: Job = {
  id: 'rss-all',
  kind: 'rss',
  host: FORUM_HOST,
  url: `https://${FORUM_HOST}/forums/-/index.rss`,
}

/** 20개 소스. 한 번 실행에 전부 수집한다 (rss 2 + list 7 + rel 11) */
export const JOBS: Job[] = [
  forumJob('rss', 59),
  RSS_ALL_JOB,
  ...LIST_IDS.map((f) => forumJob('list', f)),
  ...REL_IDS.map((f) => forumJob('rel', f)),
]

// ── 릴리스 판별 ──────────────────────────────────────────────

/** 포럼 목록 HTML의 `username--staff` 작성자(2026-12-09 픽스처 3종에서 채취) */
export const OFFICIAL = new Set(['FractalAudio', 'Admin M@', 'Michael Pickens', 'Joe Rogers'])
const REL_TITLE_A = /(firmware|fractal-bot|-edit\b|axe-edit)/i
const REL_TITLE_B = /(release|beta|version|\bv?\d+\.\d+)/i

export const isRelease = (it: NewsItem): boolean =>
  REL_TITLE_A.test(it.title) && REL_TITLE_B.test(it.title) && !!it.author && OFFICIAL.has(it.author)

export const channelOf = (title: string): 'beta' | 'stable' =>
  /\bbeta\b|\brc\d*\b/i.test(title) ? 'beta' : 'stable'

export function toRelease(it: NewsItem, job: Job): NewsItem {
  return { ...it, kind: 'release', product: job.product, channel: channelOf(it.title) }
}

/** rel-* 누적: 기존 ∪ 신규를 id로 합친다(제목·링크는 최신, 최초 관측 시각 유지). 180일 초과 삭제, 20개 보관 */
export function mergeReleases(prev: NewsItem[], fresh: NewsItem[], now: number): NewsItem[] {
  const byId = new Map(prev.map((r) => [r.id, r]))
  for (const f of fresh) {
    const old = byId.get(f.id)
    byId.set(
      f.id,
      old && old.publishedAt < f.publishedAt ? { ...f, publishedAt: old.publishedAt } : f,
    )
  }
  return [...byId.values()]
    .filter((r) => now - Date.parse(r.publishedAt) <= 180 * DAY)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .slice(0, 20)
}

// ── 이슈 점수 ────────────────────────────────────────────────

/** 잡담·거래·번역·벤더 포럼(카테고리 이름 기준). 이슈·오늘의 뉴스에서 뺀다 */
export const EXCLUDED_FORUM =
  /lounge|babel|translation|vendor|for[- ]?sale|classified|wanted|marketplace|off[- ]?topic/i

/** (2·ln(1+replies) + ln(1+views)) · 0.5^(publishedAt 경과 h / 48) */
export function issueScore(it: NewsItem, now: number): number {
  const ageH = Math.max(0, (now - Date.parse(it.publishedAt)) / HOUR)
  return (2 * Math.log(1 + (it.replies ?? 0)) + Math.log(1 + (it.views ?? 0))) * 0.5 ** (ageH / 48)
}

// ── 피드 병합 ────────────────────────────────────────────────

const dedupe = (items: NewsItem[]) => {
  const seen = new Set<string>()
  return items.filter((i) => !seen.has(i.id) && !!seen.add(i.id))
}
const byPublished = (a: NewsItem, b: NewsItem) => b.publishedAt.localeCompare(a.publishedAt)
const pub = ({ sticky: _s, ...rest }: NewsItem): NewsItem => rest

function meta(ids: string[], st: Record<string, SourceState | undefined>) {
  let failing = 0
  let oldest: string | null = null
  for (const id of ids) {
    const s = st[id]
    if (!s) continue
    if (s.errAt && s.errAt > (s.okAt ?? '')) failing++
    if (s.okAt && (oldest === null || s.okAt < oldest)) oldest = s.okAt
  }
  return { sources: ids.length, failing, oldestOkAt: oldest }
}

export function buildFeed(st: Record<string, SourceState | undefined>, nowMs: number): NewsFeed {
  const idsOf = (kind: JobKind) => JOBS.filter((j) => j.kind === kind).map((j) => j.id)
  const rows = (id: string) => st[id]?.rows ?? []

  // RSS pubDate는 마지막 글 시각이다. 목록 HTML(시작일)에 같은 스레드가 있으면 시작일로 바꾼다.
  const startOf = new Map<string, string>()
  for (const id of idsOf('list')) for (const r of rows(id)) startOf.set(r.id, r.publishedAt)
  const withStart = (r: NewsItem): NewsItem => {
    const s = startOf.get(r.id)
    return s && s < r.publishedAt ? { ...r, publishedAt: s } : r
  }

  const relIds = idsOf('rel')
  const releases = dedupe(relIds.flatMap(rows).map(withStart).sort(byPublished))
  const relItems = releases.slice(0, 8)
  const rawSum = relIds.reduce((n, id) => n + (st[id]?.raw ?? 0), 0)
  const unclassified = rawSum > 0 && releases.length === 0
  const relSection: NewsSection = {
    items: relItems.map(pub),
    ...meta(relIds, st),
    ...(unclassified
      ? {
          status: 'unclassified' as const,
          probe: relIds.flatMap((id) => st[id]?.probe ?? []).slice(0, 5),
        }
      : {}),
  }

  const issues = dedupe(idsOf('list').flatMap(rows))
    .filter(
      (r) =>
        !r.sticky &&
        !EXCLUDED_FORUM.test(r.forum?.name ?? '') &&
        Date.parse(r.lastReplyAt ?? r.publishedAt) >= nowMs - 72 * HOUR,
    )
    .map((r) => ({
      ...r,
      kind: 'issue' as const,
      score: Math.round(issueScore(r, nowMs) * 100) / 100,
    }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, 8)
    .map(pub)

  // 오늘의 뉴스 = 전체 포럼 최신(rss-all) ∪ News 포럼(rss-59). 위 두 섹션에 이미 나온 글은 뺀다
  const shown = new Set([...relItems, ...issues].map((i) => i.id))
  const news = dedupe(idsOf('rss').flatMap(rows).map(withStart).sort(byPublished))
    .filter((r) => !shown.has(r.id) && !EXCLUDED_FORUM.test(r.forum?.name ?? ''))
    .slice(0, 10)
    .map(pub)

  return {
    v: 1,
    generatedAt: new Date(nowMs).toISOString(),
    news: { items: news, ...meta(idsOf('rss'), st) },
    issues: { items: issues, ...meta(idsOf('list'), st) },
    releases: relSection,
  }
}
