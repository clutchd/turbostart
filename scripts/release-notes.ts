import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option, Schema } from "effect";

const DEFAULT_MODEL = "openai/gpt-6.1-terra";
const GATEWAY_URL = "https://ai-gateway.vercel.sh/v1/chat/completions";
const PR_BODY_LIMIT = 300;
const PR_NUMBER = /\(#(\d+)\)$/;

const SUMMARY_PROMPT = `Write up to 7 concise release highlight bullets for end users.

Give a change a bullet only when it lets users do something new, removes a real limitation, or fixes a broken workflow users would notice. Judge the actual outcome regardless of commit prefix. Skip internal refactors, CI/workflow tweaks, docs, tests, and routine dependency bumps unless they fix a user-facing issue. Group commits that deliver the same user outcome. Seven is a ceiling; stop when qualifying changes run out, even if that leaves zero bullets.

Each bullet has a short "label" (plain text, no final period) and "detail" (one plain sentence, at most 20 words, active voice, no PR numbers, no hype, no em dashes), plus "commits" (the 1-based bracketed input numbers it covers).

Return JSON only: { "highlights": [{ "label": "...", "detail": "...", "commits": [1] }] }.`;

const NonEmptyText = Schema.String.check(Schema.isMinLength(1));

const HighlightSchema = Schema.Struct({
  label: NonEmptyText,
  detail: NonEmptyText,
  commits: Schema.Array(Schema.Int).check(Schema.isMinLength(1)),
});

const HighlightsResponse = Schema.fromJsonString(
  Schema.Struct({ highlights: Schema.Array(HighlightSchema) }),
);

const CompareResponse = Schema.fromJsonString(
  Schema.Struct({
    commits: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          commit: Schema.Struct({
            message: Schema.String,
            author: Schema.optionalKey(
              Schema.NullOr(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
            ),
          }),
          author: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                login: Schema.optionalKey(Schema.String),
                type: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);

const PullRequestEntrySchema = Schema.Struct({
  body: Schema.optionalKey(Schema.String),
  additions: Schema.optionalKey(Schema.Number),
  deletions: Schema.optionalKey(Schema.Number),
  changedFiles: Schema.optionalKey(Schema.Number),
});

const PullRequestBatchResponse = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.optionalKey(
      Schema.Struct({
        repository: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.NullOr(PullRequestEntrySchema)),
        ),
      }),
    ),
  }),
);

const GatewayResponse = Schema.Struct({
  choices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        message: Schema.optionalKey(
          Schema.Struct({
            content: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  ),
});

const GeneratedNotesResponse = Schema.fromJsonString(Schema.Struct({ body: Schema.String }));

export interface ReleaseCommit {
  subject: string;
  authorLogin?: string;
  authorName: string;
  isBot: boolean;
}

export interface PullRequestInfo {
  body: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}
export type Highlight = typeof HighlightSchema.Type;

export function trimPullRequestBody(body: string, limit = PR_BODY_LIMIT): string {
  const [prose = ""] = body.split(
    /\n(?:#+\s*|\*\*)(?:Verification|Test(?:ing)?|Screenshots|Check on preview|Merge danger)\b/i,
  );
  const text = prose
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^\s*[!|#<]/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

export function parseHighlights(raw: string, commitCount: number): Highlight[] | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const decoded = Schema.decodeUnknownOption(HighlightsResponse)(cleaned);
  if (Option.isNone(decoded)) return null;

  const result: Highlight[] = [];
  for (const item of decoded.value.highlights.slice(0, 7)) {
    const label = item.label.trim();
    const detail = item.detail.trim();
    if (!label || !detail) return null;
    if (item.commits.some((id) => id < 1 || id > commitCount)) return null;
    result.push({ label, detail, commits: [...item.commits] });
  }
  return result;
}

export function formatSummary(commits: ReleaseCommit[], highlights: Highlight[]): string {
  const covered = new Set(highlights.flatMap((h) => h.commits));
  const bullets = highlights.map((h) => `- **${h.label.replace(/\.$/, "")}.** ${h.detail}`);

  const remaining = commits.flatMap((c, i) => {
    if (covered.has(i + 1)) return [];
    const kind = /^(fix|perf)(?:\([^)]*\))?!?:/i.exec(c.subject)?.[1]?.toLowerCase();
    return kind ? [kind] : [];
  });
  if (remaining.length === 0) return bullets.join("\n");

  const count = remaining.length;
  let kind = "bug fixes and performance improvements";
  if (!remaining.includes("perf")) kind = count === 1 ? "bug fix" : "bug fixes";
  if (!remaining.includes("fix")) {
    kind = count === 1 ? "performance improvement" : "performance improvements";
  }
  return bullets.length
    ? `${bullets.join("\n")}\n\n### Plus ${count} more ${kind}.`
    : `**${count} ${kind}.**`;
}

export function assembleReleaseNotes(
  tag: string,
  commits: ReleaseCommit[],
  summary: string,
  fullChangelog: string,
): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const contributors = new Set(
    commits.flatMap((c) => (c.isBot ? [] : [c.authorLogin || c.authorName])),
  ).size;
  const header =
    contributors > 1
      ? `**${tag}** · ${plural(commits.length, "change")} from ${plural(contributors, "contributor")}`
      : `**${tag}** · ${plural(commits.length, "change")}`;
  const folded = `<details>\n<summary>Full changelog</summary>\n\n${fullChangelog.trim()}\n\n</details>\n`;
  return [header, summary, folded].filter(Boolean).join("\n\n");
}

function gh(...args: string[]): string {
  const res = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`gh ${args[0]} failed: ${res.stderr.toString().trim()}`);
  }
  return res.stdout.toString();
}

function resolveCanaryTag(repo: string) {
  const now = new Date();
  const prefix = `v${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.`;
  const tags = gh("api", "--paginate", `repos/${repo}/tags`, "--jq", ".[].name")
    .split("\n")
    .filter(Boolean);

  const maxNumber = (re: RegExp) =>
    tags.reduce((max, name) => {
      const m = re.exec(name);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);

  const esc = prefix.replaceAll(".", "\\.");
  const nextProd = `${prefix}${maxNumber(new RegExp(`^${esc}(\\d+)$`)) + 1}`;
  const canaryEsc = `${nextProd}-canary.`.replaceAll(".", "\\.");
  const tag = `${nextProd}-canary.${maxNumber(new RegExp(`^${canaryEsc}(\\d+)$`)) + 1}`;
  const prevTag = gh(
    "api",
    `repos/${repo}/releases?per_page=10`,
    "--jq",
    "map(select(.draft | not)) | .[0].tag_name // empty",
  ).trim();
  return { tag, prevTag };
}

function readCommits(repo: string, prevTag: string, sha: string): ReleaseCommit[] {
  const decoded = Schema.decodeUnknownSync(CompareResponse)(
    gh("api", `repos/${repo}/compare/${prevTag}...${sha}`),
  );
  return (decoded.commits ?? []).map((entry) => {
    const subject = entry.commit.message.split("\n")[0] ?? "";
    const login = entry.author?.login;
    const name = entry.commit.author?.name ?? login ?? "unknown";
    const isBot =
      entry.author?.type === "Bot" || (login?.endsWith("[bot]") ?? false) || name.endsWith("[bot]");
    return { subject, authorLogin: login, authorName: name, isBot };
  });
}

function readPullRequests(repo: string, numbers: number[]): Map<number, PullRequestInfo> {
  const map = new Map<number, PullRequestInfo>();
  if (numbers.length === 0) return map;
  const [owner, name] = repo.split("/");
  for (let i = 0; i < numbers.length; i += 100) {
    const batch = numbers.slice(i, i + 100);
    const fields = batch
      .map(
        (n) =>
          `pr${n}: issueOrPullRequest(number: ${n}) { ... on PullRequest { body additions deletions changedFiles } }`,
      )
      .join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    try {
      const decoded = Schema.decodeUnknownSync(PullRequestBatchResponse)(
        gh("api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`),
      );
      for (const [alias, pr] of Object.entries(decoded.data?.repository ?? {})) {
        if (
          pr &&
          pr.body !== undefined &&
          pr.additions !== undefined &&
          pr.deletions !== undefined &&
          pr.changedFiles !== undefined
        ) {
          map.set(Number(alias.slice(2)), {
            body: pr.body,
            additions: pr.additions,
            deletions: pr.deletions,
            changedFiles: pr.changedFiles,
          });
        }
      }
    } catch (err) {
      console.warn("Skipping PR body batch:", err);
    }
  }
  return map;
}

async function generateSummary(
  commits: ReleaseCommit[],
  prs: Map<number, PullRequestInfo>,
): Promise<string | null> {
  const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey || commits.length === 0) return null;

  const input = commits
    .map((commit, i) => {
      const n = PR_NUMBER.exec(commit.subject);
      const pr = n ? prs.get(Number(n[1])) : undefined;
      const head = pr
        ? `[${i + 1}] ${commit.subject} [+${pr.additions} -${pr.deletions}, ${pr.changedFiles} files]`
        : `[${i + 1}] ${commit.subject}`;
      const body = pr ? trimPullRequestBody(pr.body) : "";
      return body ? `${head}\n  > ${body}` : head;
    })
    .join("\n");

  const model = process.env.AI_GATEWAY_MODEL?.trim() || DEFAULT_MODEL;
  const res = await fetch(GATEWAY_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SUMMARY_PROMPT },
        { role: "user", content: `Choose highlights as JSON from these commits:\n${input}` },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`AI Gateway returned ${res.status}`);
  const payload = Schema.decodeUnknownOption(GatewayResponse)(await res.json());
  if (Option.isNone(payload)) return null;
  const content = payload.value.choices?.[0]?.message?.content?.trim();
  if (!content) return null;

  const highlights = parseHighlights(content, commits.length);
  if (!highlights) return null;
  return formatSummary(commits, highlights);
}

async function buildNotes(
  repo: string,
  tag: string,
  sha: string,
  prevTag: string,
): Promise<string | null> {
  if (!prevTag || !process.env.AI_GATEWAY_API_KEY?.trim()) return null;
  try {
    const commits = readCommits(repo, prevTag, sha);
    if (commits.length === 0) return null;

    const prNumbers = [
      ...new Set(
        commits.flatMap((c) => {
          const m = PR_NUMBER.exec(c.subject);
          return m ? [Number(m[1])] : [];
        }),
      ),
    ];
    const prs = readPullRequests(repo, prNumbers);
    const summary = await generateSummary(commits, prs);
    if (summary === null) return null;

    const generated = Schema.decodeUnknownSync(GeneratedNotesResponse)(
      gh(
        "api",
        `repos/${repo}/releases/generate-notes`,
        "-f",
        `tag_name=${tag}`,
        "-f",
        `target_commitish=${sha}`,
        "-f",
        `previous_tag_name=${prevTag}`,
      ),
    );

    return assembleReleaseNotes(tag, commits, summary, generated.body);
  } catch (err) {
    console.warn("Custom release notes unavailable, falling back to GitHub notes:", err);
    return null;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? "" : (args[i + 1] ?? "");
  };

  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!repo) throw new Error("Missing GITHUB_REPOSITORY.");
  const canary = args.includes("--canary");
  const dryRun = args.includes("--dry-run");
  const sha = flag("--sha");
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Expected 40-char SHA, got: ${sha}`);

  let tag = flag("--tag");
  let prevTag = flag("--prev-tag");
  if (canary) {
    const resolved = resolveCanaryTag(repo);
    tag = resolved.tag;
    prevTag = prevTag || resolved.prevTag;
  }
  if (!tag) throw new Error("Pass --tag <tag> or --canary.");

  const notes = await buildNotes(repo, tag, sha, prevTag);
  if (dryRun) {
    console.log(`TAG=${tag} PRERELEASE=${canary} PREV=${prevTag || "(none)"}`);
    console.log(notes ?? "(fallback: gh release create --generate-notes)");
    process.exit(0);
  }

  const cmd = ["release", "create", tag, "-R", repo, "--target", sha, "--title", tag];
  if (canary) cmd.push("--prerelease");
  if (notes) {
    const dir = mkdtempSync(join(tmpdir(), "release-notes-"));
    try {
      const file = join(dir, "notes.md");
      writeFileSync(file, notes);
      gh(...cmd, "--notes-file", file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    cmd.push("--generate-notes");
    if (prevTag) cmd.push("--notes-start-tag", prevTag);
    gh(...cmd);
  }
  console.log(`Published ${tag} (${sha})`);
}
