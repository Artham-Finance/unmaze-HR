import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { config, tlsEnabled, secureCookies } from './config.ts';
import { loadSession, csrfGuard, requireLogin, authRouter } from './auth.ts';
import { multipart } from './uploads.ts';
import { fail, render, notFound } from './http.ts';
import { html } from './views.ts';
import { dashboardRouter } from './routes/dashboard.ts';
import { directoryRouter } from './routes/directory.ts';
import { leaveRouter } from './routes/leave.ts';
import { attendanceRouter } from './routes/attendance.ts';
import { onboardingRouter } from './routes/onboarding.ts';
import { appraisalRouter } from './routes/appraisal.ts';
import { policiesRouter } from './routes/policies.ts';
import { trainingRouter } from './routes/training.ts';
import { hropsRouter } from './routes/hrops.ts';
import { emailImportRouter } from './routes/emailimport.ts';
import { employeeImportRouter } from './routes/employeeimport.ts';
import { bgvRouter } from './routes/bgv.ts';
import { setupRouter } from './routes/setupsheets.ts';
import { setupBulkRouter } from './routes/setupbulk.ts';
import { trainingBulkRouter } from './routes/trainingbulk.ts';
import { orgVersionsRouter } from './routes/orgversions.ts';
import { skillsRouter } from './routes/skills.ts';
import { ismsRouter } from './routes/isms.ts';
import { teamMeetingRouter } from './routes/teammeeting.ts';
import { opsRouter } from './routes/ops.ts';
import { accessBulkRouter } from './routes/accessbulk.ts';
import { opsClientsRouter } from './routes/opsclients.ts';
import { opsChecklistRouter } from './routes/opschecklists.ts';
import { ismsOpsRouter } from './routes/isms-ops.ts';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  // Security headers (A.8.9 secure configuration, A.8.26)
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cache-Control': 'no-store',
    });
    if (tlsEnabled || secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.use('/static', express.static(path.resolve(import.meta.dirname, '..', 'public'), { setHeaders: (r) => r.set('Cache-Control', 'no-cache') }));
  app.get('/healthz', (_req, res) => { res.type('text').send('ok'); });
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use(loadSession);
  app.use(multipart);
  app.use(csrfGuard);
  app.use(requireLogin);

  app.use(authRouter);
  app.use(dashboardRouter);
  app.use(employeeImportRouter);
  app.use(bgvRouter);
  app.use(setupBulkRouter);
  app.use(trainingBulkRouter); // /training/export.xlsx and /training/import before the /training/:id routes
  app.use(setupRouter);
  app.use(emailImportRouter); // name / work-email editor; before directoryRouter
  app.use(directoryRouter);
  app.use(leaveRouter);
  app.use(attendanceRouter);
  app.use(onboardingRouter);
  app.use(appraisalRouter);
  app.use(policiesRouter);
  app.use(orgVersionsRouter);
  app.use(hropsRouter); // before trainingRouter: /training/feedback must win over /training/:id
  app.use(trainingRouter);
  app.use(skillsRouter);
  app.use(opsClientsRouter);
  app.use(opsChecklistRouter);
  app.use(teamMeetingRouter);
  app.use(accessBulkRouter); // /ops/access/import before the /ops/access/:id routes
  app.use(opsRouter);
  app.use(ismsRouter);
  app.use(ismsOpsRouter);

  app.use((req, res) => notFound(req, res));
  app.use((e: unknown, req: Request, res: Response, _next: NextFunction) => fail(req, res, e));
  void render; void html;
  return app;
}
