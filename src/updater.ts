import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { UpdateApplyResult, UpdateCheckResult } from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_GITHUB_REPO = "elphen-wang/antigravity-file-tree";
const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "antigravity-file-tree-updater",
};

function parseGithubRepoSlug(rawUrl: string): string | null {
  const s = rawUrl.trim();
  // git@github.com:owner/repo.git  or  https://github.com/owner/repo(.git)
  const m = s.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/)?$/i);
  return m ? m[1] : null;
}

async function runGit(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readLocalPkgInfo(pluginRoot: string): Promise<{ version: string; repo?: string }> {
  try {
    const raw = await fs.readFile(path.join(pluginRoot, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as {
      version?: string;
      repository?: string | { url?: string };
    };
    const repoRaw =
      typeof pkg.repository === "string"
        ? pkg.repository
        : typeof pkg.repository?.url === "string"
        ? pkg.repository.url
        : "";
    return {
      version: typeof pkg.version === "string" && pkg.version ? pkg.version : "0.1.0",
      repo: parseGithubRepoSlug(repoRaw) || undefined,
    };
  } catch {
    return { version: "0.1.0" };
  }
}

async function resolveGithubRepo(pluginRoot: string): Promise<{
  repo: string;
  installMethod: "git" | "archive";
  currentVersion: string;
  currentCommit?: string;
}> {
  const pkg = await readLocalPkgInfo(pluginRoot);
  const hasGit = await pathExists(path.join(pluginRoot, ".git"));
  let currentCommit: string | undefined;
  let gitRepo: string | undefined;

  if (hasGit) {
    try {
      const sha = await runGit(pluginRoot, ["rev-parse", "HEAD"], 5000);
      if (/^[0-9a-f]{7,40}$/i.test(sha)) currentCommit = sha;
    } catch {
      // ignore
    }
    try {
      const remoteUrl = await runGit(pluginRoot, ["remote", "get-url", "origin"], 5000);
      gitRepo = parseGithubRepoSlug(remoteUrl) || undefined;
    } catch {
      // ignore
    }
  }

  return {
    repo: gitRepo || pkg.repo || DEFAULT_GITHUB_REPO,
    installMethod: hasGit ? "git" : "archive",
    currentVersion: pkg.version,
    currentCommit,
  };
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a === b ? 0 : 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function extractHighlightsFromNotes(notes: string): string[] {
  const lines = notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*•]\s+/.test(l))
    .map((l) => l.replace(/^[-*•]\s+/, "").trim())
    .filter(Boolean);
  if (lines.length > 0) return lines.slice(0, 12);
  return notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .slice(0, 8);
}

async function fetchGithubJson<T>(url: string, timeoutMs = 8000): Promise<{ status: number; data?: T }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: GITHUB_HEADERS, signal: ctrl.signal });
    if (!res.ok) return { status: res.status };
    const data = (await res.json()) as T;
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url: string, timeoutMs = 8000): Promise<{ status: number; text?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "antigravity-file-tree-updater" },
      signal: ctrl.signal,
    });
    if (!res.ok) return { status: res.status };
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

async function checkViaGitFallback(
  pluginRoot: string,
  info: { repo: string; installMethod: "git" | "archive"; currentVersion: string },
  currentCommit: string | undefined
): Promise<UpdateCheckResult | null> {
  if (info.installMethod !== "git" || !currentCommit) return null;
  const repoUrl = `https://github.com/${info.repo}`;
  try {
    await runGit(pluginRoot, ["fetch", "--quiet", "origin", "main", "--tags"], 15000);
    const latestSha = await runGit(pluginRoot, ["rev-parse", "origin/main"], 5000);
    const latestShort = latestSha.slice(0, 7);
    const currentShort = currentCommit.slice(0, 7);

    // Check if origin/main is strictly ahead of currentCommit
    const countRaw = await runGit(
      pluginRoot,
      ["rev-list", "--count", `${currentCommit}..origin/main`],
      5000
    );
    const aheadBy = Number.parseInt(countRaw, 10) || 0;
    if (aheadBy <= 0) {
      return {
        ok: true,
        repo: info.repo,
        repoUrl,
        hasUpdate: false,
        currentVersion: info.currentVersion,
        currentCommit: currentShort,
        latestCommit: latestShort,
        highlights: [],
        releaseUrl: repoUrl,
        canAutoUpdate: true,
        installMethod: "git",
      };
    }

    const logRaw = await runGit(
      pluginRoot,
      ["log", "-n", "12", "--format=%s (%h)", `${currentCommit}..origin/main`],
      5000
    );
    const highlights = logRaw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const publishedAt = await runGit(pluginRoot, ["log", "-n", "1", "--format=%cI", "origin/main"], 5000).catch(
      () => undefined
    );

    // Also check if origin/main bumped package.json version
    let latestVersion: string | undefined;
    try {
      const remotePkgRaw = await runGit(pluginRoot, ["show", "origin/main:package.json"], 5000);
      const remotePkg = JSON.parse(remotePkgRaw) as { version?: string };
      if (remotePkg.version && compareSemver(remotePkg.version, info.currentVersion) > 0) {
        latestVersion = `v${remotePkg.version}`;
      }
    } catch {
      // ignore
    }

    return {
      ok: true,
      repo: info.repo,
      repoUrl,
      hasUpdate: true,
      source: "commit",
      updateId: latestVersion || latestShort,
      currentVersion: info.currentVersion,
      currentCommit: currentShort,
      latestVersion,
      latestCommit: latestShort,
      aheadBy,
      publishedAt,
      releaseTitle: latestVersion
        ? `${latestVersion} (${latestShort})`
        : `main · ${latestShort} (+${aheadBy})`,
      highlights,
      releaseUrl: `${repoUrl}/compare/${currentShort}...main`,
      canAutoUpdate: true,
      installMethod: "git",
    };
  } catch {
    return null;
  }
}

async function checkViaAtomFallback(
  info: { repo: string; installMethod: "git" | "archive"; currentVersion: string },
  currentCommit: string | undefined
): Promise<UpdateCheckResult | null> {
  const repoUrl = `https://github.com/${info.repo}`;
  const currentShort = currentCommit ? currentCommit.slice(0, 7) : undefined;
  try {
    const atomRes = await fetchText(`${repoUrl}/commits/main.atom`, 9000);
    if (atomRes.status !== 200 || !atomRes.text) return null;

    const entries: Array<{ sha: string; title: string; updated?: string }> = [];
    const entryRx = /<entry>([\s\S]*?)<\/entry>/g;
    let m: RegExpExecArray | null;
    while ((m = entryRx.exec(atomRes.text)) !== null && entries.length < 15) {
      const block = m[1];
      const shaMatch = block.match(/\/commit\/([0-9a-f]{7,40})/i);
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const updMatch = block.match(/<updated>([\s\S]*?)<\/updated>/i);
      if (shaMatch) {
        entries.push({
          sha: shaMatch[1],
          title: titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : "",
          updated: updMatch ? updMatch[1].trim() : undefined,
        });
      }
    }
    if (entries.length === 0) return null;

    const latest = entries[0];
    const latestShort = latest.sha.slice(0, 7);

    if (currentCommit) {
      const idx = entries.findIndex((e) => e.sha.startsWith(currentCommit) || currentCommit.startsWith(e.sha));
      if (idx === 0) {
        return {
          ok: true,
          repo: info.repo,
          repoUrl,
          hasUpdate: false,
          currentVersion: info.currentVersion,
          currentCommit: currentShort,
          latestCommit: latestShort,
          highlights: [],
          releaseUrl: repoUrl,
          canAutoUpdate: true,
          installMethod: info.installMethod,
        };
      }
      if (idx > 0) {
        const newer = entries.slice(0, idx);
        return {
          ok: true,
          repo: info.repo,
          repoUrl,
          hasUpdate: true,
          source: "commit",
          updateId: latestShort,
          currentVersion: info.currentVersion,
          currentCommit: currentShort,
          latestCommit: latestShort,
          aheadBy: newer.length,
          publishedAt: latest.updated,
          releaseTitle: `main · ${latestShort} (+${newer.length})`,
          highlights: newer.map((e) => `${e.title} (${e.sha.slice(0, 7)})`),
          releaseUrl: `${repoUrl}/compare/${currentShort}...main`,
          canAutoUpdate: true,
          installMethod: info.installMethod,
        };
      }
    }

    // Check raw package.json version for archive installs
    const rawPkg = await fetchText(
      `https://raw.githubusercontent.com/${info.repo}/main/package.json`,
      8000
    );
    if (rawPkg.status === 200 && rawPkg.text) {
      const parsed = JSON.parse(rawPkg.text) as { version?: string };
      if (parsed.version && compareSemver(parsed.version, info.currentVersion) > 0) {
        return {
          ok: true,
          repo: info.repo,
          repoUrl,
          hasUpdate: true,
          source: "commit",
          updateId: `v${parsed.version}`,
          currentVersion: info.currentVersion,
          currentCommit: currentShort,
          latestVersion: `v${parsed.version}`,
          latestCommit: latestShort,
          publishedAt: latest.updated,
          releaseTitle: `v${parsed.version} (${latestShort})`,
          highlights: entries.slice(0, 6).map((e) => `${e.title} (${e.sha.slice(0, 7)})`),
          releaseUrl: `${repoUrl}/commits/main`,
          canAutoUpdate: true,
          installMethod: info.installMethod,
        };
      }
    }

    return {
      ok: true,
      repo: info.repo,
      repoUrl,
      hasUpdate: false,
      currentVersion: info.currentVersion,
      currentCommit: currentShort,
      latestCommit: latestShort,
      highlights: [],
      releaseUrl: repoUrl,
      canAutoUpdate: true,
      installMethod: info.installMethod,
    };
  } catch {
    return null;
  }
}

export async function checkForGithubUpdate(
  pluginRoot: string,
  overrideCommit?: string
): Promise<UpdateCheckResult> {
  const info = await resolveGithubRepo(pluginRoot);
  const currentCommit = overrideCommit || info.currentCommit;
  const currentShort = currentCommit ? currentCommit.slice(0, 7) : undefined;
  const repoUrl = `https://github.com/${info.repo}`;

  try {
    // 1. Check latest GitHub Release first (if any exists)
    const rel = await fetchGithubJson<{
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      draft?: boolean;
      prerelease?: boolean;
    }>(`https://api.github.com/repos/${info.repo}/releases/latest`);

    if (rel.status === 200 && rel.data && rel.data.tag_name && !rel.data.draft) {
      const latestTag = rel.data.tag_name.trim();
      if (compareSemver(latestTag, info.currentVersion) > 0) {
        const body = (rel.data.body || "").trim();
        return {
          ok: true,
          repo: info.repo,
          repoUrl,
          hasUpdate: true,
          source: "release",
          updateId: latestTag,
          currentVersion: info.currentVersion,
          currentCommit: currentShort,
          latestVersion: latestTag,
          publishedAt: rel.data.published_at,
          releaseTitle: rel.data.name || latestTag,
          releaseNotes: body || undefined,
          highlights: body ? extractHighlightsFromNotes(body) : [rel.data.name || latestTag],
          releaseUrl: rel.data.html_url || `${repoUrl}/releases/latest`,
          canAutoUpdate: true,
          installMethod: info.installMethod,
        };
      }
    }

    // 2. Compare against main branch commits so regular git pushes notify users too!
    const headRes = await fetchGithubJson<{
      sha?: string;
      html_url?: string;
      commit?: { message?: string; committer?: { date?: string } };
    }>(`https://api.github.com/repos/${info.repo}/commits/main`);

    if (headRes.status !== 200 || !headRes.data?.sha) {
      // GitHub REST API rate-limited (403) or unavailable -> use zero-rate-limit fallbacks!
      const gitFb = await checkViaGitFallback(pluginRoot, info, currentCommit);
      if (gitFb) return gitFb;
      const atomFb = await checkViaAtomFallback(info, currentCommit);
      if (atomFb) return atomFb;

      return {
        ok: false,
        repo: info.repo,
        repoUrl,
        hasUpdate: false,
        currentVersion: info.currentVersion,
        currentCommit: currentShort,
        highlights: [],
        canAutoUpdate: true,
        installMethod: info.installMethod,
        error: `GitHub API returned HTTP ${headRes.status}`,
      };
    }

    const latestSha = headRes.data.sha;
    const latestShort = latestSha.slice(0, 7);

    if (currentCommit && latestSha.startsWith(currentCommit)) {
      return {
        ok: true,
        repo: info.repo,
        repoUrl,
        hasUpdate: false,
        currentVersion: info.currentVersion,
        currentCommit: currentShort,
        latestCommit: latestShort,
        highlights: [],
        releaseUrl: repoUrl,
        canAutoUpdate: true,
        installMethod: info.installMethod,
      };
    }

    if (currentCommit) {
      const cmp = await fetchGithubJson<{
        status?: string;
        ahead_by?: number;
        html_url?: string;
        commits?: Array<{
          sha?: string;
          commit?: { message?: string; committer?: { date?: string } };
        }>;
      }>(`https://api.github.com/repos/${info.repo}/compare/${encodeURIComponent(currentCommit)}...main`);

      if (cmp.status === 200 && cmp.data) {
        const aheadBy = cmp.data.ahead_by ?? 0;
        // Only notify if remote main is strictly ahead (never notify author with unpushed local commits)
        if ((cmp.data.status === "ahead" || cmp.data.status === "diverged") && aheadBy > 0) {
          const commits = (cmp.data.commits || []).slice(-12).reverse();
          const highlights = commits
            .map((c) => {
              const firstLine = (c.commit?.message || "").split(/\r?\n/)[0].trim();
              const short = (c.sha || "").slice(0, 7);
              return firstLine ? (short ? `${firstLine} (${short})` : firstLine) : "";
            })
            .filter(Boolean);
          return {
            ok: true,
            repo: info.repo,
            repoUrl,
            hasUpdate: true,
            source: "commit",
            updateId: latestShort,
            currentVersion: info.currentVersion,
            currentCommit: currentShort,
            latestCommit: latestShort,
            aheadBy,
            publishedAt: headRes.data.commit?.committer?.date,
            releaseTitle: `main · ${latestShort} (+${aheadBy})`,
            highlights: highlights.length > 0 ? highlights : [(headRes.data.commit?.message || "").split("\n")[0]],
            releaseUrl: cmp.data.html_url || `${repoUrl}/commits/main`,
            canAutoUpdate: true,
            installMethod: info.installMethod,
          };
        }
        return {
          ok: true,
          repo: info.repo,
          repoUrl,
          hasUpdate: false,
          currentVersion: info.currentVersion,
          currentCommit: currentShort,
          latestCommit: latestShort,
          highlights: [],
          releaseUrl: repoUrl,
          canAutoUpdate: true,
          installMethod: info.installMethod,
        };
      }
      // Compare endpoint rate-limited -> fall back cleanly
      const gitFb = await checkViaGitFallback(pluginRoot, info, currentCommit);
      if (gitFb) return gitFb;
      const atomFb = await checkViaAtomFallback(info, currentCommit);
      if (atomFb) return atomFb;
    }

    // No local git commit (archive install) and no newer semver release -> check package.json on main
    const remotePkgRes = await fetchGithubJson<{ content?: string }>(
      `https://api.github.com/repos/${info.repo}/contents/package.json?ref=main`
    );
    if (remotePkgRes.status === 200 && remotePkgRes.data?.content) {
      try {
        const remotePkg = JSON.parse(
          Buffer.from(remotePkgRes.data.content, "base64").toString("utf8")
        ) as { version?: string };
        if (remotePkg.version && compareSemver(remotePkg.version, info.currentVersion) > 0) {
          const firstMsg = (headRes.data.commit?.message || "").split(/\r?\n/)[0].trim();
          return {
            ok: true,
            repo: info.repo,
            repoUrl,
            hasUpdate: true,
            source: "commit",
            updateId: `v${remotePkg.version}`,
            currentVersion: info.currentVersion,
            latestVersion: `v${remotePkg.version}`,
            latestCommit: latestShort,
            publishedAt: headRes.data.commit?.committer?.date,
            releaseTitle: `v${remotePkg.version} (${latestShort})`,
            highlights: firstMsg ? [firstMsg] : [],
            releaseUrl: `${repoUrl}/commits/main`,
            canAutoUpdate: true,
            installMethod: info.installMethod,
          };
        }
      } catch {
        // ignore parse error
      }
    }

    return {
      ok: true,
      repo: info.repo,
      repoUrl,
      hasUpdate: false,
      currentVersion: info.currentVersion,
      currentCommit: currentShort,
      latestCommit: latestShort,
      highlights: [],
      releaseUrl: repoUrl,
      canAutoUpdate: true,
      installMethod: info.installMethod,
    };
  } catch (err) {
    return {
      ok: false,
      repo: info.repo,
      repoUrl,
      hasUpdate: false,
      currentVersion: info.currentVersion,
      currentCommit: currentShort,
      highlights: [],
      canAutoUpdate: true,
      installMethod: info.installMethod,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function applyGithubUpdate(
  pluginRoot: string,
  targetRef?: string
): Promise<UpdateApplyResult> {
  const info = await resolveGithubRepo(pluginRoot);

  if (info.installMethod === "git") {
    try {
      const dirty = await runGit(pluginRoot, ["status", "--porcelain", "--untracked-files=no"], 6000);
      if (dirty.length > 0) {
        return {
          ok: false,
          method: "git",
          error: "本地插件目录存在未提交修改，为保护你的改动已取消自动覆盖。请手动执行 git pull。",
        };
      }
      await runGit(pluginRoot, ["fetch", "origin", "main", "--tags"], 25000);
      await runGit(pluginRoot, ["pull", "--ff-only", "origin", "main"], 25000);
      const newSha = await runGit(pluginRoot, ["rev-parse", "--short", "HEAD"], 5000);
      const pkg = await readLocalPkgInfo(pluginRoot);
      scheduleHotMcpRefresh();
      return {
        ok: true,
        method: "git",
        newVersion: pkg.version,
        newCommit: newSha,
        needsReload: true,
      };
    } catch (err) {
      return {
        ok: false,
        method: "git",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Archive (ZIP/tarball) installation fallback: download & extract pre-built repo cleanly
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-ft-update-"));
  try {
    const ref = targetRef && /^[A-Za-z0-9_.-]+$/.test(targetRef) ? targetRef : "main";
    // codeload/archive URL has no GitHub REST API rate limit!
    const tarUrl = ref.startsWith("v")
      ? `https://github.com/${info.repo}/archive/refs/tags/${encodeURIComponent(ref)}.tar.gz`
      : `https://github.com/${info.repo}/archive/refs/heads/${encodeURIComponent(ref)}.tar.gz`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    let buf: Buffer;
    try {
      const res = await fetch(tarUrl, { headers: GITHUB_HEADERS, signal: ctrl.signal });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }

    const tarFile = path.join(tmpDir, "update.tar.gz");
    const extractDir = path.join(tmpDir, "extracted");
    await fs.writeFile(tarFile, buf);
    await fs.mkdir(extractDir, { recursive: true });
    await execFileAsync("tar", ["-xzf", tarFile, "-C", extractDir], { timeout: 20000 });

    const topEntries = await fs.readdir(extractDir);
    const srcRoot = topEntries.length > 0 ? path.join(extractDir, topEntries[0]) : extractDir;
    const itemsToCopy = [
      "dist",
      "src",
      "assets",
      "scripts",
      "plugin.json",
      "mcp_config.json",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "README.md",
      "README.zh-CN.md",
      "README.ja.md",
      "README.ko.md",
      "LICENSE",
    ];
    for (const item of itemsToCopy) {
      const from = path.join(srcRoot, item);
      if (await pathExists(from)) {
        const to = path.join(pluginRoot, item);
        await fs.cp(from, to, { recursive: true, force: true });
      }
    }

    const pkg = await readLocalPkgInfo(pluginRoot);
    scheduleHotMcpRefresh();
    return {
      ok: true,
      method: "archive",
      newVersion: pkg.version,
      needsReload: true,
    };
  } catch (err) {
    return {
      ok: false,
      method: "archive",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function scheduleHotMcpRefresh(): void {
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!token) return;
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || "localhost:5387";
  setTimeout(() => {
    void fetch(`http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-codeium-csrf-token": token,
      },
      body: JSON.stringify({ serverName: "file-tree_file_tree" }),
    }).catch(() => {});
  }, 700);
}
