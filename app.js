"use strict";
// Dashboard statik. Tiada data atau token dalam kod ini: semuanya dibaca terus dari repo private
// melalui GitHub API, guna token yang pengguna tampal sendiri (disimpan dalam browser peranti itu sahaja).
if (window.top !== window.self) { document.body.textContent = ""; throw new Error("Tak boleh dibuka dalam frame."); }

const API = "https://api.github.com";
const BRANCH = "main";
const QUEUE = "data/queue.json";
const TDIR = "data/threads/";
const MAX = 500;
const SLOTS = ["06:30", "08:30", "12:30"];
const DAY = 864e5;
const LS = { token: "dash.token", repo: "dash.repo" };
const TABS = [["lulus", "Semak"], ["thread", "Draf thread"], ["jadual", "Berjadual"], ["posted", "Dah post"]];

let token = localStorage.getItem(LS.token) || "";
let repo = localStorage.getItem(LS.repo) || "";
let DATA = null, tab = "lulus", busy = false;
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
  const want = tree.tree.filter((f) => f.type === "blob" && (f.path === QUEUE || /^data\/threads\/(draf\/)?[^/]+\.json$/.test(f.path)));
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
  const threads = [];
  for (const [path, raw] of snap.files) {
    if (path === QUEUE) continue;
    const name = path.slice(TDIR.length);
    let d;
    try { d = JSON.parse(raw); } catch { threads.push({ path, name, state: "broken" }); continue; }
    const state = wasPosted(d, snap.queue) ? "posted" : d.progress ? "in_progress" : name.startsWith("draf/") ? "draf" : d.schedule != null ? "scheduled" : "draf";
    const at = parseSchedule(d.schedule);
    threads.push({ path, name, raw, state, schedule: d.schedule ?? null, error: d.error, missed: state === "scheduled" && at != null && Date.now() - at > DAY, base: threadFields(d) });
  }
  threads.sort((a, b) => a.name.localeCompare(b.name));
  return {
    lulus: snap.queue.filter((q) => ["draft", "approved", "failed"].includes(q.status)),
    thread: threads.filter((t) => t.state === "draf" || t.state === "broken"),
    jadual: threads.filter((t) => t.state === "scheduled" || t.state === "in_progress").sort((a, b) => String(a.schedule).localeCompare(String(b.schedule))),
    posted: snap.queue.filter((q) => q.status === "posted").sort((a, b) => String(b.posted_at).localeCompare(String(a.posted_at))).slice(0, 15),
  };
}

async function load() { DATA = build(await snapshot()); render(); }

// ---------- paparan ----------
const queueEdit = (q) => edits.get(q.id) ?? { text: q.text };
function threadEdit(t) {
  const [date = "", time = "08:30"] = (t.schedule || "").split(" ");
  return edits.get(t.path) ?? { ...structuredClone(t.base), date, time };
}
const area = (text, i, label) => `<textarea data-i="${i}" aria-label="${label}">${esc(text)}</textarea><div class="count"></div>`;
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

const postedCard = (q) => `<section class="card"><div class="meta"><span class="pill">${q.thread_part ? "Thread " + esc(q.thread_part) : "Post"}</span><span>${fmt(q.posted_at)}</span>${/^https:\/\/www\.threads\.(com|net)\//.test(q.permalink) ? `<a href="${esc(q.permalink)}" target="_blank" rel="noopener noreferrer">Buka di Threads</a>` : ""}</div><div class="text">${esc(q.text)}</div></section>`;

function render() {
  const on = !!DATA;
  for (const id of ["refresh", "logout", "tabs"]) $("#" + id).hidden = !on;
  if (!on) return renderLogin();
  $("#tabs").innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" class="${id === tab ? "on" : ""}"><b>${DATA[id].length}</b>${label}</button>`).join("");
  const hint = {
    lulus: "Bila Approve, post akan dipost pada run seterusnya (08:30 atau 12:30), satu setiap run.",
    thread: "Draf tak akan dipost sampai kau jadualkan.",
    jadual: "Thread ni akan dipost sendiri. GitHub kadang-kadang lewat.",
    posted: "15 post terakhir.",
  }[tab];
  const card = { lulus: queueCard, thread: threadCard, jadual: threadCard, posted: postedCard }[tab];
  $("#main").innerHTML = `<p class="hint">${hint}</p>` + (tab === "thread" ? `<button class="b full" id="new">Thread baru</button><p></p>` : "") + (DATA[tab].map(card).join("") || `<p class="empty">Tiada apa di sini.</p>`);
  document.querySelectorAll("textarea").forEach(fit);
}

function fit(el) {
  el.style.height = "auto"; el.style.height = el.scrollHeight + 2 + "px";
  const c = el.nextElementSibling, n = el.value.trim().length;
  c.textContent = `${n}/${MAX}`; c.classList.toggle("over", n > MAX);
}

function renderLogin() {
  $("#main").innerHTML = `<section class="card"><h2>Masuk</h2>
    <p>Tampal token GitHub kau. Token disimpan dalam browser peranti ni sahaja.</p>
    <label>Token GitHub<input id="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_..."></label>
    <button class="b go full" id="login">Masuk</button></section>
    <section class="card"><h2>Macam mana nak dapat token</h2><ol>
    <li>Buka <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">page token GitHub</a>.</li>
    <li>Expiration: pilih 90 hari.</li>
    <li>Repository access: <b>Only select repositories</b>, pilih repo automation kau sahaja.</li>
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
function cleanText(s, label) {
  const t = String(s).trim();
  if (!t) throw new Error(`${label} kosong.`);
  if (t.length > MAX) throw new Error(`${label} ada ${t.length} aksara (had ${MAX}).`);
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

function freePath(snap, stem) {
  let p = `${stem}.json`;
  for (let n = 2; snap.files.has(p); n++) p = `${stem}-${n}.json`;
  return p;
}

function newThread() {
  const title = prompt("Nama pendek untuk thread baru:");
  if (title === null) return false;
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  if (!slug) throw new Error("Bagi nama pendek untuk thread ni.");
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
  unschedule: "Batal jadual? Thread ni pindah balik ke draf. Edit yang belum disimpan akan hilang.",
};

const findItem = (key) => tab === "lulus" ? DATA.lulus.find((q) => q.id === key) : DATA[tab].find((t) => t.path === key);

function track(card) {
  const key = card.dataset.key, item = findItem(key);
  const texts = [...card.querySelectorAll("textarea")].map((t) => t.value);
  let val, orig;
  edits.delete(key);
  if (tab === "lulus") { val = { text: texts[0] }; orig = queueEdit(item); }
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

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || busy) return;
  if (b.id === "login") return run(login);
  if (b.id === "logout") { if (confirm("Keluar? Token dipadam dari peranti ni.")) logout(); return; }
  if (b.id === "refresh") return run(load, "Data terkini.");
  if (b.id === "new") return run(async () => (await newThread()) === false ? false : load(), "Draf baru dibuat.");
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
  const a = b.dataset.a;
  if (a === "schedule") {
    const ed = threadEdit(item);
    if (!ed.date) return toast("Pilih tarikh dulu.", true);
    if (!confirm(`Jadualkan thread ni pada ${ed.date} ${ed.time}? Ia akan naik ke Threads sendiri.`)) return;
  } else if (ASK[a] && !confirm(ASK[a])) return;
  const sent = JSON.stringify(edits.get(key));
  run(async () => {
    await (tab === "lulus" ? saveQueue(item, a === "save" ? null : a) : saveThread(item, a));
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
