'use strict';

/* Mes Notes, étape 1.
   Les notes vivent dans IndexedDB, sur l’appareil. Rien n’est envoyé ailleurs. */

(() => {

/* ================= 1. Outils ================= */

const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const JOUR = 864e5;
const GARDE = 30;                                        // jours dans les suppressions récentes
const BORD = 24;                                         // zone du geste « retour », en pixels
const DEFAUT = 'notes', TOUTES = '*', CORBEILLE = '-';   // identifiants réservés

const pl = (n, mot) => `${n} ${mot}${n > 1 ? 's' : ''}`;
const borne = (v, min, max) => Math.min(max, Math.max(min, v));
const uid = () => crypto.randomUUID ? crypto.randomUUID()
  : Array.from(crypto.getRandomValues(new Uint8Array(16)), o => o.toString(16).padStart(2, '0')).join('');

function h(balise, attributs, ...enfants) {
  const e = document.createElement(balise);
  for (const [cle, v] of Object.entries(attributs || {})) {
    if (v == null || v === false) continue;
    if (cle === 'texte') e.textContent = v;
    else if (cle.startsWith('on')) e.addEventListener(cle.slice(2), v);
    else e.setAttribute(cle, v === true ? '' : v);
  }
  e.append(...enfants.flat().filter(x => x != null && x !== false && x !== ''));
  return e;
}

function ico(nom) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg'), u = document.createElementNS(ns, 'use');
  s.setAttribute('class', 'ico');
  s.setAttribute('aria-hidden', 'true');
  u.setAttribute('href', '#i-' + nom);
  s.append(u);
  return s;
}

/* Texte sans accents ni majuscules, pour chercher « ete » et trouver « Été ». */
const repli = s => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
  .replace(/œ/g, 'oe').replace(/æ/g, 'ae').replace(/[‘’]/g, '\'');

function zones(texte, mots) {
  let plie = ''; const places = [], z = [];
  for (let i = 0; i < texte.length; i++) for (const c of repli(texte[i])) { plie += c; places.push(i); }
  for (const m of mots) {
    for (let k = plie.indexOf(m); k >= 0; k = plie.indexOf(m, k + m.length)) z.push([places[k], places[k + m.length - 1] + 1]);
  }
  return z.sort((a, b) => a[0] - b[0]);
}

function marquer(texte, mots) {
  if (!mots || !mots.length) return [texte];
  const morceaux = []; let p = 0;
  for (const [a, b] of zones(texte, mots)) {
    if (a < p) continue;
    morceaux.push(texte.slice(p, a), h('mark', { texte: texte.slice(a, b) }));
    p = b;
  }
  return [...morceaux, texte.slice(p)];
}

/* Dates */
const LANGUE = (navigator.languages || []).find(l => /^fr(-|$)/i.test(l)) || 'fr-FR';
const format = o => { const f = new Intl.DateTimeFormat(LANGUE, o); return t => f.format(t); };
const heure = format({ hour: '2-digit', minute: '2-digit' });
const jourSemaine = format({ weekday: 'long' });
const dateCourte = format({ day: 'numeric', month: 'short', year: 'numeric' });
const moisLong = format({ month: 'long' });
const dateLongue = format({ day: 'numeric', month: 'long', year: 'numeric' });
const minuit = t => new Date(t).setHours(0, 0, 0, 0);
const ecartJours = t => Math.round((minuit(Date.now()) - minuit(t)) / JOUR);
const joursRestants = n => borne(Math.ceil((n.supprimee + GARDE * JOUR - Date.now()) / JOUR), 1, GARDE);

function groupeDe(t) {
  const e = ecartJours(t);
  if (e <= 0) return 'Aujourd’hui';
  if (e === 1) return 'Hier';
  if (e <= 7) return '7 derniers jours';
  if (e <= 30) return '30 derniers jours';
  const d = new Date(t), m = moisLong(d);
  return d.getFullYear() === new Date().getFullYear() ? m[0].toUpperCase() + m.slice(1) : String(d.getFullYear());
}

function quand(t) {
  const e = ecartJours(t);
  return e <= 0 ? heure(t) : e === 1 ? 'Hier' : e < 7 ? jourSemaine(t) : dateCourte(t);
}

/* Après un glissement ou un appui long, le « clic » qui suit ne doit rien ouvrir. */
let clicAvale = false;
const avalerClic = () => { clicAvale = true; };
app.addEventListener('pointerdown', () => { clicAvale = false; }, true);
for (const t of ['pointerup', 'pointercancel']) app.addEventListener(t, () => setTimeout(() => { clicAvale = false; }, 350), true);
app.addEventListener('click', e => {
  if (!clicAvale) return;
  clicAvale = false;
  e.preventDefault();
  e.stopPropagation();
}, true);
document.addEventListener('touchstart', () => {}, { passive: true });   // active les effets « :active » sur iOS

/* ================= 2. Stockage ================= */

const Base = (() => {
  let ouverture = null;

  function ouvrir() {
    if (ouverture) return ouverture;
    ouverture = new Promise((ok, ko) => {
      const r = indexedDB.open('mes-notes', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('notes', { keyPath: 'id' });
        r.result.createObjectStore('dossiers', { keyPath: 'id' });
        r.result.createObjectStore('reglages', { keyPath: 'cle' });
      };
      r.onsuccess = () => {
        const d = r.result;
        d.onversionchange = () => { d.close(); ouverture = null; };
        d.onclose = () => { ouverture = null; };
        ok(d);
      };
      r.onerror = () => { ouverture = null; ko(r.error); };
    });
    return ouverture;
  }

  /* iOS coupe parfois la connexion quand l’app dort : on rouvre et on réessaie une fois. */
  async function agir(magasin, mode, travail) {
    for (let essai = 1; ; essai++) {
      let d = null;
      try {
        d = await ouvrir();
        return await new Promise((ok, ko) => {
          const t = d.transaction(magasin, mode);
          const r = travail(t.objectStore(magasin));
          t.oncomplete = () => ok(r && r.result);
          t.onerror = t.onabort = () => ko(t.error || new Error('écriture interrompue'));
        });
      } catch (e) {
        if (d) { d.close(); ouverture = null; }
        if (essai === 2) throw e;
      }
    }
  }

  return {
    tout: m => agir(m, 'readonly', s => s.getAll()),
    ecrire: (m, objets) => agir(m, 'readwrite', s => { for (const o of objets) s.put(o); }),
    retirer: (m, cles) => agir(m, 'readwrite', s => { for (const c of cles) s.delete(c); })
  };
})();

const etat = {
  notes: new Map(),
  dossiers: new Map(),
  reglages: { tri: {}, sauvegarde: 0 },
  dossier: null,      // dossier affiché
  modif: false,       // écran des dossiers en mode « Modifier »
  choix: null         // notes choisies (Set), ou null
};

const CHAMPS = ['id', 'dossier', 'html', 'titre', 'apercu', 'texte', 'creee', 'modifiee', 'epinglee', 'supprimee'];
const fiche = n => Object.fromEntries(CHAMPS.map(c => [c, n[c]]));

function panne(e) {
  console.error(e);
  toast('Enregistrement impossible. Vérifie l’espace libre de l’appareil.', { duree: 9000 });
}
const garder = notes => Base.ecrire('notes', notes.map(fiche)).then(() => true, e => { panne(e); return false; });
const garderDossiers = l => Base.ecrire('dossiers', l).catch(panne);
const garderReglages = () => Base.ecrire('reglages', [{ cle: 'reglages', ...etat.reglages }]).catch(panne);

/* ================= 3. Panneaux, questions et messages ================= */

let minuteurToast = 0;
function toast(texte, { action, f, duree = 4500 } = {}) {
  const t = $('#toast'), cacher = () => t.classList.remove('visible');
  t.replaceChildren(h('span', { texte }));
  if (action) t.append(h('button', { texte: action, onclick: () => { cacher(); f(); } }));
  t.classList.add('visible');
  clearTimeout(minuteurToast);
  minuteurToast = setTimeout(cacher, duree);
}

const Panneau = (() => {
  const voile = $('#voile'), feuille = $('#feuille');
  let actif = null, g = null;

  function fermer() {
    if (!actif) return;
    if (actif.contains(document.activeElement)) document.activeElement.blur();
    actif.classList.remove('ouvert');
    actif.style.transform = '';
    actif.inert = true;
    actif = null;
    voile.classList.remove('ouvert');
    Nav.geler(false);
  }

  function ouvrir(id, titre, contenu) {
    fermer();
    if (document.activeElement) document.activeElement.blur();
    actif = $(id);
    actif.replaceChildren(...contenu.filter(Boolean));
    actif.setAttribute('aria-label', titre);
    actif.inert = false;
    actif.classList.add('ouvert');
    voile.classList.add('ouvert');
    Nav.geler(true);
    actif.focus({ preventScroll: true });
  }

  voile.addEventListener('click', fermer);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') fermer(); });

  /* On peut aussi tirer la feuille vers le bas pour la fermer. */
  feuille.addEventListener('pointerdown', e => {
    if (e.target.closest('.poignee')) { g = { id: e.pointerId, y: e.clientY }; feuille.setPointerCapture(e.pointerId); }
  });
  feuille.addEventListener('pointermove', e => {
    if (!g || g.id !== e.pointerId) return;
    feuille.classList.add('tire');
    feuille.style.transform = `translateY(${Math.max(0, e.clientY - g.y)}px)`;
  });
  const lacher = e => {
    if (!g || g.id !== e.pointerId) return;
    const dy = e.clientY - g.y;
    g = null;
    feuille.classList.remove('tire');
    feuille.style.transform = '';
    if (e.type === 'pointerup' && dy > 70) fermer();
  };
  feuille.addEventListener('pointerup', lacher);
  feuille.addEventListener('pointercancel', lacher);

  return { ouvrir, fermer, ouvert: () => !!actif };
})();

const poignee = titre => h('div', { class: 'poignee' }, h('i'), titre && h('h2', { texte: titre }));

function menu(titre, lignes, pied) {
  const corps = lignes.filter(Boolean).map(l => {
    if (l === '-') return h('hr');
    if (typeof l === 'string') return h('h3', { texte: l });
    return h('button', { class: 'ligne' + (l.danger ? ' danger' : ''), 'aria-pressed': l.coche == null ? null : String(l.coche), onclick: () => { Panneau.fermer(); l.f(); } },
      ico(l.i), h('span', { texte: l.t }), l.detail && h('small', { texte: l.detail }), l.coche && ico('ok'));
  });
  Panneau.ouvrir('#feuille', titre, [poignee(titre), h('div', { class: 'corps' }, corps, pied && h('p', { class: 'pied', texte: pied }))]);
}

function saisir({ titre, valeur = '', place = '', bouton = 'OK', verifier, ok }) {
  const champ = h('input', { type: 'text', value: valeur, placeholder: place, maxlength: 60, enterkeyhint: 'done', autocomplete: 'off', 'aria-label': titre });
  const erreur = h('p', { class: 'erreur', role: 'alert' });
  const valider = e => {
    e.preventDefault();
    const v = champ.value.trim(), souci = v ? verifier && verifier(v) : 'Il faut un nom.';
    if (souci) { erreur.textContent = souci; champ.focus(); return; }
    Panneau.fermer();
    ok(v);
  };
  Panneau.ouvrir('#dialogue', titre, [h('form', { onsubmit: valider },
    h('h2', { texte: titre }), champ, erreur,
    h('div', { class: 'reponses' }, h('button', { type: 'button', texte: 'Annuler', onclick: Panneau.fermer }), h('button', { type: 'submit', class: 'fort', texte: bouton })))]);
  champ.focus({ preventScroll: true });
  champ.select();
}

function confirmer({ titre, texte, bouton, ok }) {
  Panneau.ouvrir('#dialogue', titre, [
    h('h2', { texte: titre }), texte && h('p', { texte }),
    h('div', { class: 'reponses' }, h('button', { texte: 'Annuler', onclick: Panneau.fermer }), h('button', { class: 'danger', texte: bouton, onclick: () => { Panneau.fermer(); ok(); } }))]);
}

function informer(titre, texte) {
  Panneau.ouvrir('#dialogue', titre, [h('h2', { texte: titre }), h('p', { texte }), h('div', { class: 'reponses' }, h('button', { class: 'fort', texte: 'OK', onclick: Panneau.fermer }))]);
}

/* ================= 4. Navigation ================= */

const Nav = (() => {
  const ecrans = { dossiers: $('#e-dossiers'), liste: $('#e-liste'), recherche: $('#e-recherche'), note: $('#e-note') };
  const pile = ['dossiers'];
  let g = null;
  const haut = () => pile[pile.length - 1];

  function poser({ anime = true, figes = [] } = {}) {
    for (const nom in ecrans) {
      const e = ecrans[nom], devant = nom === haut();
      e.classList.toggle('fige', !anime || figes.includes(nom));
      e.classList.toggle('actif', devant);
      e.classList.toggle('derriere', !devant && pile.includes(nom));
      e.inert = !devant;
      e.style.transform = e.style.visibility = '';
    }
    app.scrollLeft = app.scrollTop = 0;
    memoriser();
    setTimeout(ajuster, 80);
  }

  /* Pour rouvrir l’app là où on l’avait laissée. */
  function memoriser() {
    try {
      localStorage.setItem('mes-notes:endroit', JSON.stringify({
        dossier: pile.includes('liste') ? etat.dossier : null,
        note: haut() === 'note' ? Editeur.id() : null
      }));
    } catch { /* sans importance */ }
  }

  function pousser(nom, { anime = true, dessous = null } = {}) {
    if (haut() === nom) return memoriser();
    const figes = [];
    if (dessous && !pile.includes(dessous)) { pile.push(dessous); figes.push(dessous); }
    pile.push(nom);
    poser({ anime, figes });
  }

  function retour() {
    const nom = haut();
    if (nom === 'dossiers') return;
    if (nom === 'note') Editeur.quitter();
    if (nom === 'recherche') Recherche.quitter();
    if (nom === 'liste') etat.choix = null;
    pile.pop();
    rafraichir();
    poser();
  }

  /* Glisser depuis le bord gauche pour revenir en arrière. */
  app.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button || e.clientX > BORD || Panneau.ouvert() || etat.choix) return;
    if (haut() === 'liste' || haut() === 'note') g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, actif: false };
  }, true);
  app.addEventListener('pointermove', e => {
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x, dy = Math.abs(e.clientY - g.y);
    if (!g.actif) {
      if (dy > 10 && dy > dx) { g = null; return; }
      if (dx < 10) return;
      g.actif = true;
      avalerClic();
      if (haut() === 'note') { Editeur.enregistrer(); rafraichir(); }
      g.dessus = ecrans[haut()];
      g.dessous = ecrans[pile[pile.length - 2]];
      g.dessus.classList.add('fige');
      g.dessous.classList.add('fige');
      g.dessous.style.visibility = 'visible';
      app.setPointerCapture(e.pointerId);
    }
    const p = borne(dx / app.clientWidth, 0, 1);
    g.dessus.style.transform = `translateX(${p * 100}%)`;
    g.dessous.style.transform = `translateX(${(p - 1) * 28}%)`;
  });
  const lacher = e => {
    if (!g || g.id !== e.pointerId) return;
    const { actif, x, t } = g, dx = e.clientX - x;
    g = null;
    if (!actif) return;
    const vite = dx / Math.max(1, e.timeStamp - t) > .45;
    if (e.type === 'pointerup' && (dx > app.clientWidth * .38 || (vite && dx > 40))) retour(); else poser();
  };
  app.addEventListener('pointerup', lacher);
  app.addEventListener('pointercancel', lacher);

  return { pousser, retour, haut, contient: nom => pile.includes(nom), geler: v => { ecrans[haut()].inert = v; } };
})();

for (const b of document.querySelectorAll('[data-retour]')) b.addEventListener('click', Nav.retour);

/* Le petit titre apparaît dans la barre quand le grand a défilé. */
for (const e of document.querySelectorAll('.ecran')) {
  const grand = $('.grand', e);
  if (!grand) continue;
  new IntersectionObserver(([x]) => $('.barre', e).classList.toggle('compact', !x.isIntersecting && x.boundingClientRect.top < x.rootBounds?.bottom),
    { root: $('.defile', e), rootMargin: '-26px 0px 0px 0px' }).observe(grand);
}

/* Le clavier de l’iPhone recouvre la page sans la réduire : on cale l’app sur la partie visible. */
const vue = window.visualViewport;
function ajuster() {
  if (!vue || vue.scale > 1.01) return;
  const a = document.activeElement, saisie = !!a && (a.isContentEditable || a.tagName === 'INPUT');
  const clavier = saisie && document.documentElement.clientHeight - vue.height > 100;
  app.classList.toggle('clavier', clavier);
  app.style.top = clavier ? vue.offsetTop + 'px' : '';
  app.style.height = clavier ? vue.height + 'px' : '';
  if (window.scrollY) window.scrollTo(0, 0);
  if (clavier) Editeur.suivreCurseur();
}
if (vue) { vue.addEventListener('resize', ajuster); vue.addEventListener('scroll', ajuster); }
document.addEventListener('focusin', () => setTimeout(ajuster, 60));
document.addEventListener('focusout', () => setTimeout(ajuster, 60));

/* ================= 5. Dossiers ================= */

const enfantsDe = parent => [...etat.dossiers.values()].filter(d => (d.parent || null) === (parent || null))
  .sort((a, b) => a.ordre - b.ordre || a.nom.localeCompare(b.nom, LANGUE));
const descendance = id => [id, ...enfantsDe(id).flatMap(d => descendance(d.id))];

function arbre(tout = false, parent = null, prof = 0, res = []) {
  for (const d of enfantsDe(parent)) {
    const parentDe = enfantsDe(d.id).length > 0;
    res.push({ d, prof, parentDe });
    if (parentDe && (tout || !d.ferme)) arbre(tout, d.id, prof + 1, res);
  }
  return res;
}

const nomDossier = id => id === TOUTES ? 'Toutes les notes' : id === CORBEILLE ? 'Suppressions récentes' : (etat.dossiers.get(id) || { nom: 'Notes' }).nom;

function rendreDossiers() {
  const compte = new Map(); let total = 0, jetees = 0;
  for (const n of etat.notes.values()) {
    if (n.neuve) continue;
    if (n.supprimee) { jetees++; continue; }
    total++;
    compte.set(n.dossier, (compte.get(n.dossier) || 0) + 1);
  }
  const ligne = ({ id, nom, icone, n, prof = 0, plis = null, options = false, classe = '' }) => {
    const li = h('li', { class: 'dossier ' + classe, 'data-id': id },
      h('button', { class: 'ouvrir', 'aria-label': n == null ? nom : `${nom}, ${pl(n, 'note')}` },
        ico(icone), h('span', { class: 'nom', texte: nom }), n != null && h('span', { class: 'guide' }), n != null && h('span', { class: 'nb', texte: n })),
      options ? h('button', { class: 'pli options', 'aria-label': `Options de ${nom}` }, ico('points'))
        : plis != null ? h('button', { class: 'pli', 'aria-expanded': String(plis), 'aria-label': `Sous-dossiers de ${nom}` }, ico('chevron'))
        : h('span', { class: 'pli' }, ico('chevron')));
    li.style.setProperty('--prof', prof);
    return li;
  };

  $('#resume').textContent = `${pl(total, 'note')} · ${pl(etat.dossiers.size, 'dossier')}`;
  $('#b-modifier').textContent = etat.modif ? 'OK' : 'Modifier';
  $('#b-modifier').classList.toggle('fort', etat.modif);
  $('#sommaire').replaceChildren(
    h('li', { class: 'inter', texte: 'Sur cet appareil' }),
    ligne({ id: TOUTES, nom: 'Toutes les notes', icone: 'toutes', n: total }),
    ...arbre(etat.modif).map(({ d, prof, parentDe }) => ligne({ id: d.id, nom: d.nom, icone: 'dossier', n: compte.get(d.id) || 0, prof, plis: parentDe ? !d.ferme : null, options: etat.modif })),
    ...(jetees ? [ligne({ id: CORBEILLE, nom: 'Suppressions récentes', icone: 'corbeille', n: jetees, classe: 'jetees' })] : [])
  );
}

$('#sommaire').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.closest('li').dataset.id;
  if (etat.modif && etat.dossiers.has(id)) menuDossier(id);
  else if (b.classList.contains('pli')) {
    const d = etat.dossiers.get(id);
    d.ferme = !d.ferme;
    garderDossiers([d]);
    rendreDossiers();
  } else ouvrirDossier(id);
});
$('#b-nouveau-dossier').addEventListener('click', () => creerDossier(null));
$('#b-modifier').addEventListener('click', () => { etat.modif = !etat.modif; rendreDossiers(); });

const nomPris = (nom, parent, sauf) => enfantsDe(parent).some(d => d.id !== sauf && repli(d.nom) === repli(nom)) && 'Ce nom existe déjà ici.';

function creerDossier(parent, ok) {
  saisir({
    titre: parent ? 'Nouveau sous-dossier' : 'Nouveau dossier', place: 'Nom du dossier', bouton: 'Créer',
    verifier: nom => nomPris(nom, parent),
    ok: nom => {
      const d = { id: uid(), nom, parent: parent || null, ordre: Math.max(-1, ...enfantsDe(parent).map(x => x.ordre)) + 1, creee: Date.now(), ferme: false };
      const p = etat.dossiers.get(parent);
      if (p) p.ferme = false;
      etat.dossiers.set(d.id, d);
      garderDossiers(p ? [d, p] : [d]);
      if (ok) ok(d.id); else rafraichir();
    }
  });
}

function menuDossier(id) {
  const d = etat.dossiers.get(id);
  if (!d) return;
  const freres = enfantsDe(d.parent), k = freres.indexOf(d), libre = id !== DEFAUT;
  menu(d.nom, [
    { i: 'nouveau-dossier', t: 'Nouveau sous-dossier', f: () => creerDossier(id) },
    libre && { i: 'renommer', t: 'Renommer', f: () => renommerDossier(id) },
    libre && { i: 'deplacer', t: 'Déplacer', f: () => deplacerDossier(id) },
    k > 0 && { i: 'haut', t: 'Monter', f: () => decalerDossier(id, -1) },
    k < freres.length - 1 && { i: 'bas', t: 'Descendre', f: () => decalerDossier(id, 1) },
    libre && '-',
    libre && { i: 'corbeille', t: 'Supprimer', danger: true, f: () => supprimerDossier(id) }
  ], libre ? '' : 'Le dossier « Notes » reçoit les notes sans dossier : il ne se renomme pas et ne se supprime pas.');
}

function renommerDossier(id) {
  const d = etat.dossiers.get(id);
  saisir({ titre: 'Renommer le dossier', valeur: d.nom, bouton: 'Renommer', verifier: nom => nomPris(nom, d.parent, id), ok: nom => { d.nom = nom; garderDossiers([d]); rafraichir(); } });
}

function decalerDossier(id, pas) {
  const d = etat.dossiers.get(id), freres = enfantsDe(d.parent), k = freres.indexOf(d);
  freres.splice(k, 1);
  freres.splice(k + pas, 0, d);
  freres.forEach((x, i) => { x.ordre = i; });
  garderDossiers(freres);
  rafraichir();
}

function deplacerDossier(id) {
  const d = etat.dossiers.get(id);
  choisirDossier({
    titre: `Déplacer « ${d.nom} »`, actuel: d.parent, sans: new Set(descendance(id)), racine: true,
    ok: vers => {
      if (vers === d.parent) return;
      const souci = nomPris(d.nom, vers, id);
      if (souci) { informer('Déplacement impossible', `Un dossier « ${d.nom} » existe déjà à cet endroit.`); return; }
      d.ordre = Math.max(-1, ...enfantsDe(vers).map(x => x.ordre)) + 1;
      d.parent = vers;
      garderDossiers([d]);
      rafraichir();
    }
  });
}

function supprimerDossier(id) {
  const d = etat.dossiers.get(id), ids = new Set(descendance(id));
  const notes = [...etat.notes.values()].filter(n => ids.has(n.dossier) && !n.supprimee);
  confirmer({
    titre: `Supprimer « ${d.nom} » ?`, bouton: 'Supprimer',
    texte: [ids.size === 2 && 'Son sous-dossier sera supprimé aussi.', ids.size > 2 && `Ses ${ids.size - 1} sous-dossiers seront supprimés aussi.`,
      !notes.length ? 'Il ne contient aucune note.' : notes.length === 1 ? `Sa note restera ${GARDE} jours dans les suppressions récentes.` : `Ses ${notes.length} notes resteront ${GARDE} jours dans les suppressions récentes.`].filter(Boolean).join(' '),
    ok: () => {
      const t = Date.now();
      for (const n of notes) n.supprimee = t;
      for (const x of ids) etat.dossiers.delete(x);
      if (notes.length) garder(notes);
      Base.retirer('dossiers', [...ids]).catch(panne);
      if (Nav.haut() === 'liste') Nav.retour(); else rafraichir();
    }
  });
}

function choisirDossier({ titre, actuel, sans = new Set(), racine = false, ok }) {
  const choisir = id => { Panneau.fermer(); ok(id); };
  const ligne = (id, nom, icone, prof = 0) => {
    const b = h('button', { class: 'ligne', onclick: () => choisir(id) }, ico(icone), h('span', { texte: nom }), id === actuel && ico('ok'));
    b.style.setProperty('--prof', prof);
    return b;
  };
  Panneau.ouvrir('#feuille', titre, [poignee(titre), h('div', { class: 'corps' },
    racine && ligne(null, 'Aucun dossier (premier niveau)', 'toutes'),
    arbre(true).filter(x => !sans.has(x.d.id)).map(({ d, prof }) => ligne(d.id, d.nom, 'dossier', prof)),
    !racine && h('hr'),
    !racine && h('button', { class: 'ligne', onclick: () => creerDossier(null, ok) }, ico('nouveau-dossier'), h('span', { texte: 'Nouveau dossier' })))]);
}

/* ================= 6. Liste des notes ================= */

const triDe = id => ({ par: 'modifiee', inverse: false, groupes: true, ...etat.reglages.tri[id] });
function changerTri(id, quoi) {
  etat.reglages.tri[id] = { ...triDe(id), ...quoi };
  garderReglages();
  rendreListe();
}

function notesDe(id) {
  return [...etat.notes.values()].filter(n => !n.neuve && (id === CORBEILLE ? n.supprimee : !n.supprimee && (id === TOUTES || n.dossier === id)));
}

function trier(liste, { par, inverse }) {
  const sens = inverse ? -1 : 1;
  const ordre = new Intl.Collator(LANGUE, { numeric: true, sensitivity: 'base' });
  return liste.sort((a, b) => sens * (par === 'titre' ? ordre.compare(a.titre, b.titre) : b[par] - a[par]));
}

function rang(n, { champ = 'modifiee', dossier = false, mots = null } = {}) {
  const date = n.supprimee ? 'Encore ' + pl(joursRestants(n), 'jour') : quand(n[champ]);
  const choisi = !!etat.choix && etat.choix.has(n.id);
  return h('li', { class: 'rang' + (n.epinglee && !n.supprimee ? ' epinglee' : '') + (choisi ? ' choisi' : ''), 'data-id': n.id },
    h('div', { class: 'carte', role: 'button', tabindex: '0', 'aria-pressed': etat.choix ? String(choisi) : null },
      h('i', { class: 'marque' }),
      h('div', { class: 'quoi' },
        h('strong', null, marquer(n.titre || 'Nouvelle note', mots)),
        h('span', null, h('time', { texte: date }), marquer(mots ? extrait(n, mots) : n.apercu || 'Pas d’autre texte', mots)),
        dossier && h('em', { texte: nomDossier(n.dossier) }))));
}

/* Un bout du texte autour du mot cherché. */
function extrait(n, mots) {
  const corps = n.texte.split('\n').slice(1).join(' '), plie = repli(corps);
  const places = mots.map(m => plie.indexOf(m)).filter(k => k >= 0);
  if (!places.length) return n.apercu || 'Pas d’autre texte';
  const debut = Math.max(0, Math.min(...places) - 22);
  return (debut ? '…' : '') + corps.slice(debut, debut + 160);
}

function rendreListe() {
  const id = etat.dossier;
  if (id == null) return;
  const jetees = id === CORBEILLE, tri = jetees ? { par: 'supprimee' } : triDe(id);
  const champ = tri.par === 'creee' ? 'creee' : 'modifiee';
  const notes = trier(notesDe(id), tri), epinglees = jetees ? [] : notes.filter(n => n.epinglee);
  const el = $('#liste'), lignes = [];
  let dernier = null;
  const inter = t => { if (t !== dernier) lignes.push(h('li', { class: 'inter', texte: t })); dernier = t; };
  const poser = n => lignes.push(rang(n, { champ, dossier: id === TOUTES }));

  if (epinglees.length) { inter('Épinglées'); epinglees.forEach(poser); }
  for (const n of notes) {
    if (epinglees.includes(n)) continue;
    if (!jetees && tri.par !== 'titre' && tri.groupes) inter(groupeDe(n[champ]));
    else if (epinglees.length) inter('Notes');
    poser(n);
  }
  Glisse.oublier();
  el.classList.toggle('choix', !!etat.choix);
  el.replaceChildren(...lignes);

  $('#titre-liste').textContent = $('#e-liste .barre-titre').textContent = nomDossier(id);
  $('#rien').hidden = notes.length > 0;
  $('#rien strong').textContent = jetees ? 'Rien à récupérer' : 'Page blanche';
  $('#rien p').textContent = jetees ? '' : 'Touche le crayon pour écrire une note.';
  majChoix(notes.length);
}

function majChoix(total = notesDe(etat.dossier).length) {
  const jetees = etat.dossier === CORBEILLE, c = etat.choix, k = c ? c.size : 0;
  $('#sous-liste').textContent = c ? (k ? `${pl(k, 'note')} ${k > 1 ? 'choisies' : 'choisie'}` : 'Touche les notes à choisir')
    : jetees ? `Effacées pour de bon après ${GARDE} jours` : pl(total, 'note');
  $('#b-liste').hidden = !!c || (jetees && !total);
  $('#b-tout').hidden = $('#b-fin-choix').hidden = !c;
  $('#dock-liste').hidden = $('#chercher-liste').hidden = !!c || jetees;
  $('#dock-choix').hidden = !c;
  $('#dock-corbeille').hidden = !jetees || !!c || !total;
  $('#b-tout').textContent = c && k === total && total ? 'Aucune' : 'Tout choisir';
  const g = $('#b-choix-gauche'), d = $('#b-choix-droite');
  g.disabled = d.disabled = !k;
  g.replaceChildren(ico(jetees ? 'recuperer' : 'deplacer'), h('span', { texte: jetees ? 'Récupérer' : 'Déplacer' }));
  d.replaceChildren(ico('corbeille'), h('span', { texte: jetees ? 'Effacer' : 'Supprimer' }));
}

function rafraichir() {
  rendreDossiers();
  rendreListe();
  if (Nav.contient('recherche')) Recherche.chercher();
}

function ouvrirDossier(id, { anime = true } = {}) {
  etat.dossier = id;
  etat.choix = null;
  rendreListe();
  $('#e-liste .defile').scrollTop = 0;
  Nav.pousser('liste', { anime });
}

/* Ce qu’on peut faire d’une note, ou de plusieurs */
const prendre = ids => ids.map(id => etat.notes.get(id)).filter(Boolean);
const finChoix = () => { etat.choix = null; };

function epingler(ids) {
  const notes = prendre(ids), oui = notes.some(n => !n.epinglee);
  for (const n of notes) n.epinglee = oui ? Date.now() : 0;
  garder(notes);
  rafraichir();
}

function supprimer(ids) {
  const notes = prendre(ids), t = Date.now();
  for (const n of notes) n.supprimee = t;
  garder(notes);
  finChoix();
  rafraichir();
  toast(notes.length > 1 ? `${notes.length} notes supprimées` : 'Note supprimée', {
    action: 'Annuler',
    f: () => { for (const n of notes) n.supprimee = 0; garder(notes); rafraichir(); }
  });
}

function recuperer(ids) {
  const notes = prendre(ids);
  for (const n of notes) { n.supprimee = 0; if (!etat.dossiers.has(n.dossier)) n.dossier = DEFAUT; }
  garder(notes);
  finChoix();
  rafraichir();
  toast(notes.length > 1 ? `${notes.length} notes récupérées` : `Note récupérée dans « ${nomDossier(notes[0].dossier)} »`);
}

function effacer(ids, ok) {
  const notes = prendre(ids);
  if (!notes.length) return;
  confirmer({
    titre: notes.length > 1 ? `Effacer ${notes.length} notes ?` : 'Effacer cette note ?',
    texte: 'Elle ne pourra plus être récupérée.'.replace('Elle ne pourra', notes.length > 1 ? 'Elles ne pourront' : 'Elle ne pourra').replace('récupérée', notes.length > 1 ? 'récupérées' : 'récupérée'),
    bouton: 'Effacer',
    ok: () => {
      for (const n of notes) etat.notes.delete(n.id);
      Base.retirer('notes', notes.map(n => n.id)).catch(panne);
      finChoix();
      if (ok) ok(); else rafraichir();
    }
  });
}

function deplacer(ids, ok) {
  const notes = prendre(ids);
  choisirDossier({
    titre: notes.length > 1 ? `Déplacer ${notes.length} notes` : 'Déplacer la note', actuel: notes.length === 1 ? notes[0].dossier : undefined,
    ok: vers => {
      for (const n of notes) n.dossier = vers;
      garder(notes.filter(n => !n.neuve));
      finChoix();
      rafraichir();
      if (ok) ok();
      toast(`Rangé dans « ${nomDossier(vers)} »`);
    }
  });
}

function partager(n) {
  const texte = versTexte(lireHtml(n.html));
  if (navigator.share) navigator.share({ title: n.titre || 'Note', text: texte }).catch(() => {});
  else navigator.clipboard.writeText(texte).then(() => toast('Texte copié'), () => toast('Partage impossible ici'));
}

function menuNote(id) {
  const n = etat.notes.get(id);
  if (!n) return;
  menu(n.titre || 'Nouvelle note', n.supprimee ? [
    { i: 'recuperer', t: 'Récupérer', f: () => recuperer([id]) },
    { i: 'corbeille', t: 'Effacer pour de bon', danger: true, f: () => effacer([id]) }
  ] : [
    { i: 'ruban', t: n.epinglee ? 'Désépingler' : 'Épingler', f: () => epingler([id]) },
    { i: 'deplacer', t: 'Déplacer', f: () => deplacer([id]) },
    { i: 'partager', t: 'Partager le texte', f: () => partager(n) },
    '-',
    { i: 'corbeille', t: 'Supprimer', danger: true, f: () => supprimer([id]) }
  ]);
}

$('#b-liste').addEventListener('click', () => {
  const id = etat.dossier, t = triDe(id), vrai = etat.dossiers.has(id);
  const choisir = { i: 'choisir', t: 'Choisir des notes', f: () => { etat.choix = new Set(); rendreListe(); } };
  if (id === CORBEILLE) return menu(nomDossier(id), [choisir, { i: 'corbeille', t: 'Tout effacer', danger: true, f: () => effacer(notesDe(CORBEILLE).map(n => n.id)) }]);
  menu(nomDossier(id), [
    choisir,
    vrai && { i: 'nouveau-dossier', t: 'Nouveau sous-dossier', f: () => creerDossier(id) },
    vrai && id !== DEFAUT && { i: 'renommer', t: 'Renommer le dossier', f: () => renommerDossier(id) },
    'Trier par',
    { i: 'modif', t: 'Date de modification', coche: t.par === 'modifiee', f: () => changerTri(id, { par: 'modifiee' }) },
    { i: 'creation', t: 'Date de création', coche: t.par === 'creee', f: () => changerTri(id, { par: 'creee' }) },
    { i: 'renommer', t: 'Titre', coche: t.par === 'titre', f: () => changerTri(id, { par: 'titre' }) },
    '-',
    { i: 'inverser', t: 'Inverser l’ordre', coche: t.inverse, f: () => changerTri(id, { inverse: !t.inverse }) },
    t.par !== 'titre' && { i: 'groupes', t: 'Regrouper par date', coche: t.groupes, f: () => changerTri(id, { groupes: !t.groupes }) },
    vrai && id !== DEFAUT && '-',
    vrai && id !== DEFAUT && { i: 'corbeille', t: 'Supprimer le dossier', danger: true, f: () => supprimerDossier(id) }
  ]);
});
$('#b-fin-choix').addEventListener('click', () => { finChoix(); rendreListe(); });
$('#b-tout').addEventListener('click', () => {
  const ids = notesDe(etat.dossier).map(n => n.id);
  etat.choix = new Set(etat.choix.size === ids.length ? [] : ids);
  rendreListe();
});
$('#b-choix-gauche').addEventListener('click', () => { const ids = [...etat.choix]; etat.dossier === CORBEILLE ? recuperer(ids) : deplacer(ids); });
$('#b-choix-droite').addEventListener('click', () => { const ids = [...etat.choix]; etat.dossier === CORBEILLE ? effacer(ids) : supprimer(ids); });
$('#b-vider').addEventListener('click', () => effacer(notesDe(CORBEILLE).map(n => n.id)));

/* ================= 7. Gestes sur les notes ================= */

function gestesDe(n) {
  return n.supprimee ? {
    gauche: [{ i: 'recuperer', t: 'Récupérer', c: 'vert', f: () => recuperer([n.id]) }],
    droite: [{ i: 'corbeille', t: 'Effacer', c: 'brique', question: true, f: () => effacer([n.id]) }]
  } : {
    gauche: [{ i: 'ruban', t: n.epinglee ? 'Désépingler' : 'Épingler', c: 'vert', f: () => epingler([n.id]) }],
    droite: [{ i: 'deplacer', t: 'Déplacer', c: 'ardoise', f: () => deplacer([n.id]) }, { i: 'corbeille', t: 'Supprimer', c: 'brique', f: () => supprimer([n.id]) }]
  };
}

const Glisse = (() => {
  const LARGEUR = 82;
  let ouvert = null, ouvertA = 0, g = null;

  function poser(r, x) {
    r.lastElementChild.style.transform = x ? `translateX(${x}px)` : '';
    const f = $('.fond', r);
    if (!f) return;
    f.firstElementChild.style.width = Math.max(0, x) + 'px';
    f.lastElementChild.style.width = Math.max(0, -x) + 'px';
  }
  function garnir(r) {
    if ($('.fond', r)) return;
    const { gauche, droite } = gestesDe(etat.notes.get(r.dataset.id));
    const bouton = (a, principal) => h('button', { class: a.c + (principal ? ' principal' : ''), tabindex: '-1', onclick: () => { fermer(); a.f(); } }, ico(a.i), h('span', { texte: a.t }));
    r.prepend(h('div', { class: 'fond', 'aria-hidden': 'true' },
      h('div', { class: 'g' }, gauche.map((a, k) => bouton(a, k === 0))),
      h('div', { class: 'd' }, droite.map((a, k) => bouton(a, k === droite.length - 1)))));
  }
  const arreter = (r, x) => { poser(r, x); ouvert = x ? r : null; ouvertA = x; };
  const fermer = () => { if (ouvert) arreter(ouvert, 0); };

  function brancher(liste) {
    liste.addEventListener('pointerdown', e => {
      const c = e.target.closest('.carte'), r = c && c.parentElement;
      if (ouvert && r !== ouvert) { if (!e.target.closest('.fond')) { fermer(); avalerClic(); } return; }
      if (!c || e.button || !e.isPrimary || etat.choix || e.clientX <= BORD) return;
      g = { id: e.pointerId, r, x: e.clientX, y: e.clientY, t: e.timeStamp, base: r === ouvert ? ouvertA : 0, actif: false };
    });
    liste.addEventListener('pointermove', e => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (!g.actif) {
        if (Math.hypot(dx, dy) < 9) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.25) { g = null; return; }
        g.actif = true;
        avalerClic();
        garnir(g.r);
        g.r.classList.add('glisse');
        g.r.lastElementChild.setPointerCapture(e.pointerId);
      }
      const l = g.r.offsetWidth, x = borne(g.base + dx, -l, l);
      poser(g.r, x);
      $('.d', g.r).classList.toggle('plein', x < -l * .56);
    });
    const lacher = e => {
      if (!g || e.pointerId !== g.id) return;
      const { r, base, actif, t } = g, dx = e.clientX - g.x, x = base + dx, v = dx / Math.max(1, e.timeStamp - t);
      g = null;
      if (!actif) { if (r === ouvert && e.type === 'pointerup') { fermer(); avalerClic(); } return; }
      r.classList.remove('glisse');
      const n = etat.notes.get(r.dataset.id), l = r.offsetWidth;
      if (!n || e.type !== 'pointerup' || (base && Math.sign(dx) !== Math.sign(base) && Math.abs(dx) > 22)) return arreter(r, 0);
      const { gauche, droite } = gestesDe(n), derniere = droite[droite.length - 1];
      if (x < -l * .56) { arreter(r, 0); if (!derniere.question) poser(r, -l); setTimeout(derniere.f, derniere.question ? 0 : 180); }
      else if (x > l * .45) { arreter(r, 0); setTimeout(gauche[0].f, 180); }
      else if (x < -34 || (x < 0 && v < -.4)) arreter(r, -LARGEUR * droite.length);
      else if (x > 34 || (x > 0 && v > .4)) arreter(r, LARGEUR * gauche.length);
      else arreter(r, 0);
    };
    liste.addEventListener('pointerup', lacher);
    liste.addEventListener('pointercancel', lacher);
    liste.closest('.defile').addEventListener('scroll', fermer, { passive: true });

    liste.addEventListener('click', e => {
      const c = e.target.closest('.carte');
      if (!c) return;
      const r = c.parentElement, id = r.dataset.id;
      if (!etat.choix) return ouvrirNote(id, { mots: Nav.haut() === 'recherche' ? Recherche.mots() : null });
      etat.choix.has(id) ? etat.choix.delete(id) : etat.choix.add(id);
      r.classList.toggle('choisi', etat.choix.has(id));
      c.setAttribute('aria-pressed', String(etat.choix.has(id)));
      majChoix();
    });
    liste.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('carte')) { e.preventDefault(); e.target.click(); }
    });
    appuiLong(liste, '.rang', r => { if (!etat.choix) { g = null; menuNote(r.dataset.id); } });
  }
  return { brancher, oublier: () => { ouvert = null; } };
})();

function appuiLong(zone, selecteur, f) {
  let m = 0, x = 0, y = 0;
  const stop = () => { clearTimeout(m); m = 0; };
  zone.addEventListener('pointerdown', e => {
    stop();
    const el = e.target.closest(selecteur);
    if (!el || e.button) return;
    x = e.clientX; y = e.clientY;
    m = setTimeout(() => { m = 0; avalerClic(); f(el); }, 480);
  });
  zone.addEventListener('pointermove', e => { if (m && Math.hypot(e.clientX - x, e.clientY - y) > 9) stop(); });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) zone.addEventListener(t, stop);
  zone.addEventListener('contextmenu', e => {
    const el = e.target.closest(selecteur);
    if (!el) return;
    e.preventDefault();
    stop();
    if (!Panneau.ouvert()) f(el);
  });
}

Glisse.brancher($('#liste'));
Glisse.brancher($('#resultats'));
appuiLong($('#sommaire'), '.dossier', li => { if (etat.dossiers.has(li.dataset.id)) menuDossier(li.dataset.id); });

/* ================= 8. Texte et lignes =================
   Une note est une suite de lignes : <div data-t="type" data-i="retrait" data-c="1">.
   Tout ce qui entre (note, collage, sauvegarde) passe par versBlocs, qui ne garde
   que ces lignes et les balises b, i, u, s et a. */

const TYPES = new Set(['title', 'h2', 'h3', 'mono', 'quote', 'ul', 'dash', 'ol', 'check']);
const LISTES = new Set(['ul', 'dash', 'ol', 'check']);
const TITRES = new Set(['title', 'h2', 'h3']);
const TYPE_DE = { H1: 'title', H2: 'h2', H3: 'h3', H4: 'h3', H5: 'h3', H6: 'h3', PRE: 'mono', BLOCKQUOTE: 'quote' };
const BLOCS = new Set('ADDRESS ARTICLE ASIDE BLOCKQUOTE CENTER DD DETAILS DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TBODY TFOOT THEAD TR UL'.split(' '));
const IGNORES = new Set('SCRIPT STYLE TEMPLATE HEAD META LINK TITLE NOSCRIPT SVG MATH IFRAME OBJECT EMBED CANVAS VIDEO AUDIO SELECT TEXTAREA BUTTON INPUT IMG PICTURE'.split(' '));
const lienSur = u => u && /^\s*(https?:|mailto:|tel:)/i.test(u) ? u.trim() : null;

function ligneVide(t = '') {
  const d = document.createElement('div');
  if (t) d.dataset.t = t;
  d.append(document.createElement('br'));
  return d;
}

function versBlocs(racine, { etranger = false, blancs = false, points = [] } = {}) {
  const lignes = [], pos = points.map(() => null);
  let cur = null;

  const ouvrir = ctx => { cur = { ctx, el: document.createElement('div'), n: 0, fini: false, blanc: false }; lignes.push(cur); };
  const ecrire = (s, ctx, m) => {
    if (!cur || cur.fini) ouvrir(cur ? cur.ctx : ctx);
    let x = document.createTextNode(s);
    for (const b of ['s', 'u', 'i', 'b']) if (m[b]) { const e = document.createElement(b); e.append(x); x = e; }
    if (m.a) { const a = document.createElement('a'); a.href = m.a; if (m.auto) a.dataset.a = '1'; a.append(x); x = a; }
    cur.el.append(x);
    cur.n += s.length;
  };

  /* Retient où se trouvait le curseur, pour le remettre au même endroit. */
  const noter = (n, o) => points.forEach((p, k) => {
    if (!pos[k] && p.n === n && p.o === o) pos[k] = cur ? { b: lignes.length - 1, o: cur.n } : { b: lignes.length, o: 0 };
  });

  const texte = (node, ctx, m) => {
    const s = node.data;
    if (etranger && !ctx.pre) {
      let t = s.replace(/[\t\n\f\r ]+/g, ' ');
      if ((!cur || cur.fini || !cur.n || cur.blanc) && t[0] === ' ') t = t.slice(1);
      if (t) { ecrire(t, ctx, m); cur.blanc = t.endsWith(' '); }
      return;
    }
    let debut = 0;
    s.split('\n').forEach((bout, k) => {
      if (k) { if (!cur || cur.fini) ouvrir(cur ? cur.ctx : ctx); cur.fini = true; }
      points.forEach((p, j) => {
        if (pos[j] || p.n !== node || p.o < debut || p.o > debut + bout.length) return;
        pos[j] = !cur || cur.fini ? { b: lignes.length, o: p.o - debut } : { b: lignes.length - 1, o: cur.n + p.o - debut };
      });
      if (bout) ecrire(bout, ctx, m);
      debut += bout.length + 1;
    });
  };

  const contexte = (node, nom, ctx) => {
    const d = node.dataset, t = d.t, retrait = borne(parseInt(d.i, 10) || 0, 0, 6);
    if (!etranger) {
      if (t || node.parentNode === racine) return { t: TYPES.has(t) ? t : TYPE_DE[nom] || '', i: retrait, c: d.c === '1' };
      return ctx;
    }
    const pre = ctx.pre || nom === 'PRE' || /white-space:\s*(pre|break-spaces)/i.test(node.getAttribute('style') || '');
    if (nom === 'UL' || nom === 'OL') {
      return { ...ctx, pre, liste: LISTES.has(t) ? t : /dash/i.test(node.className) ? 'dash' : nom === 'OL' ? 'ol' : 'ul', prof: ctx.prof == null ? 0 : ctx.prof + 1 };
    }
    if (nom === 'LI') {
      const boite = node.querySelector(':scope > input[type="checkbox"], :scope > label > input[type="checkbox"], :scope > p > input[type="checkbox"]');
      return { ...ctx, pre, t: boite ? 'check' : ctx.liste || 'ul', i: d.i ? retrait : borne(ctx.prof || 0, 0, 6), c: d.c === '1' || (!!boite && boite.hasAttribute('checked')) };
    }
    if (TYPE_DE[nom]) return { ...ctx, pre, t: TYPE_DE[nom], i: 0, c: false };
    return { ...ctx, pre, i: d.i ? retrait : ctx.i };
  };

  const marques = (node, nom, m) => {
    const k = { ...m };
    if (nom === 'B' || nom === 'STRONG') k.b = true;
    else if (nom === 'I' || nom === 'EM') k.i = true;
    else if (nom === 'U' || nom === 'INS') k.u = true;
    else if (nom === 'S' || nom === 'STRIKE' || nom === 'DEL') k.s = true;
    else if (nom === 'A') { const u = lienSur(node.getAttribute('href')); if (u) { k.a = u; k.auto = node.dataset.a === '1'; } }
    if (etranger) {
      const st = node.getAttribute('style') || '';
      if (/font-weight:\s*(bold|[6-9]\d\d)/i.test(st)) k.b = true;
      else if (/font-weight:\s*(normal|[1-5]\d\d)/i.test(st)) k.b = false;
      if (/font-style:\s*italic/i.test(st)) k.i = true;
      if (/text-decoration[^;]*line-through/i.test(st)) k.s = true;
      if (!k.a && /text-decoration[^;]*underline/i.test(st)) k.u = true;
    }
    return k;
  };

  const enfants = (node, ctx, m) => {
    let i = 0;
    for (const e of node.childNodes) { noter(node, i++); visiter(e, ctx, m); }
    noter(node, i);
  };
  const visiter = (node, ctx, m) => {
    if (node.nodeType === 3) return texte(node, ctx, m);
    if (node.nodeType !== 1) return;
    const nom = node.nodeName.toUpperCase();
    if (IGNORES.has(nom)) return;
    if (nom === 'BR') { if (!cur || cur.fini) ouvrir(cur ? cur.ctx : ctx); cur.fini = true; return; }
    if (nom === 'TD' || nom === 'TH') {
      if (cur && cur.n) ecrire('\t', ctx, {});
      return enfants(node, { ...ctx, cellule: true }, m);
    }
    if (!BLOCS.has(nom) || ctx.cellule) return enfants(node, ctx, marques(node, nom, m));
    cur = null;
    const c = contexte(node, nom, ctx), avant = lignes.length;
    enfants(node, c, m);
    if (lignes.length === avant && !etranger && node.parentNode === racine) ouvrir(c);
    cur = null;
  };
  enfants(racine, { t: '', i: 0, c: false, pre: blancs }, {});

  const els = lignes.map(({ el, ctx }) => {
    if (ctx.t) el.dataset.t = ctx.t;
    if (ctx.i && !TITRES.has(ctx.t) && ctx.t !== 'mono') el.dataset.i = ctx.i;
    if (ctx.t === 'check' && ctx.c) el.dataset.c = '1';
    fusionner(el);
    if (!el.textContent) el.replaceChildren(document.createElement('br'));
    return el;
  });
  return { els, pos: pos.map(p => p || { b: 0, o: 0 }) };
}

/* <b>a</b><b>b</b> devient <b>ab</b> */
function fusionner(el) {
  for (let e = el.firstChild; e;) {
    const s = e.nextSibling;
    if (s && e.nodeType === 1 && s.nodeType === 1 && e.nodeName === s.nodeName && e.nodeName !== 'BR' && (e.nodeName !== 'A' || e.href === s.href)) {
      e.append(...s.childNodes);
      s.remove();
      continue;
    }
    if (e.nodeType === 1) fusionner(e);
    e = s;
  }
  el.normalize();
}

/* 1. a. i. selon la profondeur */
function numero(n, prof) {
  if (prof % 3 === 0) return String(n);
  let s = '';
  if (prof % 3 === 1) { for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(97 + (n - 1) % 26) + s; return s; }
  for (const [v, r] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) while (n >= v) { s += r; n -= v; }
  return s;
}
function renumeroter(lignes) {
  const compte = [];
  for (const b of lignes) {
    const i = +b.dataset.i || 0;
    if (b.dataset.t !== 'ol') { compte.length = Math.min(compte.length, i); if (b.dataset.n) delete b.dataset.n; continue; }
    compte.length = i + 1;
    compte[i] = (compte[i] || 0) + 1;
    const v = numero(compte[i], i);
    if (b.dataset.n !== v) b.dataset.n = v;
  }
}

function resumer(lignes) {
  const l = Array.from(lignes, b => b.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return { titre: (l[0] || '').slice(0, 160), apercu: l.slice(1, 4).join(' ').slice(0, 200), texte: l.join('\n') };
}

const lireHtml = html => {
  const { els } = versBlocs(new DOMParser().parseFromString(html, 'text/html').body);
  renumeroter(els);
  return els;
};

function versTexte(lignes) {
  return Array.from(lignes, b => {
    const { t, i, c, n } = b.dataset;
    const puce = t === 'check' ? (c ? '☑ ' : '☐ ') : t === 'ul' ? '• ' : t === 'dash' ? '– ' : t === 'ol' ? n + '. ' : '';
    return '   '.repeat(+i || 0) + puce + b.textContent;
  }).join('\n');
}

function depuisTexte(s) {
  return s.replace(/\r\n?/g, '\n').split('\n').map(l => {
    const m = /^([ \t]*)([☐□☑✓✔•◦▪])\s+(.*)$/.exec(l), d = ligneVide(m ? ('•◦▪'.includes(m[2]) ? 'ul' : 'check') : '');
    if (m && '☑✓✔'.includes(m[2])) d.dataset.c = '1';
    if (m && m[1]) d.dataset.i = borne(Math.round(m[1].replace(/\t/g, '   ').length / 3), 1, 6);
    const texte = m ? m[3] : l;
    if (texte) d.textContent = texte;
    return d;
  });
}

/* HTML classique (h1, ul, li…) pour coller proprement dans une autre app. */
function versHtml(lignes) {
  const racine = document.createElement('div');
  racine.dataset.mn = '1';
  let pile = [];
  for (const b of lignes) {
    const t = b.dataset.t, i = +b.dataset.i || 0, contenu = [...b.cloneNode(true).childNodes];
    if (LISTES.has(t)) {
      while (pile.length && (pile[pile.length - 1].i > i || (pile[pile.length - 1].i === i && pile[pile.length - 1].t !== t))) pile.pop();
      let haut = pile[pile.length - 1];
      if (!haut || haut.i < i) {
        const el = document.createElement(t === 'ol' ? 'ol' : 'ul');
        if (t === 'dash' || t === 'check') el.dataset.t = t;
        (haut ? haut.el.lastElementChild : racine).append(el);
        pile.push(haut = { el, t, i });
      }
      const li = document.createElement('li');
      if (i) li.dataset.i = i;
      if (b.dataset.c) li.dataset.c = '1';
      li.append(...contenu);
      haut.el.append(li);
    } else {
      pile = [];
      const e = document.createElement({ title: 'h1', h2: 'h2', h3: 'h3', mono: 'pre', quote: 'blockquote' }[t] || 'p');
      if (i) e.dataset.i = i;
      e.append(...contenu);
      racine.append(e);
    }
  }
  return racine.outerHTML;
}

/* ================= 9. Éditeur ================= */

const Editeur = (() => {
  const ecran = $('#e-note'), ed = $('#editeur'), zone = $('#zone-note'), dock = $('#dock-note'), palette = $('#palette'), barreTrouver = $('#trouver');
  const SECOURS = 'mes-notes:secours';
  let note = null, origine = null;            // la note ouverte, et son état à l’ouverture
  let sale = false, aLier = false, minuteur = 0, creation = false;
  let annul = [], retab = [], lot = null;     // historique des modifications
  let dernier = null, entree = null;          // dernière position du curseur, touche Entrée en cours

  /* ---- Positions ---- */
  const blocDe = n => { while (n && n.parentNode !== ed) n = n.parentNode; return n && n.nodeType === 1 ? n : null; };
  const vide = b => !b.textContent;
  const actif = () => document.activeElement === ed;

  function plage() {
    const s = getSelection();
    if (!s.rangeCount) return null;
    const r = s.getRangeAt(0);
    return ed.contains(r.startContainer) && ed.contains(r.endContainer) ? r : null;
  }
  function avant(b, n, o) {
    const r = document.createRange();
    r.selectNodeContents(b);
    r.setEnd(n, o);
    return r.toString().length;
  }
  function point(b, o) {
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    let der = null;
    while (w.nextNode()) {
      const n = w.currentNode;
      if (o <= n.length) return [n, o];
      o -= n.length;
      der = n;
    }
    return der ? [der, der.length] : [b, 0];
  }
  function blocCourant() {
    const r = plage();
    if (!r) return null;
    return r.startContainer === ed ? ed.children[Math.min(r.startOffset, ed.children.length - 1)] || null : blocDe(r.startContainer);
  }
  const auDebut = (b, r) => r.startContainer === ed || avant(b, r.startContainer, r.startOffset) === 0;

  function lireSel() {
    if (!plage()) return null;
    const s = getSelection(), lignes = [...ed.children];
    const lire = (n, o) => {
      if (n === ed) return o < lignes.length ? { b: o, o: 0 } : { b: Math.max(0, lignes.length - 1), o: 1e9 };
      const b = blocDe(n);
      return b ? { b: lignes.indexOf(b), o: avant(b, n, o) } : { b: 0, o: 0 };
    };
    return { a: lire(s.anchorNode, s.anchorOffset), f: lire(s.focusNode, s.focusOffset) };
  }
  function poserSel(a, f = a) {
    const fin = ed.children.length - 1;
    const lieu = ({ b, o }) => point(ed.children[borne(b, 0, fin)], b > fin ? 1e9 : o);
    getSelection().setBaseAndExtent(...lieu(a), ...lieu(f));
  }
  function choisies() {
    const r = plage();
    if (!r) return [];
    const l = [...ed.children];
    const a = r.startContainer === ed ? Math.min(r.startOffset, l.length - 1) : l.indexOf(blocDe(r.startContainer));
    let z = r.endContainer === ed ? Math.min(r.endOffset, l.length) - (r.collapsed ? 0 : 1) : l.indexOf(blocDe(r.endContainer));
    z = borne(z, a, l.length - 1);
    if (z > a && r.endContainer !== ed && avant(l[z], r.endContainer, r.endOffset) === 0) z--;
    return a < 0 ? [] : l.slice(a, z + 1);
  }

  /* ---- Remise en ordre après le navigateur ---- */
  function sain() {
    if (!ed.children.length || [...ed.childNodes].some(n => n.nodeName !== 'DIV')) return false;
    if (ed.querySelector(':scope div div, :scope > div :not(b):not(i):not(u):not(s):not(a):not(br), :scope [style], :scope [class]')) return false;
    for (const br of ed.getElementsByTagName('br')) {
      const b = blocDe(br);
      if (b.getElementsByTagName('br').length > 1) return false;
      if (b.textContent) { const r = document.createRange(); r.selectNodeContents(b); r.setStartAfter(br); if (r.toString()) return false; }
    }
    return true;
  }
  function normaliser(force = false) {
    if (force || !sain()) {
      const s = getSelection(), dedans = actif() && !!plage();
      const { els, pos } = versBlocs(ed, { points: dedans ? [{ n: s.anchorNode, o: s.anchorOffset }, { n: s.focusNode, o: s.focusOffset }] : [] });
      ed.replaceChildren(...(els.length ? els : [ligneVide('title')]));
      if (dedans) poserSel(pos[0], pos[1]);
    }
    renumeroter(ed.children);
  }

  /* ---- Historique ---- */
  function pointDeRetour(genre = 'autre') {
    const t = Date.now();
    if (lot && lot.genre === genre && genre !== 'autre' && t - lot.fin < 1500 && t - lot.debut < 6000) { lot.fin = t; return; }
    annul.push({ html: ed.innerHTML, sel: lireSel() || dernier });
    if (annul.length > 200) annul.shift();
    retab = [];
    lot = { genre, debut: t, fin: t };
  }
  function remonter(de, vers) {
    const html = ed.innerHTML;
    let p;
    do p = de.pop(); while (p && p.html === html);
    if (!p) return majOutils();
    vers.push({ html, sel: lireSel() || dernier });
    ed.innerHTML = p.html;
    lot = null;
    if (p.sel) { if (actif()) poserSel(p.sel.a, p.sel.f); else dernier = p.sel; }
    change();
    suivreCurseur();
  }
  const annuler = () => remonter(annul, retab), retablir = () => remonter(retab, annul);

  /* ---- Enregistrement ---- */
  function change() {
    sale = aLier = true;
    ed.classList.toggle('vide', ed.children.length === 1 && vide(ed.firstElementChild));
    if (plages.length && barreTrouver.hidden) surligner(null);
    majOutils();
    clearTimeout(minuteur);
    minuteur = setTimeout(enregistrer, 400);
  }
  function capturer() {
    const html = ed.innerHTML;
    sale = false;
    if (!note || html === note.html) return false;
    Object.assign(note, { html, ...resumer(ed.children), modifiee: Date.now(), plie: null });
    if (note.texte) note.neuve = false;
    majDatation();
    return !!note.texte;        // une note vidée n’écrase pas la version enregistrée
  }
  function enregistrer() {
    clearTimeout(minuteur);
    if (note && sale && capturer()) return garder([note]);
  }
  /* Quand l’app passe en arrière-plan, iOS peut la couper : on écrit aussi une copie immédiate. */
  function secourir() {
    clearTimeout(minuteur);
    if (!note || !sale || !capturer()) return;
    try { localStorage.setItem(SECOURS, JSON.stringify(fiche(note))); } catch { /* note trop longue pour ce filet */ }
    garder([note]).then(ok => { if (ok) localStorage.removeItem(SECOURS); });
  }

  /* ---- Ouverture et fermeture ---- */
  function charger(n, mots) {
    note = n;
    origine = fiche(n);
    sale = aLier = creation = false;
    annul = []; retab = []; lot = dernier = entree = null;
    const lignes = lireHtml(n.html), jetee = !!n.supprimee;
    ed.replaceChildren(...(lignes.length ? lignes : [ligneVide('title')]));
    ed.classList.toggle('vide', ed.children.length === 1 && !ed.textContent);
    ed.contentEditable = String(!jetee);
    dock.hidden = jetee;
    $('#dock-jetee').hidden = !jetee;
    for (const b of ['#b-annuler', '#b-retablir', '#b-partager', '#b-note']) $(b).hidden = jetee;
    ouvrirPalette(false);
    zone.scrollTop = 0;
    majDatation();
    majOutils();
    if (surligner(mots)) allerA(0);
  }
  function quitter() {
    if (!note) return;
    fermerTrouver();
    if (document.activeElement) document.activeElement.blur();
    finirEdition();
    enregistrer();
    const n = note;
    note = null;
    surligner(null);
    if (n.texte) return;
    if (origine.texte) {
      Object.assign(n, origine, { supprimee: Date.now(), plie: null });
      garder([n]);
      toast('Note vidée. L’ancien texte reste 30 jours dans les suppressions récentes.');
    } else {
      etat.notes.delete(n.id);
      if (!n.neuve) Base.retirer('notes', [n.id]).catch(panne);
    }
  }
  function ecrire() {
    ed.focus({ preventScroll: true });
    poserSel({ b: ed.children.length - 1, o: 1e9 });
  }
  function majDatation() {
    const t = creation ? note.creee : note.modifiee, e = ecartJours(t);
    $('#datation').textContent = note.supprimee ? `Effacée pour de bon dans ${pl(joursRestants(note), 'jour')}`
      : `${creation ? 'Créée' : 'Modifiée'} ${e <= 0 ? 'aujourd’hui' : e === 1 ? 'hier' : 'le ' + dateLongue(t)} à ${heure(t)}`;
  }
  $('#datation').addEventListener('click', () => { creation = !creation; majDatation(); });

  /* ---- Mise en forme ---- */
  function definir(b, t) {
    if (t) b.dataset.t = t; else delete b.dataset.t;
    if (t !== 'check') delete b.dataset.c;
    if (TITRES.has(t) || t === 'mono') delete b.dataset.i;
  }
  function retrait(b, i) { if (i > 0) b.dataset.i = Math.min(i, 6); else delete b.dataset.i; }
  function apres() { normaliser(); change(); }

  function appliquer(t) {
    const l = choisies();
    if (!l.length) return;
    pointDeRetour();
    const deja = l.every(b => (b.dataset.t || '') === t);
    for (const b of l) definir(b, deja ? '' : t);
    apres();
  }
  function styler(nom) {
    pointDeRetour();
    document.execCommand(nom);
    apres();
  }
  function indenter(pas) {
    const l = choisies().filter(b => !TITRES.has(b.dataset.t) && b.dataset.t !== 'mono');
    if (!l.length) return;
    pointDeRetour();
    for (const b of l) retrait(b, (+b.dataset.i || 0) + pas);
    apres();
  }
  /* On déplace la ligne voisine plutôt que la sienne : le curseur ne bouge pas. */
  function deplacerLignes(pas) {
    const l = choisies();
    if (!l.length) return;
    const voisine = pas < 0 ? l[0].previousElementSibling : l[l.length - 1].nextElementSibling;
    if (!voisine) return;
    pointDeRetour();
    if (pas < 0) l[l.length - 1].after(voisine); else l[0].before(voisine);
    apres();
  }
  function cocher(b) {
    pointDeRetour();
    if (b.dataset.c) delete b.dataset.c; else b.dataset.c = '1';
    change();
  }

  /* ---- Cases : actions groupées ---- */
  const cases = () => [...ed.querySelectorAll('[data-t="check"]')];
  function surCases(f) { pointDeRetour(); f(cases()); normaliser(); change(); }
  const cocherTout = oui => surCases(l => { for (const b of l) if (oui) b.dataset.c = '1'; else delete b.dataset.c; });
  const retirerCochees = () => surCases(l => { for (const b of l) if (b.dataset.c) b.remove(); });
  const rangerCochees = () => surCases(() => {
    let bloc = [];
    const ranger = () => {
      if (bloc.length < 2) { bloc = []; return; }
      const base = Math.min(...bloc.map(b => +b.dataset.i || 0)), groupes = [];
      for (const b of bloc) if ((+b.dataset.i || 0) === base || !groupes.length) groupes.push([b]); else groupes[groupes.length - 1].push(b);
      const repere = document.createComment('');
      bloc[0].before(repere);
      repere.replaceWith(...groupes.filter(x => !x[0].dataset.c).flat(), ...groupes.filter(x => x[0].dataset.c).flat());
      bloc = [];
    };
    for (const b of [...ed.children]) if (b.dataset.t === 'check') bloc.push(b); else ranger();
    ranger();
  });

  /* ---- Frappe ---- */
  document.execCommand('defaultParagraphSeparator', false, 'div');
  document.execCommand('styleWithCSS', false, false);

  ed.addEventListener('beforeinput', e => {
    const type = e.inputType;
    if (type === 'historyUndo' || type === 'historyRedo') { e.preventDefault(); type === 'historyUndo' ? annuler() : retablir(); return; }
    if (/^format(?!Bold|Italic|Underline|StrikeThrough)|^insert(Ordered|Unordered)List|^insertHorizontalRule|^insertLink/.test(type)) { e.preventDefault(); return; }

    const r = plage(), b = blocCourant(), t = b ? b.dataset.t || '' : '', i = b ? +b.dataset.i || 0 : 0;
    if (type === 'insertParagraph' || type === 'insertLineBreak') {
      if (b && r.collapsed && vide(b) && (LISTES.has(t) || t === 'quote' || i)) {
        /* Entrée sur une ligne de liste vide : on sort de la liste. */
        e.preventDefault();
        pointDeRetour();
        if (i) retrait(b, i - 1); else definir(b, '');
        apres();
        return;
      }
      pointDeRetour();
      entree = b ? { t, haut: r.collapsed && !vide(b) && auDebut(b, r) } : null;
      if (type === 'insertLineBreak') { e.preventDefault(); document.execCommand('insertParagraph'); }
      return;
    }
    if (type === 'deleteContentBackward' && b && r.collapsed && auDebut(b, r) && (LISTES.has(t) || t === 'quote' || t === 'mono' || i)) {
      /* Effacer au début d’une ligne de liste : elle redevient une ligne normale. */
      e.preventDefault();
      pointDeRetour();
      if (t) { definir(b, ''); delete b.dataset.i; } else retrait(b, i - 1);
      apres();
      return;
    }
    pointDeRetour(type.startsWith('delete') ? 'efface' : /^insert(Text|CompositionText|ReplacementText)$/.test(type) ? 'frappe' : 'autre');
  });

  ed.addEventListener('input', e => {
    if (e.isComposing) { change(); return; }
    if (e.inputType === 'insertParagraph') apresEntree();
    if (e.inputType === 'insertText' && e.data) autoformat(e.data);
    normaliser();
    if (/^delete/.test(e.inputType) && ed.children.length === 1 && vide(ed.firstElementChild) && !ed.firstElementChild.dataset.t) definir(ed.firstElementChild, 'title');
    change();
    suivreCurseur();
  });
  ed.addEventListener('compositionend', () => setTimeout(() => { if (note) apres(); }));

  /* Le navigateur a coupé la ligne en deux copies : on donne à chacune le bon type. */
  function apresEntree() {
    const n = blocCourant(), p = n && n.previousElementSibling;
    if (!n) return;
    const { t, haut } = entree || { t: n.dataset.t || '', haut: !!p && vide(p) && !vide(n) };
    entree = null;
    if (haut) {
      if (p && vide(p)) { delete p.dataset.c; if (TITRES.has(t)) definir(p, ''); }
    } else {
      delete n.dataset.c;
      if (TITRES.has(t) && vide(n)) definir(n, '');
    }
  }

  /* « * », « - », « 1. » ou « [] » puis espace, en début de ligne : une liste.
     Le texte peut arriver lettre par lettre, ou d’un coup avec la dictée. */
  function autoformat(ajout) {
    const r = plage(), b = blocCourant();
    if (!r || !r.collapsed || !b || b.dataset.t) return;
    const m = /^(?:([*•])|([-–])|(1[.)])|(\[ ?\]))\s/.exec(b.textContent);
    if (!m) return;
    const long = m[0].length, fin = avant(b, r.startContainer, r.startOffset);
    if (fin < long || fin - ajout.length >= long) return;      // l’espace du raccourci vient-il d’être tapé ?
    pointDeRetour();
    const d = document.createRange();
    d.selectNodeContents(b);
    d.setEnd(...point(b, long));
    d.deleteContents();
    if (vide(b)) b.replaceChildren(document.createElement('br'));
    definir(b, m[1] ? 'ul' : m[2] ? 'dash' : m[3] ? 'ol' : 'check');
    poserSel({ b: [...ed.children].indexOf(b), o: fin - long });
  }

  ed.addEventListener('keydown', e => {
    if (e.isComposing) return;
    const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey, k = e.key.toLowerCase();
    if (e.key === 'Tab') { e.preventDefault(); indenter(e.shiftKey ? -1 : 1); }
    else if (ctrl && k === 'z') { e.preventDefault(); e.shiftKey ? retablir() : annuler(); }
    else if (ctrl && k === 'y') { e.preventDefault(); retablir(); }
    else if (ctrl && k === 'f') { e.preventDefault(); ouvrirTrouver(); }
  });

  /* ---- Copier, couper, coller ---- */
  function extraire(r) {
    const l = choisies();
    return l.map(b => {
      const x = document.createRange();
      x.selectNodeContents(b);
      if (b.contains(r.startContainer)) x.setStart(r.startContainer, r.startOffset);
      if (b.contains(r.endContainer)) x.setEnd(r.endContainer, r.endOffset);
      const entier = x.toString() === b.textContent, copie = b.cloneNode(false);
      let contenu = x.cloneContents(), n = x.commonAncestorContainer;
      if (n.nodeType === 3) n = n.parentNode;
      for (; n !== b; n = n.parentNode) { const w = n.cloneNode(false); w.append(contenu); contenu = w; }
      copie.append(contenu);
      if (l.length === 1 && !entier) for (const a of ['t', 'i', 'c', 'n']) delete copie.dataset[a];
      return copie;
    });
  }
  function copier(e) {
    const r = plage();
    if (!r || r.collapsed || !e.clipboardData) return false;
    const l = extraire(r);
    e.clipboardData.setData('text/plain', versTexte(l));
    e.clipboardData.setData('text/html', versHtml(l));
    e.preventDefault();
    return true;
  }
  ed.addEventListener('copy', copier);
  ed.addEventListener('cut', e => {
    if (!copier(e) || note.supprimee) return;
    pointDeRetour();
    document.execCommand('delete');
    apres();
  });
  ed.addEventListener('paste', e => {
    if (!e.clipboardData) return;
    e.preventDefault();
    const html = e.clipboardData.getData('text/html'), texte = e.clipboardData.getData('text/plain');
    let lignes = [];
    if (html) {
      const corps = new DOMParser().parseFromString(html, 'text/html').body, chezNous = $('[data-mn]', corps);
      lignes = versBlocs(chezNous || corps, { etranger: true, blancs: !!chezNous }).els;
    }
    if (!lignes.length && texte) lignes = depuisTexte(texte);
    inserer(lignes);
  });

  function inserer(lignes) {
    if (!lignes.length || !plage()) return;
    pointDeRetour();
    if (!plage().collapsed) { document.execCommand('delete'); normaliser(); }
    const r = plage(), b = blocCourant();
    if (!r || !b) return;
    const suite = document.createRange();
    suite.selectNodeContents(b);
    if (r.startContainer !== ed) suite.setStart(r.startContainer, r.startOffset);
    const reste = suite.extractContents(), [premiere, ...autres] = lignes;
    const sansBr = n => [...n.childNodes].filter(x => x.nodeName !== 'BR');

    if (!b.textContent && !reste.textContent && premiere.dataset.t) {
      definir(b, premiere.dataset.t);
      retrait(b, +premiere.dataset.i || 0);
      if (premiere.dataset.c) b.dataset.c = '1';
    } else if (LISTES.has(b.dataset.t)) {
      for (const x of autres) if (!x.dataset.t) { definir(x, b.dataset.t); retrait(x, +b.dataset.i || 0); }
    }
    b.replaceChildren(...sansBr(b), ...sansBr(premiere));
    let der = b;
    for (const x of autres) { der.after(x); der = x; }
    const fin = der.textContent.length;
    if (reste.textContent) der.replaceChildren(...sansBr(der), ...sansBr(reste));
    const place = { b: [...ed.children].indexOf(der), o: fin };
    normaliser(true);
    poserSel(place);
    change();
    suivreCurseur();
  }

  /* ---- Liens ---- */
  const ADRESSE = /\b(?:https?:\/\/|www\.)[^\s<>"«»]*[^\s<>"«».,;:!?)\]}'’]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
  function lier() {
    for (const a of ed.querySelectorAll('a[data-a]')) a.replaceWith(...a.childNodes);
    for (const b of ed.children) {
      b.normalize();
      const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT), textes = [];
      while (w.nextNode()) if (!w.currentNode.parentElement.closest('a')) textes.push(w.currentNode);
      for (const t of textes) for (const m of [...t.data.matchAll(ADRESSE)].reverse()) {
        const milieu = t.splitText(m.index), a = document.createElement('a');
        milieu.splitText(m[0].length);
        a.href = /^https?:/i.test(m[0]) ? m[0] : /^www\./i.test(m[0]) ? 'https://' + m[0] : 'mailto:' + m[0];
        a.dataset.a = '1';
        milieu.replaceWith(a);
        a.append(milieu);
      }
    }
  }
  function suivreLien(a) {
    const u = lienSur(a.getAttribute('href'));
    if (!u) return;
    if (/^https?:/i.test(u)) window.open(u, '_blank', 'noopener'); else location.href = u;
  }

  /* ---- Toucher une case ou un lien ---- */
  const surCase = (cible, x) => {
    const b = blocDe(cible);
    if (!b || b.dataset.t !== 'check') return null;
    const texte = b.getBoundingClientRect().left + parseFloat(getComputedStyle(b).paddingLeft);
    return x < texte - 2 && x > texte - 46 ? b : null;
  };
  function toucher(e, x, forcer) {
    const b = surCase(e.target, x);
    if (b) { e.preventDefault(); if (!note.supprimee) cocher(b); return; }
    const a = e.target.closest && e.target.closest('a');
    if (a && (forcer || !actif())) { e.preventDefault(); suivreLien(a); }
  }
  let doigt = null;
  ed.addEventListener('touchstart', e => { const t = e.touches[0]; doigt = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, t: e.timeStamp } : null; }, { passive: true });
  ed.addEventListener('touchend', e => {
    const t = e.changedTouches[0];
    if (doigt && e.timeStamp - doigt.t < 550 && Math.hypot(t.clientX - doigt.x, t.clientY - doigt.y) < 10) toucher(e, t.clientX, false);
    doigt = null;
  }, { passive: false });
  let lienSouris = false;
  ed.addEventListener('mousedown', e => {
    lienSouris = !!e.target.closest('a') && (!actif() || e.ctrlKey || e.metaKey);
    if (e.button === 0 && (lienSouris || surCase(e.target, e.clientX))) e.preventDefault();
  });
  ed.addEventListener('click', e => { if (e.target.closest('a')) e.preventDefault(); toucher(e, e.clientX, lienSouris); });

  /* ---- Curseur visible au-dessus du clavier et de la barre ---- */
  function suivreCurseur() {
    if (!actif()) return;
    const r = plage();
    if (!r || !r.collapsed) return;
    let q = r.getClientRects()[0];
    if (!q || !q.height) { const b = blocCourant(); q = b && b.getBoundingClientRect(); }
    if (!q) return;
    const haut = zone.getBoundingClientRect().top + 6, bas = dock.getBoundingClientRect().top - 12;
    if (q.bottom > bas) zone.scrollTop += q.bottom - bas;
    else if (q.top < haut) zone.scrollTop -= haut - q.top;
  }

  /* ---- Barre d’outils ---- */
  function ouvrirPalette(oui) {
    palette.hidden = !oui;
    $('[data-cmd="palette"]', dock).setAttribute('aria-expanded', String(oui));
  }
  function majOutils() {
    const b = actif() ? blocCourant() : null, t = b ? b.dataset.t || '' : null;
    for (const x of dock.querySelectorAll('[data-type]')) x.setAttribute('aria-pressed', String(x.dataset.type === t));
    for (const x of dock.querySelectorAll('[data-style]')) {
      x.disabled = x.dataset.style === 'bold' && TITRES.has(t);
      x.setAttribute('aria-pressed', String(!!b && !x.disabled && document.queryCommandState(x.dataset.style)));
    }
    $('#b-annuler').disabled = !annul.length;
    $('#b-retablir').disabled = !retab.length;
  }
  function assurerFocus() {
    if (actif() && plage()) return;
    const s = dernier;
    ed.focus({ preventScroll: true });
    if (s) poserSel(s.a, s.f); else poserSel({ b: ed.children.length - 1, o: 1e9 });
  }
  for (const [b, f] of [[$('#b-annuler'), annuler], [$('#b-retablir'), retablir]]) {
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => { if (note) f(); });
  }
  dock.addEventListener('mousedown', e => e.preventDefault());     // garder le clavier ouvert
  dock.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || !note) return;
    const { cmd, type, style } = b.dataset;
    if (b.id === 'b-tampon') { if (actif()) ed.blur(); else nouvelleNote(note.dossier); return; }
    assurerFocus();
    if (cmd === 'palette') ouvrirPalette(palette.hidden);
    else if (cmd === 'reculer') indenter(-1);
    else if (cmd === 'avancer') indenter(1);
    else if (cmd === 'haut') deplacerLignes(-1);
    else if (cmd === 'bas') deplacerLignes(1);
    else if (type != null) appliquer(type);
    else if (style) styler(style);
    majOutils();
    suivreCurseur();
  });
  document.addEventListener('selectionchange', () => {
    if (!note || !actif()) return;
    dernier = lireSel() || dernier;
    majOutils();
  });
  ed.addEventListener('focus', () => { ecran.classList.add('edition'); $('#b-tampon').setAttribute('aria-label', 'Terminer'); });
  ed.addEventListener('blur', () => {
    ecran.classList.remove('edition');
    $('#b-tampon').setAttribute('aria-label', 'Nouvelle note');
    ouvrirPalette(false);
    finirEdition();
    majOutils();
  });
  function finirEdition() {
    if (!note || !aLier) return;
    aLier = false;
    lier();
    sale = true;
    enregistrer();
  }

  /* ---- Rechercher dans la note ---- */
  const surbrillance = !!(window.CSS && CSS.highlights && window.Highlight);
  let plages = [], rangActif = -1;
  function surligner(mots) {
    plages = [];
    rangActif = -1;
    if (mots && mots.length) for (const b of ed.children) for (const [a, z] of zones(b.textContent, mots)) {
      const r = document.createRange();
      r.setStart(...point(b, a));
      r.setEnd(...point(b, z));
      plages.push(r);
    }
    if (surbrillance) {
      CSS.highlights.delete('actuel');
      if (plages.length) CSS.highlights.set('trouve', new Highlight(...plages)); else CSS.highlights.delete('trouve');
    }
    return plages.length;
  }
  function allerA(k) {
    if (!plages.length) return;
    rangActif = (k + plages.length) % plages.length;
    const r = plages[rangActif], q = r.getBoundingClientRect(), z = zone.getBoundingClientRect();
    if (surbrillance) { const x = new Highlight(r); x.priority = 1; CSS.highlights.set('actuel', x); }
    if (q.top < z.top + 40 || q.bottom > z.top + z.height * .7) zone.scrollTop += q.top - z.top - z.height / 3;
  }
  function majTrouver(k = 0) {
    const v = repli($('#t-q').value.trim());
    surligner(v ? [v] : null);
    allerA(k);
    $('#t-n').textContent = !v ? '' : plages.length ? `${rangActif + 1} sur ${plages.length}` : 'Aucun';
    $('#t-haut').disabled = $('#t-bas').disabled = plages.length < 2;
  }
  const passer = pas => { allerA(rangActif + pas); $('#t-n').textContent = `${rangActif + 1} sur ${plages.length}`; };
  function ouvrirTrouver() {
    if (document.activeElement) document.activeElement.blur();
    barreTrouver.hidden = false;
    $('#barre-note').hidden = dock.hidden = true;
    $('#t-q').value = '';
    majTrouver();
    $('#t-q').focus({ preventScroll: true });
  }
  function fermerTrouver() {
    if (barreTrouver.hidden) return;
    $('#t-q').blur();
    barreTrouver.hidden = true;
    $('#barre-note').hidden = dock.hidden = false;
    surligner(null);
  }
  $('#t-q').addEventListener('input', () => majTrouver());
  $('#t-q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (plages.length) passer(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') fermerTrouver(); });
  $('#t-haut').addEventListener('click', () => passer(-1));
  $('#t-bas').addEventListener('click', () => passer(1));
  $('#t-fin').addEventListener('click', fermerTrouver);
  barreTrouver.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });

  /* ---- Options de la note ---- */
  $('#b-partager').addEventListener('click', () => { enregistrer(); if (note.texte) partager(note); else toast('La note est vide.'); });
  $('#b-note').addEventListener('click', () => {
    enregistrer();
    const n = note, id = n.id, l = cases(), cochees = l.filter(b => b.dataset.c).length;
    menu(n.titre || 'Nouvelle note', [
      n.texte && { i: 'loupe', t: 'Rechercher dans la note', f: ouvrirTrouver },
      n.texte && { i: 'ruban', t: n.epinglee ? 'Désépingler' : 'Épingler', f: () => { epingler([id]); toast(n.epinglee ? 'Note épinglée' : 'Note désépinglée'); } },
      { i: 'deplacer', t: 'Déplacer', detail: nomDossier(n.dossier), f: () => deplacer([id], () => { if (etat.dossier !== TOUTES && !Nav.contient('recherche')) { etat.dossier = n.dossier; rendreListe(); $('#retour-note').textContent = nomDossier(n.dossier); } }) },
      l.length > 0 && 'Cases à cocher',
      l.length > 0 && cochees < l.length && { i: 'choisir', t: 'Tout cocher', f: () => cocherTout(true) },
      cochees > 0 && { i: 'annuler', t: 'Tout décocher', f: () => cocherTout(false) },
      cochees > 0 && cochees < l.length && { i: 'bas', t: 'Ranger les cochées en bas', f: rangerCochees },
      cochees > 0 && { i: 'fermer', t: 'Retirer les cochées', f: retirerCochees },
      n.texte && '-',
      n.texte && { i: 'corbeille', t: 'Supprimer', danger: true, f: () => { note = null; Nav.retour(); supprimer([id]); } }
    ]);
  });
  $('#b-recuperer').addEventListener('click', () => { const id = note.id; note = null; Nav.retour(); recuperer([id]); });
  $('#b-effacer').addEventListener('click', () => { const id = note.id; effacer([id], () => { note = null; Nav.retour(); }); });

  return { charger, quitter, ecrire, enregistrer, secourir, suivreCurseur, id: () => note && note.id, SECOURS };
})();

function ouvrirNote(id, { nouvelle = false, mots = null, anime = true } = {}) {
  const n = etat.notes.get(id);
  if (!n) return;
  Editeur.quitter();
  if (Nav.haut() === 'dossiers') { etat.dossier = n.dossier; etat.choix = null; rendreListe(); }
  Editeur.charger(n, mots);
  $('#retour-note').textContent = Nav.contient('recherche') ? 'Recherche' : nomDossier(etat.dossier);
  Nav.pousser('note', { anime, dessous: Nav.haut() === 'dossiers' ? 'liste' : null });
  if (nouvelle) Editeur.ecrire();
}

/* Le clavier de l’iPhone ne s’ouvre que si tout se fait dans le toucher lui-même : pas d’attente ici. */
function nouvelleNote(dossier) {
  const id = uid(), t = Date.now();
  etat.notes.set(id, {
    id, dossier: etat.dossiers.has(dossier) ? dossier : DEFAUT, html: '<div data-t="title"><br></div>', titre: '', apercu: '', texte: '',
    creee: t, modifiee: t, epinglee: 0, supprimee: 0, neuve: true
  });
  ouvrirNote(id, { nouvelle: true });
}
for (const b of document.querySelectorAll('[data-nouvelle]')) b.addEventListener('click', () => nouvelleNote(Nav.haut() === 'liste' ? etat.dossier : DEFAUT));

/* ================= 10. Recherche ================= */

const Recherche = (() => {
  const champ = $('#q'), portee = $('#portee');
  let depart = null, partout = true, mots = [];

  function ouvrir(dossier) {
    depart = etat.dossiers.has(dossier) ? dossier : null;
    partout = !depart;
    champ.value = '';
    chercher();
    Nav.pousser('recherche');
    champ.focus({ preventScroll: true });
  }
  function chercher() {
    mots = repli(champ.value).split(/\s+/).filter(Boolean);
    portee.hidden = !depart;
    if (depart) {
      const [ici, tout] = portee.children;
      ici.textContent = nomDossier(depart);
      ici.setAttribute('aria-pressed', String(!partout));
      tout.setAttribute('aria-pressed', String(partout));
    }
    const trouvees = !mots.length ? [] : [...etat.notes.values()]
      .filter(n => !n.supprimee && !n.neuve && (partout || n.dossier === depart))
      .filter(n => { if (n.plie == null) n.plie = repli(n.texte); return mots.every(m => n.plie.includes(m)); })
      .map(n => ({ n, titre: +mots.every(m => repli(n.titre).includes(m)) }))
      .sort((a, b) => b.titre - a.titre || b.n.modifiee - a.n.modifiee);
    $('#bilan').textContent = !mots.length ? 'Écris un mot. Les accents et les majuscules ne comptent pas.' : trouvees.length ? `${trouvees.length} ${trouvees.length > 1 ? 'notes trouvées' : 'note trouvée'}` : 'Aucune note ne correspond.';
    Glisse.oublier();
    $('#resultats').replaceChildren(...trouvees.slice(0, 200).map(({ n }) => rang(n, { dossier: true, mots })));
  }
  champ.addEventListener('input', chercher);
  champ.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); champ.blur(); } });
  portee.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { partout = b.dataset.portee === 'partout'; chercher(); } });
  /* Faire défiler les résultats range le clavier. */
  $('#e-recherche .defile').addEventListener('touchmove', () => { if (document.activeElement === champ) champ.blur(); }, { passive: true });

  return { ouvrir, chercher, mots: () => mots, quitter: () => champ.blur() };
})();
for (const b of document.querySelectorAll('[data-chercher]')) b.addEventListener('click', () => Recherche.ouvrir(Nav.haut() === 'liste' ? etat.dossier : null));

/* ================= 11. Sauvegarde ================= */

function exporter() {
  const d = new Date(), deux = x => String(x).padStart(2, '0');
  const contenu = JSON.stringify({
    app: 'mes-notes', version: 1, date: d.toISOString(),
    dossiers: [...etat.dossiers.values()], notes: [...etat.notes.values()].filter(n => !n.neuve).map(fiche)
  });
  const f = new File([contenu], `mes-notes-${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}.json`, { type: 'application/json' });
  const fait = () => { etat.reglages.sauvegarde = Date.now(); garderReglages(); };
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    navigator.share({ files: [f] }).then(() => { fait(); toast('Sauvegarde exportée'); }, () => {});
    return;
  }
  const a = h('a', { href: URL.createObjectURL(f), download: f.name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  fait();
  toast('Sauvegarde exportée');
}

/* Un dossier dont le parent manque, ou qui se contient lui-même, remonte au premier niveau. */
function reparerDossiers() {
  if (!etat.dossiers.has(DEFAUT)) etat.dossiers.set(DEFAUT, { id: DEFAUT, nom: 'Notes', parent: null, ordre: -1, creee: Date.now(), ferme: false });
  for (const d of etat.dossiers.values()) {
    const vus = new Set([d.id]);
    for (let p = d.parent; p; p = etat.dossiers.get(p).parent) {
      if (!etat.dossiers.has(p) || vus.has(p)) { d.parent = null; break; }
      vus.add(p);
    }
  }
  etat.dossiers.get(DEFAUT).parent = null;
}

async function importer(fichier) {
  let d = null;
  try { d = JSON.parse(await fichier.text()); } catch { /* traité juste après */ }
  if (!d || d.app !== 'mes-notes' || !Array.isArray(d.notes) || !Array.isArray(d.dossiers)) {
    informer('Fichier non reconnu', 'Choisis un fichier exporté par Mes Notes. Son nom commence par « mes-notes » et finit par « .json ».');
    return;
  }
  const chaine = (v, max) => typeof v === 'string' ? v.slice(0, max) : '', nombre = v => Number.isFinite(v) && v > 0 ? v : 0;
  for (const x of d.dossiers) {
    const id = chaine(x && x.id, 64), nom = chaine(x && x.nom, 60).trim();
    if (!id || !nom || ['+', TOUTES, CORBEILLE].includes(id) || etat.dossiers.has(id)) continue;
    etat.dossiers.set(id, { id, nom, parent: chaine(x.parent, 64) || null, ordre: Number.isFinite(x.ordre) ? x.ordre : 0, creee: nombre(x.creee) || Date.now(), ferme: !!x.ferme });
  }
  reparerDossiers();

  let ajoutees = 0, majs = 0;
  const ecrites = [];
  for (const x of d.notes) {
    const id = chaine(x && x.id, 64);
    if (!id || typeof x.html !== 'string') continue;
    const ici = etat.notes.get(id), modifiee = nombre(x.modifiee) || Date.now();
    if (ici && ici.modifiee >= modifiee) continue;
    const boite = document.createElement('div');
    boite.append(...lireHtml(x.html));
    const n = {
      id, dossier: etat.dossiers.has(x.dossier) ? x.dossier : DEFAUT, html: boite.innerHTML, ...resumer(boite.children),
      creee: nombre(x.creee) || modifiee, modifiee, epinglee: nombre(x.epinglee), supprimee: nombre(x.supprimee)
    };
    if (!n.texte) continue;
    etat.notes.set(id, n);
    ecrites.push(n);
    if (ici) majs++; else ajoutees++;
  }
  await Promise.all([garderDossiers([...etat.dossiers.values()]), ecrites.length ? garder(ecrites) : true]);
  rafraichir();
  const bilan = [ajoutees && `${pl(ajoutees, 'note')} en plus`, majs && `${pl(majs, 'note')} mise${majs > 1 ? 's' : ''} à jour`].filter(Boolean).join(', ');
  informer('Sauvegarde importée', bilan ? `${bilan}. Si une note existait déjà ici en plus récent, elle a été gardée telle quelle.` : 'Toutes ces notes étaient déjà là.');
}

$('#b-app').addEventListener('click', () => {
  const t = etat.reglages.sauvegarde, e = t && ecartJours(t);
  menu('Mes Notes', [
    { i: 'nouveau-dossier', t: 'Nouveau dossier', f: () => creerDossier(null) },
    '-',
    { i: 'exporter', t: 'Exporter une sauvegarde', detail: !t ? 'jamais fait' : e <= 0 ? 'aujourd’hui' : e === 1 ? 'hier' : `il y a ${e} jours`, f: exporter },
    { i: 'importer', t: 'Importer une sauvegarde', f: () => $('#fichier').click() }
  ], 'Tes notes sont enregistrées seulement sur cet appareil. Si tu retires l’app de l’écran d’accueil, elles partent avec elle : pense à exporter une sauvegarde de temps en temps.');
});
$('#fichier').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importer(f); });

/* ================= 12. Démarrage ================= */

function purger() {
  const limite = Date.now() - GARDE * JOUR;
  const vieilles = [...etat.notes.values()].filter(n => n.supprimee && n.supprimee < limite && n.id !== Editeur.id()).map(n => n.id);
  if (!vieilles.length) return;
  for (const id of vieilles) etat.notes.delete(id);
  Base.retirer('notes', vieilles).catch(panne);
}

/* Si iOS a coupé l’app pendant une écriture, la copie de secours prend le relais. */
function reprendreSecours() {
  try {
    const n = JSON.parse(localStorage.getItem(Editeur.SECOURS));
    localStorage.removeItem(Editeur.SECOURS);
    const ici = n && etat.notes.get(n.id);
    if (n && n.id && n.texte && (!ici || ici.modifiee < n.modifiee)) { etat.notes.set(n.id, n); garder([n]); }
  } catch { /* pas de copie lisible */ }
}

async function demarrer() {
  try {
    const [notes, dossiers, reglages] = await Promise.all([Base.tout('notes'), Base.tout('dossiers'), Base.tout('reglages')]);
    for (const n of notes) etat.notes.set(n.id, n);
    for (const d of dossiers) etat.dossiers.set(d.id, d);
    const r = reglages.find(x => x.cle === 'reglages');
    if (r) etat.reglages = { tri: r.tri || {}, sauvegarde: r.sauvegarde || 0 };
  } catch (e) {
    console.error(e);
    informer('Stockage indisponible', 'Mes Notes ne peut pas enregistrer sur cet appareil. Ferme l’app et rouvre-la. En navigation privée, l’enregistrement est bloqué.');
  }
  const premiere = !etat.dossiers.has(DEFAUT);
  reparerDossiers();
  if (premiere) garderDossiers([etat.dossiers.get(DEFAUT)]);
  reprendreSecours();
  purger();
  rendreDossiers();

  const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installee = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('#conseil').hidden = !iphone || installee;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  try {
    const ou = JSON.parse(localStorage.getItem('mes-notes:endroit')) || {};
    if (ou.dossier === TOUTES || etat.dossiers.has(ou.dossier)) ouvrirDossier(ou.dossier, { anime: false });
    const n = etat.notes.get(ou.note);
    if (n && !n.supprimee) ouvrirNote(n.id, { anime: false });
  } catch { /* on reste sur les dossiers */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { Editeur.secourir(); return; }
  purger();
  if (Nav.haut() !== 'note' && !etat.choix) rafraichir();      // « Aujourd’hui » a pu devenir « Hier »
});
window.addEventListener('pagehide', Editeur.secourir);

/* Mode hors ligne et mises à jour */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', async () => {
    const sw = navigator.serviceWorker, dejaLa = !!sw.controller;
    try {
      const reg = await sw.register('sw.js', { updateViaCache: 'none' });
      const proposer = w => toast('Une nouvelle version est prête.', { action: 'Recharger', duree: 15000, f: () => { Editeur.secourir(); w.postMessage('activer'); } });
      if (reg.waiting && dejaLa) proposer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w.addEventListener('statechange', () => { if (w.state === 'installed' && sw.controller) proposer(w); });
      });
      let recharge = false;
      sw.addEventListener('controllerchange', () => { if (dejaLa && !recharge) { recharge = true; location.reload(); } });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    } catch (e) { console.warn('Mode hors ligne indisponible', e); }
  });
}

demarrer();

})();
