import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';

interface DailyRecord {
  date: string;
  total_tokens: number;
  estimated_cost_usd: number;
  session_count: number;
  usage_minutes: number;
}

interface MetricSummary {
  total_tokens: number;
  estimated_cost_usd: number;
  session_count: number;
  usage_minutes: number;
}

interface ProfileResponse {
  nickname: string;
  registered_at: string;
  ranks: {
    total_tokens: { today: number | null; all_time: number | null };
    estimated_cost_usd: { today: number | null; all_time: number | null };
    session_count: { today: number | null; all_time: number | null };
    usage_minutes: { today: number | null; all_time: number | null };
  };
  summary: {
    today: MetricSummary;
    "7d_total": MetricSummary;
    "7d_avg": MetricSummary;
  };
  daily_records: DailyRecord[];
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ nickname: string }> }
) {
  const { nickname } = await params;

  try {
    // 사용자 조회
    const userResult = await sql`
      SELECT id, nickname, platform, created_at, last_synced_at
      FROM users
      WHERE nickname = ${nickname} AND is_active = true
      LIMIT 1
    `;

    if (userResult.rows.length === 0) {
      return NextResponse.json(
        { error: 'NOT_FOUND', message: '존재하지 않는 사용자입니다.' },
        { status: 404 }
      );
    }

    const user = userResult.rows[0];
    const userId = user.id as string;

    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);

    // 최근 7일 records 조회
    const recordsResult = await sql`
      SELECT period_start, total_tokens, estimated_cost_usd, session_count, usage_minutes,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
      FROM records
      WHERE user_id = ${userId} AND period_start >= ${sevenDaysAgo.toISOString()}
      ORDER BY period_start ASC
    `;

    const allRecords = recordsResult.rows;

    // 일별 집계
    const dailyMap = new Map<string, DailyRecord>();
    for (const rec of allRecords) {
      // Neon은 TIMESTAMPTZ를 Date 객체로 반환하므로 ISO 문자열로 변환
      const periodStartStr = rec.period_start instanceof Date
        ? rec.period_start.toISOString()
        : String(rec.period_start);
      const date = periodStartStr.slice(0, 10); // YYYY-MM-DD
      const existing = dailyMap.get(date) ?? {
        date,
        total_tokens: 0,
        estimated_cost_usd: 0,
        session_count: 0,
        usage_minutes: 0,
      };
      dailyMap.set(date, {
        date,
        total_tokens: existing.total_tokens + Number(rec.total_tokens ?? 0),
        estimated_cost_usd:
          existing.estimated_cost_usd + Number(rec.estimated_cost_usd ?? 0),
        session_count: existing.session_count + Number(rec.session_count ?? 0),
        usage_minutes: existing.usage_minutes + Number(rec.usage_minutes ?? 0),
      });
    }

    const daily_records = Array.from(dailyMap.values()).sort((a, b) =>
      a.date.localeCompare(b.date)
    );

    // 오늘 데이터
    const todayRecords = allRecords.filter((r) => {
      const ps = r.period_start instanceof Date
        ? r.period_start.toISOString()
        : String(r.period_start);
      return ps >= todayStart.toISOString();
    });

    const todaySummary = todayRecords.reduce<MetricSummary>(
      (acc, r) => ({
        total_tokens: acc.total_tokens + Number(r.total_tokens ?? 0),
        estimated_cost_usd: acc.estimated_cost_usd + Number(r.estimated_cost_usd ?? 0),
        session_count: acc.session_count + Number(r.session_count ?? 0),
        usage_minutes: acc.usage_minutes + Number(r.usage_minutes ?? 0),
      }),
      { total_tokens: 0, estimated_cost_usd: 0, session_count: 0, usage_minutes: 0 }
    );

    // 7일 합산
    const sevenDayTotal = allRecords.reduce<MetricSummary>(
      (acc, r) => ({
        total_tokens: acc.total_tokens + Number(r.total_tokens ?? 0),
        estimated_cost_usd: acc.estimated_cost_usd + Number(r.estimated_cost_usd ?? 0),
        session_count: acc.session_count + Number(r.session_count ?? 0),
        usage_minutes: acc.usage_minutes + Number(r.usage_minutes ?? 0),
      }),
      { total_tokens: 0, estimated_cost_usd: 0, session_count: 0, usage_minutes: 0 }
    );

    // 7일 평균
    const dayCount = Math.max(daily_records.length, 1);
    const sevenDayAvg = {
      total_tokens: sevenDayTotal.total_tokens / dayCount,
      estimated_cost_usd: sevenDayTotal.estimated_cost_usd / dayCount,
      session_count: sevenDayTotal.session_count / dayCount,
      usage_minutes: sevenDayTotal.usage_minutes / dayCount,
    };

    // 순위 계산: CTE + RANK() OVER 기반 2개 쿼리 (기존 8개 개별 쿼리 → N+1 제거)
    const todayRanksResult = await sql`
      WITH user_totals AS (
        SELECT
          user_id,
          SUM(total_tokens) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd,
          SUM(session_count) AS session_count,
          SUM(usage_minutes) AS usage_minutes
        FROM records
        WHERE period_start >= ${todayStart.toISOString()}
        GROUP BY user_id
      ),
      ranked AS (
        SELECT
          user_id,
          RANK() OVER (ORDER BY total_tokens DESC) AS rank_total_tokens,
          RANK() OVER (ORDER BY estimated_cost_usd DESC) AS rank_estimated_cost_usd,
          RANK() OVER (ORDER BY session_count DESC) AS rank_session_count,
          RANK() OVER (ORDER BY usage_minutes DESC) AS rank_usage_minutes
        FROM user_totals
      )
      SELECT
        rank_total_tokens,
        rank_estimated_cost_usd,
        rank_session_count,
        rank_usage_minutes
      FROM ranked
      WHERE user_id = ${userId}
    `;

    const allTimeRanksResult = await sql`
      WITH user_totals AS (
        SELECT
          user_id,
          SUM(total_tokens) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd,
          SUM(session_count) AS session_count,
          SUM(usage_minutes) AS usage_minutes
        FROM records
        GROUP BY user_id
      ),
      ranked AS (
        SELECT
          user_id,
          RANK() OVER (ORDER BY total_tokens DESC) AS rank_total_tokens,
          RANK() OVER (ORDER BY estimated_cost_usd DESC) AS rank_estimated_cost_usd,
          RANK() OVER (ORDER BY session_count DESC) AS rank_session_count,
          RANK() OVER (ORDER BY usage_minutes DESC) AS rank_usage_minutes
        FROM user_totals
      )
      SELECT
        rank_total_tokens,
        rank_estimated_cost_usd,
        rank_session_count,
        rank_usage_minutes
      FROM ranked
      WHERE user_id = ${userId}
    `;

    const todayRow = todayRanksResult.rows[0] ?? null;
    const allTimeRow = allTimeRanksResult.rows[0] ?? null;

    const ranks = {
      total_tokens: {
        today: todayRow ? Number(todayRow.rank_total_tokens) : null,
        all_time: allTimeRow ? Number(allTimeRow.rank_total_tokens) : null,
      },
      estimated_cost_usd: {
        today: todayRow ? Number(todayRow.rank_estimated_cost_usd) : null,
        all_time: allTimeRow ? Number(allTimeRow.rank_estimated_cost_usd) : null,
      },
      session_count: {
        today: todayRow ? Number(todayRow.rank_session_count) : null,
        all_time: allTimeRow ? Number(allTimeRow.rank_session_count) : null,
      },
      usage_minutes: {
        today: todayRow ? Number(todayRow.rank_usage_minutes) : null,
        all_time: allTimeRow ? Number(allTimeRow.rank_usage_minutes) : null,
      },
    };

    const response: ProfileResponse = {
      nickname: user.nickname as string,
      registered_at: user.created_at as string,
      ranks,
      summary: {
        today: todaySummary,
        "7d_total": sevenDayTotal,
        "7d_avg": sevenDayAvg,
      },
      daily_records,
    };

    return NextResponse.json(response);
  } catch (e: unknown) {
    console.error('DB error:', e);
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: '서버 오류가 발생했습니다.' },
      { status: 500 }
    );
  }
}
