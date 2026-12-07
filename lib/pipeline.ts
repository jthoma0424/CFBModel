import { runLogged } from './jobs';
import { currentSeason, currentWeek } from './season';
import { syncCalendar, syncCfbdLines, syncGames, syncRatingsAndStats, syncTeams } from './cfbd';
import { syncOdds } from './odds';
import { runScrapers } from './scrapers';
import { computePbpRatings, syncPlayByPlay } from './pbp';
import { buildPredictions, computePowerRatings, gradeAll } from './model/compute';
import { db } from './supabase';
import { addDays, cbbCurrentSeason, cbbSeasonGuess, etDate, syncCbbdRatings, syncCbbGames, syncCbbOdds, syncCbbPrior, syncCbbTeams, syncTorvik } from './cbb/ingest';
import { buildCbbPredictions, computeCbbRatings, gradeCbb } from './cbb/model';
import { LEAGUES, LEAGUE_INFO, addDays as proAddDays, etDate as proEtDate, leagueActive, proCurrentSeason, syncEspnPowerIndex, syncMoneyPuck, syncNbaBoxScores, syncProGames, syncProOdds, syncProTeams, syncSagarinPro, type League } from './pro/ingest';
import { buildProPredictions, computeProRatings, gradePro } from './pro/model';

export const JOBS = [
  'setup', 'cfbd', 'pbp', 'scrape', 'odds', 'model', 'daily', 'cbb_setup', 'cbb_daily', 'cbb_lines', 'cbb_model',
  'nfl_setup', 'nfl_daily', 'nfl_lines', 'nfl_model', 'nba_setup', 'nba_daily', 'nba_lines', 'nba_model',
  'nhl_setup', 'nhl_daily', 'nhl_lines', 'nhl_model', 'pro_daily', 'pro_lines',
] as const;
export type JobName = (typeof JOBS)[number];

let weekOverride: number | null = null;
async function ctx() {
  const season = currentSeason();
  const week = weekOverride ?? (await currentWeek(season)).week;
  return { season, week };
}

/**
 * setup  – teams, aliases, calendar (run once per season, or when teams look wrong)
 * cfbd   – games/scores, CFBD ratings + advanced stats, CFBD lines
 * pbp    – CFBD play-by-play -> in-house opponent-adjusted EPA (tcc_epa), one API call per new week
 * scrape – Sagarin, FEI and any other registered scrapers
 * odds   – DraftKings spreads from The Odds API
 * model  – power ratings -> predictions -> grading
 * daily  – everything except setup (setup runs automatically if teams are empty)
 *
 * Basketball:
 * cbb_setup – teams, season schedule + box scores so far, last season's ratings (prior)
 * cbb_daily – recent/upcoming games, CBBD + Torvik ratings, DraftKings lines, model
 * cbb_lines – DraftKings lines + model only (afternoon refresh before evening tips)
 * cbb_model – grade, rebuild ratings, update predictions
 */
/** Run a job; `opts.week` forces football jobs to use that week instead of the current one. */
export async function runJob(job: JobName, opts: { week?: number } = {}): Promise<any> {
  if (opts.week && opts.week > 0) {
    const prev = weekOverride;
    weekOverride = opts.week;
    try { return await runJobInner(job); } finally { weekOverride = prev; }
  }
  return runJobInner(job);
}

async function runJobInner(job: JobName): Promise<any> {
  const pro = job.match(/^(nfl|nba|nhl)_(setup|daily|lines|model)$/);
  if (pro) return runProJob(pro[1] as League, pro[2] as 'setup' | 'daily' | 'lines' | 'model');
  if (job === 'pro_daily' || job === 'pro_lines') {
    const out: Record<string, unknown> = {};
    for (const lg of LEAGUES) out[lg] = await runProJob(lg, job === 'pro_daily' ? 'daily' : 'lines');
    return { ok: true, ...out };
  }
  switch (job) {
    case 'setup':
      return runLogged('setup', async () => {
        const season = currentSeason();
        const teams = await syncTeams(season);
        const cal = await syncCalendar(season);
        const games = await syncGames(season);
        return { season, ...teams, ...cal, ...games };
      });
    case 'cfbd':
      return runLogged('cfbd', async () => {
        const { season, week } = await ctx();
        const games = await syncGames(season);
        const ratings = await syncRatingsAndStats(season, week);
        const lines = await syncCfbdLines(season).catch((e) => ({ cfbdLinesError: e.message }));
        return { season, week, ...games, ratings, ...lines };
      });
    case 'pbp':
      return runLogged('pbp', async () => {
        const { season, week } = await ctx();
        const sync = await syncPlayByPlay(season);
        const ratings = await computePbpRatings(season, week);
        return { season, week, ...sync, ...ratings };
      });
    case 'scrape':
      return runLogged('scrape', async () => {
        const { season, week } = await ctx();
        return { season, week, ...(await runScrapers(season, week)) };
      });
    case 'odds':
      return runLogged('odds', async () => {
        const { season } = await ctx();
        return { season, ...(await syncOdds(season)) };
      });
    case 'model':
      return runLogged('model', async () => {
        const { season, week } = await ctx();
        const graded = await gradeAll(season);
        const ratings = await computePowerRatings(season, week);
        const preds = await buildPredictions(season, week);
        return { season, week, ...graded, ...ratings, ...preds };
      });
    case 'cbb_setup':
      return runLogged('cbb_setup', async () => {
        const guess = cbbSeasonGuess();
        const teams = await syncCbbTeams(guess);
        const games = await syncCbbGames(`${guess - 1}-10-25`, addDays(etDate(), 7));
        // Use the season number CBBD attached to the games (guards against label conventions)
        const season = await cbbCurrentSeason();
        const prior = await syncCbbPrior(season).catch((e) => ({ priorError: e.message }));
        return { season, ...teams, ...games, ...prior };
      });
    case 'cbb_daily': {
      const { count } = await db().from('cbb_teams').select('id', { count: 'exact', head: true });
      const out: Record<string, unknown> = {};
      if (!count) out.cbb_setup = await runJob('cbb_setup');
      out.cbb_data = await runLogged('cbb_data', async () => {
        const season = await cbbCurrentSeason();
        const today = etDate();
        const games = await syncCbbGames(addDays(today, -3), addDays(today, 3));
        const cbbd = await syncCbbdRatings(season).catch((e) => ({ cbbdError: e.message }));
        const torvik = await syncTorvik(season).catch((e) => ({ torvikError: e.message }));
        return { season, ...games, ...cbbd, ...torvik };
      });
      out.cbb_lines = await runJob('cbb_lines');
      return { ok: true, ...out };
    }
    case 'cbb_lines':
      return runLogged('cbb_lines', async () => {
        const odds = await syncCbbOdds().catch((e) => ({ oddsError: e.message }));
        const model = await runCbbModel();
        return { ...odds, ...model };
      });
    case 'cbb_model':
      return runLogged('cbb_model', runCbbModel);
    case 'daily': {
      const { count } = await db().from('teams').select('id', { count: 'exact', head: true });
      const out: Record<string, unknown> = {};
      if (!count) out.setup = await runJob('setup');
      for (const j of ['cfbd', 'pbp', 'scrape', 'odds', 'model'] as const) out[j] = await runJob(j);
      return { ok: true, ...out };
    }
  }
}

async function runCbbModel() {
  const season = await cbbCurrentSeason();
  const graded = await gradeCbb();
  const ratings = await computeCbbRatings(season);
  const preds = await buildCbbPredictions(season);
  return { season, ...graded, ...ratings, ...preds };
}

// ---------------------------------------------------------------------------
// NFL / NBA / NHL
//   setup – teams + the season's schedule and results so far (+ NBA box scores)
//   daily – recent/upcoming games, outside ratings, DraftKings lines, model
//   lines – DraftKings lines + model only
//   model – grade, rebuild ratings, update predictions (no outside calls)
// ---------------------------------------------------------------------------
async function proModel(league: League) {
  const season = await proCurrentSeason(league);
  const graded = await gradePro(league);
  const ratings = await computeProRatings(league, season);
  const preds = await buildProPredictions(league, season);
  return { season, ...graded, ...ratings, ...preds };
}

async function runProJob(league: League, step: 'setup' | 'daily' | 'lines' | 'model'): Promise<any> {
  const today = proEtDate();
  const soft = <T,>(p: Promise<T>, key: string) => p.catch((e) => ({ [key]: e.message }));
  if (step === 'setup') {
    return runLogged(`${league}_setup`, async () => {
      const teams = await syncProTeams(league);
      const m0 = LEAGUE_INFO[league].seasonStartMonth, now = new Date();
      const start = `${now.getUTCMonth() + 1 >= m0 ? now.getUTCFullYear() : now.getUTCFullYear() - 1}-${String(m0).padStart(2, '0')}-01`;
      const games = await syncProGames(league, start, proAddDays(today, 10));
      const boxes = league === 'nba' ? await syncNbaBoxScores(400) : {};
      return { ...teams, from: start, ...games, ...boxes };
    });
  }
  if (step === 'daily') {
    const { count } = await db().from('pro_teams').select('id', { count: 'exact', head: true }).eq('league', league);
    const out: Record<string, unknown> = {};
    if (!count) out.setup = await runProJob(league, 'setup');
    out.data = await runLogged(`${league}_data`, async () => {
      const games = await syncProGames(league, proAddDays(today, -4), proAddDays(today, LEAGUE_INFO[league].windowDays + 3));
      const season = await proCurrentSeason(league);
      if (!(await leagueActive(league))) return { ...games, season, note: 'offseason: skipped ratings and odds' };
      const boxes = league === 'nba' ? await soft(syncNbaBoxScores(150), 'boxError') : {};
      const espn = league === 'nhl' ? await soft(syncMoneyPuck(season), 'moneypuckError') : await soft(syncEspnPowerIndex(league, season), 'espnIndexError');
      const sag = await soft(syncSagarinPro(league, season), 'sagarinError');
      return { season, ...games, ...boxes, ...espn, ...sag };
    });
    out.lines = await runProJob(league, 'lines');
    return { ok: true, ...out };
  }
  if (step === 'lines') {
    return runLogged(`${league}_lines`, async () => {
      const odds = (await leagueActive(league)) ? await soft(syncProOdds(league), 'oddsError') : { odds: 'offseason: skipped (no credits used)' };
      return { ...odds, ...(await proModel(league)) };
    });
  }
  return runLogged(`${league}_model`, () => proModel(league));
}
