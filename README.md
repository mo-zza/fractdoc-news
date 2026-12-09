# fractdoc-news

[Fractdoc](https://www.fractdoc.com) 홈의 뉴스 대시보드에 쓰이는 **정적 피드**를 만든다.
Fractal Audio 공식 포럼(`forum.fractalaudio.com`)의 공개 RSS·목록 페이지를 30분마다 모아
`오늘의 뉴스 / 지금 이슈 / 릴리스` 3섹션 JSON으로 내보낸다. GitHub Actions(cron)가 수집하고 GitHub Pages가 서빙한다.

## 피드 URL

```
https://mo-zza.github.io/fractdoc-news/feed.json
```

GitHub Pages는 `access-control-allow-origin: *`로 응답하므로 브라우저에서 바로 fetch할 수 있다.

## 로컬 실행

Node 24 이상. 런타임 의존성은 없다 (Node 네이티브 TypeScript 실행).

```sh
node src/cli.ts        # 또는 npm run collect — 소스 20개를 실제 포럼에서 수집
npm install            # 테스트·타입 검사용 devDependency (vitest, typescript, @types/node)
npm test               # 픽스처 기반 테스트
npm run typecheck      # tsc --noEmit
```

한 번 실행하면 요청 사이 2초를 두고 20건(robots.txt가 만료됐으면 +1건)을 순차로 보낸다. 약 45초 걸린다.

## 동작

- `.github/workflows/news.yml`: `*/30 * * * *` + 수동 실행. 수집 후 `state/`·`public/`에 변경이 있을 때만 `github-actions[bot]`이 커밋·푸시한다.
  피드(`public/`)가 바뀌었거나 수동 실행이면 Pages로 배포한다.
- 변경 판정은 `generatedAt`과 이슈 `score`(시간 감쇠로 매번 달라짐)를 제외하고 비교한다. 소스별 `okAt`은 6시간마다만 갱신해 커밋 수를 억제한다.
- 번역: 뉴스·이슈 제목(릴리스 제외)을 Claude API(`claude-haiku-5-5`)로 ko·ja 번역해 항목의 `tr: { ko?, ja? }`에 싣는다(`title`은 영어 원문 그대로).
  캐시 `state/translations.json`에 없는 제목만 한 번에 최대 60건 1회 호출하며, 응답 검증에 하나라도 실패하면 그 배치는 버린다. 키가 없거나 실패하면 `tr` 없이 피드를 낸다.
  하루 약 50건 기준 월 $0.3 이하. GitHub Actions secret 이름은 `ANTHROPIC_API_KEY`. 현재 피드에 없고 14일 지난 캐시는 지운다.
- 첫 실행(`state/` 없음)은 전부 새로 수집한다.

## 데이터 모델

`src/types.ts`가 계약이다. 프론트는 `parseFeed`로 아래 모양을 검증한다.

- `feed.json` = `{ v: 1, generatedAt, news, issues, releases }`. 각 섹션은 `{ items, sources, failing, oldestOkAt, status?, probe? }`.
  - `news`: 전체 포럼 최신 + News 포럼 (릴리스·이슈에 이미 나온 글·잡담/거래/번역/벤더 포럼 제외), 최신순 10건.
  - `issues`: 제품 포럼 목록 7개에서 고정글·72시간 넘게 조용한 글을 빼고 `(2·ln(1+replies) + ln(1+views)) · 0.5^(경과h/48)` 점수 상위 8건.
  - `releases`: 공식 계정(`OFFICIAL`)의 펌웨어·편집기·Fractal-Bot 릴리스. 제목 정규식 + 작성자로 판별, 소스당 180일·20개 누적, 피드에는 최신 8건. 판별이 전부 실패하면 `status: "unclassified"` + `probe`.
  - `failing` = 마지막 시도가 실패한 소스 수. 실패해도 마지막 성공본을 유지한다.
- `state/sources/<id>.json`: 소스 20개(`rss-59`, `rss-all`, `list-*`, `rel-*`)별 `{ rows, raw, okAt?, err?, errAt?, probe? }`.
- `state/robots.json`: 호스트별 robots.txt Disallow 캐시(7일).
- `state/translations.json`: `{ v: 1, items: { [id]: { ko, ja, at } } }` 제목 번역 캐시.

## 포럼 robots.txt 준수

- UA: `fractdoc-news/1.0 (+https://github.com/mo-zza/fractdoc-news)`.
- 시작 시 `robots.txt`를 받아 7일간 캐시하고, 우리 UA 그룹(없으면 `*`)의 `Disallow` 경로는 요청하지 않는다. `robots.txt`를 확인하지 못하면(5xx·네트워크 실패, 이전 값 없음) 확인될 때까지 전부 불허(fail-closed)하고 1시간 뒤 재시도한다.
- 요청은 순차이며 요청 사이 2초 이상 둔다. 30분 주기로 20건 정도이며 공개 RSS와 포럼 목록 1페이지만 읽는다. 로그인·검색·`/whats-new/` 등은 건드리지 않는다.
- 수집한 글의 제목·링크·작성자·수치만 저장하고 본문은 저장하지 않는다. 원문은 항상 포럼 링크로 연결한다.
