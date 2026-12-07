import { db, selectAll, upsertChunked } from '../supabase';
import {
  betProfit, cbbProject, evaluateMoneyline, evaluateSpread, evaluateTotal, evaluateTotalDist, fairPrice, gradeMoneyline,
  gradeSpread, gradeTotal, hockeyOutcome, mean, normCdf, projectScore, scoringRatings, shrinkPace,
} from '../model/math';
import { adjustmentFor, applyAdjustments, loadAdjustments } from '../adjustments';
import { LEAGUE_INFO, addDays, etDate, type League } from './ingest';

export type ProSettings = {
  hfa: number; sigma: number; edge_threshold: number; total_sigma: number; total_edge_threshold: number;
  prior_weight: number; score_cap: number; tempo_prior_games: number; b2b_penalty: number;
  ml_ev_threshold: number; total_ev_threshold: number; default_price: number;
};
const DEFAULTS: Record<League, ProSettings> = {
  nfl: { hfa: 1.5, sigma: 13, edge_threshold: 3, total_sigma: 10.5, total_edge_threshold: 3, prior_weight: 3, score_cap: 24, tempo_prior_games: 0, b2b_penalty: 0, ml_ev_threshold: 0.05, total_ev_threshold: 0.05, default_price: -110 },
  nba: { hfa: 2.4, sigma: 12, edge_threshold: 3, total_sigma: 16, total_edge_threshold: 4, prior_weight: 5, score_cap: 30, tempo_prior_games: 5, b2b_penalty: 1.5, ml_ev_threshold: 0.05, total_ev_threshold: 0.05, default_price: -110 },
  nhl: { hfa: 0.2, sigma: 1.8, edge_threshold: 9, total_sigma: 1.8, total_edge_threshold: 9, prior_weight: 8, score_cap: 3, tempo_prior_games: 0, b2b_penalty: 0.15, ml_ev_threshold: 0.04, total_ev_threshold: 0.05, default_price: -110 },
};

export async function getProSettings(league: League): Promise<ProSettings> {
  const { data } = await db().from('pro_settings').select('*').eq('league', league).maybeSingle();
  const s: any = data ?? {};
  const d = DEFAULTS[league];
  return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, s[k] === null || s[k] === undefined ? v : Number(s[k])])) as ProSettings;
}

export type ProSource = { key: string; name: string; scale: number; weight: number; enabled: boolean; notes: string | null };
export async function getProSources(league: League): Promise<ProSource[]> {
  const { data } = await db().from('pro_sources').select('*').eq('league', league).order('key');
  return (data ?? []).map((s) => ({ ...s, scale: Number(s.scale), weight: Number(s.weight) }));
}

type OD = { o: number; d: number };

/**
 * Ratings as of `asOf` (games before that date only).
 *  NFL – points per game vs. an average team; NHL – goals per game; NBA – points per 100 possessions.
 * Offense = scored above average, defense = allowed above average (lower is better).
 * Each outside source is centered on the league average and blended with the in-house fit,
 * which is itself shrunk toward the outside blend (prior_weight games).
 */
export async function computeProRatings(league: League, season: number, asOf = etDate()) {
  const s = await getProSettings(league);
  const sources = (await getProSources(league)).filter((x) => x.enabled && x.weight > 0);
  const w = new Map(sources.map((x) => [x.key, x.weight]));
  const scale = new Map(sources.map((x) => [x.key, x.scale]));
  const teams = await selectAll<any>((a, b) => db().from('pro_teams').select('id').eq('league', league).range(a, b));
  const ids = teams.map((t) => t.id as number);
  const games = await selectAll<any>((a, b) =>
    db().from('pro_games').select('id,home_id,away_id,home_score,away_score,neutral_site,went_so,game_date').eq('league', league).eq('season', season)
      .eq('completed', true).lt('game_date', asOf).range(a, b),
  );
  const played = games.filter((g) => g.home_score !== null && g.away_score !== null);

  // NBA possessions
  let poss = new Map<number, number>();
  if (league === 'nba' && played.length) {
    const st = await selectAll<any>((a, b) => db().from('pro_game_stats').select('game_id,possessions').range(a, b));
    poss = new Map(st.map((r) => [Number(r.game_id), Number(r.possessions)]));
  }
  const nbaGames = played.filter((g) => (poss.get(Number(g.id)) ?? 0) > 70);
  const L = league === 'nba' ? (nbaGames.length >= 20 ? mean(nbaGames.map((g) => poss.get(Number(g.id))!)) : 99) : 1;
  const per = (pts: number, g: any) => (league === 'nba' ? (100 * pts) / poss.get(Number(g.id))! : pts);
  const rowsFor = league === 'nba' ? nbaGames : played;
  // Shootouts add one "goal" to the winner's score; take it out for team strength.
  const scores = (g: any) => {
    let h = g.home_score, a = g.away_score;
    if (league === 'nhl' && g.went_so) { if (h > a) h--; else a--; }
    return { h, a };
  };
  const mu = rowsFor.length >= 10
    ? mean(rowsFor.flatMap((g) => { const x = scores(g); return [per(x.h, g), per(x.a, g)]; }))
    : league === 'nba' ? 115 : league === 'nhl' ? 3.0 : 22.5;

  // Outside sources: newest snapshot of each, centered on the league average, in model units
  const ext = await selectAll<any>((a, b) =>
    db().from('pro_source_ratings').select('source,team_id,as_of,rating,offense,defense').eq('league', league).eq('season', season)
      .lte('as_of', asOf).order('as_of', { ascending: false }).range(a, b),
  );
  const newest = new Map<string, string>();
  const bySource = new Map<string, Map<number, { r: number; o: number | null; d: number | null }>>();
  for (const r of ext) {
    if (!newest.has(r.source)) newest.set(r.source, r.as_of);
    if (r.as_of !== newest.get(r.source) || r.rating === null) continue;
    if (!bySource.has(r.source)) bySource.set(r.source, new Map());
    bySource.get(r.source)!.set(r.team_id, { r: Number(r.rating), o: r.offense === null ? null : Number(r.offense), d: r.defense === null ? null : Number(r.defense) });
  }
  const toModel = league === 'nba' ? 100 / L : 1; // per-game points → per 100 possessions
  const comps = new Map<number, Record<string, OD>>();
  for (const [src, m] of bySource) {
    if (!w.get(src)) continue;
    const vals = [...m.values()];
    const mr = mean(vals.map((v) => v.r));
    const hasOD = vals.every((v) => v.o !== null && v.d !== null);
    const mo = hasOD ? mean(vals.map((v) => v.o!)) : 0, md = hasOD ? mean(vals.map((v) => v.d!)) : 0;
    const k = (scale.get(src) ?? 1) * toModel;
    for (const [id, v] of m) {
      // Sources with only a single rating are split evenly between offense and defense.
      const od = hasOD ? { o: (v.o! - mo) * k, d: (v.d! - md) * k } : { o: ((v.r - mr) / 2) * k, d: (-(v.r - mr) / 2) * k };
      if (!comps.has(id)) comps.set(id, {});
      comps.get(id)![src] = od;
    }
  }
  const blendOf = (c: Record<string, OD>, keys: string[]) => {
    let o = 0, d = 0, tw = 0;
    for (const k of keys) { const v = c[k], wk = w.get(k) ?? 0; if (v && wk > 0) { o += wk * v.o; d += wk * v.d; tw += wk; } }
    return tw > 0 ? { o: o / tw, d: d / tw } : null;
  };
  const extKeys = sources.map((x) => x.key).filter((k) => k !== 'inhouse');

  // In-house opponent-adjusted scoring
  if (w.get('inhouse')) {
    const priors = new Map<number, OD>(ids.map((id) => [id, blendOf(comps.get(id) ?? {}, extKeys) ?? { o: 0, d: 0 }]));
    const hfaUnits = league === 'nba' ? (s.hfa * 100) / L : s.hfa;
    const rows = rowsFor.flatMap((g) => {
      const x = scores(g);
      return [
        { team: g.home_id, opp: g.away_id, points: per(x.h, g), loc: (g.neutral_site ? 0 : 1) as 1 | 0 | -1 },
        { team: g.away_id, opp: g.home_id, points: per(x.a, g), loc: (g.neutral_site ? 0 : -1) as 1 | 0 | -1 },
      ];
    });
    const sr = scoringRatings(rows, priors, { mu, hfa: hfaUnits, cap: s.score_cap, lambda: s.prior_weight });
    const vals = [...sr.values()];
    const mo = mean(vals.map((v) => v.o)), md = mean(vals.map((v) => v.d));
    for (const [id, v] of sr) { if (!comps.has(id)) comps.set(id, {}); comps.get(id)!.inhouse = { o: v.o - mo, d: v.d - md }; }
  }

  // NBA tempo: own possessions per game, shrunk toward league average
  const possBy = new Map<number, number[]>();
  for (const g of nbaGames) for (const id of [g.home_id, g.away_id]) { if (!possBy.has(id)) possBy.set(id, []); possBy.get(id)!.push(poss.get(Number(g.id))!); }

  const out: any[] = [];
  for (const id of ids) {
    const c = comps.get(id) ?? {};
    const od = blendOf(c, Object.keys(c)) ?? { o: 0, d: 0 };
    const own = possBy.get(id) ?? [];
    const tempo = league === 'nba' ? (own.length ? shrinkPace(mean(own), own.length, L, s.tempo_prior_games) : L) : null;
    out.push({
      league, season, as_of: asOf, team_id: id,
      rating: r3(od.o - od.d), offense: r3(mu + od.o), defense: r3(mu + od.d), tempo: tempo === null ? null : r2(tempo),
      components: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, r3(v.o - v.d)])),
      computed_at: new Date().toISOString(),
    });
  }
  out.sort((a, b) => b.rating - a.rating).forEach((r, i) => (r.rank = i + 1));
  await upsertChunked('pro_ratings', out, 'league,season,as_of,team_id');
  return { asOf, teamsRated: out.length, gamesUsed: rowsFor.length, leagueAvg: r2(mu), leagueTempo: league === 'nba' ? r2(L) : undefined, sources: [...comps.values()].length ? [...new Set([...comps.values()].flatMap((c) => Object.keys(c)))] : [] };
}

export async function latestProRatings(league: League, season: number, onOrBefore = etDate()) {
  const { data } = await db().from('pro_ratings').select('as_of').eq('league', league).eq('season', season).lte('as_of', onOrBefore).order('as_of', { ascending: false }).limit(1);
  const asOf = data?.[0]?.as_of ?? null;
  if (!asOf) return { asOf, rows: [] as any[] };
  const rows = await selectAll<any>((a, b) => db().from('pro_ratings').select('*').eq('league', league).eq('season', season).eq('as_of', asOf).range(a, b));
  return { asOf, rows };
}

/** Predictions for games in the next few days (NFL: next 7). Locked at kickoff. */
export async function buildProPredictions(league: League, season: number, today = etDate()) {
  const s = await getProSettings(league);
  const { asOf, rows: ratings } = await latestProRatings(league, season, today);
  if (!asOf) return { predictions: 0, note: 'no ratings yet' };
  const mu = mean(ratings.map((r) => Number(r.offense)));
  const L = league === 'nba' ? mean(ratings.map((r) => Number(r.tempo))) || 99 : 1;
  const team = new Map(ratings.map((r) => [r.team_id, { o: Number(r.offense) - mu, d: Number(r.defense) - mu, t: Number(r.tempo ?? L), net: Number(r.rating) }]));
  const zero = { o: 0, d: 0, t: L, net: 0 };

  const until = addDays(today, LEAGUE_INFO[league].windowDays);
  const games = await selectAll<any>((a, b) => db().from('pro_games').select('*').eq('league', league).gte('game_date', today).lte('game_date', until).range(a, b));
  if (!games.length) return { predictions: 0 };
  // Previous game dates, for rest / back-to-backs
  const recent = await selectAll<any>((a, b) => db().from('pro_games').select('home_id,away_id,game_date').eq('league', league).gte('game_date', addDays(today, -15)).lte('game_date', until).range(a, b));
  const lastBefore = (teamId: number, date: string) => {
    let best: string | null = null;
    for (const g of recent) if ((g.home_id === teamId || g.away_id === teamId) && g.game_date < date && (!best || g.game_date > best)) best = g.game_date;
    return best;
  };
  const restDays = (teamId: number, date: string) => {
    const prev = lastBefore(teamId, date);
    return prev ? Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${prev}T12:00:00Z`)) / 86400e3) : null;
  };

  const book = process.env.ODDS_BOOKMAKER || 'draftkings';
  const ids = games.map((g) => g.id);
  const lines = await selectAll<any>((a, b) => db().from('pro_odds_lines').select('*').in('game_id', ids).eq('book', book).order('captured_at', { ascending: false }).range(a, b));
  const pick = (gid: number, f: string) => lines.find((l) => Number(l.game_id) === Number(gid) && l[f] !== null) ?? null;
  const existing = new Map((await selectAll<any>((a, b) => db().from('pro_predictions').select('game_id,frozen').in('game_id', ids).range(a, b))).map((p) => [Number(p.game_id), p]));
  const adjCheck = await db().from('team_adjustments').select('id').limit(1);
  const adjs = adjCheck.error ? [] : await loadAdjustments(league);

  const now = Date.now();
  const rows: any[] = [], freeze: number[] = [];
  for (const g of games) {
    const gid = Number(g.id);
    if (existing.get(gid)?.frozen) continue;
    if (g.start_date && new Date(g.start_date).getTime() <= now) { if (existing.has(gid)) freeze.push(gid); continue; }
    const h = team.get(g.home_id) ?? zero, a = team.get(g.away_id) ?? zero;
    const rh = restDays(g.home_id, g.game_date), ra = restDays(g.away_id, g.game_date);
    // Manual adjustments + back-to-back penalty (NBA/NHL), in points (goals for NHL)
    const ah = adjustmentFor(adjs, g.home_id, g.start_date), aa = adjustmentFor(adjs, g.away_id, g.start_date);
    const b2bH = rh === 1 ? -s.b2b_penalty : 0, b2bA = ra === 1 ? -s.b2b_penalty : 0;
    const notes = [...ah.notes, ...aa.notes, ...(b2bH ? ['home on back-to-back'] : []), ...(b2bA ? ['away on back-to-back'] : [])];
    const adj = applyAdjustments(ah.points + b2bH, aa.points + b2bA);
    const neutral = !!g.neutral_site;

    const row: any = {
      game_id: gid, league, season, game_date: g.game_date, home_rating: r3(h.net), away_rating: r3(a.net), rest_home: rh, rest_away: ra,
      model_margin: null, model_spread: null, home_win_prob: null, home_points_proj: null, away_points_proj: null, model_total: null, possessions_proj: null,
      book: null, book_home_spread: null, book_home_price: null, book_away_price: null, edge: null, pick_team_id: null, pick_spread: null, cover_prob: null, ev: null, is_play: false,
      book_home_ml: null, book_away_ml: null, ml_pick: null, ml_prob: null, ml_fair: null, ml_edge: null, ml_ev: null, ml_is_play: false,
      total_book: null, book_total: null, over_price: null, under_price: null, total_pick: null, total_edge: null, total_prob: null, total_ev: null, total_is_play: false,
      adj_home: ah.points + b2bH, adj_away: aa.points + b2bA, adj_note: notes.join('; ') || null,
      updated_at: new Date().toISOString(),
    };
    const sl = pick(gid, 'home_spread'), tl = pick(gid, 'total'), ml = pick(gid, 'home_ml');

    if (league === 'nhl') {
      const hh = neutral ? 0 : s.hfa / 2;
      const lh = mu + h.o + a.d + hh + adj.homePts, la = mu + a.o + h.d - hh + adj.awayPts;
      const out = hockeyOutcome(lh, la);
      Object.assign(row, {
        home_points_proj: r2(lh), away_points_proj: r2(la), model_margin: r2(lh - la), model_spread: r2(la - lh),
        model_total: r2(out.expectedTotal), home_win_prob: r4(out.pHome),
      });
      if (ml) {
        const e = evaluateMoneyline(out.pHome, ml.home_ml, ml.away_ml);
        Object.assign(row, {
          book: ml.book, book_home_ml: ml.home_ml, book_away_ml: ml.away_ml, ml_pick: e.side, ml_prob: r4(e.prob), ml_fair: r4(e.fair),
          ml_edge: r4(e.edge), ml_ev: r4(e.ev), ml_is_play: e.ev >= s.ml_ev_threshold,
        });
      }
      if (sl) {
        // Puck line (almost always ±1.5): shown with its probability, never flagged as a play.
        const hs = Number(sl.home_spread);
        const pHomeCover = hs < 0 ? out.homeBy2 : 1 - out.awayBy2;
        const hp = sl.home_price ?? s.default_price, ap = sl.away_price ?? s.default_price;
        const evH = pHomeCover * (hp < 0 ? 100 / -hp : hp / 100) - (1 - pHomeCover), evA = (1 - pHomeCover) * (ap < 0 ? 100 / -ap : ap / 100) - pHomeCover;
        const home = evH >= evA;
        Object.assign(row, {
          book: row.book ?? sl.book, book_home_spread: hs, book_home_price: hp, book_away_price: ap,
          pick_team_id: home ? g.home_id : g.away_id, pick_spread: home ? hs : -hs, cover_prob: r4(home ? pHomeCover : 1 - pHomeCover), ev: r4(home ? evH : evA),
        });
      }
      if (tl) {
        const op = tl.over_price ?? s.default_price, up = tl.under_price ?? s.default_price;
        const t = evaluateTotalDist(out.totals, Number(tl.total), op, up);
        Object.assign(row, {
          total_book: tl.book, book_total: Number(tl.total), over_price: op, under_price: up,
          total_pick: t.side, total_edge: r2(t.edge), total_prob: r4(t.prob), total_ev: r4(t.ev), total_is_play: t.ev >= s.total_ev_threshold,
        });
      }
    } else {
      let p: { homePts: number; awayPts: number; margin: number; total: number; poss?: number };
      if (league === 'nba') {
        const b = cbbProject(h, a, mu, L, s.hfa, neutral);
        p = { ...b, homePts: b.homePts + adj.homePts, awayPts: b.awayPts + adj.awayPts };
      } else {
        const b = projectScore(h, a, mu, s.hfa, neutral);
        p = { ...b, homePts: b.homePts + adj.homePts, awayPts: b.awayPts + adj.awayPts };
      }
      p.margin = p.homePts - p.awayPts; p.total = p.homePts + p.awayPts;
      Object.assign(row, {
        home_points_proj: r1(p.homePts), away_points_proj: r1(p.awayPts), model_margin: r2(p.margin), model_spread: r2(-p.margin),
        model_total: r1(p.total), possessions_proj: p.poss ? r1(p.poss) : null, home_win_prob: r4(normCdf(p.margin / s.sigma)),
      });
      if (sl) {
        const hp = sl.home_price ?? s.default_price, ap = sl.away_price ?? s.default_price;
        const e = evaluateSpread(p.margin, Number(sl.home_spread), s.sigma, hp, ap);
        Object.assign(row, {
          book: sl.book, book_home_spread: Number(sl.home_spread), book_home_price: hp, book_away_price: ap,
          edge: r2(e.edge), pick_team_id: e.side === 'home' ? g.home_id : g.away_id, pick_spread: e.spread,
          cover_prob: r4(e.coverProb), ev: r4(e.ev), is_play: e.edge >= s.edge_threshold,
        });
      }
      if (tl) {
        const op = tl.over_price ?? s.default_price, up = tl.under_price ?? s.default_price;
        const t = evaluateTotal(p.total, Number(tl.total), s.total_sigma, op, up);
        Object.assign(row, {
          total_book: tl.book, book_total: Number(tl.total), over_price: op, under_price: up,
          total_pick: t.side, total_edge: r2(t.edge), total_prob: r4(t.prob), total_ev: r4(t.ev), total_is_play: t.edge >= s.total_edge_threshold,
        });
      }
    }
    rows.push(row);
  }
  await upsertChunked('pro_predictions', rows, 'game_id');
  if (freeze.length) await db().from('pro_predictions').update({ frozen: true }).in('game_id', freeze);
  return { predictions: rows.length, withLines: rows.filter((r) => r.book_home_spread !== null || r.book_home_ml !== null).length, frozen: freeze.length, ratingsAsOf: asOf };
}

export async function gradePro(league: League) {
  const preds = await selectAll<any>((a, b) =>
    db().from('pro_predictions').select('game_id,pick_team_id,book_home_spread,total_pick,book_total,ml_pick').eq('league', league).is('actual_margin', null).lte('game_date', etDate()).range(a, b),
  );
  const games = new Map<number, any>();
  const ids = preds.map((p) => p.game_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await db().from('pro_games').select('id,home_id,home_score,away_score,completed').in('id', ids.slice(i, i + 200));
    for (const g of data ?? []) games.set(Number(g.id), g);
  }
  let graded = 0;
  for (const p of preds) {
    const g = games.get(Number(p.game_id));
    if (!g?.completed || g.home_score === null) continue;
    const margin = g.home_score - g.away_score, total = g.home_score + g.away_score;
    const upd: any = { actual_margin: margin, actual_total: total, frozen: true };
    if (p.pick_team_id && p.book_home_spread !== null) upd.ats_result = gradeSpread(margin, p.pick_team_id === g.home_id ? 'home' : 'away', Number(p.book_home_spread));
    if (p.total_pick && p.book_total !== null) upd.total_result = gradeTotal(total, p.total_pick, Number(p.book_total));
    if (p.ml_pick) upd.ml_result = gradeMoneyline(margin, p.ml_pick);
    await db().from('pro_predictions').update(upd).eq('game_id', p.game_id);
    graded++;
  }
  const bets = await selectAll<any>((a, b) =>
    db().from('pro_bets').select('id,team_id,line,price,stake,market,side,pro_games!inner(home_id,home_score,away_score,completed)').eq('league', league).is('result', null).eq('pro_games.completed', true).range(a, b),
  );
  for (const b of bets) {
    const g = b.pro_games;
    if (g.home_score === null) continue;
    const margin = (g.home_score - g.away_score) * (b.team_id === g.home_id ? 1 : -1);
    let result: 'win' | 'loss' | 'push';
    if (b.market === 'total') result = gradeTotal(g.home_score + g.away_score, b.side === 'under' ? 'under' : 'over', Number(b.line));
    else if (b.market === 'ml') result = gradeMoneyline(margin, 'home');
    else { const v = margin + Number(b.line); result = v > 0 ? 'win' : v < 0 ? 'loss' : 'push'; }
    await db().from('pro_bets').update({ result, profit: Math.round(betProfit(result, Number(b.stake), b.price) * 100) / 100 }).eq('id', b.id);
  }
  return { predictionsGraded: graded, betsGraded: bets.length };
}

export { fairPrice };
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
