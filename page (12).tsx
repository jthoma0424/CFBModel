import Link from 'next/link';
import { notFound } from 'next/navigation';
import { db, selectAll } from '@/lib/supabase';
import { LEAGUE_INFO, isLeague, proCurrentSeason } from '@/lib/pro/ingest';
import { betProfit, breakEven } from '@/lib/model/math';
import { Empty, Stat } from '../../../components';
import { fmtNum, fmtPct, fmtSigned, signClass } from '@/lib/format';

export const dynamic = 'force-dynamic';

type G = { date: string; edge: number; result: 'win' | 'loss' | 'push'; play: boolean; price: number; modelErr: number | null; lineErr: number | null };

function summarize(rows: G[]) {
  const w = rows.filter((r) => r.result === 'win').length, l = rows.filter((r) => r.result === 'loss').length, pu = rows.filter((r) => r.result === 'push').length;
  const units = rows.reduce((s, r) => s + betProfit(r.result, 1, r.price ?? -110), 0);
  return { w, l, pu, pct: w + l ? w / (w + l) : null, units, roi: rows.length ? units / rows.length : null };
}
const rec = (s: ReturnType<typeof summarize>) => `${s.w}-${s.l}${s.pu ? `-${s.pu}` : ''}`;

export default async function ProPerformance({ params, searchParams }: { params: Promise<{ league: string }>; searchParams: Promise<Record<string, string>> }) {
  const { league } = await params;
  if (!isLeague(league)) notFound();
  const info = LEAGUE_INFO[league];
  const sp = await searchParams;
  const nhl = league === 'nhl';
  const market = sp.market === 'totals' ? 'totals' : nhl ? 'ml' : 'spreads';
  const season = await proCurrentSeason(league);
  const col = market === 'totals' ? 'total_result' : market === 'ml' ? 'ml_result' : 'ats_result';
  const raw = await selectAll<any>((a, b) => db().from('pro_predictions').select('*').eq('league', league).eq('season', season).not(col, 'is', null).range(a, b));
  const homeOf = new Map<number, number>();
  const ids = raw.map((r) => r.game_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await db().from('pro_games').select('id,home_id').in('id', ids.slice(i, i + 200));
    for (const g of data ?? []) homeOf.set(Number(g.id), g.home_id);
  }
  const rows: G[] = raw.map((r) => {
    if (market === 'totals') return {
      date: r.game_date, edge: Number(nhl ? r.total_ev * 100 : r.total_edge), result: r.total_result, play: !!r.total_is_play,
      price: r.total_pick === 'under' ? r.under_price : r.over_price,
      modelErr: Math.abs(r.actual_total - r.model_total), lineErr: Math.abs(r.actual_total - r.book_total),
    };
    if (market === 'ml') return {
      date: r.game_date, edge: Number(r.ml_ev) * 100, result: r.ml_result, play: !!r.ml_is_play,
      price: r.ml_pick === 'home' ? r.book_home_ml : r.book_away_ml, modelErr: null, lineErr: null,
    };
    return {
      date: r.game_date, edge: Number(r.edge), result: r.ats_result, play: !!r.is_play,
      price: r.pick_team_id === homeOf.get(Number(r.game_id)) ? r.book_home_price : r.book_away_price,
      modelErr: Math.abs(r.actual_margin - r.model_margin), lineErr: Math.abs(r.actual_margin + Number(r.book_home_spread)),
    };
  });
  // Moneyline: Brier score of the model vs. the no-vig market
  const brier = market === 'ml' ? (() => {
    const m = raw.filter((r) => r.home_win_prob != null && r.ml_fair != null && r.actual_margin !== null && r.actual_margin !== 0);
    if (!m.length) return null;
    const y = (r: any) => (r.actual_margin > 0 ? 1 : 0);
    const fairHome = (r: any) => (r.ml_pick === 'home' ? Number(r.ml_fair) : 1 - Number(r.ml_fair));
    return {
      n: m.length,
      model: m.reduce((s, r) => s + (Number(r.home_win_prob) - y(r)) ** 2, 0) / m.length,
      market: m.reduce((s, r) => s + (fairHome(r) - y(r)) ** 2, 0) / m.length,
    };
  })() : null;

  const all = summarize(rows), plays = summarize(rows.filter((r) => r.play)), be = breakEven(-110);
  const buckets: [string, number, number][] = market === 'spreads' || (market === 'totals' && !nhl)
    ? [['0–2', 0, 2], ['2–4', 2, 4], ['4–6', 4, 6], ['6–8', 6, 8], ['8+', 8, 999]]
    : [['< 0%', -999, 0], ['0–3%', 0, 3], ['3–6%', 3, 6], ['6–10%', 6, 10], ['10%+', 10, 999]];
  const weekOf = (d: string) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
  const weeks = [...new Set(rows.map((r) => weekOf(r.date)))].sort();
  const tabs: [string, string][] = nhl ? [['ml', 'Moneyline'], ['totals', 'Totals']] : [['spreads', 'Spreads'], ['totals', 'Totals']];
  const errRows = rows.filter((r) => r.modelErr !== null);

  return (
    <>
      <h1>{info.label} performance</h1>
      <div className="tabs">
        {tabs.map(([m, label]) => <Link key={m} href={`/pro/${league}/performance${m === tabs[0][0] ? '' : `?market=${m}`}`} className={`tab ${market === m ? 'active' : ''}`}>{label}</Link>)}
      </div>
      <p className="sub">Graded against the DraftKings line at the start of each game.{market === 'ml' ? ' Moneyline records use the actual price, so units matter more than win %.' : ` Break-even at -110 is ${fmtPct(be)}.`}</p>
      {!rows.length ? <Empty>No graded games yet.</Empty> : (
        <>
          <div className="stats">
            <Stat k="All picks" v={rec(all)} />
            <Stat k="All picks units" v={fmtSigned(all.units, 2)} cls={signClass(all.units)} />
            <Stat k="Plays" v={rec(plays)} />
            <Stat k="Plays units" v={fmtSigned(plays.units, 2)} cls={signClass(plays.units)} />
            {errRows.length > 0 && <Stat k="Model avg miss" v={fmtNum(errRows.reduce((s, r) => s + r.modelErr!, 0) / errRows.length, 2)} />}
            {errRows.length > 0 && <Stat k="Line avg miss" v={fmtNum(errRows.reduce((s, r) => s + r.lineErr!, 0) / errRows.length, 2)} />}
            {brier && <Stat k={`Brier: model / market (${brier.n})`} v={`${brier.model.toFixed(3)} / ${brier.market.toFixed(3)}`} cls={brier.model <= brier.market ? 'pos' : 'neg'} />}
          </div>
          <div className="grid">
            <div>
              <h2>By {market === 'spreads' || (market === 'totals' && !nhl) ? 'edge size (pts)' : 'expected value'}</h2>
              <div className="tablewrap"><table>
                <thead><tr><th>Edge</th><th className="n">Record</th><th className="n">Win %</th><th className="n">Units</th><th className="n">ROI</th></tr></thead>
                <tbody>{buckets.map(([lab, lo, hi]) => {
                  const x = summarize(rows.filter((r) => r.edge >= lo && r.edge < hi));
                  return <tr key={lab}><td>{lab}</td><td className="n">{rec(x)}</td><td className="n">{fmtPct(x.pct)}</td>
                    <td className={`n ${signClass(x.units)}`}>{fmtSigned(x.units, 2)}</td><td className={`n ${signClass(x.roi)}`}>{x.roi != null ? fmtSigned(x.roi * 100, 1) + '%' : '—'}</td></tr>;
                })}</tbody>
              </table></div>
            </div>
            <div>
              <h2>By week (plays)</h2>
              <div className="tablewrap"><table>
                <thead><tr><th>Week of</th><th className="n">Plays</th><th className="n">Units</th><th className="n">All picks</th></tr></thead>
                <tbody>{weeks.map((wk) => {
                  const wr = rows.filter((r) => weekOf(r.date) === wk), x = summarize(wr.filter((r) => r.play)), a = summarize(wr);
                  return <tr key={wk}><td>{wk}</td><td className="n">{rec(x)}</td><td className={`n ${signClass(x.units)}`}>{fmtSigned(x.units, 2)}</td><td className="n muted">{a.w}-{a.l}</td></tr>;
                })}</tbody>
              </table></div>
            </div>
          </div>
          {brier && <p className="sub" style={{ marginTop: 8 }}>Brier score = average squared error of the home win probability (lower is better). If the model&apos;s is not below the market&apos;s, its moneyline edges are mostly noise.</p>}
        </>
      )}
    </>
  );
}
