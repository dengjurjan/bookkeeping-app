// The name of the folder a new company gets, shared by the engine (which makes it) and the screens (which show the path before it is made).
// It keeps the company's name readable (spaces, capitals, accents) and removes only what some operating system refuses in a folder name.

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
/** Folders the program itself keeps in its main folder; a company must never take one of these names there. */
export const PROGRAM_FOLDERS = ['backups', 'checkpoints', 'private'];

export function companyFolderName(name: string, inProgramFolder = false): string {
  let n = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '') // no leading dots (hidden folder) and no trailing dot or space (Windows drops them)
    .slice(0, 80)
    .trim();
  if (!n) n = 'Company';
  if (WINDOWS_RESERVED.test(n.split('.')[0])) n = `${n} company`;
  if (inProgramFolder && PROGRAM_FOLDERS.includes(n.toLowerCase())) n = `${n} company`;
  return n;
}
