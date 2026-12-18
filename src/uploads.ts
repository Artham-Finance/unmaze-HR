import multer from 'multer';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { config } from './config.ts';
import { audit } from './audit.ts';

// Upload hardening (A.8.7, A.8.26): size cap, extension allow-list, magic-byte check, never served inline.
const ALLOWED: Record<string, (b: Buffer) => boolean> = {
  '.pdf': (b) => b.subarray(0, 5).toString() === '%PDF-',
  '.docx': (b) => b[0] === 0x50 && b[1] === 0x4b, '.xlsx': (b) => b[0] === 0x50 && b[1] === 0x4b,
  '.png': (b) => b[0] === 0x89 && b.subarray(1, 4).toString() === 'PNG',
  '.jpg': (b) => b[0] === 0xff && b[1] === 0xd8, '.jpeg': (b) => b[0] === 0xff && b[1] === 0xd8,
  '.txt': (b) => !b.includes(0), '.md': (b) => !b.includes(0),
};
export const allowedExtensions = Object.keys(ALLOWED).join(', ');
export function validateUpload(f: Express.Multer.File | undefined): string | null {
  if (!f) return null;
  const ext = path.extname(f.originalname).toLowerCase();
  if (!ALLOWED[ext]) return `File type ${ext || '(none)'} is not allowed. Allowed: ${allowedExtensions}.`;
  if (!ALLOWED[ext](f.buffer)) return 'File content does not match its extension.';
  return null;
}
export const safeName = (n: string) => path.basename(n).replace(/[^\w.\- ]/g, '_').slice(0, 120);
const mem = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1, fields: 40 } }).single('file');

/** Parses multipart bodies for signed-in users only; must run before the CSRF check. */
export function multipart(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'POST' || !req.is('multipart/form-data')) return next();
  if (!req.user) return res.status(401).send('Sign in required');
  mem(req, res, (err) => {
    if (err) { audit(req, 'upload.rejected', 'route', req.path, String(err.code ?? err.message)); return res.status(413).send('Upload rejected: file too large or malformed (max 10 MB).'); }
    next();
  });
}
