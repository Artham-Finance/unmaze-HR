import type { Row } from './db.ts';
export type Role = 'employee' | 'manager' | 'hr';
export type User = Row & { id: number; role: Role; first_name: string; last_name: string; email: string };
export interface Sess { id_hash: string; csrf: string; mfa_ok: number; employee_id: number; flash: string | null; created_at: string }
declare global {
  namespace Express {
    interface Request { user?: User; sess?: Sess; }
  }
}
