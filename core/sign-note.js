"use strict";
/**
 * Sign a visit's note in Open Dental on its own provider's tap (Smart Notes).
 *
 * Ryan, 2026-12-12 (dental-office-suite#5): Smart Notes may sign a note only when the note's own
 * provider taps Sign after seeing the final text. Open Dental's API can only sign as the program
 * ("Digitally Signed by [API developer name]"), so the note itself says who signed, as Open
 * Dental's own example does ("Signed on behalf of ..."):
 *
 *   Reviewed and signed by Dr. Ryan Millet, DDS, 12/12/2026 12:05 PM (Smart Notes, signed in as rmillet)
 *
 * Checks, all before anything is written:
 *  - the procedure is this patient's, and done (C or EC): treatment plans are never signed;
 *  - the provider asking is the procedure's own provider;
 *  - the note on file is exactly the text the provider was shown, and not signed yet;
 * then one write with the shown text plus the attestation line and isSigned "true" (POST
 * /procnotes; for a group note PUT /procedurelogs/{ProcNum}/GroupNote, the only way Open Dental
 * takes it), read back (signed, and the text is what was shown plus the line).
 *
 * Smart Notes keeps the signing record (who tapped, when, the text): Open Dental makes the
 * program that signs through the API responsible for keeping the original signatures.
 */

const { ODError, listAll } = require("./odclient");

const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number.`, { code: "bad_input" });
  return n;
};
const clean = (t) => String(t ?? "").replace(/\r\n/g, "\n").replace(/\s+$/g, "");
const isSigned = (n) => n && (String(n.isSigned) === "true" || (typeof n.Signature === "string" && n.Signature.trim() !== ""));
const STATUS = { 1: "TP", 2: "C", 3: "EC", 4: "EO", 5: "R", 6: "D", 7: "Cn", 8: "TPi" };
const statusOf = (p) => (typeof p.ProcStatus === "number" ? STATUS[p.ProcStatus] : String(p.ProcStatus || ""));

/** "12/12/2026 12:05 PM" in the office's local time. */
function stamp(d) {
  const h = d.getHours();
  const p2 = (n) => String(n).padStart(2, "0");
  return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}/${d.getFullYear()} ${((h + 11) % 12) + 1}:${p2(d.getMinutes())} ${h < 12 ? "AM" : "PM"}`;
}

/** "Dr. Ryan Millet, DDS" from Open Dental's provider record. */
function providerName(pr) {
  const name = [pr.FName, pr.LName].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
  if (!name) return String(pr.Abbr || `provider ${pr.ProvNum}`).trim();
  const suffix = String(pr.Suffix || "").trim();
  return `${/\b(DDS|DMD)\b/i.test(suffix) ? "Dr. " : ""}${name}${suffix ? `, ${suffix}` : ""}`;
}

/** Is "Procedure Group Notes aggregate" on? true, false, or null when Open Dental doesn't say. */
async function aggregateOn(od) {
  try {
    const r = await listAll(od, "/preferences", { PrefName: "ProcGroupNoteDoesAggregate" });
    const row = r.find((x) => x && x.PrefName === "ProcGroupNoteDoesAggregate");
    if (!row) return null;
    return ["1", "true"].includes(String(row.ValueString).trim().toLowerCase());
  } catch (e) {
    if (!(e instanceof ODError) || ["unreachable", "redirect"].includes(e.code)) throw e;
    return null;
  }
}

/**
 * With "Procedure Group Notes aggregate" on (TDC), every save of a group note through the API puts
 * the attached procedures' current notes in front of the text sent (live, 2026-12-14,
 * dental-office-suite#5). Signing is a save, so the signed text would not be what the provider
 * saw. Refuse before writing when an attached procedure has a note of its own.
 */
async function groupWouldChange(od, pat, proc) {
  if ((await aggregateOn(od)) === false) return;
  const g = (await listAll(od, "/procedurelogs/GroupNotes", { PatNum: pat })).find((x) => Number(x.ProcNum) === proc);
  const raw = g ? g.ProcNums : undefined;
  if (raw === undefined || raw === null) {
    throw new ODError(`Open Dental didn't say which procedures group note ${proc} covers, so it can't be checked before signing. Nothing was signed; sign it in Open Dental.`, { code: "not_applied" });
  }
  const nums = (Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const withText = [];
  for (const n of [...new Set(nums)]) {
    const last = (await listAll(od, "/procnotes", { PatNum: pat, ProcNum: n }))
      .filter((x) => Number(x.ProcNum) === n)
      .sort((a, b) => Number(b.ProcNoteNum) - Number(a.ProcNoteNum))[0];
    if (last && clean(last.Note)) withText.push(n);
  }
  if (withText.length) {
    throw new ODError(
      `Procedure${withText.length > 1 ? "s" : ""} ${withText.join(", ")} in this group note ${withText.length > 1 ? "have notes" : "has a note"} of ${withText.length > 1 ? "their" : "its"} own. With Open Dental's "Procedure Group Notes aggregate" setting on, signing would put that text in front of the group note, so what's signed wouldn't be what was shown. Nothing was signed; sign this one in Open Dental.`,
      { code: "forbidden" },
    );
  }
}

async function signNote(od, { patNum, procNum, provNum, login, shownNote, now = new Date() }) {
  const pat = posInt("PatNum", patNum);
  const proc = posInt("ProcNum", procNum);
  const prov = posInt("ProvNum", provNum);
  const who = String(login ?? "").trim();
  if (!/^[A-Za-z0-9._@\- ]{1,40}$/.test(who)) throw new ODError("login must be the Dashboard login of the provider who tapped Sign (letters, digits, . _ @ - and spaces, at most 40).", { code: "bad_input" });
  if (typeof shownNote !== "string" || !shownNote.trim() || shownNote.length > 20000) {
    throw new ODError("shownNote must be the exact note text the provider saw before tapping Sign (at most 20,000 characters).", { code: "bad_input" });
  }

  const p = await od.request("GET", `/procedurelogs/${proc}`);
  if (!p || Number(p.PatNum) !== pat) throw new ODError(`Procedure ${proc} belongs to a different patient. Nothing was signed.`, { code: "forbidden" });
  const st = statusOf(p);
  if (!["C", "EC"].includes(st)) throw new ODError(`Procedure ${proc} is ${st || "not complete"}: only notes on completed work are signed here, never treatment plans. Nothing was signed.`, { code: "forbidden" });
  if (Number(p.ProvNum) !== prov) throw new ODError(`Only the note's own provider can sign it: procedure ${proc} belongs to another provider. Nothing was signed.`, { code: "forbidden" });

  const notes = (await listAll(od, "/procnotes", { PatNum: pat, ProcNum: proc })).filter((n) => Number(n.ProcNum) === proc);
  const latest = notes.sort((a, b) => Number(b.ProcNoteNum) - Number(a.ProcNoteNum))[0];
  if (!latest || !clean(latest.Note)) throw new ODError(`Procedure ${proc} has no note to sign. Nothing was signed.`, { code: "forbidden" });
  if (isSigned(latest)) throw new ODError(`The note on procedure ${proc} is already signed. Nothing was changed.`, { code: "exists" });
  if (clean(latest.Note) !== clean(shownNote)) {
    throw new ODError(`The note on procedure ${proc} changed since it was shown. Show the provider the current text and ask again. Nothing was signed.`, { code: "exists" });
  }

  let pr = {};
  try {
    pr = (await od.request("GET", `/providers/${prov}`)) || {};
  } catch (e) {
    if (!(e instanceof ODError) || ["unreachable", "redirect"].includes(e.code)) throw e;
  }
  const line = `Reviewed and signed by ${providerName({ ProvNum: prov, ...pr })}, ${stamp(now)} (Smart Notes, signed in as ${who})`;
  const text = `${clean(latest.Note)}\n${line}`;

  // A group note (~GRP~) takes its note only through PUT /procedurelogs/{ProcNum}/GroupNote:
  // Open Dental refuses POST /procnotes for it ("Procedure is for a GroupNote procedure",
  // dental-office-suite#5 live test). isSigned there needs Open Dental 25.2.38 or newer.
  const group = String(p.procCode ?? p.ProcCode ?? "") === "~GRP~";
  if (group) await groupWouldChange(od, pat, proc);
  if (group) {
    await od.request("PUT", `/procedurelogs/${proc}/GroupNote`, { body: { PatNum: pat, Note: text, isSigned: "true", doAppendNote: "false" } });
  } else {
    await od.request("POST", "/procnotes", { body: { PatNum: pat, ProcNum: proc, Note: text, isSigned: "true", doAppendNote: "false" } });
  }
  let after = (await listAll(od, "/procnotes", { PatNum: pat, ProcNum: proc }))
    .filter((n) => Number(n.ProcNum) === proc)
    .sort((a, b) => Number(b.ProcNoteNum) - Number(a.ProcNoteNum))[0];
  if (group && after && !isSigned(after)) {
    // Second look, as Open Dental lists group notes (its own isSigned).
    const g = (await listAll(od, "/procedurelogs/GroupNotes", { PatNum: pat })).find((x) => Number(x.ProcNum) === proc);
    if (g && String(g.isSigned) === "true" && clean(g.Note) === clean(after.Note)) after = { ...after, isSigned: "true" };
  }
  if (!after || !isSigned(after) || clean(after.Note) !== clean(text)) {
    throw new ODError(`Open Dental answered, but the note on procedure ${proc} doesn't read back as signed with this text. Treat it as NOT signed; check it in Open Dental.`, { code: "not_applied" });
  }
  return {
    PatNum: pat,
    ProcNum: proc,
    ProvNum: prov,
    ProcNoteNum: Number(after.ProcNoteNum),
    signedAt: after.EntryDateTime || null,
    attestation: line,
    note: clean(after.Note),
    signature: typeof after.Signature === "string" && after.Signature ? after.Signature.slice(0, 200) : null,
  };
}

/**
 * A write that would sign anything outside signNote, or change a signature: isSigned true
 * anywhere, and any isSigned on a PUT (on a group note, "false" clears the signature). The
 * gateway refuses it.
 */
/**
 * dental-office-suite#285 (Ryan, 2026-12-14: "WE NEED TO BE ABLE TO go back in and edit the note
 * after we complete it"). Saves a new current note on a completed procedure or group note the
 * way Open Dental edits: a new version, earlier ones (a signed one too) stay in its history.
 * The new version is always UNSIGNED; this never signs. shownNote must be the current text, so
 * nobody overwrites a change they didn't see.
 */
async function editNote(od, { patNum, procNum, note, shownNote }) {
  const pat = posInt("PatNum", patNum);
  const proc = posInt("ProcNum", procNum);
  if (typeof note !== "string" || !note.trim() || note.length > 20000) {
    throw new ODError("note must be the new note text (at most 20,000 characters). Nothing was changed.", { code: "bad_input" });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)) throw new ODError("note has a control character. Nothing was changed.", { code: "bad_input" });
  if (typeof shownNote !== "string" || shownNote.length > 20000) {
    throw new ODError("shownNote must be the exact note text shown before editing. Nothing was changed.", { code: "bad_input" });
  }

  const p = await od.request("GET", `/procedurelogs/${proc}`);
  if (!p || Number(p.PatNum) !== pat) throw new ODError(`Procedure ${proc} belongs to a different patient. Nothing was changed.`, { code: "forbidden" });
  const st = statusOf(p);
  if (!["C", "EC"].includes(st)) throw new ODError(`Procedure ${proc} is ${st || "not complete"}: only notes on completed work are edited here. Nothing was changed.`, { code: "forbidden" });

  const latest = (await listAll(od, "/procnotes", { PatNum: pat, ProcNum: proc }))
    .filter((n) => Number(n.ProcNum) === proc)
    .sort((a, b) => Number(b.ProcNoteNum) - Number(a.ProcNoteNum))[0];
  const current = latest ? clean(latest.Note) : "";
  if (current !== clean(shownNote)) {
    throw new ODError(`The note on procedure ${proc} changed since it was shown. Show the current text and edit again. Nothing was changed.`, { code: "exists" });
  }
  const text = clean(note);
  if (text === current) throw new ODError(`The new text is the same as the current note on procedure ${proc}. Nothing was changed.`, { code: "bad_input" });
  const wasSigned = !!(latest && isSigned(latest));

  const group = String(p.procCode ?? p.ProcCode ?? "") === "~GRP~";
  if (group) {
    // Group notes take their note only through this route; a save with "aggregate" on puts the
    // procedures' own notes in front, so refuse that case first (as for sign_note, #5).
    await groupWouldChange(od, pat, proc);
    // isSigned "false" so a signature can't carry over to text it didn't sign.
    await od.request("PUT", `/procedurelogs/${proc}/GroupNote`, { body: { PatNum: pat, Note: text, isSigned: "false", doAppendNote: "false" } });
  } else {
    await od.request("POST", "/procnotes", { body: { PatNum: pat, ProcNum: proc, Note: text } });
  }
  const after = (await listAll(od, "/procnotes", { PatNum: pat, ProcNum: proc }))
    .filter((n) => Number(n.ProcNum) === proc)
    .sort((a, b) => Number(b.ProcNoteNum) - Number(a.ProcNoteNum))[0];
  if (!after || clean(after.Note) !== text || isSigned(after) || (latest && Number(after.ProcNoteNum) === Number(latest.ProcNoteNum))) {
    throw new ODError(`Open Dental answered, but the note on procedure ${proc} doesn't read back as the new unsigned text. Check it in Open Dental.`, { code: "not_applied" });
  }
  return {
    PatNum: pat,
    ProcNum: proc,
    ProcNoteNum: Number(after.ProcNoteNum),
    savedAt: after.EntryDateTime || null,
    note: text,
    signed: false,
    wasSigned,
    message: wasSigned ? "Saved as a new version. It is unsigned now: the provider signs it again. The signed version stays in Open Dental's note history." : "Saved as a new version; the earlier one stays in Open Dental's note history.",
  };
}

function asksToSign(body, method = "POST") {
  const one = (b) =>
    b && typeof b === "object" && (["true", true, 1, "1"].includes(b.isSigned) || (String(method).toUpperCase() === "PUT" && b.isSigned !== undefined));
  return Array.isArray(body) ? body.some(one) : one(body);
}

module.exports = { signNote, editNote, asksToSign, providerName, stamp, groupWouldChange };
