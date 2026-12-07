'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { db } from '@/lib/supabase';
import { normalizeName } from '@/lib/names';
import { JOBS, JobName, runJob } from '@/lib/pipeline';
import { importProManual, isLeague, proCurrentSeason, type League } from '@/lib/pro/ingest';
import { buildProPredictions } from '@/lib/pro/model';

const lg = (form: FormData): League => {
  const l = String(form.get('league'));
  if (!isLeague(l)) throw new Error('bad league');
  return l;
};

export async function runProJobAction(form: FormData) {
  const league = lg(form);
  const job = String(form.get('job')) as JobName;
  if (!JOBS.includes(job) || !job.startsWith(`${league}_`)) throw new Error('bad job');
  const r: any = await runJob(job);
  revalidatePath(`/pro/${league}`, 'layout');
  redirect(`/pro/${league}/admin?ran=${job}&ok=${r?.ok ? 1 : 0}`);
}

export async function saveProSettings(form: FormData) {
  const league = lg(form);
  const upd: Record<string, any> = { updated_at: new Date().toISOString() };
  for (const k of ['hfa', 'sigma', 'edge_threshold', 'total_sigma', 'total_edge_threshold', 'prior_weight', 'score_cap', 'tempo_prior_games', 'b2b_penalty', 'ml_ev_threshold', 'total_ev_threshold', 'default_price']) {
    if (form.has(k) && String(form.get(k)).trim() !== '') upd[k] = Number(form.get(k));
  }
  const res = await db().from('pro_settings').update(upd).eq('league', league);
  if (res.error) redirect(`/pro/${league}/admin?error=${encodeURIComponent('Settings not saved: ' + res.error.message)}`);
  await buildProPredictions(league, await proCurrentSeason(league));
  revalidatePath(`/pro/${league}`, 'layout');
  redirect(`/pro/${league}/admin?saved=settings and re-flagged upcoming games`);
}

export async function saveProSources(form: FormData) {
  const league = lg(form);
  for (const key of form.getAll('key').map(String)) {
    const res = await db().from('pro_sources').update({
      weight: Number(form.get(`weight_${key}`)), scale: Number(form.get(`scale_${key}`) || 1), enabled: form.get(`enabled_${key}`) === 'on',
    }).eq('league', league).eq('key', key);
    if (res.error) redirect(`/pro/${league}/admin?error=${encodeURIComponent('Sources not saved: ' + res.error.message)}`);
  }
  await runJob(`${league}_model` as JobName);
  revalidatePath(`/pro/${league}`, 'layout');
  redirect(`/pro/${league}/admin?saved=sources and rebuilt ratings`);
}

export async function mapProAlias(form: FormData) {
  const league = lg(form);
  const raw = String(form.get('raw_name')), source = String(form.get('source')), teamId = Number(form.get('team_id'));
  if (!teamId) redirect(`/pro/${league}/admin`);
  await db().from('pro_aliases').upsert({ league, alias: normalizeName(raw), team_id: teamId, source: 'manual' }, { onConflict: 'league,alias' });
  await db().from('pro_unmatched').update({ resolved: true }).eq('league', league).eq('source', source).eq('raw_name', raw);
  redirect(`/pro/${league}/admin?saved=name`);
}

export async function ignoreProAlias(form: FormData) {
  const league = lg(form);
  await db().from('pro_unmatched').update({ resolved: true }).eq('league', league).eq('source', String(form.get('source'))).eq('raw_name', String(form.get('raw_name')));
  redirect(`/pro/${league}/admin`);
}

export async function importProRatings(form: FormData) {
  const league = lg(form);
  const r = await importProManual(league, await proCurrentSeason(league), String(form.get('csv') ?? ''));
  await db().from('job_runs').insert({ job: `${league}_import`, status: 'ok', finished_at: new Date().toISOString(), detail: r });
  redirect(`/pro/${league}/admin?saved=import (${r.imported} teams${r.unmatched.length ? `, ${r.unmatched.length} names not matched` : ''})`);
}

export async function addProBet(form: FormData) {
  const league = lg(form);
  const m = String(form.get('market'));
  const market = m === 'total' ? 'total' : m === 'ml' ? 'ml' : 'spread';
  await db().from('pro_bets').insert({
    league, game_id: Number(form.get('game_id')), market,
    side: market === 'total' ? (form.get('side') === 'under' ? 'under' : 'over') : null,
    team_id: market === 'total' ? null : Number(form.get('team_id')),
    line: market === 'ml' ? null : Number(form.get('line')), price: Number(form.get('price') || -110), stake: Number(form.get('stake') || 1),
    book: String(form.get('book') || 'draftkings'), notes: String(form.get('notes') || '') || null,
  });
  redirect(`/pro/${league}/bets`);
}

export async function deleteProBet(form: FormData) {
  const league = lg(form);
  await db().from('pro_bets').delete().eq('id', Number(form.get('id')));
  revalidatePath(`/pro/${league}/bets`);
}
