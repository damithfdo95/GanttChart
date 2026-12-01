/**
 * ADF → plain text helpers for the JIRA import. The implementation lives in
 * `shared/jiraAdf.ts` (environment-pure) so the Worker's server-side Jira
 * connector flattens Cloud's ADF descriptions with exactly the same rules as
 * this browser client — re-exported here to keep the existing import paths.
 */
export * from '../../../shared/jiraAdf';
