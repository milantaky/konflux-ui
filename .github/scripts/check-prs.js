/**
 * PR Report Script
 *
 * This script analyzes open pull requests in the konflux-ui repository and generates
 * a comprehensive Slack report to help teams track PR health and identify bottlenecks.
 *
 * CATEGORIZATION LOGIC:
 *
 * 1. **Open 1–2 weeks** (warning):
 *    - Non-draft PRs open more than 1 week and less than 2 weeks
 *
 * 2. **Needs Review** (siren):
 *    - Non-draft PRs open more than 2 weeks and less than 2 months
 *
 * 3. **Requested Reviews**:
 *    - Grouped by reviewer with an outstanding review request
 *    - GitHub removes someone from requested_reviewers once they submit a review
 *    - Only includes non-stale PRs (open less than 2 months)
 *
 * 4. **Waiting Merge (Approved)**:
 *    - PR has 2 or more approvals
 *    - Not yet merged
 *
 * 5. **Stale**: Open non-draft PRs created more than 2 months ago (60+ days)
 *
 * 6. **Drafts**: Work-in-progress PRs marked as draft
 *
 * BOT HANDLING:
 * - red-hat-konflux[bot] PRs are excluded from the report entirely
 * - fullsend-ai-coder[bot] PRs are treated like regular (human) authors
 * - Bot activity (codecov, dependabot, github-actions, etc.) is excluded from
 *   approval / activity calculations
 *
 * SLACK FORMATTING:
 * - Open > 1 week, Needs Review, and Stale: label + count with a GitHub filter link
 *   (no per-person list).
 * - Requested Reviews: header count + per-person lines (nickname, optional (N) when
 *   N>1, linked #NNNN). People with 0 PRs are omitted; sorted by most PRs first.
 * - Drafts use a compact count + owners filter-link line.
 *
 * OUTPUT MODES:
 * - Production: Sends formatted report to Slack webhook
 * - TEST_MODE: Logs report to console for validation
 *
 * ENVIRONMENT VARIABLES:
 * - GITHUB_TOKEN: Required - GitHub API authentication token
 * - PR_REPORT_SLACK_WEBHOOK_URL: Required (unless TEST_MODE) - cwf-cue Slack incoming webhook URL
 * - TEST_MODE: Optional - Set to 'true' to log output instead of sending to Slack
 */

import { Octokit } from '@octokit/rest';
import dayjs from 'dayjs';

// ----- Configuration -----

/** Repository configuration */
const REPO_OWNER = 'konflux-ci';
const REPO_NAME = 'konflux-ui';

/** Age thresholds (days) */
const ONE_WEEK_DAYS = 7;
const TWO_WEEKS_DAYS = 14;
const ONE_MONTH_DAYS = 30;
const TWO_MONTHS_DAYS = 60;

/** Environment variables */
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const PR_REPORT_SLACK_WEBHOOK_URL = process.env.PR_REPORT_SLACK_WEBHOOK_URL; // Slack webhook for cwf-cue notifications
const TEST_MODE = process.env.TEST_MODE === 'true';

/** Validate required environment variables */
if (!GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not set');
if (!TEST_MODE && !PR_REPORT_SLACK_WEBHOOK_URL)
  throw new Error('Set the PR_REPORT_SLACK_WEBHOOK_URL or TEST_MODE=true.');

/** Initialize GitHub API client */
const octokit = new Octokit({ auth: GITHUB_TOKEN });

// ----- Utility Functions -----

/**
 * Returns the correct singular or plural form of "PR" based on count.
 *
 * @param {number} count - Number of PRs
 * @returns {string} "PR" if count is 1, "PRs" otherwise
 */
const prLabel = (count) => (count === 1 ? 'PR' : 'PRs');

/**
 * Builds a Slack mrkdwn link for a PR number.
 *
 * @param {number} number - PR number
 * @returns {string} Slack link like `<url|#123>`
 */
const prSlackLink = (number) =>
  `<https://github.com/${REPO_OWNER}/${REPO_NAME}/pull/${number}|#${number}>`;

/**
 * Groups items by `author` (the person shown on the line — PR author or reviewer),
 * sorts each person's PRs by number, then sorts people by PR count descending
 * (nickname ascending as a tiebreaker).
 *
 * @param {Array<{number: number, author: string}>} prs
 * @returns {Array<{author: string, prs: Array<{number: number, author: string}>}>}
 */
const groupPRsByPerson = (prs) => {
  const byPerson = new Map();
  for (const pr of prs) {
    const list = byPerson.get(pr.author);
    if (list) list.push(pr);
    else byPerson.set(pr.author, [pr]);
  }

  return [...byPerson.entries()]
    .map(([author, personPRs]) => ({
      author,
      prs: [...personPRs].sort((a, b) => a.number - b.number),
    }))
    .sort(
      (a, b) =>
        b.prs.length - a.prs.length || a.author.toLowerCase().localeCompare(b.author.toLowerCase()),
    );
};

/** Leading indentation for per-person lines (NBSP — Slack strips regular spaces). */
const PERSON_LINE_INDENT = '\u00A0\u00A0\u00A0\u00A0';

/**
 * Formats a section as: header with unique PR count, then one line per person with
 * linked PR numbers. Empty sections are omitted by the caller.
 *
 * @param {string} emoji
 * @param {string} name
 * @param {Array<{number: number, author: string}>} prs
 * @param {string | null} [headerLink] - Optional Slack link appended to the header
 * @param {string} [headerLinkLabel='see all'] - Link label when headerLink is set
 * @returns {string}
 */
const formatPerPersonSection = (
  emoji,
  name,
  prs,
  headerLink = null,
  headerLinkLabel = 'see all',
) => {
  let header = `${emoji} *${name}:*`;
  if (headerLink) {
    header += ` (<${headerLink}|${headerLinkLabel}>)`;
  }
  let section = `${header}\n`;
  for (const { author, prs: personPRs } of groupPRsByPerson(prs)) {
    const links = personPRs.map((p) => prSlackLink(p.number)).join(', ');
    const countSuffix = personPRs.length > 1 ? ` (${personPRs.length})` : '';
    section += `${PERSON_LINE_INDENT}• *${author}*${countSuffix}: ${links}\n`;
  }
  return `${section}\n`;
};

/**
 * Formats a compact filter section (count linked to a GitHub search + owners).
 *
 * @param {string} emoji
 * @param {string} name
 * @param {Array<{number: number, author: string}>} prs
 * @param {string} filterLink
 * @returns {string}
 */
const formatFilterLinkSection = (emoji, name, prs, filterLink) => {
  const uniqueOwners = [...new Set(prs.map((p) => p.author))].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );
  return `${emoji} *${name}:* <${filterLink}|${prs.length} ${prLabel(prs.length)} (${uniqueOwners.join(', ')})>\n`;
};

/**
 * Formats a flat list of linked PRs with authors (used by Waiting Merge).
 *
 * @param {string} emoji
 * @param {string} name
 * @param {Array<{number: number, author: string}>} prs
 * @returns {string}
 */
const formatFlatPRListSection = (emoji, name, prs) => {
  const sortedPRs = [...prs].sort((a, b) => a.number - b.number);
  const links = sortedPRs
    .map(
      (p) =>
        `<https://github.com/${REPO_OWNER}/${REPO_NAME}/pull/${p.number}|#${p.number} - ${p.author}>`,
    )
    .join(', ');
  return `${emoji} *${name}:* ${sortedPRs.length} ${prLabel(sortedPRs.length)} (${links})\n`;
};

// ----- GitHub API Helpers -----

/**
 * Fetches all open pull requests for the repository.
 * Uses pagination to retrieve all PRs (not just the first page).
 *
 * @param {object} params - Additional query parameters to pass to the GitHub API
 * @returns {Promise<Array>} Array of PR objects with full GitHub API PR data
 */
const getPRs = (params = {}) =>
  octokit.paginate(octokit.pulls.list, {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    state: 'open',
    per_page: 100,
    ...params,
  });

/**
 * Fetches all review objects (approve, request changes, comment) for a PR.
 * Reviews represent formal review actions submitted by reviewers.
 *
 * @param {number} prNumber - PR number
 * @returns {Promise<Array>} Array of review objects with state (APPROVED, CHANGES_REQUESTED,
 *                           COMMENTED, DISMISSED), user, and submitted_at timestamp
 */
const getReviewsActions = (prNumber) =>
  octokit.paginate(octokit.pulls.listReviews, {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    pull_number: prNumber,
    per_page: 100,
  });

// ----- Main Logic -----

/**
 * Main function that orchestrates the entire PR analysis and reporting process.
 *
 * Process:
 * 1. Fetch all open PRs from GitHub
 * 2. Categorize by age, draft, outstanding review requests, and approvals
 * 3. Generate formatted Slack message with all categories
 * 4. Send to Slack (or log if in TEST_MODE)
 *
 * @throws {Error} If GitHub API calls fail or Slack webhook rejects the message
 */
const checkNeedsAuthorFollowupPRs = async () => {
  try {
    const prs = await getPRs();

    const draftPRs = [];
    const openOneToTwoWeeks = []; // > 1 week, < 2 weeks
    const needsReview = []; // > 2 weeks, < 2 months (Needs Review)
    // One entry per (reviewer, PR); `author` is the requested reviewer login
    const requestedReviews = [];
    const approvedButOpen = [];
    const stalePRs = []; // >= 2 months

    const now = dayjs();

    /**
     * Activity from these accounts should not affect approval counting.
     * fullsend-ai-coder is intentionally omitted so it can act as a normal author.
     *
     * @param {object | null | undefined} user
     * @returns {boolean}
     */
    const isNoiseBot = (user) => {
      if (!user || !user.login) return false;
      const login = user.login.toLowerCase();
      return (
        [
          'codecov',
          'coderabbitai',
          'dependabot',
          'github-actions',
          'fullsend-ai-review',
          'red-hat-konflux',
        ].includes(login) ||
        // Treat unknown bots as noise, but not fullsend-ai-coder (regular author)
        (user.type === 'Bot' && login !== 'fullsend-ai-coder[bot]')
      );
    };

    const isKonfluxBotPR = (pr) => pr.user?.login?.toLowerCase() === 'red-hat-konflux[bot]';

    await Promise.all(
      prs.map(async (pr) => {
        // Konflux bot PRs are excluded from the report entirely
        if (isKonfluxBotPR(pr)) return;

        const daysOpen = now.diff(dayjs(pr.created_at), 'day');
        const prInfo = { number: pr.number, author: pr.user.login };

        if (pr.draft) {
          draftPRs.push(prInfo);
          return;
        }

        // Outstanding review requests
        for (const reviewer of pr.requested_reviewers || []) {
          if (!isNoiseBot(reviewer)) {
            requestedReviews.push({ number: pr.number, author: reviewer.login });
          }
        }

        // Waiting Merge: need review states (only fetch when useful)
        const reviewActions = await getReviewsActions(pr.number);
        const latestReviewStateByReviewer = new Map();
        for (const review of reviewActions) {
          if (!review.user || isNoiseBot(review.user) || !review.state) continue;
          const timestamp = dayjs(review.submitted_at);
          if (!timestamp.isValid()) continue;
          const login = review.user.login;
          const prior = latestReviewStateByReviewer.get(login);
          if (!prior || timestamp.isAfter(prior.submitted_at)) {
            latestReviewStateByReviewer.set(login, {
              state: review.state,
              submitted_at: timestamp,
            });
          }
        }

        const activeApprovals = Array.from(latestReviewStateByReviewer.values()).filter(
          (rev) => rev.state === 'APPROVED',
        );
        if (activeApprovals.length >= 2 && !pr.merged_at) {
          approvedButOpen.push(prInfo);
        }

        // Age-based attention buckets (non-overlapping)
        if (daysOpen >= ONE_WEEK_DAYS && daysOpen < TWO_WEEKS_DAYS) {
          openOneToTwoWeeks.push(prInfo);
        } else if (daysOpen >= TWO_WEEKS_DAYS && daysOpen < TWO_MONTHS_DAYS) {
          needsReview.push(prInfo);
        } else if (daysOpen >= TWO_MONTHS_DAYS) {
          stalePRs.push(prInfo);
        }
      }),
    );

    // ----- Build Slack Message -----
    const today = now.format('MMM D, YYYY');
    const openPRsUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open`;
    // Calendar bounds aligned with daysOpen buckets (GitHub created:A..B is inclusive)
    const oneWeekAgo = now.subtract(ONE_WEEK_DAYS, 'day').format('YYYY-MM-DD');
    const twoWeeksAgo = now.subtract(TWO_WEEKS_DAYS, 'day').format('YYYY-MM-DD');
    const needsReviewCreatedStart = now.subtract(TWO_MONTHS_DAYS - 1, 'day').format('YYYY-MM-DD');
    const twoMonthsAgo = now.subtract(TWO_MONTHS_DAYS, 'day').format('YYYY-MM-DD');
    const openOneWeekCreatedStart = now.subtract(TWO_WEEKS_DAYS - 1, 'day').format('YYYY-MM-DD');

    // Open count excludes Konflux bot PRs (removed from the report entirely)
    const reportableOpenCount = prs.filter((pr) => !isKonfluxBotPR(pr)).length;

    let message = `:bar_chart: *Konflux-UI PR Report — ${today}*\n\n*Open ${prLabel(reportableOpenCount)}:* ${reportableOpenCount} (<${openPRsUrl}|View all>)\n\n`;

    if (openOneToTwoWeeks.length) {
      const openOneWeekUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+draft:false+created:${openOneWeekCreatedStart}..${oneWeekAgo}`;
      message += `:warning: *Open > 1 week:* ${openOneToTwoWeeks.length} ${prLabel(openOneToTwoWeeks.length)} (<${openOneWeekUrl}|see all>)\n`;
    }
    if (needsReview.length) {
      const needsReviewFilterUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+draft:false+-review:approved+created:${needsReviewCreatedStart}..${twoWeeksAgo}`;
      message += `:rotating_light: *Needs Review (> 2 weeks):* ${needsReview.length} ${prLabel(needsReview.length)} (<${needsReviewFilterUrl}| see all>)\n`;
    }
    if (stalePRs.length) {
      const staleUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+draft:false+created:%3C${twoMonthsAgo}`;
      message += `:alarm_clock: *Stale PRs (> 2 months old):* ${stalePRs.length} ${prLabel(stalePRs.length)} (<${staleUrl}| see all>)\n`;
    }
    if (requestedReviews.length) {
      message += formatPerPersonSection(':handshake:', 'Requested Reviews', requestedReviews);
    }
    if (approvedButOpen.length) {
      message += formatFlatPRListSection(':white_check_mark:', 'Waiting Merge', approvedButOpen);
    }
    if (draftPRs.length) {
      message += formatFilterLinkSection(
        ':pencil2:',
        'Drafts',
        draftPRs,
        `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+is:draft`,
      );
    }

    if (!reportableOpenCount) {
      message += `✨ All PRs are in good shape!\n`;
    }

    // ----- Send to Slack or Log -----
    if (TEST_MODE) {
      console.log('--- TEST_MODE: Slack message (not sent) ---');
      console.log(message);
      console.log('--- End of test output ---');
    } else {
      const response = await fetch(PR_REPORT_SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: message,
          unfurl_links: false,
          unfurl_media: false,
        }),
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Slack webhook responded with ${response.status}: ${text}`);
      }
      console.log('✅ PR report sent to Slack successfully!');
    }
  } catch (err) {
    console.error('❌ Error checking PRs:', err);
    process.exit(1);
  }
};

// ----- Execute Script -----
checkNeedsAuthorFollowupPRs().catch((err) => {
  console.error('❌ Error checking PRs:', err);
  process.exit(1);
});
