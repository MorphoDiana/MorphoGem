import {digest} from './master-schema.mjs';

// Audit text may contain coordinates, changing measurements and proposed
// fixes. None of these identify the defect. New reviews name the affected
// feature and failure in the issue. Keep older reviews usable without
// treating every defect in a broad area (e.g. orientation) as identical.
function problem({issue,area}) {
  const text=typeof issue==='string'?issue.slice(0,480).normalize('NFKC').toLowerCase():'';
  const tag=text.match(/\[problem\s+([a-z0-9]+(?:-[a-z0-9]+){1,7})\]/);
  // A missing assembly can be classified as silhouette in one review
  // and alignment in the next. The specific tagged defect takes priority.
  if (tag && tag[1].length<=80) return ['problem',tag[1]];
  const description=text.replace(/^\s*\[(?:front|back|left|right|top|bottom)\]/,'')
    .replace(/\[box\s+[^\]]*\]/g,' ')
    .replace(/\d+(?:\.\d+)?\s*%/g,' ')
    .replace(/\b(?:a|an|the|is|are|was|were|still|remains?|again|now|appears?)\b/g,' ')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  return [area??'',description];
}

export function viewIssueKeys(repairs,roles) {
  const keys=new Set();
  for (const row of repairs??[]) {
    if (!row || !roles.includes(row.role)) continue;
    // Only derived identifiers go into the scheduler's progress history.
    // Group duplicate reports within one independent review.
    keys.add(row.role+':'+digest(problem(row)));
  }
  return [...keys].sort();
}
