import { getDay, setDayInvalid, addEntry, updateEntry, deleteEntry, allDays, importDays, setChangeListener } from "./db.js";
import { tryEvaluate } from "./calc.js";
import { estimateCalories, prepareImage } from "./ai.js";
import { firebaseConfig } from "./firebase-config.js";
import { recordChange } from "./outbox.js";

const $ = (id) => document.getElementById(id);

const settings = {
  get openrouterKey() { return localStorage.getItem("openrouterKey") ?? ""; },
  set openrouterKey(v) { localStorage.setItem("openrouterKey", v); },
  get apiKey() { return localStorage.getItem("geminiKey") ?? ""; },
  set apiKey(v) { localStorage.setItem("geminiKey", v); localStorage.removeItem("apiKey"); },
  get goal() { return Number(localStorage.getItem("goal")) || 0; },
  set goal(v) { localStorage.setItem("goal", String(v || "")); },
  get bmr() { return Number(localStorage.getItem("bmr")) || 0; },
  set bmr(v) { localStorage.setItem("bmr", String(v || "")); },
  get statsDays() { return localStorage.getItem("statsDays") ?? "7"; },
  set statsDays(v) { localStorage.setItem("statsDays", v); },
};

// ---------- dates ----------

function toKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fromKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function shiftKey(key, days) {
  const d = fromKey(key);
  d.setDate(d.getDate() + days);
  return toKey(d);
}

// Weeks run Monday–Sunday.
function weekStartKey(key) {
  const offset = (fromKey(key).getDay() + 6) % 7; // Mon = 0 … Sun = 6
  return shiftKey(key, -offset);
}

function labelFor(key) {
  const today = toKey(new Date());
  if (key === today) return "Today";
  if (key === shiftKey(today, -1)) return "Yesterday";
  if (key === shiftKey(today, 1)) return "Tomorrow";
  return fromKey(key).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

let currentDate = toKey(new Date());

// ---------- rendering ----------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const fmt = (n) => Math.round(n).toLocaleString();

// Thumbs can arrive from a backup file or sync, so only accept a plain JPEG data URL before putting it in src.
const isThumb = (s) => typeof s === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s);

const fmtTime = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const dayTotal = (day) => day.entries.reduce((sum, e) => sum + (Number(e.kcal) || 0), 0);
const hasProtein = (e) => typeof e.protein === "number" && Number.isFinite(e.protein);
// Protein is optional: a blank field gives null, which also clears it on an edit; undefined means invalid.
function readProtein(input) {
  const raw = input.value.trim();
  if (!raw) return null;
  const g = Number(raw);
  return Number.isFinite(g) && g >= 0 ? Math.round(g) : undefined;
}

// Warn within 25% of the daily goal of the budget, alert once over.
const statusFor = (total, budget, goal) => (total > budget ? "over" : budget - total <= goal * 0.25 ? "near" : "");

async function renderWeek(goal) {
  $("open-week").hidden = !goal;
  $("day-invalid").hidden = true;
  if (!goal) return;

  const start = weekStartKey(currentDate);
  const keys = Array.from({ length: 7 }, (_, i) => shiftKey(start, i));
  const days = await Promise.all(keys.map((k) => getDay(k)));
  const totals = days.map(dayTotal);
  const today = toKey(new Date());

  // Invalid days drop out of both sides: their calories and their share of the budget.
  const counted = keys.map((key, i) => ({ key, total: totals[i], invalid: days[i].invalid })).filter((d) => !d.invalid);
  const sumTotals = (list) => list.reduce((sum, d) => sum + d.total, 0);
  const budget = goal * counted.length;
  const weekTotal = sumTotals(counted);
  const left = budget - weekTotal;
  const status = budget ? statusFor(weekTotal, budget, goal) : "";

  const end = keys[6];
  const short = (k) => fromKey(k).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  $("week-title").textContent =
    today >= start && today <= end ? "This week" : `Week of ${short(start)} – ${short(end)}`;
  $("week-count").textContent = `${fmt(weekTotal)} / ${fmt(budget)}`;
  $("week-count").className = `week-count ${status}`;
  $("week-total").textContent = `${fmt(weekTotal)} / ${fmt(budget)} kcal`;
  $("week-left").textContent = left >= 0 ? `${fmt(left)} left` : `${fmt(-left)} over`;
  $("week-left").className = `week-left ${status}`;
  $("week-fill").style.width = `${budget ? Math.min(100, (weekTotal / budget) * 100) : 0}%`;
  $("week-fill").className = `fill ${status}`;

  const selectedInvalid = !!days[keys.indexOf(currentDate)].invalid;
  const selectedName = fromKey(currentDate).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  $("day-invalid").hidden = !selectedInvalid;
  $("toggle-invalid").textContent = selectedInvalid ? `Count ${selectedName} again` : `Mark ${selectedName} as invalid`;

  // One mini bar per day; the goal line sits at 2/3 height so overs stay visible.
  $("week-days").innerHTML = keys
    .map((k, i) => {
      const t = totals[i];
      const h = Math.min(100, (t / goal) * (200 / 3));
      const invalid = days[i].invalid;
      const cls = [k === currentDate && "selected", k === today && "today", invalid && "invalid"].filter(Boolean).join(" ");
      const name = fromKey(k).toLocaleDateString(undefined, { weekday: "narrow" });
      return `
        <button type="button" class="wd ${cls}" data-date="${k}" aria-label="${labelFor(k)}: ${fmt(t)} kcal${invalid ? ", invalid, not counted" : ""}">
          <span class="wd-kcal">${t ? fmt(t) : ""}</span>
          <span class="wd-bar"><span class="wd-fill ${t > goal ? "over" : ""}" style="height:${h}%"></span></span>
          <span class="wd-name">${name}</span>
        </button>`;
    })
    .join("");

  // The balancing tip: spread what's left of the week over today and the days after it.
  // Days before today count as they were logged; today's partial total is part of the remainder.
  // Invalid days are skipped on both sides, so a week with no counted days left is finished.
  const open = counted.filter((d) => d.key >= today);
  let tip;
  if (!budget) {
    tip = "Every day this week is marked invalid, so nothing counts.";
  } else if (!open.length) {
    tip = left >= 0
      ? `Week finished ${fmt(left)} kcal under budget.`
      : `Week finished ${fmt(-left)} kcal over budget.`;
  } else {
    const daysLeft = open.length;
    const loggedBefore = weekTotal - sumTotals(open);
    const perDay = (budget - loggedBefore) / daysLeft;
    const diff = perDay - goal;
    const onlyDay = fromKey(open[0].key).toLocaleDateString(undefined, { weekday: "long" });
    const when = daysLeft > 1
      ? (today < start ? "each day" : `a day for the ${daysLeft} days left`)
      : open[0].key === today ? "today" : `on ${onlyDay}`;
    if (perDay <= 0) tip = `Weekly budget already used up — ${fmt(-perDay * daysLeft)} kcal over.`;
    else if (Math.abs(diff) < 1) tip = `On track: ${fmt(goal)} kcal ${when}.`;
    else
      tip = `To balance the week: ~${fmt(perDay)} kcal ${when} (${fmt(Math.abs(diff))} ${diff < 0 ? "below" : "above"} your daily goal).`;
  }
  $("week-tip").textContent = tip;
}

async function render() {
  const day = await getDay(currentDate);
  $("date-label").textContent = labelFor(currentDate);
  $("date-picker").value = currentDate;

  const total = dayTotal(day);
  $("total").textContent = fmt(total);

  const withProtein = day.entries.filter(hasProtein);
  $("protein-total").hidden = !withProtein.length;
  $("protein-total").textContent = `${fmt(withProtein.reduce((sum, e) => sum + e.protein, 0))} g protein`;

  const goal = settings.goal;
  await renderWeek(goal);
  const status = goal ? statusFor(total, goal, goal) : "";
  $("total").className = status;
  $("goal-total").textContent = goal ? ` / ${fmt(goal)}` : "";
  $("goal-wrap").hidden = !goal;
  if (goal) {
    $("goal-fill").style.width = `${Math.min(100, (total / goal) * 100)}%`;
    $("goal-fill").className = `fill ${status}`;
  }

  $("empty").hidden = day.entries.length > 0;
  $("entries").innerHTML = [...day.entries]
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)) // newest at the top
    .map(
      (e) => `
      <li class="entry" data-id="${e.id}">
        <span class="entry-time">${e.createdAt ? fmtTime(e.createdAt) : ""}</span>
        ${isThumb(e.thumb) ? `<img class="entry-thumb" src="${e.thumb}" alt="" />` : ""}
        <div class="entry-main">
          <div class="entry-name">${escapeHtml(e.name || "Food")}</div>
          ${e.note ? `<div class="entry-note">${escapeHtml(e.note)}</div>` : ""}
        </div>
        <div class="entry-side">
          <div class="entry-kcal">${fmt(e.kcal)}</div>
          ${hasProtein(e) ? `<div class="entry-protein">${fmt(e.protein)} g protein</div>` : ""}
        </div>
      </li>`
    )
    .join("");
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 2500);
}

// ---------- date nav ----------

$("prev-day").onclick = () => { currentDate = shiftKey(currentDate, -1); render(); };
$("next-day").onclick = () => { currentDate = shiftKey(currentDate, 1); render(); };
$("date-label").onclick = () => {
  const p = $("date-picker");
  if (p.showPicker) p.showPicker(); else p.click();
};
$("date-picker").onchange = (e) => {
  if (e.target.value) { currentDate = e.target.value; render(); }
};

$("week-days").onclick = (e) => {
  const date = e.target.closest("[data-date]")?.dataset.date;
  if (date && date !== currentDate) { currentDate = date; render(); }
};

$("open-week").onclick = () => $("week-sheet").showModal();

$("toggle-invalid").onclick = async () => {
  const day = await getDay(currentDate);
  await setDayInvalid(currentDate, !day.invalid);
  render();
};

// Jump back to today when the app is reopened on a new day.
let lastSeenToday = toKey(new Date());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  const today = toKey(new Date());
  if (today !== lastSeenToday) {
    if (currentDate === lastSeenToday) currentDate = today;
    lastSeenToday = today;
    render();
  }
});

// ---------- sheets ----------

for (const btn of document.querySelectorAll("[data-close]")) {
  btn.onclick = () => btn.closest("dialog").close();
}
// Tap on the backdrop closes the sheet.
for (const dlg of document.querySelectorAll("dialog.sheet")) {
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
}

// ---------- calculator ----------

let calcExpr = "";
let editingId = null;
let editingAi = false;
let calcPrior = null; // { expr, result } from the last "=", which collapses calcExpr to its result

// The full calculation behind calcExpr, including what "=" collapsed.
function calcSteps() {
  if (!calcPrior) return calcExpr;
  if (calcExpr === calcPrior.result) return calcPrior.expr;
  const rest = calcExpr.slice(calcPrior.result.length);
  if (!calcExpr.startsWith(calcPrior.result) || !/^[+−×÷]/.test(rest)) return calcExpr;
  return /^[×÷]/.test(rest) && /[+−]/.test(calcPrior.expr) ? `(${calcPrior.expr})${rest}` : calcPrior.expr + rest;
}

function renderCalc() {
  $("calc-expr").textContent = calcExpr || " ";
  const v = tryEvaluate(calcExpr);
  $("calc-result").textContent = v === null ? (calcExpr ? "…" : "0") : fmt(v);
  const ok = v !== null && v >= 0;
  $("calc-save").disabled = !ok;
  $("calc-save").textContent = `${editingId ? "Save" : "Add"}${ok ? ` ${fmt(v)} kcal` : ""}`;
}

function openCalc(entry) {
  editingId = entry?.id ?? null;
  editingAi = entry?.source === "ai";
  calcPrior = null;
  // Manual entries reopen with their calculation; AI notes are prose, so those start from the number.
  calcExpr = !entry ? "" : !editingAi && entry.note ? entry.note : String(entry.kcal);
  $("calc-name").value = entry?.name ?? "";
  $("calc-protein").value = entry && hasProtein(entry) ? entry.protein : "";
  // AI notes are prose rather than a calculation, so they get their own editable field.
  $("calc-note").hidden = !editingAi;
  $("calc-note").value = editingAi ? entry.note ?? "" : "";
  $("calc-title").textContent = entry ? "Edit entry" : "Add food";
  $("calc-delete").hidden = !entry;
  const thumb = $("calc-thumb");
  thumb.hidden = !isThumb(entry?.thumb);
  if (!thumb.hidden) thumb.src = entry.thumb;
  else thumb.removeAttribute("src");
  renderCalc();
  $("calc-sheet").showModal();
  $("calc-name").blur();
  $("calc-protein").blur();
  $("calc-note").blur();
}

function pressKey(key) {
  if (key === "C") { calcExpr = ""; calcPrior = null; }
  else if (key === "back") calcExpr = calcExpr.slice(0, -1);
  else if (key === "=") {
    const v = tryEvaluate(calcExpr);
    if (v !== null) {
      const result = String(Math.round(v * 100) / 100);
      calcPrior = { expr: calcSteps(), result };
      calcExpr = result;
    }
  } else calcExpr += key;
  renderCalc();
}

// Keys react on pointerdown instead of click: on touch screens click only fires
// after the finger lifts, which makes fast typing feel laggy.
$("keypad").addEventListener("pointerdown", (e) => {
  const btn = e.target.closest("[data-key]");
  if (!btn) return;
  e.preventDefault(); // keep focus where it is, no text selection
  btn.classList.add("pressed");
  pressKey(btn.dataset.key);
});
for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
  $("keypad").addEventListener(type, () => {
    for (const b of $("keypad").querySelectorAll(".pressed")) b.classList.remove("pressed");
  });
}
// Keyboard activation (Enter/Space on a focused key) still arrives as a click with detail 0.
$("keypad").onclick = (e) => {
  const key = e.target.closest("[data-key]")?.dataset.key;
  if (key && e.detail === 0) pressKey(key);
};

// Physical keyboard support while the calculator is open (desktop use).
$("calc-sheet").addEventListener("keydown", (e) => {
  if (e.target === $("calc-name") || e.target === $("calc-protein") || e.target === $("calc-note")) return;
  const map = { "*": "×", "/": "÷", "-": "−", Backspace: "back", Enter: "=", Escape: null };
  if (/^[0-9.+()]$/.test(e.key)) pressKey(e.key);
  else if (e.key in map && map[e.key]) pressKey(map[e.key]);
  else return;
  e.preventDefault();
});

$("open-calc").onclick = () => openCalc(null);

$("calc-form").onsubmit = async (e) => {
  e.preventDefault();
  const v = tryEvaluate(calcExpr);
  if (v === null || v < 0) return;
  const kcal = Math.round(v);
  const name = $("calc-name").value.trim() || "Food";
  const protein = readProtein($("calc-protein"));
  if (protein === undefined) return toast("Enter a valid protein amount");
  // A plain number has no operations to record, so it leaves (or clears to) an empty note.
  const steps = calcSteps();
  const note = /[+−×÷]/.test(steps) ? steps : "";
  if (editingId) await updateEntry(currentDate, editingId, editingAi ? { name, kcal, protein, note: $("calc-note").value.trim() } : { name, kcal, protein, note });
  else await addEntry(currentDate, { name, kcal, protein, source: "manual", note });
  $("calc-sheet").close();
  render();
};

$("calc-delete").onclick = async () => {
  if (!editingId || !confirm("Delete this entry?")) return;
  await deleteEntry(currentDate, editingId);
  $("calc-sheet").close();
  render();
};

$("entries").onclick = async (e) => {
  if (suppressClick) return; // the end of a long press, not a tap
  const id = e.target.closest(".entry")?.dataset.id;
  if (!id) return;
  const day = await getDay(currentDate);
  const entry = day.entries.find((x) => x.id === id);
  if (entry) openCalc(entry);
};

// ---------- long press copies an entry's notes ----------

const HOLD_MS = 500;
const HOLD_SLOP_PX = 10; // moving further than this is a scroll, not a hold

let press = null; // { el, x, y, timer, held }
let suppressClick = false;

function endPress() {
  const ended = press;
  press = null;
  clearTimeout(ended.timer);
  ended.el.classList.remove("held");
  return ended;
}

async function copyNote(el) {
  const note = el.querySelector(".entry-note")?.textContent;
  if (!note) return toast("No notes on this entry");
  try {
    await navigator.clipboard.writeText(note);
    toast("Notes copied");
  } catch {
    toast("Couldn't copy notes");
  }
}

$("entries").addEventListener("pointerdown", (e) => {
  suppressClick = false;
  const el = e.target.closest(".entry");
  if (!el || !e.isPrimary || e.button !== 0) return;
  const timer = setTimeout(() => {
    press.held = true;
    suppressClick = true;
    el.classList.add("held");
    navigator.vibrate?.(30);
  }, HOLD_MS);
  press = { el, x: e.clientX, y: e.clientY, timer, held: false };
});

window.addEventListener("pointermove", (e) => {
  if (press && !press.held && Math.hypot(e.clientX - press.x, e.clientY - press.y) > HOLD_SLOP_PX) endPress();
});

// Copy on release, not when the timer fires: Safari only allows clipboard
// writes during a user gesture, and pointerup counts as one but a timer doesn't.
window.addEventListener("pointerup", () => {
  if (!press) return;
  const { el, held } = endPress();
  if (held) copyNote(el);
});

window.addEventListener("pointercancel", () => { if (press) endPress(); });

// Android reports a long press as a context menu.
$("entries").addEventListener("contextmenu", (e) => { if (press) e.preventDefault(); });

// ---------- AI estimate ----------

let aiPhoto = null; // File
let aiNotes = "";
const THUMB_EDGE = 320; // px on the long edge, about 15–30 KB as JPEG

function resetAi() {
  $("ai-desc").value = "";
  aiPhoto = null;
  $("ai-preview").hidden = true;
  $("ai-camera-label").textContent = "📷 Take photo";
  showAiStep("input");
}

function showAiStep(step) {
  $("ai-input").hidden = step !== "input";
  $("ai-result").hidden = step !== "result";
  $("ai-error").hidden = true;
}

function aiError(msg) {
  $("ai-error").textContent = msg;
  $("ai-error").hidden = false;
}

const NO_KEY = "Add an OpenRouter or Gemini API key in Settings first.";
const hasAiKey = () => Boolean(settings.openrouterKey || settings.apiKey);

$("open-ai").onclick = () => {
  resetAi();
  $("ai-sheet").showModal();
  if (!hasAiKey()) aiError(NO_KEY);
};

// Two inputs: "ai-camera" opens the camera directly (capture attribute), "ai-photo" opens the gallery.
function onPhotoPicked(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  aiPhoto = file;
  const img = $("ai-preview");
  if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(aiPhoto);
  img.hidden = false;
  $("ai-camera-label").textContent = "📷 Retake";
}
$("ai-camera").onchange = onPhotoPicked;
$("ai-photo").onchange = onPhotoPicked;

$("ai-go").onclick = async () => {
  const description = $("ai-desc").value.trim();
  if (!hasAiKey()) return aiError(NO_KEY);
  if (!description && !aiPhoto) return aiError("Add a description or a photo.");

  const btn = $("ai-go");
  btn.disabled = true;
  btn.textContent = "Estimating…";
  $("ai-error").hidden = true;
  // Show elapsed seconds so a slow call is visibly still working.
  const started = Date.now();
  const ticker = setInterval(() => {
    btn.textContent = `Estimating… ${Math.round((Date.now() - started) / 1000)}s`;
  }, 1000);
  try {
    const imageBase64 = aiPhoto ? (await prepareImage(aiPhoto)).base64 : null;
    const result = await estimateCalories({ openrouterKey: settings.openrouterKey, geminiKey: settings.apiKey, description, imageBase64 });
    $("ai-name").value = result.name;
    $("ai-kcal").value = result.kcal;
    $("ai-protein").value = result.protein ?? "";
    aiNotes = result.notes;
    $("ai-notes").textContent = result.notes;
    showAiStep("result");
  } catch (err) {
    aiError(err.message || String(err));
  } finally {
    clearInterval(ticker);
    btn.disabled = false;
    btn.textContent = "Estimate calories";
  }
};

$("ai-back").onclick = () => showAiStep("input");

$("ai-form").onsubmit = async (e) => {
  e.preventDefault();
  const kcal = Math.round(Number($("ai-kcal").value));
  if (!Number.isFinite(kcal) || kcal < 0) return aiError("Enter a valid calorie number.");
  const protein = readProtein($("ai-protein"));
  if (protein === undefined) return aiError("Enter a valid protein amount, or leave it blank.");
  // A small copy of the photo travels with the entry (and through sync); the full photo isn't kept.
  let thumb;
  try {
    if (aiPhoto) thumb = (await prepareImage(aiPhoto, THUMB_EDGE, 0.7)).dataUrl;
  } catch {}
  await addEntry(currentDate, {
    name: $("ai-name").value.trim() || "Food",
    kcal,
    protein,
    source: "ai",
    note: aiNotes,
    thumb,
  });
  $("ai-sheet").close();
  render();
};

// ---------- averages ----------

const KCAL_PER_KG = 7700; // energy in 1 kg of body fat (approx.)

// The period's first and last day: presets end yesterday, since today is usually only
// partly logged and would pull the average down; custom uses the two date fields.
function statsRange() {
  const yesterday = shiftKey(toKey(new Date()), -1);
  const days = settings.statsDays;
  if (days !== "custom") return [shiftKey(yesterday, -(Number(days) - 1)), yesterday];
  const from = $("stats-from").value || yesterday;
  const to = $("stats-to").value || yesterday;
  return from <= to ? [from, to] : [to, from];
}

const fmtKg = (kg) => (Math.abs(kg) < 0.05 ? "0" : Math.abs(kg).toFixed(1));

async function renderStats() {
  const mode = settings.statsDays;
  for (const c of $("stats-period").children) c.classList.toggle("active", c.dataset.days === mode);
  $("stats-custom").hidden = mode !== "custom";

  const [from, to] = statsRange();
  const span = Math.round((fromKey(to) - fromKey(from)) / 864e5) + 1;
  // Only days with something logged and not marked invalid count: an empty day is missing data, not 0 kcal.
  const counted = (await allDays()).filter((d) => d.date >= from && d.date <= to && !d.invalid && d.entries.length);
  const total = counted.reduce((sum, d) => sum + dayTotal(d), 0);
  const n = counted.length;
  const daily = n ? total / n : 0;

  const short = (k) => fromKey(k).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  $("stats-range").textContent = `${short(from)} – ${short(to)} · ${n} of ${span} day${span === 1 ? "" : "s"} counted`;
  $("stats-daily").innerHTML = n ? `${fmt(daily)} <small>kcal</small>` : "–";
  $("stats-weekly").innerHTML = n ? `${fmt(daily * 7)} <small>kcal</small>` : "–";

  const bmr = settings.bmr;
  $("stats-loss").hidden = !(bmr && n);
  let note = "";
  if (!n) note = "No logged days in this period.";
  else if (!bmr) note = "Enter your BMR to see the expected weight change.";
  else {
    const perDay = bmr - daily; // positive = deficit = loss
    const word = (v) => (v >= 0 ? "loss" : "gain");
    $("stats-week-lbl").textContent = `Expected ${word(perDay)} per week`;
    $("stats-per-week").innerHTML = `${fmtKg((perDay * 7) / KCAL_PER_KG)} <small>kg</small>`;
    const periodDeficit = bmr * n - total;
    $("stats-period-lbl").textContent = `Expected ${word(periodDeficit)} over ${n} day${n === 1 ? "" : "s"}`;
    $("stats-period-loss").innerHTML = `${fmtKg(periodDeficit / KCAL_PER_KG)} <small>kg</small>`;
    note = `${fmt(Math.abs(perDay))} kcal/day ${perDay >= 0 ? "below" : "above"} BMR. Uses BMR only (no activity) and ${KCAL_PER_KG.toLocaleString()} kcal per kg.`;
  }
  $("stats-note").textContent = note;
}

$("open-stats").onclick = () => {
  $("stats-bmr").value = settings.bmr ? settings.bmr.toLocaleString() : "";
  const yesterday = shiftKey(toKey(new Date()), -1);
  if (!$("stats-from").value) $("stats-from").value = shiftKey(yesterday, -29);
  if (!$("stats-to").value) $("stats-to").value = yesterday;
  renderStats();
  $("stats-sheet").showModal();
};

$("stats-period").onclick = (e) => {
  const days = e.target.closest("[data-days]")?.dataset.days;
  if (days) { settings.statsDays = days; renderStats(); }
};
$("stats-from").onchange = $("stats-to").onchange = renderStats;
// A text field (number fields can't show separators): keep digits only, show them with
// thousand separators, and keep the caret after the same digit.
$("stats-bmr").oninput = () => {
  const el = $("stats-bmr");
  const digitsBefore = el.value.slice(0, el.selectionStart).replace(/\D/g, "").length;
  const bmr = Number(el.value.replace(/\D/g, "").slice(0, 5)) || 0;
  settings.bmr = bmr;
  el.value = bmr ? bmr.toLocaleString() : "";
  let pos = 0;
  for (let seen = 0; pos < el.value.length && seen < digitsBefore; pos++) if (/\d/.test(el.value[pos])) seen++;
  el.setSelectionRange(pos, pos);
  renderStats();
};

// ---------- settings ----------

$("open-settings").onclick = () => {
  $("set-or-key").value = settings.openrouterKey;
  $("set-key").value = settings.apiKey;
  $("set-goal").value = settings.goal || "";
  $("settings-sheet").showModal();
};

$("settings-form").onsubmit = (e) => {
  e.preventDefault();
  settings.openrouterKey = $("set-or-key").value.trim();
  settings.apiKey = $("set-key").value.trim();
  settings.goal = Math.max(0, Math.round(Number($("set-goal").value) || 0));
  $("settings-sheet").close();
  toast("Settings saved");
  render();
};

$("export").onclick = async () => {
  const data = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), days: await allDays() });
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `calorie-log-${toKey(new Date())}.json` });
  a.click();
  URL.revokeObjectURL(url);
};

$("import").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const days = Array.isArray(data) ? data : data.days;
    if (!Array.isArray(days)) throw new Error("Not a backup file");
    if (!confirm(`Import ${days.length} day(s)? Days in the backup replace the same days here.`)) return;
    await importDays(days);
    toast(`Imported ${days.length} day(s)`);
    render();
  } catch (err) {
    toast(`Import failed: ${err.message}`);
  } finally {
    e.target.value = "";
  }
};

// ---------- sync ----------

// Only with a Firebase config. Changes are recorded from the start, so ones made while
// the SDK is still loading, offline, or signed out are pushed once sync is running.
let sync = null; // the sync.js module once loaded

function renderSync(s) {
  const el = $("sync-status");
  const msg = {
    "signed-out": "Sign in to keep this log in sync on all your devices. Entries already here are added to your account.",
    syncing: `Syncing as ${s.user}…`,
    synced: `Synced as ${s.user}.`,
    offline: `Signed in as ${s.user}. Offline: changes sync when you're back online.`,
    error: `Sync error: ${s.error}`,
  }[s.state];
  el.textContent = msg ?? "";
  el.className = `hint ${s.state === "error" ? "error" : ""}`;
  $("sync-btn").textContent = s.user ? "Sign out" : "Sign in with Google";
  $("sync-btn").dataset.signedIn = s.user ? "1" : "";
}

if (firebaseConfig) {
  setChangeListener((c) => {
    recordChange(c);
    sync?.flush();
  });
  $("sync").hidden = false;
  renderSync({ state: "signed-out" });
  import("./sync.js")
    .then((mod) => {
      sync = mod;
      mod.initSync({ onRemoteChange: render, onStatus: renderSync });
    })
    .catch((err) => renderSync({ state: "error", error: `couldn't load (${err.message})` }));

  $("sync-btn").onclick = async () => {
    if (!sync) return toast("Sync is still loading");
    try {
      if ($("sync-btn").dataset.signedIn) {
        if (confirm("Sign out? The log stays on this device but stops syncing.")) await sync.signOut();
      } else {
        await sync.signIn();
      }
    } catch (err) {
      toast(`Sign-in failed: ${err.code ?? err.message}`);
    }
  };
}

// ---------- boot ----------

render();

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register("./sw.js");
}
