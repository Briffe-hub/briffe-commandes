// Brique « Gestion des extras » : stockage et règles communes (fonction extras + validation de la préparation).
// Netlify Blobs « briffe-extras », clé « data » : { besoins:[], prestataires:[], extras:[] }.
//
// Besoin = une prestation qui demande du personnel extra :
//   { id, source:"prepa"|"manuel", reception_id, version, titre, client, lieu, lieu_nom, date (AAAA-MM-JJ), convives,
//     commentaire, statut:"actif"|"annule", a_notifier (modifié depuis le dernier mail),
//     postes:[{ poste, label, nb_extra, interne_nb, interne_noms, debut, fin, duree }],
//     slots:[{ id, poste, nom, prenom, tel, prestataire_id, extra_id, by, at }],     // extras positionnés (nom + prénom)
//     demandes:[{ id, prestataire_id, type:"demande"|"modification"|"annulation", at, by, ok, message }],
//     reponses:{ <prestataire_id>:{ <poste>:{ etat:"accepte"|"refuse", nb, at, by } } },
//     historique:[{ at, by, texte }], created_at, updated_at }

const crypto = require("crypto");
const SITE_ID = process.env.SITE_ID || process.env.NETLIFY_SITE_ID;
const NTOKEN = process.env.NETLIFY_TOKEN || process.env.NETLIFY_API_KEY;
const STORE = "briffe-extras";

const POSTES = [
  { id: "mh", label: "Maître d'hôtel", pole: "Service" },
  { id: "serveur", label: "Serveur", pole: "Service" },
  { id: "commis", label: "Commis", pole: "Cuisine" },
  { id: "cuisinier", label: "Cuisinier", pole: "Cuisine" },
  { id: "chef", label: "Chef de partie", pole: "Cuisine" }
];
const VAC_MIN = 2.5;

const url = k => `https://api.netlify.com/api/v1/blobs/${SITE_ID}/${STORE}/${encodeURIComponent(k)}`;
async function load() {
  if (!SITE_ID || !NTOKEN) throw new Error("SITE_ID / NETLIFY_TOKEN non configurés.");
  const r = await fetch(url("data"), { headers: { Authorization: "Bearer " + NTOKEN } });
  if (r.status === 404) return { besoins: [], prestataires: [], extras: [] };
  if (!r.ok) throw new Error("Lecture des extras impossible (" + r.status + ").");
  const d = await r.json();
  return { besoins: d.besoins || [], prestataires: d.prestataires || [], extras: d.extras || [] };
}
async function save(d) {
  const r = await fetch(url("data"), { method: "PUT", headers: { Authorization: "Bearer " + NTOKEN, "Content-Type": "application/json" }, body: JSON.stringify(d) });
  if (!r.ok) throw new Error("Enregistrement des extras impossible (" + r.status + ").");
}

const id = p => (p || "") + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n || 200);
const hm = v => { const m = String(v || "").match(/^(\d{1,2})[:hH](\d{2})/); if (!m) return ""; const t = ("0" + m[1]).slice(-2) + ":" + m[2]; return t === "00:00" ? "" : t; };
function addH(t, h) {
  if (!t) return "";
  const [a, b] = t.split(":").map(Number), m = a * 60 + b + Math.round(Number(h || 0) * 60);
  return ("0" + (Math.floor(m / 60) % 24)).slice(-2) + ":" + ("0" + (m % 60)).slice(-2);
}
const label = p => (POSTES.find(x => x.id === p) || { label: p }).label;
const duree = v => Math.max(VAC_MIN, Number(v) || VAC_MIN);

// Nettoie une liste de postes ; debut par défaut pour les postes sans horaire
function cleanPostes(list, debutDef) {
  return (Array.isArray(list) ? list : []).map(p => {
    const poste = POSTES.some(x => x.id === p.poste) ? p.poste : "serveur";
    const d = duree(p.duree), debut = hm(p.debut) || hm(debutDef);
    return {
      poste, label: label(poste),
      nb_extra: Math.max(0, Math.min(99, parseInt(p.nb_extra != null ? p.nb_extra : p.extra, 10) || 0)),
      interne_nb: Math.max(0, parseInt(p.interne_nb != null ? p.interne_nb : (Number(p.nb || 0) - Number(p.extra || 0)), 10) || 0),
      interne_noms: str(p.interne_noms != null ? p.interne_noms : p.interne, 200),
      debut, duree: d, fin: hm(p.fin) && p.fin_manuelle ? hm(p.fin) : addH(debut, d)
    };
  });
}
function hist(b, by, texte) { (b.historique = b.historique || []).push({ at: new Date().toISOString(), by, texte: str(texte, 300) }); if (b.historique.length > 60) b.historique.shift(); }
const sig = postes => JSON.stringify((postes || []).filter(p => p.nb_extra > 0).map(p => [p.poste, p.nb_extra, p.debut, p.fin]));

// Appelé par la validation d'une préparation (prepa-envois) : crée ou met à jour le besoin de la réception.
async function upsertFromPrepa(rec, payload, by) {
  const d = await load();
  const rid = Number(rec.id);
  const postes = cleanPostes((payload && payload.postes) || [], (payload && payload.debut) || rec.mep || rec.heure);
  const needs = postes.some(p => p.nb_extra > 0);
  let b = d.besoins.find(x => x.reception_id === rid && x.source === "prepa");
  const now = new Date().toISOString();
  if (!b && !needs) return { ok: true, message: "Aucun extra demandé sur ce bon." };
  if (!b) {
    b = { id: id("b_"), source: "prepa", reception_id: rid, statut: "actif", slots: [], demandes: [], reponses: {}, historique: [], created_at: now, a_notifier: false };
    d.besoins.push(b);
  }
  const before = sig(b.postes);
  Object.assign(b, {
    version: (b.version || 0) + 1, titre: str(rec.name || rec.client, 160), client: str(rec.client, 120),
    lieu: str(rec.lieu, 300), lieu_nom: str(rec.lieu_nom, 120), date: str(rec.date, 10), convives: Number(rec.nb) || 0,
    type: str(rec.type, 60), commercial: str(rec.commercial, 60), postes, updated_at: now
  });
  let message;
  if (!needs) {
    if (b.statut !== "annule") { b.statut = "annule"; b.a_notifier = (b.demandes || []).some(x => x.ok && x.type !== "annulation"); hist(b, by, "Plus aucun extra sur le bon (v" + b.version + ") : besoin annulé"); }
    message = "Plus aucun extra sur ce bon : besoin annulé" + (b.a_notifier ? " — annulation à envoyer au prestataire." : ".");
  } else {
    const changed = before !== sig(postes);
    if (b.statut === "annule") { b.statut = "actif"; hist(b, by, "Besoin réactivé (v" + b.version + ")"); }
    if (changed && (b.demandes || []).some(x => x.ok)) b.a_notifier = true;
    hist(b, by, (b.version > 1 ? "Mise à jour depuis la préparation v" : "Créé depuis la préparation v") + b.version + " : " + postes.filter(p => p.nb_extra).map(p => p.nb_extra + " " + p.label.toLowerCase()).join(", "));
    const n = postes.reduce((a, p) => a + p.nb_extra, 0);
    message = n + " extra(s) transmis à la brique Extras" + (b.a_notifier ? " — modification à envoyer au prestataire." : ".");
  }
  await save(d);
  return { ok: true, message, besoin_id: b.id };
}

module.exports = { POSTES, VAC_MIN, load, save, id, str, hm, addH, label, duree, cleanPostes, hist, sig, upsertFromPrepa };
