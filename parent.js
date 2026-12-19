/* Mode parent : tableau de bord par enfant, construit à partir du dépôt GitHub
 * (toutes les séances, quel que soit le téléphone qui les a lancées). */
"use strict";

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
          s.correctionEnCours = !!f["correction/demande.json"] && !f["statut_correction.json"];
          s.ts = Date.UTC(+s.id.slice(0, 4), +s.id.slice(4, 6) - 1, +s.id.slice(6, 8), +s.id.slice(9, 11), +s.id.slice(11, 13));
        }));
      }
      seances.sort((a, b) => (a.id < b.id ? 1 : -1));
      this.donnees = { chargeLe: Date.now(), seances };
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

  /** Résultat retenu pour une séance : la correction de Claude prime sur l'auto-évaluation. */
  resultat(s) { return s.resultat || s.autoeval || null; },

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
      if (s.resultat) for (const t of s.resultat.a_revoir || []) {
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
    actions: `<button class="icone" id="actualiser" aria-label="Actualiser">⟳</button><button class="icone" id="reglages" aria-label="Réglages">⚙️</button>` } }, force, ({ seances, chargeLe }) => {
    const enfants = Parent.enfants(seances);
    const semaine = Date.now() - 7 * 864e5;
    $("main", app).innerHTML = `
      <button class="btn large" id="nouvelle">➕ Nouvelle séance</button>
      ${locales.length ? `<h2>En cours sur ce téléphone</h2>${locales.map((s) => `<div class="ligne-seance" data-local="${s.id}">
        <span style="font-size:24px">${emoji(s.matiere)}</span><div class="t"><b>${esc(s.prenom || "")} · ${esc(s.matiere)}</b>
        <span class="petit">${s.statut === "questions" ? "questions en attente" : s.statut === "erreur" ? "⚠️ erreur" : "en cours"}</span></div></div>`).join("")}` : ""}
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
          <p class="petit" style="margin:8px 0 0">${der ? `Dernière séance : ${jourCourt(der.ts)} · ${esc(der.matiere)}${der.theme ? " – " + esc(der.theme) : ""}` : "Aucune séance pour l'instant."}</p>
        </div>`;
      }).join("") : `<p class="petit">Aucun enfant : ajoute-les dans les réglages.</p>`}
      <p class="petit" style="text-align:center">Mis à jour ${new Date(chargeLe).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</p>`;
    $("#nouvelle").onclick = () => Ecran.aller("#/matieres");
    $$("[data-enfant]").forEach((c) => (c.onclick = () => Ecran.aller(`#/enfant/${encodeURIComponent(c.dataset.enfant)}`)));
    $$("[data-local]").forEach((c) => (c.onclick = () => Ecran.aller(`#/seance/${c.dataset.local}`)));
  });
  $("#actualiser").onclick = () => ecranParent(app, true);
  $("#reglages").onclick = () => Ecran.aller("#/reglages");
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
      <h2>Résultats</h2>
      ${avecRes.length ? `<div class="tableau"><table><thead><tr><th>Date</th><th>Leçon</th><th>Résultat</th></tr></thead><tbody>
        ${avecRes.map((s) => { const r = Parent.resultat(s); return `<tr data-s="${esc(s.id)}"><td>${jourCourt(s.ts)}</td>
          <td>${emoji(s.matiere)} ${esc(s.theme || s.matiere)}<div class="petit">${r.source === "claude" ? (r.type === "interro" ? "interro corrigée par Claude" : "corrigé par Claude") : "auto-évaluation"}</div></td>
          <td>${badgesResultat(r)}</td></tr>`; }).join("")}</tbody></table></div>`
        : `<p class="petit">Pas encore de résultat : après les exercices, ${esc(e.prenom)} peut faire « Mon résultat » ou « Faire corriger par Claude ».</p>`}
      <h2>Cours travaillés (${ls.length})</h2>
      <p class="petit">${Object.entries(parMatiere).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${emoji(m)} ${esc(m)} : ${n}`).join(" · ") || "—"}</p>
      ${ls.map((s) => `<div class="ligne-seance" data-s="${esc(s.id)}"><span style="font-size:24px">${emoji(s.matiere)}</span>
        <div class="t"><b>${esc(s.matiere)}${s.theme ? " – " + esc(s.theme) : ""}</b>
        <span class="petit">${jourCourt(s.ts)}${etatSeance[s.etat] ? " · " + etatSeance[s.etat] : ""}${s.correctionEnCours ? " · correction en cours" : ""}</span>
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
  const dispo = DOCS.filter((d) => s.fichiers[d.fichier]);
  const r = Parent.resultat(s);
  app.innerHTML = barre(`${emoji(s.matiere)} ${esc(s.theme || s.matiere)}`, { retour: `#/enfant/${encodeURIComponent(slugEnfant)}`,
    actions: dispo.length ? `<button class="icone" id="pdf" aria-label="Imprimer">🖨️</button>` : "" })
    + (dispo.length ? `<nav class="onglets">${dispo.map((d, i) => `<button class="${i === onglet ? "actif" : ""}" data-i="${i}">${d.nom}</button>`).join("")}</nav>` : "")
    + `<main><div class="carte pas-imprime"><b>${esc(s.prenom || slugEnfant)}</b> · ${jourCourt(s.ts)} · ${esc(s.niveau)}
        ${s.resume && s.resume.notions ? `<div class="petit" style="margin-top:6px">Notions : ${s.resume.notions.map(esc).join(" · ")}</div>` : ""}
        ${r ? `<div style="margin-top:6px">${badgesResultat(r)}</div>` : ""}
        ${s.etat !== "termine" ? `<p class="petit">Séance ${etatSeance[s.etat] || s.etat} : les documents ne sont pas encore prêts.</p>` : ""}</div>
      <div id="contenu"></div></main>`;
  brancherRetour(app);
  $$(".onglets button").forEach((b) => (b.onclick = () => Ecran.aller(`#/distant/${encodeURIComponent(slugEnfant)}/${id}/${b.dataset.i}`, true)));
  $("#pdf")?.addEventListener("click", () => window.print());
  const d = dispo[Math.min(onglet, dispo.length - 1)]; if (!d) return;
  $("#contenu").innerHTML = `<p class="petit">Chargement…</p>`;
  try {
    const md = await new GitHub(Reglages.get()).lireSha(`${s.dir}/${d.fichier}`, s.fichiers[d.fichier]);
    $("#contenu").innerHTML = rendreDoc(md || "", `${d.nom} – ${[s.matiere, s.theme].filter(Boolean).join(" – ")}`, `${s.prenom || slugEnfant} · ${s.niveau} · ${jourCourt(s.ts)}`);
  } catch (e) { $("#contenu").innerHTML = `<div class="alerte">${esc(e.message)}</div>`; }
}
