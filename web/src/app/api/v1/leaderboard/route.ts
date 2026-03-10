import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';

type Period = 'today' | '7d' | 'all';
type Metric = 'total_tokens' | 'estimated_cost_usd' | 'session_count' | 'usage_minutes';

interface RankingRow {
  nickname: string;
  value: number;
}

// metric은 호출 전 validMetrics 화이트리스트로 검증 완료된 값
// 컬럼명은 sql 태그드 템플릿 파라미터로 바인딩 불가 → 검증된 값만 문자열 보간
async function getLeaderboard(
  period: Period,
  metric: Metric,
  limit: number,
  referenceTime: Date
): Promise<RankingRow[]> {
  let periodFilter: string | null = null;
  if (period === 'today') {
    const todayStart = new Date(referenceTime);
    todayStart.setHours(0, 0, 0, 0);
    periodFilter = todayStart.toISOString();
  } else if (period === '7d') {
    const sevenDaysAgo = new Date(referenceTime.getTime() - 7 * 24 * 60 * 60 * 1000);
    periodFilter = sevenDaysAgo.toISOString();
  }

  const client = await db.connect();
  try {
    let result;
    if (periodFilter) {
      result = await client.query(
        `SELECT u.nickname, SUM(r.${metric}) AS value
         FROM records r
         JOIN users u ON u.id = r.user_id
         WHERE r.period_start >= $1
         GROUP BY u.nickname
         ORDER BY value DESC
         LIMIT $2`,
        [periodFilter, limit]
      );
    } else {
      result = await client.query(
        `SELECT u.nickname, SUM(r.${metric}) AS value
         FROM records r
         JOIN users u ON u.id = r.user_id
         GROUP BY u.nickname
         ORDER BY value DESC
         LIMIT $1`,
        [limit]
      );
    }
    return result.rows as RankingRow[];
  } finally {
    client.release();
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const period = (searchParams.get('period') ?? 'all') as Period;
  const metric = (searchParams.get('metric') ?? 'total_tokens') as Metric;
  const limitParam = parseInt(searchParams.get('limit') ?? '50', 10);

  // 파라미터 유효성 검사 (SQL 인젝션 방지: metric은 반드시 화이트리스트에 있는 값만 사용)
  const validPeriods: Period[] = ['today', '7d', 'all'];
  const validMetrics: Metric[] = ['total_tokens', 'estimated_cost_usd', 'session_count', 'usage_minutes'];

  if (!validPeriods.includes(period)) {
    return NextResponse.json(
      { error: 'INVALID_PARAMS', message: `period는 ${validPeriods.join(', ')} 중 하나여야 합니다.` },
      { status: 400 }
    );
  }

  if (!validMetrics.includes(metric)) {
    return NextResponse.json(
      { error: 'INVALID_PARAMS', message: `metric은 ${validMetrics.join(', ')} 중 하나여야 합니다.` },
      { status: 400 }
    );
  }

  const limit = Math.min(Math.max(isNaN(limitParam) ? 50 : limitParam, 1), 100);

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  try {
    // 현재 순위와 24시간 전 순위를 병렬 조회
    const [currentRankings, previousRankings] = await Promise.all([
      getLeaderboard(period, metric, limit, now),
      getLeaderboard(period, metric, limit, yesterday),
    ]);

    // 24시간 전 순위 맵 생성
    const previousRankMap = new Map<string, number>();
    previousRankings.forEach((row, index) => {
      previousRankMap.set(row.nickname, index + 1);
    });

    // 순위 및 순위 변동 계산
    const rankings = currentRankings.map((row, index) => {
      const currentRank = index + 1;
      const previousRank = previousRankMap.get(row.nickname);
      const rank_change = previousRank != null ? previousRank - currentRank : null;

      return {
        rank: currentRank,
        nickname: row.nickname,
        value: row.value,
        rank_change,
      };
    });

    return NextResponse.json({
      period,
      metric,
      updated_at: now.toISOString(),
      rankings,
    });
  } catch (e: unknown) {
    console.error('DB error:', e);
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: '서버 오류가 발생했습니다.' },
      { status: 500 }
    );
  }
}
