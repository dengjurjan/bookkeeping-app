// The accounting basis a report is asked for. The books are kept on the accrual basis; a few reports also have a cash basis (income
// statement, balance sheet, equity statement). Every other report refuses a request for the cash basis in plain words instead of
// answering on the accrual basis, so no figure can carry a cash-basis label that is really accrual (KP-8, MI-100).
import { ApiError } from './errors.ts';

/** What a report says when it has no cash basis, in plain language. */
const REASON: Record<string, string> = {
  'trial balance': 'It lists the ledger as posted, and the ledger is kept on the accrual basis.',
  'cash flow statement': 'A cash-basis version has not been built.',
  'sales tax summary': 'It counts tax when a document is posted. When sales tax is due on a cash basis depends on the tax rules that apply to you, which this program does not decide.',
  'receivables aging': 'It shows what customers owe today, so it has no cash basis.',
  'payables aging': 'It shows what is owed to vendors today, so it has no cash basis.',
  'dashboard': 'Its figures come from the books as posted.',
  'general ledger': 'The ledger is kept on the accrual basis.',
};

/** Passes when the basis is left out or is accrual. Refuses the cash basis, and anything that is not a basis at all. */
export function accrualOnly(basis: unknown, report: string): void {
  if (basis === undefined || basis === null || basis === 'accrual') return;
  if (basis === 'cash')
    throw new ApiError(422, 'validation_failed', `The ${report} is on the accrual basis only. ${REASON[report] ?? ''} Choose the accrual basis for this report.`.replace(/ +/g, ' '),
      [{ path: 'basis', message: 'This report is available on the accrual basis only' }]);
  throw new ApiError(422, 'validation_failed', 'The basis must be accrual or cash', [{ path: 'basis', message: 'Must be accrual or cash' }]);
}
