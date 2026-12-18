/* Small helpers shared by the Excel downloads and uploads (joining set-up, training): safe writing, safe reading, date parsing.
   Reading never evaluates anything: a cell that holds a formula comes back flagged, with no value. */
import type ExcelJS from 'exceljs';
import { isDate } from './clock.ts';

/** Text written into a cell can never start a spreadsheet formula. */
export const safeCell = (v: unknown) => { const t = v == null ? '' : String(v); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; };
/** Undoes the apostrophe added by safeCell, so a download re-uploads unchanged. */
export const unsafeBack = (t: string) => (/^'[=+\-@\t\r]/.test(t) ? t.slice(1) : t);
export const asDate = (d: string) => new Date(`${d}T00:00:00Z`);

export type Cellv = { v: unknown; formula: boolean };
export const rawOf = (c: ExcelJS.Cell): Cellv => {
  const v: any = c.value; if (v == null) return { v: null, formula: false };
  if (typeof v === 'object' && !(v instanceof Date)) {
    if ('formula' in v || 'sharedFormula' in v || 'error' in v) return { v: null, formula: true };
    if ('richText' in v) return { v: v.richText.map((r: any) => r.text).join(''), formula: false };
    if ('text' in v) return { v: String(v.text), formula: false };
  }
  return { v, formula: false };
};
export const textOf = (r: Cellv): string => (r.v == null ? '' : r.v instanceof Date ? r.v.toISOString().slice(0, 10) : unsafeBack(String(r.v).replace(/\r/g, '').trim()));

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A real Excel date, an Excel serial number, dd-mmm-yyyy text, yyyy-mm-dd or dd/mm/yyyy; null when it is none of these. */
export function parseDate(v: unknown): string | null {
  let out: string | null = null;
  if (v instanceof Date) out = v.toISOString().slice(0, 10);
  else if (typeof v === 'number') { if (v > 20000 && v < 80000) out = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10); }
  else if (typeof v === 'string') {
    const t = v.trim(); let m: RegExpExecArray | null;
    if ((m = /^(\d{1,2})[-\s/.]([A-Za-z]{3})[A-Za-z]*[-\s/.](\d{4})$/.exec(t)) && MONTHS.includes(m[2].toLowerCase())) out = `${m[3]}-${String(MONTHS.indexOf(m[2].toLowerCase()) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(t)) out = t;
    else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t))) out = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return out && isDate(out) ? out : null;
}
/** A date cell value as parse input: real dates and serial numbers as they are, everything else as text. */
export const dateInput = (c: Cellv): unknown => (c.v instanceof Date || typeof c.v === 'number' ? c.v : textOf(c));
