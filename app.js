/* Contrôle des connaissances — appli web (iPhone, Android, ordinateur).
 * Même fonctionnement que l'appli Android 2.0 : photos → dépôt GitHub privé → tâche Claude Code
 * du parent (abonnement, sans clé API) → questions → documents. */
"use strict";

// ====================================================================== Constantes
const MATIERES = [
  ["Français", "📖"], ["Mathématiques", "📐"], ["Histoire-Géographie", "🌍"], ["EMC", "⚖️"],
  ["Anglais", "🇬🇧"], ["Espagnol", "🇪🇸"], ["Allemand", "🇩🇪"], ["SVT", "🌱"],
  ["Physique-Chimie", "⚗️"], ["Sciences et technologie", "🔬"], ["Technologie", "⚙️"],
  ["Arts plastiques", "🎨"], ["Éducation musicale", "🎵"], ["EPS", "🏃"],
];
const NIVEAUX = ["6e", "5e", "4e", "3e"];
const DOCS = [
  { cle: "cours", nom: "Cours", fichier: "cours.md", suffixe: "Cours" },
  { cle: "fiche", nom: "Fiche de révision", fichier: "fiche.md", suffixe: "Fiche" },
  { cle: "exercices", nom: "Exercices", fichier: "exercices.md", suffixe: "Exercices" },
  { cle: "corrige", nom: "Corrigé", fichier: "corrige.md", suffixe: "Corrigé" },
  { cle: "bilan", nom: "Bilan parent", fichier: "bilan.md", suffixe: "Bilan" },
  { cle: "correction", nom: "Correction", fichier: "correction.md", suffixe: "Correction" },
];
const ETATS = { acquis: "Acquis", fragile: "Fragile", a_revoir: "À revoir" };
const POLL_MS = +localStorage.getItem("cc.poll") || 15000; // (réglable pour les tests)
const POLL_MAX_MS = 45 * 60000;
const MAX_COTE = 1568; // taille conseillée pour que Claude lise bien sans images inutilement lourdes

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const emoji = (m) => (MATIERES.find((x) => x[0] === m) || [0, "📚"])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n, l = 2) => String(n).padStart(l, "0");

function nouvelId(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}
function slug(prenom) {
  const s = String(prenom || "").trim().toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  return s || "eleve";
}
const CHEMIN = /^seances\/[a-z0-9-]{1,30}\/[0-9]{8}-[0-9]{6}(-[0-9]{3})?$/;
function texteLancement(dir, etape) {
  if (!CHEMIN.test(dir)) throw new Error("Chemin de séance invalide : " + dir);
  if (!["analyse", "documents", "correction", "test"].includes(etape)) throw new Error("Étape inconnue");
  return `seance=${dir}\netape=${etape}`;
}
function dateFr(ts, heure = false) {
  const o = { day: "numeric", month: "long", year: "numeric" };
  if (heure) Object.assign(o, { hour: "2-digit", minute: "2-digit" });
  return new Date(ts).toLocaleString("fr-FR", o);
}
function utf8b64(texte) {
  const bytes = new TextEncoder().encode(texte);
  let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function blobB64(blob) {
  return new Promise((ok, ko) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(",")[1]);
    r.onerror = () => ko(r.error); r.readAsDataURL(blob);
  });
}
async function sha256(t) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("controle:" + t));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ====================================================================== Réglages (stockés sur l'appareil)
const Reglages = {
  defaut: { profil: "enfant", prenom: "", niveau: "6e", enfants: [], repo: "", branche: "main", ghToken: "", mode: "issue",
    fireUrl: "", fireToken: "", delai: 20, pin: "" },
  parent(r = this.get()) { return r.profil === "parent"; },
  /** Enfants connus : ceux déclarés en mode parent, sinon l'élève de cet appareil. */
  enfants(r = this.get()) {
    const l = (r.enfants || []).filter((e) => e.prenom && e.prenom.trim());
    return r.profil === "parent" && l.length ? l : [{ prenom: r.prenom, niveau: r.niveau }];
  },
  get() { try { return { ...this.defaut, ...JSON.parse(localStorage.getItem("cc.reglages") || "{}") }; } catch { return { ...this.defaut }; } },
  set(r) { localStorage.setItem("cc.reglages", JSON.stringify(r)); },
  ok(r = this.get()) { return !!(r.repo && r.ghToken && (r.mode === "issue" || (r.fireUrl && r.fireToken))); },
};
const masque = (v) => (v ? (v.length > 12 ? v.slice(0, 8) + "••••••••" + v.slice(-4) : "••••••••") : "");

// ====================================================================== Base locale (IndexedDB : séances + photos)
const DB = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((ok, ko) => {
      const req = indexedDB.open("controle", 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("seances")) db.createObjectStore("seances", { keyPath: "id" });
        if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache"); // contenu de fichier par empreinte (sha)
      };
      req.onsuccess = () => { this._db = req.result; ok(this._db); };
      req.onerror = () => ko(req.error);
    });
  },
  async tx(mode, fn, magasin = "seances") {
    const db = await this.open();
    return new Promise((ok, ko) => {
      const t = db.transaction(magasin, mode); const st = t.objectStore(magasin);
      const res = fn(st); t.oncomplete = () => ok(res && res.result); t.onerror = () => ko(t.error);
    });
  },
  get(id) { return this.tx("readonly", (s) => s.get(id)); },
  put(s) { return this.tx("readwrite", (st) => st.put(s)); },
  del(id) { return this.tx("readwrite", (s) => s.delete(id)); },
  all() { return this.tx("readonly", (s) => s.getAll()).then((l) => (l || []).sort((a, b) => b.creeLe - a.creeLe)); },
  cacheGet(sha) { return this.tx("readonly", (s) => s.get(sha), "cache"); },
  cachePut(sha, texte) { return this.tx("readwrite", (s) => s.put(texte, sha), "cache"); },
};
async function majSeance(id, f) {
  const s = await DB.get(id); if (!s) return null;
  const n = { ...s, ...f(s) }; await DB.put(n);
  if (Ecran.seanceId === id) Ecran.rafraichir(n);
  return n;
}

// ====================================================================== GitHub (API « contents », jeton limité au dépôt)
class GitHub {
  constructor(r) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r.repo || "")) throw new Error("Dépôt invalide (format : propriétaire/nom).");
    if (!r.ghToken) throw new Error("Jeton GitHub manquant : complète les réglages.");
    this.repo = r.repo; this.branche = r.branche || "main"; this.token = r.ghToken;
    this.api = "https://api.github.com";
  }
  chemin(p) { return p.split("/").map(encodeURIComponent).join("/"); }
  url(p) { return `${this.api}/repos/${this.repo}/contents/${this.chemin(p)}`; }
  async appel(methode, url, corps, brut = false) {
    let r;
    try {
      r = await fetch(url, {
        method: methode, cache: "no-store",
        headers: {
          Authorization: "Bearer " + this.token,
          Accept: brut ? "application/vnd.github.raw+json" : "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(corps ? { "Content-Type": "application/json" } : {}),
        },
        body: corps ? JSON.stringify(corps) : undefined,
      });
    } catch (e) { throw new Error("Connexion à GitHub impossible (réseau ?)."); }
    const texte = await r.text();
    return { code: r.status, texte };
  }
  echec(code, texte, quoi) {
    let m = ""; try { m = JSON.parse(texte).message || ""; } catch {}
    const msg = { 401: "Jeton GitHub refusé ou expiré. Vérifie-le dans les réglages.",
      403: `Le jeton GitHub n'a pas les droits nécessaires (${m}).`,
      404: `Introuvable sur GitHub : ${quoi}. Vérifie le nom du dépôt et les droits du jeton.` }[code]
      || `Erreur GitHub ${code} (${quoi}) : ${m}`;
    const e = new Error(msg); e.code = code; throw e;
  }
  async verifier() {
    const { code, texte } = await this.appel("GET", `${this.api}/repos/${this.repo}`);
    if (code !== 200) this.echec(code, texte, this.repo);
    const o = JSON.parse(texte);
    if (o.permissions && o.permissions.push === false) throw new Error(`Le jeton ne peut pas écrire dans ${this.repo}.`);
    return { nom: o.full_name, prive: !!o.private, issues: o.has_issues !== false };
  }
  async lister(dossier) {
    const { code, texte } = await this.appel("GET", `${this.url(dossier)}?ref=${this.branche}&t=${Date.now()}`);
    if (code === 404) return [];
    if (code !== 200) this.echec(code, texte, dossier);
    const a = JSON.parse(texte); return Array.isArray(a) ? a.map((x) => x.name) : [];
  }
  async lire(p) {
    const { code, texte } = await this.appel("GET", `${this.url(p)}?ref=${this.branche}&t=${Date.now()}`, null, true);
    if (code === 404) return null;
    if (code !== 200) this.echec(code, texte, p);
    return texte;
  }
  async sha(p) {
    const { code, texte } = await this.appel("GET", `${this.url(p)}?ref=${this.branche}&t=${Date.now()}`);
    return code === 200 ? JSON.parse(texte).sha : null;
  }
  async ecrireB64(p, b64, message) {
    const corps = (sha) => ({ message, content: b64, branch: this.branche, ...(sha ? { sha } : {}) });
    let { code, texte } = await this.appel("PUT", this.url(p), corps(null));
    if (code === 422 || code === 409) ({ code, texte } = await this.appel("PUT", this.url(p), corps(await this.sha(p))));
    if (code !== 200 && code !== 201) this.echec(code, texte, p);
  }
  ecrireTexte(p, t, message) { return this.ecrireB64(p, utf8b64(t), message); }
  async supprimer(p, message) {
    const sha = await this.sha(p); if (!sha) return;
    const { code, texte } = await this.appel("DELETE", this.url(p), { message, sha, branch: this.branche });
    if (code !== 200 && code !== 404) this.echec(code, texte, p);
  }
  /** Tous les fichiers du dépôt en un appel : [{path, sha}]. */
  async arbre() {
    const { code, texte } = await this.appel("GET", `${this.api}/repos/${this.repo}/git/trees/${encodeURIComponent(this.branche)}?recursive=1&t=${Date.now()}`);
    if (code !== 200) this.echec(code, texte, "arborescence du dépôt");
    return (JSON.parse(texte).tree || []).filter((x) => x.type === "blob").map((x) => ({ path: x.path, sha: x.sha }));
  }
  /** Lit un fichier en passant par le cache local (un fichier d'empreinte donnée ne change jamais). */
  async lireSha(path, sha) {
    const c = sha && (await DB.cacheGet(sha)); if (c != null) return c;
    const t = await this.lire(path); if (t != null && sha) await DB.cachePut(sha, t);
    return t;
  }
  async creerIssue(titre, corps) {
    const { code, texte } = await this.appel("POST", `${this.api}/repos/${this.repo}/issues`, { title: titre, body: corps });
    if (code === 410) throw new Error("Les issues sont désactivées sur ce dépôt : active-les (Settings › Features › Issues).");
    if (code !== 201) this.echec(code, texte, "création de l'issue");
    const o = JSON.parse(texte); return { numero: o.number, url: o.html_url };
  }
  async fermerIssue(numero) {
    if (!numero) return;
    await this.appel("PATCH", `${this.api}/repos/${this.repo}/issues/${numero}`, { state: "closed" }).catch(() => {});
  }
}

/** Lance la tâche Claude : par une issue GitHub (marche partout) ou par l'URL de la tâche. */
async function lancerClaude(r, dir, etape) {
  const texte = texteLancement(dir, etape);
  if (r.mode === "issue") {
    const i = await new GitHub(r).creerIssue(`[controle] ${etape} ${dir}`, texte);
    return { issue: i.numero, lien: i.url };
  }
  if (!/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]+\/fire$/.test(r.fireUrl))
    throw new Error("URL de la tâche invalide (elle doit finir par /fire).");
  let rep;
  try {
    rep = await fetch(r.fireUrl, {
      method: "POST",
      headers: { Authorization: "Bearer " + r.fireToken, "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01", "Content-Type": "application/json" },
      body: JSON.stringify({ text: texte }),
    });
  } catch {
    throw new Error("Le navigateur bloque l'appel direct à la tâche Claude. Dans les réglages, choisis le lancement « Issue GitHub ».");
  }
  const t = await rep.text();
  if (rep.status === 200) { try { return { lien: JSON.parse(t).claude_code_session_url || "" }; } catch { return { lien: "" }; } }
  let m = ""; try { m = JSON.parse(t).error.message; } catch {}
  throw new Error({ 401: "Jeton de la tâche refusé : régénère-le.", 404: "Tâche introuvable : vérifie l'URL.",
    429: "Trop de lancements dans l'heure, réessaie plus tard." }[rep.status] || `Erreur ${rep.status} au lancement : ${m}`);
}

// ====================================================================== Déroulé d'une séance
const enCours = new Set(); // séances surveillées en ce moment

async function envoyer(id, theme, consignes) {
  const r = Reglages.get();
  let s = await majSeance(id, (s) => ({ themeSaisi: theme.trim(), consignes: consignes.trim(), statut: "analyse",
    etape: "analyse", lance: false, erreur: "", erreurDistante: false, dir: s.dir || `seances/${slug(s.prenom || r.prenom)}/${s.id}` }));
  Ecran.aller(`#/seance/${id}`);
  await executer(id, async () => {
    const gh = new GitHub(r);
    const noms = s.photos.map((_, i) => `photo_${i + 1}.jpg`);
    for (let i = 0; i < s.photos.length; i++) {
      Ecran.progres(id, `Envoi des photos… ${i + 1} / ${s.photos.length}`);
      await gh.ecrireB64(`${s.dir}/${noms[i]}`, await blobB64(s.photos[i].blob), `photo ${s.dir}`);
    }
    const demande = { version: 1, enfant: slug(s.prenom || r.prenom), prenom: s.prenom || r.prenom, niveau: s.niveau, matiere: s.matiere, theme: s.themeSaisi,
      consignes: s.consignes, creee_le: new Date().toISOString(),
      photos: s.photos.map((p, i) => ({ fichier: noms[i], type: p.type })) };
    await gh.ecrireTexte(`${s.dir}/demande.json`, JSON.stringify(demande, null, 2), `demande ${s.dir}`);
    await lancerEtSurveiller(id, "analyse");
  });
}

async function lancerEtSurveiller(id, etape) {
  const r = Reglages.get(); const s = await DB.get(id);
  Ecran.progres(id, "Lancement de Claude…");
  const l = await lancerClaude(r, s.dir, etape);
  await majSeance(id, () => ({ etape, lance: true, lien: l.lien || "", issue: l.issue || 0, erreurDistante: false,
    statut: etape === "analyse" ? "analyse" : "generation", lanceLe: Date.now() }));
  await surveiller(id);
}

async function surveiller(id) {
  const debut = Date.now();
  while (Date.now() - debut < POLL_MAX_MS) {
    const s = await DB.get(id); if (!s) return;
    const gh = new GitHub(Reglages.get());
    const fichiers = await gh.lister(s.dir);
    if (fichiers.includes("statut.json")) {
      let st = {}; try { st = JSON.parse(await gh.lire(`${s.dir}/statut.json`) || "{}"); } catch {}
      if (st.etat !== "termine") {
        await majSeance(id, () => ({ statut: "erreur", erreur: st.message || "Claude n'a pas pu terminer.", erreurDistante: true }));
        return;
      }
      const docs = {};
      for (const d of DOCS.filter((x) => x.cle !== "correction")) docs[d.cle] = (await gh.lire(`${s.dir}/${d.fichier}`)) || "";
      if (!docs.exercices.trim()) throw new Error("Les exercices sont vides : réessaie.");
      let resume = null; try { resume = JSON.parse(await gh.lire(`${s.dir}/resume.json`) || "null"); } catch {}
      gh.fermerIssue(s.issue);
      await majSeance(id, (x) => ({ statut: "termine", docs, resume, theme: st.theme || x.theme })); // l'écran bascule sur les documents
      return;
    }
    if (s.statut === "analyse" && fichiers.includes("questions.json")) {
      let q = {}; try { q = JSON.parse(await gh.lire(`${s.dir}/questions.json`) || "{}"); } catch {}
      const questions = (Array.isArray(q.questions) ? q.questions : [])
        .filter((x) => x && String(x.question || "").trim())
        .map((x) => ({ question: String(x.question), hypothese: String(x.hypothese || ""),
          options: (Array.isArray(x.options) ? x.options : []).map(String).filter((o) => o.trim()).slice(0, 4) }));
      await majSeance(id, () => ({ theme: q.theme || "", hypotheses: q.hypotheses || "", questions,
        statut: questions.length ? "questions" : "generation" }));
      if (questions.length) { gh.fermerIssue(s.issue); return; }
    }
    const ecoule = Math.round((Date.now() - (s.lanceLe || debut)) / 1000);
    Ecran.progres(id, `Attente : ${Math.floor(ecoule / 60)}:${pad(ecoule % 60)}`);
    await sleep(POLL_MS); await attendreVisible();
  }
  await majSeance(id, () => ({ statut: "erreur", erreurDistante: false,
    erreur: "Toujours pas de réponse de Claude après 45 minutes. Réessaie plus tard : le travail a peut-être seulement pris du retard." }));
}

/** iPhone : une appli en arrière-plan est suspendue ; on reprend la surveillance au retour. */
function attendreVisible() {
  if (!document.hidden) return Promise.resolve();
  return new Promise((ok) => document.addEventListener("visibilitychange", function f() {
    if (!document.hidden) { document.removeEventListener("visibilitychange", f); ok(); } }));
}

/** Exécute une étape en gérant erreurs et doublons. */
async function executer(id, fn) {
  if (enCours.has(id)) return;
  enCours.add(id);
  try { await fn(); }
  catch (e) { await majSeance(id, () => ({ statut: "erreur", erreur: e.message || String(e) })); }
  finally { enCours.delete(id); }
}

async function envoyerReponses(id, reponses) {
  await majSeance(id, () => ({ reponses, statut: "generation", etape: "documents", lance: false, erreur: "" }));
  await executer(id, async () => {
    const s = await DB.get(id);
    await new GitHub(Reglages.get()).ecrireTexte(`${s.dir}/reponses.json`, JSON.stringify({ reponses }, null, 2), `reponses ${s.dir}`);
    await lancerEtSurveiller(id, "documents");
  });
}

async function reessayer(id) {
  const s = await DB.get(id); if (!s) return;
  const statut = s.etape === "documents" ? "generation" : "analyse";
  if (s.etape === "analyse" && !s.lance) return envoyer(id, s.themeSaisi || "", s.consignes || "");
  if (s.etape === "documents" && !s.lance) return envoyerReponses(id, s.reponses || []);
  await majSeance(id, () => ({ statut, erreur: "" }));
  await executer(id, async () => {
    if (s.erreurDistante) {
      await new GitHub(Reglages.get()).supprimer(`${s.dir}/statut.json`, `nouvel essai ${s.dir}`);
      await lancerEtSurveiller(id, s.etape);
    } else await surveiller(id);
  });
}

/** Reprend la surveillance des séances en cours (appli rouverte : Claude a continué). */
async function reprendre(id) {
  const s = await DB.get(id);
  if (s && s.correction && s.correction.statut === "attente" && s.correction.lance && !enCours.has("corr-" + id))
    executerCorrection(id, () => surveillerCorrection(id));
  if (s && ["analyse", "generation"].includes(s.statut) && !enCours.has(id)) {
    if (s.lance) executer(id, () => surveiller(id));
    else await majSeance(id, () => ({ statut: "erreur", erreur: "L'envoi a été interrompu (appli fermée ?)." }));
  }
}

// ====================================================================== Correction par Claude et auto-évaluation
const majCorr = (id, f) => majSeance(id, (x) => ({ correction: { ...(x.correction || {}), ...f(x.correction || {}) } }));

async function executerCorrection(id, fn) {
  const cle = "corr-" + id; if (enCours.has(cle)) return;
  enCours.add(cle);
  try { await fn(); }
  catch (e) { await majCorr(id, () => ({ statut: "erreur", erreur: e.message || String(e) })); }
  finally { enCours.delete(cle); }
}

/** Envoie les photos de la copie de l'élève puis lance l'étape « correction ». */
function envoyerCorrection(id, type, note) {
  return executerCorrection(id, async () => {
    await majCorr(id, () => ({ statut: "envoi", type, note, lance: false, erreur: "", erreurDistante: false }));
    const s = await DB.get(id); const gh = new GitHub(Reglages.get());
    const noms = (s.copie || []).map((_, i) => `photo_${i + 1}.jpg`);
    for (let i = 0; i < noms.length; i++) {
      Ecran.progres(id, `Envoi des photos… ${i + 1} / ${noms.length}`);
      await gh.ecrireB64(`${s.dir}/correction/${noms[i]}`, await blobB64(s.copie[i].blob), `correction ${s.dir}`);
    }
    await gh.ecrireTexte(`${s.dir}/correction/demande.json`, JSON.stringify({ type, note: note || "", photos: noms,
      envoyee_le: new Date().toISOString() }, null, 2), `correction ${s.dir}`);
    await gh.supprimer(`${s.dir}/statut_correction.json`, `nouvelle correction ${s.dir}`); // sinon l'ancien résultat serait repris
    await lancerCorrection(id);
  });
}

async function lancerCorrection(id) {
  const s = await DB.get(id);
  Ecran.progres(id, "Lancement de Claude…");
  const l = await lancerClaude(Reglages.get(), s.dir, "correction");
  await majCorr(id, () => ({ statut: "attente", lance: true, issue: l.issue || 0, lien: l.lien || "", lanceLe: Date.now(), erreurDistante: false }));
  await surveillerCorrection(id);
}

async function surveillerCorrection(id) {
  const debut = Date.now();
  while (Date.now() - debut < POLL_MAX_MS) {
    const s = await DB.get(id); if (!s) return;
    const gh = new GitHub(Reglages.get());
    if ((await gh.lister(s.dir)).includes("statut_correction.json")) {
      let st = {}; try { st = JSON.parse(await gh.lire(`${s.dir}/statut_correction.json`) || "{}"); } catch {}
      if (st.etat !== "termine") {
        await majCorr(id, () => ({ statut: "erreur", erreur: st.message || "Claude n'a pas pu corriger.", erreurDistante: true })); return;
      }
      const md = (await gh.lire(`${s.dir}/correction.md`)) || "";
      let resultat = null; try { resultat = JSON.parse(await gh.lire(`${s.dir}/resultat.json`) || "null"); } catch {}
      gh.fermerIssue(s.correction.issue);
      await majSeance(id, (x) => ({ docs: { ...x.docs, correction: md }, resultat, copie: [],
        correction: { ...x.correction, statut: "termine" } }));
      return;
    }
    const e = Math.round((Date.now() - (s.correction.lanceLe || debut)) / 1000);
    Ecran.progres(id, `Attente : ${Math.floor(e / 60)}:${pad(e % 60)}`);
    await sleep(POLL_MS); await attendreVisible();
  }
  await majCorr(id, () => ({ statut: "erreur", erreurDistante: false, erreur: "Pas de réponse de Claude après 45 minutes. Réessaie plus tard." }));
}

async function reessayerCorrection(id) {
  const s = await DB.get(id); const c = s.correction || {};
  if (!c.lance) return envoyerCorrection(id, c.type, c.note);
  await majCorr(id, () => ({ statut: "attente", erreur: "" }));
  executerCorrection(id, async () => {
    if (c.erreurDistante) {
      await new GitHub(Reglages.get()).supprimer(`${s.dir}/statut_correction.json`, `nouvel essai ${s.dir}`);
      await lancerCorrection(id);
    } else await surveillerCorrection(id);
  });
}

/** Auto-évaluation de l'élève, notion par notion (enregistrée aussi dans le dépôt pour le parent). */
function autoEvaluer(id) {
  return DB.get(id).then((s) => {
    const notions = (s.resume && Array.isArray(s.resume.notions) && s.resume.notions.length) ? s.resume.notions : ["L'ensemble de la leçon"];
    const avant = Object.fromEntries(((s.autoeval && s.autoeval.notions) || []).map((n) => [n.notion, n.etat]));
    modal(`<h3>Mon résultat</h3><p class="petit">Après avoir comparé avec le corrigé, indique pour chaque notion où tu en es.</p>
      ${notions.map((n, i) => `<div class="carte" style="padding:10px"><b>${esc(n)}</b>
        <div class="segment" data-n="${i}" style="margin-top:8px">${Object.entries(ETATS).map(([k, v]) =>
          `<button data-e="${k}" class="${(avant[n] || "") === k ? "actif" : ""}">${v}</button>`).join("")}</div></div>`).join("")}
      <label class="champ"><span>Ma note (facultatif, ex. 15/20)</span><input id="note" value="${esc((s.autoeval && s.autoeval.note) || "")}" autocomplete="off"></label>
      <p class="msg erreur-txt" id="err"></p>
      <div class="actions"><button class="btn sec" id="annuler">Annuler</button><button class="btn" id="ok">Enregistrer</button></div>`,
    (m, fermer) => {
      $$(".segment", m).forEach((g) => $$("button", g).forEach((b) => (b.onclick = () => $$("button", g).forEach((x) => x.classList.toggle("actif", x === b)))));
      $("#annuler", m).onclick = fermer;
      $("#ok", m).onclick = async () => {
        const res = notions.map((n, i) => ({ notion: n, etat: $(`[data-n="${i}"] .actif`, m)?.dataset.e }));
        if (res.some((x) => !x.etat)) { $("#err", m).textContent = "Choisis une réponse pour chaque notion."; return; }
        const d = new Date();
        const autoeval = { source: "eleve", date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, note: $("#note", m).value.trim(), notions: res };
        $("#ok", m).disabled = true; $("#err", m).textContent = "";
        try {
          await new GitHub(Reglages.get()).ecrireTexte(`${s.dir}/autoeval.json`, JSON.stringify(autoeval, null, 2), `autoeval ${s.dir}`);
          fermer(); await majSeance(id, () => ({ autoeval })); Ecran.afficher();
        } catch (e) { $("#err", m).textContent = "Pas enregistré : " + e.message; $("#ok", m).disabled = false; }
      };
    });
  });
}

/** Petit résumé du résultat d'une séance (badges), partagé avec le tableau de bord parent. */
function badgesResultat(res) {
  if (!res || !Array.isArray(res.notions)) return "";
  const n = (e) => res.notions.filter((x) => x.etat === e).length;
  return `<span class="badges">${res.note ? `<span class="badge note">${esc(res.note)}</span>` : ""}
    ${n("acquis") ? `<span class="badge ok">${n("acquis")} acquis</span>` : ""}${n("fragile") ? `<span class="badge moyen">${n("fragile")} fragile${n("fragile") > 1 ? "s" : ""}</span>` : ""}${n("a_revoir") ? `<span class="badge ko">${n("a_revoir")} à revoir</span>` : ""}</span>`;
}

// ====================================================================== Photos
async function preparerPhoto(fichier) {
  let source, w, h;
  try { source = await createImageBitmap(fichier); w = source.width; h = source.height; }
  catch {
    source = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = URL.createObjectURL(fichier); });
    w = source.naturalWidth; h = source.naturalHeight;
  }
  const k = Math.min(1, MAX_COTE / Math.max(w, h));
  const c = document.createElement("canvas"); c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.85));
}

// ====================================================================== Documents : Markdown → HTML sûr
function espaces(md) {
  return md.replace(/^\s*\[\[ESPACE:(\d{1,2})\]\]\s*$/gm, (_, n) =>
    `\n<div class="espace">${'<div class="ligne"></div>'.repeat(Math.max(1, Math.min(12, +n)))}</div>\n`);
}
/** Nettoie le HTML produit (les documents viennent de photos : on n'exécute rien qui en vienne). */
function nettoyer(html) {
  const t = document.createElement("template"); t.innerHTML = html;
  const interdits = new Set(["SCRIPT", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "BASE", "FORM", "INPUT", "BUTTON",
    "TEXTAREA", "SELECT", "STYLE", "FOREIGNOBJECT", "AUDIO", "VIDEO", "IMG", "IMAGE", "USE", "ANIMATE", "SET"]);
  const marche = (n) => {
    for (const el of [...n.children]) {
      if (interdits.has(el.tagName.toUpperCase())) { el.remove(); continue; }
      for (const a of [...el.attributes]) {
        const nom = a.name.toLowerCase(), v = a.value.trim().toLowerCase();
        if (nom.startsWith("on") || ["src", "srcset", "action", "formaction"].includes(nom)) el.removeAttribute(a.name);
        else if ((nom === "href" || nom === "xlink:href") && !v.startsWith("#")) el.removeAttribute(a.name);
        else if (nom === "style" && /url\s*\(|expression|@import/.test(v)) el.removeAttribute(a.name);
      }
      marche(el);
    }
  };
  marche(t.content);
  return t.innerHTML;
}
function rendreDoc(md, titre, sousTitre) {
  const corps = nettoyer(marked.parse(espaces(md || ""), { gfm: true, breaks: false }));
  return `<article class="doc"><header><div class="titre">${esc(titre)}</div><div class="sous">${esc(sousTitre)}</div></header>${corps}</article>`;
}
function nomFichier(s, d) {
  const date = new Date(s.creeLe); const j = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return [s.matiere, s.theme || s.themeSaisi || "Leçon", s.niveau, j, d.suffixe]
    .map((x) => String(x).replace(/[\\/:*?"<>|\n\r\t]/g, "").replace(/ /g, "-").slice(0, 60)).join("_");
}

// ====================================================================== Fenêtres modales
function modal(html, init) {
  const root = $("#modal-root");
  root.innerHTML = `<div class="modal-fond"><div class="modal">${html}</div></div>`;
  const fermer = () => { root.innerHTML = ""; };
  $(".modal-fond", root).addEventListener("click", (e) => { if (e.target.classList.contains("modal-fond")) fermer(); });
  init && init($(".modal", root), fermer);
  return fermer;
}
function demanderPin(titre) {
  return new Promise((ok) => {
    modal(`<h3>${esc(titre)}</h3><label class="champ"><span>Code PIN parent</span>
      <input type="password" inputmode="numeric" autocomplete="off" id="pin"></label>
      <div class="msg erreur-txt" id="pin-err"></div>
      <div class="actions"><button class="btn sec" id="annuler">Annuler</button><button class="btn" id="valider">Valider</button></div>`,
    (m, fermer) => {
      const pin = $("#pin", m); setTimeout(() => pin.focus(), 50);
      $("#annuler", m).onclick = () => { fermer(); ok(false); };
      const valider = async () => {
        if (await sha256(pin.value) === Reglages.get().pin) { fermer(); ok(true); }
        else { $("#pin-err", m).textContent = "Code incorrect"; pin.value = ""; }
      };
      $("#valider", m).onclick = valider; pin.onkeydown = (e) => { if (e.key === "Enter") valider(); };
    });
  });
}

// ====================================================================== Écrans
const Ecran = {
  seanceId: null,
  minuterie: null,
  aller(hash, remplacer = false) {
    if (remplacer) history.replaceState(null, "", hash); else history.pushState(null, "", hash);
    this.afficher();
  },
  progres(id, texte) { if (this.seanceId === id) { const p = $("#progres"); if (p) p.textContent = texte; } },
  rafraichir(s) {
    // Réafficher l'écran de la séance quand son état change (sauf pendant la saisie des réponses)
    const h = location.hash;
    if (h.startsWith("#/seance/") && !(s.statut === "questions" && $("#questions"))) this.afficher();
    if (h.startsWith("#/photos/") || h.startsWith("#/correction/")) this.afficher();
  },
  async afficher() {
    clearInterval(this.minuterie); this.seanceId = null; $("#modal-root").innerHTML = "";
    const [, ecran, id, extra, extra2] = (location.hash || "#/").split("/");
    const app = $("#app");
    try {
      if (ecran === "photos") return await ecranPhotos(app, id);
      if (ecran === "correction") return await ecranCorrection(app, id);
      if (ecran === "matieres") return await ecranAccueil(app, true);
      if (ecran === "enfant") return await ecranEnfant(app, decodeURIComponent(id));
      if (ecran === "distant") return await ecranDistant(app, id, extra, +extra2 || 0);
      if (ecran === "parent" || (!ecran && Reglages.parent())) return await ecranParent(app);
      if (ecran === "seance") return await ecranSeance(app, id);
      if (ecran === "docs") return await ecranDocs(app, id, +extra || 0);
      if (ecran === "reglages") return await ecranReglages(app);
      return await ecranAccueil(app);
    } catch (e) {
      app.innerHTML = `<main><div class="alerte">Erreur : ${esc(e.message)}</div><button class="btn" onclick="location.hash='#/'">Accueil</button></main>`;
    }
  },
};

function barre(titre, { retour = "#/", bleue = false, actions = "" } = {}) {
  return `<div class="barre ${bleue ? "bleue" : ""}">${retour ? `<button class="icone" data-retour="${retour}" aria-label="Retour">←</button>` : ""}
    <h1>${titre}</h1>${actions}</div>`;
}
function brancherRetour(root) {
  $$("[data-retour]", root).forEach((b) => (b.onclick = () => Ecran.aller(b.dataset.retour)));
}

// ---------- Accueil
async function ecranAccueil(app, depuisParent = false) {
  const r = Reglages.get(); const seances = await DB.all();
  const parent = Reglages.parent(r);
  const etat = { termine: "", erreur: "⚠️ erreur", photos: "photos non envoyées", questions: "questions en attente" };
  app.innerHTML = barre(parent ? "Nouvelle séance" : "Contrôle des connaissances", { retour: parent ? "#/parent" : null, bleue: !parent,
    actions: `<button class="icone" id="reglages" aria-label="Réglages">⚙️</button>` }) + `<main>
    ${Reglages.ok(r) ? "" : `<div class="alerte" id="config">⚠️ Demande à un parent de terminer les réglages (dépôt GitHub) avant de commencer.</div>`}
    <h2>Choisis la matière${parent ? "" : ` (${esc(r.niveau)})`}</h2>
    <div class="grille">${MATIERES.map(([n, e]) => `<button class="matiere" data-m="${esc(n)}"><span class="emoji">${e}</span><span class="nom">${esc(n)}</span></button>`).join("")}</div>
    ${seances.length ? `<h2>Séances précédentes</h2>` + seances.map((s) => `
      <div class="ligne-seance" data-id="${s.id}"><span style="font-size:24px">${emoji(s.matiere)}</span>
        <div class="t"><b>${esc([s.matiere, s.theme || s.themeSaisi].filter(Boolean).join(" – "))}</b>
        <span class="petit">${dateFr(s.creeLe, true)} · ${parent && s.prenom ? esc(s.prenom) + " · " : ""}${esc(s.niveau)}${etat[s.statut] === undefined ? " · en cours" : etat[s.statut] ? " · " + etat[s.statut] : ""}</span></div>
        <button class="icone" data-suppr="${s.id}" aria-label="Supprimer">🗑️</button></div>`).join("") : ""}
  </main>`;
  brancherRetour(app);
  $("#reglages").onclick = () => Ecran.aller("#/reglages");
  $("#config")?.addEventListener("click", () => Ecran.aller("#/reglages"));
  const creer = async (matiere, enfant) => {
    const id = nouvelId();
    await DB.put({ id, creeLe: Date.now(), matiere, prenom: enfant.prenom, niveau: enfant.niveau, photos: [], statut: "photos", etape: "analyse" });
    Ecran.aller(`#/photos/${id}`);
  };
  $$(".matiere").forEach((b) => (b.onclick = () => {
    const enfants = Reglages.enfants(r);
    if (enfants.length < 2) return creer(b.dataset.m, enfants[0]);
    modal(`<h3>Pour qui ?</h3><p class="petit">${esc(b.dataset.m)}</p><div class="puces">${enfants.map((e, i) =>
      `<button class="puce" data-i="${i}">${esc(e.prenom)} (${esc(e.niveau)})</button>`).join("")}</div>
      <div class="actions"><button class="btn sec" id="annuler">Annuler</button></div>`, (m, fermer) => {
      $("#annuler", m).onclick = fermer;
      $$("[data-i]", m).forEach((x) => (x.onclick = () => { fermer(); creer(b.dataset.m, enfants[+x.dataset.i]); }));
    });
  }));
  $$(".ligne-seance").forEach((l) => (l.onclick = async (e) => {
    if (e.target.closest("[data-suppr]")) return;
    const s = await DB.get(l.dataset.id);
    Ecran.aller(s.statut === "termine" ? `#/docs/${s.id}/0` : s.statut === "photos" ? `#/photos/${s.id}` : `#/seance/${s.id}`);
  }));
  $$("[data-suppr]").forEach((b) => (b.onclick = () => modal(`<h3>Supprimer la séance ?</h3><p>Les photos et documents enregistrés sur cet appareil seront effacés.</p>
    <div class="actions"><button class="btn sec" id="non">Annuler</button><button class="btn" id="oui">Supprimer</button></div>`,
    (m, fermer) => { $("#non", m).onclick = fermer; $("#oui", m).onclick = async () => { await DB.del(b.dataset.suppr); fermer(); Ecran.afficher(); }; })));
}

// ---------- Photos
async function ecranPhotos(app, id) {
  const s = await DB.get(id); if (!s) return Ecran.aller("#/", true);
  Ecran.seanceId = id;
  let type = sessionStorage.getItem("cc.type") || "cours";
  const urls = s.photos.map((p) => URL.createObjectURL(p.blob));
  app.innerHTML = barre(`${emoji(s.matiere)} ${esc(s.matiere)}`, { retour: "#/" }) + `<main>
    <div class="segment" id="type"><button data-t="cours" class="${type === "cours" ? "actif" : ""}">Cours</button>
      <button data-t="controle" class="${type === "controle" ? "actif" : ""}">Ancien contrôle</button></div>
    <p class="petit">Photographie chaque page en entier, bien à plat et éclairée.</p>
    <div class="gros-boutons">
      <label><span>📷</span>Prendre une photo<input type="file" accept="image/*" capture="environment" id="camera"></label>
      <label class="sec"><span>🖼️</span>Depuis la galerie<input type="file" accept="image/*" multiple id="galerie"></label>
    </div>
    <div class="photos">${s.photos.map((p, i) => `<div class="photo ${p.type === "controle" ? "controle" : ""}">
      <img src="${urls[i]}" alt="Photo ${i + 1}"><button class="x" data-i="${i}" aria-label="Retirer">×</button>
      ${p.type === "controle" ? '<div class="tag">contrôle</div>' : ""}</div>`).join("")}</div>
    <div id="ajout" class="petit"></div>
    <button class="btn large" id="envoyer" ${s.photos.length ? "" : "disabled"}>Envoyer à Claude (${s.photos.length} photo${s.photos.length > 1 ? "s" : ""})</button>
  </main>`;
  brancherRetour(app);
  // Quitter sans avoir envoyé : la séance vide est supprimée
  $("[data-retour]").onclick = async () => { const x = await DB.get(id); if (x && !x.photos.length) await DB.del(id); Ecran.aller("#/"); };
  $$("#type button").forEach((b) => (b.onclick = () => {
    type = b.dataset.t; sessionStorage.setItem("cc.type", type);
    $$("#type button").forEach((x) => x.classList.toggle("actif", x === b));
  }));
  const ajouter = async (fichiers) => {
    if (!fichiers.length) return;
    $("#ajout").textContent = "Préparation des photos…";
    const nouvelles = [];
    for (const f of fichiers) { try { nouvelles.push({ blob: await preparerPhoto(f), type }); } catch {} }
    await majSeance(id, (x) => ({ photos: [...x.photos, ...nouvelles] }));
  };
  $("#camera").onchange = (e) => ajouter([...e.target.files]);
  $("#galerie").onchange = (e) => ajouter([...e.target.files]);
  $$(".x").forEach((b) => (b.onclick = () => majSeance(id, (x) => ({ photos: x.photos.filter((_, i) => i !== +b.dataset.i) }))));
  $("#envoyer").onclick = () => {
    if (!Reglages.ok()) return modal(`<h3>Réglages incomplets</h3><p>Il faut d'abord régler le dépôt GitHub (roue dentée).</p>
      <div class="actions"><button class="btn" id="ok">OK</button></div>`, (m, f) => ($("#ok", m).onclick = f));
    modal(`<h3>Envoyer à Claude</h3><p class="petit">Facultatif : aide Claude à mieux cibler les exercices.</p>
      <label class="champ"><span>Thème de la leçon</span><input id="theme" autocomplete="off"></label>
      <label class="champ"><span>Consignes du professeur</span><textarea id="consignes"></textarea></label>
      <div class="actions"><button class="btn sec" id="annuler">Annuler</button><button class="btn" id="go">Envoyer</button></div>`,
    (m, fermer) => {
      $("#annuler", m).onclick = fermer;
      $("#go", m).onclick = () => { const t = $("#theme", m).value, c = $("#consignes", m).value; fermer(); envoyer(id, t, c); };
    });
  };
}

// ---------- Traitement / questions
async function ecranSeance(app, id) {
  const s = await DB.get(id); if (!s) return Ecran.aller("#/", true);
  if (s.statut === "termine") return Ecran.aller(`#/docs/${id}/0`, true);
  Ecran.seanceId = id;
  const titre = `${emoji(s.matiere)} ${esc(s.theme || s.matiere)}`;
  let corps;
  void titre;
  if (s.statut === "questions") {
    corps = `<div id="questions"><h2 style="font-size:20px;color:inherit">Claude a quelques questions</h2>
      ${s.hypotheses ? `<div class="carte" style="background:var(--bleu-clair);border:0">${esc(s.hypotheses)}</div>` : ""}
      ${s.questions.map((q, i) => `<div class="carte" data-q="${i}"><b>${i + 1}. ${esc(q.question)}</b>
        <div class="puces">${q.options.map((o, j) => `<button class="puce ${j === 0 ? "actif" : ""}" data-o="${esc(o)}">${esc(o)}</button>`).join("")}</div>
        <label class="champ" style="margin:0"><span>Autre réponse</span><input class="autre" autocomplete="off"></label></div>`).join("")}
      <button class="btn large" id="valider">Valider et créer les documents</button></div>`;
  } else if (s.statut === "erreur") {
    corps = `<div class="attente"><div style="font-size:48px">😕</div><p class="msg">${esc(s.erreur)}</p>
      <button class="btn" id="reessayer">Réessayer</button><p><button class="btn sec" data-retour="#/">Retour à l'accueil</button></p>
      ${s.lien ? `<p class="petit">Pour le parent : <a href="${esc(s.lien)}" target="_blank" rel="noopener">voir le lancement</a></p>` : ""}</div>`;
  } else {
    const [t, d] = !s.lance && s.statut === "analyse" ? ["Envoi des photos…", "Préparation"]
      : s.statut === "generation" ? ["Claude prépare tes documents…", "Cours, fiche de révision, exercices et corrigé. Cela prend souvent 5 à 10 minutes."]
      : [`Claude lit tes ${s.photos.length} photo(s)…`, "Cela prend souvent 3 à 8 minutes. Il va peut-être te poser quelques questions."];
    corps = `<div class="attente"><div class="roue"></div><h2 style="color:inherit">${t}</h2><p>${d}</p>
      <p class="petit" id="progres"></p>
      ${s.lance ? `<p class="petit">Tu peux fermer l'appli : Claude continue à travailler et tout sera là quand tu reviendras.</p>` : ""}
      ${s.hypotheses && s.statut === "generation" ? `<p class="petit">« ${esc(s.hypotheses)} »</p>` : ""}</div>`;
  }
  app.innerHTML = barre(titre, { retour: "#/" }) + `<main>${corps}</main>`;
  brancherRetour(app);
  if (s.statut === "questions") {
    $$("[data-q]").forEach((carte) => {
      $$(".puce", carte).forEach((p) => (p.onclick = () => { $$(".puce", carte).forEach((x) => x.classList.toggle("actif", x === p)); $(".autre", carte).value = ""; }));
      $(".autre", carte).oninput = (e) => $$(".puce", carte).forEach((x) => x.classList.toggle("actif", !e.target.value && x === $$(".puce", carte)[0]));
    });
    $("#valider").onclick = () => {
      const reponses = s.questions.map((q, i) => {
        const c = $(`[data-q="${i}"]`); const autre = $(".autre", c).value.trim();
        return { question: q.question, reponse: autre || $(".puce.actif", c)?.dataset.o || q.hypothese };
      });
      envoyerReponses(id, reponses);
    };
  }
  $("#reessayer")?.addEventListener("click", () => reessayer(id));
  reprendre(id);
}

// ---------- Documents
async function ecranDocs(app, id, onglet) {
  const s = await DB.get(id); if (!s || !s.docs) return Ecran.aller("#/", true);
  Ecran.seanceId = id;
  const r = Reglages.get();
  const dispo = DOCS.filter((d) => (s.docs[d.cle] || "").trim());
  const d = dispo[Math.min(onglet, dispo.length - 1)];
  if (d.cle === "exercices" && !s.exosOuvertsLe) await majSeance(id, () => ({ exosOuvertsLe: Date.now() }));
  const s2 = await DB.get(id);
  const ouvertLe = s2.exosOuvertsLe ? s2.exosOuvertsLe + (+r.delai || 0) * 60000 : Infinity;
  const corrigeOuvert = () => s2.corrigeDebloque || +r.delai === 0 || Date.now() >= ouvertLe;
  const verrouille = d.cle === "corrige" && !corrigeOuvert();

  app.innerHTML = barre(`${emoji(s.matiere)} ${esc(s.theme || s.matiere)}`, { retour: "#/",
    actions: `<button class="icone" id="partager" aria-label="Partager" ${verrouille ? "disabled" : ""}>📤</button>
      <button class="icone" id="pdf" aria-label="Imprimer ou enregistrer en PDF" ${verrouille ? "disabled" : ""}>🖨️</button>` }) +
    `<nav class="onglets">${dispo.map((x, i) => `<button class="${x === d ? "actif" : ""}" data-i="${i}">${x.cle === "corrige" && !corrigeOuvert() ? "🔒 " : ""}${x.nom}</button>`).join("")}</nav>
    <main id="contenu"></main>`;
  brancherRetour(app);
  $$(".onglets button").forEach((b) => (b.onclick = () => Ecran.aller(`#/docs/${id}/${b.dataset.i}`, true)));
  $(".onglets .actif")?.scrollIntoView({ inline: "center", block: "nearest" });

  const contenu = $("#contenu");
  if (verrouille) {
    const rendreVerrou = () => {
      if (corrigeOuvert()) return Ecran.afficher();
      const reste = Math.max(0, Math.round((ouvertLe - Date.now()) / 1000));
      contenu.innerHTML = `<div class="verrou"><div class="grand">🔒</div>${!s2.exosOuvertsLe
        ? `<h2 style="color:inherit">Fais d'abord les exercices !</h2><p>Le corrigé s'ouvrira ${+r.delai} minutes après la première ouverture des exercices.</p>
           <button class="btn" id="aux-exos">Aller aux exercices</button>`
        : `<p>Corrigé disponible dans</p><div class="compte">${Math.floor(reste / 60)}:${pad(reste % 60)}</div><p>Prends ton temps pour bien répondre.</p>`}
        ${r.pin ? `<p><button class="btn sec" id="parent">Déverrouiller (parent)</button></p>` : ""}</div>`;
      $("#aux-exos")?.addEventListener("click", () => Ecran.aller(`#/docs/${id}/${dispo.findIndex((x) => x.cle === "exercices")}`, true));
      $("#parent")?.addEventListener("click", async () => {
        if (await demanderPin("Déverrouiller le corrigé")) { await majSeance(id, () => ({ corrigeDebloque: true })); Ecran.afficher(); }
      });
    };
    rendreVerrou();
    if (s2.exosOuvertsLe) Ecran.minuterie = setInterval(() => { const c = $(".compte"); if (!c || corrigeOuvert()) return Ecran.afficher();
      const reste = Math.max(0, Math.round((ouvertLe - Date.now()) / 1000)); c.textContent = `${Math.floor(reste / 60)}:${pad(reste % 60)}`; }, 1000);
  } else {
    contenu.innerHTML = rendreDoc(s.docs[d.cle], `${d.nom} – ${[s.matiere, s.theme].filter(Boolean).join(" – ")}`, `${s.niveau} · ${dateFr(s.creeLe)}`);
    if (d.cle === "corrige" || d.cle === "correction") {
      const c = s2.correction || {};
      contenu.insertAdjacentHTML("beforeend", `<div class="carte pas-imprime" style="margin-top:16px">
        <h2 style="margin-top:0">Et maintenant ?</h2>
        ${s2.resultat ? `<p><b>Correction de Claude</b> ${badgesResultat(s2.resultat)}</p>` : ""}
        ${s2.autoeval ? `<p><b>Mon auto-évaluation</b> ${badgesResultat(s2.autoeval)}</p>` : ""}
        <div class="rangee"><button class="btn" id="mon-resultat">${s2.autoeval ? "Modifier mon résultat" : "Mon résultat"}</button>
        <button class="btn ambre" id="faire-corriger">${["envoi", "attente"].includes(c.statut) ? "Correction en cours…" : s2.resultat ? "Nouvelle correction" : "Faire corriger par Claude"}</button></div>
        <p class="petit">Photographie ta copie (exercices ou interro en classe) : Claude t'explique tes erreurs et prépare des exercices de rattrapage.</p></div>`);
      $("#mon-resultat").onclick = () => autoEvaluer(id);
      $("#faire-corriger").onclick = () => { if (s2.resultat && !["envoi", "attente"].includes(c.statut)) sessionStorage.setItem("cc.nouvelle-corr", "1"); Ecran.aller(`#/correction/${id}`); };
    }
  }
  $("#partager").onclick = async () => {
    const css = await fetch("style.css").then((x) => x.text()).catch(() => "");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${esc(nomFichier(s, d))}</title><style>${css}</style></head><body>${$("#contenu").innerHTML}</body></html>`;
    const fichier = new File([html], nomFichier(s, d) + ".html", { type: "text/html" });
    if (navigator.canShare && navigator.canShare({ files: [fichier] })) {
      try { await navigator.share({ files: [fichier], title: nomFichier(s, d) }); } catch {}
    } else {
      const a = document.createElement("a"); a.href = URL.createObjectURL(fichier); a.download = fichier.name; a.click();
    }
  };
  $("#pdf").onclick = () => {
    const ancien = document.title; document.title = nomFichier(s, d); // nom proposé pour le PDF
    window.print(); setTimeout(() => (document.title = ancien), 1000);
  };
}

// ---------- Correction : photos de la copie
async function ecranCorrection(app, id) {
  const s = await DB.get(id); if (!s) return Ecran.aller("#/", true);
  Ecran.seanceId = id;
  const c = s.correction || {};
  const retour = `#/docs/${id}/${DOCS.filter((d) => (s.docs[d.cle] || "").trim()).findIndex((d) => d.cle === "corrige")}`;
  if (c.statut === "termine" && s.docs.correction && !sessionStorage.getItem("cc.nouvelle-corr")) {
    const i = DOCS.filter((d) => (s.docs[d.cle] || "").trim()).findIndex((d) => d.cle === "correction");
    return Ecran.aller(`#/docs/${id}/${i}`, true);
  }
  let corps;
  if (["envoi", "attente"].includes(c.statut)) {
    corps = `<div class="attente"><div class="roue"></div><h2 style="color:inherit">${c.statut === "envoi" ? "Envoi de ta copie…" : "Claude corrige ta copie…"}</h2>
      <p>Cela prend souvent 3 à 8 minutes.</p><p class="petit" id="progres"></p>
      ${c.lance ? `<p class="petit">Tu peux fermer l'appli : la correction t'attendra ici.</p>` : ""}</div>`;
  } else if (c.statut === "erreur") {
    corps = `<div class="attente"><div style="font-size:48px">😕</div><p class="msg">${esc(c.erreur)}</p>
      <button class="btn" id="reessayer">Réessayer</button><p><button class="btn sec" data-retour="${retour}">Retour</button></p></div>`;
  } else {
    const type = sessionStorage.getItem("cc.corr-type") || "exercices";
    const copie = s.copie || []; const urls = copie.map((p) => URL.createObjectURL(p.blob));
    corps = `<h2 style="color:inherit;font-size:20px">Faire corriger par Claude</h2>
      <div class="segment" id="type"><button data-t="exercices" class="${type === "exercices" ? "actif" : ""}">Exercices de l'appli</button>
        <button data-t="interro" class="${type === "interro" ? "actif" : ""}">Interro en classe</button></div>
      <p class="petit">${type === "interro" ? "Photographie le sujet et ta copie corrigée par le professeur." : "Photographie toutes les pages où tu as répondu aux exercices."}</p>
      <div class="gros-boutons">
        <label><span>📷</span>Prendre une photo<input type="file" accept="image/*" capture="environment" id="camera"></label>
        <label class="sec"><span>🖼️</span>Depuis la galerie<input type="file" accept="image/*" multiple id="galerie"></label></div>
      <div class="photos">${copie.map((p, i) => `<div class="photo"><img src="${urls[i]}" alt="Copie ${i + 1}"><button class="x" data-i="${i}" aria-label="Retirer">×</button></div>`).join("")}</div>
      <label class="champ"><span>Ma note si je l'ai (facultatif, ex. 14/20)</span><input id="note" autocomplete="off" value="${esc(c.note || "")}"></label>
      <p class="petit" id="ajout"></p>
      <button class="btn large ambre" id="envoyer" ${copie.length ? "" : "disabled"}>Envoyer ma copie à Claude (${copie.length})</button>`;
  }
  app.innerHTML = barre(`${emoji(s.matiere)} Correction`, { retour }) + `<main>${corps}</main>`;
  brancherRetour(app);
  sessionStorage.removeItem("cc.nouvelle-corr");
  $("#reessayer")?.addEventListener("click", () => reessayerCorrection(id));
  $$("#type button").forEach((b) => (b.onclick = () => { sessionStorage.setItem("cc.corr-type", b.dataset.t); sessionStorage.setItem("cc.nouvelle-corr", "1"); Ecran.afficher(); }));
  const ajouter = async (fichiers) => {
    if (!fichiers.length) return;
    $("#ajout").textContent = "Préparation des photos…"; sessionStorage.setItem("cc.nouvelle-corr", "1");
    const n = []; for (const f of fichiers) { try { n.push({ blob: await preparerPhoto(f) }); } catch {} }
    await majSeance(id, (x) => ({ copie: [...(x.copie || []), ...n] }));
  };
  $("#camera")?.addEventListener("change", (e) => ajouter([...e.target.files]));
  $("#galerie")?.addEventListener("change", (e) => ajouter([...e.target.files]));
  $$(".x").forEach((b) => (b.onclick = () => { sessionStorage.setItem("cc.nouvelle-corr", "1"); majSeance(id, (x) => ({ copie: x.copie.filter((_, i) => i !== +b.dataset.i) })); }));
  $("#envoyer")?.addEventListener("click", () => {
    const type = sessionStorage.getItem("cc.corr-type") || "exercices";
    envoyerCorrection(id, type, $("#note").value.trim());
  });
  reprendre(id);
}

// ---------- Réglages
async function ecranReglages(app) {
  let r = Reglages.get();
  if (r.pin && !(await demanderPin("Réglages protégés"))) return Ecran.aller("#/", true);
  const champ = (id, label, val, attrs = "") => `<label class="champ"><span>${label}</span><input id="${id}" value="${esc(val)}" autocomplete="off" ${attrs}></label>`;
  const secret = (id, label, val) => `<label class="champ"><span>${label}${val ? ` — enregistré : ${esc(masque(val))}` : ""}</span>
    <input id="${id}" type="password" autocomplete="off" placeholder="${val ? "Laisser vide pour garder l'actuel" : ""}"></label>`;
  const ligneEnfant = (e = { prenom: "", niveau: "6e" }) => `<div class="rangee ligne-enfant" style="margin-bottom:8px">
    <input class="e-prenom" value="${esc(e.prenom)}" placeholder="Prénom" autocomplete="off" style="flex:1;min-width:0;border:1px solid var(--bord);border-radius:10px;padding:10px">
    <select class="e-niveau" style="border:1px solid var(--bord);border-radius:10px;padding:10px;background:#fff">${NIVEAUX.map((n) => `<option ${n === e.niveau ? "selected" : ""}>${n}</option>`).join("")}</select>
    <button class="icone e-suppr" aria-label="Retirer">✕</button></div>`;
  app.innerHTML = barre("Réglages", { retour: "#/" }) + `<main>
    <h2>Cet appareil</h2>
    <div class="segment" id="profil"><button data-p="enfant" class="${r.profil !== "parent" ? "actif" : ""}">Téléphone d'un enfant</button>
      <button data-p="parent" class="${r.profil === "parent" ? "actif" : ""}">Téléphone parent</button></div>
    <p class="petit">Le mode parent ajoute le tableau de bord de chaque enfant et permet de lancer une séance pour l'un d'eux.</p>
    <div id="bloc-enfant" style="${r.profil === "parent" ? "display:none" : ""}">
      <h2>Élève</h2>
      ${champ("prenom", "Prénom", r.prenom)}<p class="petit" id="dossier"></p>
      <div class="segment" id="niveau">${NIVEAUX.map((n) => `<button data-n="${n}" class="${n === r.niveau ? "actif" : ""}">${n}</button>`).join("")}</div>
    </div>
    <div id="bloc-parent" style="${r.profil === "parent" ? "" : "display:none"}">
      <h2>Enfants</h2>
      <p class="petit">Même prénom que sur leur téléphone (il donne leur dossier dans le dépôt).</p>
      <div id="liste-enfants">${(r.enfants && r.enfants.length ? r.enfants : [{ prenom: "", niveau: "6e" }]).map(ligneEnfant).join("")}</div>
      <button class="btn sec" id="ajout-enfant">+ Ajouter un enfant</button>
    </div>
    <h2>Dépôt GitHub (boîte aux lettres)</h2>
    ${champ("repo", "Dépôt (propriétaire/nom)", r.repo, 'placeholder="pierre-henri/controle-donnees" autocapitalize="off"')}
    ${champ("branche", "Branche", r.branche, 'autocapitalize="off"')}
    ${secret("ghToken", "Jeton GitHub (github_pat_…)", r.ghToken)}
    <div class="rangee"><button class="btn sec" id="verifier">Vérifier le dépôt</button></div><p class="msg" id="msg-depot"></p>
    <h2>Lancement de Claude</h2>
    <label class="champ"><span>Mode</span><select id="mode">
      <option value="issue" ${r.mode === "issue" ? "selected" : ""}>Issue GitHub (recommandé, marche partout)</option>
      <option value="fire" ${r.mode === "fire" ? "selected" : ""}>URL de la tâche (…/fire)</option></select></label>
    <div id="bloc-fire" style="${r.mode === "fire" ? "" : "display:none"}">
      ${champ("fireUrl", "URL de déclenchement (…/fire)", r.fireUrl, 'autocapitalize="off"')}
      ${secret("fireToken", "Jeton de la tâche (sk-ant-oat01-…)", r.fireToken)}</div>
    <div class="rangee"><button class="btn sec" id="test">Test complet</button></div>
    <p class="petit">Le test lance vraiment Claude (une petite exécution sur ton abonnement) et vérifie toute la chaîne.</p>
    <p class="msg" id="msg-test"></p>
    <h2>Corrigé et contrôle parental</h2>
    ${champ("delai", "Délai avant le corrigé (minutes, 0 = tout de suite)", r.delai, 'inputmode="numeric"')}
    <label class="champ"><span>${r.pin ? "Nouveau PIN parent (vide = inchangé)" : "PIN parent (conseillé)"}</span>
      <input id="pin" type="password" inputmode="numeric" autocomplete="off"></label>
    ${r.pin ? `<button class="btn sec" id="sans-pin">Retirer le PIN</button>` : ""}
    <p class="petit">Le PIN protège ces réglages et permet d'ouvrir le corrigé avant la fin du délai.</p>
    <h2>Instructions données à Claude</h2>
    <p class="petit">Elles sont dans le dépôt (INSTRUCTIONS.md) : les modifier ici les change pour tous les appareils.</p>
    <div id="bloc-instr"><button class="btn sec" id="charger">Charger les instructions</button></div><p class="msg" id="msg-instr"></p>
    <h2>Configurer un autre appareil</h2>
    <p class="petit">Copie un lien qui contient la connexion au dépôt (jetons compris) : ouvre-le sur le téléphone de l'enfant, puis saisis son prénom et son niveau.
      Ne l'envoie que par un moyen sûr et efface le message ensuite.</p>
    <button class="btn sec" id="lien">Copier le lien de configuration</button><p class="msg" id="msg-lien"></p>
    <hr><button class="btn large" id="enregistrer">Enregistrer</button>
    <p class="petit" style="text-align:center">Version web 1.1</p></main>`;
  brancherRetour(app);
  let niveau = r.niveau;
  const majDossier = () => ($("#dossier").textContent = `Dossier dans le dépôt : seances/${slug($("#prenom").value)}/`);
  majDossier(); $("#prenom").oninput = majDossier;
  let profil = r.profil === "parent" ? "parent" : "enfant";
  $$("#profil button").forEach((b) => (b.onclick = () => {
    profil = b.dataset.p; $$("#profil button").forEach((x) => x.classList.toggle("actif", x === b));
    $("#bloc-enfant").style.display = profil === "parent" ? "none" : ""; $("#bloc-parent").style.display = profil === "parent" ? "" : "none";
  }));
  const brancherEnfants = () => $$(".e-suppr").forEach((b) => (b.onclick = () => b.closest(".ligne-enfant").remove()));
  brancherEnfants();
  $("#ajout-enfant").onclick = () => { $("#liste-enfants").insertAdjacentHTML("beforeend", ligneEnfant()); brancherEnfants(); };
  $$("#niveau button").forEach((b) => (b.onclick = () => { niveau = b.dataset.n; $$("#niveau button").forEach((x) => x.classList.toggle("actif", x === b)); }));
  $("#mode").onchange = (e) => ($("#bloc-fire").style.display = e.target.value === "fire" ? "" : "none");
  const lire = async () => {
    const enfants = $$(".ligne-enfant").map((l) => ({ prenom: $(".e-prenom", l).value.trim(), niveau: $(".e-niveau", l).value })).filter((e) => e.prenom);
    const n = { ...Reglages.get(), profil, enfants, prenom: $("#prenom").value.trim(), niveau, repo: $("#repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, ""),
      branche: $("#branche").value.trim() || "main", mode: $("#mode").value, fireUrl: $("#fireUrl").value.trim(),
      delai: Math.max(0, Math.min(240, parseInt($("#delai").value, 10) || 0)) };
    if ($("#ghToken").value.trim()) n.ghToken = $("#ghToken").value.trim();
    if ($("#fireToken").value.trim()) n.fireToken = $("#fireToken").value.trim();
    if ($("#pin").value.trim()) n.pin = await sha256($("#pin").value.trim());
    Reglages.set(n); return n;
  };
  $("#sans-pin")?.addEventListener("click", () => { Reglages.set({ ...Reglages.get(), pin: "" }); $("#sans-pin").textContent = "PIN retiré"; });
  $("#verifier").onclick = async () => {
    const m = $("#msg-depot"); m.textContent = "Vérification…";
    try {
      const n = await lire(); const gh = new GitHub(n); const v = await gh.verifier();
      const regles = await gh.lire("CLAUDE.md");
      m.textContent = `✅ Dépôt ${v.nom} accessible en écriture${v.prive ? " (privé)" : " — ⚠️ il est PUBLIC, rends-le privé"}.`
        + (regles ? "" : "\n⚠️ CLAUDE.md absent : copie le modèle de dépôt.") + (v.issues ? "" : "\n⚠️ Les issues sont désactivées.");
    } catch (e) { m.textContent = "❌ " + e.message; }
  };
  $("#test").onclick = async () => {
    const m = $("#msg-test"); const b = $("#test"); b.disabled = true; m.textContent = "Lancement…";
    try {
      const n = await lire(); const id = nouvelId();
      const l = await lancerClaude(n, `seances/test/${id}`, "test");
      const debut = Date.now();
      while (Date.now() - debut < 20 * 60000) {
        m.textContent = `Attente de Claude… ${Math.floor((Date.now() - debut) / 60000)} min (2 à 8 min en général)\n${l.lien || ""}`;
        await sleep(POLL_MS);
        if ((await new GitHub(n).lister("tests")).some((f) => f.startsWith(id))) {
          if (l.issue) new GitHub(n).fermerIssue(l.issue);
          m.textContent = "✅ Tout fonctionne : Claude a été lancé et a écrit dans le dépôt."; b.disabled = false; return;
        }
        if (!document.body.contains(m)) return;
      }
      m.textContent = `❌ Pas de réponse après 20 min. Ouvre le lien pour voir ce qui bloque.\n${l.lien || ""}`;
    } catch (e) { m.textContent = "❌ " + e.message; }
    b.disabled = false;
  };
  $("#charger").onclick = async () => {
    const m = $("#msg-instr"); m.textContent = "Chargement…";
    try {
      const n = await lire(); const t = await new GitHub(n).lire("INSTRUCTIONS.md");
      if (t === null) { m.textContent = "INSTRUCTIONS.md absent du dépôt : copie le modèle de dépôt."; return; }
      $("#bloc-instr").innerHTML = `<label class="champ"><textarea class="instr" id="instr"></textarea></label>
        <button class="btn" id="sauver-instr">Enregistrer dans le dépôt</button>`;
      $("#instr").value = t; m.textContent = "";
      $("#sauver-instr").onclick = async () => {
        m.textContent = "Enregistrement…";
        try { await new GitHub(Reglages.get()).ecrireTexte("INSTRUCTIONS.md", $("#instr").value, "Instructions modifiées depuis l'application"); m.textContent = "✅ Instructions enregistrées dans le dépôt."; }
        catch (e) { m.textContent = "❌ " + e.message; }
      };
    } catch (e) { m.textContent = "❌ " + e.message; }
  };
  $("#lien").onclick = async () => {
    const n = await lire(); const { pin, ...reste } = n;
    const partage = { ...reste, profil: "enfant", enfants: [], prenom: "" }; // un téléphone d'enfant : prénom à saisir là-bas
    const lien = `${location.origin}${location.pathname}#config=${btoa(unescape(encodeURIComponent(JSON.stringify(partage))))}`;
    try { await navigator.clipboard.writeText(lien); $("#msg-lien").textContent = "✅ Lien copié (le PIN n'y est pas)."; }
    catch { $("#msg-lien").textContent = lien; }
  };
  $("#enregistrer").onclick = async () => { await lire(); Parent.donnees = null; Ecran.aller("#/"); };
}

// ====================================================================== Démarrage
async function importerConfig() {
  const m = location.hash.match(/^#config=(.+)$/); if (!m) return false;
  history.replaceState(null, "", "#/");
  let c; try { c = JSON.parse(decodeURIComponent(escape(atob(m[1])))); } catch { return false; }
  const ok = await new Promise((res) => modal(`<h3>Importer des réglages ?</h3><p>Dépôt : <b>${esc(c.repo)}</b><br>Prénom : <b>${esc(c.prenom || "—")}</b></p>
    <p class="petit">Les réglages actuels de cet appareil seront remplacés (le PIN est conservé).</p>
    <div class="actions"><button class="btn sec" id="non">Annuler</button><button class="btn" id="oui">Importer</button></div>`,
    (md, fermer) => { $("#non", md).onclick = () => { fermer(); res(false); }; $("#oui", md).onclick = () => { fermer(); res(true); }; }));
  if (ok) { const garde = Reglages.get().pin; Reglages.set({ ...Reglages.defaut, ...c, pin: garde }); Ecran.aller("#/reglages", true); }
  return true;
}

window.addEventListener("popstate", () => Ecran.afficher());
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) return;
  for (const s of await DB.all()) if (["analyse", "generation"].includes(s.statut) && s.lance) reprendre(s.id);
});
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
(async () => {
  if (!(await importerConfig())) Ecran.afficher();
  for (const s of await DB.all()) if (["analyse", "generation"].includes(s.statut) && s.lance) reprendre(s.id);
})();
