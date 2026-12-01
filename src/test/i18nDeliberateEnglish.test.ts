import { describe, expect, it } from 'vitest';
import { en, ja } from '../i18n/dictionaries';

/**
 * Identical en/ja values are DELIBERATE for a fixed set of keys: brand and
 * product names (JIRA, TestRail, TestPulse, SV), file-format labels
 * (CSV/XLSX/JSON/JQL), URL examples, punctuation-only placeholders, and the
 * QA team's working vocabulary (Pass/Fail/Blocked count columns; TestRail
 * result terms such as TestRun/Passed/Retest/Device — used verbatim inside
 * translated sentences elsewhere). Any NEW identical value is a missing
 * translation: translate it, or extend the pattern below consciously.
 */
const DELIBERATE_SAME =
  /^(?:nav\.jira|dailyReport\.jiraSection|support\.row\.(?:jira|testrail)|buttons\.export(?:Csv|Json|Xlsx)|ref\.[^.]+|tickets\.(?:url|notSet)|performance\.sourceUnknown|shared\.role\.admin|tenancy\.(?:role\.(?:admin|sv)|badge|modeShort\.web)|landing\.title|(?:jira|testrail)\.baseUrlPlaceholder|exec\.(?:testrailLinkPlaceholder|source\.testrail)|jira\.import\.jql|tm\.testrailImport\.planUrlPlaceholder|tm\.analysis\.(?:col\.(?:testRun|testedBy|test|case|status|comment)|status\.(?:passed|failed|retest|blocked|na|untested)|issue\.(?:untested|device|retest|na))|tm\.history\.sourceTestrail|mt\.(?:sum|col)\.(?:pass|fail|blocked(?:Cases)?))$/;

describe('identical en/ja values are deliberate', () => {
  it('every untranslated key matches the deliberate-English allowlist', () => {
    const offenders = (Object.keys(en) as (keyof typeof en)[]).filter(
      (k) => en[k] === ja[k] && !DELIBERATE_SAME.test(k),
    );
    expect(offenders).toEqual([]);
  });
});
