"use strict";
/**
 * Demo Imaging (opendental-claude#147): invented documents and files for the demo Open Dental.
 * The card picture is drawn here (no real card, no patient data): a plain white card with a
 * coloured band and grey lines, so Insurance can test the whole path in CI.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A 400 x 250 invented "insurance card" PNG. */
function cardPng() {
  const W = 400;
  const H = 250;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      let rgb = [255, 255, 255];
      if (x < 4 || y < 4 || x >= W - 4 || y >= H - 4) rgb = [120, 120, 120];
      else if (y < 60) rgb = [40, 90, 160];
      else if ([90, 120, 150, 180].some((ly) => y >= ly && y < ly + 6) && x > 24 && x < 24 + 200 + (y % 60) * 2) rgb = [150, 150, 150];
      const i = y * (W * 3 + 1) + 1 + x * 3;
      raw[i] = rgb[0];
      raw[i + 1] = rgb[1];
      raw[i + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** A one-page PDF with one line of invented text. */
function onePagePdf(text) {
  const content = `BT /F1 14 Tf 40 760 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const imageFolder = (p) => `${String(p.LName || "")}${String(p.FName || "")}`.replace(/[^A-Za-z]/g, "") + p.PatNum;

/** Adds Imaging folders and documents to the demo office (once). */
function seedDocuments(o) {
  if (o.document) return;
  const cats = [["Insurance", 9801], ["X-rays", 9802], ["Patient Information", 9803]];
  for (const [name, num] of cats) if (!o.definition.some((d) => d.DefNum === num)) o.definition.push({ DefNum: num, Category: 18, ItemName: name, ItemValue: "", ItemOrder: num - 9801, IsHidden: "false" });
  const pats = o.patient.filter((p) => p.PatStatus === 0 || p.PatStatus === "Patient").slice(0, 2);
  o.document = [];
  let n = 1;
  const add = (p, cat, FileName, Description, DateCreated, DateTStamp = DateCreated) => o.document.push({ DocNum: n++, PatNum: p.PatNum, DocCategory: cat, FileName, Description, DateCreated, DateTStamp, ImgType: FileName.endsWith(".pdf") ? "Document" : "Photo" });
  if (pats[0]) {
    add(pats[0], 9801, "Insurance-front.png", "Insurance card front", "2026-11-02 09:14:00", "2026-11-05 16:40:00");
    add(pats[0], 9801, "Eligibility 2026-11-02-primary.pdf", "Eligibility primary", "2026-11-02 09:20:00");
    add(pats[0], 9802, "BWX-2026-11-02.jpg", "Bitewings", "2026-11-02 10:05:00");
    add(pats[0], 9801, "Insurance-old.png", "Old card (file missing)", "2025-03-01 08:00:00");
  }
  if (pats[1]) add(pats[1], 9801, "Insurance-front.png", "Insurance card front", "2026-10-20 14:00:00");
  for (const p of o.patient) if (!p.ImageFolder) p.ImageFolder = imageFolder(p);
}

/** Writes the demo files into an A to Z-style folder (letter / ImageFolder / FileName). */
function writeImages(dir, o) {
  seedDocuments(o);
  const files = { "Insurance-front.png": cardPng(), "BWX-2026-11-02.jpg": cardPng(), "Eligibility 2026-11-02-primary.pdf": onePagePdf("Eligibility (demo, invented)") };
  for (const d of o.document) {
    if (!files[d.FileName]) continue; // "Insurance-old.png" stays missing on purpose
    const p = o.patient.find((x) => x.PatNum === d.PatNum);
    const folder = path.join(dir, p.ImageFolder.charAt(0).toUpperCase(), p.ImageFolder);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, d.FileName), files[d.FileName]);
  }
}

module.exports = { seedDocuments, writeImages, cardPng, onePagePdf };
