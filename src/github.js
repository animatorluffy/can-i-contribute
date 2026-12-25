const API = 'https://api.github.com';

// Python and Asciidoc projects (Django, Flask, ...) often write CONTRIBUTING.rst or .adoc.
const CONTRIBUTING = ['contributing.md', 'contributing.rst', 'contributing.adoc', 'contributing.txt'];
const WANTED = {
  '': [...CONTRIBUTING, 'contributing', 'agents.md', 'claude.md', 'gemini.md', 'ai_policy.md', 'ai-policy.md', 'ai.md', 'pull_request_template.md'],
  '.github': [...CONTRIBUTING, 'ai_policy.md', 'ai-policy.md', 'copilot-instructions.md', 'pull_request_template.md'],
  docs: [...CONTRIBUTING, 'ai_policy.md', 'ai-policy.md', 'pull_request_template.md'],
};
const ORG_WANTED = ['ai_policy.md', 'ai-policy.md'];

export class GitHubError extends Error {}

// Also accepts links copied from other pages of a project (a file, a branch,
// the issue list), and reads them as the project itself.
export function parseTarget(input) {
  const text = String(input ?? '')
    .trim()
    // A clone address: git@github.com:owner/repo.git or ssh://git@github.com/owner/repo
    .replace(/^(?:ssh:\/\/)?git@github\.com[:/]/i, 'github.com/');
  const target = matchTarget(text);
  // GitHub names are at most 39 characters (owners) and 100 (repositories).
  if (!target || target.owner.length > 39 || target.repo.length > 100) return null;
  return target;
}

function matchTarget(text) {
  const url = text.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(issues|pull)\/(\d+)(?:\/[\w-]*)?|\/(?!issues\/\d)(?:tree|blob|commits?|issues|pulls|actions|wiki|releases|labels|discussions)(?:\/[^?#]*)?)?\/?(?:[?#].*)?$/i);
  if (url) {
    const [, owner, repo, kind, number] = url;
    if (kind?.toLowerCase() === 'pull') return { owner, repo, pull: Number(number) };
    return { owner, repo, issue: number ? Number(number) : undefined };
  }
  const short = text.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#(\d+))?$/);
  if (!short) return null;
  return { owner: short[1], repo: short[2], issue: short[3] ? Number(short[3]) : undefined };
}

// GitHub says in a header when the limit resets (seconds since 1970).
export function rateLimitMessage(res, hasToken) {
  // A 403 with requests left is GitHub's short "slow down" limit, not the hourly one.
  if (res.headers?.get?.('x-ratelimit-remaining') && res.headers.get('x-ratelimit-remaining') !== '0') {
    return 'GitHub asked to slow down (too many requests in a short time). Wait a few minutes and try again.';
  }
  const reset = Number(res.headers?.get?.('x-ratelimit-reset'));
  const when = reset
    ? `It resets at ${new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : 'It resets within an hour.';
  if (hasToken) return `GitHub rate limit reached. ${when}`;
  return `GitHub rate limit reached: without a token, GitHub allows 60 requests an hour from your internet connection. ${when}\nTo get 5,000 an hour, set a GITHUB_TOKEN environment variable (see "Checking many projects" in the README).`;
}

// A 403 is not always a rate limit: an organization can require SSO approval
// for the token, or the token may lack access. Returns null for rate limits.
async function refusalMessage(res) {
  if (res.headers?.get?.('x-github-sso')) {
    return 'GitHub refused: this organization needs your GITHUB_TOKEN to be approved for SSO (single sign-on). Approve it in your GitHub token settings, or unset GITHUB_TOKEN.';
  }
  const body = await res.json().catch(() => null);
  const message = typeof body?.message === 'string' ? body.message : '';
  if (!message || /rate limit/i.test(message)) return null;
  return `GitHub refused the request: ${message}`;
}

export function createClient({ token, fetchImpl = globalThis.fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'can-i-contribute' };
  if (token) headers.Authorization = `Bearer ${token}`;

  // No internet, DNS or proxy trouble: fetch throws a bare "fetch failed".
  async function reach(url, options) {
    try {
      return await fetchImpl(url, options);
    } catch {
      const error = new GitHubError('Could not reach GitHub. Check your internet connection and try again.');
      error.offline = true;
      throw error;
    }
  }

  async function api(path) {
    const res = await reach(`${API}${path}`, { headers });
    if (res.status === 404) return null;
    if (res.status === 401 && token) {
      throw new GitHubError('GitHub did not accept your GITHUB_TOKEN (it may have expired). Make a new one, or unset GITHUB_TOKEN to run without it.');
    }
    if (res.status === 403 || res.status === 429) {
      const refused = res.status === 403 ? await refusalMessage(res) : null;
      const error = new GitHubError(refused ?? rateLimitMessage(res, Boolean(token)));
      error.rateLimited = !refused;
      throw error;
    }
    if (!res.ok) throw new GitHubError(`GitHub API error ${res.status} for ${path}`);
    return res.json();
  }

  async function text(url) {
    const res = await reach(url, { headers: { 'User-Agent': 'can-i-contribute' } });
    if (!res.ok) throw new GitHubError(`Could not download ${url} (${res.status})`);
    return res.text();
  }

  async function listDir(owner, repo, dir) {
    const entries = await api(`/repos/${owner}/${repo}/contents/${dir}`);
    return Array.isArray(entries) ? entries : [];
  }

  const pick = (entries, names) => entries.filter((e) => e.type === 'file' && names.includes(e.name.toLowerCase()));

  async function listWanted(owner, repo, dir, names) {
    return pick(await listDir(owner, repo, dir), names);
  }

  async function collectPolicyFiles(owner, repo) {
    const info = await api(`/repos/${owner}/${repo}`);
    if (!info) throw new GitHubError(`Repository ${owner}/${repo} not found (or it is private).`);
    const fullName = info.full_name;

    const found = [];
    const listings = {};
    for (const [dir, names] of Object.entries(WANTED)) {
      listings[dir] = await listDir(owner, repo, dir);
      for (const entry of pick(listings[dir], names)) {
        found.push({ path: entry.path, label: entry.path, url: entry.download_url });
      }
    }
    const rootNames = listings[''].map((e) => e.name);
    const hasWorkflows = listings['.github'].some((e) => e.type === 'dir' && e.name === 'workflows');
    const workflowNames = hasWorkflows ? (await listDir(owner, repo, '.github/workflows')).map((e) => e.name) : [];

    const owners = info.owner?.login ?? owner;
    if (repo.toLowerCase() !== '.github') {
      const hasContributing = found.some((f) => /contributing/i.test(f.path));
      const orgNames = hasContributing ? ORG_WANTED : [...ORG_WANTED, ...CONTRIBUTING];
      for (const entry of await listWanted(owners, '.github', '', orgNames)) {
        found.push({ path: entry.path, label: `${owners}/.github: ${entry.path}`, url: entry.download_url });
      }
    }

    const files = await Promise.all(found.map(async (f) => ({ ...f, text: await text(f.url) })));
    return {
      fullName,
      url: info.html_url,
      defaultBranch: info.default_branch,
      rootNames,
      workflowNames,
      ownerType: info.owner?.type ?? null,
      canPush: info.permissions?.push === true,
      files,
      settings: {
        archived: info.archived === true,
        hasPullRequests: info.has_pull_requests !== false,
        pullRequestPolicy: info.pull_request_creation_policy ?? null,
        hasIssues: info.has_issues !== false,
      },
    };
  }

  // The 100 most recently updated closed pull requests, from anyone.
  async function getRecentClosedPulls(owner, repo) {
    const pulls = await api(`/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`);
    return Array.isArray(pulls) ? pulls : null;
  }

  // GitHub returns at most 100 items per request, so read up to a few pages.
  // pick: where the list is in each answer (check-runs wraps it in an object).
  async function apiPages(path, maxPages = 3, pick = (body) => body) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = pick(await api(`${path}?per_page=100&page=${page}`));
      if (!Array.isArray(batch)) break;
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  async function getIssue(owner, repo, number) {
    const found = await api(`/repos/${owner}/${repo}/issues/${number}`);
    if (!found) throw new GitHubError(`Issue #${number} not found in ${owner}/${repo}.`);
    return getIssueDetails(owner, repo, { ...found, number: found.number ?? number });
  }

  // Comments and timeline (linked pull requests) for an issue already fetched.
  async function getIssueDetails(owner, repo, issue) {
    if (issue.pull_request) return { issue, comments: [], timeline: [] };
    const [comments, timeline] = await Promise.all([
      issue.comments ? apiPages(`/repos/${owner}/${repo}/issues/${issue.number}/comments`) : [],
      apiPages(`/repos/${owner}/${repo}/issues/${issue.number}/timeline`),
    ]);
    return { issue, comments, timeline };
  }

  // The 100 most recently updated open issues (GitHub mixes pull requests in).
  async function listOpenIssues(owner, repo, { label } = {}) {
    const filter = label ? `&labels=${encodeURIComponent(label)}` : '';
    const issues = await api(`/repos/${owner}/${repo}/issues?state=open&sort=updated&direction=desc&per_page=100${filter}`);
    return Array.isArray(issues) ? issues : [];
  }

  // Open issues with no one assigned and no linked pull request, most recently
  // active first, in one search request. Returns null if search is unavailable.
  async function searchUnclaimedIssues(owner, repo, { label } = {}) {
    const terms = [`repo:${owner}/${repo}`, 'is:issue', 'is:open', 'no:assignee', '-linked:pr'];
    if (label) terms.push(`label:"${label.replace(/"/g, '')}"`);
    const found = await api(`/search/issues?q=${encodeURIComponent(terms.join(' '))}&sort=updated&order=desc&per_page=100`);
    return found && Array.isArray(found.items) ? { total: found.total_count ?? found.items.length, items: found.items } : null;
  }

  async function getPull(owner, repo, number) {
    const pr = await api(`/repos/${owner}/${repo}/pulls/${number}`);
    if (!pr) throw new GitHubError(`Pull request #${number} not found in ${owner}/${repo}.`);
    return pr;
  }

  // What the PR check needs besides the PR itself: its commits, the files it
  // changes, and the checks GitHub ran on its last commit (CLA and DCO bots).
  // One that GitHub refuses (a token without access to checks, a server error)
  // makes that item "needs a look" instead of stopping the whole check; a rate
  // limit or a lost connection still stops it.
  async function getPullDetails(owner, repo, pr, { files = true, checks = true } = {}) {
    const sha = pr.head?.sha;
    const soft = (promise) =>
      promise.catch((error) => {
        if (!(error instanceof GitHubError) || error.rateLimited || error.offline) throw error;
        return null;
      });
    const base = `/repos/${owner}/${repo}`;
    const [commits, changed, status, runs] = await Promise.all([
      // GitHub lists at most 250 commits and 3,000 files for a pull request.
      soft(apiPages(`${base}/pulls/${pr.number}/commits`, 3)),
      files ? soft(apiPages(`${base}/pulls/${pr.number}/files`, 10)) : null,
      checks && sha ? soft(api(`${base}/commits/${sha}/status`)) : null,
      // Big projects run more than 100 checks per commit; the CLA bot can be past the first 100.
      checks && sha ? soft(apiPages(`${base}/commits/${sha}/check-runs`, 3, (body) => body?.check_runs)) : null,
    ]);
    return {
      commits: Array.isArray(commits) ? commits : [],
      commitsRead: Array.isArray(commits),
      changedFiles: Array.isArray(changed) && changed.length ? changed.map((f) => f.filename) : null,
      statuses: Array.isArray(status?.statuses) ? status.statuses : [],
      checkRuns: Array.isArray(runs) ? runs : [],
    };
  }

  // The repository's own page: is it a fork, and of what? null when not found or private.
  const getRepo = (owner, repo) => api(`/repos/${owner}/${repo}`);

  const branchExists = async (owner, repo, branch) => Boolean(await api(`/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`));

  return { getRepo, branchExists, getPull, getPullDetails, collectPolicyFiles, getIssue, getIssueDetails, getRecentClosedPulls, listOpenIssues, searchUnclaimedIssues };
}
