// The team dashboard: one read-only page per person, at /dashboard/<their
// capture token>, showing what the chats saved without asking a chat. Ranked
// people with their scores, the scoring project, who met whom today, open
// to-dos and the latest saved chats. It reads; it never writes.

import git from "isomorphic-git";
import type { Env, Handler, Person } from "./index";
import { DIR, open } from "./index";
import { personForCaptureToken } from "./team";
import { captureToken } from "./slides";
import { currentProject, pool, BANDS } from "./scoring";
import { sessions, openItems } from "./sessions";

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const day = (iso: string) => String(iso ?? "").slice(0, 10);
const time = (iso: string, zone: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  } catch {
    return day(iso);
  }
};
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

export const DASHBOARD_TOOLS = [
  {
    name: "dashboard_link",
    description: "This person's link to the team dashboard: a read-only page with everyone ranked by fit score, who met whom, open to-dos and saved chats. Personal, like their connector: share it with nobody.",
    inputSchema: { type: "object", properties: { event: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
];

export const DASHBOARD_HANDLERS: Record<string, Handler> = {
  async dashboard_link(args, env, person: Person) {
    if (!person.key || !env.PUBLIC_URL) throw new Error("This server has no PUBLIC_URL set, so it can't make links.");
    const event = args?.event ? `?event=${encodeURIComponent(String(args.event))}` : "";
    return `${person.name}'s dashboard (personal; bookmark it, don't share it):\n${env.PUBLIC_URL}/dashboard/${await captureToken(person.key)}${event}`;
  },
};

export async function handleDashboard(request: Request, env: Env, token: string): Promise<Response> {
  const who = await personForCaptureToken(env, token);
  if (!who) return new Response("Unknown dashboard link", { status: 401 });
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const event = new URL(request.url).searchParams.get("event") || env.DEFAULT_EVENT;
  const html = event ? await render(env, event, who.person) : empty(who.person);
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
}

function empty(person: Person): string {
  return page("event-hog", `<main class="wrap"><section class="card pad"><h1 class="display">No event yet</h1><p>${esc(person.name)}, ask your agent to get you started on an event. It'll show up here.</p></section></main>`);
}

async function render(env: Env, event: string, person: Person): Promise<string> {
  const inst: any = await env.CRM.prepare("SELECT id, name, starts_on, ends_on, city, time_zone FROM event_instances WHERE slug = ?").bind(event).first();
  if (!inst) return empty(person);
  const zone = inst.time_zone || env.EVENT_TIMEZONE;
  const project = await currentProject(env, inst.id);
  const rows = await pool(env, inst.id, project);
  const scored = rows.filter((r) => r.total !== null);
  const must = scored.filter((r) => (r.total ?? 0) >= BANDS.must);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
  const { results: metToday } = await env.CRM.prepare(
    "SELECT logged_by, COUNT(*) AS n FROM interactions WHERE event_instance_id = ? AND substr(occurred_at, 1, 10) = ? GROUP BY logged_by ORDER BY n DESC",
  )
    .bind(inst.id, today)
    .all();
  const metCount = ((metToday ?? []) as any[]).reduce((s, r) => s + Number(r.n), 0);

  let saved: Awaited<ReturnType<typeof sessions>> = [];
  let log: any[] = [];
  try {
    const ws = await open(env, event, "read", "event", 12);
    saved = await sessions(ws);
    log = await git.log({ fs: ws.fs, dir: DIR, depth: 12 });
  } catch {}
  const { todos } = openItems(saved);

  const dates = [inst.starts_on, inst.ends_on].filter(Boolean).join(" – ");
  const header = `<header class="top"><div class="wrap row">
    <div class="logo display">event<span>-</span>hog</div>
    <div class="event"><b>${esc(inst.name)}</b><span>${esc([inst.city, dates].filter(Boolean).join(" · "))}</span></div>
    <div class="who">Signed in as <b>${esc(person.name)}</b></div></div></header>`;

  const projectCard = project
    ? `<section class="project"><div class="grow"><span class="mono eyebrow">SCORING EVERYONE AGAINST THIS PROJECT</span><h1 class="display">${esc(project.goal)}</h1>
       <span class="dim">Set by ${esc(project.created_by)} on ${esc(day(project.created_at))}. Ask your agent to change it.</span></div>
       <div class="grow">${project.criteria
         .map((c) => `<div class="crit"><span>${esc(c.name)}</span><span class="mono">${c.weight}%</span></div><div class="bar dark"><i style="width:${c.weight}%"></i></div>`)
         .join("")}</div>
       <div class="progress"><span><b>${scored.length} of ${rows.length}</b> scored</span><div class="bar dark"><i class="acid" style="width:${rows.length ? Math.round((scored.length / rows.length) * 100) : 0}%"></i></div>
       <span class="dim">${rows.length - scored.length ? `${rows.length - scored.length} waiting: ask your agent to "score people".` : "Everyone in the pool is scored."}</span></div></section>`
    : `<section class="project"><div class="grow"><span class="mono eyebrow">NO SCORING PROJECT YET</span><h1 class="display">Tell your agent what you're here to do</h1><span class="dim">For example: "Score people for liquid-cooling retrofits at 20MW+ sites." It drafts the criteria with you.</span></div></section>`;

  const kpi = (label: string, value: string, note: string, cls = "") =>
    `<div class="card kpi"><span class="mono eyebrow">${label}</span><span class="display big">${value}</span><span class="${cls}">${note}</span></div>`;
  const kpis = `<section class="kpis">
    ${kpi("PEOPLE SCORED", `${scored.length}<small> / ${rows.length}</small>`, "researched or targeted")}
    ${kpi(`MUST-FIND (${BANDS.must}+)`, String(must.length), `${must.filter((r) => r.met).length} met · ${must.filter((r) => !r.met).length} still to find`, "good")}
    ${kpi("MET TODAY", String(metCount), ((metToday ?? []) as any[]).map((r) => `${esc(r.logged_by)} ${r.n}`).join(" · ") || "nobody logged yet")}
    ${kpi("OPEN TO-DOS", String(todos.length), "from saved chats", todos.length ? "hot" : "")}
  </section>`;

  const color = (t: number | null) => (t === null ? "#8d8f99" : t >= BANDS.must ? "#11845b" : t >= BANDS.good ? "#1d3bff" : "#6c6e78");
  const table = scored.length
    ? `<div class="scroll"><table class="t"><thead><tr><th style="width:5%">#</th><th style="width:28%">Person</th><th style="width:16%">Fit score</th><th style="width:10%">Role</th><th style="width:27%">Why</th><th style="width:14%">Status</th></tr></thead><tbody>
      ${scored
        .slice(0, 60)
        .map(
          (r, i) => `<tr><td class="mono">${i + 1}</td>
        <th scope="row"><b>${esc(r.name)}</b><span class="dim">${esc([r.headline, r.company].filter(Boolean).join(" · "))}</span>${r.spot ? `<span class="dim">Find: ${esc(r.spot)}</span>` : ""}</th>
        <td><div class="score"><span class="display" style="color:${color(r.total)}">${r.total}</span><span class="bar"><i style="width:${r.total}%;background:${color(r.total)}"></i></span></div>
          ${project ? `<details><summary>breakdown</summary>${project.criteria.map((c) => `<div class="crit sm"><span>${esc(c.name)}</span><b>${r.score!.ratings[c.name] ?? "–"}/10</b></div>`).join("")}</details>` : ""}</td>
        <td>${r.score?.role ? `<span class="chip ${esc(r.score.role)}">${esc(r.score.role)}</span>` : ""}</td>
        <td class="why">${esc(r.score?.reason)}${r.score?.opener ? `<em>“${esc(r.score.opener)}”</em>` : ""}</td>
        <td>${r.met ? `<span class="good">✓ Met · ${esc(r.met)}</span>` : `<span class="hot">Not met</span>`}${r.stale ? `<span class="dim">needs re-scoring</span>` : ""}${r.score?.confidence === "low" || r.identity === "low" ? `<span class="dim">low confidence</span>` : ""}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<p class="pad dim">Nobody is scored yet. Ask your agent to research the speakers and attendees, then to "score people".</p>`;

  const activity = log.length
    ? log.slice(0, 10).map((c) => `<li><span class="mono dim">${esc(time(new Date(c.commit.author.timestamp * 1000).toISOString(), zone))}</span><span><b>${esc(c.commit.author.name)}</b> ${esc(c.commit.message.trim().split("\n")[0])}</span></li>`).join("")
    : `<li class="dim">Nothing logged yet.</li>`;
  const todoList = todos.length
    ? todos.slice(0, 12).map((t) => `<li><span class="box" aria-hidden="true"></span><span>${esc(t.text)} <span class="dim">· from ${esc(t.by)}</span></span></li>`).join("")
    : `<li class="dim">No open to-dos.</li>`;
  const chats = saved.length
    ? saved.slice(0, 6).map((s) => `<li class="stack"><b>${esc(s.title)}</b><span class="dim">${esc(s.author)} · ${esc(time(s.created_at, zone))} · ${s.decisions.length} decisions, ${s.findings.length} findings</span></li>`).join("")
    : `<li class="dim">No chats saved yet.</li>`;

  return page(
    `${inst.name} · event-hog`,
    `${header}<main class="wrap col">${projectCard}${kpis}
    <section class="card"><div class="head"><h2 class="display">Ranked people</h2><span class="dim"><b class="good">${BANDS.must}+</b> must find · <b style="color:#1d3bff">${BANDS.good}–${BANDS.must - 1}</b> good to meet · <b>under ${BANDS.good}</b> if you cross paths</span></div>${table}</section>
    <div class="three">
      <section class="card pad"><h2 class="display">Team activity</h2><ul>${activity}</ul></section>
      <section class="card pad"><h2 class="display">Open to-dos</h2><ul>${todoList}</ul><span class="dim small">Close one by telling your agent it's done.</span></section>
      <section class="card pad"><h2 class="display">Saved chats</h2><ul>${chats}</ul></section>
    </div>
    <p class="mono dim small">Read-only. Updated ${esc(time(new Date().toISOString(), zone))}; reload for the latest.</p></main>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@700;900&family=Atkinson+Hyperlegible+Next:wght@400;700&family=Martian+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#efeee8;color:#121317;font:15px/1.45 'Atkinson Hyperlegible Next',system-ui,sans-serif}
.display{font-family:'Big Shoulders Display',Impact,sans-serif;font-weight:900;text-transform:uppercase;letter-spacing:.01em}.mono{font-family:'Martian Mono',ui-monospace,monospace}
.wrap{max-width:1360px;margin:0 auto;padding:0 24px}.col{display:flex;flex-direction:column;gap:22px;padding-top:24px;padding-bottom:40px}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:12px 28px;padding-top:12px;padding-bottom:12px}
.top{background:#fbfaf6;border-bottom:3px solid #121317}.logo{font-size:30px;text-transform:lowercase}.logo span{color:#1d3bff}
.event{display:flex;flex-direction:column;padding:6px 14px;border:2px solid #121317;background:#efeee8}.event span{font-size:12px;color:#43454e}.who{margin-left:auto;font-size:13px;color:#43454e}
.card{background:#fbfaf6;border:2px solid #121317;box-shadow:4px 4px 0 #121317}.pad{padding:18px}
.project{background:#121317;color:#fbfaf6;padding:22px 26px;display:flex;flex-wrap:wrap;gap:20px 40px}.project h1{margin:4px 0 6px;font-size:38px;line-height:1.02}.project .dim{color:#c7c8cf}
.grow{flex:1 1 360px;display:flex;flex-direction:column;gap:8px}.progress{flex:0 1 220px;display:flex;flex-direction:column;gap:8px}
.eyebrow{font-size:10px;letter-spacing:.07em;color:#43454e}.project .eyebrow{color:#9fb0ff}
.crit{display:flex;justify-content:space-between;font-size:13px}.crit.sm{font-size:12px;padding:2px 0}
.bar{display:block;height:8px;background:#e6e4db;flex:none}.score .bar{flex:1}.bar.dark{background:#43454e}.bar i{display:block;height:100%;background:#ff4d12}.bar i.acid{background:#c6ff2e}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}.kpi{padding:16px 18px;display:flex;flex-direction:column;gap:4px;font-size:13px;color:#43454e}
.big{font-size:48px;line-height:1;color:#121317}.big small{font-size:24px;color:#6c6e78}
.good{color:#11845b;font-weight:700}.hot{color:#c2360a;font-weight:700}.dim{color:#43454e}.small{font-size:12px}
.head{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:2px solid #121317;font-size:13px}
h2{margin:0;font-size:26px}.scroll{overflow-x:auto}
.t{width:100%;border-collapse:separate;border-spacing:0;font-size:14px}.t th,.t td{text-align:left;padding:11px 12px;border-bottom:1px solid rgba(18,19,23,.12);vertical-align:top}
.t thead th{font:600 10px 'Martian Mono',monospace;letter-spacing:.06em;text-transform:uppercase;color:#43454e;background:#e6e4db;border-bottom:2px solid #121317}
.t th[scope=row]{font-weight:400}.t th[scope=row] b,.t th[scope=row] span,.t td span{display:block}.t th[scope=row] span{font-size:12px}
.score{display:flex;align-items:center;gap:8px}.score .display{font-size:26px}details{font-size:12px;margin-top:4px}summary{cursor:pointer;color:#1d3bff}
.why em{display:block;font-size:13px;color:#43454e;margin-top:4px}
.chip{display:inline-block!important;font-size:12px;font-weight:700;padding:2px 8px;border:1px solid #121317;background:#e6e4db;text-transform:capitalize}.chip.buyer{background:#ffc2d6}.chip.champion{background:#9fb0ff}.chip.partner{background:#8fe0bf}
.three{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:22px}ul{list-style:none;margin:12px 0 0;padding:0;display:flex;flex-direction:column;gap:10px;font-size:14px}
li{display:flex;gap:10px}li.stack{flex-direction:column;gap:2px;padding-bottom:8px;border-bottom:1px solid rgba(18,19,23,.12)}li .mono{font-size:11px;flex:none;width:92px}
.box{width:16px;height:16px;border:2px solid #121317;flex:none;margin-top:2px}
@media (max-width:640px){.project h1{font-size:28px}.who{margin-left:0}}
</style></head><body>${body}</body></html>`;
}
