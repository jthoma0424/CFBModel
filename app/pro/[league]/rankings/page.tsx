import { notFound } from 'next/navigation';
import { LEAGUE_INFO, isLeague, proCurrentSeason } from '@/lib/pro/ingest';
import { getProSources, latestProRatings } from '@/lib/pro/model';
import { proTeamMap } from '@/lib/pro/queries';
import { Empty, Team } from '../../../components';
import { fmtNum, fmtSigned, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ProRankings({ params }: { params: Promise<{ league: string }> }) {
  const { league } = await params;
  if (!isLeague(league)) notFound();
  const info = LEAGUE_INFO[league];
  const season = await proCurrentSeason(league);
  const [teams, sources, { asOf, rows }] = await Promise.all([proTeamMap(league), getProSources(league), latestProRatings(league, season)]);
  const active = sources.filter((s) => s.enabled && s.weight > 0);
  const ranked = [...rows].sort((a, b) => a.rank - b.rank);
  const nhl = league === 'nhl', nba = league === 'nba';
  const d = nhl ? 2 : 1;

  return (
    <>
      <h1>{info.label} power rankings</h1>
      <p className="sub">
        {asOf ? `As of ${asOf}. ` : ''}
        {nba ? 'Rating = points per 100 possessions better than an average team. Off / Def = points scored / allowed per 100 possessions vs. an average opponent (lower Def is better). Tempo = possessions per game.'
          : nhl ? 'Rating = goals per game better than an average team. Off / Def = goals scored / allowed per game vs. an average opponent (lower Def is better).'
          : 'Rating = points per game better than an average team on a neutral field. Off / Def = points scored / allowed vs. an average opponent (lower Def is better).'}
      </p>
      {!ranked.length ? <Empty>No ratings yet. Run <b>Setup</b> and <b>Daily</b> on the {info.label} Admin page.</Empty> : (
        <div className="tablewrap"><table>
          <thead><tr><th className="n">#</th><th>Team</th><th className="n">Rating</th><th className="n">Off</th><th className="n">Def</th>{nba && <th className="n">Tempo</th>}
            {active.map((s) => <th key={s.key} className="n" title={s.name}>{s.key.toUpperCase()}</th>)}</tr></thead>
          <tbody>
            {ranked.map((r) => (
              <tr key={r.team_id}>
                <td className="n">{r.rank}</td>
                <td><Team t={teams.get(r.team_id)} base={`/pro/${league}/team`} /></td>
                <td className={`n ${signClass(Number(r.rating))}`}><b>{fmtSigned(r.rating, d)}</b></td>
                <td className="n">{fmtNum(r.offense, d)}</td>
                <td className="n">{fmtNum(r.defense, d)}</td>
                {nba && <td className="n muted">{fmtNum(r.tempo)}</td>}
                {active.map((s) => <td key={s.key} className="n muted">{fmtSigned(r.components?.[s.key], d)}</td>)}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}
