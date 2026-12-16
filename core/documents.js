"use strict";
/**
 * opendental-claude#147 (Insurance; Ryan, 2026-12-15: "look in the saved documents in Open Dental
 * for a scanned insurance card and using that to autofill the patient's insurance"; 2026-12-16:
 * read the images folder). Read-only.
 *
 *  - documentsList: a patient's Imaging documents (Open Dental API, GET /documents?PatNum),
 *    optionally one Imaging folder ("Insurance").
 *  - documentFile: one document's file, as base64. Open Dental's API has no endpoint that returns
 *    a file (only SFTP copies), so the gateway reads it from the office's A to Z images folder,
 *    given read-only as OD_IMAGES_DIR (TrueNAS: a read-only mount of \\OPENDENTAL\OpenDentImages;
 *    a Windows gateway: that path itself). Only the named patient's own file, found from Open
 *    Dental's own records (document → patient → ImageFolder): never a path from the caller.
 *    Nothing is written, and file contents are never logged.
 */

const fs = require("fs");
const path = require("path");
const { ODError, listAll } = require("./odclient");

const MAX_BYTES = 8 * 1024 * 1024;
const TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff", ".pdf": "application/pdf" };

const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number.`, { code: "bad_input" });
  return n;
};
const extOf = (name) => path.extname(String(name || "")).toLowerCase();
/** One plain name: no folders, no "..", nothing odd. */
const plainName = (s) => typeof s === "string" && s.length > 0 && s.length <= 255 && !/[\\/:*?"<>|\u0000-\u001f]/.test(s) && s !== "." && s !== "..";

function fileOf(imagesDir, imageFolder, fileName) {
  if (!imagesDir) return null;
  if (!plainName(imageFolder) || !plainName(fileName)) return null;
  const root = path.resolve(imagesDir);
  const full = path.resolve(root, imageFolder.charAt(0).toUpperCase(), imageFolder, fileName);
  if (!full.startsWith(root + path.sep)) return null;
  return full;
}

async function imageFolderOf(od, patNum) {
  const p = await od.request("GET", `/patients/${patNum}`);
  if (!p || Number(p.PatNum) !== patNum) throw new ODError(`Patient ${patNum} wasn't found.`, { code: "not_found" });
  return String(p.ImageFolder || "");
}

/** { PatNum, folder? } → { documents: [{ DocNum, folder, Description, type, DateCreated, size }] }, newest first. */
async function documentsList(od, b = {}, { imagesDir } = {}) {
  const patNum = posInt("PatNum", b.PatNum);
  const want = b.folder === undefined || b.folder === null || b.folder === "" ? null : String(b.folder).trim().toLowerCase();
  const rows = (await listAll(od, "/documents", { PatNum: patNum })).filter((d) => Number(d.PatNum) === patNum && Number(d.DocNum) > 0);
  const folderOf = (d) => String(d.docCategory ?? "").trim();
  const picked = rows.filter((d) => !want || folderOf(d).toLowerCase() === want);
  const imageFolder = imagesDir && picked.length ? await imageFolderOf(od, patNum) : "";
  const fileName = (d) => String(d.FileName || path.basename(String(d.filePath || "").replace(/\\/g, "/")));
  const out = picked.map((d) => {
    const name = fileName(d);
    let size = null;
    const full = fileOf(imagesDir, imageFolder, name);
    if (full) {
      try {
        size = fs.statSync(full).size;
      } catch {
        size = null;
      }
    }
    return {
      DocNum: Number(d.DocNum),
      folder: folderOf(d),
      Description: String(d.Description || ""),
      type: (extOf(name) || "").replace(".", "") || null,
      DateCreated: String(d.DateCreated || "").slice(0, 19) || null,
      // When the document was last changed in Open Dental; Insurance shows the card's age (#147).
      DateTStamp: String(d.DateTStamp || "").slice(0, 19) || null,
      size,
    };
  });
  out.sort((a, c) => String(c.DateCreated).localeCompare(String(a.DateCreated)) || c.DocNum - a.DocNum);
  return { PatNum: patNum, folder: want ? b.folder : null, filesReadable: !!imagesDir, documents: out };
}

/** { PatNum, DocNum } → { DocNum, folder, Description, type, mime, size, base64 }. */
async function documentFile(od, b = {}, { imagesDir } = {}) {
  const patNum = posInt("PatNum", b.PatNum);
  const docNum = posInt("DocNum", b.DocNum);
  if (!imagesDir) {
    throw new ODError("The gateway can't read Imaging files here: its images folder isn't set (OD_IMAGES_DIR). The document list still works.", { code: "not_configured" });
  }
  const d = await od.request("GET", `/documents/${docNum}`);
  if (!d || Number(d.PatNum) !== patNum) throw new ODError(`Document ${docNum} belongs to a different patient.`, { code: "forbidden" });
  const name = String(d.FileName || "");
  const mime = TYPES[extOf(name)];
  if (!mime) throw new ODError(`Document ${docNum} is a ${extOf(name) || "file without a type"}: only pictures and PDFs are read here.`, { code: "bad_input" });
  const full = fileOf(imagesDir, await imageFolderOf(od, patNum), name);
  if (!full) throw new ODError(`Document ${docNum}'s file name isn't one the gateway will open.`, { code: "forbidden" });
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    throw new ODError(`Document ${docNum}'s file isn't in the images folder (Open Dental may keep it elsewhere). Open it in Open Dental.`, { code: "not_found" });
  }
  if (!st.isFile()) throw new ODError(`Document ${docNum} isn't a file.`, { code: "not_found" });
  if (st.size > MAX_BYTES) throw new ODError(`Document ${docNum} is ${Math.round(st.size / 1048576)} MB; the most read here is 8 MB.`, { code: "too_large" });
  const bytes = fs.readFileSync(full);
  return {
    PatNum: patNum,
    DocNum: docNum,
    folder: String(d.docCategory ?? ""),
    Description: String(d.Description || ""),
    DateCreated: String(d.DateCreated || "").slice(0, 19) || null,
    DateTStamp: String(d.DateTStamp || "").slice(0, 19) || null,
    type: extOf(name).replace(".", ""),
    mime,
    size: bytes.length,
    base64: bytes.toString("base64"),
  };
}

module.exports = { documentsList, documentFile, MAX_BYTES };
