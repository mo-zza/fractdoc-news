# fractdoc-news

[Fractdoc](https://www.fractdoc.com) 홈의 뉴스 대시보드에 쓰이는 **정적 피드**를 만든다.
Fractal Audio 공식 포럼(`forum.fractalaudio.com`)의 공개 RSS·목록 페이지를 30분마다 모아
`오늘의 뉴스 / 지금 이슈 / 릴리스` 3섹션 JSON으로 내보낸다. Cloudflare Worker cron(30분)이 수집해 KV에 저장하고, 같은 Worker가 `/feed.json`으로 서빙한다. (GitHub Actions 러너 IP는 포럼에서 403 차단되어 Worker로 옮겼다.) 비용 0(무료 플랜).

## 피드 URL

```
https://fractdoc-news.<계정>.workers.dev/feed.json
```

`access-control-allow-origin: *`, `cache-control: public, max-age=300`. 피드가 아직 없으면 503 `{"error":"no feed yet"}`. `/`는 `/feed.json`으로 302. 수동 실행 엔드포인트는 없다.

아카이브(설계서 23.2.6): 피드에서 빠진 글도 월 단위로 남긴다. 월 = `publishedAt`(UTC).

- `GET /archive/index.json` — `{ v: 1, months: [내림차순], counts: { 'YYYY-MM': { news, issues, releases } } }`. 아직 없으면 200 `{"v":1,"months":[],"counts":{}}`. `max-age=300`.
- `GET /archive/YYYY-MM.json` — `{ v: 1, month, news, issues, releases }`(항목 = 피드 항목 − `views`·`score`·`sticky`, 섹션 안 publishedAt → id 내림차순). 없는 달은 404 `{"error":"no such month"}`. 현재 UTC 월 이상은 `max-age=300`, 과거월 200은 `max-age=86400, stale-while-revalidate=604800`, 404는 `max-age=300`. 형식이 틀린 경로(`2026-13` 등)는 기존 404 `not found`. 둘 다 CORS `*`.

위키 동기화 상태: `GET /wiki-sync.json` (`cache-control: no-store`). 아직 없으면 503 `{"error":"no status yet"}`.

## 배포

```sh
npm install
npx wrangler kv namespace create NEWS      # 출력된 id를 wrangler.toml의 [[kv_namespaces]] id에 기입
npx wrangler secret put ANTHROPIC_API_KEY  # 선택. 없으면 번역 없이 피드를 낸다
npx wrangler secret put GITHUB_TOKEN       # 위키 동기화용 fine-grained PAT. 아래 '위키 동기화' 참조
npm run deploy
```

수동 실행은 `npm run dev`(`wrangler dev --test-scheduled`) 후 `curl "http://localhost:8787/__scheduled"`.

## 로컬 실행

Node 24 이상. 런타임 의존성은 없다 (Node 네이티브 TypeScript 실행).

```sh
node src/cli.ts        # 또는 npm run collect — 로컬 디버그. 실제 포럼에서 수집해 state/·public/feed.json(gitignore)에 쓴다
npm install            # devDependency (vitest, typescript, @types/node, wrangler)
npm test               # 픽스처 기반 테스트
npm run typecheck      # tsc --noEmit
```

한 번 실행하면 요청 사이 2초를 두고 19건(robots.txt가 만료됐으면 +1건)을 순차로 보낸다. 약 45초 걸린다.

## PBT

`tests/pbt/collector.test.ts`: 속성 기반 테스트(`@anomaly/tear` 0.3.1, 고정 버전). 아카이브 병합·KV 행동 시퀀스(`runAll`+`kvStore`, 쓰기 실패·겹침·레거시 키)·`mergeReleases`의 불변식을 무작위 입력으로 확인한다. `npm test`에 포함된다.

- 실행: `npx vitest run tests/pbt`. 깊게 탐색: `PBT_PROFILE=nightly npx vitest run tests/pbt`(게이트 밖, 수동).
- seed: 파일 상단 `SEED`로 고정(`maxRuns` 25). 실행마다 같은 입력이라 새 반례는 nightly 수동 실행에서만 나온다.
- 실패하면: 출력의 `PBT_REPLAY=…` 로 재생하고(`.tear-failures/`는 gitignore) 반례를 `.example([...])`로 고정한 뒤, 코드 결함이면 고치고 일반 vitest 회귀 테스트를 추가한다. 의도된 동작이면 property를 정책대로 고쳐 쓴다. 불가피하면 `.skip` + 사유 주석. 빨간 채로 두지 않는다.

## 동작

- `src/worker.ts`: cron `*/30 * * * *`이 `runAll`을 돌려 KV(`sources`(소스 상태 묶음, 실행당 1회 put; 구 `src:<id>`는 읽기 fallback), `robots:<host>`, `translations`, `feed`, `run:at`)를 갱신한다. fetch 핸들러는 KV `feed`를 서빙한다.
- 변경 판정은 `generatedAt`을 제외하고 비교한다. 소스별 `okAt`은 6시간마다만 갱신해 KV 쓰기를 억제한다.
- 번역: 뉴스·이슈 제목(릴리스 제외)을 Claude API(`claude-haiku-5-5`)로 ko·ja 번역해 항목의 `tr: { ko?, ja? }`에 싣는다(`title`은 영어 원문 그대로).
  캐시(KV `translations`)에 없는 제목만 한 번에 최대 60건 1회 호출하며, 응답 검증에 하나라도 실패하면 그 배치는 버린다. 키가 없거나 실패하면 `tr` 없이 피드를 낸다.
  요청에는 포럼명과 RSS 본문 앞 240자(발췌)를 맥락으로 함께 보내되(RSS에 본문이 없는 화제 글은 번역 대상일 때만 스레드 첫 글을 받아 쓴다: robots 허용 시, 5초 간격, run당 10건), 저장·로그하지 않는다. 캐시 항목의 `pv`(프롬프트 버전)가 다르면 재번역하며, 성공 전까지 옛 번역을 쓴다.
  하루 약 50건 기준 월 $0.3 이하. Worker secret 이름은 `ANTHROPIC_API_KEY`. 현재 피드에 없고 14일 지난 캐시는 지운다.
- 첫 실행(KV 비어 있음)은 전부 새로 수집한다.
- 위키 동기화는 아래 '위키 동기화' 절.

## Slack 알림

```sh
npx wrangler secret put SLACK_WEBHOOK   # https://hooks.slack.com/services/… (Incoming Webhook URL)
```

없으면 알림 없이 동작한다. 조건 3개, 같은 종류는 6시간에 한 번만(KV `alert:<kind>`):

- `crash:<cron>`: cron 분기(수집·위키·워밍)가 예외로 끝남
- `all-failed`: 수집에서 전 소스가 실패
- `stale`: 워밍 cron(10분)이 보니 마지막 수집 실행 시각(KV `run:at`, 실행마다 기록)이 90분 넘게 멈춤

## 데이터 모델

`src/types.ts`가 계약이다. 프론트는 `parseFeed`로 아래 모양을 검증한다.

- `feed.json` = `{ v: 1, generatedAt, news, issues, releases }`. 각 섹션은 `{ items, sources, failing, oldestOkAt, status?, probe? }`.
  - `news`(=공지): News 게시판(`rss-59`)만. 마지막 활동 60일 이내, 릴리스로 분류된 글 제외, 마지막 활동 내림차순 8건(고정글 포함, `publishedAt`은 시작일).
  - `issues`(=화제): 기기 토론 게시판 6개(News 제외)에서 고정글·공식 작성자·답글 3 미만·릴리스·공지 글을 빼고, 시작일 72시간 이내를 답글 수 내림차순(같으면 마지막 답글) 8건. 5건 미만이면 같은 규칙을 7일 창으로 다시 돌린다. 점수 없음.
  - `releases`: 공식 계정(`OFFICIAL`)의 펌웨어·편집기·Fractal-Bot 릴리스. 제목 정규식 + 작성자로 판별, 소스당 180일·20개 누적, 피드에는 최신 8건. 판별이 전부 실패하면 `status: "unclassified"` + `probe`.
  - `failing` = 마지막 시도가 실패한 소스 수. 실패해도 마지막 성공본을 유지한다.
- KV `src:<id>`: 소스 19개(`rss-59`, `list-*`, `rel-*`)별 `{ rows, raw, okAt?, err?, errAt?, probe? }`.
- KV `robots:<host>`: 호스트별 robots.txt Disallow 캐시(7일).
- KV `translations`: `{ v: 1, items: { [id]: { ko, ja, at, pv } } }` 제목 번역 캐시.
- KV `archive:<YYYY-MM>:w1..w5`: 주 단위 chunk(UTC 일 1–7 / 8–14 / 15–21 / 22–28 / 29–31). 3줄 텍스트 — 1줄 news, 2줄 issues, 3줄 releases, 각 줄은 compact JSON 배열. 라우트는 JSON 파싱 없이 줄을 이어 붙여 월 문서를 만든다(w5 → w1 = 최신순).
- KV `archive:<YYYY-MM>:ids`: `{ id: [chunk 번호, 섹션] }`. 월 안 id는 유일하다 — 이미 있는 id는 처음 기록된 chunk·publishedAt을 유지한다(월 간 중복은 `archive:months`로 막는다).
- KV `archive:months`: `{ id: 'YYYY-MM' }` 최초 관측 월. 피드 publishedAt이 다른 달로 움직여도 id는 이 월에만 기록한다(months → chunk → ids → index 순, 바뀔 때만 쓴다).
- KV `archive:index`: 위 index 원문. 매 run 병합하되(피드가 같으면 쓰기 0, 읽기만), 문자열이 바뀐 키만 쓴다(chunk → ids → index 순). 로컬 `node src/cli.ts`는 `public/archive/<name>.txt`에 쓴다.

## 포럼 robots.txt 준수

- UA: `fractdoc-news/1.0 (+https://github.com/mo-zza/fractdoc-news)`.
- 시작 시 `robots.txt`를 받아 7일간 캐시하고, 우리 UA 그룹(없으면 `*`)의 `Disallow` 경로는 요청하지 않는다. `robots.txt`를 확인하지 못하면(5xx·네트워크 실패, 이전 값 없음) 확인될 때까지 전부 불허(fail-closed)하고 1시간 뒤 재시도한다.
- 요청은 순차이며 요청 사이 2초 이상 둔다. 30분 주기로 19건 정도이며 공개 RSS와 포럼 목록 1페이지만 읽는다. 로그인·검색·`/whats-new/` 등은 건드리지 않는다.
- 수집한 글의 제목·링크·작성자·수치만 저장하고 본문은 저장하지 않는다. 원문은 항상 포럼 링크로 연결한다.

## 캐시 워밍

세 번째 cron `*/10 * * * *`(`WARM_CRON`)이 `https://www.fractdoc.com/build.json`의 `builtAt`을 KV `warm:builtAt`과 비교한다. 같으면 요청 1건으로 끝낸다. 바뀌었으면(= 새 배포) 사이트 빌드가 생성한 `/warm.txt`(줄마다 `/`로 시작하는 경로, `#` 주석 가능)의 URL을 5개씩 한 번씩 GET해 Vercel CDN 캐시를 채우고 `builtAt`을 저장한다. 배포 직후 첫 방문자가 느린 것을 막는 용도다.
한도: 무료 플랜 서브요청 50회 → 목록은 앞 **45개**만 쓴다(build.json·warm.txt 포함 최대 47회). 개별 실패는 삼키고 `fail`로만 센다. build.json·warm.txt 조회 실패는 로그만 남기고 다음 틱에 다시 시도한다. 코드는 `src/warm.ts`.

## 위키 동기화 (설계서 §18)

두 번째 cron `15 */3 * * *`(`WIKI_CRON`, 3시간)이 `wiki.fractalaudio.com`의 추적 페이지 revid를 조회해 `mo-zza/fractdoc` main의 `data/raw/wiki/`에 **원자적 1커밋**(`.wiki` n개 + `index.json`)을 만든다. 재생성·배포는 Vercel 빌드가 한다. 뉴스 cron과 별도 invocation이라 서브요청 한도가 분리된다. 코드는 `src/wiki.ts`.

흐름: GitHub `main` head·`data/raw/wiki/index.json`(마지막 동기화 revid의 유일한 원천) 읽기 → 위키 `api.php` revid 조회(50개 배치) → 바뀐 페이지만 본문 `revids=` 1회 → Git Data API(tree → commit → ref PATCH `force:false`) → KV status → 사이트 `/build.json`으로 배포 반영 판정. 커밋 제목은 `wiki-sync: n pages (…)`, author는 생략(토큰 소유자). 커밋이 실패하면 index.json이 그대로라 다음 틱이 같은 페이지를 다시 잡는다.

- **틱당 본문 상한**: 기본 1MB(`CAP_MAX`). 넘으면 index 순서로 자르고 나머지는 `pending`(최소 1개는 항상 받는다).
- **자가 회복**: 위험 작업 전에 KV `wiki:attempts.open`에 표식을 남긴다. 다음 틱에 표식이 남아 있으면 직전 실행이 죽은 것(CPU 초과 등)이다. cap을 절반(최소 100KB)으로 줄이고, 같은 페이지·같은 revid에서 3번 죽으면 `skipped`(`died 3x @<revid>`)로 건너뛴다. 위키에 새 revid가 생기면 다시 시도한다. 정상 커밋하면 cap이 2배로 회복된다.
- `site`는 사이트 `/build.json`을 그대로 옮긴 값이다(`wikiTs`, `builtAt`, `orphans` = i18n 고아 키 수. 0이 아니면 정리가 필요하다는 경고).
- 3xx 응답은 따라가지 않고 오류(`wiki 301`)로 처리한다(허락 범위 우회 방지). api.php가 200이라도 `query`가 없으면(레이트리밋 등) `wiki parse` 오류다.
- **deploy**: `live`(사이트 `wikiTs` ≥ 커밋 `maxTs`) / `pending`(커밋 30분 이내) / `stale`(30분 넘게 미반영 = 빌드 실패·게이트 위반·Hobby Blocked). 사이트 조회 실패는 `deploy`를 갱신하지 않고 `err`로도 남기지 않는다.
- **KV 키**: `wiki:status`(`/wiki-sync.json`), `wiki:attempts`, `robots:wiki.fractalaudio.com`(7일 캐시). 변경 없는 틱은 서브요청 약 7회(GitHub 3 + 위키 3 + 사이트 1), 변경 틱은 최대 12회.
- **시크릿** `GITHUB_TOKEN`: fine-grained PAT, Resource owner `mo-zza`, 저장소 `mo-zza/fractdoc` 1개, **Contents: Read and write만**. 토큰은 `Authorization: Bearer`로만 보내고 로그·status에 남기지 않는다. 없으면 fetch 없이 status `err: "no token"`이다.
- **status.err**: 단계와 상태코드만(`wiki 403`·`github 401 ref`·`github 422 ref`·`robots`·`no token`). 응답 본문은 담지 않는다. 오류가 나도 throw하지 않는다.
- 위키 UA는 `WIKI_UA`(`src/wiki.ts` 상수 1곳). 위키 요청 사이 5초(Crawl-delay)를 둔다.

### 위키 robots 예외와 근거

위키 robots.txt는 `User-agent: *`에 `Disallow: /wiki/api.php`를 둔다. **wiki maintainer(포럼 닉 Yek)가 2026-12-10 Fractdoc 운영자에게 봇 접근을 허락했다**(범위: `/wiki/api.php`, 3시간마다 수 회 요청, Crawl-delay 준수). 그래서 코드의 `ROBOTS_CONSENT`에 **`wiki.fractalaudio.com` + `/wiki/api.php` 한 쌍만** 정확 일치로 통과시킨다(접두 `/wiki/api.php2`, 다른 호스트·경로는 통과하지 않는다). 그 외에는 기존대로 robots를 따르고 확인 실패 시 fail-closed다. 본문은 `index.php?action=raw`(robots 금지)가 아니라 허락된 api.php로만 받는다. 허락이 철회되면 `ROBOTS_CONSENT`의 항목을 지우고 배포한다(즉시 fail-closed).
