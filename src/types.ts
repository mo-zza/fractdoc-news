// 뉴스 수집기 ↔ 프론트 계약 (설계서 §16.4). 프론트는 `import type`만 한다.
export type NewsKind = 'news' | 'issue' | 'release'

export interface NewsItem {
  source: 'forum'
  id: string
  title: string
  url: string
  author?: string
  forum?: { id: number; name: string }
  publishedAt: string
  lastReplyAt?: string
  replies?: number
  views?: number
  kind: NewsKind
  product?: string
  channel?: 'beta' | 'stable'
  downloadUrl?: string
  score?: number
  /** 제목 번역(영어 원문은 title 그대로). 번역 실패·키 없음이면 없다. 릴리스는 번역하지 않는다 */
  tr?: { ko?: string; ja?: string }
  /** 목록 HTML 전용. 피드에는 나가지 않는다 */
  sticky?: boolean
}

export interface SourceState {
  rows: NewsItem[]
  /** 마지막 파싱 원시 항목 수 */
  raw: number
  okAt?: string
  err?: string
  errAt?: string
  /** 릴리스 소스에서 매칭 0건일 때 원시 제목(디버깅용) */
  probe?: string[]
}

export interface NewsSection {
  items: NewsItem[]
  sources: number
  failing: number
  oldestOkAt: string | null
  status?: 'unclassified'
  /** unclassified일 때 원시 제목 5개 */
  probe?: string[]
}

export interface NewsFeed {
  v: 1
  generatedAt: string
  news: NewsSection
  issues: NewsSection
  releases: NewsSection
}

/** robots.txt 캐시 (`state/robots.json`, 호스트별) */
export interface RobotsState {
  at: string
  disallow: string[]
}

/** 제목 번역 캐시 (`state/translations.json`, id별) */
export interface TranslationCache {
  v: 1
  /** pv = 번역 프롬프트 버전. 없으면(구 캐시) 재번역 대상 */
  items: Record<string, { ko: string; ja: string; at: string; pv?: number }>
}

// 아카이브(설계서 23.2.6). 항목 = 피드 항목 − views·score·sticky
export type ArchiveItem = Omit<NewsItem, 'views' | 'score' | 'sticky'>
export type Section = 'news' | 'issues' | 'releases'
export type Chunk = Record<Section, ArchiveItem[]>
/** `archive:<m>:ids` — id → [주 chunk 번호 1..5, 섹션] */
export type MonthIds = Record<string, [number, Section]>
export type ArchiveIndex = { v: 1; months: string[]; counts: Record<string, Record<Section, number>> }
