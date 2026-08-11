import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findForbiddenRepositoryContent } from "./check-repository.mjs";

const exactPaths = new Set([
  ".github/workflows/ci.yml",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
  ".github/pull_request_template.md",
  ".gitignore",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "README.zh-TW.md",
  "SECURITY.md",
  "app/build.gradle.kts",
  "build.gradle.kts",
  "docs/README.md",
  "docs/agent-install.md",
  "gradle.properties",
  "gradlew",
  "gradlew.bat",
  "package-lock.json",
  "package.json",
  "scripts/ci-scope.mjs",
  "scripts/check-docs.mjs",
  "scripts/check-debug-apk.mjs",
  "scripts/check-public-repository.mjs",
  "scripts/check-repository.mjs",
  "scripts/install-debug.ps1",
  "scripts/sync-denden-skill.mjs",
  "scripts/verify-change.mjs",
  "settings.gradle.kts",
]);

const allowedPrefixes = [
  "app/schemas/",
  "app/src/androidTest/",
  "app/src/main/",
  "app/src/test/",
  "cli/",
  "docs/assets/screenshots/en/",
  "docs/assets/screenshots/zh-TW/",
  "docs/assets/video/",
  "docs/en/",
  "docs/zh-TW/",
  "gradle/wrapper/",
  "integrations/",
  "skills/denden-setup/",
  "skills/denden/",
];

const requiredPaths = [
  ".github/workflows/ci.yml",
  ".gitignore",
  "LICENSE",
  "README.md",
  "README.zh-TW.md",
  "SECURITY.md",
  "docs/README.md",
  "docs/agent-install.md",
  "docs/en/index.md",
  "docs/zh-TW/index.md",
  "package-lock.json",
  "package.json",
];

const forbiddenPatterns = [
  /(^|\/)\.agents\//,
  /(^|\/)\.adw\//,
  /(^|\/)\.codex\//,
  /(^|\/)(?:AGENTS|CONTEXT|LESSONS|spec)\.md$/i,
  /^design\//,
  /^docs\/(?:adr|agent-retro)\//,
  /^docs\/(?:demo-storyboard|manual-acceptance|release-checklist)\.md$/,
  /OpenDesignVisualAcceptanceTest\.kt$/,
  /stitch/i,
  /(?:^|\/)(?:google-services\.json|\.denden\.json)$/i,
  /\.(?:jks|keystore|p12|pfx|pem|key)$/i,
];

const maxBlobBytes = 5 * 1024 * 1024;
const maxBatchBytes = 32 * 1024 * 1024;

function normalizePath(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isForbiddenPublicPath(value) {
  const path = normalizePath(value);
  return forbiddenPatterns.some((pattern) => pattern.test(path));
}

export function isAllowedPublicPath(value) {
  const path = normalizePath(value);
  if (!path || path.startsWith("/") || path.split("/").includes("..") || isForbiddenPublicPath(path)) return false;
  return exactPaths.has(path) || allowedPrefixes.some((prefix) => path.startsWith(prefix));
}

export function findUnreviewedPublicPaths(paths, candidates) {
  const manifest = new Set(paths);
  return [...new Set(candidates)]
    .filter((path) => isAllowedPublicPath(path) && !manifest.has(path))
    .sort();
}

function git(args, cwd, options = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", ...options });
}

function parseExpectedCommits(argv) {
  const index = argv.indexOf("--expected-commits");
  if (index === -1) return null;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error("--expected-commits 必須是正整數");
  return value;
}

function inspectBlobBatch(entries, failures, cwd) {
  if (!entries.length) return;
  const input = `${entries.map(({ oid }) => oid).join("\n")}\n`;
  const expectedBytes = entries.reduce((sum, { size }) => sum + size, 0);
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: Buffer.from(input, "utf8"),
    maxBuffer: expectedBytes + entries.length * 128 + 1024,
  });
  let offset = 0;
  for (const entry of entries) {
    const headerEnd = output.indexOf(10, offset);
    if (headerEnd === -1) throw new Error(`無法解析 blob 批次輸出：${entry.oid}`);
    const header = output.subarray(offset, headerEnd).toString("utf8");
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (!match || match[1] !== entry.oid || Number(match[2]) !== entry.size) {
      throw new Error(`blob 批次輸出不符：${entry.oid}`);
    }
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + entry.size;
    if (contentEnd >= output.length || output[contentEnd] !== 10) {
      throw new Error(`blob 批次內容不完整：${entry.oid}`);
    }
    const bytes = output.subarray(contentStart, contentEnd);
    if (!bytes.includes(0)) {
      for (const label of findForbiddenRepositoryContent(bytes.toString("utf8"))) {
        failures.push(`${entry.path}: 歷史物件疑似 ${label}`);
      }
    }
    offset = contentEnd + 1;
  }
}

function inspectHistoricalBlobs(objectLines, failures, cwd) {
  const objects = objectLines.map((line) => {
    const separator = line.indexOf(" ");
    return {
      oid: separator === -1 ? line : line.slice(0, separator),
      path: separator === -1 ? line : line.slice(separator + 1),
    };
  });
  if (!objects.length) return;

  const metadata = git(
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    cwd,
    { input: `${objects.map(({ oid }) => oid).join("\n")}\n` },
  ).trim().split(/\r?\n/);
  if (metadata.length !== objects.length) throw new Error("物件批次中繼資料數量不符");

  let batch = [];
  let batchBytes = 0;
  const flush = () => {
    inspectBlobBatch(batch, failures, cwd);
    batch = [];
    batchBytes = 0;
  };
  for (let index = 0; index < objects.length; index += 1) {
    const match = /^([0-9a-f]+) (\S+) (\d+)$/.exec(metadata[index]);
    if (!match || match[1] !== objects[index].oid) throw new Error(`無法解析物件中繼資料：${objects[index].oid}`);
    if (match[2] !== "blob") continue;
    const size = Number(match[3]);
    if (size > maxBlobBytes) {
      failures.push(`${objects[index].path}: blob 超過 5 MiB，需人工審核`);
      continue;
    }
    if (batch.length && batchBytes + size > maxBatchBytes) flush();
    batch.push({ ...objects[index], size });
    batchBytes += size;
  }
  flush();
}

export function inspectPublicRepository(expectedCommits = null, cwd = process.cwd()) {
  const failures = [];
  const indexLines = git(["ls-files", "--stage", "-z"], cwd).split("\0").filter(Boolean);
  const paths = new Set();
  for (const line of indexLines) {
    const match = /^(\d+) [0-9a-f]+ \d+\t(.+)$/.exec(line);
    if (!match) {
      failures.push(`無法解析 index：${line}`);
      continue;
    }
    const [, mode, path] = match;
    paths.add(path);
    if (mode === "120000") failures.push(`${path}: 公開 tree 禁止符號連結`);
    if (!isAllowedPublicPath(path)) failures.push(`${path}: 不在公開 allowlist`);
  }
  for (const path of requiredPaths) if (!paths.has(path)) failures.push(`${path}: 缺少必要公開檔案`);

  const commits = git(["rev-list", "--all"], cwd).trim().split(/\r?\n/).filter(Boolean);
  if (expectedCommits != null && commits.length !== expectedCommits) {
    failures.push(`公開歷史應有 ${expectedCommits} 個 commit，目前為 ${commits.length}`);
  }
  const historicalPaths = new Set(
    git(["log", "--all", "--root", "-m", "--format=", "--name-only", "--no-renames", "-z"], cwd)
      .split("\0").filter(Boolean),
  );
  for (const path of historicalPaths) {
    if (!isAllowedPublicPath(path)) failures.push(`${path}: 歷史含非公開路徑`);
  }

  const refs = git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"], cwd)
    .trim().split(/\r?\n/).filter(Boolean);
  for (const ref of refs) {
    if (/(^|\/)dev$/.test(ref)) failures.push(`${ref}: 公開 repository 禁止 dev 分支`);
    if (ref.startsWith("refs/tags/") && !new Set(["refs/tags/v1.0.0", "refs/tags/v1.0.1", "refs/tags/v1.0.2", "refs/tags/v1.0.3"]).has(ref)) {
      failures.push(`${ref}: 非預期公開 tag`);
    }
  }

  const objects = git(["rev-list", "--objects", "--all"], cwd).trim().split(/\r?\n/).filter(Boolean);
  inspectHistoricalBlobs(objects, failures, cwd);
  return failures;
}

async function main() {
  const failures = inspectPublicRepository(parseExpectedCommits(process.argv.slice(2)));
  if (failures.length) {
    console.error([...new Set(failures)].join("\n"));
    process.exitCode = 1;
  } else {
    console.log("public tree and history check passed");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
