import { db, selectAll } from '../supabase';
import type { League } from './ingest';
import type { TeamLite } from '@/app/components';

export async function proTeamMap(league: League): Promise<Map<number, TeamLite & { abbreviation: string | null }>> {
  const rows = await selectAll<any>((a, b) => db().from('pro_teams').select('id,name,abbreviation,logo').eq('league', league).range(a, b));
  return new Map(rows.map((t) => [t.id, { id: t.id, school: t.name, logo: t.logo, abbreviation: t.abbreviation }]));
}
