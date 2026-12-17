"use strict";
/**
 * Install an office's own Auto Notes (prompts, Auto Notes and their folders) through Open
 * Dental's API (opendental-claude#138, Ryan 2026-12-13: "do the gateway action").
 *
 * Smart Notes sends its reviewed set (TDC's "TDC …" notes). This only ADDS what is missing:
 *  - every prompt and Auto Note name must start with the set's prefix ("TDC"), and so must a
 *    folder it makes; a folder already in Open Dental is used under any name ("Smart Notes");
 *  - a name that already exists in Open Dental is left alone, even if its text differs
 *    (reported as "differs", so a person can look);
 *  - nothing is ever changed or deleted (Open Dental's API has no DELETE for Auto Notes, so a
 *    person removes a wrong one in Setup → Auto Notes);
 *  - dry run is the default: it reads Open Dental and answers what it would create.
 * Install order: folders (definition category 41, AutoNoteCats), then prompts
 * (autonotecontrol), then Auto Notes, whose [Prompt:"…"] must all exist by then. Then it reads
 * everything back. Running it again only adds what is still missing.
 */

const { ODError, listAll } = require("./odclient");

const PREFIX = "TDC";
const TYPES = new Set(["OneResponse", "MultiResponse", "Text"]);
const AUTONOTE_CATS = 41;
const LIMITS = { prompts: 400, autonotes: 200, Descript: 50, ControlLabel: 255, ControlOptions: 5000, AutoNoteName: 50, MainText: 20000, folder: 255 };
const PROMPT_RE = /\[Prompt:"([^"\]]*)"\]/g;

const bad = (msg) => new ODError(`${msg} Nothing was changed.`, { code: "bad_input" });
const crlf = (t) => String(t ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
const same = (a, b) => crlf(a).replace(/\s+$/, "") === crlf(b).replace(/\s+$/, "");
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function text(where, name, v, max, { multiline = false, optional = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (optional) return "";
    throw bad(`${where}: ${name} is missing.`);
  }
  if (typeof v !== "string") throw bad(`${where}: ${name} must be text.`);
  const t = multiline ? crlf(v) : v.trim();
  if (!multiline && /[\r\n]/.test(t)) throw bad(`${where}: ${name} must be one line.`);
  if (CONTROL.test(t)) throw bad(`${where}: ${name} has a control character.`);
  if (t.length > max) throw bad(`${where}: ${name} is longer than ${max} characters.`);
  return t;
}

const named = (where, name, v, max) => {
  const t = text(where, name, v, max);
  if (t !== PREFIX && !t.startsWith(`${PREFIX} `)) throw bad(`${where}: ${name} "${t}" must start with "${PREFIX} " (only the office's own set is installed).`);
  if (t.includes('"') || t.includes("]")) throw bad(`${where}: ${name} "${t}" can't contain " or ].`);
  return t;
};

/** Check the set and keep only the fields Open Dental takes. */
function cleanSet(body) {
  const prompts = body.prompts;
  const notes = body.autonotes;
  if (!Array.isArray(prompts) || !Array.isArray(notes)) throw bad('Send { "prompts": [...], "autonotes": [...] }.');
  if (prompts.length > LIMITS.prompts || notes.length > LIMITS.autonotes) throw bad(`At most ${LIMITS.prompts} prompts and ${LIMITS.autonotes} Auto Notes at once.`);
  const p = prompts.map((x, i) => {
    const w = `Prompt ${i + 1}`;
    if (!x || typeof x !== "object") throw bad(`${w} must be an object.`);
    const Descript = named(w, "Descript", x.Descript, LIMITS.Descript);
    // Open Dental takes prompt names with letters, numbers, underscores and spaces only (live,
    // 2026-12-14: "TDC Post-op Check" stopped the install after 96 prompts). Refuse it up front.
    if (!/^[A-Za-z0-9_ ]+$/.test(Descript)) throw bad(`${w}: prompt name "${Descript}" can only have letters, numbers, underscores and spaces (Open Dental's rule).`);
    if (!TYPES.has(x.ControlType)) throw bad(`${w} (${Descript}): ControlType must be OneResponse, MultiResponse or Text.`);
    const ControlLabel = text(w, "ControlLabel", x.ControlLabel, LIMITS.ControlLabel);
    const ControlOptions = x.ControlType === "Text"
      ? text(w, "ControlOptions", x.ControlOptions, LIMITS.ControlOptions, { multiline: true, optional: true })
      : text(w, "ControlOptions", x.ControlOptions, LIMITS.ControlOptions, { multiline: true });
    if (x.ControlType !== "Text" && !ControlOptions.split("\r\n").some((o) => o.trim())) throw bad(`${w} (${Descript}): needs at least one option.`);
    return { Descript, ControlType: x.ControlType, ControlLabel, ControlOptions };
  });
  const n = notes.map((x, i) => {
    const w = `Auto Note ${i + 1}`;
    if (!x || typeof x !== "object") throw bad(`${w} must be an object.`);
    const AutoNoteName = named(w, "AutoNoteName", x.AutoNoteName, LIMITS.AutoNoteName);
    const MainText = text(w, "MainText", x.MainText, LIMITS.MainText, { multiline: true });
    // A folder already in Open Dental may have any name (Ryan, 2026-12-14: the office's "Smart
    // Notes" folder); a folder this would make must start with "TDC " (checked in plan()).
    const folder = x.folder === undefined || x.folder === null || x.folder === "" ? "" : text(w, "folder", x.folder, LIMITS.folder);
    const uses = [...MainText.matchAll(PROMPT_RE)].map((m) => m[1]);
    return { AutoNoteName, MainText, folder, uses };
  });
  const dupe = (list, key) => {
    const seen = new Set();
    for (const x of list) {
      if (seen.has(x[key])) throw bad(`"${x[key]}" is in the set twice.`);
      seen.add(x[key]);
    }
  };
  dupe(p, "Descript");
  dupe(n, "AutoNoteName");
  return { prompts: p, notes: n };
}

async function readOffice(od) {
  const [controls, autonotes, cats] = await Promise.all([
    listAll(od, "/autonotecontrols"),
    listAll(od, "/autonotes"),
    listAll(od, "/definitions", { Category: AUTONOTE_CATS }),
  ]);
  return { controls, autonotes, cats: cats.filter((d) => Number(d.Category ?? AUTONOTE_CATS) === AUTONOTE_CATS) };
}

/** null when this Open Dental can't say (before 26.2.27). */
async function canMakeFolders(od) {
  try {
    const r = await od.request("GET", "/definitions/DefCatOptions", { params: { Category: AUTONOTE_CATS } });
    const row = (Array.isArray(r) ? r : [r]).find((x) => x && Number(x.Category) === AUTONOTE_CATS);
    return row ? String(row.CanEditName) === "true" : null;
  } catch {
    return null;
  }
}

function plan(set, office) {
  const byName = (rows, key) => {
    const m = new Map();
    for (const r of rows) {
      const k = String(r[key] ?? "").trim();
      if (!m.has(k)) m.set(k, r);
    }
    return m;
  };
  const controls = byName(office.controls, "Descript");
  const notes = byName(office.autonotes, "AutoNoteName");
  const visible = office.cats.filter((d) => String(d.IsHidden) !== "true");
  const cats = byName([...visible, ...office.cats.filter((d) => String(d.IsHidden) === "true")], "ItemName");

  const out = { folders: { create: [], existing: [] }, prompts: { create: [], same: [], differs: [] }, autonotes: { create: [], same: [], differs: [] }, problems: [] };
  for (const f of [...new Set(set.notes.map((x) => x.folder).filter(Boolean))]) {
    const d = cats.get(f);
    if (!d && f !== PREFIX && !f.startsWith(`${PREFIX} `)) out.problems.push(`Folder "${f}" isn't in Open Dental. Only folders starting with "${PREFIX} " are made here; use an existing folder or add it in Setup → Definitions → Auto Note Categories.`);
    else if (!d) out.folders.create.push(f);
    else out.folders.existing.push({ name: f, DefNum: Number(d.DefNum), hidden: String(d.IsHidden) === "true" });
  }
  for (const x of set.prompts) {
    const have = controls.get(x.Descript);
    if (!have) { out.prompts.create.push(x.Descript); continue; }
    const fields = ["ControlType", "ControlLabel", "ControlOptions"].filter((k) => !same(have[k], x[k]));
    (fields.length ? out.prompts.differs : out.prompts.same).push(fields.length ? { name: x.Descript, fields, num: Number(have.AutoNoteControlNum) } : x.Descript);
  }
  const willHave = new Set([...controls.keys(), ...set.prompts.map((x) => x.Descript)]);
  for (const x of set.notes) {
    const missing = [...new Set(x.uses.filter((u) => !willHave.has(u)))];
    if (missing.length) out.problems.push(`${x.AutoNoteName} uses prompts that aren't in the set or in Open Dental: ${missing.join(", ")}.`);
    const have = notes.get(x.AutoNoteName);
    if (!have) { out.autonotes.create.push(x.AutoNoteName); continue; }
    (same(have.MainText, x.MainText) ? out.autonotes.same : out.autonotes.differs).push(same(have.MainText, x.MainText) ? x.AutoNoteName : { name: x.AutoNoteName, fields: ["MainText"], num: Number(have.AutoNoteNum) });
  }
  return out;
}

const newNum = (r, key) => (r && typeof r === "object" && Number(r[key]) > 0 ? Number(r[key]) : null);

/**
 * body: { prompts: [{Descript, ControlType, ControlLabel, ControlOptions}], autonotes:
 * [{AutoNoteName, MainText, folder}], install: true|false }. Other keys are ignored.
 */
async function installAutoNotes(od, body = {}) {
  const set = cleanSet(body || {});
  const install = body.install === true;
  // dental-office-suite#449: also replace the text of TDC prompts/Auto Notes already in Open
  // Dental whose text differs from the set (PUT; names and folders stay, nothing is deleted).
  const update = body.update === true;
  const office = await readOffice(od);
  const p = plan(set, office);
  const folderTool = p.folders.create.length ? await canMakeFolders(od) : null;
  const summary = {
    mode: install ? "install" : "dry_run",
    ...p,
    canCreateFolders: folderTool,
    counts: {
      folders: p.folders.create.length,
      prompts: p.prompts.create.length,
      autonotes: p.autonotes.create.length,
    },
    update,
    updateCounts: { prompts: p.prompts.differs.length, autonotes: p.autonotes.differs.length },
  };
  if (p.problems.length) throw bad(p.problems.join(" "));
  if (!install) return summary;
  if (p.folders.create.length && folderTool === false) {
    throw bad(`This Open Dental doesn't let programs add Auto Note folders. Add these in Setup → Definitions → Auto Note Categories, then run again: ${p.folders.create.join(", ")}.`);
  }

  const created = { folders: [], prompts: [], autonotes: [] };
  const updated = { prompts: [], autonotes: [] };
  const step = async (what, fn) => {
    try {
      return await fn();
    } catch (e) {
      const done = `Created so far: ${created.folders.length} folders, ${created.prompts.length} prompts, ${created.autonotes.length} Auto Notes; updated ${updated.prompts.length} prompts, ${updated.autonotes.length} Auto Notes. Run again to finish; it only does what is still missing or different.`;
      throw new ODError(`Stopped at ${what}: ${e.message} ${done}`, { code: e.code || "od_error", status: e.status });
    }
  };

  const folderNum = new Map(p.folders.existing.map((f) => [f.name, f.DefNum]));
  for (const name of p.folders.create) {
    const r = await step(`folder "${name}"`, () => od.request("POST", "/definitions", { body: { category: "AutoNoteCats", ItemName: name, IsHidden: "false" } }));
    let num = newNum(r, "DefNum");
    if (!num) {
      const again = (await listAll(od, "/definitions", { Category: AUTONOTE_CATS })).find((d) => String(d.ItemName).trim() === name);
      num = again ? Number(again.DefNum) : null;
    }
    if (!num) throw new ODError(`Open Dental took folder "${name}" but it can't be found. Nothing else was created.`, { code: "not_applied" });
    folderNum.set(name, num);
    created.folders.push(name);
  }
  const promptsToMake = new Set(p.prompts.create);
  for (const x of set.prompts.filter((y) => promptsToMake.has(y.Descript))) {
    await step(`prompt "${x.Descript}"`, () => od.request("POST", "/autonotecontrols", { body: { Descript: x.Descript, ControlType: x.ControlType, ControlLabel: x.ControlLabel, ControlOptions: x.ControlOptions } }));
    created.prompts.push(x.Descript);
  }
  if (update) {
    for (const d of p.prompts.differs) {
      const x = set.prompts.find((y) => y.Descript === d.name);
      await step(`updating prompt "${d.name}"`, () => od.request("PUT", `/autonotecontrols/${d.num}`, { body: { ControlType: x.ControlType, ControlLabel: x.ControlLabel, ControlOptions: x.ControlOptions } }));
      updated.prompts.push(d.name);
    }
  }
  const notesToMake = new Set(p.autonotes.create);
  for (const x of set.notes.filter((y) => notesToMake.has(y.AutoNoteName))) {
    const b = { AutoNoteName: x.AutoNoteName, MainText: x.MainText };
    if (x.folder) b.Category = folderNum.get(x.folder);
    await step(`Auto Note "${x.AutoNoteName}"`, () => od.request("POST", "/autonotes", { body: b }));
    created.autonotes.push(x.AutoNoteName);
  }

  if (update) {
    for (const d of p.autonotes.differs) {
      const x = set.notes.find((y) => y.AutoNoteName === d.name);
      await step(`updating Auto Note "${d.name}"`, () => od.request("PUT", `/autonotes/${d.num}`, { body: { MainText: x.MainText } }));
      updated.autonotes.push(d.name);
    }
  }

  // Read back: everything made is there, once, with the text sent.
  const after = await readOffice(od);
  const check = plan(set, after);
  const missing = [...check.folders.create, ...check.prompts.create, ...check.autonotes.create];
  const changed = [...check.prompts.differs, ...check.autonotes.differs]
    .map((d) => d.name)
    .filter((nm) => created.prompts.includes(nm) || created.autonotes.includes(nm) || updated.prompts.includes(nm) || updated.autonotes.includes(nm));
  const wrongFolder = set.notes.filter((x) => x.folder && created.autonotes.includes(x.AutoNoteName)).filter((x) => {
    const a = after.autonotes.find((r) => String(r.AutoNoteName).trim() === x.AutoNoteName);
    return a && a.Category !== undefined && Number(a.Category) !== folderNum.get(x.folder);
  }).map((x) => x.AutoNoteName);
  if (missing.length || changed.length || wrongFolder.length) {
    throw new ODError(`Open Dental took the writes but the read-back doesn't match. Missing: ${missing.join(", ") || "none"}. Different text: ${changed.join(", ") || "none"}. Wrong folder: ${wrongFolder.join(", ") || "none"}. Check Setup → Auto Notes.`, { code: "not_applied" });
  }
  return { ...summary, created, updated };
}

module.exports = { installAutoNotes, cleanSet, PREFIX };
