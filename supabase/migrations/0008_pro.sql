-- =====================================================================
-- NFL, NBA and NHL models. One set of tables shared by the three leagues
-- (every row carries league = 'nfl' | 'nba' | 'nhl'). Run once in the
-- Supabase SQL Editor. Safe to run more than once.
-- =====================================================================

create table if not exists pro_teams (
  league        text not null,
  id            integer not null,              -- ESPN team id
  name          text not null,                 -- "Kansas City Chiefs"
  abbreviation  text,
  location      text,
  nickname      text,                          -- "Chiefs"
  logo          text,
  updated_at    timestamptz default now(),
  primary key (league, id)
);

create table if not exists pro_aliases (
  league   text not null,
  alias    text not null,                      -- normalized spelling
  team_id  integer not null,
  source   text,
  primary key (league, alias)
);

create table if not exists pro_unmatched (
  league     text not null,
  source     text not null,
  raw_name   text not null,
  last_seen  timestamptz default now(),
  resolved   boolean default false,
  primary key (league, source, raw_name)
);

create table if not exists pro_games (
  id            bigint primary key,            -- ESPN event id
  league        text not null,
  season        integer not null,              -- ESPN season label (NBA/NHL 2026-27 = 2027, NFL 2026 = 2026)
  season_type   integer,                       -- 2 regular, 3 postseason
  week          integer,                       -- NFL only
  start_date    timestamptz,
  game_date     date,                          -- Eastern time
  neutral_site  boolean default false,
  home_id       integer not null,
  away_id       integer not null,
  home_score    integer,
  away_score    integer,
  status        text,
  completed     boolean default false,
  went_ot       boolean default false,
  went_so       boolean default false,         -- NHL shootout
  updated_at    timestamptz default now()
);
create index if not exists pro_games_lookup on pro_games(league, game_date);
create index if not exists pro_games_season on pro_games(league, season);

-- NBA box-score possessions
create table if not exists pro_game_stats (
  game_id     bigint primary key references pro_games(id) on delete cascade,
  home_poss   numeric,
  away_poss   numeric,
  possessions numeric,
  raw         jsonb,
  fetched_at  timestamptz default now()
);

create table if not exists pro_sources (
  league   text not null,
  key      text not null,
  name     text not null,
  scale    numeric not null default 1,
  weight   numeric not null default 1,
  enabled  boolean not null default true,
  notes    text,
  primary key (league, key)
);

create table if not exists pro_source_ratings (
  league     text not null,
  season     integer not null,
  as_of      date not null,
  source     text not null,
  team_id    integer not null,
  rating     numeric,                          -- per game (points, or goals for NHL)
  offense    numeric,                          -- scored per game (if the source has it)
  defense    numeric,                          -- allowed per game (higher = worse)
  raw        jsonb,
  fetched_at timestamptz default now(),
  primary key (league, season, as_of, source, team_id)
);

create table if not exists pro_ratings (
  league      text not null,
  season      integer not null,
  as_of       date not null,
  team_id     integer not null,
  rating      numeric,                         -- NFL pts/game, NBA pts per 100 poss., NHL goals/game vs. average
  offense     numeric,
  defense     numeric,
  tempo       numeric,                         -- NBA possessions per game
  rank        integer,
  components  jsonb,
  computed_at timestamptz default now(),
  primary key (league, season, as_of, team_id)
);

create table if not exists pro_odds_lines (
  id          bigserial primary key,
  league      text not null,
  game_id     bigint not null references pro_games(id) on delete cascade,
  book        text not null,
  captured_at timestamptz not null default now(),
  home_spread numeric, home_price integer, away_spread numeric, away_price integer,
  total numeric, over_price integer, under_price integer,
  home_ml integer, away_ml integer
);
create index if not exists pro_odds_game on pro_odds_lines(game_id, captured_at desc);

create table if not exists pro_predictions (
  game_id          bigint primary key references pro_games(id) on delete cascade,
  league           text not null,
  season           integer not null,
  game_date        date,
  home_rating      numeric, away_rating numeric,
  rest_home        integer, rest_away integer,           -- days since last game
  model_margin     numeric, model_spread numeric, home_win_prob numeric,
  home_points_proj numeric, away_points_proj numeric, model_total numeric, possessions_proj numeric,
  -- spread / puck line
  book text, book_home_spread numeric, book_home_price integer, book_away_price integer,
  edge numeric, pick_team_id integer, pick_spread numeric, cover_prob numeric, ev numeric, is_play boolean default false,
  -- moneyline
  book_home_ml integer, book_away_ml integer, ml_pick text, ml_prob numeric, ml_fair numeric, ml_edge numeric, ml_ev numeric, ml_is_play boolean default false,
  -- total
  total_book text, book_total numeric, over_price integer, under_price integer,
  total_pick text, total_edge numeric, total_prob numeric, total_ev numeric, total_is_play boolean default false,
  adj_home numeric default 0, adj_away numeric default 0, adj_note text,
  frozen boolean default false,
  actual_margin integer, actual_total integer,
  ats_result text, total_result text, ml_result text,
  updated_at timestamptz default now()
);
create index if not exists pro_predictions_lookup on pro_predictions(league, game_date);

create table if not exists pro_settings (
  league               text primary key,
  hfa                  numeric not null,       -- home edge (points; goals for NHL)
  sigma                numeric not null,       -- SD of margin around the projection
  edge_threshold       numeric not null,       -- spread play threshold (points)
  total_sigma          numeric not null,
  total_edge_threshold numeric not null,       -- totals play threshold (points)
  prior_weight         numeric not null,       -- games of shrinkage toward the outside ratings
  score_cap            numeric not null,       -- cap on one team's score vs. average in the in-house fit
  tempo_prior_games    numeric not null default 5,
  b2b_penalty          numeric not null default 0,   -- rating hit for playing on consecutive days
  ml_ev_threshold      numeric not null default 0.04, -- NHL moneyline play: min expected value per unit
  total_ev_threshold   numeric not null default 0.05, -- NHL totals play: min expected value per unit
  default_price        integer not null default -110,
  updated_at           timestamptz default now()
);

create table if not exists pro_bets (
  id         bigserial primary key,
  league     text not null,
  game_id    bigint not null references pro_games(id) on delete cascade,
  market     text not null default 'spread',   -- spread | total | ml
  team_id    integer,
  side       text,                              -- over | under for totals
  line       numeric,
  price      integer not null default -110,
  stake      numeric not null default 1,
  book       text default 'draftkings',
  notes      text,
  result     text,
  profit     numeric,
  placed_at  timestamptz default now()
);

alter table pro_teams enable row level security;
alter table pro_aliases enable row level security;
alter table pro_unmatched enable row level security;
alter table pro_games enable row level security;
alter table pro_game_stats enable row level security;
alter table pro_sources enable row level security;
alter table pro_source_ratings enable row level security;
alter table pro_ratings enable row level security;
alter table pro_odds_lines enable row level security;
alter table pro_predictions enable row level security;
alter table pro_settings enable row level security;
alter table pro_bets enable row level security;

insert into pro_settings (league, hfa, sigma, edge_threshold, total_sigma, total_edge_threshold, prior_weight, score_cap, tempo_prior_games, b2b_penalty, ml_ev_threshold, total_ev_threshold) values
  ('nfl', 1.5, 13.0, 3.0, 10.5, 3.0, 3, 24, 0, 0,    0.05, 0.05),
  ('nba', 2.4, 12.0, 3.0, 16.0, 4.0, 5, 30, 5, 1.5,  0.05, 0.05),
  ('nhl', 0.2, 1.8,  9.0, 1.8,  9.0, 8, 3,  0, 0.15, 0.04, 0.05)
on conflict (league) do nothing;

insert into pro_sources (league, key, name, scale, weight, notes) values
  ('nfl', 'inhouse',   'In-house scoring model', 1, 1,   'Opponent-adjusted points scored/allowed from this season''s games'),
  ('nfl', 'fpi',       'ESPN FPI',               1, 1,   'Points better than an average team, neutral field'),
  ('nfl', 'sagarin',   'Sagarin Predictor',      1, 1,   'Points; scraped text page'),
  ('nfl', 'manual',    'Manual / CSV import',    1, 0,   'Paste "Team, Rating" rows on the NFL Admin page'),
  ('nba', 'inhouse',   'In-house efficiency',    1, 1,   'Opponent-adjusted points per 100 possessions from box scores'),
  ('nba', 'bpi',       'ESPN BPI',               1, 1,   'Points better than an average team per game (offense + defense)'),
  ('nba', 'sagarin',   'Sagarin Predictor',      1, 1,   'Points; scraped text page'),
  ('nba', 'manual',    'Manual / CSV import',    1, 0,   'Paste "Team, Rating" rows on the NBA Admin page'),
  ('nhl', 'inhouse',   'In-house goals model',   1, 1,   'Opponent-adjusted goals for/against (shootout goals removed)'),
  ('nhl', 'moneypuck', 'MoneyPuck expected goals', 1, 1.5, 'Score- and venue-adjusted xG for/against per game'),
  ('nhl', 'sagarin',   'Sagarin Predictor',      1, 1,   'Goals; scraped text page'),
  ('nhl', 'manual',    'Manual / CSV import',    1, 0,   'Paste "Team, Rating" rows (goals per game) on the NHL Admin page')
on conflict (league, key) do nothing;
