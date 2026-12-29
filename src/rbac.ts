import type { Role, User } from './types.ts';
import { get } from './db.ts';

// Least-privilege role → permission map (A.5.15, A.5.18, A.8.2, A.8.3). Row-level scoping (own record / direct reports) is enforced in routes.
const EMPLOYEE = [
  'dir.view', 'org.view', 'profile.self', 'leave.apply', 'attendance.self', 'appraisal.self', 'policy.view', 'training.self', 'skills.self',
  'incident.report', 'tasks.own', 'holiday.view', 'isms.docs.view',
];
const MANAGER = [...EMPLOYEE, 'leave.approve', 'attendance.approve', 'appraisal.review', 'skills.assess', 'team.view', 'training.team', 'clients.view', 'ops.view', 'ops.manage'];
const HR = [...MANAGER,
  'employee.manage', 'employee.view_personal', 'leave.admin', 'holiday.manage', 'attendance.admin', 'onboarding.manage', 'appraisal.admin',
  'policy.manage', 'training.manage', 'skills.admin', 'isms.manage', 'audit.view', 'access.review', 'retention.manage', 'jml.manage', 'report.export', 'hrops.manage',
];
export const PERMS: Record<Role, ReadonlySet<string>> = { employee: new Set(EMPLOYEE), manager: new Set(MANAGER), hr: new Set(HR) };
export const can = (u: User | undefined, perm: string) => !!u && PERMS[u.role].has(perm);
export const isHR = (u?: User) => u?.role === 'hr';
export const directReports = (managerId: number) => get<{ n: number }>('SELECT COUNT(*) n FROM employees WHERE manager_id = ? AND status != \'left\'', managerId)!.n;
export const isManagerOf = (u: User, empId: number) => !!get('SELECT 1 FROM employees WHERE id = ? AND manager_id = ?', empId, u.id);
export const canSeePersonal = (u: User, empId: number) => u.id === empId || can(u, 'employee.view_personal');
/** Classification gate for documents: Confidential/Restricted visible to HR only. */
export const canReadClass = (u: User, cls: string) => cls === 'Public' || cls === 'Internal' || isHR(u);
