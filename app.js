/* Contrôle des connaissances — appli web (iPhone, Android, ordinateur).
 * Même fonctionnement que l'appli Android 2.0 : photos → dépôt GitHub privé → tâche Claude Code
 * du parent (abonnement, sans clé API) → questions → documents. */
"use strict";

// ====================================================================== Constantes
const MATIERES = [
  ["Français", "📖"], ["Mathématiques", "📐"], ["Histoire-Géographie", "🌍"], ["EMC", "⚖️"],
  ["Anglais", "🇬🇧"], ["Espagnol", "🇪🇸"], ["Italien", "🇮🇹"], ["SVT", "🌱"],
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
  defaut: { reponse: "choix", profil: "enfant", prenom: "", niveau: "6e", enfants: [], repo: "", branche: "main", ghToken: "", mode: "issue",
    fireUrl: "", fireToken: "", delai: 20, pin: "" },
  parent(r = this.get()) { return r.profil === "parent"; },
  /** Enfants connus : ceux déclarés en mode parent ; sinon l'élève de cet appareil, puis ses frères et sœurs
   *  trouvés dans le dépôt (pour travailler sur le téléphone d'un autre, sans rien régler). */
  enfants(r = this.get()) {
    const l = (r.enfants || []).filter((e) => e.prenom && e.prenom.trim());
    if (r.profil === "parent" && l.length) return l;
    const moi = { prenom: r.prenom, niveau: r.niveau };
    return [moi, ...Freres.get().filter((e) => slug(e.prenom) !== slug(r.prenom || ""))];
  },
  get() { try { return { ...this.defaut, ...JSON.parse(localStorage.getItem("cc.reglages") || "{}") }; } catch { return { ...this.defaut }; } },
  set(r) { localStorage.setItem("cc.reglages", JSON.stringify(r)); },
  ok(r = this.get()) { return !!(r.repo && r.ghToken && (r.mode === "issue" || (r.fireUrl && r.fireToken))); },
};
/** Les autres enfants qui utilisent le même dépôt, déduits de leurs séances (dernier demande.json de chacun). */
const Freres = {
  get() { try { return JSON.parse(localStorage.getItem("cc.freres") || "[]"); } catch { return []; } },
  async actualiser(r = Reglages.get()) {
    if (Reglages.parent(r) || !Reglages.ok(r)) return false;
    const gh = new GitHub(r); const arbre = await gh.arbre();
    const dernier = new Map();
    for (const f of arbre) {
      const m = f.path.match(/^seances\/([a-z0-9-]{1,30})\/(\d{8}-\d{6}(?:-\d{3})?)\/demande\.json$/);
      if (m && m[1] !== "test" && (!dernier.has(m[1]) || dernier.get(m[1]).id < m[2])) dernier.set(m[1], { id: m[2], f });
    }
    const l = [];
    for (const [sl, { f }] of dernier) {
      if (sl === slug(r.prenom || "")) continue;
      try { const d = JSON.parse(await gh.lireSha(f.path, f.sha)); if (d && d.prenom && NIVEAUX.includes(d.niveau)) l.push({ prenom: String(d.prenom).slice(0, 30), niveau: d.niveau }); }
      catch { /* séance illisible : ignorée */ }
    }
    l.sort((a, b) => a.prenom.localeCompare(b.prenom, "fr"));
    const avant = localStorage.getItem("cc.freres") || "[]", apres = JSON.stringify(l);
    localStorage.setItem("cc.freres", apres); return avant !== apres;
  },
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
  /** Lit un fichier binaire (PDF) : renvoie un Blob, ou null s'il n'existe pas. */
  async lireBlob(p, type = "application/octet-stream") {
    let r;
    try {
      r = await fetch(`${this.url(p)}?ref=${this.branche}&t=${Date.now()}`, { cache: "no-store", headers: {
        Authorization: "Bearer " + this.token, Accept: "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28" } });
    } catch { throw new Error("Connexion à GitHub impossible (réseau ?)."); }
    if (r.status === 404) return null;
    if (r.status !== 200) this.echec(r.status, await r.text(), p);
    return new Blob([await r.arrayBuffer()], { type });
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
  for (const n of numerosEssais(s || {}))
    if (s.essais[n].statut === "attente" && s.essais[n].lance && !enCours.has(`essai-${id}-${n}`))
      executerEssai(id, n, () => surveillerEssai(id, n));
  if (s && ["analyse", "generation"].includes(s.statut) && !enCours.has(id)) {
    if (s.lance) executer(id, () => surveiller(id));
    else await majSeance(id, () => ({ statut: "erreur", erreur: "L'envoi a été interrompu (appli fermée ?)." }));
  }
}

// ====================================================================== Tests successifs (essais) et correction par Claude
// Essai n = le test n de la séance (n = 1 : les exercices ; n > 1 : le test ciblé proposé après la correction n-1),
// ou une interro faite en classe. Dans le dépôt : essais/<n>/ (voir CLAUDE.md).

/** Énoncé et corrigé du test n (null s'il n'existe pas encore). */
function testMd(s, n) { return n === 1 ? (s.docs && s.docs.exercices) || null : (s.essais && s.essais[n - 1] && s.essais[n - 1].testSuivant) || null; }
function corrigeMd(s, n) { return n === 1 ? (s.docs && s.docs.corrige) || null : (s.essais && s.essais[n - 1] && s.essais[n - 1].corrigeSuivant) || null; }
function numerosEssais(s) { return Object.keys(s.essais || {}).map(Number).sort((a, b) => a - b); }
/** Compatibilité 1.1 : l'ancienne correction unique devient l'essai 1. */
function migrerEssais(s) {
  if (s && !s.essais && s.docs && s.docs.correction) return { 1: { statut: "termine", type: "test", correction: s.docs.correction, resultat: s.resultat || null } };
  return s.essais || {};
}
const majEssai = (id, n, f) => majSeance(id, (x) => {
  const e = { ...migrerEssais(x) }; e[n] = { ...(e[n] || {}), ...f(e[n] || {}) }; return { essais: e };
});

/** Copie envoyée à Claude : l'énoncé avec la réponse de l'élève après chaque question. */
function construireCopie(md, reponses, n) {
  let k = 0;
  const corps = md.replace(/^\s*\[\[ESPACE:(\d{1,2})\]\]\s*$/gm, () => {
    const t = String((reponses || {})[k++] || "").trim();
    return t ? `\n> **Réponse de l'élève :**\n${t.split("\n").map((l) => "> " + l).join("\n")}\n` : "\n> **Réponse de l'élève :** *(pas de réponse)*\n";
  });
  return `# Copie de l'élève – test ${n}\n\n${corps}`;
}
function nbQuestions(md) { return (String(md || "").match(/^\s*\[\[ESPACE:\d{1,2}\]\]\s*$/gm) || []).length; }

async function executerEssai(id, n, fn) {
  const cle = `essai-${id}-${n}`; if (enCours.has(cle)) return;
  enCours.add(cle);
  try { await fn(); }
  catch (e) { await majEssai(id, n, () => ({ statut: "erreur", erreur: e.message || String(e) })); }
  finally { enCours.delete(cle); }
}

/** Envoie la copie (réponses saisies et/ou photos) du test n, puis lance la correction. */
function envoyerEssai(id, n) {
  return executerEssai(id, n, async () => {
    await majEssai(id, n, () => ({ statut: "envoi", lance: false, erreur: "", erreurDistante: false }));
    const s = await DB.get(id); const e = s.essais[n]; const gh = new GitHub(Reglages.get());
    const dir = `${s.dir}/essais/${n}`;
    const photos = e.photos || []; const noms = photos.map((_, i) => `photo_${i + 1}.jpg`);
    for (let i = 0; i < photos.length; i++) {
      Ecran.progres(id, `Envoi des photos… ${i + 1} / ${photos.length}`);
      await gh.ecrireB64(`${dir}/${noms[i]}`, await blobB64(photos[i].blob), `essai ${n} ${s.dir}`);
    }
    if (e.mode === "appli" && e.type === "test") {
      Ecran.progres(id, "Envoi des réponses…");
      await gh.ecrireTexte(`${dir}/copie.md`, construireCopie(testMd(s, n), e.reponses, n), `essai ${n} ${s.dir}`);
    }
    await gh.ecrireTexte(`${dir}/demande.json`, JSON.stringify({ type: e.type, mode: e.mode, note: e.note || "", photos: noms,
      envoyee_le: new Date().toISOString() }, null, 2), `essai ${n} ${s.dir}`);
    await gh.supprimer(`${dir}/statut.json`, `nouvel envoi ${dir}`); // un ancien résultat ne doit pas être repris
    await lancerEssai(id, n);
  });
}

async function lancerEssai(id, n) {
  const s = await DB.get(id);
  Ecran.progres(id, "Lancement de Claude…");
  const l = await lancerClaude(Reglages.get(), s.dir, "correction");
  await majEssai(id, n, () => ({ statut: "attente", lance: true, issue: l.issue || 0, lien: l.lien || "", lanceLe: Date.now(), erreurDistante: false }));
  await surveillerEssai(id, n);
}

async function surveillerEssai(id, n) {
  const debut = Date.now();
  while (Date.now() - debut < POLL_MAX_MS) {
    const s = await DB.get(id); if (!s) return;
    const gh = new GitHub(Reglages.get()); const dir = `${s.dir}/essais/${n}`;
    if ((await gh.lister(dir)).includes("statut.json")) {
      let st = {}; try { st = JSON.parse(await gh.lire(`${dir}/statut.json`) || "{}"); } catch {}
      if (st.etat !== "termine") {
        await majEssai(id, n, () => ({ statut: "erreur", erreur: st.message || "Claude n'a pas pu corriger.", erreurDistante: true })); return;
      }
      const lire = async (f) => (await gh.lire(`${dir}/${f}`)) || "";
      const [correction, testSuivant, corrigeSuivant] = [await lire("correction.md"), await lire("test_suivant.md"), await lire("corrige_suivant.md")];
      let resultat = null; try { resultat = JSON.parse(await gh.lire(`${dir}/resultat.json`) || "null"); } catch {}
      gh.fermerIssue(s.essais[n].issue);
      await majEssai(id, n, () => ({ statut: "termine", correction, testSuivant, corrigeSuivant, resultat, photos: [] }));
      // Si l'enfant regarde cette séance, on l'emmène sur la correction
      if (location.hash.startsWith(`#/docs/${id}/`) || location.hash.startsWith(`#/correction/${id}/`)) Ecran.aller(`#/docs/${id}/corr${n}`, true);
      return;
    }
    const t = Math.round((Date.now() - (s.essais[n].lanceLe || debut)) / 1000);
    Ecran.progres(id, `Attente : ${Math.floor(t / 60)}:${pad(t % 60)}`);
    await sleep(POLL_MS); await attendreVisible();
  }
  await majEssai(id, n, () => ({ statut: "erreur", erreurDistante: false, erreur: "Pas de réponse de Claude après 45 minutes. Réessaie plus tard." }));
}

async function reessayerEssai(id, n) {
  const s = await DB.get(id); const e = (s.essais || {})[n] || {};
  if (!e.lance) return envoyerEssai(id, n);
  await majEssai(id, n, () => ({ statut: "attente", erreur: "" }));
  executerEssai(id, n, async () => {
    if (e.erreurDistante) { await new GitHub(Reglages.get()).supprimer(`${s.dir}/essais/${n}/statut.json`, `nouvel essai ${s.dir}`); await lancerEssai(id, n); }
    else await surveillerEssai(id, n);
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
function rendreDoc(md, titre, sousTitre, interactif = false) {
  let k = 0;
  const source = interactif
    ? String(md || "").replace(/^\s*\[\[ESPACE:(\d{1,2})\]\]\s*$/gm, (_, n) => `\n<div class="zone-reponse" data-k="${k++}" data-n="${n}"></div>\n`)
    : espaces(md || "");
  let corps = nettoyer(marked.parse(source, { gfm: true, breaks: false }));
  // Champs de réponse ajoutés après le nettoyage (ils viennent de l'appli, pas du document)
  if (interactif) corps = corps.replace(/<div class="zone-reponse" data-k="(\d+)" data-n="(\d+)"><\/div>/g, (_, kk, n) =>
    `<textarea class="reponse" data-k="${kk}" rows="${Math.max(2, Math.min(10, +n + 1))}" placeholder="Ta réponse…" aria-label="Réponse ${+kk + 1}"></textarea>`);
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
    // Documents : on réaffiche (changement d'état d'un test), sauf pendant que l'enfant écrit une réponse
    if (h.startsWith(`#/docs/${s.id}/`) && !(document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName))) this.afficher();
  },
  jeton: 0, // numéro du dernier affichage demandé
  /** Vrai si un affichage plus récent a commencé : l'ancien ne doit plus rien dessiner. */
  perime(j) { return j !== this.jeton; },
  async afficher() {
    clearInterval(this.minuterie); this.seanceId = null; $("#modal-root").innerHTML = "";
    const jeton = ++this.jeton;
    const [, ecran, id, extra, extra2] = (location.hash || "#/").split("/");
    void jeton;
    const app = $("#app");
    try {
      if (ecran === "photos") return await ecranPhotos(app, id);
      if (ecran === "correction") return await ecranCorrection(app, id, extra, extra2);
      if (ecran === "matieres") return await ecranAccueil(app, true);
      if (ecran === "enfant") return await ecranEnfant(app, decodeURIComponent(id));
      if (ecran === "distant") return await ecranDistant(app, id, extra, extra2 || "0");
      if (ecran === "parent" || (!ecran && Reglages.parent())) return await ecranParent(app);
      if (ecran === "seance") return await ecranSeance(app, id);
      if (ecran === "docs") return await ecranDocs(app, id, extra || "0");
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
  const plusieurs = Reglages.enfants(r).length > 1;
  if (!parent && !Ecran.freresVus) { Ecran.freresVus = true; Freres.actualiser(r).then((change) => change && location.hash.replace(/^#\/?$/, "") === "" && Ecran.afficher()).catch(() => {}); }
  const etat = { termine: "", erreur: "⚠️ erreur", photos: "photos non envoyées", questions: "questions en attente" };
  app.innerHTML = barre(parent ? "Nouvelle séance" : "Contrôle des connaissances", { retour: parent ? "#/parent" : null, bleue: !parent,
    actions: `<button class="icone" id="reglages" aria-label="Réglages">⚙️</button>` }) + `<main>
    ${Reglages.ok(r) ? "" : `<div class="alerte" id="config">⚠️ Demande à un parent de terminer les réglages (dépôt GitHub) avant de commencer.</div>`}
    ${!parent && plusieurs ? `<p class="petit" style="margin:4px 0 -4px">Un frère ou une sœur peut aussi travailler sur ce téléphone : touche une matière, puis choisis qui travaille.</p>` : ""}
    <h2>Choisis la matière${parent || plusieurs ? "" : ` (${esc(r.niveau)})`}</h2>
    <div class="grille">${MATIERES.map(([n, e]) => `<button class="matiere" data-m="${esc(n)}"><span class="emoji">${e}</span><span class="nom">${esc(n)}</span></button>`).join("")}</div>
    ${seances.length ? `<h2>Séances précédentes</h2>` + seances.map((s) => `
      <div class="ligne-seance" data-id="${s.id}"><span style="font-size:24px">${emoji(s.matiere)}</span>
        <div class="t"><b>${esc([s.matiere, s.theme || s.themeSaisi].filter(Boolean).join(" – "))}</b>
        <span class="petit">${dateFr(s.creeLe, true)} · ${(parent || plusieurs) && s.prenom ? "<b>" + esc(s.prenom) + "</b> · " : ""}${esc(s.niveau)}${etat[s.statut] === undefined ? " · en cours" : etat[s.statut] ? " · " + etat[s.statut] : ""}</span></div>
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
    modal(`<h3>${parent ? "Pour qui ?" : "Qui travaille ?"}</h3><p class="petit">${esc(b.dataset.m)}</p><div class="puces">${enfants.map((e, i) =>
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
  const j0 = Ecran.jeton;
  const s = await DB.get(id); if (!s) return Ecran.aller("#/", true);
  Ecran.seanceId = id;
  let type = sessionStorage.getItem("cc.type") || "cours";
  const urls = s.photos.map((p) => URL.createObjectURL(p.blob));
  if (Ecran.perime(j0)) return;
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
  const j0 = Ecran.jeton;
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
  if (Ecran.perime(j0)) return;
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
/** Onglets d'une séance : documents, puis pour chaque test sa correction et le test ciblé suivant. */
function ongletsSeance(s) {
  const t = []; const essais = migrerEssais(s);
  const ajout = (cle, nom, md, genre, extra = {}) => { if (String(md || "").trim()) t.push({ cle, nom, md, genre, suffixe: nom.replace(/ /g, "-"), ...extra }); };
  ajout("cours", "Cours", s.docs.cours, "doc");
  ajout("fiche", "Fiche de révision", s.docs.fiche, "doc", { suffixe: "Fiche" });
  ajout("test1", "Exercices", s.docs.exercices, "test", { n: 1 });
  ajout("corrige", "Corrigé", s.docs.corrige, "corrige");
  const max = Math.max(0, ...numerosEssais({ essais }));
  for (let n = 1; n <= max + 1; n++) {
    const e = essais[n] || {};
    if (n > 1 && e.type !== "interro") ajout(`test${n}`, `Test ${n}`, testMd({ ...s, essais }, n), "test", { n });
    if (e.statut === "termine") {
      ajout(`corr${n}`, e.type === "interro" ? "Correction interro" : `Correction ${n}`, e.correction, "correction", { n });
      if (n > 1 && e.type !== "interro") ajout(`corrige${n}`, `Corrigé ${n}`, corrigeMd({ ...s, essais }, n), "doc");
    }
  }
  ajout("bilan", "Bilan parent", s.docs.bilan, "doc", { suffixe: "Bilan" });
  return t;
}

async function ecranDocs(app, id, onglet) {
  const j0 = Ecran.jeton;
  let s = await DB.get(id); if (!s || !s.docs) return Ecran.aller("#/", true);
  if (!s.essais && s.docs.correction) { await majSeance(id, (x) => ({ essais: migrerEssais(x) })); s = await DB.get(id); }
  Ecran.seanceId = id;
  const r = Reglages.get();
  const onglets = ongletsSeance(s);
  const d = onglets.find((x) => x.cle === onglet) || onglets[Math.min(+onglet || 0, onglets.length - 1)];
  if (d.cle === "test1" && !s.exosOuvertsLe) { await majSeance(id, () => ({ exosOuvertsLe: Date.now() })); s = await DB.get(id); }
  const essais = s.essais || {};
  const ouvertLe = s.exosOuvertsLe ? s.exosOuvertsLe + (+r.delai || 0) * 60000 : Infinity;
  const corrigeOuvert = () => s.corrigeDebloque || +r.delai === 0 || Date.now() >= ouvertLe || (essais[1] && essais[1].statut === "termine");
  const verrouille = d.cle === "corrige" && !corrigeOuvert();

  if (Ecran.perime(j0)) return;
  app.innerHTML = barre(`${emoji(s.matiere)} ${esc(s.theme || s.matiere)}`, { retour: "#/",
    actions: `<button class="icone" id="partager" aria-label="Partager" ${verrouille ? "disabled" : ""}>📤</button>
      <button class="icone" id="pdf" aria-label="Imprimer ou enregistrer en PDF" ${verrouille ? "disabled" : ""}>🖨️</button>` }) +
    `<nav class="onglets">${onglets.map((x) => `<button class="${x === d ? "actif" : ""}" data-c="${x.cle}">${x.cle === "corrige" && !corrigeOuvert() ? "🔒 " : ""}${
      x.genre === "test" && essais[x.n] && essais[x.n].statut === "termine" ? "✓ " : ""}${x.nom}</button>`).join("")}</nav>
    <main id="contenu"></main>`;
  brancherRetour(app);
  $$(".onglets button").forEach((b) => (b.onclick = () => Ecran.aller(`#/docs/${id}/${b.dataset.c}`, true)));
  $(".onglets .actif")?.scrollIntoView({ inline: "center", block: "nearest" });
  const contenu = $("#contenu");
  const titre = `${d.nom} – ${[s.matiere, s.theme].filter(Boolean).join(" – ")}`, sous = `${s.niveau} · ${dateFr(s.creeLe)}`;

  if (verrouille) {
    const rendreVerrou = () => {
      if (corrigeOuvert()) return Ecran.afficher();
      const reste = Math.max(0, Math.round((ouvertLe - Date.now()) / 1000));
      contenu.innerHTML = `<div class="verrou"><div class="grand">🔒</div>${!s.exosOuvertsLe
        ? `<h2 style="color:inherit">Fais d'abord les exercices !</h2><p>Le corrigé s'ouvrira ${+r.delai} minutes après la première ouverture des exercices, ou dès que Claude aura corrigé ta copie.</p>
           <button class="btn" id="aux-exos">Aller aux exercices</button>`
        : `<p>Corrigé disponible dans</p><div class="compte">${Math.floor(reste / 60)}:${pad(reste % 60)}</div><p>Prends ton temps pour bien répondre.</p>`}
        ${r.pin ? `<p><button class="btn sec" id="parent">Déverrouiller (parent)</button></p>` : ""}</div>`;
      $("#aux-exos")?.addEventListener("click", () => Ecran.aller(`#/docs/${id}/test1`, true));
      $("#parent")?.addEventListener("click", async () => {
        if (await demanderPin("Déverrouiller le corrigé")) { await majSeance(id, () => ({ corrigeDebloque: true })); Ecran.afficher(); }
      });
    };
    rendreVerrou();
    if (s.exosOuvertsLe) Ecran.minuterie = setInterval(() => { const c = $(".compte"); if (!c || corrigeOuvert()) return Ecran.afficher();
      const reste = Math.max(0, Math.round((ouvertLe - Date.now()) / 1000)); c.textContent = `${Math.floor(reste / 60)}:${pad(reste % 60)}`; }, 1000);
  } else if (d.genre === "test") {
    rendreTest(contenu, s, d, titre, sous, r);
  } else if (d.genre === "correction") {
    const e = essais[d.n];
    contenu.innerHTML = `<div class="carte pas-imprime resultat-tete"><div><b>${e.type === "interro" ? "Interro en classe" : `Test ${d.n}`}</b>
        ${e.resultat && e.resultat.note ? `<div class="grande-note">${esc(e.resultat.note)}</div>` : ""}</div>${badgesResultat(e.resultat)}</div>`
      + rendreDoc(d.md, titre, sous);
    const suivant = onglets.find((x) => x.genre === "test" && x.n === d.n + 1);
    if (suivant) contenu.insertAdjacentHTML("beforeend", `<div class="carte pas-imprime" style="margin-top:16px">
      <h2 style="margin-top:0">Un nouveau test ciblé t'attend</h2><p class="petit">Il porte surtout sur ce qui n'est pas encore acquis.</p>
      <button class="btn large ambre" id="test-suivant">Passer le test ${d.n + 1}</button></div>`);
    $("#test-suivant")?.addEventListener("click", () => Ecran.aller(`#/docs/${id}/test${d.n + 1}`, true));
  } else {
    contenu.innerHTML = rendreDoc(d.md, titre, sous);
    if (d.cle === "corrige") {
      contenu.insertAdjacentHTML("beforeend", `<div class="carte pas-imprime" style="margin-top:16px">
        <h2 style="margin-top:0">Et maintenant ?</h2>
        ${s.autoeval ? `<p><b>Mon auto-évaluation</b> ${badgesResultat(s.autoeval)}</p>` : ""}
        <div class="rangee"><button class="btn" id="mon-resultat">${s.autoeval ? "Modifier mon résultat" : "Mon résultat"}</button>
        <button class="btn sec" id="interro">Faire corriger une interro en classe</button></div>
        <p class="petit">Pour faire corriger les exercices par Claude, envoie tes réponses depuis l'onglet « Exercices ».</p></div>`);
      $("#mon-resultat").onclick = () => autoEvaluer(id);
      $("#interro").onclick = () => Ecran.aller(`#/correction/${id}/nouveau/interro`);
    }
  }
  $("#partager").onclick = async () => {
    const css = await fetch("style.css").then((x) => x.text()).catch(() => "");
    const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${esc(nomFichier(s, d))}</title><style>${css}</style></head><body>${rendreDoc(d.md, titre, sous)}</body></html>`;
    const fichier = new File([html], nomFichier(s, d) + ".html", { type: "text/html" });
    if (navigator.canShare && navigator.canShare({ files: [fichier] })) {
      try { await navigator.share({ files: [fichier], title: nomFichier(s, d) }); } catch {}
    } else {
      const a = document.createElement("a"); a.href = URL.createObjectURL(fichier); a.download = fichier.name; a.click();
    }
  };
  $("#pdf").onclick = () => imprimer(s, d, titre, sous);
}

/** Bouton 🖨️ côté enfant : imprimer ici, ou envoyer le PDF au parent qui l'imprimera. */
function imprimer(s, d, titre, sous) {
  const r = Reglages.get();
  if (Reglages.parent(r) || !Reglages.ok(r)) return imprimerIci(s, d, titre, sous);
  modal(`<h3>Imprimer</h3><p class="petit">Pas d'imprimante qui marche sur ce téléphone ? Envoie le document à papa : il le recevra en PDF dans son appli.</p>
    <div class="actions" style="flex-direction:column;align-items:stretch">
      <button class="btn" id="a-papa">📨 Envoyer à imprimer à papa</button>
      <button class="btn sec" id="ici">🖨️ Imprimer ou enregistrer en PDF ici</button>
      <button class="btn sec" id="annuler">Annuler</button></div>`, (m, fermer) => {
    $("#annuler", m).onclick = fermer;
    $("#ici", m).onclick = () => { fermer(); imprimerIci(s, d, titre, sous); };
    $("#a-papa", m).onclick = async () => {
      const b = $("#a-papa", m); b.disabled = true; $("#ici", m).disabled = true;
      try {
        b.textContent = "Préparation du PDF…";
        const pdf = await fairePdf(rendreDoc(d.md, titre, sous));
        b.textContent = "Envoi…";
        const enfant = slug(s.prenom || r.prenom);
        const chemin = `impressions/${enfant}/${nouvelId()}_${nomFichier(s, d)}.pdf`;
        await new GitHub(r).ecrireB64(chemin, await blobB64(pdf), `impression ${chemin}`);
        m.innerHTML = `<h3>📨 C'est envoyé !</h3><p>Papa le verra dans son appli, rubrique « À imprimer ».</p><div class="actions"><button class="btn" id="ok">OK</button></div>`;
        $("#ok", m).onclick = fermer;
      } catch (e) {
        b.disabled = false; $("#ici", m).disabled = false; b.textContent = "📨 Réessayer l'envoi";
        m.insertAdjacentHTML("beforeend", `<p class="msg erreur-txt">${esc(e.message || String(e))}</p>`);
      }
    };
  });
}

function chargerScript(src) {
  return new Promise((ok, ko) => {
    if (document.querySelector(`script[data-src="${src}"]`)) return ok();
    const el = document.createElement("script"); el.src = src; el.dataset.src = src;
    el.onload = () => ok(); el.onerror = () => ko(new Error("Chargement impossible : " + src)); document.head.appendChild(el);
  });
}

/** Fabrique un PDF A4 à partir du document mis en page (coupures de page entre deux blocs, jamais au milieu d'une ligne). */
async function fairePdf(html) {
  await chargerScript("vendor/html2canvas.min.js?v=1.4"); await chargerScript("vendor/jspdf.umd.min.js?v=1.4");
  const LARGEUR = 760; // px CSS ≈ 180 mm utiles
  const boite = document.createElement("div");
  boite.className = "zone-pdf";
  boite.style.cssText = `position:fixed;left:-20000px;top:0;width:${LARGEUR}px;background:#fff;`;
  boite.innerHTML = html; document.body.appendChild(boite);
  try {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const echelle = 2;
    const canvas = await window.html2canvas(boite, { scale: echelle, backgroundColor: "#fff", logging: false, windowWidth: LARGEUR });
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "mm", format: "a4", compress: true });
    const marge = 12, largeurMm = 210 - 2 * marge, hauteurMm = 297 - 2 * marge;
    const pxParMm = canvas.width / largeurMm; const hauteurPage = Math.floor(hauteurMm * pxParMm);
    // Points de coupure possibles : bas de chaque bloc (paragraphe, titre, ligne de tableau, élément de liste, figure)
    const haut = boite.getBoundingClientRect().top;
    // (jamais juste après un titre, ni avant une ligne « Notion testée » ou les lignes de réponse d'une question)
    const titre = (el) => el && (/^H[1-6]$/.test(el.tagName) || /^\s*notion testée/i.test(el.textContent || ""));
    const coupures = [...boite.querySelectorAll(".doc > *, .doc li, .doc tr, .doc header")]
      .filter((el) => !titre(el) && !titre(el.nextElementSibling) && !(el.nextElementSibling && el.nextElementSibling.classList.contains("espace")))
      .map((el) => Math.round((el.getBoundingClientRect().bottom - haut) * echelle)).filter((y) => y > 0).sort((a, b) => a - b);
    let y = 0; let premiere = true;
    while (y < canvas.height - 2) {
      let fin = Math.min(y + hauteurPage, canvas.height);
      if (fin < canvas.height) {
        const c = coupures.filter((v) => v > y + hauteurPage * 0.5 && v <= fin).pop();
        if (c) fin = c;
      }
      const tranche = document.createElement("canvas"); tranche.width = canvas.width; tranche.height = fin - y;
      const ctx = tranche.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, tranche.width, tranche.height);
      ctx.drawImage(canvas, 0, y, canvas.width, fin - y, 0, 0, canvas.width, fin - y);
      if (!premiere) doc.addPage();
      doc.addImage(tranche.toDataURL("image/jpeg", 0.85), "JPEG", marge, marge, largeurMm, (fin - y) / pxParMm);
      premiere = false; y = fin;
    }
    return doc.output("blob");
  } finally { boite.remove(); }
}

/** Impression : la version papier du document (lignes pointillées pour répondre), jamais les champs de saisie. */
function imprimerIci(s, d, titre, sous) {
  const zone = $("#contenu"); const avant = zone.innerHTML;
  if (d.genre === "test") zone.innerHTML = rendreDoc(d.md, titre, sous);
  const ancien = document.title; document.title = nomFichier(s, d);
  window.print();
  setTimeout(() => { document.title = ancien; if (d.genre === "test") Ecran.afficher(); else zone.innerHTML = avant; }, 800);
}

/** Un test : répondre dans l'appli (champs de saisie) ou sur papier (impression puis photo). */
function rendreTest(contenu, s, d, titre, sous, r) {
  const id = s.id, n = d.n; const e = (s.essais || {})[n] || {};
  const choix = r.reponse || "choix";
  if (["envoi", "attente"].includes(e.statut) || e.statut === "erreur" || e.statut === "termine") {
    const tete = e.statut === "termine"
      ? `<div class="carte resultat-tete pas-imprime"><div><b>Test corrigé</b>${e.resultat && e.resultat.note ? `<div class="grande-note">${esc(e.resultat.note)}</div>` : ""}</div>
          <button class="btn" id="voir-corr">Voir la correction</button></div>`
      : e.statut === "erreur"
      ? `<div class="alerte pas-imprime"><p class="msg">😕 ${esc(e.erreur)}</p><button class="btn" id="reessayer">Réessayer</button></div>`
      : `<div class="carte pas-imprime attente-ligne"><div class="roue petite"></div><div><b>${e.statut === "envoi" ? "Envoi de ta copie…" : "Claude corrige ta copie…"}</b>
          <div class="petit">En général 3 à 8 minutes. Tu peux fermer l'appli.</div><div class="petit" id="progres"></div></div></div>`;
    contenu.innerHTML = tete + (e.mode === "appli" && e.type === "test" ? rendreDoc(construireCopie(d.md, e.reponses, n), titre, sous) : rendreDoc(d.md, titre, sous));
    $("#voir-corr")?.addEventListener("click", () => Ecran.aller(`#/docs/${id}/corr${n}`, true));
    $("#reessayer")?.addEventListener("click", () => reessayerEssai(id, n));
    if (["envoi", "attente"].includes(e.statut)) reprendre(id);
    return;
  }
  const mode = choix === "choix" ? (e.mode || sessionStorage.getItem("cc.mode-test") || "appli") : choix;
  const choixHtml = choix === "choix" ? `<div class="segment pas-imprime" id="mode-test" style="margin-bottom:12px">
      <button data-m="appli" class="${mode === "appli" ? "actif" : ""}">✍️ Répondre dans l'appli</button>
      <button data-m="papier" class="${mode === "papier" ? "actif" : ""}">📄 Sur papier</button></div>` : "";
  if (mode === "papier") {
    contenu.innerHTML = choixHtml + `<div class="carte pas-imprime"><b>Test sur papier</b>
        <ol class="etapes"><li>Imprime le test (ou recopie les questions sur une feuille).</li><li>Fais-le seul, sans regarder le cours.</li>
        <li>Photographie toutes les pages de ta copie et envoie-les : Claude te corrige.</li></ol>
        <div class="rangee"><button class="btn sec" id="imprimer">🖨️ Imprimer le test</button><button class="btn ambre" id="photos-copie">📷 Envoyer ma copie</button></div></div>`
      + rendreDoc(d.md, titre, sous);
    $("#imprimer").onclick = () => imprimer(s, d, titre, sous);
    $("#photos-copie").onclick = async () => { await majEssai(id, n, () => ({ type: "test", mode: "papier" })); Ecran.aller(`#/correction/${id}/${n}/test`); };
  } else {
    const total = nbQuestions(d.md);
    contenu.innerHTML = choixHtml + rendreDoc(d.md, titre, sous, true) + `<div class="carte pas-imprime" style="margin-top:16px">
        <p class="petit" id="compte-rep"></p>
        <div class="rangee"><label class="btn sec" style="cursor:pointer">📷 Ajouter une photo (schéma…)<input type="file" accept="image/*" id="photo-sup" style="display:none"></label>
        <span class="petit" id="nb-photos">${(e.photos || []).length ? `${e.photos.length} photo(s) jointe(s)` : ""}</span></div>
        <button class="btn large ambre" id="envoyer-rep" style="margin-top:12px">Envoyer mes réponses à Claude</button></div>`;
    const reps = { ...(e.reponses || {}) };
    const compter = () => { const f = Object.values(reps).filter((x) => String(x).trim()).length; $("#compte-rep").textContent = `${f} réponse(s) sur ${total}`; return f; };
    let minuteur;
    $$("textarea.reponse", contenu).forEach((t) => {
      t.value = reps[t.dataset.k] || "";
      t.oninput = () => { reps[t.dataset.k] = t.value; compter(); clearTimeout(minuteur);
        minuteur = setTimeout(() => majEssai(id, n, () => ({ reponses: { ...reps }, type: "test", mode: "appli" })), 400); };
    });
    compter();
    $("#photo-sup").onchange = async (ev) => {
      const f = ev.target.files[0]; if (!f) return;
      const blob = await preparerPhoto(f);
      const x = await majEssai(id, n, (y) => ({ photos: [...(y.photos || []), { blob }] }));
      $("#nb-photos").textContent = `${x.essais[n].photos.length} photo(s) jointe(s)`;
    };
    $("#envoyer-rep").onclick = async () => {
      if (!Reglages.ok()) return modal(`<h3>Réglages incomplets</h3><p>Il faut d'abord régler le dépôt GitHub.</p><div class="actions"><button class="btn" id="ok">OK</button></div>`, (m, f) => ($("#ok", m).onclick = f));
      const vides = total - compter();
      const go = async () => { clearTimeout(minuteur); await majEssai(id, n, () => ({ reponses: { ...reps }, type: "test", mode: "appli" })); envoyerEssai(id, n); Ecran.afficher(); };
      if (vides > 0) modal(`<h3>Envoyer quand même ?</h3><p>${vides} question(s) sans réponse. Claude les comptera comme non faites.</p>
        <div class="actions"><button class="btn sec" id="non">Continuer le test</button><button class="btn" id="oui">Envoyer</button></div>`,
        (m, fermer) => { $("#non", m).onclick = fermer; $("#oui", m).onclick = () => { fermer(); go(); }; });
      else go();
    };
  }
  $$("#mode-test button").forEach((b) => (b.onclick = async () => { sessionStorage.setItem("cc.mode-test", b.dataset.m); await majEssai(id, n, () => ({ mode: b.dataset.m })); Ecran.afficher(); }));
}

// ---------- Envoi de photos d'une copie (test sur papier ou interro en classe)
async function ecranCorrection(app, id, nTexte, type) {
  const j0 = Ecran.jeton;
  const s0 = await DB.get(id); if (!s0) return Ecran.aller("#/", true);
  if (nTexte === "nouveau") { // une interro en classe prend la place du prochain test
    const n = Math.max(2, Math.max(0, ...numerosEssais(s0)) + 1);
    await majEssai(id, n, () => ({ type: "interro", mode: "papier", photos: [], statut: undefined }));
    return Ecran.aller(`#/correction/${id}/${n}/interro`, true);
  }
  const n = +nTexte; const s = await DB.get(id); const e = (s.essais || {})[n] || {};
  Ecran.seanceId = id;
  const retour = type === "interro" ? `#/docs/${id}/corrige` : `#/docs/${id}/test${n}`;
  if (["envoi", "attente", "termine"].includes(e.statut) && type === "test") return Ecran.aller(retour, true);
  let corps;
  if (["envoi", "attente"].includes(e.statut)) {
    corps = `<div class="attente"><div class="roue"></div><h2 style="color:inherit">${e.statut === "envoi" ? "Envoi de ta copie…" : "Claude corrige ta copie…"}</h2>
      <p>Cela prend souvent 3 à 8 minutes.</p><p class="petit" id="progres"></p><p class="petit">Tu peux fermer l'appli : la correction t'attendra.</p></div>`;
  } else if (e.statut === "erreur") {
    corps = `<div class="attente"><div style="font-size:48px">😕</div><p class="msg">${esc(e.erreur)}</p>
      <button class="btn" id="reessayer">Réessayer</button><p><button class="btn sec" data-retour="${retour}">Retour</button></p></div>`;
  } else if (e.statut === "termine") {
    return Ecran.aller(`#/docs/${id}/corr${n}`, true);
  } else {
    const photos = e.photos || []; const urls = photos.map((p) => URL.createObjectURL(p.blob));
    corps = `<h2 style="color:inherit;font-size:20px">${type === "interro" ? "Interro faite en classe" : `Ma copie du test ${n}`}</h2>
      <p class="petit">${type === "interro" ? "Photographie le sujet et ta copie (corrigée par le professeur si tu l'as)." : "Photographie toutes les pages où tu as répondu, bien à plat."}</p>
      <div class="gros-boutons">
        <label><span>📷</span>Prendre une photo<input type="file" accept="image/*" capture="environment" id="camera"></label>
        <label class="sec"><span>🖼️</span>Depuis la galerie<input type="file" accept="image/*" multiple id="galerie"></label></div>
      <div class="photos">${photos.map((p, i) => `<div class="photo"><img src="${urls[i]}" alt="Copie ${i + 1}"><button class="x" data-i="${i}" aria-label="Retirer">×</button></div>`).join("")}</div>
      ${type === "interro" ? `<label class="champ"><span>Note donnée par le professeur (facultatif, ex. 14/20)</span><input id="note" autocomplete="off" value="${esc(e.note || "")}"></label>` : ""}
      <p class="petit" id="ajout"></p>
      <button class="btn large ambre" id="envoyer" ${photos.length ? "" : "disabled"}>Envoyer à Claude (${photos.length} photo${photos.length > 1 ? "s" : ""})</button>`;
  }
  if (Ecran.perime(j0)) return;
  app.innerHTML = barre(`${emoji(s.matiere)} ${type === "interro" ? "Interro" : `Test ${n}`}`, { retour }) + `<main>${corps}</main>`;
  brancherRetour(app);
  $("#reessayer")?.addEventListener("click", () => reessayerEssai(id, n));
  const ajouter = async (fichiers) => {
    if (!fichiers.length) return;
    $("#ajout").textContent = "Préparation des photos…";
    const l = []; for (const f of fichiers) { try { l.push({ blob: await preparerPhoto(f) }); } catch {} }
    await majEssai(id, n, (x) => ({ photos: [...(x.photos || []), ...l], type, mode: "papier" }));
  };
  $("#camera")?.addEventListener("change", (ev) => ajouter([...ev.target.files]));
  $("#galerie")?.addEventListener("change", (ev) => ajouter([...ev.target.files]));
  $$(".x").forEach((b) => (b.onclick = () => majEssai(id, n, (x) => ({ photos: x.photos.filter((_, i) => i !== +b.dataset.i) }))));
  $("#envoyer")?.addEventListener("click", async () => {
    if (!Reglages.ok()) return;
    await majEssai(id, n, () => ({ type, mode: "papier", note: $("#note") ? $("#note").value.trim() : "" }));
    envoyerEssai(id, n);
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
    <h2>Tests</h2>
    <label class="champ"><span>Réponses aux exercices et tests</span><select id="reponse">
      <option value="choix" ${(r.reponse || "choix") === "choix" ? "selected" : ""}>Au choix, à chaque test</option>
      <option value="appli" ${r.reponse === "appli" ? "selected" : ""}>Toujours dans l'appli</option>
      <option value="papier" ${r.reponse === "papier" ? "selected" : ""}>Toujours sur papier (imprimer, puis photo de la copie)</option></select></label>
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
    <p class="petit" style="text-align:center">Version web 1.5.1</p></main>`;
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
    const n = { ...Reglages.get(), reponse: $("#reponse").value, profil, enfants, prenom: $("#prenom").value.trim(), niveau, repo: $("#repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, ""),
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

// ====================================================================== Mode parent

const Parent = {
  donnees: null, // { chargeLe, seances: [...] }
  chargement: null,

  /** Lit l'arborescence du dépôt et les petits fichiers JSON de chaque séance (avec cache local par empreinte). */
  async charger(force = false) {
    if (this.donnees && !force && Date.now() - this.donnees.chargeLe < 5 * 60000) return this.donnees;
    if (this.chargement) return this.chargement;
    this.chargement = (async () => {
      const gh = new GitHub(Reglages.get());
      const arbre = await gh.arbre();
      const parSeance = new Map();
      for (const f of arbre) {
        const m = f.path.match(/^seances\/([a-z0-9-]+)\/(\d{8}-\d{6}(?:-\d{3})?)\/(.+)$/);
        if (!m || m[1] === "test") continue;
        const cle = `${m[1]}/${m[2]}`;
        if (!parSeance.has(cle)) parSeance.set(cle, { enfant: m[1], id: m[2], dir: `seances/${cle}`, fichiers: {} });
        parSeance.get(cle).fichiers[m[3]] = f.sha;
      }
      const seances = [...parSeance.values()];
      const impressions = arbre.map((f) => {
        const m = f.path.match(/^impressions\/([a-z0-9-]+)\/(\d{8}-\d{6}(?:-\d{3})?)_(.+)\.pdf$/);
        return m && { path: f.path, sha: f.sha, enfant: m[1], id: m[2], nom: m[3],
          ts: new Date(+m[2].slice(0, 4), +m[2].slice(4, 6) - 1, +m[2].slice(6, 8), +m[2].slice(9, 11), +m[2].slice(11, 13)).getTime() };
      }).filter(Boolean).sort((a, b) => b.ts - a.ts);
      const json = async (s, nom) => {
        if (!s.fichiers[nom]) return null;
        try { return JSON.parse(await gh.lireSha(`${s.dir}/${nom}`, s.fichiers[nom]) || "null"); } catch { return null; }
      };
      // 6 séances à la fois pour rester rapide sans saturer l'API
      for (let i = 0; i < seances.length; i += 6) {
        await Promise.all(seances.slice(i, i + 6).map(async (s) => {
          [s.demande, s.resume, s.resultat, s.autoeval, s.statutJson] = await Promise.all(
            ["demande.json", "resume.json", "resultat.json", "autoeval.json", "statut.json"].map((n) => json(s, n)));
          const f = s.fichiers;
          s.matiere = (s.resume && s.resume.matiere) || (s.demande && s.demande.matiere) || "?";
          s.theme = (s.resume && s.resume.theme) || (s.statutJson && s.statutJson.theme) || (s.demande && s.demande.theme) || "";
          s.niveau = (s.resume && s.resume.niveau) || (s.demande && s.demande.niveau) || "";
          s.prenom = (s.demande && s.demande.prenom) || "";
          s.etat = s.statutJson ? (s.statutJson.etat === "termine" ? "termine" : "erreur")
            : f["questions.json"] && !f["reponses.json"] ? "questions" : "en cours";
          // Tests successifs : essais/<n>/…
          const ns = [...new Set(Object.keys(f).map((k) => (k.match(/^essais\/(\d+)\//) || [])[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
          s.essais = await Promise.all(ns.map(async (n) => ({ n, demande: await json(s, `essais/${n}/demande.json`),
            resultat: await json(s, `essais/${n}/resultat.json`), termine: !!f[`essais/${n}/statut.json`] })));
          s.correctionEnCours = s.essais.some((e) => e.demande && !e.termine);
          s.ts = Date.UTC(+s.id.slice(0, 4), +s.id.slice(4, 6) - 1, +s.id.slice(6, 8), +s.id.slice(9, 11), +s.id.slice(11, 13));
        }));
      }
      seances.sort((a, b) => (a.id < b.id ? 1 : -1));
      this.donnees = { chargeLe: Date.now(), seances, impressions };
      return this.donnees;
    })();
    try { return await this.chargement; } finally { this.chargement = null; }
  },

  /** Enfants : ceux déclarés dans les réglages, plus ceux trouvés dans le dépôt. */
  enfants(seances) {
    const l = new Map();
    for (const e of Reglages.get().enfants || []) if (e.prenom) l.set(slug(e.prenom), { slug: slug(e.prenom), prenom: e.prenom, niveau: e.niveau });
    for (const s of seances) if (!l.has(s.enfant)) l.set(s.enfant, { slug: s.enfant, prenom: s.prenom || s.enfant.replace(/^./, (c) => c.toUpperCase()), niveau: s.niveau });
    return [...l.values()];
  },

  /** Résultat retenu pour une séance : le dernier test corrigé par Claude, sinon l'auto-évaluation. */
  resultat(s) {
    const e = [...(s.essais || [])].reverse().find((x) => x.resultat);
    return (e && e.resultat) || s.resultat || s.autoeval || null;
  },
  /** Tous les résultats d'une séance, dans l'ordre (pour voir la progression d'un test à l'autre). */
  resultats(s) {
    const l = (s.essais || []).filter((e) => e.resultat).map((e) => ({ r: e.resultat, n: e.n, court: e.demande && e.demande.type === "interro" ? "Interro" : `T${e.n}`,
      nom: e.demande && e.demande.type === "interro" ? "Interro en classe" : `Test ${e.n}`, detail: e.demande && e.demande.mode === "papier" ? "sur papier" : "dans l'appli",
      date: Parent.dateEssai(e) }));
    if (!l.length && s.resultat) l.push({ r: s.resultat, n: 1, court: "T1", nom: "Test 1", detail: "", date: Parent.dateEssai({ resultat: s.resultat }) });
    if (s.autoeval) l.push({ r: s.autoeval, nom: "Auto-évaluation", detail: "" });
    return l;
  },

  /** Date d'un test : celle du résultat, sinon celle de l'envoi. */
  dateEssai(e) {
    const d = (e.resultat && e.resultat.date) || (e.demande && e.demande.envoyee_le) || "";
    const t = Date.parse(String(d).slice(0, 10) + "T12:00:00"); return isFinite(t) ? t : null;
  },
  /** Tests corrigés par Claude (sans l'auto-évaluation). */
  tests(s) { return this.resultats(s).filter((x) => x.r.source === "claude" || x.nom.startsWith("Test") || x.nom.startsWith("Interro")); },
  /** « 3 tests : 15/20 → 6/10 → 6/10 » */
  progression(s) {
    const t = this.tests(s); if (!t.length) return "";
    return `${t.length} test${t.length > 1 ? "s" : ""} : ${t.map((x) => esc(x.r.note || "?")).join(" → ")}`;
  },
  /** Grille notion × test : l'état de chaque notion à chaque test, pour voir la progression. */
  grille(s, onglet) {
    const t = this.tests(s); if (!t.length) return "";
    const notions = []; for (const x of t) for (const n of x.r.notions || []) if (!notions.some((m) => m.toLowerCase() === String(n.notion).toLowerCase())) notions.push(String(n.notion));
    const cell = (x, nom) => { const n = (x.r.notions || []).find((m) => String(m.notion).toLowerCase() === nom.toLowerCase());
      return n ? `<span class="pastille ${n.etat}" title="${esc(n.commentaire || "")}">${{ acquis: "✓", fragile: "~", a_revoir: "✗" }[n.etat] || "?"}</span>` : `<span class="petit">–</span>`; };
    return `<div class="tableau grille"><table><thead><tr><th></th>${t.map((x) => `<th><button class="lien-test" data-corr="${onglet ? `corr${x.n}` : ""}">${x.court}</button></th>`).join("")}</tr></thead><tbody>
      <tr><td class="petit">Date</td>${t.map((x) => `<td class="petit">${x.date ? new Date(x.date).toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) : "–"}</td>`).join("")}</tr>
      <tr><td><b>Note</b></td>${t.map((x) => `<td><span class="badge note">${esc(x.r.note || "?")}</span></td>`).join("")}</tr>
      ${notions.map((nom) => `<tr><td>${esc(nom)}</td>${t.map((x) => `<td>${cell(x, nom)}</td>`).join("")}</tr>`).join("")}
      </tbody></table></div><p class="petit">✓ acquis · ~ fragile · ✗ à revoir. Touche un test pour voir sa correction.</p>`;
  },

  note20(res) {
    const m = String((res && res.note) || "").match(/(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)/);
    if (!m) return null;
    const v = parseFloat(m[1].replace(",", ".")) / parseFloat(m[2].replace(",", "."));
    return isFinite(v) ? v * 20 : null;
  },

  /** Points à revoir : la dernière évaluation de chaque notion compte (une notion redevenue « acquise » disparaît). */
  aRevoir(seances) {
    const vu = new Set(); const items = [];
    for (const s of seances) {
      const res = this.resultat(s); if (!res) continue;
      for (const n of res.notions || []) {
        const cle = `${s.matiere}|${String(n.notion).toLowerCase()}`; if (vu.has(cle)) continue; vu.add(cle);
        if (n.etat === "fragile" || n.etat === "a_revoir")
          items.push({ texte: n.notion, detail: n.commentaire || "", etat: n.etat, s, source: res.source === "claude" ? "Claude" : "auto-éval." });
      }
      if (res.source === "claude") for (const t of res.a_revoir || []) {
        const cle = `${s.matiere}|conseil|${String(t).toLowerCase()}`; if (vu.has(cle)) continue; vu.add(cle);
        items.push({ texte: t, detail: "", etat: "a_revoir", s, source: "Claude", conseil: true });
      }
    }
    return items;
  },

  /** Révisions prévues (J+3, J+10) : en retard de moins d'une semaine ou dans les 14 jours. */
  revisions(seances) {
    const auj = new Date(); auj.setHours(0, 0, 0, 0);
    const l = [];
    for (const s of seances) for (const d of (s.resume && s.resume.revisions) || []) {
      const t = Date.parse(String(d).slice(0, 10) + "T00:00:00"); if (!isFinite(t)) continue;
      const jours = Math.round((t - auj) / 864e5);
      if (jours >= -7 && jours <= 14) l.push({ t, jours, s });
    }
    return l.sort((a, b) => a.t - b.t);
  },
};

const jourCourt = (t) => new Date(t).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const quand = (j) => (j < 0 ? `en retard de ${-j} j` : j === 0 ? "aujourd'hui" : j === 1 ? "demain" : `dans ${j} j`);
const etatSeance = { termine: "", erreur: "⚠️ erreur", questions: "questions en attente", "en cours": "en cours" };

/** Le tableau de bord montre les corrigés : on le protège par le PIN parent (une fois par ouverture de l'appli). */
async function verifierParent() {
  const r = Reglages.get();
  if (!r.pin || sessionStorage.getItem("cc.parent-ok")) return true;
  const ok = await demanderPin("Espace parent");
  if (ok) sessionStorage.setItem("cc.parent-ok", "1");
  return ok;
}

async function avecDonnees(app, titre, force, rendu) {
  app.innerHTML = barre(titre.html, titre.opts) + `<main><div class="attente"><div class="roue"></div><p>Lecture du dépôt…</p></div></main>`;
  brancherRetour(app);
  try { rendu(await Parent.charger(force)); }
  catch (e) {
    $("main", app).innerHTML = `<div class="alerte">Impossible de lire le dépôt : ${esc(e.message)}</div>
      <button class="btn sec" onclick="location.hash='#/reglages'">Réglages</button>`;
  }
}

// ---------- Tableau de bord
async function ecranParent(app, force = false) {
  if (!Reglages.parent()) return Ecran.aller("#/", true);
  if (!(await verifierParent())) { app.innerHTML = barre("Espace parent", { retour: null, bleue: true }) + `<main><p>Code requis.</p><button class="btn" onclick="location.reload()">Réessayer</button></main>`; return; }
  if (!Reglages.ok()) {
    app.innerHTML = barre("Suivi des enfants", { retour: null, bleue: true, actions: `<button class="icone" id="reglages">⚙️</button>` })
      + `<main><div class="alerte">Termine d'abord les réglages (dépôt GitHub et liste des enfants).</div></main>`;
    $("#reglages").onclick = () => Ecran.aller("#/reglages"); return;
  }
  const locales = (await DB.all()).filter((s) => !["termine", "photos"].includes(s.statut));
  await avecDonnees(app, { html: "Suivi des enfants", opts: { retour: null, bleue: true,
    actions: `<button class="icone" id="actualiser" aria-label="Actualiser">⟳</button><button class="icone" id="reglages" aria-label="Réglages">⚙️</button>` } }, force, ({ seances, chargeLe, impressions = [] }) => {
    const enfants = Parent.enfants(seances);
    const prenomDe = (sl) => (enfants.find((e) => e.slug === sl) || {}).prenom || sl;
    const semaine = Date.now() - 7 * 864e5;
    $("main", app).innerHTML = `
      <button class="btn large" id="nouvelle">➕ Nouvelle séance</button>
      ${locales.length ? `<h2>En cours sur ce téléphone</h2>${locales.map((s) => `<div class="ligne-seance" data-local="${s.id}">
        <span style="font-size:24px">${emoji(s.matiere)}</span><div class="t"><b>${esc(s.prenom || "")} · ${esc(s.matiere)}</b>
        <span class="petit">${s.statut === "questions" ? "questions en attente" : s.statut === "erreur" ? "⚠️ erreur" : "en cours"}</span></div></div>`).join("")}` : ""}
      ${impressions.length ? `<h2>🖨️ À imprimer (${impressions.length})</h2>${impressions.map((x, i) => `<div class="ligne-seance a-imprimer" data-imp="${i}">
        <span style="font-size:24px">📄</span><div class="t"><b>${esc(prenomDe(x.enfant))} · ${esc(x.nom.split("_").slice(0, 2).join(" – ").replace(/-/g, " "))}</b>
        <span class="petit">${esc((x.nom.split("_")[4] || "document").replace(/-/g, " "))} · envoyé ${dateFr(x.ts, true)}</span></div></div>`).join("")}` : `<h2>🖨️ À imprimer</h2><p class="petit">Rien à imprimer. Quand un enfant touche 🖨️ › « Envoyer à imprimer à papa », le PDF arrive ici.</p>`}
      <h2>Enfants</h2>
      ${enfants.length ? enfants.map((e) => {
        const ls = seances.filter((s) => s.enfant === e.slug);
        const notes = ls.map((s) => Parent.note20(Parent.resultat(s))).filter((x) => x != null).slice(0, 10);
        const moy = notes.length ? (notes.reduce((a, b) => a + b, 0) / notes.length).toFixed(1).replace(".", ",") : null;
        const rev = Parent.revisions(ls).filter((x) => x.jours <= 1);
        const arv = Parent.aRevoir(ls);
        const der = ls[0];
        return `<div class="carte enfant" data-enfant="${esc(e.slug)}">
          <div class="rangee" style="justify-content:space-between"><b style="font-size:19px">${esc(e.prenom)}</b><span class="petit">${esc(e.niveau || "")}</span></div>
          <div class="tuiles">
            <div class="tuile"><b>${ls.filter((s) => s.ts >= semaine).length}</b><span>séances (7 j)</span></div>
            <div class="tuile"><b>${moy ?? "–"}</b><span>moyenne /20</span></div>
            <div class="tuile ${arv.length ? "alerte-t" : ""}"><b>${arv.length}</b><span>points à revoir</span></div>
            <div class="tuile ${rev.length ? "alerte-t" : ""}"><b>${rev.length}</b><span>révisions dues</span></div>
          </div>
          ${(() => { const nt = ls.reduce((a, s) => a + Parent.tests(s).length, 0), ns = ls.filter((s) => Parent.tests(s).length).length;
            return nt ? `<p class="petit" style="margin:8px 0 0">${nt} test${nt > 1 ? "s" : ""} corrigé${nt > 1 ? "s" : ""} sur ${ns} leçon${ns > 1 ? "s" : ""}${der && Parent.tests(der).length ? ` · dernière leçon : ${Parent.tests(der).map((x) => esc(x.r.note || "?")).join(" → ")}` : ""}</p>` : ""; })()}
          <p class="petit" style="margin:8px 0 0">${der ? `Dernière séance : ${jourCourt(der.ts)} · ${esc(der.matiere)}${der.theme ? " – " + esc(der.theme) : ""}` : "Aucune séance pour l'instant."}</p>
        </div>`;
      }).join("") : `<p class="petit">Aucun enfant : ajoute-les dans les réglages.</p>`}
      <p class="petit" style="text-align:center">Mis à jour ${new Date(chargeLe).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</p>`;
    $("#nouvelle").onclick = () => Ecran.aller("#/matieres");
    $$("[data-enfant]").forEach((c) => (c.onclick = () => Ecran.aller(`#/enfant/${encodeURIComponent(c.dataset.enfant)}`)));
    $$("[data-local]").forEach((c) => (c.onclick = () => Ecran.aller(`#/seance/${c.dataset.local}`)));
    $$("[data-imp]").forEach((c) => (c.onclick = () => ouvrirImpression(impressions[+c.dataset.imp], prenomDe, () => ecranParent(app, true))));
  });
  $("#actualiser").onclick = () => ecranParent(app, true);
  $("#reglages").onclick = () => Ecran.aller("#/reglages");
}

/** Un PDF envoyé par un enfant : l'ouvrir, l'imprimer (feuille de partage iOS › Imprimer), puis le retirer de la liste. */
function ouvrirImpression(x, prenomDe, apres) {
  const nomPdf = x.path.split("/").pop().replace(/^\d{8}-\d{6}(-\d{3})?_/, "");
  let blob = null;
  const recuperer = async () => blob || (blob = await new GitHub(Reglages.get()).lireBlob(x.path, "application/pdf"));
  modal(`<h3>📄 ${esc(prenomDe(x.enfant))}</h3><p class="petit">${esc(nomPdf)}<br>Envoyé ${dateFr(x.ts, true)}</p>
    <div class="actions" style="flex-direction:column;align-items:stretch">
      <button class="btn" id="imp-partager">🖨️ Imprimer / partager le PDF</button>
      <button class="btn sec" id="imp-ouvrir">Ouvrir le PDF</button>
      <button class="btn sec" id="imp-fait">✓ C'est imprimé : retirer de la liste</button>
      <button class="btn sec" id="annuler">Fermer</button></div><p class="msg" id="imp-msg"></p>`, (m, fermer) => {
    const msg = (t, err) => { const e = $("#imp-msg", m); e.textContent = t; e.className = "msg" + (err ? " erreur-txt" : ""); };
    $("#annuler", m).onclick = fermer;
    $("#imp-partager", m).onclick = async () => {
      try {
        msg("Téléchargement…"); const b = await recuperer(); if (!b) return msg("Ce PDF n'existe plus.", true);
        const f = new File([b], nomPdf, { type: "application/pdf" });
        if (navigator.canShare && navigator.canShare({ files: [f] })) { msg(""); await navigator.share({ files: [f], title: nomPdf }).catch(() => {}); }
        else { msg(""); const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = nomPdf; a.click(); }
      } catch (e) { msg(e.message, true); }
    };
    $("#imp-ouvrir", m).onclick = async () => {
      const w = window.open("", "_blank"); // ouverte tout de suite, sinon iOS bloque la fenêtre
      try {
        msg("Téléchargement…"); const b = await recuperer(); if (!b) { w && w.close(); return msg("Ce PDF n'existe plus.", true); }
        const u = URL.createObjectURL(b); msg("");
        if (w) w.location.href = u; else location.href = u;
      } catch (e) { w && w.close(); msg(e.message, true); }
    };
    $("#imp-fait", m).onclick = async () => {
      try { msg("Suppression…"); await new GitHub(Reglages.get()).supprimer(x.path, `imprimé ${x.path}`); fermer(); apres(); }
      catch (e) { msg(e.message, true); }
    };
  });
}

// ---------- Fiche d'un enfant
async function ecranEnfant(app, slugEnfant, force = false) {
  if (!Reglages.parent() || !(await verifierParent())) return Ecran.aller("#/", true);
  const d = Parent.donnees; const e0 = d && Parent.enfants(d.seances).find((x) => x.slug === slugEnfant);
  await avecDonnees(app, { html: esc(e0 ? e0.prenom : slugEnfant), opts: { retour: "#/parent",
    actions: `<button class="icone" id="actualiser" aria-label="Actualiser">⟳</button>` } }, force, ({ seances }) => {
    const e = Parent.enfants(seances).find((x) => x.slug === slugEnfant) || { prenom: slugEnfant };
    const ls = seances.filter((s) => s.enfant === slugEnfant);
    const arv = Parent.aRevoir(ls);
    const rev = Parent.revisions(ls);
    const avecRes = ls.filter((s) => Parent.resultat(s));
    const parMatiere = {}; for (const s of ls) parMatiere[s.matiere] = (parMatiere[s.matiere] || 0) + 1;
    $("h1", app).textContent = e.prenom;
    $("main", app).innerHTML = `
      <h2>À revoir avec ${esc(e.prenom)}</h2>
      ${arv.length ? arv.slice(0, 12).map((x) => `<div class="point ${x.etat}" data-s="${esc(x.s.id)}">
          <div><b>${esc(x.texte)}</b>${x.detail ? `<div class="petit">${esc(x.detail)}</div>` : ""}
          <div class="petit">${emoji(x.s.matiere)} ${esc(x.s.matiere)}${x.s.theme ? " – " + esc(x.s.theme) : ""} · ${jourCourt(x.s.ts)} · ${x.source}</div></div>
          <span class="badge ${x.etat === "fragile" ? "moyen" : "ko"}">${x.conseil ? "conseil" : ETATS[x.etat]}</span></div>`).join("")
        : `<p class="petit">Rien à signaler : aucun résultat ne montre de notion fragile.</p>`}
      ${arv.length > 12 ? `<p class="petit">… et ${arv.length - 12} autres.</p>` : ""}
      <h2>Révisions prévues</h2>
      ${rev.length ? rev.map((x) => `<div class="ligne-seance ${x.jours < 0 ? "retard" : ""}" data-s="${esc(x.s.id)}"><span style="font-size:22px">${emoji(x.s.matiere)}</span>
          <div class="t"><b>${esc(x.s.matiere)}${x.s.theme ? " – " + esc(x.s.theme) : ""}</b><span class="petit">${jourCourt(x.t)} · ${quand(x.jours)}</span></div></div>`).join("")
        : `<p class="petit">Aucune révision prévue dans les 14 prochains jours.</p>`}
      <h2>Résultats${avecRes.length ? ` (${ls.reduce((a, s) => a + Parent.tests(s).length, 0)} tests)` : ""}</h2>
      ${avecRes.length ? `<div class="tableau"><table><thead><tr><th>Date</th><th>Leçon et test</th><th>Résultat</th></tr></thead><tbody>
        ${avecRes.map((s) => Parent.resultats(s).map((x, i) => `<tr data-s="${esc(s.id)}"><td>${x.date ? jourCourt(x.date) : i === 0 ? jourCourt(s.ts) : ""}</td>
          <td>${i === 0 ? `${emoji(s.matiere)} <b>${esc(s.theme || s.matiere)}</b>` : ""}<div class="petit">${esc(x.nom)}${x.detail ? " · " + x.detail : ""}</div></td>
          <td>${badgesResultat(x.r)}</td></tr>`).join("")).join("")}</tbody></table></div>`
        : `<p class="petit">Pas encore de résultat : après les exercices, ${esc(e.prenom)} peut faire « Mon résultat » ou « Faire corriger par Claude ».</p>`}
      <h2>Cours travaillés (${ls.length})</h2>
      <p class="petit">${Object.entries(parMatiere).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${emoji(m)} ${esc(m)} : ${n}`).join(" · ") || "—"}</p>
      ${ls.map((s) => `<div class="ligne-seance" data-s="${esc(s.id)}"><span style="font-size:24px">${emoji(s.matiere)}</span>
        <div class="t"><b>${esc(s.matiere)}${s.theme ? " – " + esc(s.theme) : ""}</b>
        <span class="petit">${jourCourt(s.ts)}${etatSeance[s.etat] ? " · " + etatSeance[s.etat] : ""}${s.correctionEnCours ? " · correction en cours" : ""}</span>
        ${Parent.progression(s) ? `<span class="petit"><b>${Parent.progression(s)}</b></span>` : ""}
        ${badgesResultat(Parent.resultat(s))}</div></div>`).join("") || `<p class="petit">Aucune séance.</p>`}`;
    $$("[data-s]", app).forEach((c) => (c.onclick = () => Ecran.aller(`#/distant/${encodeURIComponent(slugEnfant)}/${c.dataset.s}/0`)));

  });
  $("#actualiser").onclick = () => ecranEnfant(app, slugEnfant, true);
}

// ---------- Documents d'une séance (lus dans le dépôt, sans verrou de corrigé pour le parent)
async function ecranDistant(app, slugEnfant, id, onglet) {
  if (!Reglages.parent() || !(await verifierParent())) return Ecran.aller("#/", true);
  slugEnfant = decodeURIComponent(slugEnfant);
  const { seances } = await Parent.charger();
  const s = seances.find((x) => x.enfant === slugEnfant && x.id === id);
  if (!s) return Ecran.aller(`#/enfant/${encodeURIComponent(slugEnfant)}`, true);
  const dispo = [];
  const ajout = (cle, nom, fichier) => { if (s.fichiers[fichier]) dispo.push({ cle, nom, fichier }); };
  ajout("cours", "Cours", "cours.md"); ajout("fiche", "Fiche de révision", "fiche.md");
  ajout("test1", "Exercices", "exercices.md"); ajout("corrige", "Corrigé", "corrige.md");
  for (const e of s.essais || []) {
    const interro = e.demande && e.demande.type === "interro";
    ajout(`copie${e.n}`, interro ? "Copie interro" : `Copie ${e.n}`, `essais/${e.n}/copie.md`);
    ajout(`corr${e.n}`, interro ? "Correction interro" : `Correction ${e.n}`, `essais/${e.n}/correction.md`);
    ajout(`test${e.n + 1}`, `Test ${e.n + 1}`, `essais/${e.n}/test_suivant.md`);
    ajout(`corrige${e.n + 1}`, `Corrigé ${e.n + 1}`, `essais/${e.n}/corrige_suivant.md`);
  }
  ajout("legacy", "Correction", "correction.md"); ajout("bilan", "Bilan parent", "bilan.md");
  const r = Parent.resultat(s);
  const dOnglet = dispo.find((x) => x.cle === onglet) || dispo[Math.min(+onglet || 0, dispo.length - 1)];
  app.innerHTML = barre(`${emoji(s.matiere)} ${esc(s.theme || s.matiere)}`, { retour: `#/enfant/${encodeURIComponent(slugEnfant)}`,
    actions: dispo.length ? `<button class="icone" id="pdf" aria-label="Imprimer">🖨️</button>` : "" })
    + (dispo.length ? `<nav class="onglets">${dispo.map((d) => `<button class="${d === dOnglet ? "actif" : ""}" data-c="${d.cle}">${d.nom}</button>`).join("")}</nav>` : "")
    + `<main><div class="carte pas-imprime"><b>${esc(s.prenom || slugEnfant)}</b> · ${jourCourt(s.ts)} · ${esc(s.niveau)}
        ${s.resume && s.resume.notions ? `<div class="petit" style="margin-top:6px">Notions : ${s.resume.notions.map(esc).join(" · ")}</div>` : ""}
        ${Parent.tests(s).length ? `<h3 style="margin:12px 0 6px">${Parent.tests(s).length > 1 ? `${Parent.tests(s).length} tests passés` : "1 test passé"}</h3>${Parent.grille(s, true)}` : ""}
        ${s.autoeval ? `<div style="margin-top:6px"><span class="petit">Auto-évaluation :</span> ${badgesResultat(s.autoeval)}</div>` : ""}
        ${s.etat !== "termine" ? `<p class="petit">Séance ${etatSeance[s.etat] || s.etat} : les documents ne sont pas encore prêts.</p>` : ""}</div>
      <div id="contenu"></div></main>`;
  brancherRetour(app);
  $$(".onglets button").forEach((b) => (b.onclick = () => Ecran.aller(`#/distant/${encodeURIComponent(slugEnfant)}/${id}/${b.dataset.c}`, true)));
  $(".onglets .actif")?.scrollIntoView({ inline: "center", block: "nearest" });
  $("#pdf")?.addEventListener("click", () => window.print());
  $$(".lien-test", app).forEach((b) => b.dataset.corr && dispo.some((x) => x.cle === b.dataset.corr)
    && (b.onclick = () => Ecran.aller(`#/distant/${encodeURIComponent(slugEnfant)}/${id}/${b.dataset.corr}`, true)));
  const d = dOnglet; if (!d) return;
  $("#contenu").innerHTML = `<p class="petit">Chargement…</p>`;
  try {
    const md = await new GitHub(Reglages.get()).lireSha(`${s.dir}/${d.fichier}`, s.fichiers[d.fichier]);
    $("#contenu").innerHTML = rendreDoc(md || "", `${d.nom} – ${[s.matiere, s.theme].filter(Boolean).join(" – ")}`, `${s.prenom || slugEnfant} · ${s.niveau} · ${jourCourt(s.ts)}`);
  } catch (e) { $("#contenu").innerHTML = `<div class="alerte">${esc(e.message)}</div>`; }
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
