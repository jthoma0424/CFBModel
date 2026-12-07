import { notFound } from 'next/navigation';
import { db } from '@/lib/supabase';
import { LEAGUE_INFO, isLeague, proCurrentSeason } from '@/lib/pro/ingest';
import { getProSettings, getProSources } from '@/lib/pro/model';
import { proTeamMap } from '@/lib/pro/queries';
import { ignoreProAlias, importProRatings, mapProAlias, runProJobAction, saveProSettings, saveProSources } from '../../actions';
import { RunButton } from '../../../admin/run-button';
import { AdjustmentsPanel } from '../../../adjustments-panel';
import { fmtKick } from '@/lib/format';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export default async function ProAdmin({ params, searchParams }: { params: Promise<{ league: string }>; searchParams: Promise<Record<string, string>> }) {
  const { league } = await params;
  if (!isLeague(league)) notFound();
  const info = LEAGUE_INFO[league];
  const sp = await searchParams;
  const nhl = league === 'nhl', nba = league === 'nba';
  let season: number | null = null, err: string | null = null;
  try { season = await proCurrentSeason(league); } catch (e: any) { err = e.message; }
  const [s, sources, teams, runs, unmatched] = await Promise.all([
    getProSettings(league), getProSources(league), proTeamMap(league),
    db().from('job_runs').select('*').like('job', `${league}%`).order('started_at', { ascending: false }).limit(12),
    db().from('pro_unmatched').select('*').eq('league', league).eq('resolved', false).order('last_seen', { ascending: false }).limit(50),
  ]);
  const teamList = [...teams.values()].sort((a, b) => a.school.localeCompare(b.school));
  const extName = league === 'nfl' ? 'ESPN FPI' : nba ? 'ESPN BPI' : 'MoneyPuck xG';
  const JOBS: [string, string, string][] = [
    [`${league}_setup`, 'Setup', `Teams, the season's schedule and results so far${nba ? ', and box scores (possessions)' : ''}. Run once per season.`],
    [`${league}_daily`, 'Daily', `Recent/upcoming games${nba ? ', box scores' : ''}, ${extName} + Sagarin, DraftKings lines, model.`],
    [`${league}_lines`, 'Lines', `DraftKings ${nhl ? 'moneylines, puck lines + totals (3' : 'spreads + totals (2'} Odds API credits) and rebuild predictions.`],
    [`${league}_model`, 'Model', 'Grade results, rebuild ratings, update predictions (no outside calls).'],
  ];
  const unit = nhl ? 'goals' : 'pts';
  const seasonLabel = season ? (league === 'nfl' ? `${season}` : `${season - 1}–${String(season).slice(2)}`) : '—';

  return (
    <>
      <h1>{info.label} admin</h1>
      <p className="sub">Season {seasonLabel}{sp.ran ? ` · ran ${sp.ran}: ${sp.ok === '1' ? 'ok' : 'error (see log)'}` : ''}{sp.saved ? ` · saved ${sp.saved}` : ''}</p>
      {(sp.error || err) && <div className="card neg" style={{ marginBottom: 12 }}>{sp.error || err}</div>}

      <h2>Run jobs</h2>
      <div className="card" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {JOBS.map(([job, label, help]) => (
          <form key={job} action={runProJobAction} title={help}>
            <input type="hidden" name="league" value={league} /><input type="hidden" name="job" value={job} />
            <RunButton label={label} primary={job.endsWith('_daily')} />
          </form>
        ))}
      </div>
      <p className="sub" style={{ marginTop: 6 }}>{JOBS.map(([, l, h]) => `${l}: ${h}`).join('  ·  ')}</p>

      <AdjustmentsPanel sport={league} teams={teamList} />

      <h2>Recent {info.label} job runs</h2>
      <div className="tablewrap"><table>
        <thead><tr><th>Job</th><th>Started</th><th>Status</th><th>Detail</th></tr></thead>
        <tbody>
          {(runs.data ?? []).map((r) => (
            <tr key={r.id}><td>{r.job}</td><td className="muted">{fmtKick(r.started_at)}</td>
              <td className={r.status === 'ok' ? 'pos' : r.status === 'error' ? 'neg' : 'muted'}>{r.status ?? 'running'}</td>
              <td><pre className="small">{JSON.stringify(r.detail)?.slice(0, 600)}</pre></td></tr>
          ))}
          {!runs.data?.length && <tr><td colSpan={4} className="muted">No {info.label} jobs yet. Click Setup, then Daily.</td></tr>}
        </tbody>
      </table></div>

      <div className="grid">
        <div>
          <h2>Model settings</h2>
          <form action={saveProSettings} className="card formgrid">
            <input type="hidden" name="league" value={league} />
            <label>Home edge ({unit})<input name="hfa" type="number" step={nhl ? '0.01' : '0.1'} defaultValue={s.hfa} /></label>
            {!nhl && <>
              <label>Spread σ (pts)<input name="sigma" type="number" step="0.1" defaultValue={s.sigma} /></label>
              <label>Spread play threshold<input name="edge_threshold" type="number" step="0.5" defaultValue={s.edge_threshold} /></label>
              <label>Totals σ (pts)<input name="total_sigma" type="number" step="0.1" defaultValue={s.total_sigma} /></label>
              <label>Totals play threshold<input name="total_edge_threshold" type="number" step="0.5" defaultValue={s.total_edge_threshold} /></label>
            </>}
            {nhl && <>
              <label>Moneyline play: min EV/unit<input name="ml_ev_threshold" type="number" step="0.005" defaultValue={s.ml_ev_threshold} /></label>
              <label>Totals play: min EV/unit<input name="total_ev_threshold" type="number" step="0.005" defaultValue={s.total_ev_threshold} /></label>
            </>}
            <label>Prior weight (games)<input name="prior_weight" type="number" step="0.5" defaultValue={s.prior_weight} /></label>
            <label>Score cap ({nba ? 'per 100' : unit})<input name="score_cap" type="number" step={nhl ? '0.5' : '1'} defaultValue={s.score_cap} /></label>
            {nba && <label>Tempo prior (games)<input name="tempo_prior_games" type="number" step="0.5" defaultValue={s.tempo_prior_games} /></label>}
            {league !== 'nfl' && <label>Back-to-back penalty ({unit})<input name="b2b_penalty" type="number" step={nhl ? '0.01' : '0.1'} defaultValue={s.b2b_penalty} /></label>}
            <label>Default price<input name="default_price" type="number" defaultValue={s.default_price} /></label>
            <button type="submit">Save</button>
          </form>
        </div>
        <div>
          <h2>Rating sources</h2>
          <form action={saveProSources}>
            <input type="hidden" name="league" value={league} />
            <div className="tablewrap"><table>
              <thead><tr><th>Source</th><th className="n">Scale</th><th className="n">Weight</th><th>On</th><th>Notes</th></tr></thead>
              <tbody>
                {sources.map((x) => (
                  <tr key={x.key}><td><input type="hidden" name="key" value={x.key} />{x.name}</td>
                    <td className="n"><input name={`scale_${x.key}`} type="number" step="0.05" defaultValue={x.scale} style={{ width: 70 }} /></td>
                    <td className="n"><input name={`weight_${x.key}`} type="number" step="0.05" defaultValue={x.weight} style={{ width: 70 }} /></td>
                    <td><input name={`enabled_${x.key}`} type="checkbox" defaultChecked={x.enabled} /></td>
                    <td className="muted" style={{ whiteSpace: 'normal' }}>{x.notes}</td></tr>
                ))}
              </tbody>
            </table></div>
            <button type="submit" style={{ marginTop: 10 }}>Save sources and rebuild</button>
          </form>
        </div>
      </div>

      <div className="grid">
        <div>
          <h2>Unmatched team names ({unmatched.data?.length ?? 0})</h2>
          <div className="tablewrap"><table>
            <thead><tr><th>Source</th><th>Name</th><th>Map to</th><th></th></tr></thead>
            <tbody>
              {(unmatched.data ?? []).map((u) => (
                <tr key={u.source + u.raw_name}><td className="muted">{u.source}</td><td>{u.raw_name}</td>
                  <td><form action={mapProAlias} className="inline">
                    <input type="hidden" name="league" value={league} /><input type="hidden" name="raw_name" value={u.raw_name} /><input type="hidden" name="source" value={u.source} />
                    <select name="team_id" defaultValue=""><option value="">Choose team…</option>{teamList.map((t) => <option key={t.id} value={t.id}>{t.school}</option>)}</select>
                    <button type="submit" className="secondary">Map</button>
                  </form></td>
                  <td><form action={ignoreProAlias}><input type="hidden" name="league" value={league} /><input type="hidden" name="raw_name" value={u.raw_name} /><input type="hidden" name="source" value={u.source} /><button type="submit" className="danger">ignore</button></form></td></tr>
              ))}
              {!unmatched.data?.length && <tr><td colSpan={4} className="muted">All names matched.</td></tr>}
            </tbody>
          </table></div>
        </div>
        <div>
          <h2>Import ratings from any site</h2>
          <form action={importProRatings} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input type="hidden" name="league" value={league} />
            <textarea name="csv" placeholder={nhl ? 'Paste "Team, Rating" rows, rating in goals per game vs. average\nColorado Avalanche, 0.65\nSan Jose Sharks, -0.70'
              : 'Paste "Team, Rating" rows, rating in points vs. an average team\nBoston Celtics, 8.5\nWashington Wizards, -9.0'} />
            <button type="submit">Import into “manual”</button>
            <span className="muted">Then give the Manual source a weight above 0.</span>
          </form>
        </div>
      </div>
    </>
  );
}
