import Link from 'next/link';
import { notFound } from 'next/navigation';
import { db, selectAll } from '@/lib/supabase';
import { isLeague, proCurrentSeason } from '@/lib/pro/ingest';
import { latestProRatings } from '@/lib/pro/model';
import { proTeamMap } from '@/lib/pro/queries';
import { Stat, Team } from '../../../../components';
import { fmtKick, fmtNum, fmtPct, fmtSigned, fmtSpread, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ProTeam({ params }: { params: Promise<{ league: string; id: string }> }) {
  const { league, id: idStr } = await params;
  if (!isLeague(league)) notFound();
  const id = Number(idStr);
  const teams = await proTeamMap(league);
  const team = teams.get(id);
  if (!team) notFound();
  const season = await proCurrentSeason(league);
  const [{ rows }, games] = await Promise.all([
    latestProRatings(league, season),
    selectAll<any>((a, b) => db().from('pro_games').select('*').eq('league', league).eq('season', season).or(`home_id.eq.${id},away_id.eq.${id}`).order('start_date').range(a, b)),
  ]);
  const r = rows.find((x) => x.team_id === id);
  const preds = new Map<number, any>();
  const ids = games.map((g) => g.id);
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await db().from('pro_predictions').select('*').in('game_id', ids.slice(i, i + 150));
    for (const p of data ?? []) preds.set(Number(p.game_id), p);
  }
  const nhl = league === 'nhl', d = nhl ? 2 : 1, base = `/pro/${league}`;

  return (
    <>
      <h1><Team t={team} link={false} /></h1>
      <div className="stats">
        <Stat k="Rank" v={r?.rank ?? '—'} />
        <Stat k="Rating" v={fmtSigned(r?.rating, d)} />
        <Stat k="Offense" v={fmtNum(r?.offense, d)} />
        <Stat k="Defense (allowed)" v={fmtNum(r?.defense, d)} />
        {league === 'nba' && <Stat k="Tempo" v={fmtNum(r?.tempo)} />}
      </div>
      <h2>Schedule</h2>
      <div className="tablewrap"><table>
        <thead><tr><th>Date</th><th>Opponent</th><th className="n">{nhl ? 'Model win %' : 'Model'}</th><th className="n">{nhl ? 'DK ML' : 'DK'}</th><th className="n">{nhl ? 'ML EV' : 'Edge'}</th><th>Result</th></tr></thead>
        <tbody>
          {games.map((g) => {
            const home = g.home_id === id, opp = teams.get(home ? g.away_id : g.home_id), p = preds.get(Number(g.id)), sgn = home ? 1 : -1;
            const my = home ? g.home_score : g.away_score, th = home ? g.away_score : g.home_score;
            const wp = p?.home_win_prob != null ? (home ? Number(p.home_win_prob) : 1 - Number(p.home_win_prob)) : null;
            return (
              <tr key={g.id}>
                <td className="muted">{fmtKick(g.start_date)}</td>
                <td>{home ? 'vs' : '@'} <Team t={opp} base={`${base}/team`} /></td>
                <td className="n">{nhl ? fmtPct(wp) : p ? fmtSpread(p.model_spread * sgn) : '—'}</td>
                <td className="n">{nhl ? (p?.book_home_ml != null ? (home ? p.book_home_ml : p.book_away_ml) : '—') : p?.book_home_spread != null ? fmtSpread(p.book_home_spread * sgn) : '—'}</td>
                <td className={`n ${signClass(nhl ? p?.ml_ev : p?.edge)}`}>{p ? <Link href={`${base}/game/${g.id}`}>{nhl ? fmtSigned(p.ml_ev, 3) : fmtSigned(p.edge)}</Link> : '—'}</td>
                <td>{g.completed ? <span className={my > th ? 'pos' : 'neg'}>{my > th ? 'W' : my < th ? 'L' : 'T'} {my}-{th}{g.went_so ? ' SO' : g.went_ot ? ' OT' : ''}</span> : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
    </>
  );
}
