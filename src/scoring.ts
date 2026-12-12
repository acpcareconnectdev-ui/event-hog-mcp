// Scoring: how well each person at an event fits what the team is there to do.
//
// 1. set_scoring_project saves the goal and its weighted criteria.
// 2. Research is saved per person with its sources (save_research, or the
//    scoring agent's own web search), so nobody looks someone up twice.
// 3. A judge rates each criterion 0 to 10 with a reason. The judge is either
//    the scoring agent (score_people, when ANTHROPIC_API_KEY is set: Claude with
//    a fixed prompt and web search, run by this server) or the chat's own model
//    (score_people hands it a batch; it answers with save_scores).
// 4. Code, not the model, works out the 0-100 total from the ratings and the
//    current weights, so every total is reproducible and a weight change
//    re-ranks everyone without asking the model again.
// 5. record_outcome keeps what came of it, so the weights can later be fitted
//    to what actually led to meetings and deals.
//
// Tables: migrations/0012_scoring.sql.

import Anthropic from "@anthropic-ai/sdk";
import type { Env, Handler, Person } from "./index";
import { ensureInstance, ensureOrg, findPerson } from "./crm";

const ev = (args: any, env: Env) => (args?.event ? String(args.event) : env.DEFAULT_EVENT);
const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

const DEFAULT_MODEL = "claude-opus-5-5";
const MAX_BATCH = 25;
const MAX_AGENT_BATCH = 10;
const AGENT_CONCURRENCY = 4;
const ROLES = ["buyer", "champion", "partner", "referral", "none"];
const LEVELS = ["high", "medium", "low"];
const OUTCOMES = ["met", "meeting_booked", "opportunity", "won", "no_fit"];
export const BANDS = { must: 80, good: 60 };

export type Criterion = { name: string; weight: number; description: string };
export type Project = { id: string; goal: string; criteria: Criterion[]; created_by: string; created_at: string };

// ---------------------------------------------------------------- the project

export async function currentProject(env: Env, instanceId: string | null): Promise<Project | null> {
  const row: any =
    (instanceId &&
      (await env.CRM.prepare("SELECT * FROM scoring_projects WHERE event_instance_id = ? ORDER BY created_at DESC LIMIT 1").bind(instanceId).first())) ||
    (await env.CRM.prepare("SELECT * FROM scoring_projects WHERE event_instance_id IS NULL ORDER BY created_at DESC LIMIT 1").first());
  if (!row) return null;
  return { id: row.id, goal: row.goal, criteria: JSON.parse(row.criteria_json), created_by: row.created_by, created_at: row.created_at };
}

/** 0-100 from 0-10 ratings and the weights. Criteria with no rating count as 0 and make the score stale. */
export function total(ratings: Record<string, number>, criteria: Criterion[]): number {
  const sum = criteria.reduce((s, c) => s + c.weight, 0) || 1;
  const got = criteria.reduce((s, c) => s + c.weight * clamp(Number(ratings[c.name] ?? 0)), 0);
  return Math.round((got / sum) * 10);
}

const clamp = (n: number) => (Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : 0);
const band = (n: number) => (n >= BANDS.must ? "must find" : n >= BANDS.good ? "good to meet" : "if you cross paths");

function parseCriteria(raw: unknown): Criterion[] {
  const list = Array.isArray(raw) ? raw : [];
  const out = list
    .map((c: any) => ({ name: String(c?.name ?? "").trim(), weight: Number(c?.weight), description: String(c?.description ?? "").trim() }))
    .filter((c) => c.name);
  if (out.length < 2 || out.length > 8) throw new Error("Give 2 to 8 criteria, each with a name, a weight and a description of what a 10 looks like.");
  if (new Set(out.map((c) => c.name.toLowerCase())).size !== out.length) throw new Error("Criteria names must differ.");
  for (const c of out) if (!(c.weight > 0)) throw new Error(`${c.name}: weight must be a positive number.`);
  const sum = out.reduce((s, c) => s + c.weight, 0);
  return out.map((c) => ({ ...c, weight: Math.round((c.weight / sum) * 1000) / 10 }));
}

// ---------------------------------------------------------------- people

/** The person's id in agnostic-crm, created if this is the first we hear of them. */
async function ensurePerson(env: Env, x: any, by: string, source: string): Promise<string> {
  const at = nowIso();
  const orgId = x.company ? await ensureOrg(env, String(x.company), source) : null;
  const found = await findPerson(env, { name: x.name, linkedin: x.linkedin, email: x.email }, orgId);
  if (found) return found;
  // Same name with no company to tell them apart: reuse only if exactly one exists.
  if (!orgId) {
    const { results } = await env.CRM.prepare("SELECT id FROM persons WHERE lower(name) = lower(?) LIMIT 2").bind(String(x.name).trim()).all();
    if (results?.length === 1) return (results[0] as any).id;
  }
  const id = uuid();
  const stmts: any[] = [
    env.CRM.prepare(
      "INSERT INTO persons (id, name, headline, linkedin_url, source, first_seen_at, last_seen_at, first_touched_by, last_touched_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, String(x.name).trim(), x.title ?? null, x.linkedin ?? null, source, at, at, by, by),
  ];
  if (orgId) {
    stmts.push(
      env.CRM.prepare("INSERT OR IGNORE INTO affiliations (id, person_id, org_id, kind, added_at, source) VALUES (?, ?, ?, ?, ?, ?)").bind(uuid(), id, orgId, x.title ?? "", at, source),
    );
  }
  await env.CRM.batch(stmts);
  return id;
}

type Row = {
  id: string;
  name: string;
  headline: string | null;
  company: string | null;
  spot: string | null;
  target_reason: string | null;
  met: string | null;
  research_at: string | null;
  identity: string | null;
  score: null | { ratings: Record<string, number>; reason: string; opener: string | null; role: string | null; confidence: string; judge: string; scored_at: string; project_id: string };
  total: number | null;
  stale: boolean;
};

/** Everyone in the pool for this event (researched or a target), with their latest score worked out against `project`. */
export async function pool(env: Env, instanceId: string, project: Project | null): Promise<Row[]> {
  const { results } = await env.CRM.prepare(
    `WITH ids AS (
       SELECT person_id AS id FROM research WHERE event_instance_id = ?1
       UNION SELECT subject_id FROM observations WHERE subject_type = 'person' AND predicate = 'target' AND event_instance_id = ?1
       UNION SELECT person_id FROM scores WHERE event_instance_id = ?1)
     SELECT p.id, p.name, p.headline,
       (SELECT o.complete_name FROM affiliations a JOIN organizations o ON o.id = a.org_id WHERE a.person_id = p.id ORDER BY a.added_at DESC LIMIT 1) AS company,
       (SELECT object FROM observations WHERE subject_id = p.id AND predicate = 'how_to_spot' AND event_instance_id = ?1 ORDER BY observed_at DESC LIMIT 1) AS spot,
       (SELECT object FROM observations WHERE subject_id = p.id AND predicate = 'target_reason' AND event_instance_id = ?1 ORDER BY observed_at DESC LIMIT 1) AS target_reason,
       (SELECT i.logged_by FROM interactions i JOIN interaction_participants ip ON ip.interaction_id = i.id
          WHERE ip.person_id = p.id AND i.event_instance_id = ?1 ORDER BY i.occurred_at DESC LIMIT 1) AS met,
       (SELECT MAX(researched_at) FROM research WHERE person_id = p.id) AS research_at,
       (SELECT identity_confidence FROM research WHERE person_id = p.id ORDER BY researched_at DESC LIMIT 1) AS identity,
       (SELECT json_object('ratings', ratings_json, 'reason', reason, 'opener', opener, 'role', role, 'confidence', confidence, 'judge', judge, 'scored_at', scored_at, 'project_id', project_id)
          FROM scores WHERE person_id = p.id AND event_instance_id = ?1 ORDER BY scored_at DESC LIMIT 1) AS score
     FROM persons p JOIN ids ON ids.id = p.id`,
  )
    .bind(instanceId)
    .all();
  return ((results ?? []) as any[])
    .map((r) => {
      const raw = r.score ? JSON.parse(r.score) : null;
      const score = raw ? { ...raw, ratings: JSON.parse(raw.ratings) } : null;
      // A new project with the same criteria names keeps its ratings: only the weights moved.
      const stale =
        !score ||
        !project ||
        project.criteria.some((c) => !(c.name in score.ratings)) ||
        (r.research_at && r.research_at > score.scored_at);
      return { ...r, score, total: score && project ? total(score.ratings, project.criteria) : null, stale: !!stale } as Row;
    })
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.name.localeCompare(b.name));
}

/** The evidence a judge gets for one person: research, the target note, and what the team logged. */
async function evidence(env: Env, personId: string, instanceId: string): Promise<string> {
  const { results: research } = await env.CRM.prepare(
    "SELECT summary, facts_json, identity_confidence, researched_by, researched_at FROM research WHERE person_id = ? ORDER BY researched_at DESC LIMIT 3",
  )
    .bind(personId)
    .all();
  const { results: talks } = await env.CRM.prepare(
    `SELECT i.occurred_at, i.logged_by, i.notes, i.follow_up FROM interactions i JOIN interaction_participants ip ON ip.interaction_id = i.id
     WHERE ip.person_id = ? ORDER BY i.occurred_at DESC LIMIT 5`,
  )
    .bind(personId)
    .all();
  const parts: string[] = [];
  for (const r of (research ?? []) as any[]) {
    const facts = (JSON.parse(r.facts_json || "[]") as any[]).map((f) => `  - ${f.text}${f.source ? ` (source: ${f.source})` : ""}`).join("\n");
    parts.push(`Research by ${r.researched_by}, ${String(r.researched_at).slice(0, 10)} (identity ${r.identity_confidence}):\n${r.summary}${facts ? `\n${facts}` : ""}`);
  }
  for (const t of (talks ?? []) as any[]) {
    parts.push(`Conversation logged by ${t.logged_by}, ${String(t.occurred_at).slice(0, 10)}: ${t.notes ?? ""}${t.follow_up ? ` Follow-up: ${t.follow_up}` : ""}`);
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- the judge

const JUDGE_SYSTEM = `You score people a team might meet at a conference, for how well each fits the team's project.

For each criterion, give a whole number from 0 to 10, where 10 is the description of a perfect fit and 0 is no fit or no evidence. Rate only from the evidence you have or find; when evidence is missing, rate low and say so, rather than guess. Never invent facts, titles, projects or sources.

Identity first: if you can't be sure the person in the evidence is the person named (a common name, a different company), set identity_confidence to "low" and keep every rating at 4 or under.

Write the reason as one specific sentence a salesperson can act on, naming the facts that drove the score. Write the opener as one natural line to start a conversation, based on a real fact. Every fact you report needs the URL or the evidence line it came from.`;

function judgeSchema(criteria: Criterion[]) {
  const keys = criteria.map((_, i) => `c${i + 1}`);
  return {
    type: "object",
    additionalProperties: false,
    required: ["ratings", "reason", "opener", "role", "confidence", "identity_confidence", "summary", "facts"],
    properties: {
      ratings: {
        type: "object",
        additionalProperties: false,
        required: keys,
        properties: Object.fromEntries(keys.map((k, i) => [k, { type: "integer", description: `0 to 10: ${criteria[i].name}` }])),
      },
      reason: { type: "string" },
      opener: { type: "string" },
      role: { type: "string", enum: ROLES },
      confidence: { type: "string", enum: LEVELS, description: "How sure you are of the ratings overall" },
      identity_confidence: { type: "string", enum: LEVELS },
      summary: { type: "string", description: "Two or three sentences on who they are and why they matter, from the evidence" },
      facts: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["text", "source"], properties: { text: { type: "string" }, source: { type: "string" } } },
      },
    },
  };
}

function judgePrompt(project: Project, r: Row, ev: string, research: boolean): string {
  const criteria = project.criteria.map((c, i) => `c${i + 1}. ${c.name} (weight ${c.weight}%): ${c.description}`).join("\n");
  return [
    `Project: ${project.goal}`,
    `Criteria:\n${criteria}`,
    `Person: ${r.name}${r.headline ? `, ${r.headline}` : ""}${r.company ? `, ${r.company}` : ""}`,
    r.target_reason ? `Why the team flagged them: ${r.target_reason}` : "",
    r.spot ? `Where to find them at the event: ${r.spot}` : "",
    ev ? `Evidence so far:\n${ev}` : "Evidence so far: none.",
    research
      ? "Use web search (a few searches at most) to confirm who they are now and find a current reason to talk: their role, their company's projects, recent news. Prefer the company site, LinkedIn and recent coverage."
      : "Rate from the evidence above only.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

type Verdict = { ratings: Record<string, number>; reason: string; opener: string; role: string; confidence: string; identity_confidence: string; summary: string; facts: { text: string; source: string }[] };

async function askClaude(env: Env, project: Project, r: Row, ev: string, research: boolean): Promise<Verdict> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const params: any = {
    model: env.SCORING_MODEL || DEFAULT_MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: judgeSchema(project.criteria) } },
    system: JUDGE_SYSTEM,
    messages: [{ role: "user", content: judgePrompt(project, r, ev, research) }],
    // On a policy decline, the API re-runs the request on a fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  };
  if (research) params.tools = [{ type: "web_search_20260318", name: "web_search", max_uses: 4 }];
  const res: any = await client.beta.messages.create(params);
  if (res.stop_reason === "refusal") throw new Error("the model declined to score this person");
  if (res.stop_reason === "max_tokens" || res.stop_reason === "pause_turn") throw new Error(`the judge didn't finish (${res.stop_reason})`);
  const text = (res.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  const out = JSON.parse(text);
  const ratings: Record<string, number> = {};
  project.criteria.forEach((c, i) => (ratings[c.name] = clamp(Math.round(Number(out.ratings?.[`c${i + 1}`])))));
  return { ...out, ratings };
}

async function saveVerdict(env: Env, instanceId: string, project: Project, personId: string, v: Verdict, judge: string, researched: boolean): Promise<void> {
  const at = nowIso();
  const stmts: any[] = [];
  if (researched && (v.summary || v.facts?.length)) {
    stmts.push(
      env.CRM.prepare(
        "INSERT INTO research (id, person_id, event_instance_id, summary, facts_json, identity_confidence, researched_by, researched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(uuid(), personId, instanceId, String(v.summary ?? ""), JSON.stringify(v.facts ?? []), LEVELS.includes(v.identity_confidence) ? v.identity_confidence : "medium", judge, at),
    );
  }
  // Scored a moment after the research it used, so the score isn't stale on arrival.
  const scoredAt = new Date(Date.parse(at) + 1).toISOString();
  stmts.push(
    env.CRM.prepare(
      "INSERT INTO scores (id, person_id, event_instance_id, project_id, ratings_json, reason, opener, role, confidence, judge, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      uuid(), personId, instanceId, project.id, JSON.stringify(v.ratings), String(v.reason ?? ""), v.opener ? String(v.opener) : null,
      ROLES.includes(String(v.role).toLowerCase()) ? String(v.role).toLowerCase() : null,
      LEVELS.includes(v.confidence) ? v.confidence : "medium", judge, scoredAt,
    ),
  );
  await env.CRM.batch(stmts);
}

// ---------------------------------------------------------------- tools

const eventArg = { event: { type: "string", description: "Event repo name. Omit for the current event." } };
const personFields = {
  name: { type: "string" },
  company: { type: "string" },
  title: { type: "string" },
  linkedin: { type: "string" },
  email: { type: "string" },
};

export const SCORING_TOOLS = [
  {
    name: "set_scoring_project",
    description:
      "Save what the team is at this event to do, and how to judge who fits: a one-line goal and 2 to 8 weighted criteria, each with what a perfect 10 looks like. Everyone at the event is scored against it (score_people). Draft it with the person from their company and why they're going, confirm it, then save. Saving a new one keeps the ratings: totals re-rank at once, and people are re-judged only where a criterion is new.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "e.g. \"Liquid-cooling retrofits for operators building 20MW+ sites in Texas\"" },
        criteria: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "e.g. \"Role and decision power\"" },
              weight: { type: "number", description: "Relative weight; they're scaled to add up to 100" },
              description: { type: "string", description: "What a 10 looks like, e.g. \"Signs off on cooling or facilities spend\"" },
            },
            required: ["name", "weight", "description"],
          },
        },
        for_all_events: { type: "boolean", description: "Save as the team's default for every event without its own" },
        ...eventArg,
      },
      required: ["goal", "criteria"],
    },
  },
  {
    name: "scoring_project",
    description: "The goal and weighted criteria people are scored against at this event, and how far scoring has got.",
    inputSchema: { type: "object", properties: { ...eventArg } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "save_research",
    description: `Save what you found about people (speakers, attendees, targets), with sources, so they can be scored and nobody researches them twice. Up to ${MAX_BATCH} per call. Only facts you retrieved or were told, each with its URL or where it came from. Adds them to the scoring pool.`,
    inputSchema: {
      type: "object",
      properties: {
        people: {
          type: "array",
          items: {
            type: "object",
            properties: {
              ...personFields,
              summary: { type: "string", description: "Two or three sentences: who they are now and why they might matter" },
              facts: { type: "array", items: { type: "object", properties: { text: { type: "string" }, source: { type: "string" } }, required: ["text"] } },
              identity_confidence: { type: "string", description: "high (confirmed), medium, or low (could be someone else)" },
            },
            required: ["name", "summary"],
          },
        },
        ...eventArg,
      },
      required: ["people"],
    },
  },
  {
    name: "score_people",
    description:
      "Run the scoring agent over people in the pool who have no score yet, or whose score is out of date. With the server's own Claude key it researches (web search) and scores them itself and saves the results; call it again until nothing is left. Without one, it returns a batch for you to judge: rate each criterion 0 to 10 from the evidence given, then call save_scores. Either way, code works out the 0-100 totals from the weights.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: `How many people this call (default 8, at most ${MAX_AGENT_BATCH})` },
        research: { type: "boolean", description: "Let the agent search the web for people with thin evidence (default true)" },
        rescore: { type: "boolean", description: "Re-judge everyone, not only the unscored and out-of-date" },
        ...eventArg,
      },
    },
  },
  {
    name: "save_scores",
    description:
      "Save your ratings for people from a score_people batch: for each person, every criterion rated 0 to 10 by its exact name, a one-sentence reason naming the facts behind it, an opener, their role and your confidence. Rate only from the evidence; low identity confidence means ratings of 4 or under. Code works out the totals.",
    inputSchema: {
      type: "object",
      properties: {
        scores: {
          type: "array",
          items: {
            type: "object",
            properties: {
              ...personFields,
              ratings: { type: "object", description: "Criterion name → 0 to 10, one entry per criterion", additionalProperties: { type: "number" } },
              reason: { type: "string" },
              opener: { type: "string" },
              role: { type: "string", description: ROLES.join(", ") },
              confidence: { type: "string", description: LEVELS.join(", ") },
            },
            required: ["name", "ratings", "reason"],
          },
        },
        ...eventArg,
      },
      required: ["scores"],
    },
  },
  {
    name: "ranked_people",
    description:
      "Everyone scored at this event, best fit first: total (0-100), band (80+ must find, 60-79 good to meet), role, reason, opener, where to find them, and whether someone on the team has met them. Use for 'who should I find next?' (status not_met).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "all (default), not_met, or met" },
        min_score: { type: "number" },
        limit: { type: "number", description: "Default 20" },
        ...eventArg,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "record_outcome",
    description:
      "Record what came of someone: met, meeting_booked, opportunity, won, or no_fit. These outcomes are how the weights get checked against what actually worked, so record them when the person mentions one.",
    inputSchema: {
      type: "object",
      properties: { ...personFields, outcome: { type: "string", description: OUTCOMES.join(", ") }, note: { type: "string" }, ...eventArg },
      required: ["name", "outcome"],
    },
  },
];

async function instance(env: Env, event: string): Promise<string> {
  if (!event) throw new Error("There's no event yet. Run get_started to find or start one (or new_event).");
  return ensureInstance(env, event);
}

function describe(p: Project): string {
  return [`Goal: ${p.goal}`, ...p.criteria.map((c) => `- ${c.name}: ${c.weight}% · a 10 is: ${c.description}`), `Set by ${p.created_by} on ${p.created_at.slice(0, 10)}.`].join("\n");
}

const line = (r: Row) =>
  `${r.total ?? "–"} · ${r.name}${r.headline ? `, ${r.headline}` : ""}${r.company ? `, ${r.company}` : ""}` +
  `${r.score?.role ? ` (${r.score.role})` : ""}${r.score ? ` — ${r.score.reason}` : ""}` +
  `${r.score?.opener ? ` · Opener: "${r.score.opener}"` : ""}${r.spot ? ` · spot: ${r.spot}` : ""}` +
  ` · ${r.met ? `met by ${r.met}` : "not met yet"}${r.stale ? " · needs re-scoring" : ""}${r.score?.confidence === "low" || r.identity === "low" ? " · low confidence" : ""}`;

export const SCORING_HANDLERS: Record<string, Handler> = {
  async set_scoring_project(args, env, person) {
    const goal = String(args?.goal ?? "").trim();
    if (!goal) throw new Error("Give the goal in a line.");
    const criteria = parseCriteria(args?.criteria);
    const instanceId = args?.for_all_events ? null : await instance(env, ev(args, env));
    const id = uuid();
    await env.CRM.prepare("INSERT INTO scoring_projects (id, event_instance_id, goal, criteria_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, instanceId, goal, JSON.stringify(criteria), person.name, nowIso())
      .run();
    return `Scoring project saved${instanceId ? " for this event" : " as the team default"}.\n${describe({ id, goal, criteria, created_by: person.name, created_at: nowIso() })}\n\nNext: score_people runs the scoring agent over everyone researched or targeted. Existing ratings re-rank under the new weights at once; anyone missing a rating for a new criterion is re-judged.`;
  },

  async scoring_project(args, env) {
    const instanceId = await instance(env, ev(args, env));
    const p = await currentProject(env, instanceId);
    if (!p) return "No scoring project yet. Draft a goal and 3 to 5 weighted criteria with the person, then set_scoring_project.";
    const rows = await pool(env, instanceId, p);
    const scored = rows.filter((r) => !r.stale).length;
    return `${describe(p)}\n\nPool: ${rows.length} people · ${scored} scored and current · ${rows.length - scored} waiting (score_people).\nJudge: ${env.ANTHROPIC_API_KEY ? `the scoring agent (${env.SCORING_MODEL || DEFAULT_MODEL})` : "the chat's model, through score_people and save_scores"}.`;
  },

  async save_research(args, env, person) {
    const people = (Array.isArray(args?.people) ? args.people : []).filter((x: any) => x?.name && x?.summary);
    if (!people.length) throw new Error("Give at least one person with a name and a summary.");
    if (people.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} people per call.`);
    const event = ev(args, env);
    const instanceId = await instance(env, event);
    const at = nowIso();
    const source = `event-hog:${event}:research by ${person.name}`;
    for (const x of people) {
      const personId = await ensurePerson(env, x, person.name, source);
      const facts = (Array.isArray(x.facts) ? x.facts : []).filter((f: any) => f?.text).map((f: any) => ({ text: String(f.text), source: String(f.source ?? "") }));
      const level = LEVELS.includes(String(x.identity_confidence)) ? String(x.identity_confidence) : "medium";
      await env.CRM.prepare(
        "INSERT INTO research (id, person_id, event_instance_id, summary, facts_json, identity_confidence, researched_by, researched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(uuid(), personId, instanceId, String(x.summary).trim(), JSON.stringify(facts), level, person.name, at)
        .run();
    }
    return `Research saved for ${people.length} ${people.length === 1 ? "person" : "people"}; they're in the scoring pool. Next: score_people.`;
  },

  async score_people(args, env) {
    const instanceId = await instance(env, ev(args, env));
    const project = await currentProject(env, instanceId);
    if (!project) throw new Error("There's no scoring project yet: agree a goal and weighted criteria with the person, then set_scoring_project.");
    const rows = await pool(env, instanceId, project);
    const todo = rows.filter((r) => args?.rescore || r.stale);
    if (!todo.length) return rows.length ? `Everyone in the pool (${rows.length}) has a current score. ranked_people shows them.` : "The pool is empty: research people (save_research) or rank targets (save_targets) first.";
    const limit = Math.min(Math.max(Number(args?.limit) || 8, 1), MAX_AGENT_BATCH);
    const batch = todo.slice(0, limit);

    if (!env.ANTHROPIC_API_KEY) {
      const packets: string[] = [];
      for (const r of batch) {
        const evd = await evidence(env, r.id, instanceId);
        packets.push(`### ${r.name}${r.headline ? `, ${r.headline}` : ""}${r.company ? `, ${r.company}` : ""}\n${r.target_reason ? `Flagged because: ${r.target_reason}\n` : ""}${evd || "No evidence saved yet."}`);
      }
      return [
        `Judge these ${batch.length} of ${todo.length} waiting. This server has no Claude key of its own, so you're the judge.`,
        `Project: ${project.goal}`,
        `Criteria (rate each 0 to 10, by these exact names):\n${project.criteria.map((c) => `- ${c.name}: a 10 is ${c.description}`).join("\n")}`,
        "Rules: rate only from the evidence; if evidence is thin, research with web search first and save it with save_research. If identity is uncertain, confidence low and every rating 4 or under. Reason: one sentence naming the facts. Opener: one natural line from a real fact.",
        ...packets,
        `Then call save_scores with all ${batch.length}${todo.length > batch.length ? ", and score_people again for the next batch" : ""}.`,
      ].join("\n\n");
    }

    const research = args?.research !== false;
    const model = env.SCORING_MODEL || DEFAULT_MODEL;
    const done: string[] = [];
    const failed: string[] = [];
    for (let i = 0; i < batch.length; i += AGENT_CONCURRENCY) {
      await Promise.all(
        batch.slice(i, i + AGENT_CONCURRENCY).map(async (r) => {
          try {
            const evd = await evidence(env, r.id, instanceId);
            const thin = research && !r.research_at;
            const v = await askClaude(env, project, r, evd, thin);
            await saveVerdict(env, instanceId, project, r.id, v, model, thin);
            done.push(`${total(v.ratings, project.criteria)} · ${r.name}: ${v.reason}`);
          } catch (err: any) {
            failed.push(`${r.name}: ${err?.message ?? err}`);
          }
        }),
      );
    }
    const left = todo.length - done.length;
    return [
      `Scored ${done.length} of ${batch.length} this call (${model}).`,
      ...done.map((d) => `- ${d}`),
      failed.length ? `Couldn't score:\n${failed.map((f) => `- ${f}`).join("\n")}` : "",
      left ? `${left} still waiting: call score_people again.` : "Everyone in the pool is scored. ranked_people shows the list.",
    ]
      .filter(Boolean)
      .join("\n");
  },

  async save_scores(args, env, person) {
    const list = (Array.isArray(args?.scores) ? args.scores : []).filter((x: any) => x?.name && x?.ratings && x?.reason);
    if (!list.length) throw new Error("Give at least one score with a name, ratings and a reason.");
    if (list.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} per call.`);
    const event = ev(args, env);
    const instanceId = await instance(env, event);
    const project = await currentProject(env, instanceId);
    if (!project) throw new Error("There's no scoring project yet (set_scoring_project).");
    const names = new Map(project.criteria.map((c) => [c.name.toLowerCase(), c.name]));
    const out: string[] = [];
    for (const x of list) {
      const ratings: Record<string, number> = {};
      for (const [k, v] of Object.entries(x.ratings ?? {})) {
        const name = names.get(String(k).trim().toLowerCase());
        if (!name) throw new Error(`${x.name}: "${k}" isn't a criterion. Use: ${project.criteria.map((c) => c.name).join(", ")}.`);
        ratings[name] = clamp(Math.round(Number(v)));
      }
      const missing = project.criteria.filter((c) => !(c.name in ratings)).map((c) => c.name);
      if (missing.length) throw new Error(`${x.name}: no rating for ${missing.join(", ")}.`);
      const personId = await ensurePerson(env, x, person.name, `event-hog:${event}:score by ${person.name}`);
      const v: Verdict = { ratings, reason: x.reason, opener: x.opener ?? "", role: x.role ?? "", confidence: x.confidence ?? "medium", identity_confidence: "medium", summary: "", facts: [] };
      await saveVerdict(env, instanceId, project, personId, v, `agent:${person.name}`, false);
      out.push(`${total(ratings, project.criteria)} · ${x.name} (${band(total(ratings, project.criteria))})`);
    }
    return `Saved ${list.length} score(s):\n${out.map((o) => `- ${o}`).join("\n")}\nranked_people shows the whole list.`;
  },

  async ranked_people(args, env) {
    const instanceId = await instance(env, ev(args, env));
    const project = await currentProject(env, instanceId);
    if (!project) return "No scoring project yet (set_scoring_project), so nobody is ranked.";
    const status = String(args?.status ?? "all");
    const min = Number(args?.min_score) || 0;
    const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 100);
    const all = await pool(env, instanceId, project);
    const rows = all
      .filter((r) => r.total !== null && r.total >= min)
      .filter((r) => (status === "met" ? r.met : status === "not_met" ? !r.met : true));
    if (!rows.length) return all.length ? "Nobody matches. Unscored people wait for score_people." : "Nobody in the pool yet.";
    const must = all.filter((r) => (r.total ?? 0) >= BANDS.must);
    return [
      `${project.goal}`,
      `${all.filter((r) => r.total !== null).length} of ${all.length} scored · ${must.length} must-find (80+), ${must.filter((r) => r.met).length} of them met.`,
      ...rows.slice(0, limit).map((r) => `- ${line(r)}`),
      rows.length > limit ? `…and ${rows.length - limit} more.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  },

  async record_outcome(args, env, person) {
    const outcome = String(args?.outcome ?? "").trim().toLowerCase();
    if (!OUTCOMES.includes(outcome)) throw new Error(`outcome must be one of ${OUTCOMES.join(", ")}.`);
    if (!args?.name) throw new Error("Who? Give a name.");
    const event = ev(args, env);
    const instanceId = await instance(env, event);
    const personId = await ensurePerson(env, args, person.name, `event-hog:${event}:outcome by ${person.name}`);
    await env.CRM.prepare("INSERT INTO outcomes (id, person_id, event_instance_id, outcome, note, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(uuid(), personId, instanceId, outcome, args.note ? String(args.note) : null, person.name, nowIso())
      .run();
    return `Recorded: ${args.name} → ${outcome.replace("_", " ")}.`;
  },
};
