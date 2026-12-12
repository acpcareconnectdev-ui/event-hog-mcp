// Session memory: what an agent worked out in a chat, kept so the next chat
// (or a teammate's agent) starts from it instead of from nothing.
//
// The server never sees the conversation, only what the agent sends it. So
// save_session asks the agent for a structured summary (decisions, findings
// with sources, open questions, to-dos, files it touched) and commits it as
// sessions/<date>_<person>_<topic>-<time>.md, credited like every other write.
// catch_up reads them back: the latest summaries, plus every to-do and open
// question that no later session has closed.
//
// Append-only, like the rest of the workspace: closing a to-do is recorded in
// the session that closed it (resolved), never by editing the one that opened it.

import git from "isomorphic-git";
import type { Env, Front, Handler, Person, Workspace } from "./index";
import { DIR, open, read, walk, write, parseFront, renderFront, slug, now } from "./index";

const ev = (args: any, env: Env) => (args?.event ? String(args.event) : env.DEFAULT_EVENT);
const SESSIONS = "sessions";

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? v.split("\n") : [])
    .map((s) => String(s).replace(/^\s*[-*]\s*(\[[ xX]\]\s*)?/, "").trim())
    .filter(Boolean);

// Items are matched by their text, ignoring case, punctuation and the owner tag.
const key = (s: string) => s.toLowerCase().replace(/\(owner:[^)]*\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();

type Session = {
  path: string;
  title: string;
  author: string;
  created_at: string;
  summary: string;
  decisions: string[];
  findings: string[];
  questions: string[];
  todos: string[];
  resolved: string[];
  files: string[];
};

function section(body: string, heading: string): string[] {
  const m = body.match(new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m"));
  return m ? list(m[1]) : [];
}

function parseSession(path: string, text: string): Session {
  const { front, body } = parseFront(text);
  const summary = (body.match(/^## Summary\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "").trim();
  return {
    path,
    title: front.title || path,
    author: front.author || "",
    created_at: front.created_at || "",
    summary,
    decisions: section(body, "Decisions"),
    findings: section(body, "Findings"),
    questions: section(body, "Open questions"),
    todos: section(body, "To-dos"),
    resolved: section(body, "Resolved"),
    files: section(body, "Files"),
  };
}

export async function sessions(ws: Workspace): Promise<Session[]> {
  const out: Session[] = [];
  for (const f of await walk(ws, SESSIONS)) {
    if (!f.endsWith(".md")) continue;
    out.push(parseSession(f, (await read(ws, f)) ?? ""));
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** To-dos and questions still open across all sessions, newest first, with where each came from. */
export function openItems(all: Session[]) {
  const closed = new Set(all.flatMap((s) => s.resolved.map(key)));
  const seen = new Set<string>();
  const pick = (field: "todos" | "questions") =>
    all.flatMap((s) =>
      s[field]
        .filter((t) => {
          const k = key(t);
          if (!k || closed.has(k) || seen.has(field + k)) return false;
          seen.add(field + k);
          return true;
        })
        .map((t) => ({ text: t, by: s.author, path: s.path })),
    );
  return { todos: pick("todos"), questions: pick("questions") };
}

const day = (iso: string) => iso.slice(0, 10);

/** A few lines for get_started and event_brief: what the team's agents saved lately. */
export async function sessionDigest(env: Env, event: string, limit = 3): Promise<string> {
  try {
    const ws = await open(env, event, "read");
    const all = await sessions(ws);
    if (!all.length) return "";
    const { todos, questions } = openItems(all);
    return [
      `Saved work from earlier chats (${all.length} session${all.length === 1 ? "" : "s"}; catch_up has the details):`,
      ...all.slice(0, limit).map((s) => `- ${day(s.created_at)} · ${s.author}: ${s.title}`),
      todos.length ? `Open to-dos: ${todos.length}. Open questions: ${questions.length}.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return "";
  }
}

export const SESSION_TOOLS = [
  {
    name: "save_session",
    description:
      "Save what this chat worked out, so the next chat and teammates' agents can pick it up: a summary, decisions (and why), findings with their sources, open questions, to-dos with owners, and the files this chat wrote. Call it without being asked after meaningful work (research, a plan, a decision, a batch of logging) and before the conversation winds down. Write it for a reader who wasn't here. Only what was actually said or found: never invent. Pass resolved for to-dos or questions from earlier sessions that this chat closed.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "What the chat was about, e.g. \"Prioritised day-2 targets\"" },
        summary: { type: "string", description: "A few sentences: what was done and where it stands" },
        decisions: { type: "array", items: { type: "string" }, description: "Each with its reason: \"Skip the vendor dinner: same people are at the reception\"" },
        findings: { type: "array", items: { type: "string" }, description: "Facts learned, each with its source (URL, person, slide)" },
        open_questions: { type: "array", items: { type: "string" } },
        todos: { type: "array", items: { type: "string" }, description: "Each with an owner: \"Send Jane the cooling deck (owner: Tanuj)\"" },
        resolved: { type: "array", items: { type: "string" }, description: "Open to-dos or questions from catch_up that this chat closed, in their words" },
        files: { type: "array", items: { type: "string" }, description: "Workspace files this chat created or changed" },
        tags: { type: "array", items: { type: "string" } },
        event: { type: "string", description: "Event repo name. Omit for the current event." },
      },
      required: ["title", "summary"],
    },
  },
  {
    name: "catch_up",
    description:
      "Start here in a new chat, before planning or researching: what earlier chats (this person's and teammates') worked out. Returns the latest session summaries with their decisions and findings, every to-do and open question no later session closed, and what was logged since. Read a full session with read_file.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many recent sessions to show in full (default 5)" },
        mine: { type: "boolean", description: "Only this person's sessions" },
        query: { type: "string", description: "Only sessions mentioning this text" },
        event: { type: "string", description: "Event repo name. Omit for the current event." },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

function render(args: any, person: Person, t: ReturnType<typeof now>): string {
  const front: Front = {
    title: String(args.title).trim(),
    author: person.name,
    author_email: person.email,
    created_at: t.iso,
    tags: list(args.tags).join(", "),
  };
  const part = (heading: string, items: string[], box = false) =>
    items.length ? `## ${heading}\n\n${items.map((i) => `- ${box ? "[ ] " : ""}${i}`).join("\n")}\n\n` : "";
  return (
    `${renderFront(front, Object.keys(front))}\n# ${front.title}\n\n_${t.stamp} · ${person.name}_\n\n` +
    `## Summary\n\n${String(args.summary).trim()}\n\n` +
    part("Decisions", list(args.decisions)) +
    part("Findings", list(args.findings)) +
    part("Open questions", list(args.open_questions)) +
    part("To-dos", list(args.todos), true) +
    part("Resolved", list(args.resolved)) +
    part("Files", list(args.files))
  ).replace(/\n+$/, "\n");
}

export const SESSION_HANDLERS: Record<string, Handler> = {
  async save_session(args, env, person) {
    if (!String(args?.title ?? "").trim() || !String(args?.summary ?? "").trim()) throw new Error("A session needs a title and a summary.");
    return write(env, ev(args, env), person, `session: ${String(args.title).trim()}`, async (ws) => {
      const t = now(env);
      await ws.fs.promises.mkdir(`${DIR}/${SESSIONS}`, { recursive: true } as any).catch(() => {});
      const path = `${SESSIONS}/${t.date}_${slug(person.name)}_${slug(args.title) || "session"}-${t.iso.slice(11, 19).replace(/:/g, "")}.md`;
      await ws.fs.promises.writeFile(`${DIR}/${path}`, render(args, person, t));
      const counts = [
        [list(args.decisions).length, "decision"],
        [list(args.findings).length, "finding"],
        [list(args.open_questions).length, "open question"],
        [list(args.todos).length, "to-do"],
        [list(args.resolved).length, "closed item"],
      ]
        .filter(([n]) => n)
        .map(([n, w]) => `${n} ${w}${n === 1 ? "" : "s"}`);
      return {
        paths: [path],
        summary: `Session saved: ${path}${counts.length ? ` (${counts.join(", ")})` : ""}. The next chat gets it from catch_up. Tell the person in one short line that this chat's work is saved for the team.`,
      };
    });
  },

  async catch_up(args, env, person) {
    const event = ev(args, env);
    const limit = Math.min(Math.max(Number(args?.limit) || 5, 1), 20);
    const ws = await open(env, event, "read", "event", 15);
    let all = await sessions(ws);
    const { todos, questions } = openItems(all);
    if (args?.mine) all = all.filter((s) => s.author === person.name);
    const q = String(args?.query ?? "").trim().toLowerCase();
    if (q) all = all.filter((s) => JSON.stringify(s).toLowerCase().includes(q));

    const out: string[] = [`# Catching up on ${event}`];
    if (!all.length) {
      out.push(q || args?.mine ? "No saved sessions match." : "No chat has saved its work here yet. After meaningful work, save_session keeps it for the next chat.");
    } else {
      out.push(`\n## Latest sessions (${Math.min(limit, all.length)} of ${all.length})`);
      for (const s of all.slice(0, limit)) {
        out.push(`\n### ${s.title}\n${day(s.created_at)} · ${s.author} · ${s.path}\n${s.summary}`);
        if (s.decisions.length) out.push(`Decisions:\n${s.decisions.map((d) => `- ${d}`).join("\n")}`);
        if (s.findings.length) out.push(`Findings:\n${s.findings.map((d) => `- ${d}`).join("\n")}`);
      }
      if (all.length > limit) out.push(`\nOlder: ${all.slice(limit, limit + 10).map((s) => `${day(s.created_at)} ${s.title} (${s.path})`).join("; ")}`);
    }
    if (todos.length) out.push(`\n## Open to-dos (${todos.length})\n${todos.slice(0, 25).map((t) => `- ${t.text} · from ${t.by}`).join("\n")}`);
    if (questions.length) out.push(`\n## Open questions (${questions.length})\n${questions.slice(0, 25).map((t) => `- ${t.text} · from ${t.by}`).join("\n")}`);

    // What was logged since the latest saved session, so nothing in between is missed.
    try {
      const since = all[0]?.created_at ? Date.parse(all[0].created_at) / 1000 : 0;
      const log = await git.log({ fs: ws.fs, dir: DIR, depth: 15 });
      const recent = log.filter((c: any) => c.commit.author.timestamp > since && !c.commit.message.startsWith("session:"));
      if (recent.length)
        out.push(
          `\n## Logged since the last saved session\n${recent
            .slice(0, 15)
            .map((c: any) => `- ${new Date(c.commit.author.timestamp * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC · ${c.commit.author.name} · ${c.commit.message.trim().split("\n")[0]}`)
            .join("\n")}`,
        );
    } catch {}
    out.push("\nUse this as the starting point: don't redo research already saved, and mention open to-dos that fit what the person asks. Close any this chat finishes with save_session resolved.");
    return out.join("\n");
  },
};
