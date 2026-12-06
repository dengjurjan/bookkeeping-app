// What a shipped build must satisfy. Development builds may be unsigned; a release may not.
export function checkBuild({ release, signing, updateUrl }) {
  const problems = [];
  if (updateUrl) {
    let ok = false;
    try { ok = new URL(updateUrl).protocol === 'https:'; } catch { /* not a URL */ }
    if (!ok) problems.push('BOOKS_UPDATE_URL must be an https address: updates fetched over plain http can be replaced on the way.');
  }
  if (release && !signing) problems.push('A release build must be signed (set CSC_NAME, or CSC_LINK and CSC_KEY_PASSWORD) and notarised. Use desktop:dist or desktop:pack for an unsigned development build.');
  if (release && !updateUrl) problems.push('A release build needs BOOKS_UPDATE_URL (https) so installed copies can be updated.');
  return problems;
}
