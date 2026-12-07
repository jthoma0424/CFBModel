'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const SPORTS: { key: string; label: string; base: string }[] = [
  { key: 'cfb', label: '🏈 CFB', base: '' },
  { key: 'cbb', label: '🏀 CBB', base: '/cbb' },
  { key: 'nfl', label: '🏈 NFL', base: '/pro/nfl' },
  { key: 'nba', label: '🏀 NBA', base: '/pro/nba' },
  { key: 'nhl', label: '🏒 NHL', base: '/pro/nhl' },
];
const PAGES: [string, string][] = [['', 'Slate'], ['/rankings', 'Power Rankings'], ['/performance', 'Performance'], ['/bets', 'Bets'], ['/admin', 'Admin']];

export function Nav() {
  const path = usePathname() ?? '/';
  const cur = SPORTS.find((s) => s.base && (path === s.base || path.startsWith(`${s.base}/`))) ?? SPORTS[0];
  const active = (href: string) => (href === (cur.base || '/') ? path === href : path.startsWith(href));
  return (
    <>
      <div className="sport">
        {SPORTS.map((s) => <Link key={s.key} href={s.base || '/'} className={cur.key === s.key ? 'on' : ''}>{s.label}</Link>)}
      </div>
      <nav>
        {PAGES.map(([p, label]) => {
          const href = `${cur.base}${p}` || '/';
          return <Link key={href} href={href} className={active(href) ? 'here' : ''}>{label}</Link>;
        })}
      </nav>
    </>
  );
}
