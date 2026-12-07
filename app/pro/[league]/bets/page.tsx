import Link from 'next/link';
import { notFound } from 'next/navigation';
import { db, selectAll } from '@/lib/supabase';
import { LEAGUE_INFO, isLeague } from '@/lib/pro/ingest';
import { proTeamMap } from '@/lib/pro/queries';
import { deleteProBet } from '../../actions';
import { Empty, Stat, Team } from '../../../components';
import { fmtKick, fmtPrice, fmtSigned, fmtSpread, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ProBets({ params }: { params: Promise<{ league: string }> }) {
  const { league } = await params;
  if (!isLeague(league)) notFound();
  const info = LEAGUE_INFO[league];
  const base = `/pro/${league}`;
  const [teams, bets] = await Promise.all([
    proTeamMap(league),
    selectAll<any>((a, b) => db().from('pro_bets').select('*, pro_games(id,start_date,home_id,away_id)').eq('league', league).order('placed_at', { ascending: false }).range(a, b)),
  ]);
  const settled = bets.filter((b) => b.result);
  const w = settled.filter((b) => b.result === 'win').length, l = settled.filter((b) => b.result === 'loss').length, p = settled.filter((b) => b.result === 'push').length;
  const profit = settled.reduce((s, b) => s + Number(b.profit ?? 0), 0), risked = settled.reduce((s, b) => s + Number(b.stake), 0);

  return (
    <>
      <h1>{info.label} bets</h1>
      <p className="sub">Log bets from any game page. They grade automatically when the game goes final.</p>
      <div className="stats">
        <Stat k="Record" v={`${w}-${l}${p ? `-${p}` : ''}`} />
        <Stat k="Units" v={fmtSigned(profit, 2)} cls={signClass(profit)} />
        <Stat k="ROI" v={risked ? fmtSigned((profit / risked) * 100, 1) + '%' : '—'} cls={signClass(profit)} />
        <Stat k="Pending" v={bets.length - settled.length} />
      </div>
      {!bets.length ? <Empty>No {info.label} bets yet. Open a game from the <Link href={base}>slate</Link> to log one.</Empty> : (
        <div className="tablewrap"><table>
          <thead><tr><th>Game</th><th>Bet</th><th className="n">Price</th><th className="n">Stake</th><th>Result</th><th className="n">Profit</th><th>Notes</th><th></th></tr></thead>
          <tbody>
            {bets.map((b) => {
              const g = b.pro_games;
              return (
                <tr key={b.id}>
                  <td>{g ? <Link href={`${base}/game/${g.id}`}>{teams.get(g.away_id)?.school} @ {teams.get(g.home_id)?.school}</Link> : '—'} <span className="muted">{g ? fmtKick(g.start_date) : ''}</span></td>
                  <td>{b.market === 'total' ? <>{b.side === 'under' ? 'Under' : 'Over'} {b.line}</>
                    : <><Team t={teams.get(b.team_id)} base={`${base}/team`} /> {b.market === 'ml' ? 'ML' : fmtSpread(b.line)}</>}</td>
                  <td className="n">{fmtPrice(b.price)}</td><td className="n">{b.stake}</td>
                  <td>{b.result ? <span className={`badge ${b.result}`}>{b.result.toUpperCase()}</span> : <span className="muted">pending</span>}</td>
                  <td className={`n ${signClass(b.profit)}`}>{b.profit != null ? fmtSigned(b.profit, 2) : ''}</td>
                  <td className="muted">{b.notes}</td>
                  <td><form action={deleteProBet}><input type="hidden" name="league" value={league} /><input type="hidden" name="id" value={b.id} /><button className="danger" type="submit">×</button></form></td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      )}
    </>
  );
}
