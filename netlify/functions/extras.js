// Netlify Function : /api/extras  (brique « Gestion des extras »)
// Équipe BRIFFE (droits par brique « extras ») et prestataires (comptes liés à un prestataire, prestataire_id).
//
// POST { action:"data" }                                   -> tout (équipe) / ses demandes seulement (prestataire)
// POST { action:"besoin_save", besoin }                    -> crée (manuel) ou modifie un besoin           (édition)
// POST { action:"besoin_annuler", id } / "besoin_reactiver" / "besoin_supprimer" (manuel non envoyé)     (édition)
// POST { action:"envoyer", id, prestataire_id, type }      -> mail Sextan demande / modification / annulation (édition)
// POST { action:"slot_set", id, slot }  / "slot_del", id, slot_id  -> extras positionnés (édition, ou prestataire pour les siens)
// POST { action:"repondre", id, poste, etat, nb }          -> réponse du prestataire à un poste           (prestataire)
// POST { action:"prestataire_save", prestataire } / "prestataire_del", id                                (édition)
// POST { action:"extra_save", extra } / "extra_del", id / "extras_import", extras:[...]                  (édition / admin)
// POST { action:"acces_prestataire", prestataire_id, login } -> crée l'accès briffetools du prestataire (admin de la brique)
//
// Les évaluations des extras ne sont JAMAIS envoyées à un compte prestataire.

const crypto = require("crypto");
const U = require("../lib/briffe-users.js");
const EX = require("../lib/briffe-extras.js");
const mcp = require("./sextan-mcp.js");

function headers() {
  return { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": U.AUTH_HEADERS,
    "Access-Control-Allow-Methods": "POST, OPTIONS", "Cache-Control": "no-store" };
}
const json = (code, obj) => ({ statusCode: code, headers: headers(), body: JSON.stringify(obj) });
const { str, hm } = EX;
const escH = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const frDate = d => { const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/); if (!m) return str(d, 20); const j = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"][new Date(m[1] + "-" + m[2] + "-" + m[3] + "T12:00:00").getDay()]; return j + " " + m[3] + "/" + m[2] + "/" + m[1]; };
function baseUrl(event) { const h = event.headers || {}; const host = h["x-forwarded-host"] || h.host; return host ? "https://" + host : (process.env.URL || "https://briffetools.netlify.app"); }

// Vue d'un besoin pour un prestataire : ses demandes, ses réponses, ses extras ; pas les noms des autres
function viewForPresta(b, pid) {
  const mine = (b.demandes || []).filter(x => x.prestataire_id === pid && x.ok);
  if (!mine.length) return null;
  const last = mine[mine.length - 1];
  return {
    id: b.id, titre: b.titre, client: b.client, lieu: b.lieu, lieu_nom: b.lieu_nom, date: b.date, statut: b.statut,
    annule_pour_moi: last.type === "annulation", postes: b.postes.filter(p => p.nb_extra > 0).map(p => ({ poste: p.poste, label: p.label, nb_extra: p.nb_extra, debut: p.debut, fin: p.fin, duree: p.duree,
      pourvus: (b.slots || []).filter(s => s.poste === p.poste && s.nom).length })),
    slots: (b.slots || []).filter(s => s.prestataire_id === pid).map(s => ({ id: s.id, poste: s.poste, nom: s.nom, prenom: s.prenom, tel: s.tel })),
    reponses: (b.reponses || {})[pid] || {}, demandes: mine.map(x => ({ type: x.type, at: x.at }))
  };
}

function mailHtml(b, type, presta, link) {
  const titreT = { demande: "Demande de personnel extra", modification: "MODIFICATION d'une demande de personnel extra", annulation: "ANNULATION d'une demande de personnel extra" }[type];
  const rows = b.postes.filter(p => p.nb_extra > 0).map(p => `<tr><td style="padding:6px 10px;border:1px solid #ddd">${escH(p.label)}</td><td style="padding:6px 10px;border:1px solid #ddd;text-align:center"><b>${p.nb_extra}</b></td><td style="padding:6px 10px;border:1px solid #ddd">${escH(p.debut || "à préciser")} → ${escH(p.fin || "?")}</td><td style="padding:6px 10px;border:1px solid #ddd">${String(p.duree).replace(".", ",")} h</td></tr>`).join("");
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
<p>Bonjour${presta.contact ? " " + escH(presta.contact) : ""},</p>
${type === "annulation" ? `<p style="background:#fee2e2;padding:8px 12px;border-radius:6px"><b>ANNULATION</b> : la demande ci-dessous n'est plus d'actualité. Merci de libérer le personnel positionné.</p>` : ""}
${type === "modification" ? `<p style="background:#fde68a;padding:8px 12px;border-radius:6px"><b>MODIFICATION</b> : cette demande remplace la précédente. Merci de vérifier nombre et horaires.</p>` : ""}
<p><b>${escH(titreT)}</b> — BRIFFE traiteur</p>
<table style="border-collapse:collapse;margin:8px 0">
<tr><td style="padding:4px 10px;color:#666">Date</td><td style="padding:4px 10px"><b>${escH(frDate(b.date))}</b></td></tr>
<tr><td style="padding:4px 10px;color:#666">Lieu</td><td style="padding:4px 10px">${escH([b.lieu_nom, b.lieu].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(" · ") || "à préciser")}</td></tr>
${b.convives ? `<tr><td style="padding:4px 10px;color:#666">Convives</td><td style="padding:4px 10px">${b.convives}</td></tr>` : ""}
</table>
${rows ? `<table style="border-collapse:collapse;margin:8px 0"><tr style="background:#f3f4f6"><th style="padding:6px 10px;border:1px solid #ddd;text-align:left">Poste</th><th style="padding:6px 10px;border:1px solid #ddd">Nombre</th><th style="padding:6px 10px;border:1px solid #ddd;text-align:left">Horaires</th><th style="padding:6px 10px;border:1px solid #ddd;text-align:left">Durée</th></tr>${rows}</table>` : ""}
${b.commentaire ? `<p><b>Précisions :</b><br>${escH(b.commentaire).replace(/\n/g, "<br>")}</p>` : ""}
${type !== "annulation" ? `<p>Merci de nous confirmer votre disponibilité et les nom et prénom des personnes positionnées${link ? ` directement sur briffetools : <a href="${link}">${link}</a>` : " en réponse à ce mail"}.</p>` : ""}
<p>Merci,<br>L'équipe BRIFFE</p></div>`;
}

async function sextanSend(presta, subject, html) {
  const token = await mcp.getAccessToken(); const sid = (await mcp.mcpSession(token)).sid;
  const send = () => mcp.callTool(token, sid, "send_email", { to: [presta.email], subject, html });
  let res = await send();
  // adresse inconnue de Sextan : fiche personnel « EXTRAS · <prestataire> » créée automatiquement, puis nouvel essai
  if (res && res.rejected_recipients && res.rejected_recipients.length) {
    const c = await mcp.callTool(token, sid, "create_staff", { name: ("EXTRAS · " + presta.nom).slice(0, 80), email: presta.email, idempotency_key: "briffetools-extras-" + presta.id });
    if (c && c.success === false) return { ok: false, message: "Adresse inconnue de Sextan et fiche non créée : " + str(c.error || c.message, 200) };
    res = await send();
  }
  if (res && res.success !== false && !res.error && !res.rpc_error) {
    if (res.message_id === "DRY-RUN") return { ok: false, message: "Mode test Sextan : mail NON parti" };
    return { ok: true, message: "Mail envoyé à " + presta.email };
  }
  return { ok: false, message: "Envoi refusé par Sextan : " + str((res && (res.error || res.text || (res.rpc_error && res.rpc_error.message))) || "erreur inconnue", 300) };
}

const RANK = ["aucun", "lecteur", "editeur", "admin"];
// Profils du référentiel : A exécutant, B polyvalent autonome, C référent, D premium (cumulables, ex. « B/C »)
function cleanProfil(v) { const l = Array.isArray(v) ? v : String(v || "").toUpperCase().split(/[^A-DF]+/); return ["A", "B", "C", "D", "F"].filter(c => l.includes(c)); }

exports.handler = async function (event) {
  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers: headers(), body: "" };
  if (event.httpMethod !== "POST") return json(405, { error: "Méthode non autorisée" });
  let body = {}; try { body = JSON.parse(event.body || "{}"); } catch (e) {}
  const action = String(body.action || "");
  const deny = await U.guard(event, "lecteur", json, "extras"); if (deny) return deny;
  const me = event.briffeUser, by = me.name || me.login;
  const pid = !me.is_admin && me.prestataire_id ? me.prestataire_id : null; // compte prestataire
  const lvl = RANK.indexOf(me.level);
  const need = r => { if (pid || lvl < RANK.indexOf(r)) throw Object.assign(new Error(pid ? "Action réservée à l'équipe BRIFFE." : "Droits insuffisants : niveau « " + (r === "admin" ? "Admin" : "Édition") + " » requis sur Gestion des extras."), { status: 403 }); };

  try {
    const d = await EX.load();
    const findB = i => { const b = d.besoins.find(x => x.id === i); if (!b) throw Object.assign(new Error("Besoin introuvable."), { status: 404 }); return b; };

    if (action === "data") {
      if (pid) {
        const p = d.prestataires.find(x => x.id === pid) || null;
        return json(200, { ok: true, role: "prestataire", me, prestataire: p && { id: p.id, nom: p.nom }, postes: EX.POSTES,
          besoins: d.besoins.map(b => viewForPresta(b, pid)).filter(Boolean).sort((a, b) => (a.date || "").localeCompare(b.date || "")) });
      }
      return json(200, { ok: true, role: "equipe", me, level: me.level, postes: EX.POSTES, besoins: d.besoins, prestataires: d.prestataires, extras: d.extras });
    }

    if (action === "besoin_save") {
      need("editeur");
      const x = body.besoin || {}, now = new Date().toISOString();
      let b = x.id ? findB(x.id) : null;
      const postes = EX.cleanPostes(x.postes, x.debut);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(x.date || "")) && !b) throw Object.assign(new Error("Date de la prestation requise."), { status: 400 });
      if (!b) { b = { id: EX.id("b_"), source: "manuel", statut: "actif", slots: [], demandes: [], reponses: {}, historique: [], created_at: now, version: 1, a_notifier: false }; d.besoins.push(b); EX.hist(b, by, "Besoin créé manuellement"); }
      const before = EX.sig(b.postes);
      ["titre", "client", "lieu", "lieu_nom", "commentaire"].forEach(k => { if (x[k] !== undefined) b[k] = str(x[k], k === "commentaire" ? 2000 : 300); });
      if (x.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(x.date)) b.date = x.date;
      if (x.convives !== undefined) b.convives = Number(x.convives) || 0;
      if (x.postes !== undefined) b.postes = postes;
      b.updated_at = now;
      if (before !== EX.sig(b.postes) && (b.demandes || []).some(y => y.ok)) { b.a_notifier = true; EX.hist(b, by, "Postes ou horaires modifiés"); }
      await EX.save(d);
      return json(200, { ok: true, besoin: b });
    }
    if (action === "besoin_annuler" || action === "besoin_reactiver") {
      need("editeur");
      const b = findB(body.id);
      b.statut = action === "besoin_annuler" ? "annule" : "actif";
      if ((b.demandes || []).some(y => y.ok)) b.a_notifier = true;
      EX.hist(b, by, action === "besoin_annuler" ? "Besoin annulé" : "Besoin réactivé"); b.updated_at = new Date().toISOString();
      await EX.save(d); return json(200, { ok: true, besoin: b });
    }
    if (action === "besoin_supprimer") {
      need("editeur");
      const b = findB(body.id);
      if ((b.demandes || []).some(y => y.ok) && b.statut !== "annule") throw Object.assign(new Error("Des demandes ont été envoyées : annule le besoin (le prestataire est prévenu) au lieu de le supprimer."), { status: 400 });
      d.besoins = d.besoins.filter(y => y.id !== b.id); await EX.save(d); return json(200, { ok: true });
    }

    if (action === "envoyer") {
      need("editeur");
      const b = findB(body.id);
      const p = d.prestataires.find(y => y.id === body.prestataire_id);
      if (!p) throw Object.assign(new Error("Prestataire introuvable."), { status: 404 });
      if (!/@/.test(p.email || "")) throw Object.assign(new Error("Le prestataire « " + p.nom + " » n'a pas d'adresse mail."), { status: 400 });
      const type = ["demande", "modification", "annulation"].includes(body.type) ? body.type : "demande";
      if (type !== "annulation" && !b.postes.some(y => y.nb_extra > 0)) throw Object.assign(new Error("Aucun poste extra à demander sur ce besoin."), { status: 400 });
      const subj = { demande: "Demande d'extras", modification: "MODIFICATION · demande d'extras", annulation: "ANNULATION · demande d'extras" }[type] + " · BRIFFE · " + frDate(b.date) + (b.lieu_nom ? " · " + b.lieu_nom : "");
      const r = await sextanSend(p, subj, mailHtml(b, type, p, p.acces_login ? baseUrl(event) + "/briffe-extras.html" : ""));
      const dem = { id: EX.id("m_"), prestataire_id: p.id, type, at: new Date().toISOString(), by, ok: r.ok, message: r.message };
      b.demandes = b.demandes || []; b.demandes.push(dem);
      if (r.ok) { EX.hist(b, by, { demande: "Demande", modification: "Modification", annulation: "Annulation" }[type] + " envoyée à " + p.nom);
        if (type !== "demande" || !(b.demandes || []).some(y => y.ok && y.prestataire_id !== p.id && y.type !== "annulation")) b.a_notifier = false; }
      await EX.save(d);
      return json(r.ok ? 200 : 502, { ok: r.ok, error: r.ok ? undefined : r.message, demande: dem, besoin: b });
    }

    if (action === "slot_set") {
      const b = findB(body.id), x = body.slot || {};
      if (pid) { if (!viewForPresta(b, pid)) throw Object.assign(new Error("Cette demande ne t'est pas adressée."), { status: 403 }); }
      else need("editeur");
      if (!str(x.nom) && !str(x.prenom)) throw Object.assign(new Error("Nom ou prénom requis."), { status: 400 });
      const poste = b.postes.find(y => y.poste === x.poste);
      if (!poste) throw Object.assign(new Error("Poste inconnu sur ce besoin."), { status: 400 });
      { const nn = v => String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
        const a = nn([x.prenom, x.nom].filter(Boolean).join(" ")), a2 = nn([x.nom, x.prenom].filter(Boolean).join(" "));
        const bad = (d.extras || []).find(e => (e.profil || []).includes("F") && ((x.extra_id && e.id === x.extra_id) || [a, a2].includes(nn([e.prenom, e.nom].filter(Boolean).join(" ")))));
        if (bad) throw Object.assign(new Error(pid ? "Cette personne ne peut pas être positionnée sur nos prestations. Merci d'en proposer une autre." : [bad.prenom, bad.nom].filter(Boolean).join(" ") + " est en catégorie F : ne pas positionner."), { status: 400 }); }
      b.slots = b.slots || [];
      let sl = x.id ? b.slots.find(y => y.id === x.id) : null;
      if (sl && pid && sl.prestataire_id !== pid) throw Object.assign(new Error("Ce positionnement n'est pas le tien."), { status: 403 });
      if (!sl) {
        if (b.slots.filter(y => y.poste === x.poste).length >= poste.nb_extra) throw Object.assign(new Error("Tous les postes « " + poste.label + " » sont déjà pourvus."), { status: 400 });
        sl = { id: EX.id("s_"), poste: x.poste }; b.slots.push(sl);
      }
      Object.assign(sl, { nom: str(x.nom, 80), prenom: str(x.prenom, 80), tel: str(x.tel, 30), prestataire_id: pid || str(x.prestataire_id, 40) || null,
        extra_id: pid ? null : (str(x.extra_id, 40) || null), by, at: new Date().toISOString() });
      EX.hist(b, by, poste.label + " : " + [sl.prenom, sl.nom].filter(Boolean).join(" ") + " positionné(e)");
      await EX.save(d);
      return json(200, { ok: true, besoin: pid ? viewForPresta(b, pid) : b });
    }
    if (action === "slot_del") {
      const b = findB(body.id), sl = (b.slots || []).find(y => y.id === body.slot_id);
      if (!sl) throw Object.assign(new Error("Positionnement introuvable."), { status: 404 });
      if (pid ? sl.prestataire_id !== pid : (need("editeur"), false)) throw Object.assign(new Error("Ce positionnement n'est pas le tien."), { status: 403 });
      b.slots = b.slots.filter(y => y.id !== sl.id);
      EX.hist(b, by, EX.label(sl.poste) + " : " + [sl.prenom, sl.nom].filter(Boolean).join(" ") + " retiré(e)");
      await EX.save(d);
      return json(200, { ok: true, besoin: pid ? viewForPresta(b, pid) : b });
    }
    if (action === "repondre") {
      if (!pid) throw Object.assign(new Error("Réservé aux prestataires."), { status: 403 });
      const b = findB(body.id); if (!viewForPresta(b, pid)) throw Object.assign(new Error("Cette demande ne t'est pas adressée."), { status: 403 });
      const etat = body.etat === "refuse" ? "refuse" : "accepte";
      b.reponses = b.reponses || {}; b.reponses[pid] = b.reponses[pid] || {};
      b.reponses[pid][body.poste] = { etat, nb: Math.max(0, parseInt(body.nb, 10) || 0), at: new Date().toISOString(), by };
      const p = d.prestataires.find(y => y.id === pid);
      EX.hist(b, by, (p ? p.nom : "Prestataire") + " : " + EX.label(body.poste) + " " + (etat === "refuse" ? "refusé" : "accepté" + (body.nb ? " (" + body.nb + ")" : "")));
      await EX.save(d);
      return json(200, { ok: true, besoin: viewForPresta(b, pid) });
    }

    if (action === "prestataire_save") {
      need("editeur");
      const x = body.prestataire || {};
      if (!str(x.nom)) throw Object.assign(new Error("Nom du prestataire requis."), { status: 400 });
      let p = x.id ? d.prestataires.find(y => y.id === x.id) : null;
      if (!p) { p = { id: EX.id("p_"), created_at: new Date().toISOString() }; d.prestataires.push(p); }
      ["nom", "type", "contact", "email", "tel", "adresse", "notes"].forEach(k => { if (x[k] !== undefined) p[k] = str(x[k], k === "notes" ? 1000 : 200); });
      p.email = String(p.email || "").toLowerCase();
      if (x.actif !== undefined) p.actif = !!x.actif; else if (p.actif === undefined) p.actif = true;
      await EX.save(d); return json(200, { ok: true, prestataire: p });
    }
    if (action === "prestataire_del") {
      need("editeur");
      d.prestataires = d.prestataires.filter(y => y.id !== body.id); await EX.save(d); return json(200, { ok: true });
    }
    if (action === "extra_save") {
      need("editeur");
      const x = body.extra || {};
      if (!str(x.nom) && !str(x.prenom)) throw Object.assign(new Error("Nom ou prénom requis."), { status: 400 });
      let e = x.id ? d.extras.find(y => y.id === x.id) : null;
      if (!e) { e = { id: EX.id("e_"), created_at: new Date().toISOString() }; d.extras.push(e); }
      ["nom", "prenom", "tel", "email", "zone", "evaluation", "notes", "prestataire_id", "specialites", "dispo_fin"].forEach(k => { if (x[k] !== undefined) e[k] = str(x[k], k === "evaluation" || k === "notes" || k === "specialites" ? 1000 : 120); });
      if (x.profil !== undefined) e.profil = cleanProfil(x.profil);
      if (x.postes !== undefined) e.postes = (Array.isArray(x.postes) ? x.postes : []).filter(p => EX.POSTES.some(y => y.id === p));
      if (x.note !== undefined) e.note = Math.max(0, Math.min(5, Number(x.note) || 0));
      if (x.vehicule !== undefined) e.vehicule = !!x.vehicule;
      if (x.actif !== undefined) e.actif = !!x.actif; else if (e.actif === undefined) e.actif = true;
      await EX.save(d); return json(200, { ok: true, extra: e });
    }
    if (action === "extra_del") {
      need("editeur");
      d.extras = d.extras.filter(y => y.id !== body.id); await EX.save(d); return json(200, { ok: true });
    }
    if (action === "extras_import") {
      need("admin");
      const list = Array.isArray(body.extras) ? body.extras.slice(0, 1000) : [];
      let n = 0;
      list.forEach(x => {
        if (!str(x.nom) && !str(x.prenom)) return;
        const k = (str(x.nom) + "|" + str(x.prenom)).toLowerCase();
        let e = d.extras.find(y => (str(y.nom) + "|" + str(y.prenom)).toLowerCase() === k);
        if (!e) { e = { id: EX.id("e_"), created_at: new Date().toISOString(), actif: true }; d.extras.push(e); }
        ["nom", "prenom", "tel", "email", "zone", "evaluation", "notes", "specialites", "dispo_fin"].forEach(f => { if (x[f] !== undefined && x[f] !== "") e[f] = str(x[f], f === "evaluation" || f === "notes" || f === "specialites" ? 1000 : 120); });
        if (x.profil) e.profil = cleanProfil(x.profil);
        // agence / prestataire par son nom (créé s'il n'existe pas encore)
        if (x.prestataire) {
          const nm = str(x.prestataire, 120); let p = d.prestataires.find(y => (y.nom || "").toLowerCase() === nm.toLowerCase());
          if (!p) { p = { id: EX.id("p_"), nom: nm, type: "Agence intérim", actif: true, created_at: new Date().toISOString() }; d.prestataires.push(p); }
          e.prestataire_id = p.id;
        }
        if (!e.postes) e.postes = ["serveur"];
        if (x.postes) e.postes = [].concat(x.postes).filter(p => EX.POSTES.some(y => y.id === p));
        if (x.note !== undefined && x.note !== "") e.note = Math.max(0, Math.min(5, Number(x.note) || 0));
        if (x.vehicule !== undefined && x.vehicule !== "") e.vehicule = !!x.vehicule;
        n++;
      });
      await EX.save(d); return json(200, { ok: true, count: n });
    }

    if (action === "acces_prestataire") {
      need("admin");
      const p = d.prestataires.find(y => y.id === body.prestataire_id);
      if (!p) throw Object.assign(new Error("Prestataire introuvable."), { status: 404 });
      const login = String(body.login || p.nom).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9._-]+/g, "").slice(0, 40);
      if (login.length < 2 || login === "secours") throw Object.assign(new Error("Identifiant invalide."), { status: 400 });
      const st = await U.loadStore();
      if (st.users.some(u => u.login === login)) throw Object.assign(new Error("L'identifiant « " + login + " » existe déjà."), { status: 400 });
      const pw = crypto.randomBytes(9).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 10) + "7";
      const now = new Date().toISOString();
      st.users.push(Object.assign({ id: crypto.randomBytes(8).toString("hex"), login, name: p.nom, role: "lecteur", is_admin: false, perms: { extras: "lecteur" },
        prestataire_id: p.id, active: true, must_change: true, ver: 1, created: now, updated: now, created_by: me.login }, U.hashPassword(pw)));
      await U.saveStore(st);
      p.acces_login = login; await EX.save(d);
      return json(200, { ok: true, login, password: pw });
    }

    return json(400, { error: "Action inconnue." });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
