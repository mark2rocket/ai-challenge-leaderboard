# AI Challenge Leaderboard

Claude Code 토큰 사용량을 1시간마다 자동 전송해 동료들과 순위를 비교하는 리더보드.

## 설치

```bash
npx ai-challenge init
```

> Node.js 18 이상 필요

## 명령어

```bash
npx ai-challenge init    # 닉네임 등록 + 자동 전송 설정
npx ai-challenge sync    # 지금 데이터 전송
npx ai-challenge status  # 마지막 전송 상태 확인
```

## 리더보드 확인

https://ai-contents-challenge.vercel.app

## 구조

```
.
├── cli/      # Node.js CLI (npx ai-challenge)
└── web/      # Next.js 웹 (Vercel 배포)
```

## 웹 개발 서버

```bash
cd web
cp .env.example .env.local  # POSTGRES_URL 설정
npm install
npm run dev
```

## API

| 엔드포인트 | 설명 |
|-----------|------|
| `POST /api/v1/register` | 닉네임 등록 |
| `POST /api/v1/record` | 사용량 기록 (Bearer 토큰) |
| `GET /api/v1/leaderboard` | 순위 조회 |
| `GET /api/v1/profile/:nickname` | 개인 프로필 |
