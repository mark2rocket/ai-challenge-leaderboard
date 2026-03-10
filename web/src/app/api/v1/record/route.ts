import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';

// 인메모리 rate limit 저장소 (프로덕션에서는 Redis 등으로 교체 권장)
// key: api_key_hash, value: 1시간 내 요청 타임스탬프 배열
const rateLimitStore = new Map<string, number[]>();

const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1시간
const RATE_LIMIT_MAX = 2; // 1시간 내 최대 2회

function isRateLimited(api_key_hash: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (rateLimitStore.get(api_key_hash) ?? []).filter(
    (ts) => ts > windowStart
  );
  return timestamps.length >= RATE_LIMIT_MAX;
}

function incrementRateLimit(api_key_hash: string): void {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (rateLimitStore.get(api_key_hash) ?? []).filter(
    (ts) => ts > windowStart
  );
  timestamps.push(now);
  rateLimitStore.set(api_key_hash, timestamps);
}

export async function POST(request: NextRequest) {
  // Authorization 헤더에서 Bearer 토큰 추출
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'AUTH_INVALID' }, { status: 401 });
  }

  const api_key = authHeader.slice(7).trim();
  if (!api_key) {
    return NextResponse.json({ error: 'AUTH_INVALID' }, { status: 401 });
  }

  // SHA-256 해시로 DB 조회
  const api_key_hash = createHash('sha256').update(api_key).digest('hex');

  try {
    const userResult = await sql`
      SELECT id FROM users WHERE api_key_hash = ${api_key_hash} AND is_active = true LIMIT 1
    `;

    if (userResult.rows.length === 0) {
      return NextResponse.json({ error: 'AUTH_INVALID' }, { status: 401 });
    }

    const userId = userResult.rows[0].id as string;

    // 요청 본문 파싱 (파라미터 검증을 rate limit보다 먼저 수행)
    let body: {
      period_start?: string;
      period_end?: string;
      input_tokens?: number;
      output_tokens?: number;
      cache_read_tokens?: number;
      cache_write_tokens?: number;
      estimated_cost_usd?: number;
      session_count?: number;
      usage_minutes?: number;
    };

    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'INVALID_JSON', message: '요청 본문이 올바른 JSON 형식이 아닙니다.' },
        { status: 400 }
      );
    }

    const {
      period_start,
      period_end,
      input_tokens = 0,
      output_tokens = 0,
      cache_read_tokens = 0,
      cache_write_tokens = 0,
      estimated_cost_usd = 0,
      session_count = 0,
      usage_minutes = 0,
    } = body;

    if (!period_start || !period_end) {
      return NextResponse.json(
        { error: 'INVALID_PARAMS', message: 'period_start, period_end는 필수입니다.' },
        { status: 400 }
      );
    }

    // Rate limit 사전 확인 (초과 시 즉시 거절)
    if (isRateLimited(api_key_hash)) {
      return NextResponse.json(
        {
          error: 'RATE_LIMIT_EXCEEDED',
          message: '1시간 내 최대 2회까지 전송할 수 있습니다.',
        },
        { status: 429 }
      );
    }

    const total_tokens = input_tokens + output_tokens + cache_read_tokens + cache_write_tokens;

    // records INSERT (멱등성: ON CONFLICT DO NOTHING)
    // ON CONFLICT 발생 시 에러 없이 rowCount === 0 반환
    const insertResult = await sql`
      INSERT INTO records (
        user_id, period_start, period_end,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        total_tokens, estimated_cost_usd, session_count, usage_minutes
      )
      VALUES (
        ${userId}, ${period_start}, ${period_end},
        ${input_tokens}, ${output_tokens}, ${cache_read_tokens}, ${cache_write_tokens},
        ${total_tokens}, ${estimated_cost_usd}, ${session_count}, ${usage_minutes}
      )
      ON CONFLICT (user_id, period_start) DO NOTHING
      RETURNING id
    `;

    // rowCount === 0: 이미 존재하는 레코드 (충돌 발생)
    const already_existed = insertResult.rowCount === 0;

    // 신규 기록인 경우에만 rate limit 카운트 증가 (중복 재전송은 소진 제외)
    if (!already_existed) {
      incrementRateLimit(api_key_hash);
    }

    // last_synced_at 업데이트 (중복 여부와 관계없이 항상 실행)
    await sql`
      UPDATE users SET last_synced_at = NOW() WHERE id = ${userId}
    `;

    return NextResponse.json({
      recorded: true,
      period_start,
      already_existed,
    });
  } catch (e: unknown) {
    console.error('DB error:', e);
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: '서버 오류가 발생했습니다.' },
      { status: 500 }
    );
  }
}
