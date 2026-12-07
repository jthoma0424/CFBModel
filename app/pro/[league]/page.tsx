import Link from 'next/link';
import { notFound } from 'next/navigation';
import { db, selectAll } from '@/lib/supabase';
import { LEAGUE_INFO, addDays, etDate, isLeague } from '@/lib/pro/ingest';
import { getProSettings } from '@/lib/pro/model';
import { proTeamMap } from '@/lib/pro/queries';
import { Empty, Stat, Team } from '../../components';
import { fmtKick, fmtNum, fmtPct, fmtPrice, fmtSigned, fmtSpread, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

type Market = 'spreads' | 'totals' | 'ml';

export default async function ProSlate({ params, searchParams }: { params: Promise<{ league: string }>; searchParams: Promise<Record<string, string>> }) {
  const { league } = await params;
  if (!isLeague(league)) notFound();
  const info = LEAGUE_INFO[league];
  const sp = await searchParams;
  const nhl = league === 'nhl';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(sp.date ?? '') ? sp.date : etDate();
  const span = league === 'nfl' ? 7 : 1; // NFL shows a week at a time
  const to = addDays(date, span - 1);
  const market: Market = sp.market === 'totals' ? 'totals' : sp.market === 'ml' || (nhl && sp.market !== 'spreads') ? 'ml' : 'spreads';
  const playsOnly = sp.plays === '1';
  const sort = sp.sort ?? 'edge';
  const base = `/pro/${league}`;
  const [teams, s] = await Promise.all([proTeamMap(league), getProSettings(league)]);

  const games = await selectAll<any>((a, b) => db().from('pro_games').select('*').eq('league', league).gte('game_date', date).lte('game_date', to).order('start_date').range(a, b));
  const preds = games.length ? await selectAll<any>((a, b) => db().from('pro_predictions').select('*').in('game_id', games.map((g) => g.id)).range(a, b)) : [];
  const pmap = new Map(preds.map((p) => [Number(p.game_id), p]));
  const edgeOf = (p: any) => (market === 'totals' ? (nhl ? p?.total_ev : p?.total_edge) : market === 'ml' ? p?.ml_ev : p?.edge) ?? -99;
  const playOf = (p: any) => !!(market === 'totals' ? p?.total_is_play : market === 'ml' ? p?.ml_is_play : p?.is_play);
  const resOf = (p: any) => (market === 'totals' ? p?.total_result : market === 'ml' ? p?.ml_result : p?.ats_result);

  let rows = games.map((g) => ({ g, p: pmap.get(Number(g.id)) }));
  if (playsOnly) rows = rows.filter((r) => playOf(r.p));
  rows.sort((a, b) => (sort === 'time' ? String(a.g.start_date).localeCompare(String(b.g.start_date)) : edgeOf(b.p) - edgeOf(a.p)));
  const plays = preds.filter(playOf), graded = plays.filter(resOf);
  const w = graded.filter((p) => resOf(p) === 'win').length, l = graded.filter((p) => resOf(p) === 'loss').length;
  const q = (o: Record<string, string>) => `${base}?${new URLSearchParams({ date, market, ...(playsOnly ? { plays: '1' } : {}), sort, ...o })}`;
  const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const title = span > 1 ? `${info.label}: ${fmtDay(date)} – ${fmtDay(to).replace(/^\w+, /, '')}` : `${info.label}: ${fmtDay(date)}`;
  const tabs: [Market, string][] = nhl ? [['ml', 'Moneyline'], ['totals', 'Totals'], ['spreads', 'Puck line']] : [['spreads', 'Spreads'], ['totals', 'Totals']];
  const adjBadge = (p: any) => (p?.adj_note || Number(p?.adj_home) || Number(p?.adj_away) ? <> <span className="badge warn" title={p.adj_note ?? 'adjustment'}>ADJ</span></> : null);
  const unit = nhl ? 'goals' : 'pts';

  return (
    <>
      <h1>{title}</h1>
      <div className="toolbar" style={{ marginTop: 6 }}>
        <Link href={q({ date: addDays(date, -span) })} className="badge">← Prev {span > 1 ? 'week' : 'day'}</Link>
        <Link href={q({ date: etDate() })} className="badge">Today</Link>
        <Link href={q({ date: addDays(date, span) })} className="badge">Next {span > 1 ? 'week' : 'day'} →</Link>
      </div>
      <div className="tabs">
        {tabs.map(([m, label]) => <Link key={m} href={q({ market: m })} className={`tab ${market === m ? 'active' : ''}`}>{label}</Link>)}
      </div>
      <p className="sub">
        {market === 'ml' && <>Model win probability vs. DraftKings moneyline · plays at EV ≥ {fmtPct(s.ml_ev_threshold, 0)} per unit · home ice {s.hfa} goals</>}
        {market === 'totals' && (nhl ? <>Projected goals vs. DraftKings total (Poisson, OT counted) · plays at EV ≥ {fmtPct(s.total_ev_threshold, 0)}</>
          : <>Projected total vs. DraftKings · plays at ≥ {s.total_edge_threshold} pts · σ {s.total_sigma}</>)}
        {market === 'spreads' && (nhl ? <>Puck line shown for reference; it is not flagged as a play.</>
          : <>Model spread vs. DraftKings · plays at ≥ {s.edge_threshold} pts · home edge {s.hfa} · σ {s.sigma}</>)}
      </p>
      <div className="stats">
        <Stat k="Games" v={games.length} />
        <Stat k="With DK line" v={preds.filter((p) => (market === 'totals' ? p.book_total : market === 'ml' ? p.book_home_ml : p.book_home_spread) !== null).length} />
        <Stat k="Plays" v={market === 'spreads' && nhl ? '—' : plays.length} />
        <Stat k="Plays record" v={graded.length ? `${w}-${l}` : '—'} />
      </div>
      <form className="toolbar" method="get" action={base}>
        <input type="hidden" name="market" value={market} />
        <label>{span > 1 ? 'Week starting' : 'Date'}<input type="date" name="date" defaultValue={date} /></label>
        <label>Show<select name="plays" defaultValue={playsOnly ? '1' : '0'}><option value="0">All games</option><option value="1">Plays only</option></select></label>
        <label>Sort<select name="sort" defaultValue={sort}><option value="edge">Edge</option><option value="time">Start time</option></select></label>
        <button type="submit" className="secondary" style={{ alignSelf: 'flex-end' }}>Go</button>
      </form>
      {!games.length ? (
        <Empty>No games in this window. If the season is underway, open <Link href={`${base}/admin`}>{info.label} Admin</Link> and run <b>Setup</b>, then <b>Daily</b>.</Empty>
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              {market === 'ml' ? (
                <tr><th>Start (ET)</th><th>Away</th><th>Home</th><th className="n">Proj. goals</th><th className="n">Home win %</th><th className="n">DK ML (away/home)</th>
                  <th className="n">Fair (home)</th><th>Pick</th><th className="n">Win %</th><th className="n">Edge</th><th className="n">EV/u</th><th>Result</th></tr>
              ) : market === 'totals' ? (
                <tr><th>Start (ET)</th><th>Away</th><th>Home</th>{league === 'nba' && <th className="n">Poss.</th>}<th className="n">Away proj</th><th className="n">Home proj</th>
                  <th className="n">Model total</th><th className="n">DK total</th><th className="n">Edge</th><th>Pick</th><th className="n">{nhl ? 'Win %' : 'Win %'}</th><th className="n">EV/u</th><th>Result</th></tr>
              ) : (
                <tr><th>Start (ET)</th><th>Away</th><th>Home</th><th className="n">Away rtg</th><th className="n">Home rtg</th>
                  <th className="n">Model (home)</th><th className="n">DK (home)</th>{!nhl && <th className="n">Edge</th>}<th>Pick</th><th className="n">Cover %</th><th className="n">EV/u</th><th>Result</th></tr>
              )}
            </thead>
            <tbody>
              {rows.map(({ g, p }) => {
                const away = <Team t={teams.get(g.away_id)} base={`${base}/team`} />, home = <Team t={teams.get(g.home_id)} base={`${base}/team`} />;
                const rest = (r: any) => (r === 1 ? ' · B2B' : '');
                const tip = <td className="muted">{fmtKick(g.start_date)}{g.neutral_site ? ' · N' : ''}{league !== 'nfl' && p ? `${rest(p.rest_away) ? ' · away B2B' : ''}${rest(p.rest_home) ? ' · home B2B' : ''}` : ''}</td>;
                const score = g.completed ? <span className="muted">{market === 'totals' ? `${g.away_score + g.home_score} ${unit}` : `${g.away_score}-${g.home_score}${g.went_so ? ' SO' : g.went_ot ? ' OT' : ''}`}</span> : null;
                const res = resOf(p) ? <span className={`badge ${resOf(p)}`}>{String(resOf(p)).toUpperCase()}</span> : null;
                const link = (label: React.ReactNode) => <Link href={`${base}/game/${g.id}`}>{label}</Link>;
                if (market === 'ml') {
                  const pickT = p?.ml_pick ? teams.get(p.ml_pick === 'home' ? g.home_id : g.away_id) : null;
                  return (
                    <tr key={g.id} className={p?.ml_is_play ? 'play' : ''}>
                      {tip}<td>{away}</td><td>{home}</td>
                      <td className="n">{p ? `${fmtNum(p.away_points_proj, 2)}–${fmtNum(p.home_points_proj, 2)}` : '—'}</td>
                      <td className="n"><b>{fmtPct(p?.home_win_prob)}</b></td>
                      <td className="n">{p?.book_home_ml != null ? `${fmtPrice(p.book_away_ml)} / ${fmtPrice(p.book_home_ml)}` : '—'}</td>
                      <td className="n muted">{p?.ml_fair != null ? fmtPct(p.ml_pick === 'home' ? p.ml_fair : 1 - p.ml_fair) : ''}</td>
                      <td>{pickT ? link(<>{pickT.school} {fmtPrice(p.ml_pick === 'home' ? p.book_home_ml : p.book_away_ml)}</>) : link(<span className="muted">details</span>)}
                        {p?.ml_is_play ? <> <span className="badge play">PLAY</span></> : null}{adjBadge(p)}</td>
                      <td className="n">{fmtPct(p?.ml_prob)}</td>
                      <td className={`n ${signClass(p?.ml_edge)}`}>{p?.ml_edge != null ? fmtSigned(p.ml_edge * 100, 1) + '%' : '—'}</td>
                      <td className={`n ${signClass(p?.ml_ev)}`}>{fmtSigned(p?.ml_ev, 3)}</td>
                      <td>{score} {res}</td>
                    </tr>
                  );
                }
                if (market === 'totals') return (
                  <tr key={g.id} className={p?.total_is_play ? 'play' : ''}>
                    {tip}<td>{away}</td><td>{home}</td>
                    {league === 'nba' && <td className="n muted">{fmtNum(p?.possessions_proj, 0)}</td>}
                    <td className="n">{fmtNum(p?.away_points_proj, nhl ? 2 : 1)}</td><td className="n">{fmtNum(p?.home_points_proj, nhl ? 2 : 1)}</td>
                    <td className="n"><b>{fmtNum(p?.model_total, nhl ? 2 : 1)}</b></td>
                    <td className="n">{fmtNum(p?.book_total)} <span className="muted">{p?.book_total != null ? `${fmtPrice(p.over_price)}/${fmtPrice(p.under_price)}` : ''}</span></td>
                    <td className={`n ${signClass(p?.total_edge)}`}>{fmtSigned(p?.total_edge, nhl ? 2 : 1)}</td>
                    <td>{p?.total_pick ? link(<>{p.total_pick === 'over' ? 'Over' : 'Under'} {fmtNum(p.book_total)}</>) : link(<span className="muted">details</span>)}
                      {p?.total_is_play ? <> <span className="badge play">PLAY</span></> : null}{adjBadge(p)}</td>
                    <td className="n">{fmtPct(p?.total_prob)}</td>
                    <td className={`n ${signClass(p?.total_ev)}`}>{fmtSigned(p?.total_ev, 3)}</td>
                    <td>{score} {res}</td>
                  </tr>
                );
                const pickTeam = p?.pick_team_id ? teams.get(p.pick_team_id) : null;
                return (
                  <tr key={g.id} className={p?.is_play ? 'play' : ''}>
                    {tip}<td>{away}</td><td>{home}</td>
                    <td className="n">{fmtSigned(p?.away_rating, nhl ? 2 : 1)}</td><td className="n">{fmtSigned(p?.home_rating, nhl ? 2 : 1)}</td>
                    <td className="n"><b>{nhl ? fmtSigned(p?.model_spread, 2) : fmtSpread(p?.model_spread)}</b></td>
                    <td className="n">{fmtSpread(p?.book_home_spread)} <span className="muted">{fmtPrice(p?.book_home_price)}</span></td>
                    {!nhl && <td className={`n ${signClass(p?.edge)}`}>{fmtSigned(p?.edge)}</td>}
                    <td>{pickTeam ? link(<>{pickTeam.school} {fmtSpread(p.pick_spread)}</>) : link(<span className="muted">details</span>)}
                      {p?.is_play ? <> <span className="badge play">PLAY</span></> : null}{adjBadge(p)}</td>
                    <td className="n">{fmtPct(p?.cover_prob)}</td>
                    <td className={`n ${signClass(p?.ev)}`}>{fmtSigned(p?.ev, 3)}</td>
                    <td>{score} {res}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="sub" style={{ marginTop: 10 }}>
        {league === 'nba' && 'Ratings = points per 100 possessions better than an average team. B2B = second game of a back-to-back (rating penalty applied). '}
        {league === 'nfl' && 'Ratings = points per game better than an average team on a neutral field. '}
        {nhl && 'Ratings = goals per game better than an average team. Win % includes overtime and the shootout. '}
        Predictions lock at the start of each game.
      </p>
    </>
  );
}
