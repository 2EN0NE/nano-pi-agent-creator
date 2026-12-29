import { execFile } from "node:child_process";

const languages: Readonly<Record<string, string>> = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python", go: "Go", rs: "Rust", sh: "Shell", bash: "Shell", rb: "Ruby",
  java: "Java", kt: "Kotlin", swift: "Swift", cs: "C#", c: "C", h: "C",
  cpp: "C++", cc: "C++", hpp: "C++", php: "PHP", lua: "Lua", zig: "Zig",
  ex: "Elixir", exs: "Elixir", scala: "Scala", vue: "Vue", svelte: "Svelte",
};
const excluded = /(?:^|\/)(?:vendor|vendored|third[-_]party|upstream|node_modules|\.venv|dist|build|target|generated|__generated__|coverage)(?:\/|$)|\.(?:min|generated|gen)\.[^/]+$|(?:^|\/)[^/]*\.pb\.go$/i;
const manifest = /(?:^|\/)(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Package\.swift|mix\.exs|[^/]+\.csproj)$/;

export type RepositorySummary = "未知" | {
  sourceFiles: number;
  codeLines: number;
  languages: Record<string, number>;
  packageOrModuleCount: number;
};

function git(cwd: string, signal: AbortSignal, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args], {
      signal, timeout: 2_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
    }, (error, stdout) => {
      if (!error || (args[0] === "grep" && error.code === 1)) resolve(stdout);
      else reject(error);
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

function sourceLanguage(path: string): string | undefined {
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}

async function ignoredAttributes(cwd: string, signal: AbortSignal, commit: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const values = (await git(cwd, signal, ["check-attr", `--source=${commit}`, "--stdin", "-z", "linguist-generated", "linguist-vendored"], `${paths.join("\0")}\0`)).split("\0");
  if (values.pop() !== "" || values.length !== paths.length * 6) throw new Error("Incomplete Git attributes");
  const ignored = new Set<string>();
  for (let index = 0; index < values.length; index += 3) {
    if (values[index + 2] === "set" || values[index + 2] === "true") ignored.add(values[index]!);
  }
  return ignored;
}

/** Read committed objects only. Counts nonblank physical source lines without returning file names or content. */
export async function summarizeRepository(cwd: string, signal: AbortSignal): Promise<RepositorySummary> {
  try {
    const commit = (await git(cwd, signal, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit)) return "未知";
    const entries = (await git(cwd, signal, ["ls-tree", "--full-tree", "-r", "-z", commit])).split("\0");
    const paths = entries.filter(entry => /^100(?:644|755) blob /.test(entry)).map(entry => entry.slice(entry.indexOf("\t") + 1))
      .filter(path => !excluded.test(path) && (sourceLanguage(path) || manifest.test(path)));
    const ignored = await ignoredAttributes(cwd, signal, commit, paths);
    const summary = { sourceFiles: 0, codeLines: 0, languages: Object.create(null) as Record<string, number>, packageOrModuleCount: 0 };
    const sources = new Set<string>();
    const modules = new Set<string>();
    for (const path of paths) {
      if (ignored.has(path)) continue;
      if (manifest.test(path)) modules.add(path.slice(0, path.lastIndexOf("/") + 1));
      else {
        const language = sourceLanguage(path)!;
        sources.add(path);
        summary.sourceFiles++;
        summary.languages[language] = (summary.languages[language] ?? 0) + 1;
      }
    }
    if (sources.size) {
      const prefix = `${commit}:`;
      const counts = (await git(cwd, signal, ["grep", "--full-name", "--no-textconv", "-c", "-z", "-I", "[^[:space:]]", commit, "--", ...Object.keys(languages).map(ext => `:(top,icase)*.${ext}`)]));
      for (const [, path, count] of counts.matchAll(/([^\0]+)\0(\d+)\n/g)) {
        if (path?.startsWith(prefix) && sources.has(path.slice(prefix.length))) summary.codeLines += Number(count);
      }
    }
    return { ...summary, languages: Object.fromEntries(Object.entries(summary.languages).sort(([a], [b]) => a.localeCompare(b, "en"))), packageOrModuleCount: modules.size };
  } catch {
    return "未知";
  }
}
