/**
 * PR Report Script
 *
 * This script analyzes open pull requests in the konflux-ui repository and generates
 * a comprehensive Slack report to help teams track PR health and identify bottlenecks.
 *
 * CATEGORIZATION LOGIC:
 *
 * 1. **Needs Author Followup**:
 *    - Reviewer provided feedback and acted last
 *    - Author has not responded with commits or comments since then
 *    - Indicates author action is blocking PR progress
 *
 * 2. **Needs Review**:
 *    - Author last acted (via commit or comment), or no reviewer activity yet
 *    - No reviewer activity since, or author activity is more recent than reviewer
 *    - Indicates reviewer action is needed
 *
 * 3. **Waiting Merge (Approved)**:
 *    - PR has 2 or more approvals
 *    - Not yet merged
 *    - Ready for final merge action
 *
 * 4. **Bot PRs**:
 *    - PRs raised by konflux-ci[bot] and fullsend-ai-coder[bot]
 *    - Excluded from "Needs Review" and "Needs Author Followup" categories
 *    - Tracked separately to avoid noise in human workflow tracking
 *
 * 5. **Stale**: Open non-draft PRs created more than 1 month ago (30+ days)
 *
 * 6. **Drafts**: Work-in-progress PRs marked as draft
 *
 * BOT FILTERING:
 * - Bot activity (codecov, dependabot, github-actions, etc.) is excluded
 * - Only human activity affects the categorization
 *
 * SLACK FORMATTING:
 * - Needs Author Followup and Needs Review: header count + per-person lines
 *   (nickname, PR count, linked #NNNN). People with 0 PRs are omitted; people
 *   are sorted by most PRs first.
 * - Bot PRs are one line with linked Konflux/Fullsend counts.
 * - Stale and draft sections use a compact count + owners filter-link line.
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
 * Groups PRs by author, sorts each author's PRs by number, then sorts authors by
 * PR count descending (nickname ascending as a tiebreaker). Authors with no PRs
 * never appear because they are derived from the PR list.
 *
 * @param {Array<{number: number, author: string}>} prs
 * @returns {Array<{author: string, prs: Array<{number: number, author: string}>}>}
 */
const groupPRsByAuthor = (prs) => {
  const byAuthor = new Map();
  for (const pr of prs) {
    const list = byAuthor.get(pr.author);
    if (list) list.push(pr);
    else byAuthor.set(pr.author, [pr]);
  }

  return [...byAuthor.entries()]
    .map(([author, authorPRs]) => ({
      author,
      prs: [...authorPRs].sort((a, b) => a.number - b.number),
    }))
    .sort(
      (a, b) =>
        b.prs.length - a.prs.length || a.author.toLowerCase().localeCompare(b.author.toLowerCase()),
    );
};

/**
 * Formats a section as: header with total count, then one line per person with
 * linked PR numbers. Empty sections are omitted by the caller.
 *
 * @param {string} emoji
 * @param {string} name
 * @param {Array<{number: number, author: string}>} prs
 * @returns {string}
 */
/** Leading indentation for per-person lines (NBSP — Slack strips regular spaces). */
const PERSON_LINE_INDENT = '\u00A0\u00A0\u00A0\u00A0';

const formatPerPersonSection = (emoji, name, prs) => {
  let section = `${emoji} *${name}:* ${prs.length} ${prLabel(prs.length)}\n`;
  for (const { author, prs: authorPRs } of groupPRsByAuthor(prs)) {
    const links = authorPRs.map((p) => prSlackLink(p.number)).join(', ');
    const countSuffix = authorPRs.length > 1 ? ` (${authorPRs.length})` : '';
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
 * Formats Konflux and Fullsend bot PRs as one line with linked counts.
 *
 * @param {Array<{number: number, author: string}>} konfluxPRs
 * @param {Array<{number: number, author: string}>} fullsendPRs
 * @returns {string} Empty string when both lists are empty
 */
const formatBotPRsSection = (konfluxPRs, fullsendPRs) => {
  const parts = [];
  if (konfluxPRs.length) {
    parts.push(
      `<https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+author:app/red-hat-konflux|Konflux (${konfluxPRs.length})>`,
    );
  }
  if (fullsendPRs.length) {
    parts.push(
      `<https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+author:app/fullsend-ai-coder|Fullsend (${fullsendPRs.length})>`,
    );
  }
  if (!parts.length) return '';
  return `:robot_face: *Bot PRs:* ${parts.join(', ')}\n`;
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
 * Fetches all issue comments (general PR comments) for a PR.
 * Note: This does NOT include inline code review comments (see getReviewComments).
 *
 * @param {number} prNumber - PR number
 * @returns {Promise<Array>} Array of comment objects with user, created_at, and body
 */
const getGeneralComments = (prNumber) =>
  octokit.paginate(octokit.issues.listComments, {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    issue_number: prNumber,
    per_page: 100,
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

/**
 * Fetches all inline code review comments for a PR.
 * These are comments attached to specific lines of code in the diff.
 * Distinct from general PR comments (see getComments).
 *
 * @param {number} prNumber - PR number
 * @returns {Promise<Array>} Array of inline review comment objects with user, created_at,
 *                           path, position, and body
 */
const getReviewInlineComments = (prNumber) =>
  octokit.paginate(octokit.pulls.listReviewComments, {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    pull_number: prNumber,
    per_page: 100,
  });

/**
 * Fetches all commits for a PR to track author activity.
 * Commits are considered implicit author activity (pushing new code).
 *
 * @param {number} prNumber - PR number
 * @returns {Promise<Array>} Array of commit objects with author info and commit.author.date
 */
const getCommits = (prNumber) =>
  octokit.paginate(octokit.pulls.listCommits, {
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
 * 2. For each PR, fetch all related activity (comments, reviews, commits)
 * 3. Determine last activity timestamp for author vs reviewers
 * 4. Categorize PR based on activity patterns and approval status
 * 5. Generate formatted Slack message with all categories
 * 6. Send to Slack (or log if in TEST_MODE)
 *
 * @throws {Error} If GitHub API calls fail or Slack webhook rejects the message
 */
const checkNeedsAuthorFollowupPRs = async () => {
  try {
    const prs = await getPRs();

    // Initialize categorization arrays
    const draftPRs = []; // PRs marked as draft
    const needsAuthor = []; // PRs waiting for author followup
    const needsReview = []; // PRs waiting for reviewer action
    const approvedButOpen = []; // PRs with 2+ approvals but not merged
    const stalePRs = []; // PRs open 30+ days
    const konfluxBotPRs = []; // PRs raised by red-hat-konflux[bot]
    const fullsendBotPRs = []; // PRs raised by fullsend-ai-coder[bot]

    const now = dayjs();

    /**
     * Helper to check if a user is a bot (should be excluded from activity tracking).
     * Bot activity should not affect calculations as it doesn't represent
     * human review or author response.
     *
     * @param {object | null | undefined} user - The user object from GitHub API
     * @returns {boolean} True if the user is a bot, false otherwise
     */
    const isBot = (user) => {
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
          'fullsend-ai-coder',
        ].includes(login) || user.type === 'Bot'
      );
    };

    /**
     * Helper to check if a PR was raised by the konflux bot.
     *
     * @param {object} pr - The PR object from GitHub API
     * @returns {boolean} True if the PR author is konflux bot
     */
    const isKonfluxBotPR = (pr) => {
      return pr.user?.login?.toLowerCase() === 'red-hat-konflux[bot]';
    };

    const isFullsendBotPR = (pr) => {
      return pr.user?.login?.toLowerCase() === 'fullsend-ai-coder[bot]';
    };

    // Use Promise.all for concurrent processing of PR details (improves performance)
    await Promise.all(
      prs.map(async (pr) => {
        // Fetch all activity data in parallel for performance
        const [comments, reviewActions, inlineComments, commits] = await Promise.all([
          getGeneralComments(pr.number),
          getReviewsActions(pr.number),
          getReviewInlineComments(pr.number),
          getCommits(pr.number),
        ]);

        const daysOpen = now.diff(dayjs(pr.created_at), 'day');
        const prInfo = { number: pr.number, author: pr.user.login };

        // Skip draft PRs from analysis (they're tracked separately)
        if (pr.draft) {
          draftPRs.push(prInfo);
          return;
        }

        // Track konflux bot PRs separately for the bot section
        const isKonfluxBot = isKonfluxBotPR(pr);
        if (isKonfluxBot) {
          konfluxBotPRs.push(prInfo);
          // Don't return - continue to process for age-based categories
        }

        const isFullsendBot = isFullsendBotPR(pr);
        if (isFullsendBot) {
          fullsendBotPRs.push(prInfo);
          // Don't return - continue to process for age-based categories
        }

        // Skip action-based categorization for Konflux bot PRs
        // (but still process age-based categories below)
        if (isKonfluxBot || isFullsendBot) {
          // Skip to age-based categories at the end
        } else {
          // Track latest review state per reviewer (for approval counting)
          const latestReviewStateByReviewer = new Map();

          // Initialize author activity to PR creation time (opening the PR is author's first action)
          let lastActivityByAuthor = dayjs(pr.created_at);
          let lastActivityByReviewer = null;

          // --- 1. Process Explicit Activity (Comments and Reviews) ---
          // Combine all activity types and filter out bots and invalid entries
          const allActivity = [...comments, ...reviewActions, ...inlineComments].filter(
            (a) => !!a.user && !isBot(a.user),
          );

          allActivity.forEach((activity) => {
            // Use 'created_at' for comments/reviewComments and 'submitted_at' for reviews
            const timestamp = dayjs(activity.created_at || activity.submitted_at);

            if (!timestamp.isValid()) return; // Skip invalid timestamps

            const login = activity.user.login;

            if (login === pr.user.login) {
              // Activity by PR Author (comments on their own PR)
              if (timestamp.isAfter(lastActivityByAuthor)) lastActivityByAuthor = timestamp;
            } else {
              // Activity by Reviewer (anyone other than the PR author)
              if (!lastActivityByReviewer || timestamp.isAfter(lastActivityByReviewer)) {
                lastActivityByReviewer = timestamp;
              }
            }

            // --- Track Latest Review State Per User (for approval counting) ---
            // Only reviews have a 'state' field (APPROVED, CHANGES_REQUESTED, etc.)
            if (activity.state) {
              const prior = latestReviewStateByReviewer.get(login);
              // Keep only the most recent review from each reviewer
              if (!prior || timestamp.isAfter(prior.submitted_at)) {
                latestReviewStateByReviewer.set(login, {
                  state: activity.state,
                  submitted_at: timestamp,
                });
              }
            }
          });

          // --- 2. Incorporate Last Commit Push (Implicit Author Activity) ---
          // Commits represent implicit author activity - pushing new code in response to feedback.
          // Only count commits that were authored by the PR owner (not co-authors or other contributors).
          if (commits && commits.length > 0) {
            // Filter commits by the PR author
            const authorCommits = commits.filter((commit) => {
              // Check GitHub user login (most reliable method)
              const githubAuthor = commit.author?.login;
              const prAuthorLogin = pr.user.login;

              // Match by GitHub username
              if (githubAuthor && githubAuthor === prAuthorLogin) {
                return true;
              }

              // Note: We don't use git email as fallback because it's unreliable
              // (could be different from GitHub account, or commits could be from co-authors)
              return false;
            });

            if (authorCommits.length > 0) {
              // Get the most recent commit by the author (commits are chronologically ordered)
              const latestAuthorCommit = authorCommits[authorCommits.length - 1];
              const commitDate = dayjs(latestAuthorCommit.commit.author.date);

              // Update author's last activity if this commit is more recent
              if (commitDate.isAfter(lastActivityByAuthor)) {
                lastActivityByAuthor = commitDate;
              }
            }
          }

          // ----- Categorize PR -----
          // PRs are categorized in priority order. First matching category wins.

          // 1. Waiting Merge: >= 2 approvals but not merged yet
          const activeApprovals = Array.from(latestReviewStateByReviewer.values()).filter(
            (rev) => rev.state === 'APPROVED',
          );

          if (activeApprovals.length >= 2 && !pr.merged_at) {
            approvedButOpen.push(prInfo);
          }
          // 2. Needs Review: author acted last (or no reviewer activity yet)
          else if (
            !lastActivityByReviewer ||
            lastActivityByAuthor.isAfter(lastActivityByReviewer)
          ) {
            needsReview.push(prInfo);
          }
          // Single approval — needs a second reviewer
          else if (activeApprovals.length === 1) {
            needsReview.push(prInfo);
          }
          // 3. Needs Author Followup: reviewer acted last, author has not responded
          else {
            needsAuthor.push(prInfo);
          }
        } // Close the else block for non-bot PRs

        // Stale: open 30+ days (includes bot PRs)
        if (daysOpen >= 30) stalePRs.push(prInfo);
      }),
    ); // End of prs.map

    // ----- Build Slack Message -----
    const today = now.format('MMM D, YYYY');
    const openPRsUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open`;
    const oneMonthAgo = now.subtract(30, 'day').format('YYYY-MM-DD');
    let message = `:bar_chart: *Konflux-UI PR Report — ${today}*\n\n*Open ${prLabel(prs.length)}:* ${prs.length}\n\n`;

    if (needsAuthor.length) {
      message += formatPerPersonSection(':hourglass:', 'Needs Author Followup', needsAuthor);
    }
    if (needsReview.length) {
      message += formatPerPersonSection(':eyes:', 'Needs Review', needsReview);
    }
    if (approvedButOpen.length) {
      message += formatFlatPRListSection(':white_check_mark:', 'Waiting Merge', approvedButOpen);
    }
    message += formatBotPRsSection(konfluxBotPRs, fullsendBotPRs);
    if (stalePRs.length) {
      message += formatFilterLinkSection(
        ':alarm_clock:',
        'Stale (> 1 month old)',
        stalePRs,
        `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+draft:false+created:%3C${oneMonthAgo}`,
      );
    }
    if (draftPRs.length) {
      message += formatFilterLinkSection(
        ':pencil2:',
        'Drafts',
        draftPRs,
        `https://github.com/${REPO_OWNER}/${REPO_NAME}/pulls?q=is:open+is:draft`,
      );
    }

    if (!prs.length) {
      message += `✨ All PRs are in good shape!\n`;
    } else {
      message += `\n<${openPRsUrl}|View all open PRs>\n`;
    }

    // ----- Send to Slack or Log -----
    if (TEST_MODE) {
      // In test mode, print the message to console for validation
      console.log('--- TEST_MODE: Slack message (not sent) ---');
      console.log(message);
      console.log('--- End of test output ---');
    } else {
      // Production mode: Send formatted report to Slack webhook
      const response = await fetch(PR_REPORT_SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: message,
          unfurl_links: false, // Don't auto-expand PR links
          unfurl_media: false, // Don't auto-expand media
        }),
      });

      // Fail loudly if Slack rejects the message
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
