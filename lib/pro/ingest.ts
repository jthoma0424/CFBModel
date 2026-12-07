import { db, insertChunked, selectAll, upsertChunked } from '../supabase';
import { normalizeName } from '../names';
import { possessions } from '../model/math';
import { parseManualCsv, parseMoneyPuck, parseSagarinPro } from '../scrapers/parsers';

export type League = 'nfl' | 'nba' | 'nhl';
export const LEAGUES: League[] = ['nfl', 'nba', 'nhl'];
export const isLeague = (x: string): x is League => (LEAGUES as string[]).includes(x);

export const LEAGUE_INFO: Record<League, {
  label: string; emoji: string; espn: string; odds: string; markets: string; regPeriods: number;
  windowDays: number; unit: string; sagarin: string; seasonStartMonth: number;
}> = {
  nfl: { label: 'NFL', emoji: '🏈', espn: 'football/nfl', odds: 'americanfootball_nfl', markets: 'spreads,totals', regPeriods: 4, windowDays: 7, unit: 'pts', sagarin: 'http://sagarin.com/sports/nflsend.htm', seasonStartMonth: 8 },
  nba: { label: 'NBA', emoji: '🏀', espn: 'basketball/nba', odds: 'basketball_nba', markets: 'spreads,totals', regPeriods: 4, windowDays: 2, unit: 'pts', sagarin: 'http://sagarin.com/sports/nbasend.htm', seasonStartMonth: 9 },
  nhl: { label: 'NHL', emoji: '🏒', espn: 'hockey/nhl', odds: 'icehockey_nhl', markets: 'h2h,spreads,totals', regPeriods: 3, windowDays: 2, unit: 'goals', sagarin: 'http://sagarin.com/sports/nhlsend.htm', seasonStartMonth: 9 },
};

const num = (v: any): number | null => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));

export function etDate(d: Date | string | number = new Date()): string {
  return new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const ymd = (date: string) => date.replace(/-/g, '');

async function getJson<T = any>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (pro-model)' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`${new URL(url).hostname}${new URL(url).pathname} ${res.status}`);
  return res.json() as Promise<T>;
}
async function getText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (pro-model)' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`${new URL(url).hostname}${new URL(url).pathname} ${res.status}`);
  return res.text();
}
const espnSite = (league: League, path: string) => `https://site.api.espn.com/apis/site/v2/sports/${LEAGUE_INFO[league].espn}${path}`;

/** Current season label for a league: the one ESPN attached to games around today. */
export async function proCurrentSeason(league: League): Promise<number> {
  const { data } = await db().from('pro_games').select('season').eq('league', league).lte('game_date', addDays(etDate(), 30)).order('game_date', { ascending: false }).limit(1);
  if (data?.[0]?.season) return data[0].season;
  const now = new Date();
  return league === 'nfl' ? (now.getUTCMonth() >= 2 ? now.getUTCFullYear() : now.getUTCFullYear() - 1)
    : now.getUTCMonth() >= 7 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
}

// ---------------------------------------------------------------------------
// Team names
// ---------------------------------------------------------------------------
/** Spellings other sites use that don't match ESPN's names or abbreviations. */
const VARIANTS: Record<League, Record<string, string>> = {
  nfl: { 'LA Rams': 'Los Angeles Rams', 'L.A. Rams': 'Los Angeles Rams', 'LA Chargers': 'Los Angeles Chargers', 'L.A. Chargers': 'Los Angeles Chargers',
    'NY Giants': 'New York Giants', 'N.Y. Giants': 'New York Giants', 'NY Jets': 'New York Jets', 'N.Y. Jets': 'New York Jets',
    'Washington': 'Washington Commanders', 'Washington Football Team': 'Washington Commanders', 'Oakland Raiders': 'Las Vegas Raiders' },
  nba: { 'LA Clippers': 'LA Clippers', 'L.A. Clippers': 'LA Clippers', 'Los Angeles Clippers': 'LA Clippers', 'L.A. Lakers': 'Los Angeles Lakers', 'LA Lakers': 'Los Angeles Lakers',
    'NY Knicks': 'New York Knicks', 'Okla City Thunder': 'Oklahoma City Thunder', 'Oklahoma City': 'Oklahoma City Thunder', 'Philadelphia Sixers': 'Philadelphia 76ers', 'Phila 76ers': 'Philadelphia 76ers' },
  nhl: { 'St Louis Blues': 'St. Louis Blues', 'Montréal Canadiens': 'Montreal Canadiens', 'Utah Hockey Club': 'Utah Mammoth', 'Utah HC': 'Utah Mammoth', 'Utah': 'Utah Mammoth',
    'LAK': 'Los Angeles Kings', 'NJD': 'New Jersey Devils', 'SJS': 'San Jose Sharks', 'TBL': 'Tampa Bay Lightning', 'UTA': 'Utah Mammoth',
    'L.A. Kings': 'Los Angeles Kings', 'LA Kings': 'Los Angeles Kings', 'NY Rangers': 'New York Rangers', 'NY Islanders': 'New York Islanders',
    'N.Y. Rangers': 'New York Rangers', 'N.Y. Islanders': 'New York Islanders', 'Vegas': 'Vegas Golden Knights' },
};

export class ProResolver {
  private map = new Map<string, number>();
  private misses = new Set<string>();
  constructor(private league: League, private source: string) {}
  async load() {
    const [teams, aliases] = await Promise.all([
      selectAll<any>((a, b) => db().from('pro_teams').select('id,name,abbreviation,location,nickname').eq('league', this.league).range(a, b)),
      selectAll<any>((a, b) => db().from('pro_aliases').select('alias,team_id').eq('league', this.league).range(a, b)),
    ]);
    const byName = new Map<string, number>();
    for (const t of teams) {
      byName.set(normalizeName(t.name), t.id);
      for (const v of [t.name, t.abbreviation, t.nickname, t.location && t.nickname ? `${t.location} ${t.nickname}` : null]) {
        if (v) this.map.set(normalizeName(v), t.id);
      }
    }
    // Locations alone are ambiguous in a few cities (LA, New York), so only add unique ones.
    const locCount = new Map<string, number>();
    for (const t of teams) if (t.location) locCount.set(normalizeName(t.location), (locCount.get(normalizeName(t.location)) ?? 0) + 1);
    for (const t of teams) if (t.location && locCount.get(normalizeName(t.location)) === 1 && !this.map.has(normalizeName(t.location))) this.map.set(normalizeName(t.location), t.id);
    for (const [v, target] of Object.entries(VARIANTS[this.league])) {
      const id = byName.get(normalizeName(target)) ?? this.map.get(normalizeName(target));
      if (id) this.map.set(normalizeName(v), id);
    }
    for (const a of aliases) this.map.set(a.alias, a.team_id);
    return this;
  }
  resolve(raw: string): number | null {
    const id = this.map.get(normalizeName(raw)) ?? null;
    if (!id && raw) this.misses.add(raw);
    return id;
  }
  async flushMisses() {
    if (!this.misses.size) return [];
    const now = new Date().toISOString();
    await db().from('pro_unmatched').upsert([...this.misses].map((raw_name) => ({ league: this.league, source: this.source, raw_name, last_seen: now })), { onConflict: 'league,source,raw_name', ignoreDuplicates: false });
    return [...this.misses];
  }
}

// ---------------------------------------------------------------------------
// Teams and games (ESPN, no key needed)
// ---------------------------------------------------------------------------
export async function syncProTeams(league: League) {
  const j = await getJson<any>(espnSite(league, '/teams?limit=100'));
  const teams = (j.sports?.[0]?.leagues?.[0]?.teams ?? []).map((x: any) => x.team).filter((t: any) => t?.id && t.isActive !== false && !t.isAllStar);
  const rows = teams.map((t: any) => ({
    league, id: Number(t.id), name: t.displayName, abbreviation: t.abbreviation ?? null, location: t.location ?? null,
    nickname: t.name ?? null, logo: t.logos?.[0]?.href ?? null, updated_at: new Date().toISOString(),
  }));
  await upsertChunked('pro_teams', rows, 'league,id');
  return { teams: rows.length };
}

/**
 * Pull ESPN's scoreboard one day at a time (the feed rejects date ranges),
 * six days in parallel.
 */
export async function syncProGames(league: League, from: string, to: string) {
  const known = new Set((await selectAll<any>((a, b) => db().from('pro_teams').select('id').eq('league', league).range(a, b))).map((t) => t.id));
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const byId = new Map<number, any>();
  let calls = 0;
  const failed: string[] = [];
  const work = [...days];
  const worker = async () => {
    for (let day = work.shift(); day; day = work.shift()) {
      let j: any;
      try { j = await getJson<any>(espnSite(league, `/scoreboard?dates=${ymd(day)}`)); calls++; }
      catch { failed.push(day); continue; }
      for (const ev of j.events ?? []) {
        const comp = ev.competitions?.[0];
        const type = Number(ev.season?.type ?? comp?.type?.id ?? 2);
        if (type !== 2 && type !== 3) continue; // skip preseason / all-star
        const home = comp?.competitors?.find((c: any) => c.homeAway === 'home'), away = comp?.competitors?.find((c: any) => c.homeAway === 'away');
        const hid = Number(home?.team?.id), aid = Number(away?.team?.id);
        if (!known.has(hid) || !known.has(aid)) continue;
        const st = ev.status ?? comp?.status ?? {};
        const completed = !!st.type?.completed;
        const period = Number(st.period ?? 0);
        const reg = Number(ev.format?.regulation?.periods ?? comp?.format?.regulation?.periods ?? LEAGUE_INFO[league].regPeriods);
        const detail = String(st.type?.detail ?? st.type?.shortDetail ?? '');
        byId.set(Number(ev.id), {
          id: Number(ev.id), league, season: Number(ev.season?.year), season_type: type, week: league === 'nfl' ? num(ev.week?.number) : null,
          start_date: ev.date, game_date: etDate(ev.date), neutral_site: !!comp?.neutralSite,
          home_id: hid, away_id: aid, home_score: completed ? num(home?.score) : null, away_score: completed ? num(away?.score) : null,
          status: st.type?.state ?? null, completed,
          went_ot: completed && period > reg, went_so: completed && league === 'nhl' && (/SO/.test(detail) || period >= reg + 2),
          updated_at: new Date().toISOString(),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  if (failed.length === days.length) throw new Error(`ESPN scoreboard failed for every day (${from} to ${to})`);
  await upsertChunked('pro_games', [...byId.values()], 'id');
  return { games: byId.size, scoreboardCalls: calls, ...(failed.length ? { scoreboardDaysFailed: failed.length } : {}) };
}

/** NBA: possessions from box scores for finished games that don't have them yet. */
export async function syncNbaBoxScores(max = 150) {
  const done = new Set((await selectAll<any>((a, b) => db().from('pro_game_stats').select('game_id').range(a, b))).map((r) => Number(r.game_id)));
  const games = (await selectAll<any>((a, b) => db().from('pro_games').select('id,home_id,away_id').eq('league', 'nba').eq('completed', true).order('start_date', { ascending: false }).range(a, b)))
    .filter((g) => !done.has(Number(g.id))).slice(0, max);
  let saved = 0, failed = 0;
  const work = [...games];
  const worker = async () => {
    for (let g = work.shift(); g; g = work.shift()) {
      try {
        const j = await getJson<any>(espnSite('nba', `/summary?event=${g.id}`));
        const side: Record<string, number> = {};
        const raw: Record<string, any> = {};
        for (const t of j.boxscore?.teams ?? []) {
          const st = new Map<string, string>((t.statistics ?? []).map((s: any) => [s.name, String(s.displayValue)]));
          const pair = (k: string) => (st.get(k) ?? '').split('-').map(Number);
          const [, fga] = pair('fieldGoalsMade-fieldGoalsAttempted'), [, fta] = pair('freeThrowsMade-freeThrowsAttempted');
          const oreb = Number(st.get('offensiveRebounds')), tov = Number(st.get('totalTurnovers') ?? st.get('turnovers'));
          if ([fga, fta, oreb, tov].every(Number.isFinite)) side[t.homeAway] = possessions(fga, oreb, tov, fta);
          raw[t.homeAway] = { fga, fta, oreb, tov };
        }
        if (side.home === undefined || side.away === undefined) { failed++; continue; }
        await db().from('pro_game_stats').upsert({ game_id: g.id, home_poss: r1(side.home), away_poss: r1(side.away), possessions: r1((side.home + side.away) / 2), raw, fetched_at: new Date().toISOString() });
        saved++;
      } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return { boxScores: saved, boxScoreFailures: failed, boxScoresStillMissing: Math.max(0, (await countMissingBoxes()) ) };
}
async function countMissingBoxes() {
  const { count: total } = await db().from('pro_games').select('id', { count: 'exact', head: true }).eq('league', 'nba').eq('completed', true);
  const { count: have } = await db().from('pro_game_stats').select('game_id', { count: 'exact', head: true });
  return (total ?? 0) - (have ?? 0);
}

// ---------------------------------------------------------------------------
// Outside ratings
// ---------------------------------------------------------------------------
type ExtRow = { team_id: number; rating: number | null; offense?: number | null; defense?: number | null; raw?: any };

async function saveExternal(league: League, season: number, source: string, rows: ExtRow[]) {
  const asOf = etDate(), now = new Date().toISOString();
  const byTeam = new Map<number, any>();
  for (const r of rows) {
    if (r.rating === null || !Number.isFinite(r.rating) || byTeam.has(r.team_id)) continue;
    byTeam.set(r.team_id, { league, season, as_of: asOf, source, team_id: r.team_id, rating: r.rating, offense: r.offense ?? null, defense: r.defense ?? null, raw: r.raw ?? null, fetched_at: now });
  }
  await upsertChunked('pro_source_ratings', [...byTeam.values()], 'league,season,as_of,source,team_id');
  return byTeam.size;
}

/** ESPN FPI (NFL) / BPI (NBA) from the core API. */
export async function syncEspnPowerIndex(league: 'nfl' | 'nba', season: number) {
  const url = `https://sports.core.api.espn.com/v2/sports/${LEAGUE_INFO[league].espn.replace('/', '/leagues/')}/seasons/${season}/powerindex?limit=100`;
  const j = await getJson<any>(url);
  const out: ExtRow[] = [];
  for (const it of j.items ?? []) {
    if (it.seasonType !== undefined && Number(it.seasonType) !== 2 && Number(it.seasonType) !== 3) continue;
    const id = Number(String(it.team?.$ref ?? '').match(/teams\/(\d+)/)?.[1]);
    if (!id) continue;
    const stats = new Map<string, number>();
    for (const arr of [it.stats, it.predictives, it.efficiencies]) for (const s of arr ?? []) if (s?.name) stats.set(String(s.name).toLowerCase(), Number(s.value));
    if (league === 'nba') {
      const bpi = stats.get('bpi'), off = stats.get('bpioffense'), def = stats.get('bpidefense');
      // BPI defense is "points better than average", so points allowed = −defense
      out.push({ team_id: id, rating: bpi ?? null, offense: off ?? null, defense: def === undefined ? null : -def, raw: { bpi, off, def } });
    } else {
      out.push({ team_id: id, rating: stats.get('fpi') ?? null, raw: { fpi: stats.get('fpi') } });
    }
  }
  const key = league === 'nba' ? 'bpi' : 'fpi';
  return { [key]: await saveExternal(league, season, key, out) };
}

export async function syncSagarinPro(league: League, season: number) {
  const items = parseSagarinPro(await getText(LEAGUE_INFO[league].sagarin));
  const res = await new ProResolver(league, 'sagarin').load();
  const rows = items.map((i) => ({ team_id: res.resolve(i.team)!, rating: i.rating, raw: i.raw })).filter((r) => r.team_id);
  const misses = await res.flushMisses();
  return { sagarin: await saveExternal(league, season, 'sagarin', rows), sagarinUnmatched: misses.length };
}

export async function syncMoneyPuck(season: number) {
  const rows = parseMoneyPuck(await getText(`https://moneypuck.com/moneypuck/playerData/seasonSummary/${season - 1}/regular/teams.csv`));
  const res = await new ProResolver('nhl', 'moneypuck').load();
  const out = rows.map((r) => ({
    team_id: res.resolve(r.team)!, rating: r1x((r.xgf - r.xga) / r.gp), offense: r1x(r.xgf / r.gp), defense: r1x(r.xga / r.gp),
    raw: { gp: r.gp, xgf: r.xgf, xga: r.xga, gf: r.gf, ga: r.ga },
  })).filter((r) => r.team_id);
  const misses = await res.flushMisses();
  return { moneypuck: await saveExternal('nhl', season, 'moneypuck', out), moneypuckUnmatched: misses.length };
}

export async function importProManual(league: League, season: number, text: string) {
  const items = parseManualCsv(text);
  const res = await new ProResolver(league, 'manual').load();
  const rows = items.map((i) => ({ team_id: res.resolve(i.team)!, rating: i.rating })).filter((r) => r.team_id);
  const misses = await res.flushMisses();
  return { imported: await saveExternal(league, season, 'manual', rows), unmatched: misses };
}

// ---------------------------------------------------------------------------
// DraftKings lines (The Odds API)
// ---------------------------------------------------------------------------
export async function syncProOdds(league: League) {
  const key = process.env.ODDS_API_KEY;
  if (!key) throw new Error('ODDS_API_KEY not set');
  const book = process.env.ODDS_BOOKMAKER || 'draftkings';
  const info = LEAGUE_INFO[league];
  const url = new URL(`https://api.the-odds-api.com/v4/sports/${info.odds}/odds/`);
  url.search = new URLSearchParams({ apiKey: key, regions: 'us', markets: info.markets, bookmakers: book, oddsFormat: 'american' }).toString();
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Odds API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const remaining = res.headers.get('x-requests-remaining');
  const events: any[] = await res.json();

  const resolver = await new ProResolver(league, 'odds_api').load();
  const today = etDate();
  const games = await selectAll<any>((a, b) =>
    db().from('pro_games').select('id,home_id,away_id,start_date').eq('league', league).gte('game_date', addDays(today, -1)).lte('game_date', addDays(today, 10)).range(a, b),
  );
  const latest = await selectAll<any>((a, b) => db().from('pro_odds_lines').select('*').eq('league', league).eq('book', book)
    .gte('captured_at', new Date(Date.now() - 14 * 86400e3).toISOString()).order('captured_at', { ascending: false }).range(a, b));
  const last = new Map<number, any>();
  for (const l of latest) if (!last.has(Number(l.game_id))) last.set(Number(l.game_id), l);

  const rows: any[] = [];
  let matched = 0, unmatched = 0;
  for (const ev of events) {
    const h = resolver.resolve(ev.home_team), a = resolver.resolve(ev.away_team);
    if (!h || !a) { unmatched++; continue; }
    const t = new Date(ev.commence_time).getTime();
    const g = games.find((g) => Math.abs(new Date(g.start_date).getTime() - t) < 18 * 3600e3 &&
      ((g.home_id === h && g.away_id === a) || (g.home_id === a && g.away_id === h)));
    if (!g) { unmatched++; continue; }
    matched++;
    const bk = ev.bookmakers?.find((b: any) => b.key === book);
    const mk = (k: string) => bk?.markets?.find((m: any) => m.key === k);
    const sp = mk('spreads'), to = mk('totals'), ml = mk('h2h');
    if (!sp && !to && !ml) continue;
    const homeName = g.home_id === h ? ev.home_team : ev.away_team;
    const ho = sp?.outcomes?.find((o: any) => o.name === homeName), ao = sp?.outcomes?.find((o: any) => o.name !== homeName);
    const ov = to?.outcomes?.find((o: any) => /^over$/i.test(o.name)), un = to?.outcomes?.find((o: any) => /^under$/i.test(o.name));
    const mh = ml?.outcomes?.find((o: any) => o.name === homeName), ma = ml?.outcomes?.find((o: any) => o.name !== homeName && !/draw/i.test(o.name));
    const row = {
      league, game_id: g.id, book,
      home_spread: ho?.point ?? null, home_price: ho?.price ?? null, away_spread: ao?.point ?? null, away_price: ao?.price ?? null,
      total: ov?.point ?? un?.point ?? null, over_price: ov?.price ?? null, under_price: un?.price ?? null,
      home_ml: mh?.price ?? null, away_ml: ma?.price ?? null,
    };
    const prev = last.get(Number(g.id));
    const same = (x: any, y: any) => (x == null ? null : Number(x)) === (y == null ? null : Number(y));
    if (prev && (['home_spread', 'home_price', 'away_price', 'total', 'over_price', 'under_price', 'home_ml', 'away_ml'] as const).every((k) => same(prev[k], (row as any)[k]))) continue;
    rows.push(row);
  }
  if (rows.length) await insertChunked('pro_odds_lines', rows);
  await resolver.flushMisses();
  return { oddsEvents: events.length, oddsMatched: matched, oddsUnmatched: unmatched, newLines: rows.length, creditsRemaining: remaining };
}

/** Is the league playing within the next/last few days? Used to skip odds pulls in the offseason. */
export async function leagueActive(league: League) {
  const today = etDate();
  const { count } = await db().from('pro_games').select('id', { count: 'exact', head: true }).eq('league', league)
    .gte('game_date', addDays(today, -3)).lte('game_date', addDays(today, LEAGUE_INFO[league].windowDays + 1));
  return (count ?? 0) > 0;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r1x = (v: number) => Math.round(v * 1000) / 1000;
