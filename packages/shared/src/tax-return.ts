// A tax return file (PLAN.md MI-68). It is a company-format file with kind 'return': the same users, roles, audit trail, password,
// lock and backups as any company file, holding one return for one tax year instead of books.
import { z } from 'zod';
import { cleanText } from './schemas.ts';

export const FILING_STATUSES = [
  { key: 'single', label: 'Single', joint: false },
  { key: 'mfj', label: 'Married filing jointly', joint: true },
  { key: 'mfs', label: 'Married filing separately', joint: true },
  { key: 'hoh', label: 'Head of household', joint: false },
  { key: 'qss', label: 'Qualifying surviving spouse', joint: false },
] as const;
export type FilingStatus = (typeof FILING_STATUSES)[number]['key'];
/** Statuses where a spouse is named on the return. */
export const hasSpouse = (s: string | null | undefined): boolean => FILING_STATUSES.some((f) => f.key === s && f.joint);

const name = z.string().transform(cleanText).pipe(z.string().min(1, 'Required').max(120, 'At most 120 characters'));
export const taxYearField = z.number().int().min(1990, 'Give the tax year, for example 2025').max(2200, 'Give the tax year, for example 2025');

export const filingStatusInput = z.object({ filingStatus: z.enum(['single', 'mfj', 'mfs', 'hoh', 'qss']) });
export const filerInput = z.object({ role: z.enum(['taxpayer', 'spouse']), name });
export const linkCompanyInput = z.object({
  file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.books$/, 'Not a valid company file name'),
  role: z.enum(['taxpayer', 'spouse']),
});
export const unlinkCompanyInput = z.object({ file: linkCompanyInput.shape.file });
/** Facts are keyed like taxapp's: lower case words, digits, dots and underscores ("w2.0.box1", "taxpayer.dob"). */
export const factKey = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/, 'Lower case words, digits, dots and underscores').max(80);
export const setFactInput = z.object({
  key: factKey,
  value: z.string().transform(cleanText).pipe(z.string().min(1, 'Required').max(500, 'At most 500 characters')),
  note: z.string().transform(cleanText).pipe(z.string().max(300, 'At most 300 characters')).default(''),
});
export const removeFactInput = z.object({ key: factKey });

export const confirmFactsInput = z.object({ keys: z.array(factKey).min(1).max(500) });

/** Setting a blocker aside needs the person's own reason (at least 10 characters): it is kept and shown in every report. */
export const setAsideBlockerInput = z.object({
  id: z.string().uuid(),
  reason: z.string().transform(cleanText).pipe(z.string().min(10, 'Say why in at least 10 characters').max(300, 'At most 300 characters')),
});

/** A what-if (never saved): facts to try over the confirmed ones, and optionally another filing status. */
export const scenarioInput = z.object({
  changes: z.array(z.object({ key: factKey, value: z.string().transform(cleanText).pipe(z.string().min(1, 'Required').max(500)) })).max(40).default([]),
  filingStatus: z.enum(['single', 'mfj', 'mfs', 'hoh', 'qss']).optional(),
});
