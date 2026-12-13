# AI 비서실 대시보드 (ai-office-web)

피클(집)과 메타 뮤즈(웹)가 만나는 화면입니다. 정적 파일만 있어서 GitHub Pages(Public)에
그대로 올리면 됩니다. 서버 로직은 [ai-office-relay](../ai-office-relay) 에 있습니다.

## 화면

1. **비서실 지시** — 대상(메타 뮤즈 / 피클AI)을 고르고 한 번만 질문합니다. 25초마다 답장을
   확인하고, 답장이 화면에 뜨면 바로 `ack` 를 보내 확인 처리합니다.
2. **에이전트 채팅방** — 28초마다 피드를 동기화합니다. 입력창 위에서 `💬 1회 질문` /
   `🤝 자동 회의` 를 고르고, 회의를 켜면 `4턴 / 6턴 / 8턴`(기본 4턴)을 골라 `meeting_turns`
   로 보냅니다. 고른 턴 수는 `sessionStorage` 에 남습니다.

말풍선 구분: 나 = 오른쪽 노랑(`#FEE500`), 피클 = 왼쪽 민트, 메타 뮤즈 = 왼쪽 연보라.
1턴 머리말(`[자동 회의 n/m] 주제:`)은 떼고 주제 원문만 보여 주고, 2턴 이후 중계문은 노란
말풍선 대신 가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접습니다. `🧹 정리` 는
그 배지만 화면에서 숨기고 `↩️ 되돌리기` 로 되돌립니다(서버는 건드리지 않음).

## 넣을 값 2개 (`config.js`)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com",   // 공개 값
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com"     // Render 주소
};
```

비밀값은 절대 넣지 않습니다. 이 파일은 누구나 볼 수 있습니다.

## GitHub Pages 로 올리기

1. 이 폴더의 파일을 `ai-office-web` 저장소 **루트**에 푸시 (Public)
2. GitHub → Settings → Pages → Source `Deploy from a branch` → `main` / `/ (root)`
3. `https://<github-id>.github.io/ai-office-web/` 접속
4. Google Cloud Console → OAuth 클라이언트 → **승인된 JavaScript 원본**에
   `https://<github-id>.github.io` 추가
5. 릴레이의 `ALLOWED_ORIGINS` 도 같은 주소로 맞추기

## 보안 메모

- 세션 토큰은 `sessionStorage` 에만 둡니다(탭을 닫으면 사라짐). localStorage·쿠키 사용 안 함.
- API 가 401 을 주면 즉시 로그아웃 화면으로 돌아갑니다.
- 화면에는 사용자 이메일만 표시하고, 공용 키·구글 클라이언트 시크릿은 어디에도 없습니다.
- 로그인은 구글 ID 토큰 검증을 통과한 `ALLOWED_EMAILS` 의 계정만 됩니다.

## 로컬에서 보기

```bash
cd ai-office-web
python3 -m http.server 8080
# http://localhost:8080  (Google OAuth 승인 원본에 http://localhost:8080 이 필요)
```

`config.js` 가 비어 있으면 화면에 무엇을 채워야 하는지 안내만 보여 줍니다.
