import { config } from './config.ts';

// Single time source so tests can pin "now" and business-date logic is in company time.
let fixed: Date | null = null;
export const setNow = (d: Date | null) => { fixed = d; };
export const now = () => fixed ?? new Date();
export const iso = () => now().toISOString();

const fmtDate = new Intl.DateTimeFormat('en-CA', { timeZone: config.tz, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtTime = new Intl.DateTimeFormat('en-GB', { timeZone: config.tz, hour: '2-digit', minute: '2-digit', hour12: false });
export const today = () => fmtDate.format(now());
export const nowHM = () => fmtTime.format(now());

export const parseD = (s: string) => new Date(s + 'T00:00:00Z');
export const fmtD = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (s: string, n: number) => { const d = parseD(s); d.setUTCDate(d.getUTCDate() + n); return fmtD(d); };
export const dow = (s: string) => parseD(s).getUTCDay();
export const daysBetween = (a: string, b: string) => Math.round((parseD(b).getTime() - parseD(a).getTime()) / 86400000);
export const addMonths = (s: string, n: number) => { const d = parseD(s); d.setUTCMonth(d.getUTCMonth() + n); return fmtD(d); };
export const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fmtD(parseD(s)) === s;
export const isTime = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
