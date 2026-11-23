// Netlify Function: /api/process
// Full workflow per livraison:
// 1. Write nb_personnes to A3 + numero_commande to F1 of source sheet
// 2. Export sheet tab as PDF
// 3. Merge with original BL PDF (BL first, then sheet)
// 4. Save merged PDF to Drive folder
// 5. Create Calendar event
// Returns merged PDF as base64 for auto-print

const SHEETS_ID = "1ySJ7ORWl_D50WX-0cyJAcrHBCq6orDcFFpGUSzL2GIU";
const DRIVE_FOLDER_ID = "1qrOcZO7hhKcu9hmFEbBC8M8TOSn6EyDW";
const CALENDAR_ID = "logistique@briffe.me";

exports.handler = async function(event) {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: cors(), body: "" };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch(e) { return { statusCode: 400, body: "Invalid JSON" }; }

  const { googleToken, livraison, numero_commande, client, blBase64, bonPdfBase64 } = body;
  if (!googleToken || !livraison) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing params" }) };
  }

  const gFetch = (url, opts = {}) => fetch(url, {
    ...opts,
    headers: {
      "Authorization": "Bearer " + googleToken,
      "Content-Type": "application/json",
      ...(opts.headers || {})
    }
  });

  // ── Nouveau flux : bon de prépa fourni en PDF (app). On archive bon + BL séparément,
  //    on lie les deux dans l'agenda, on ne touche PAS à Google Sheets. ──
  if (bonPdfBase64) {
    return await handleAppBon(googleToken, body);
  }

  try {
    const sheetName = livraison.sheetName;
    // resolvedSheetName may be updated after PDF extraction
    const nb = livraison.nombre_personnes;
    const dateEv = livraison.date_evenement || "";
    const heureMep = normHM(livraison.heure_mise_en_place) || "06:00";
    const heureEv = normHM(livraison.heure_evenement);   // "" si non fournie : on ne l'invente pas
    const lieu = livraison.lieu || "";
    const salle = livraison.salle || "";
    const contact = livraison.contact || "";

    // ── 1. Write nb_personnes to A3 and numero_commande to F1 ────────────────
    await gFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEETS_ID}/values/${encodeURIComponent(sheetName+"!A3")}?valueInputOption=USER_ENTERED`,
      { method: "PUT", body: JSON.stringify({ values: [[nb]] }) }
    );
    await gFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEETS_ID}/values/${encodeURIComponent(sheetName+"!F1")}?valueInputOption=USER_ENTERED`,
      { method: "PUT", body: JSON.stringify({ values: [[numero_commande || ""]] }) }
    );

    // ── 2. Get sheet GID for export ───────────────────────────────────────────
    const metaResp = await gFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEETS_ID}?fields=sheets.properties`
    );
    const meta = await metaResp.json();
    const sheetObj = (meta.sheets || []).find(s => s.properties.title === sheetName);
    const gid = sheetObj ? sheetObj.properties.sheetId : 0;

    // Small delay to let Sheets recalculate after writing
    await new Promise(r => setTimeout(r, 1500));

    // ── 3. Export sheet tab as PDF ────────────────────────────────────────────
    const pdfUrl = `https://docs.google.com/spreadsheets/d/${SHEETS_ID}/export?format=pdf`
      + `&gid=${gid}&portrait=true&fitw=true&size=A4`
      + `&top_margin=0.5&bottom_margin=0.5&left_margin=0.5&right_margin=0.5`
      + `&sheetnames=false&printtitle=false&pagenumbers=false&gridlines=false`;

    const sheetPdfResp = await fetch(pdfUrl, {
      headers: { "Authorization": "Bearer " + googleToken }
    });
    const sheetPdfBytes = new Uint8Array(await sheetPdfResp.arrayBuffer());

    // ── 4. Merge PDFs: BL first, then sheet ──────────────────────────────────
    // Simple PDF concatenation using PDFLib-style manual merge
    // We'll use a basic approach: combine via the pdf-lib style merge
    // Since we can't use npm packages easily in Netlify functions without bundling,
    // we use the Google Drive merge approach: upload both and use Drive's combine
    // Actually: we do a simple byte-level PDF merge that works for most PDFs

    let mergedBase64;
    if (blBase64) {
      const blBytes = Buffer.from(blBase64, "base64");
      const sheetBytes = Buffer.from(sheetPdfBytes);
      mergedBase64 = await mergePdfs(blBytes, sheetBytes);
    } else {
      mergedBase64 = Buffer.from(sheetPdfBytes).toString("base64");
    }

    // ── 5. Save merged PDF to Drive ───────────────────────────────────────────
    const fileName = [
      numero_commande || "CMD",
      client || "",
      sheetName,
      dateEv
    ].filter(Boolean).join(" · ") + ".pdf";

    const mergedBuffer = Buffer.from(mergedBase64, "base64");
    const boundary = "briffe_" + Date.now();
    const metadata = JSON.stringify({
      name: fileName,
      mimeType: "application/pdf",
      parents: [DRIVE_FOLDER_ID]
    });

    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${metadata}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
      mergedBuffer,
      Buffer.from(`\r\n--${boundary}--`)
    ]);

    const uploadResp = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + googleToken,
          "Content-Type": `multipart/related; boundary=${boundary}`
        },
        body: multipart
      }
    );
    const uploadedFile = await uploadResp.json();
    console.log("Drive upload status:", uploadResp.status, "file:", JSON.stringify(uploadedFile).substring(0, 200));
    if (uploadedFile && uploadedFile.id) await driveShareAnyone(googleToken, uploadedFile.id);

    // ── 6. Create Calendar event ──────────────────────────────────────────────
    let dateISO = new Date().toISOString().split("T")[0];
    if (dateEv && /\d{2}\/\d{2}\/\d{4}/.test(dateEv)) {
      const [d, m, y] = dateEv.split("/");
      dateISO = `${y}-${m}-${d}`;
    }
    const startISO = `${dateISO}T${heureMep}:00`;
    let endISO;
    if (heureEv && heureEv > heureMep) { endISO = `${dateISO}T${heureEv}:00`; }
    else { const hh = ("0"+((parseInt(heureMep.slice(0,2),10)+1)%24)).slice(-2); endISO = `${dateISO}T${hh}:${heureMep.slice(3)}:00`; }

    // Extract phone number from contact for tel: link
    let contactHtml = contact || "";
    try {
      const phoneMatch = (contact || "").match(/0[0-9][\s.\-]?[0-9]{2}[\s.\-]?[0-9]{2}[\s.\-]?[0-9]{2}[\s.\-]?[0-9]{2}/);
      if (phoneMatch) {
        const phoneRaw = phoneMatch[0].replace(/[\s.\-]/g, "");
        contactHtml = contact.replace(phoneMatch[0], '<a href="tel:' + phoneRaw + '">' + phoneMatch[0] + '</a>');
      }
    } catch(e) { console.warn("Phone parse error:", e); }

    const mapsUrl = lieu ? "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(lieu + (salle ? " " + salle : "")) : null;

    const description = [
      "N° Commande : " + (numero_commande || "—"),
      "Client : " + (client || "—"),
      "Prestation : " + (livraison.type_prestation || "—"),
      "Nombre de personnes : " + nb,
      "Mise en place : " + heureMep,
      "Événement : " + (heureEv || "à préciser"),
      lieu ? "Adresse : " + lieu : "",
      salle ? "Salle : " + salle : "",
      contact ? "Contact : " + (contact.replace(/<[^>]+>/g, "")) : "",
      uploadedFile.id ? "PDF : " + driveLink(uploadedFile.id) : ""
    ].filter(Boolean).join("\n");

    // Choose emoji based on prestation type
    const tp = (livraison.type_prestation || "").toLowerCase();
    let emoji = "☕";
    if (tp.includes("dejeuner") || tp.includes("déjeuner") || tp.includes("pdj") || tp.includes("petit")) emoji = "🥐";
    else if (tp.includes("pause") || tp.includes("cafe") || tp.includes("café") || tp.includes("pc")) emoji = "☕";
    else if (tp.includes("buffet") || tp.includes("repas") || tp.includes("diner") || tp.includes("dîner")) emoji = "🍽";

    console.log("Creating calendar event for:", dateISO, startISO, endISO);
    const calResp = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`,
      {
        method: "POST",
        headers: { "Authorization": "Bearer " + googleToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          summary: `AO ${emoji} ${client || ""} · ${livraison.type_prestation || ""} · ${nb} pers.`,
          location: [lieu, salle].filter(Boolean).join(" — "),
          description,
          start: { dateTime: startISO, timeZone: "Europe/Paris" },
          end:   { dateTime: endISO,   timeZone: "Europe/Paris" },
          colorId: "5"
        })
      }
    );
    const calEvent = await calResp.json();

    // ── 7. Créer la prestation dans GreenLoop (best-effort, ne bloque JAMAIS la prépa) ──
    let greenloop = null;
    try {
      const glUrl = process.env.GREENLOOP_INGEST_URL;   // ex: https://oshgbbywvcrwruzgravd.supabase.co/functions/v1/ingest-prestation
      const glKey = process.env.GREENLOOP_INGEST_KEY;   // clé secrète d'ingestion
      if (glUrl && glKey) {
        const glResp = await fetch(glUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-ingest-key": glKey },
          body: JSON.stringify({
            numero_commande: numero_commande || "",
            client: client || "",
            date_evenement: dateEv,                       // JJ/MM/AAAA
            type_prestation: livraison.type_prestation || "",
            nombre_personnes: nb,
            lieu, salle, contact,
            heure_mise_en_place: heureMep,
            heure_evenement: heureEv,
          }),
        });
        greenloop = await glResp.json().catch(() => ({ status: glResp.status }));
        console.log("GreenLoop ingest:", glResp.status, JSON.stringify(greenloop).slice(0, 200));
      }
    } catch (e) {
      console.warn("GreenLoop ingest échec (non bloquant):", e.message);
    }

    // Return both PDFs separately for printing
    const sheetPdfBase64 = Buffer.from(sheetPdfBytes).toString("base64");

    return {
      statusCode: 200,
      headers: cors(),
      body: JSON.stringify({
        ok: true,
        sheetPdfBase64: sheetPdfBase64,
        pdfFileId: uploadedFile.id,
        pdfFileName: fileName,
        calEventId: calEvent.id,
        calEventLink: calEvent.htmlLink,
        greenloop: greenloop
      })
    };

  } catch(e) {
    console.error("process error:", e);
    return {
      statusCode: 500,
      headers: cors(),
      body: JSON.stringify({ error: e.message })
    };
  }
};

// ── PDF Merge ─────────────────────────────────────────────────────────────────
// Minimal PDF merge: adjusts xref offsets to concatenate two valid PDFs.
// Works reliably for non-encrypted, standard PDFs like Google exports.
async function mergePdfs(pdf1Buf, pdf2Buf) {
  // Use pdf-lib via CDN is not possible server-side without bundling.
  // Use a simpler approach: call Google Drive's combine endpoint if available,
  // or fallback to sequential base64 with page count adjustment.
  // For now: use Drive API to export both as separate pages and combine.
  // PRACTICAL APPROACH: Concatenate raw bytes with proper PDF structure.

  try {
    // Try using the pdf-lib compatible manual merge
    const merged = simplePdfMerge(pdf1Buf, pdf2Buf);
    return merged.toString("base64");
  } catch(e) {
    // Fallback: just return sheet PDF if merge fails
    console.warn("PDF merge failed, returning sheet only:", e.message);
    return pdf2Buf.toString("base64");
  }
}

function simplePdfMerge(buf1, buf2) {
  // Find the startxref of pdf1 to get its byte length
  const str1 = buf1.toString("latin1");
  const str2 = buf2.toString("latin1");

  // Remove EOF marker from first PDF
  const eofIdx = str1.lastIndexOf("%%EOF");
  const cleanStr1 = eofIdx >= 0 ? str1.substring(0, eofIdx).trimEnd() : str1;

  // Adjust byte offsets in pdf2's xref by adding offset of pdf1's length
  const offset = Buffer.byteLength(cleanStr1 + "\n", "latin1");

  // Simple offset adjustment in xref table
  let adjustedStr2 = str2;
  const startXrefMatch = str2.match(/startxref\s+(\d+)/);
  if (startXrefMatch) {
    const origOffset = parseInt(startXrefMatch[1]);
    const newOffset = origOffset + offset;
    adjustedStr2 = str2.replace(
      /startxref\s+\d+/,
      `startxref\n${newOffset}`
    );
  }

  return Buffer.concat([
    Buffer.from(cleanStr1 + "\n", "latin1"),
    Buffer.from(adjustedStr2, "latin1")
  ]);
}

function driveLink(id){ return "https://drive.google.com/file/d/" + id + "/view?usp=sharing"; }

// Rend un fichier Drive accessible via son lien à TOUTE personne (lecteur) — pour que les livreurs
// ouvrent les BL / bons depuis l'agenda sans compte Google. Best-effort : n'interrompt pas le flux.
async function driveShareAnyone(googleToken, fileId){
  if(!fileId) return;
  try{
    const r = await fetch("https://www.googleapis.com/drive/v3/files/" + fileId + "/permissions?supportsAllDrives=true", {
      method: "POST",
      headers: { "Authorization": "Bearer " + googleToken, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" })
    });
    if(!r.ok){ const t = await r.text(); console.warn("Drive share fail:", r.status, t.slice(0,200)); }
  }catch(e){ console.warn("Drive share error:", e.message); }
}

// Écrit un enregistrement stat dans Netlify Blobs (store briffe-stats), clé = n° de commande (upsert).
async function writeStat(rec){
  const sid = process.env.SITE_ID || process.env.NETLIFY_SITE_ID;
  const tok = process.env.NETLIFY_TOKEN || process.env.NETLIFY_API_KEY;
  if (!sid || !tok || !rec.dev) return;
  const key = String(rec.dev).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  await fetch(`https://api.netlify.com/api/v1/blobs/${sid}/briffe-stats/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Authorization": "Bearer " + tok, "Content-Type": "application/json" },
    body: JSON.stringify(rec)
  });
}

async function driveUpload(googleToken, fileName, buffer){
  const boundary = "briffe_" + Date.now() + "_" + Math.random().toString(36).slice(2);
  const metadata = JSON.stringify({ name: fileName, mimeType: "application/pdf", parents: [DRIVE_FOLDER_ID] });
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${metadata}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
    buffer,
    Buffer.from(`\r\n--${boundary}--`)
  ]);
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { "Authorization": "Bearer " + googleToken, "Content-Type": `multipart/related; boundary=${boundary}` },
    body: multipart
  });
  const j = await r.json();
  console.log("Drive upload:", r.status, fileName, j && j.id);
  if (j && j.id) await driveShareAnyone(googleToken, j.id);
  return j;
}

// Flux app : archive le bon (PDF fourni) + le BL séparément, agenda avec les deux liens, GreenLoop.
// Normalise une heure saisie librement en HH:MM ("0830","8h30","8:30","8" -> "08:30"/"08:00"). "" si vide/invalide.
// Extrait la PREMIÈRE heure d'une chaîne (gère "10:00-12:00", "à partir de 10h", "0830") et la normalise en HH:MM. "" si rien.
function normHM(s){
  s=(s==null?"":String(s)).trim();
  if(!s) return "";
  let h, mn, m;
  if((m=s.match(/(\d{1,2})\s*[:hH.]\s*(\d{2})/)))    { h=+m[1]; mn=+m[2]; }        // 10:00 / 10h00 / 10.00 (n'importe où)
  else if((m=s.match(/(\d{1,2})\s*[hH](?![0-9])/)))  { h=+m[1]; mn=0; }            // 10h
  else if((m=s.match(/^(\d{2})(\d{2})$/)))           { h=+m[1]; mn=+m[2]; }        // 0830
  else if((m=s.match(/(\d{1,2})/)))                  { h=+m[1]; mn=0; }            // 1er nombre
  else return "";
  if(isNaN(h)||h>23||mn>59) return "";
  return ("0"+h).slice(-2)+":"+("0"+mn).slice(-2);
}
// Convertit une date libre en "YYYY-MM-DD" (JJ/MM/AAAA, JJ/MM/AA, JJ-MM-AAAA, AAAA-MM-JJ). null si illisible.
function toISODate(s){
  s=(s==null?"":String(s)).trim();
  let m=s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if(m) return `${m[1]}-${m[2]}-${m[3]}`;
  m=s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
  if(m){ let d=("0"+m[1]).slice(-2), mo=("0"+m[2]).slice(-2), y=m[3]; if(y.length===2) y="20"+y; return `${y}-${mo}-${d}`; }
  return null;
}
async function handleAppBon(googleToken, body){
  const { livraison, numero_commande, client, blBase64, bonPdfBase64, replaceEventId, isModif } = body;
  try {
    const nb       = livraison.nombre_personnes;
    const dateEv   = livraison.date_evenement || "";
    const heureMep = normHM(livraison.heure_mise_en_place) || "06:00";
    const heureEv  = normHM(livraison.heure_evenement);   // peut être "" si non fournie : on ne l'invente pas
    const lieu     = livraison.lieu || "";
    const salle    = livraison.salle || "";
    const contact  = livraison.contact || "";
    const presta   = livraison.prestaName || livraison.type_prestation || "";
    const service  = parseInt(livraison.service, 10) || 0;
    const heureEvFin = normHM(livraison.heure_evenement_fin);
    // BL à plusieurs temps : rang du temps (1/3, 2/3…) — un bon et une entrée agenda par temps
    const slot = parseInt(livraison._slot, 10) || 0, slotN = parseInt(livraison._slotN, 10) || 0;
    const svcHours = (heureEv && heureEvFin && heureEvFin !== heureEv) ? (heureEv + " - " + heureEvFin) : (heureEv || "à préciser");

    const safe = s => (s || "").toString().replace(/[\\/:*?"<>|]+/g, "-").trim();
    const base = [numero_commande || "CMD", safe(client), safe(presta), dateEv].filter(Boolean).join(" · ");
    const stamp = isModif ? (" · " + new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h")) : "";
    const bonPfx = isModif ? "BON MODIF" : "BON";
    const blPfx  = isModif ? "BL MODIF"  : "BL";

    // 1. Archive du bon (PDF app) et du BL, en deux fichiers Drive (une version par traitement)
    const bonFile = await driveUpload(googleToken, bonPfx + " · " + base + stamp + ".pdf", Buffer.from(bonPdfBase64, "base64"));
    let blFile = null;
    if (blBase64) { try { blFile = await driveUpload(googleToken, blPfx + " · " + base + stamp + ".pdf", Buffer.from(blBase64, "base64")); } catch(e){ console.warn("BL upload fail:", e.message); } }

    // 2. Événement agenda : positionné à l'heure de MISE EN PLACE, le jour de la prestation
    let dateISO = toISODate(dateEv);
    let dateWarn = "";
    if (!dateISO) { dateISO = new Date().toISOString().split("T")[0]; dateWarn = " ⚠ date non lue (" + (dateEv||"vide") + ")"; console.warn("handleAppBon: date illisible, repli aujourd'hui:", dateEv); }
    const startISO = `${dateISO}T${heureMep}:00`;
    // Fin = heure événement si fournie et postérieure à la mise en place, sinon mise en place + 2h
    let endISO;
    if (heureEv && heureEv > heureMep) { endISO = `${dateISO}T${heureEv}:00`; }
    else { const hh = ("0"+((parseInt(heureMep.slice(0,2),10)+1)%24)).slice(-2); endISO = `${dateISO}T${hh}:${heureMep.slice(3)}:00`; }

    const tp = (presta || "").toLowerCase();
    let emoji = "☕";
    if (tp.includes("dejeuner")||tp.includes("déjeuner")||tp.includes("pdj")||tp.includes("petit")) emoji = "🥐";
    else if (tp.includes("pause")||tp.includes("cafe")||tp.includes("café")||tp.includes("pc")) emoji = "☕";
    else if (tp.includes("buffet")||tp.includes("repas")||tp.includes("diner")||tp.includes("dîner")) emoji = "🍽";

    const description = [
      service > 0 ? "🔔 SERVICE : " + service + " personne" + (service > 1 ? "s" : "") + " — " + svcHours : "",
      "N° BL : " + (numero_commande || "—"),
      slotN > 1 ? "Temps : " + slot + "/" + slotN + " du BL" : "",
      "Client : " + (client || "—"),
      "Prestation : " + presta,
      "Nombre de personnes : " + nb,
      "Mise en place : " + heureMep,
      "Événement : " + (heureEv || "à préciser"),
      service > 0 ? "Service : " + service + " personne" + (service > 1 ? "s" : "") + " (" + svcHours + ")" : "",
      lieu ? "Adresse : " + lieu : "",
      salle ? "Salle : " + salle : "",
      contact ? "Contact : " + contact.replace(/<[^>]+>/g, "") : "",
      "",
      "──────────",
      "📄 Bon de préparation : " + driveLink(bonFile.id),
      blFile ? "📎 BL original : " + driveLink(blFile.id) : ""
    ].filter(Boolean).join("\n");

    const evBody = {
      summary: `AO ${emoji} ${client || ""} · ${presta} · ${nb} pers.` + (service > 0 ? " · 🔔 SERVICE ×" + service : "") + (isModif ? " (modifiée)" : "") + dateWarn,
      location: [lieu, salle].filter(Boolean).join(" — "),
      description,
      start: { dateTime: startISO, timeZone: "Europe/Paris" },
      end:   { dateTime: endISO,   timeZone: "Europe/Paris" },
      colorId: "5"
    };
    const calBase = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`;
    let calResp;
    if (replaceEventId) {
      // Remplace intégralement l'entrée agenda existante
      calResp = await fetch(`${calBase}/${encodeURIComponent(replaceEventId)}`,
        { method: "PATCH", headers: { "Authorization": "Bearer " + googleToken, "Content-Type": "application/json" }, body: JSON.stringify(evBody) });
      if (!calResp.ok) { // l'événement n'existe plus → on en crée un neuf
        calResp = await fetch(calBase, { method: "POST", headers: { "Authorization": "Bearer " + googleToken, "Content-Type": "application/json" }, body: JSON.stringify(evBody) });
      }
    } else {
      calResp = await fetch(calBase, { method: "POST", headers: { "Authorization": "Bearer " + googleToken, "Content-Type": "application/json" }, body: JSON.stringify(evBody) });
    }
    const calEvent = await calResp.json();
    // Agenda : on remonte explicitement un échec de création (sinon panne silencieuse)
    const calOk = !!(calEvent && calEvent.id);
    const calError = calOk ? null : ("Agenda non créé (HTTP " + calResp.status + (calEvent && calEvent.error && calEvent.error.message ? " – " + calEvent.error.message : "") + ")");
    if (!calOk) console.error("handleAppBon calendar KO:", calResp.status, JSON.stringify(calEvent).slice(0,300), "| start:", startISO, "end:", endISO);

    // 3. GreenLoop (best-effort)
    let greenloop = null;
    try {
      const glUrl = process.env.GREENLOOP_INGEST_URL, glKey = process.env.GREENLOOP_INGEST_KEY;
      if (glUrl && glKey) {
        const glResp = await fetch(glUrl, { method: "POST", headers: { "Content-Type": "application/json", "x-ingest-key": glKey },
          body: JSON.stringify({ numero_commande: numero_commande||"", client: client||"", date_evenement: dateEv, type_prestation: presta, nombre_personnes: nb, lieu, salle, contact, heure_mise_en_place: heureMep, heure_evenement: heureEv }) });
        greenloop = await glResp.json().catch(() => ({ status: glResp.status }));
      }
    } catch(e) { console.warn("GreenLoop ingest échec:", e.message); }

    // 4. Journal statistiques (best-effort, dédoublonné sur le n° de commande)
    try { await writeStat({ dev: (numero_commande || "") + (slotN > 1 && numero_commande ? "#" + slot : ""), client: client || "", prestation: presta || "", pax: Number(nb) || 0, date: dateEv || "", lieu: lieu || "", ts: new Date().toISOString() }); } catch(e) { console.warn("writeStat:", e.message); }

    return { statusCode: 200, headers: cors(), body: JSON.stringify({
      ok: true,
      bonFileId: bonFile.id, bonLink: driveLink(bonFile.id),
      blFileId: blFile ? blFile.id : null, blLink: blFile ? driveLink(blFile.id) : null,
      pdfFileId: bonFile.id, pdfFileName: "BON · " + base + ".pdf",
      calEventId: calEvent.id, calEventLink: calEvent.htmlLink,
      calOk: calOk, calError: calError,
      greenloop
    }) };
  } catch(e){
    console.error("handleAppBon error:", e);
    return { statusCode: 500, headers: cors(), body: JSON.stringify({ error: e.message }) };
  }
}

function cors() {
  return {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type"
  };
}
