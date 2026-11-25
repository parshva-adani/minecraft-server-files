"use strict";
// Public Treasury dashboard. Reads data/snapshot.json, data/history.json, data/names.json.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const fmt = n => n.toLocaleString("en-US");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = id => id.replace(/^minecraft:/, "");

// Stack sizes that aren't 64 (enough for a good "stacks" estimate).
const STACK16 = /(ender_pearl|egg|snowball|sign|bucket$|banner$|honey_bottle|armor_stand|written_book|wind_charge)/;
const STACK1 = /(sword|pickaxe|_axe$|shovel|hoe$|helmet|chestplate|leggings|boots|bow$|crossbow|trident|shield|elytra|potion|shulker_box|bundle|_boat|minecart|saddle|totem|music_disc|_bed$|enchanted_book|mace|brush|spyglass|fishing_rod|flint_and_steel|shears|horse_armor|_on_a_stick|stew|soup|cake|goat_horn)/;
const stackSize = id => STACK1.test(id) ? 1 : STACK16.test(id) ? 16 : 64;

let S = null, H = [], NAMES = {};
const state = { sort: "stored", asc: false, filter: "all", q: "", layer: null, range: 1, mapMode: "layers", find: "" };

const nameOf = id => NAMES[short(id)] || short(id).replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
function icon(id, cls = "") {
  const s = short(id);
  return `<span class="ico ${cls}" data-icon="${esc(s)}" style="background-image:url('icons/${encodeURIComponent(s)}.png')" title="${esc(nameOf(id))}"></span>`;
}
// Swap broken icons for a letter tile.
function fixIcons(root = document) {
  $$(".ico[data-icon]:not([data-ok])", root).forEach(el => {
    el.dataset.ok = "1";
    const img = new Image();
    img.onerror = () => { el.style.backgroundImage = "none"; el.classList.add("letter"); el.textContent = el.dataset.icon[0].toUpperCase(); };
    img.src = `icons/${encodeURIComponent(el.dataset.icon)}.png`;
  });
}

// ---------- data: plain files locally, encrypted vault when published ----------
const PASS_KEY = "treasury.pass";
const keyCache = {};
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function deriveKey(pass, vault) {
  const id = vault.salt + "|" + pass;
  if (!keyCache[id]) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
    keyCache[id] = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(vault.salt), iterations: vault.iter },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  }
  return keyCache[id];
}

async function decryptVault(vault, pass) {
  const key = await deriveKey(pass, vault);
  const zipped = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(vault.iv) }, key, unb64(vault.ct));
  const text = await new Response(new Blob([zipped]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return JSON.parse(text);
}

let sessionPass = null;
function askPassphrase(error) {
  return new Promise(resolve => {
    const box = $("#unlock");
    box.hidden = false;
    $("#unlockErr").textContent = error || "";
    const input = $("#unlockPass");
    input.value = ""; input.focus();
    $("#unlockForm").onsubmit = e => {
      e.preventDefault();
      const p = input.value.trim().toLowerCase();
      if (!p) return;
      $("#unlockBtn").disabled = true; $("#unlockBtn").textContent = "Unlocking…";
      resolve({ pass: p, remember: $("#unlockRemember").checked });
    };
  });
}

async function getData() {
  const bust = "?t=" + Date.now();
  const plain = await fetch("data/snapshot.json" + bust).catch(() => null);
  if (plain && plain.ok) {
    const hist = await fetch("data/history.json" + bust).then(r => r.ok ? r.json() : []).catch(() => []);
    return { snap: await plain.json(), hist };
  }
  const vault = await fetch("data/vault.json" + bust).then(r => { if (!r.ok) throw new Error("no data published yet"); return r.json(); });
  let pass = sessionPass || localStorage.getItem(PASS_KEY), error = null;
  for (;;) {
    if (pass) {
      try {
        const data = await decryptVault(vault, pass);
        sessionPass = pass;
        $("#unlock").hidden = true;
        return { snap: data.snapshot, hist: data.history };
      } catch {
        localStorage.removeItem(PASS_KEY); sessionPass = null;
        error = "That passphrase didn't work. Check it and try again.";
      }
    }
    const r = await askPassphrase(error);
    pass = r.pass;
    $("#unlockBtn").disabled = false; $("#unlockBtn").textContent = "Unlock";
    if (r.remember) localStorage.setItem(PASS_KEY, pass);
  }
}

function lock() { localStorage.removeItem(PASS_KEY); sessionPass = null; location.reload(); }

async function load() {
  const [{ snap, hist }, names] = await Promise.all([
    getData(),
    NAMES && Object.keys(NAMES).length ? Promise.resolve(NAMES) : fetch("data/names.json").then(r => r.json()).catch(() => ({})),
  ]);
  // Only compare snapshots taken with the current bounding box, so box changes don't show as movements.
  const box = JSON.stringify([...snap.bbox.min, ...snap.bbox.max]);
  S = snap; H = hist.filter(h => JSON.stringify(h.box) === box); NAMES = names;
  render();
}

function ago(iso) {
  if (!iso) return "unknown";
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " days ago";
}

const containerById = () => Object.fromEntries(S.containers.map(c => [c.id, c]));

function computeFlags() {
  const flags = { shulkers: [], mixed: [], full: [], processing: [] };
  for (const c of S.containers) {
    const types = new Set(c.items.map(i => i.id));
    c.items.forEach(i => { if (i.contents) flags.shulkers.push({ c, item: i }); });
    if (c.flag_shulker_block) flags.shulkers.push({ c, item: null });
    if (c.role === "process" && c.items.length) flags.processing.push(c);
    if (c.role === "storage" && types.size > 1) flags.mixed.push({ c, types: [...types] });
    if (c.role === "storage" && c.slots_total && c.slots_used / c.slots_total >= 0.9) flags.full.push(c);
  }
  return flags;
}

function deltaFor(range) {
  if (H.length < 2) return {};
  const last = H[H.length - 1];
  let base;
  if (range === 1) base = H[H.length - 2];
  else {
    const cut = new Date(last.t) - range * 1000;
    base = H.find(h => new Date(h.t) >= cut) || H[0];
    if (base === last) base = H[H.length - 2];
  }
  const out = {}, keys = new Set([...Object.keys(last.totals), ...Object.keys(base.totals)]);
  for (const k of keys) {
    const a = base.totals[k] || [0, 0, 0], b = last.totals[k] || [0, 0, 0];
    const d = (b[0] + b[2]) - (a[0] + a[2]);
    if (d) out[k] = d;
  }
  return out;
}

function render() {
  const items = Object.entries(S.items).map(([id, v]) => ({ id, ...v }));
  const storage = S.containers.filter(c => c.role === "storage");
  const proc = S.containers.filter(c => c.role === "process");
  const used = storage.reduce((a, c) => a + c.slots_used, 0), total = storage.reduce((a, c) => a + c.slots_total, 0);
  const stored = items.reduce((a, i) => a + i.stored, 0), inProc = items.reduce((a, i) => a + i.in_process, 0);
  const inShulk = items.reduce((a, i) => a + i.in_shulkers, 0);
  const flags = computeFlags();

  const stale = S.world_saved_at && (Date.now() - new Date(S.world_saved_at)) > 2 * 3600e3;
  $("#freshness").innerHTML = `World saved <span class="${stale ? "stale" : ""}">${ago(S.world_saved_at)}</span> · ` +
    `scanned ${ago(S.scanned_at)} · ${S.containers.length} containers`;
  $("#flagCount").textContent = flags.shulkers.length + flags.mixed.length || "";

  $("#kpis").innerHTML = [
    [fmt(stored), "items stored"],
    [fmt(items.filter(i => i.stored + i.in_shulkers > 0).length), "item types"],
    [fmt(inProc), `in process · ${proc.filter(c => c.items.length).length}/${proc.length} hoppers busy`],
    [fmt(inShulk), `in shulker boxes · ${flags.shulkers.length} flagged`],
    [Math.round(100 * used / Math.max(total, 1)) + "%", `slots used · ${fmt(used)}/${fmt(total)}`, used / Math.max(total, 1)],
    [fmt(storage.filter(c => !c.items.length).length), "empty storage chests"],
  ].map(([v, l, p]) => `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div>${p != null ? `<div class="bar"><i style="width:${(p * 100).toFixed(1)}%"></i></div>` : ""}</div>`).join("");

  renderStock(items);
  renderMap();
  renderMoves();
  renderFlags(flags);
  fixIcons();
}

function renderStock(items) {
  const delta = deltaFor(1);
  let rows = items.map(i => ({ ...i, name: nameOf(i.id), stacks: i.stored / stackSize(short(i.id)), nloc: Object.keys(i.locations).length, delta: delta[i.id] || 0 }));
  if (state.filter === "process") rows = rows.filter(r => r.in_process > 0);
  if (state.filter === "shulker") rows = rows.filter(r => r.in_shulkers > 0 || /shulker_box$/.test(r.id));
  if (state.q) { const q = state.q.toLowerCase(); rows = rows.filter(r => r.name.toLowerCase().includes(q) || r.id.includes(q)); }
  const k = state.sort, dir = state.asc ? 1 : -1;
  rows.sort((a, b) => (typeof a[k] === "string" ? a[k].localeCompare(b[k]) : a[k] - b[k]) * dir || a.name.localeCompare(b.name));
  $$("#stockTable th").forEach(th => { th.classList.toggle("sorted", th.dataset.k === k); th.classList.toggle("asc", th.dataset.k === k && state.asc); });
  const n = v => v ? fmt(v) : `<span class="zero">0</span>`;
  $("#stockTable tbody").innerHTML = rows.map(r => `<tr data-id="${esc(r.id)}">
    <td><div class="itemcell">${icon(r.id)}<span>${esc(r.name)}</span>${/shulker_box$/.test(r.id) ? '<span class="tag shulk">shulker</span>' : ""}</div></td>
    <td class="num">${n(r.stored)}</td>
    <td class="num">${r.stacks ? (r.stacks < 10 ? r.stacks.toFixed(1) : Math.round(r.stacks)) : '<span class="zero">–</span>'}</td>
    <td class="num">${r.in_process ? `<span class="tag proc">${fmt(r.in_process)}</span>` : n(0)}</td>
    <td class="num">${r.in_shulkers ? `<span class="tag shulk">${fmt(r.in_shulkers)}</span>` : n(0)}</td>
    <td class="num">${r.nloc}</td>
    <td class="num ${r.delta > 0 ? "up" : r.delta < 0 ? "down" : "zero"}">${r.delta ? (r.delta > 0 ? "+" : "") + fmt(r.delta) : "–"}</td>
  </tr>`).join("") || `<tr><td colspan="7" class="empty">No items match.</td></tr>`;
  fixIcons($("#stockTable"));
}

function cellClass(c) {
  const fill = c.slots_total ? c.slots_used / c.slots_total : 0;
  return c.role === "process" ? "proc" : !c.items.length ? "f0" : fill < .5 ? "f1" : fill < .9 ? "f2" : "f3";
}

// One layer as a grid, cropped to the footprint that actually has containers.
function layerGrid(y, ext, withIcons) {
  const cells = {};
  for (const c of S.containers) for (const p of c.positions) if (p[1] === y) cells[p[0] + "," + p[2]] = c;
  const q = state.find.trim().toLowerCase();
  let html = "";
  for (let z = ext.z0; z <= ext.z1; z++) for (let x = ext.x0; x <= ext.x1; x++) {
    const c = cells[x + "," + z];
    if (!c) { html += `<div class="cell"></div>`; continue; }
    const sh = c.items.some(i => i.contents) || c.flag_shulker_block;
    const hit = q && c.items.some(i => short(i.id).includes(q.replace(/ /g, "_")) || nameOf(i.id).toLowerCase().includes(q));
    const top = withIcons ? topItem(c) : null;
    html += `<div class="cell c ${cellClass(c)} ${sh ? "sh" : ""} ${hit ? "hit" : ""}" data-c="${c.id}">${top ? icon(top) : ""}</div>`;
  }
  return `<div class="lgrid" style="grid-template-columns:repeat(${ext.x1 - ext.x0 + 1}, var(--cell))">${html}</div>`;
}

function renderMap() {
  const ys = [...new Set(S.containers.flatMap(c => c.positions.map(p => p[1])))].sort((a, b) => b - a);
  const all = S.containers.flatMap(c => c.positions);
  const ext = { x0: Math.min(...all.map(p => p[0])), x1: Math.max(...all.map(p => p[0])),
                z0: Math.min(...all.map(p => p[2])), z1: Math.max(...all.map(p => p[2])) };
  if (state.layer == null || !ys.includes(state.layer)) {
    const cnt = y => S.containers.filter(c => c.positions.some(p => p[1] === y) && c.items.length).length;
    state.layer = ys.slice().sort((a, b) => cnt(b) - cnt(a))[0];
  }
  $$("#mapMode button").forEach(b => b.classList.toggle("on", b.dataset.m === state.mapMode));
  $("#layers").hidden = state.mapMode !== "single";
  $("#layers").innerHTML = ys.map(y => `<button data-y="${y}" class="${y === state.layer ? "on" : ""}">y ${y}</button>`).join("");
  $("#mapHint").textContent = {
    layers: "Every layer, top-down (north is up). Hover a container to see its contents, click to open it. Double-click a layer to zoom in.",
    single: "One layer, top-down (north is up). Hover a container to see its contents, click to open it.",
    iso: "3D overview, layers stacked bottom to top. Best combined with Highlight item. Use All layers to pick individual chests.",
  }[state.mapMode];
  const map = $("#map");
  map.className = "map mode-" + state.mapMode + (state.find.trim() ? " finding" : "");
  const busy = y => S.containers.filter(c => c.positions.some(p => p[1] === y)).length;

  if (state.mapMode === "single") {
    map.innerHTML = `<div class="layer"><div class="ly">y ${state.layer}</div>${layerGrid(state.layer, ext, true)}</div>`;
  } else if (state.mapMode === "layers") {
    map.innerHTML = ys.map(y => `<div class="layer" data-y="${y}" title="Double-click to open this layer"><div class="ly">y ${y} <span>${busy(y)}</span></div>${layerGrid(y, ext, false)}</div>`).join("");
  } else {
    // Isometric: each layer is a flat grid tilted with CSS, stacked bottom-up so higher layers paint over lower ones.
    const asc = ys.slice().reverse();
    map.innerHTML = `<div class="isostack">` + asc.map((y, i) => {
      const gap = i ? y - asc[i - 1] : 1;
      return `<div class="isolayer" style="--gap:${Math.min(gap, 3)}"><div class="ly">y ${y}</div><div class="iso">${layerGrid(y, ext, false)}</div></div>`;
    }).join("") + `</div>`;
  }
  fixIcons(map);
}

function topItem(c) {
  const t = {};
  c.items.forEach(i => t[i.id] = (t[i.id] || 0) + i.count);
  return Object.entries(t).sort((a, b) => b[1] - a[1])[0]?.[0];
}

function contentsSummary(c) {
  const t = {};
  c.items.forEach(i => t[i.id] = (t[i.id] || 0) + i.count);
  return Object.entries(t).sort((a, b) => b[1] - a[1]);
}

function renderMoves() {
  const d = deltaFor(state.range);
  const list = Object.entries(d);
  const li = ([id, q]) => `<li data-id="${esc(id)}">${icon(id)}<span>${esc(nameOf(id))}</span><span class="q ${q > 0 ? "up" : "down"}">${q > 0 ? "+" : ""}${fmt(q)}</span></li>`;
  const none = H.length < 2 ? "History starts with the next world save. Changes appear once a second snapshot exists." : "No changes in this window.";
  $("#movesIn").innerHTML = list.filter(e => e[1] > 0).sort((a, b) => b[1] - a[1]).map(li).join("") || `<li class="empty">${none}</li>`;
  $("#movesOut").innerHTML = list.filter(e => e[1] < 0).sort((a, b) => a[1] - b[1]).map(li).join("") || `<li class="empty">${none}</li>`;
  fixIcons($('[data-panel="moves"]'));
}

const coord = c => `<span class="coord">${c.positions[0].join(" ")}</span>`;
function renderFlags(f) {
  const group = (title, desc, rows) => `<div class="flaggroup"><h2>${title} (${rows.length})</h2><p>${desc}</p>${rows.join("") || '<div class="empty">None.</div>'}</div>`;
  $("#flags").innerHTML = [
    group("Shulker boxes", "Shulker boxes found in the treasury. Their contents are counted separately, under “In shulkers”, not in stored stock.",
      f.shulkers.map(({ c, item }) => item
        ? `<div class="flagrow" data-c="${c.id}">${icon(item.id)}<b>${esc(item.name || nameOf(item.id))}</b>${coord(c)}<span class="tag shulk">${item.contents.length} stacks</span><span class="mini">${item.contents.slice(0, 27).map(s => icon(s.id)).join("")}</span></div>`
        : `<div class="flagrow" data-c="${c.id}">${icon("shulker_box")}<b>Placed shulker box</b>${coord(c)}</div>`)),
    group("Mixed chests", "Storage chests holding more than one item type. Usually a sorter misfire or a hand-placed item.",
      f.mixed.map(({ c, types }) => `<div class="flagrow" data-c="${c.id}">${coord(c)}<span class="mini">${types.map(t => icon(t)).join("")}</span><span class="tag warn">${types.length} types</span></div>`)),
    group("Nearly full", "Storage chests at 90% or more of their slots.",
      f.full.map(c => `<div class="flagrow" data-c="${c.id}">${topItem(c) ? icon(topItem(c)) : ""}<b>${esc(nameOf(topItem(c) || ""))}</b>${coord(c)}<span class="tag warn">${c.slots_used}/${c.slots_total}</span></div>`)),
    group("Currently processing", "Hoppers and sorter/overflow containers with items in transit.",
      f.processing.map(c => `<div class="flagrow" data-c="${c.id}">${coord(c)}<span class="tag proc">${c.type}</span><span class="mini">${contentsSummary(c).map(([id]) => icon(id)).join("")}</span></div>`)),
  ].join("");
  fixIcons($("#flags"));
}

function openItem(id) {
  const v = S.items[id]; if (!v) return;
  const byId = containerById();
  const locs = Object.entries(v.locations).sort((a, b) => b[1] - a[1]);
  const series = H.map(h => { const t = h.totals[id] || [0, 0, 0]; return [new Date(h.t), t[0] + t[2]]; });
  $("#drawerBody").innerHTML = `
    <div class="head">${icon(id, "big")}<div><h3>${esc(nameOf(id))}</h3><span class="coord">${esc(id)}</span></div></div>
    <div class="stats"><div><b>${fmt(v.stored)}</b><span>stored</span></div><div><b>${fmt(v.in_process)}</b><span>in process</span></div><div><b>${fmt(v.in_shulkers)}</b><span>in shulkers</span></div></div>
    ${series.length > 1 ? spark(series) : '<p class="hint">A history chart appears after a few world saves.</p>'}
    <h2>Locations</h2>
    ${locs.map(([key, q]) => { const cid = key.replace("#shulker", ""), c = byId[cid];
      return `<div class="flagrow" data-c="${cid}">${c ? coord(c) : esc(cid)}<span class="tag ${key.includes("#") ? "shulk" : c && c.role === "process" ? "proc" : ""}">${key.includes("#") ? "in shulker" : c ? c.type.replace("_", " ") : ""}</span><b style="margin-left:auto">${fmt(q)}</b></div>`; }).join("")}`;
  $("#drawer").hidden = false;
  fixIcons($("#drawer"));
}

function openContainer(cid) {
  const c = containerById()[cid]; if (!c) return;
  $("#drawerBody").innerHTML = `
    <div class="head"><div><h3>${esc(c.name || c.type.replace(/_/g, " "))}</h3>${coord(c)} <span class="tag ${c.role === "process" ? "proc" : ""}">${c.role}</span></div></div>
    <div class="stats"><div><b>${c.slots_used}/${c.slots_total}</b><span>slots</span></div><div><b>${fmt(c.items.reduce((a, i) => a + i.count, 0))}</b><span>items</span></div><div><b>${new Set(c.items.map(i => i.id)).size}</b><span>types</span></div></div>
    ${c.items.map(i => `<div class="flagrow" data-id="${esc(i.id)}">${icon(i.id)}<span>${esc(i.name || nameOf(i.id))}</span>${i.enchanted ? '<span class="tag ench">enchanted</span>' : ""}${i.contents ? `<span class="tag shulk">${i.contents.length} stacks inside</span>` : ""}<b style="margin-left:auto">${fmt(i.count)}</b></div>`).join("") || '<div class="empty">Empty.</div>'}`;
  $("#drawer").hidden = false;
  fixIcons($("#drawer"));
}

function spark(series) {
  const W = 380, Hh = 70, xs = series.map(s => +s[0]), ys = series.map(s => s[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) || 1, y1 = Math.max(...ys, 1);
  const pts = series.map(([t, v]) => `${((t - x0) / Math.max(x1 - x0, 1) * (W - 8) + 4).toFixed(1)},${(Hh - 6 - v / y1 * (Hh - 14)).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
}

// ---------- events ----------
$$(".tabs button").forEach(b => b.onclick = () => {
  $$(".tabs button").forEach(x => x.setAttribute("aria-selected", x === b));
  $$(".panel").forEach(p => p.hidden = p.dataset.panel !== b.dataset.tab);
});
$("#search").oninput = e => { state.q = e.target.value; renderStock(Object.entries(S.items).map(([id, v]) => ({ id, ...v }))); };
$("#stockFilter").onclick = e => { const f = e.target.dataset.f; if (!f) return; state.filter = f;
  $$("#stockFilter button").forEach(b => b.classList.toggle("on", b === e.target)); render(); };
$("#stockTable thead").onclick = e => { const k = e.target.dataset.k; if (!k) return;
  state.asc = state.sort === k ? !state.asc : k === "name"; state.sort = k; render(); };
$("#layers").onclick = e => { const y = e.target.dataset.y; if (y == null) return; state.layer = +y; renderMap(); };
$("#mapMode").onclick = e => { const m = e.target.dataset.m; if (!m) return; state.mapMode = m; renderMap(); };
$("#find").oninput = e => { state.find = e.target.value; renderMap(); };
$("#map").addEventListener("dblclick", e => {
  const l = e.target.closest(".layer[data-y]");
  if (l) { state.layer = +l.dataset.y; state.mapMode = "single"; renderMap(); }
});

// ---------- resizable columns ----------
const COLW_KEY = "treasury.colw.v1";
const COLW_DEFAULT = [280, 100, 80, 110, 110, 80, 90];
function applyColWidths(ws) {
  const ths = $$("#stockTable thead th");
  ths.forEach((th, i) => th.style.width = ws[i] + "px");
  $("#stockTable").style.width = ws.reduce((a, b) => a + b, 0) + "px";
}
function setupResize() {
  let ws;
  try { ws = JSON.parse(localStorage.getItem(COLW_KEY)); } catch { ws = null; }
  if (!Array.isArray(ws) || ws.length !== COLW_DEFAULT.length) ws = COLW_DEFAULT.slice();
  applyColWidths(ws);
  $$("#stockTable thead th").forEach((th, i) => {
    const h = document.createElement("span");
    h.className = "rz"; h.title = "Drag to resize · double-click to reset";
    th.appendChild(h);
    h.addEventListener("click", e => e.stopPropagation());
    h.addEventListener("dblclick", e => {
      e.stopPropagation(); ws[i] = COLW_DEFAULT[i]; applyColWidths(ws); localStorage.setItem(COLW_KEY, JSON.stringify(ws));
    });
    h.addEventListener("pointerdown", e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, startW = ws[i];
      h.setPointerCapture(e.pointerId); h.classList.add("drag");
      const move = ev => { ws[i] = Math.max(i === 0 ? 120 : 56, startW + ev.clientX - startX); applyColWidths(ws); };
      const up = () => {
        h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); h.classList.remove("drag");
        localStorage.setItem(COLW_KEY, JSON.stringify(ws));
      };
      h.addEventListener("pointermove", move); h.addEventListener("pointerup", up);
    });
  });
}
setupResize();
$("#range").onclick = e => { const r = e.target.dataset.r; if (!r) return; state.range = +r;
  $$("#range button").forEach(b => b.classList.toggle("on", b === e.target)); renderMoves(); };
document.addEventListener("click", e => {
  const row = e.target.closest("[data-id]"), cont = e.target.closest("[data-c]");
  if (e.target.closest("#drawerClose")) { $("#drawer").hidden = true; return; }
  if (row && !e.target.closest("#map")) return openItem(row.dataset.id);
  if (cont) return openContainer(cont.dataset.c);
});
document.addEventListener("keydown", e => { if (e.key === "Escape") $("#drawer").hidden = true; });

const tip = $("#tip");
$("#map").addEventListener("mousemove", e => {
  const cell = e.target.closest(".cell.c");
  if (!cell) { tip.hidden = true; return; }
  const c = containerById()[cell.dataset.c];
  const rows = contentsSummary(c).slice(0, 8).map(([id, q]) => `<div class="row">${icon(id)}${esc(nameOf(id))}<b style="margin-left:auto">${fmt(q)}</b></div>`).join("");
  tip.innerHTML = `<b>${esc(c.name || c.type.replace(/_/g, " "))}</b> <span class="coord">${c.positions[0].join(" ")}</span><div>${c.slots_used}/${c.slots_total} slots</div>${rows || "<div>Empty</div>"}`;
  tip.hidden = false;
  tip.style.left = Math.min(e.clientX + 14, innerWidth - 310) + "px";
  tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 10) + "px";
  fixIcons(tip);
});
$("#map").addEventListener("mouseleave", () => tip.hidden = true);

$("#lockBtn").onclick = lock;
load().then(() => { $("#lockBtn").hidden = !sessionPass; })
  .catch(err => { $("#freshness").textContent = "Could not load data: " + err.message; });
setInterval(() => { if ($("#unlock").hidden) load().catch(() => {}); }, 60000);
