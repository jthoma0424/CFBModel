import { notFound } from 'next/navigation';
import { db } from '@/lib/supabase';
import { LEAGUE_INFO, isLeague } from '@/lib/pro/ingest';
import { fairPrice, latestProRatings } from '@/lib/pro/model';
import { proTeamMap } from '@/lib/pro/queries';
import { addProBet } from '../../../actions';
import { Stat, Team } from '../../../../components';
import { fmtKick, fmtNum, fmtPct, fmtPrice, fmtSigned, fmtSpread, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ProGame({ params }: { params: Promise<{ league: string; id: string }> }) {
  const { league, id } = await params;
  if (!isLeague(league)) notFound();
  const { data: g } = await db().from('pro_games').select('*').eq('id', id).eq('league', league).maybeSingle();
  if (!g) notFound();
  const info = LEAGUE_INFO[league];
  const nhl = league === 'nhl';
  const [teams, predRes, linesRes, { rows: ratings }] = await Promise.all([
    proTeamMap(league),
    db().from('pro_predictions').select('*').eq('game_id', id).maybeSingle(),
    db().from('pro_odds_lines').select('*').eq('game_id', id).order('captured_at', { ascending: true }),
    latestProRatings(league, g.season),
  ]);
  const p = predRes.data;
  const home = teams.get(g.home_id), away = teams.get(g.away_id);
  const rh = ratings.find((r) => r.team_id === g.home_id), ra = ratings.find((r) => r.team_id === g.away_id);
  const srcKeys = [...new Set([...Object.keys(rh?.components ?? {}), ...Object.keys(ra?.components ?? {})])];
  const base = `/pro/${league}`;
  const d = nhl ? 2 : 1;
  const hw = p?.home_win_prob != null ? Number(p.home_win_prob) : null;

  return (
    <>
      <h1><Team t={away} base={`${base}/team`} /> @ <Team t={home} base={`${base}/team`} /></h1>
      <p className="sub">{info.label} · {fmtKick(g.start_date)}{g.neutral_site ? ' · Neutral site' : ''}{g.week ? ` · Week ${g.week}` : ''}
        {g.completed ? ` · Final ${g.away_score}-${g.home_score}${g.went_so ? ' (SO)' : g.went_ot ? ' (OT)' : ''}` : ''}
        {p?.rest_away != null || p?.rest_home != null ? ` · Rest: ${away?.school} ${p?.rest_away ?? '—'}d, ${home?.school} ${p?.rest_home ?? '—'}d` : ''}</p>
      {p?.adj_note ? <div className="card warn" style={{ marginBottom: 12 }}>Adjustments applied: {p.adj_note} (away {fmtSigned(p.adj_away, d)}, home {fmtSigned(p.adj_home, d)}). Manual ones can be changed on the Admin page.</div> : null}

      {nhl ? (
        <div className="stats">
          <Stat k="Projected goals" v={p ? `${fmtNum(p.away_points_proj, 2)} – ${fmtNum(p.home_points_proj, 2)}` : '—'} />
          <Stat k={`${home?.school ?? 'Home'} win %`} v={fmtPct(hw)} />
          <Stat k="Fair ML (away / home)" v={hw != null ? `${fmtPrice(fairPrice(1 - hw))} / ${fmtPrice(fairPrice(hw))}` : '—'} />
          <Stat k="DK ML (away / home)" v={p?.book_home_ml != null ? `${fmtPrice(p.book_away_ml)} / ${fmtPrice(p.book_home_ml)}` : '—'} />
          <Stat k="ML pick" v={p?.ml_pick ? `${teams.get(p.ml_pick === 'home' ? g.home_id : g.away_id)?.school}` : '—'} />
          <Stat k="ML EV/unit" v={fmtSigned(p?.ml_ev, 3)} cls={signClass(p?.ml_ev)} />
        </div>
      ) : (
        <div className="stats">
          <Stat k="Model spread (home)" v={fmtSpread(p?.model_spread)} />
          <Stat k="DraftKings (home)" v={fmtSpread(p?.book_home_spread)} />
          <Stat k="Spread edge" v={fmtSigned(p?.edge)} cls={signClass(p?.edge)} />
          <Stat k="Spread pick" v={p?.pick_team_id ? `${teams.get(p.pick_team_id)?.school} ${fmtSpread(p.pick_spread)}` : '—'} />
          <Stat k={`${home?.school ?? 'Home'} win %`} v={fmtPct(hw)} />
        </div>
      )}
      <div className="stats">
        {!nhl && <Stat k="Projected score" v={p ? `${fmtNum(p.away_points_proj)} – ${fmtNum(p.home_points_proj)}` : '—'} />}
        {league === 'nba' && <Stat k="Possessions" v={fmtNum(p?.possessions_proj)} />}
        <Stat k="Model total" v={fmtNum(p?.model_total, d)} />
        <Stat k="DraftKings total" v={fmtNum(p?.book_total)} />
        <Stat k={nhl ? 'Total EV/unit' : 'Total edge'} v={nhl ? fmtSigned(p?.total_ev, 3) : fmtSigned(p?.total_edge)} cls={signClass(nhl ? p?.total_ev : p?.total_edge)} />
        <Stat k="Total pick" v={p?.total_pick ? `${p.total_pick === 'over' ? 'Over' : 'Under'} ${fmtNum(p.book_total)} (${fmtPct(p.total_prob, 0)})` : '—'} />
        {nhl && <Stat k="Puck line" v={p?.pick_team_id ? `${teams.get(p.pick_team_id)?.school} ${fmtSpread(p.pick_spread)} (${fmtPct(p.cover_prob, 0)})` : '—'} />}
      </div>

      <div className="grid">
        <div>
          <h2>Team ratings</h2>
          <div className="tablewrap"><table>
            <thead><tr><th></th><th className="n">{away?.school}</th><th className="n">{home?.school}</th></tr></thead>
            <tbody>
              <tr><td>Rank</td><td className="n">{ra?.rank ?? '—'}</td><td className="n">{rh?.rank ?? '—'}</td></tr>
              <tr><td>Rating</td><td className="n"><b>{fmtSigned(ra?.rating, d)}</b></td><td className="n"><b>{fmtSigned(rh?.rating, d)}</b></td></tr>
              <tr><td>Offense</td><td className="n">{fmtNum(ra?.offense, d)}</td><td className="n">{fmtNum(rh?.offense, d)}</td></tr>
              <tr><td>Defense (allowed)</td><td className="n">{fmtNum(ra?.defense, d)}</td><td className="n">{fmtNum(rh?.defense, d)}</td></tr>
              {league === 'nba' && <tr><td>Tempo</td><td className="n">{fmtNum(ra?.tempo)}</td><td className="n">{fmtNum(rh?.tempo)}</td></tr>}
              {srcKeys.map((k) => (
                <tr key={k}><td className="muted">{k}</td><td className="n muted">{fmtSigned(ra?.components?.[k], d)}</td><td className="n muted">{fmtSigned(rh?.components?.[k], d)}</td></tr>
              ))}
            </tbody>
          </table></div>
        </div>
        <div>
          <h2>Line history (DraftKings)</h2>
          <div className="tablewrap"><table>
            <thead><tr><th>Captured</th>{nhl && <th className="n">ML (a/h)</th>}<th className="n">{nhl ? 'Puck line' : 'Home spread'}</th><th className="n">Total</th></tr></thead>
            <tbody>
              {(linesRes.data ?? []).map((l) => (
                <tr key={l.id}><td className="muted">{fmtKick(l.captured_at)}</td>
                  {nhl && <td className="n">{l.home_ml != null ? `${fmtPrice(l.away_ml)} / ${fmtPrice(l.home_ml)}` : ''}</td>}
                  <td className="n">{fmtSpread(l.home_spread)} <span className="muted">{l.home_spread != null ? fmtPrice(l.home_price) : ''}</span></td>
                  <td className="n">{fmtNum(l.total)} <span className="muted">{l.total != null ? `${fmtPrice(l.over_price)}/${fmtPrice(l.under_price)}` : ''}</span></td></tr>
              ))}
              {!linesRes.data?.length && <tr><td colSpan={4} className="muted">No DraftKings lines captured yet.</td></tr>}
            </tbody>
          </table></div>
        </div>
      </div>

      {nhl && (
        <>
          <h2>Log a moneyline bet</h2>
          <form action={addProBet} className="card formgrid">
            <input type="hidden" name="league" value={league} /><input type="hidden" name="game_id" value={g.id} /><input type="hidden" name="market" value="ml" />
            <label>Team<select name="team_id" defaultValue={p?.ml_pick === 'away' ? g.away_id : g.home_id}><option value={g.away_id}>{away?.school}</option><option value={g.home_id}>{home?.school}</option></select></label>
            <label>Price<input name="price" type="number" defaultValue={(p?.ml_pick === 'away' ? p?.book_away_ml : p?.book_home_ml) ?? -110} /></label>
            <label>Stake (units)<input name="stake" type="number" step="0.1" defaultValue={1} /></label>
            <label>Book<input name="book" defaultValue="draftkings" /></label>
            <label>Notes<input name="notes" /></label>
            <button type="submit">Save bet</button>
          </form>
        </>
      )}
      <h2>Log a {nhl ? 'puck line' : 'spread'} bet</h2>
      <form action={addProBet} className="card formgrid">
        <input type="hidden" name="league" value={league} /><input type="hidden" name="game_id" value={g.id} /><input type="hidden" name="market" value="spread" />
        <label>Team<select name="team_id" defaultValue={p?.pick_team_id ?? g.home_id}><option value={g.away_id}>{away?.school}</option><option value={g.home_id}>{home?.school}</option></select></label>
        <label>Line (for that team)<input name="line" type="number" step="0.5" required defaultValue={p?.pick_spread ?? ''} /></label>
        <label>Price<input name="price" type="number" defaultValue={(p?.pick_team_id === g.home_id ? p?.book_home_price : p?.book_away_price) ?? -110} /></label>
        <label>Stake (units)<input name="stake" type="number" step="0.1" defaultValue={1} /></label>
        <label>Book<input name="book" defaultValue="draftkings" /></label>
        <label>Notes<input name="notes" /></label>
        <button type="submit">Save bet</button>
      </form>
      <h2>Log a total bet</h2>
      <form action={addProBet} className="card formgrid">
        <input type="hidden" name="league" value={league} /><input type="hidden" name="game_id" value={g.id} /><input type="hidden" name="market" value="total" />
        <label>Side<select name="side" defaultValue={p?.total_pick ?? 'over'}><option value="over">Over</option><option value="under">Under</option></select></label>
        <label>Total<input name="line" type="number" step="0.5" required defaultValue={p?.book_total ?? ''} /></label>
        <label>Price<input name="price" type="number" defaultValue={(p?.total_pick === 'under' ? p?.under_price : p?.over_price) ?? -110} /></label>
        <label>Stake (units)<input name="stake" type="number" step="0.1" defaultValue={1} /></label>
        <label>Book<input name="book" defaultValue="draftkings" /></label>
        <label>Notes<input name="notes" /></label>
        <button type="submit">Save bet</button>
      </form>
    </>
  );
}
