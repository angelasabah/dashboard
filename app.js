"use strict";
// Dashboard statik. Tiada data atau token dalam kod ini: semuanya dibaca terus dari repo private
// melalui GitHub API, guna token yang pengguna tampal sendiri (disimpan dalam browser peranti itu sahaja).
if (window.top !== window.self) { document.body.textContent = ""; throw new Error("Tak boleh dibuka dalam frame."); }

const API = "https://api.github.com";
const BRANCH = "main";
const QUEUE = "data/queue.json";
const TDIR = "data/threads/";
const SDIR = "data/social/";
const MEDIA = "threads-media"; // repo PUBLIC untuk gambar, sebab Meta perlukan link awam
const TARGETS = { fb_digital: { label: "Facebook Page", max: 63206 }, ig_digital: { label: "Instagram", max: 2200 } };
const MAX = 500;
const SLOTS = ["06:30", "08:30", "12:30"];
const DAY = 864e5;
const LS = { token: "dash.token", repo: "dash.repo" };
const TABS = [["ringkas", "Ringkasan"], ["lulus", "Semak"], ["thread", "Thread"], ["jadual", "Berjadual"], ["social", "FB & IG"], ["posted", "Dah post"]];

let token = localStorage.getItem(LS.token) || "";
let repo = localStorage.getItem(LS.repo) || "";
let DATA = null, tab = "ringkas", busy = false, day = null;
const edits = new Map();   // edit yang belum disimpan: kekal bila tukar tab atau refresh
const blobs = new Map();   // cache ikut sha

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (iso) => iso ? new Date(iso).toLocaleString("ms-MY", { timeZone: "Asia/Kuala_Lumpur", dateStyle: "medium", timeStyle: "short" }) : "";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const toJson = (d) => JSON.stringify(d, null, 2) + "\n";

function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg; t.className = "show" + (err ? " err" : "");
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = ""), err ? 9000 : 4000);
}

// ---------- GitHub API ----------
async function gh(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      method, cache: "no-store",
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token, "X-GitHub-Api-Version": "2022-11-28" },
      body: body && JSON.stringify(body),
    });
  } catch { throw new Error("Tak dapat sambung ke GitHub. Semak internet."); }
  if (res.ok) return res.json();
  const e = new Error(
    res.status === 401 ? "Token tak sah atau dah luput. Tekan Keluar dan masukkan token baru."
    : res.status === 403 || res.status === 404 ? "Token tak ada akses yang cukup ke repo, atau had GitHub dah dicapai."
    : `GitHub bagi ralat ${res.status}. Cuba lagi.`);
  e.status = res.status;
  throw e;
}

async function readBlob(sha) {
  if (!blobs.has(sha)) {
    const b = await gh(`/repos/${repo}/git/blobs/${sha}`);
    const bytes = Uint8Array.from(atob(b.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
    blobs.set(sha, new TextDecoder().decode(bytes));
  }
  return blobs.get(sha);
}

// Semua fail dari SATU commit yang sama, supaya data tak bercampur.
async function snapshot() {
  const head = (await gh(`/repos/${repo}/git/ref/heads/${BRANCH}`)).object.sha;
  const treeSha = (await gh(`/repos/${repo}/git/commits/${head}`)).tree.sha;
  const tree = await gh(`/repos/${repo}/git/trees/${treeSha}?recursive=1`);
  if (tree.truncated) throw new Error("Repo terlalu besar untuk dibaca.");
  const want = tree.tree.filter((f) => f.type === "blob" && (f.path === QUEUE || /^data\/(threads\/(draf\/)?|social\/)[^/]+\.json$/.test(f.path)));
  const files = new Map();
  await Promise.all(want.map(async (f) => files.set(f.path, await readBlob(f.sha))));
  if (!files.has(QUEUE)) throw new Error("Fail queue tak jumpa dalam repo ni.");
  return { head, treeSha, files, queue: JSON.parse(files.get(QUEUE)) };
}

// Jangan simpan masa GitHub Actions tengah post: dua-dua ubah queue.json dan boleh sebabkan post berganda.
async function assertIdle() {
  let runs;
  try {
    runs = await Promise.all(["in_progress", "queued"].map((s) => gh(`/repos/${repo}/actions/runs?status=${s}&per_page=1`)));
  } catch (e) {
    if (e.status === 403 || e.status === 404) throw new Error('Token perlu permission "Actions: Read-only" supaya dashboard tahu bila GitHub tengah post.');
    throw e;
  }
  if (runs.some((r) => r.total_count > 0)) throw new Error("GitHub tengah jalankan auto post sekarang. Tunggu seminit dua dan cuba lagi. Edit kau masih ada.");
}

// change(snap) pulangkan { message, files: {path: teks | null (padam)} }. Kalau orang lain simpan dulu, baca semula dan ulang.
async function commit(change) {
  for (let i = 0; i < 4; i++) {
    await assertIdle();
    const snap = await snapshot();
    const { message, files } = change(snap);
    const tree = await gh(`/repos/${repo}/git/trees`, { method: "POST", body: {
      base_tree: snap.treeSha,
      tree: Object.entries(files).map(([path, text]) => ({ path, mode: "100644", type: "blob", ...(text === null ? { sha: null } : { content: text }) })),
    } });
    const c = await gh(`/repos/${repo}/git/commits`, { method: "POST", body: { message: "dashboard phone: " + message, tree: tree.sha, parents: [snap.head] } });
    try {
      await gh(`/repos/${repo}/git/refs/heads/${BRANCH}`, { method: "PATCH", body: { sha: c.sha, force: false } });
      return;
    } catch (e) { if (e.status !== 422 && e.status !== 409) throw e; }
  }
  throw new Error("Data asyik berubah di GitHub. Cuba lagi sekejap.");
}

// ---------- data ----------
function parseSchedule(s) {
  const m = String(s ?? "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/);
  return m ? Date.parse(`${m[1]}T${m[2]}:00+08:00`) : null;
}
const wasPosted = (d, queue) => {
  const first = String(d.parts?.[0] ?? "").trim();
  return !!d.posted_at || (!!first && queue.some((q) => q.status === "posted" && String(q.text).trim() === first));
};
const threadFields = (d) => ({ topic_tag: d.topic_tag || "", image: d.image || "", parts: d.parts?.length ? d.parts : [""] });

function build(snap) {
  const threads = [], social = [];
  for (const [path, raw] of snap.files) {
    if (path === QUEUE) continue;
    if (path.startsWith(SDIR)) { social.push(buildSocial(path, raw)); continue; }
    const name = path.slice(TDIR.length);
    let d;
    try { d = JSON.parse(raw); } catch { threads.push({ path, name, state: "broken" }); continue; }
    const state = wasPosted(d, snap.queue) ? "posted" : d.progress ? "in_progress" : name.startsWith("draf/") ? "draf" : d.schedule != null ? "scheduled" : "draf";
    const at = parseSchedule(d.schedule);
    threads.push({ path, name, raw, state, schedule: d.schedule ?? null, plan: d.plan || "", error: d.error, missed: state === "scheduled" && at != null && Date.now() - at > DAY, base: threadFields(d) });
  }
  threads.sort((a, b) => a.name.localeCompare(b.name));
  const rank = { broken: 0, problem: 0, draft: 1, approved: 2, done: 3 };
  social.sort((a, b) => rank[a.state] - rank[b.state] || (a.state === "done" ? String(b.schedule).localeCompare(String(a.schedule)) : String(a.schedule).localeCompare(String(b.schedule))));
  return {
    ringkas: summary(snap.queue, threads, social),
    social: social.filter((p) => p.state !== "done").concat(social.filter((p) => p.state === "done").slice(0, 10)),
    lulus: snap.queue.filter((q) => ["draft", "approved", "failed"].includes(q.status)),
    thread: threads.filter((t) => t.state === "draf" || t.state === "broken"),
    jadual: threads.filter((t) => t.state === "scheduled" || t.state === "in_progress").sort((a, b) => String(a.schedule).localeCompare(String(b.schedule))),
    posted: snap.queue.filter((q) => q.status === "posted").sort((a, b) => String(b.posted_at).localeCompare(String(a.posted_at))).slice(0, 15),
  };
}

function buildSocial(path, raw) {
  const name = path.slice(SDIR.length, -5);
  let d;
  try { d = JSON.parse(raw); } catch { return { path, name, state: "broken" }; }
  const list = Object.values(d.targets || {});
  const left = list.filter((t) => t.status !== "posted");
  const at = parseSchedule(d.schedule);
  const missed = !!d.approved_at && left.length > 0 && at != null && Date.now() - at > DAY;
  const state = list.length && !left.length ? "done" : missed || left.some((t) => t.status) ? "problem" : d.approved_at ? "approved" : "draft";
  return { path, name, raw, state, missed, schedule: d.schedule || "", plan: d.plan || "", targets: d.targets || {}, image: d.image || "" };
}

// ---------- ringkasan ----------
// Satu item = satu post (thread berantai kira satu). state: draft | ready | posted | bad
const hasGap = (texts) => texts.some((x) => /\[ISI/i.test(x || ""));
const firstLine = (s) => String(s || "").trim().split("\n")[0] || "(tiada teks)";

function summary(queue, threads, social) {
  const items = [];
  const add = (ch, state, when, title, go, key, gap = false) => items.push({ ch, state, when: when ?? null, title: firstLine(title), go, key, gap });
  for (const q of queue) {
    if (q.status === "posted") { if (!q.thread_part || String(q.thread_part).startsWith("1/")) add("threads", "posted", Date.parse(q.posted_at) || null, q.text, "posted"); }
    else if (q.status === "draft" || q.status === "approved" || q.status === "failed") add("threads", { draft: "draft", approved: "ready", failed: "bad" }[q.status], null, q.text, "lulus", q.id, hasGap([q.text]));
  }
  for (const t of threads) {
    if (t.state === "broken") add("threads", "bad", null, t.name, "thread");
    else if (t.state === "draf") add("threads", "draft", parseSchedule(t.plan), t.base.parts[0], "thread", t.path, hasGap(t.base.parts));
    else if (t.state !== "posted") add("threads", t.missed || t.error ? "bad" : "ready", parseSchedule(t.schedule), t.base.parts[0], "jadual", t.path);
  }
  for (const p of social) {
    if (p.state === "broken") { add("social", "bad", null, p.name, "social"); continue; }
    const list = Object.values(p.targets), texts = list.map((t) => t.text);
    const at = p.state === "done" ? Math.max(...list.map((t) => Date.parse(t.posted_at) || 0)) || parseSchedule(p.schedule) : parseSchedule(p.schedule || p.plan);
    add("social", { done: "posted", problem: "bad", approved: "ready", draft: "draft" }[p.state], at, texts.find((x) => x?.trim()) || p.name, "social", p.path, p.state === "draft" && hasGap(texts));
  }
  return items;
}

const CH = { threads: "Threads", social: "FB & IG" };
const ST = { draft: "Perlu approve", ready: "Dijadualkan", posted: "Dah naik", bad: "Bermasalah" };
const MY = 8 * 36e5;
const dayOf = (ms) => new Date(ms + MY).toISOString().slice(0, 10);              // tarikh waktu Malaysia
const addDays = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const monday = (d) => addDays(d, -((new Date(d).getUTCDay() + 6) % 7));
const dateText = (d, o = { weekday: "short", day: "numeric", month: "short" }) => new Date(d).toLocaleDateString("ms-MY", { ...o, timeZone: "UTC" });

function itemRow(x) {
  const late = x.state === "draft" && x.when != null && x.when < Date.now();
  const pill = x.gap ? ["missed", "Perlu diisi"] : late ? ["missed", "Tarikh dah lepas"] : [{ draft: "draft", ready: "scheduled", posted: "approved", bad: "failed" }[x.state], ST[x.state]];
  return `<button class="item" data-go="${x.go}" data-k="${esc(x.key || "")}"><span class="item-t">${esc(x.title)}</span><span class="item-m"><span class="pill p-${pill[0]}">${pill[1]}</span>${CH[x.ch]}${x.when != null ? " · " + dateText(dayOf(x.when)) : ""}</span></button>`;
}

function summaryView() {
  const all = DATA.ringkas, today = dayOf(Date.now()), n = (f) => all.filter(f).length;
  const byWhen = (a, b) => (a.when ?? Infinity) - (b.when ?? Infinity);
  const bad = all.filter((x) => x.state === "bad");
  const soon = all.filter((x) => x.state === "draft" && x.when != null && dayOf(x.when) <= addDays(today, 7)).sort(byWhen);
  const next = all.filter((x) => x.state === "ready" && x.when != null).sort(byWhen)[0];

  const hero = `<section class="card"><h2>Perlu approve dalam 7 hari</h2><div class="hero">${soon.length}</div>
    <p class="sub">${next ? `Post seterusnya: ${CH[next.ch]}, ${dateText(dayOf(next.when))}.` : "Belum ada post yang dijadualkan."}</p>
    ${soon.slice(0, 3).map(itemRow).join("")}</section>`;

  const warn = bad.length ? `<section class="card alert"><h2>⚠ ${bad.length} post bermasalah</h2>${bad.map(itemRow).join("")}</section>` : "";

  const states = ["draft", "ready", "posted", "bad"].filter((s) => s !== "bad" || bad.length);
  const bars = Object.keys(CH).map((ch) => {
    const c = states.map((s) => [s, n((x) => x.ch === ch && x.state === s)]), total = c.reduce((a, [, v]) => a + v, 0);
    return `<div class="bar-h"><b>${CH[ch]}</b><span>${total} post</span></div><div class="seg" role="img" aria-label="${CH[ch]}: ${c.map(([s, v]) => `${ST[s]} ${v}`).join(", ")}">${c.filter(([, v]) => v).map(([s, v]) => `<i class="s-${s}" data-grow="${v}" title="${ST[s]}: ${v}"><span>${v}</span></i>`).join("") || '<i class="s-none" data-grow="1"></i>'}</div>`;
  }).join("");
  const status = `<section class="card"><h2>Status semua post</h2>${bars}
    <div class="legend">${states.map((s) => `<span><i class="s-${s}"></i>${ST[s]} <b>${n((x) => x.state === s)}</b></span>`).join("")}</div></section>`;

  // Kalendar 5 minggu, mula Isnin minggu ni
  const start = monday(today), map = new Map();
  for (const x of all) if (x.when != null) { const d = dayOf(x.when); map.set(d, [...(map.get(d) || []), x]); }
  const cells = Array.from({ length: 35 }, (_, i) => {
    const d = addDays(start, i), list = (map.get(d) || []).sort(byWhen), num = +d.slice(8);
    const label = `${dateText(d, { day: "numeric", month: "long" })}: ${list.map((x) => `${CH[x.ch]} ${ST[x.state].toLowerCase()}`).join(", ") || "tiada post"}`;
    return `<button class="day${d === today ? " today" : ""}${d === day ? " on" : ""}" data-day="${d}" aria-label="${label}" title="${label}"><span>${num === 1 || !i ? dateText(d, { day: "numeric", month: "short" }) : num}</span><span class="dots">${list.slice(0, 3).map((x) => `<i class="dot s-${x.state}">${x.ch === "threads" ? "T" : "F"}</i>`).join("")}</span></button>`;
  }).join("");
  const picked = day && (map.get(day) || []);
  const cal = `<section class="card"><h2>Kalendar 5 minggu</h2><div class="cal">${["Isn", "Sel", "Rab", "Kha", "Jum", "Sab", "Ahd"].map((h) => `<span class="dow">${h}</span>`).join("")}${cells}</div>
    <div class="legend"><span><b>T</b> Threads</span><span><b>F</b> FB & IG</span>${states.map((s) => `<span><i class="s-${s}"></i>${ST[s]}</span>`).join("")}</div>
    <div id="picked">${picked ? `<h3>${dateText(day, { weekday: "long", day: "numeric", month: "long" })}</h3>${picked.map(itemRow).join("") || '<p class="sub">Tiada post pada hari ni.</p>'}` : '<p class="sub">Tekan satu hari untuk tengok post dia.</p>'}</div></section>`;

  // Post naik setiap minggu, 8 minggu terakhir
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const w = addDays(start, (i - 7) * 7), end = addDays(w, 7);
    const hit = all.filter((x) => x.state === "posted" && x.when != null && dayOf(x.when) >= w && dayOf(x.when) < end);
    return { w, v: hit.length, t: hit.filter((x) => x.ch === "threads").length };
  });
  const top = Math.max(1, ...weeks.map((x) => x.v)), H = 110, W = 320, step = W / 8;
  const cols = weeks.map((x, i) => {
    const h = x.v / top * H, cx = i * step + step / 2, y = 130 - h, r = Math.min(4, h), tip = `Minggu ${dateText(x.w, { day: "numeric", month: "short" })}: ${x.v} post (Threads ${x.t}, FB & IG ${x.v - x.t})`;
    return `<g><title>${tip}</title><rect x="${i * step}" y="0" width="${step}" height="150" fill="transparent"/>${h ? `<path class="col" d="M${cx - 11} 130V${y + r}q0-${r} ${r}-${r}h${22 - 2 * r}q${r} 0 ${r} ${r}V130z"/>` : ""}<text class="val" x="${cx}" y="${y - 6}">${x.v}</text><text x="${cx}" y="146">${dateText(x.w, { day: "numeric", month: "short" })}</text></g>`;
  }).join("");
  const weekly = `<section class="card"><h2>Post yang naik setiap minggu</h2><p class="sub">Melalui sistem ni sahaja. Tarikh ialah hari Isnin minggu tu.</p>
    <svg viewBox="0 0 320 150" role="img" aria-label="Post naik setiap minggu: ${weeks.map((x) => `${dateText(x.w, { day: "numeric", month: "short" })} ${x.v}`).join(", ")}"><line x1="0" x2="320" y1="130.5" y2="130.5"/>${cols}</svg>
    <details><summary>Lihat sebagai jadual</summary><table><tr><th>Minggu</th><th>Threads</th><th>FB & IG</th></tr>${weeks.map((x) => `<tr><td>${dateText(x.w, { day: "numeric", month: "short" })}</td><td>${x.t}</td><td>${x.v - x.t}</td></tr>`).join("")}</table></details></section>`;

  return warn + hero + status + cal + weekly;
}

function goTo(where, key) {
  tab = where; render(); scrollTo(0, 0);
  const card = key && [...document.querySelectorAll("[data-key]")].find((c) => c.dataset.key === key);
  if (card) card.scrollIntoView({ block: "start" });
}

async function load() { DATA = build(await snapshot()); render(); }

// ---------- paparan ----------
const queueEdit = (q) => edits.get(q.id) ?? { text: q.text };
function threadEdit(t) {
  const [date = "", time = "08:30"] = (t.schedule || t.plan).split(" ").filter(Boolean);
  return edits.get(t.path) ?? { ...structuredClone(t.base), date, time };
}
const area = (text, i, label, max = MAX) => `<textarea data-max="${max}" data-i="${i}" aria-label="${label}">${esc(text)}</textarea><div class="count"></div>`;
const dirtyPill = (k) => `<span class="pill p-dirty" data-dirty ${edits.has(k) ? "" : "hidden"}>Belum simpan</span>`;

function queueCard(q) {
  return `<section class="card" data-key="${esc(q.id)}">
    <div class="meta"><span class="pill p-${esc(q.status)}">${esc({ draft: "Draf", approved: "Approved", failed: "Gagal" }[q.status])}</span>${dirtyPill(q.id)}${q.topic_tag ? `<span>#${esc(q.topic_tag)}</span>` : ""}<span>${fmt(q.created_at)}</span>${q.error ? `<span class="bad">${esc(q.error)}</span>` : ""}</div>
    ${area(queueEdit(q).text, 0, "Teks post")}
    <div class="row"><button class="b" data-a="save">Simpan</button>${q.status === "approved" ? `<button class="b" data-a="draft">Batal approve</button>` : `<button class="b go" data-a="approved">Approve</button>`}</div>
    <button class="b ghost full" data-a="rejected">Tolak</button></section>`;
}

function threadCard(t) {
  if (t.state === "broken") return `<section class="card"><span class="pill p-failed">Fail rosak</span> ${esc(t.name)}</section>`;
  const e = threadEdit(t), locked = t.state === "in_progress", sch = t.state === "scheduled";
  const pill = locked ? `<span class="pill p-draft">Tengah dipost</span>` : t.missed ? `<span class="pill p-missed">Terlepas ${esc(t.schedule)}</span>` : sch ? `<span class="pill p-scheduled">${esc(t.schedule)}</span>` : `<span class="pill p-draft">Draf</span>`;
  const head = `<div class="meta">${pill}${dirtyPill(t.path)}<span>${esc(t.name.replace(/^draf\/|\.json$/g, ""))}</span>${t.error ? `<span class="bad">${esc(t.error)}</span>` : ""}</div>`;
  if (locked) return `<section class="card">${head}<div class="text">${esc(t.base.parts.join("\n\n———\n\n"))}</div></section>`;
  return `<section class="card" data-key="${esc(t.path)}">${head}
    ${e.parts.map((p, i) => `<div class="part-h"><span>Bahagian ${i + 1}</span>${e.parts.length > 1 ? `<button class="b ghost" data-del="${i}">Buang</button>` : ""}</div>${area(p, i, "Bahagian " + (i + 1))}`).join("")}
    <button class="b" data-add>Tambah bahagian</button>
    <label>Topic tag<input data-f="topic_tag" value="${esc(e.topic_tag)}"></label>
    <label>Link gambar bahagian 1 (pilihan)<input data-f="image" type="url" value="${esc(e.image)}" placeholder="https://"></label>
    <div class="row"><label>Tarikh<input type="date" data-f="date" value="${esc(e.date)}"></label><label>Masa<select data-f="time">${SLOTS.map((s) => `<option ${s === e.time ? "selected" : ""}>${s}</option>`).join("")}</select></label></div>
    <div class="row"><button class="b" data-a="save">Simpan teks</button><button class="b blue" data-a="schedule">${sch ? "Tukar jadual" : "Jadualkan"}</button></div>
    ${sch ? `<button class="b ghost full" data-a="unschedule">Batal jadual</button>` : ""}</section>`;
}

function socialEdit(p) {
  if (edits.has(p.path)) return edits.get(p.path);
  const [date = "", time = "08:30"] = (p.schedule || p.plan).split(" ").filter(Boolean);
  const targets = {};
  for (const k in TARGETS) targets[k] = { on: !!p.targets[k], text: p.targets[k]?.text || "" };
  return { image: p.image, date, time, targets };
}
const isMedia = (u) => /^https:\/\/raw\.githubusercontent\.com\/[^\s"]+$/.test(u);

function socialCard(p) {
  if (p.state === "broken") return `<section class="card"><span class="pill p-failed">Fail rosak</span> ${esc(p.name)}</section>`;
  const e = socialEdit(p), done = p.state === "done", anyPosted = Object.values(p.targets).some((t) => t.status === "posted");
  const pill = done ? `<span class="pill">Dah post</span>` : p.missed ? `<span class="pill p-missed">Terlepas ${esc(p.schedule)}</span>`
    : p.state === "problem" ? `<span class="pill p-failed">Perlu semak</span>` : p.state === "approved" ? `<span class="pill p-scheduled">${esc(p.schedule)}</span>` : `<span class="pill p-draft">Draf</span>`;
  const blocks = Object.entries(TARGETS).map(([k, T]) => {
    const t = p.targets[k];
    if (t?.status === "posted") return `<div class="target"><b>${T.label}</b> <span class="pill p-approved">Dah naik</span> ${/^https:\/\/www\.(facebook|instagram)\.com\//.test(t.link) ? `<a href="${esc(t.link)}" target="_blank" rel="noopener noreferrer">Buka</a>` : ""}<div class="text">${esc(t.text)}</div></div>`;
    if (done) return "";
    if (t?.status === "unknown") return `<div class="target"><b>${T.label}</b> <span class="pill p-failed">Tak pasti dah naik</span><p>Sambungan terputus masa post. Buka ${T.label} dan semak sendiri.</p><div class="row"><button class="b" data-a="up" data-k="${k}">Dah naik</button><button class="b" data-a="notup" data-k="${k}">Belum naik</button></div></div>`;
    return `<div class="target"><label class="check"><input type="checkbox" data-on="${k}" ${e.targets[k].on ? "checked" : ""}><b>${T.label}</b></label>
      ${t?.error ? `<p class="bad">Gagal: ${esc(t.error)}</p>` : ""}
      <div ${e.targets[k].on ? "" : "hidden"}>${area(e.targets[k].text, k, "Teks " + T.label, T.max)}${k === "ig_digital" ? `<button class="b" data-copy>Guna teks Facebook</button>` : ""}</div></div>`;
  }).join("");
  const head = `<div class="meta">${pill}${dirtyPill(p.path)}<span>${esc(p.name)}</span></div>`;
  const img = isMedia(e.image) ? `<img class="preview" src="${esc(e.image)}" alt="Gambar post">` : "";
  if (done) return `<section class="card">${head}${img}${blocks}</section>`;
  return `<section class="card" data-key="${esc(p.path)}">${head}${img}
    ${anyPosted ? "" : `<label class="b pick">${e.image ? "Tukar gambar" : "Pilih gambar"}<input type="file" accept="image/*" data-file></label>
    <label>Atau link gambar JPG<input data-f="image" type="url" value="${esc(e.image)}" placeholder="https://"></label>`}
    ${blocks}
    <div class="row"><label>Tarikh<input type="date" data-f="date" value="${esc(e.date)}"></label><label>Masa<select data-f="time">${SLOTS.map((s) => `<option ${s === e.time ? "selected" : ""}>${s}</option>`).join("")}</select></label></div>
    <div class="row"><button class="b" data-a="save">Simpan</button><button class="b blue" data-a="approve">${p.state === "draft" ? "Approve & jadual" : "Tukar jadual"}</button></div>
    ${p.state !== "draft" ? `<button class="b ghost full" data-a="cancel">Batal approve</button>` : anyPosted ? "" : `<button class="b ghost full" data-a="delete">Padam draf</button>`}</section>`;
}

const postedCard = (q) => `<section class="card"><div class="meta"><span class="pill">${q.thread_part ? "Thread " + esc(q.thread_part) : "Post"}</span><span>${fmt(q.posted_at)}</span>${/^https:\/\/www\.threads\.(com|net)\//.test(q.permalink) ? `<a href="${esc(q.permalink)}" target="_blank" rel="noopener noreferrer">Buka di Threads</a>` : ""}</div><div class="text">${esc(q.text)}</div></section>`;

function render() {
  const on = !!DATA;
  for (const id of ["refresh", "logout", "tabs"]) $("#" + id).hidden = !on;
  if (!on) return renderLogin();
  $("#tabs").innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" class="${id === tab ? "on" : ""}">${id === "ringkas" ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20v-7M12 20V4M19 20v-11"/></svg>` : `<b>${DATA[id].length}</b>`}${label}</button>`).join("");
  if (tab === "ringkas") {
    $("#main").innerHTML = summaryView();
    document.querySelectorAll("[data-grow]").forEach((el) => (el.style.flexGrow = el.dataset.grow)); // CSP tak benarkan style dalam HTML
    return;
  }
  const hint = {
    lulus: "Bila Approve, post akan dipost pada run seterusnya (08:30 atau 12:30), satu setiap run.",
    thread: "Draf tak akan dipost sampai kau jadualkan.",
    jadual: "Thread ni akan dipost sendiri. GitHub kadang-kadang lewat.",
    posted: "15 post terakhir di Threads.",
    social: "Post naik ke FB dan IG hanya lepas kau Approve. GitHub kadang-kadang lewat.",
  }[tab];
  const card = { lulus: queueCard, thread: threadCard, jadual: threadCard, social: socialCard, posted: postedCard }[tab];
  $("#main").innerHTML = `<p class="hint">${hint}</p>` + (tab === "thread" || tab === "social" ? `<button class="b full" id="new">${tab === "thread" ? "Thread" : "Post"} baru</button><p></p>` : "") + (DATA[tab].map(card).join("") || `<p class="empty">Tiada apa di sini.</p>`);
  document.querySelectorAll("textarea").forEach(fit);
}

function fit(el) {
  el.style.height = "auto"; el.style.height = el.scrollHeight + 2 + "px";
  const c = el.nextElementSibling, n = el.value.trim().length;
  c.textContent = `${n}/${el.dataset.max}`; c.classList.toggle("over", n > +el.dataset.max);
}

function renderLogin() {
  $("#main").innerHTML = `<section class="card"><h2>Masuk</h2>
    <p>Tampal token GitHub kau. Token disimpan dalam browser peranti ni sahaja.</p>
    <label>Token GitHub<input id="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_..."></label>
    <button class="b go full" id="login">Masuk</button></section>
    <section class="card"><h2>Macam mana nak dapat token</h2><ol>
    <li>Buka <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">page token GitHub</a>.</li>
    <li>Expiration: pilih 90 hari.</li>
    <li>Repository access: <b>Only select repositories</b>, pilih repo automation kau dan <b>threads-media</b> (untuk upload gambar).</li>
    <li>Permissions: <b>Contents: Read and write</b>, dan <b>Actions: Read-only</b>. Yang lain biarkan.</li>
    <li>Generate, copy dan tampal di atas.</li></ol>
    <p class="hint">Phone hilang? Padam token tu di GitHub dan akses terus mati.</p></section>`;
}

async function login() {
  token = $("#token").value.trim();
  try {
    if (!token.startsWith("github_pat_")) throw new Error("Guna fine-grained token (bermula dengan github_pat_). Token jenis lain terlalu luas aksesnya.");
    const mine = (await gh("/user/repos?visibility=private&per_page=100")).filter((r) => r.permissions?.push);
    if (mine.length !== 1) throw new Error(mine.length ? "Token ni boleh buka lebih dari satu repo private. Buat token untuk satu repo sahaja." : "Token ni tak ada akses ke mana-mana repo private.");
    repo = mine[0].full_name;
    await assertIdle().catch((e) => { if (/permission/.test(e.message)) throw e; });
    const snap = await snapshot();
    localStorage.setItem(LS.token, token); localStorage.setItem(LS.repo, repo);
    DATA = build(snap); render();
  } catch (e) { token = repo = ""; throw e; }
}

function logout() {
  localStorage.removeItem(LS.token); localStorage.removeItem(LS.repo);
  token = repo = ""; DATA = null; edits.clear(); blobs.clear(); render();
}

// ---------- tindakan ----------
function cleanText(s, label, max = MAX) {
  const t = String(s).trim();
  if (!t) throw new Error(`${label} kosong.`);
  if (t.length > max) throw new Error(`${label} ada ${t.length} aksara (had ${max}).`);
  return t;
}

function saveQueue(shown, status) {
  const text = status === "rejected" ? null : cleanText(queueEdit(shown).text, "Teks");
  return commit((snap) => {
    const item = snap.queue.find((q) => q.id === shown.id);
    if (!item || item.text !== shown.text || item.status !== shown.status) throw new Error("Post ni dah berubah di tempat lain. Copy edit kau, kemudian Refresh.");
    const now = new Date().toISOString();
    if (text !== null && text !== item.text) { item.text = text; item.revised_at = now; }
    if (status) {
      item.status = status; delete item.error;
      if (status === "approved") item.approved_at = now; else delete item.approved_at;
    }
    return { message: `queue ${item.id} (${status || "edit"})`, files: { [QUEUE]: toJson(snap.queue) } };
  });
}

function saveThread(shown, action) {
  const e = threadEdit(shown);
  let parts, image, when;
  if (action !== "unschedule") {
    parts = e.parts.map((p, i) => cleanText(p, `Bahagian ${i + 1}`));
    image = e.image.trim();
    if (image && !/^https:\/\/\S+$/.test(image)) throw new Error("Link gambar mesti bermula dengan https://");
  }
  if (action === "schedule") {
    when = `${e.date} ${e.time}`;
    const at = parseSchedule(when);
    if (!at) throw new Error("Pilih tarikh dulu.");
    if (!SLOTS.includes(e.time)) throw new Error("Pilih salah satu slot masa.");
    if (at < Date.now()) throw new Error("Masa tu dah lepas. Pilih masa akan datang.");
  }
  return commit((snap) => {
    const raw = snap.files.get(shown.path);
    if (raw !== shown.raw) throw new Error("Thread ni dah berubah di tempat lain. Copy edit kau, kemudian Refresh.");
    const d = JSON.parse(raw);
    if (d.progress || wasPosted(d, snap.queue)) throw new Error("Thread ni dah atau tengah dipost.");
    if (parts) {
      if (wasPosted({ parts }, snap.queue)) throw new Error("Teks bahagian 1 sama dengan post yang dah naik.");
      d.parts = parts;
      const tag = e.topic_tag.trim();
      if (tag) d.topic_tag = tag; else delete d.topic_tag;
      if (image) d.image = image; else delete d.image;
    }
    const base = shown.name.replace(/^draf\/|\.json$/g, "");
    let path = shown.path;
    if (when) { d.schedule = when; delete d.error; if (shown.name.startsWith("draf/")) path = freePath(snap, `${TDIR}${e.date}-${base}`); }
    if (action === "unschedule") { delete d.schedule; path = freePath(snap, `${TDIR}draf/${base.replace(/^\d{4}-\d{2}-\d{2}-/, "")}`); }
    const files = { [path]: toJson(d) };
    if (path !== shown.path) files[shown.path] = null;
    return { message: `${action} ${base}${when ? " " + when : ""}`, files };
  });
}

function saveSocial(shown, action, key) {
  const e = socialEdit(shown);
  let when;
  const image = e.image.trim();
  if (["save", "approve"].includes(action) && image && !/^https:\/\/\S+$/.test(image)) throw new Error("Link gambar mesti bermula dengan https://");
  if (action === "approve") {
    when = `${e.date} ${e.time}`;
    const at = parseSchedule(when);
    if (!at) throw new Error("Pilih tarikh dulu.");
    if (!SLOTS.includes(e.time)) throw new Error("Pilih salah satu slot masa.");
    if (at < Date.now()) throw new Error("Masa tu dah lepas. Pilih masa akan datang.");
  }
  return commit((snap) => {
    if (snap.files.get(shown.path) !== shown.raw) throw new Error("Post ni dah berubah di tempat lain. Copy edit kau, kemudian Refresh.");
    const d = JSON.parse(shown.raw);
    d.targets ||= {};
    const files = {};
    if (action === "delete") { files[shown.path] = null; return { message: `padam social ${shown.name}`, files }; }
    if (action === "up") d.targets[key] = { ...d.targets[key], status: "posted", error: undefined };
    else if (action === "notup") { delete d.targets[key].status; delete d.targets[key].error; delete d.approved_at; }
    else if (action === "cancel") { delete d.approved_at; delete d.schedule; for (const t of Object.values(d.targets)) if (t.status === "failed") { delete t.status; delete t.error; } }
    else {
      for (const k in TARGETS) {
        const old = d.targets[k];
        if (old?.status === "posted" || old?.status === "unknown") continue;
        if (!e.targets[k].on) { delete d.targets[k]; continue; }
        const text = e.targets[k].text.trim();
        // Post yang dah approve mesti sentiasa lengkap, walaupun cuma tekan Simpan.
        if (action === "approve" || d.approved_at) {
          cleanText(text, `Teks ${TARGETS[k].label}`, TARGETS[k].max);
          if (/\[ISI/i.test(text)) throw new Error("Masih ada [ISI: ...] yang belum diisi.");
          if (k.startsWith("ig_") && !image) throw new Error("Instagram perlukan gambar.");
          if (k.startsWith("ig_") && !/\.jpe?g(\?|$)/i.test(image)) throw new Error("Instagram terima gambar JPG sahaja. Guna butang Pilih gambar.");
          if (k.startsWith("ig_") && (text.match(/#[\p{L}\p{N}_]+/gu) || []).length > 30) throw new Error("Instagram had 30 hashtag.");
        }
        d.targets[k] = action === "approve" ? { text } : { ...old, text };
      }
      if (image) d.image = image; else delete d.image;
      if (action === "approve") {
        if (!Object.values(d.targets).some((t) => !t.status)) throw new Error("Tick sekurang-kurangnya satu platform.");
        d.schedule = when; d.approved_at = new Date().toISOString();
      }
    }
    files[shown.path] = toJson(d);
    return { message: `social ${action} ${shown.name}${when ? " " + when : ""}`, files };
  });
}

// Tukar gambar kepada JPG (had Instagram: nisbah 4:5 hingga 1.91:1, lebar 1440, 8 MB), kemudian simpan dalam repo gambar public.
async function uploadImage(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error("Gambar ni tak dapat dibuka. Cuba JPG atau PNG."); }
  const r = bmp.width / bmp.height;
  const boxW = r < 0.8 ? bmp.height * 0.8 : bmp.width, boxH = r > 1.91 ? bmp.width / 1.91 : bmp.height;
  const scale = Math.min(1, 1440 / boxW);
  const c = document.createElement("canvas");
  c.width = Math.round(boxW * scale); c.height = Math.round(boxH * scale);
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  const w = bmp.width * scale, h = bmp.height * scale;
  g.drawImage(bmp, (c.width - w) / 2, (c.height - h) / 2, w, h);
  const blob = await new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.9));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  const owner = repo.split("/")[0], rand = crypto.randomUUID().slice(0, 8);
  const name = `social-${new Date().toISOString().slice(0, 10)}-${rand}.jpg`;
  try { await gh(`/repos/${owner}/${MEDIA}/contents/${name}`, { method: "PUT", body: { message: "gambar " + name, content: btoa(bin) } }); }
  catch (e) { if (e.status === 403 || e.status === 404) throw new Error(`Token belum ada akses ke repo ${MEDIA}. Tambah repo tu dalam tetapan token di GitHub.`); throw e; }
  return `https://raw.githubusercontent.com/${owner}/${MEDIA}/main/${name}`;
}

function freePath(snap, stem) {
  let p = `${stem}.json`;
  for (let n = 2; snap.files.has(p); n++) p = `${stem}-${n}.json`;
  return p;
}

function newThread() {
  const title = prompt(`Nama pendek untuk ${tab === "social" ? "post" : "thread"} baru:`);
  if (title === null) return false;
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  if (!slug) throw new Error("Bagi nama pendek dulu.");
  if (tab === "social") return commit((snap) => ({ message: `social baru ${slug}`, files: { [freePath(snap, SDIR + slug)]: toJson({ targets: Object.fromEntries(Object.keys(TARGETS).map((k) => [k, { text: "" }])) }) } }));
  return commit((snap) => ({ message: `thread baru ${slug}`, files: { [freePath(snap, `${TDIR}draf/${slug}`)]: toJson({ parts: [""] }) } }));
}

async function run(fn, done) {
  if (busy) return;
  busy = true;
  const buttons = [...document.querySelectorAll("button")];
  buttons.forEach((b) => (b.disabled = true));
  try { if ((await fn()) !== false && done) toast(done); }
  catch (e) { toast(e.message, true); }
  finally { busy = false; buttons.forEach((b) => (b.disabled = false)); }
}

const ASK = {
  approved: "Approve post ni? Ia akan naik ke Threads pada run seterusnya (08:30 atau 12:30).",
  rejected: "Tolak draf ni? Ia tak akan dipost.",
  delete: "Padam draf ni?",
  cancel: "Batal approve? Post ni jadi draf semula dan tak akan naik. Edit yang belum disimpan akan hilang.",
  up: "Sahkan post ni dah naik?",
  notup: "Sahkan post ni BELUM naik? Lepas ni kau boleh jadualkan semula. Kalau sebenarnya dah naik, ia akan jadi dua kali.",
  unschedule: "Batal jadual? Thread ni pindah balik ke draf. Edit yang belum disimpan akan hilang.",
};

const findItem = (key) => tab === "lulus" ? DATA.lulus.find((q) => q.id === key) : DATA[tab].find((t) => t.path === key);

function track(card) {
  const key = card.dataset.key, item = findItem(key);
  const texts = [...card.querySelectorAll("textarea")].map((t) => t.value);
  let val, orig;
  edits.delete(key);
  if (tab === "social") {
    orig = socialEdit(item);
    val = { image: orig.image, date: "", time: "", targets: {} };
    card.querySelectorAll("[data-f]").forEach((f) => (val[f.dataset.f] = f.value));
    for (const k in TARGETS) {
      const on = $(`[data-on="${k}"]`, card), ta = $(`textarea[data-i="${k}"]`, card);
      val.targets[k] = on ? { on: on.checked, text: ta.value } : orig.targets[k];
      if (on) ta.parentElement.hidden = !on.checked;
    }
    card.querySelectorAll("textarea").forEach(fit);
  } else if (tab === "lulus") { val = { text: texts[0] }; orig = queueEdit(item); }
  else {
    orig = threadEdit(item);
    val = { parts: texts };
    card.querySelectorAll("[data-f]").forEach((f) => (val[f.dataset.f] = f.value));
    val = { topic_tag: val.topic_tag, image: val.image, parts: val.parts, date: val.date, time: val.time };
  }
  if (!same(val, orig)) edits.set(key, val);
  $("[data-dirty]", card).hidden = !edits.has(key);
}

document.addEventListener("input", (e) => {
  if (e.target.matches("textarea")) fit(e.target);
  const card = e.target.closest("[data-key]");
  if (card) track(card);
});

document.addEventListener("change", (e) => {
  if (!e.target.matches("[data-file]") || !e.target.files[0]) return;
  const file = e.target.files[0], card = e.target.closest("[data-key]"), item = findItem(card.dataset.key);
  e.target.value = "";
  if (busy || !confirm("Gambar ni akan disimpan di tempat PUBLIC sebaik kau pilih, sebab Facebook dan Instagram perlukan link awam. Jangan guna gambar client atau peribadi tanpa izin. Teruskan?")) return;
  run(async () => {
    const image = await uploadImage(file);
    edits.set(item.path, { ...structuredClone(socialEdit(item)), image });
    render();
  }, "Gambar siap. Tekan Simpan.");
});

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || busy) return;
  if (b.id === "login") return run(login);
  if (b.id === "logout") { if (confirm("Keluar? Token dipadam dari peranti ni.")) logout(); return; }
  if (b.id === "refresh") return run(load, "Data terkini.");
  if (b.id === "new") return run(async () => (await newThread()) === false ? false : load(), "Draf baru dibuat.");
  if (b.dataset.go) return goTo(b.dataset.go, b.dataset.k);
  if (b.dataset.day) { day = day === b.dataset.day ? null : b.dataset.day; const y = scrollY; render(); scrollTo(0, y); return; }
  if (b.dataset.tab) { tab = b.dataset.tab; render(); return scrollTo(0, 0); }
  const card = b.closest("[data-key]");
  if (!card) return;
  const key = card.dataset.key, item = findItem(key);
  if (b.dataset.del != null || b.hasAttribute("data-add")) {
    const ed = structuredClone(threadEdit(item));
    if (b.dataset.del != null) { if (!confirm("Buang bahagian ni?")) return; ed.parts.splice(+b.dataset.del, 1); } else ed.parts.push("");
    edits.set(key, ed);
    return render();
  }
  if (b.hasAttribute("data-copy")) {
    const ed = structuredClone(socialEdit(item));
    if (ed.targets.ig_digital.text.trim() && !confirm("Ganti teks Instagram dengan teks Facebook?")) return;
    ed.targets.ig_digital.text = ed.targets.fb_digital.on ? ed.targets.fb_digital.text : item.targets.fb_digital?.text || "";
    edits.set(key, ed);
    return render();
  }
  const a = b.dataset.a;
  if (a === "approve") {
    const ed = socialEdit(item);
    if (!ed.date) return toast("Pilih tarikh dulu.", true);
    const on = Object.keys(TARGETS).filter((k) => ed.targets[k].on && !["posted", "unknown"].includes(item.targets[k]?.status)).map((k) => TARGETS[k].label);
    if (!on.length) return toast("Tick sekurang-kurangnya satu platform.", true);
    if (!confirm(`Approve post ni untuk ${on.join(" dan ")} pada ${ed.date} ${ed.time}? Ia akan naik sendiri.`)) return;
  }
  if (a === "schedule") {
    const ed = threadEdit(item);
    if (!ed.date) return toast("Pilih tarikh dulu.", true);
    if (!confirm(`Jadualkan thread ni pada ${ed.date} ${ed.time}? Ia akan naik ke Threads sendiri.`)) return;
  } else if (ASK[a] && !confirm(ASK[a])) return;
  const sent = JSON.stringify(edits.get(key));
  run(async () => {
    await (tab === "social" ? saveSocial(item, a, b.dataset.k) : tab === "lulus" ? saveQueue(item, a === "save" ? null : a) : saveThread(item, a));
    if (JSON.stringify(edits.get(key)) === sent) edits.delete(key); // kekalkan kalau kau sambung menaip masa menyimpan
    try { await load(); } catch { throw new Error("Dah disimpan, tapi paparan tak dapat dikemas kini. Tekan Refresh."); }
  }, "Dah simpan ke GitHub.");
});

addEventListener("beforeunload", (e) => { if (edits.size) e.preventDefault(); });

if (token && repo) load().catch((e) => {
  toast(e.message, true);
  $("#main").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
  $("#refresh").hidden = $("#logout").hidden = false;
}); else render();
