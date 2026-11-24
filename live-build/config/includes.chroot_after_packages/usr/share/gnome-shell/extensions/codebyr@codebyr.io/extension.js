/* Codebyr OS — extension GNOME « Espaces » (Phase 2 v1.1)
 *
 *   1) sélecteur d'Espaces dans la barre du haut ;
 *   2) liserés colorés autour des fenêtres d'un Espace.
 *
 * L'app_id Wayland est parfois défini APRÈS la création de la fenêtre :
 * on re-tente donc l'association quand la classe/app_id change.
 * Une notification de diagnostic affiche l'identifiant réel (DIAG).
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
// Fourni par GJS lui-même, pas par l'introspection : c'est le module de
// dessin, dont on n'a besoin que pour nommer les extrémités arrondies.
import Cairo from 'cairo';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

const REGISTRE_SYSTEME = '/etc/codebyr/espaces.json';
const DIAG = false;  // notifications de diagnostic
const EP = 3;        // épaisseur du liseré

// ── Langue ──────────────────────────────────────────────────────────────────
// Même règle que les programmes (usr/share/codebyr/traduction.py) : le texte
// écrit ici est la version française ; une langue traduite reçoit sa
// traduction ; toute autre, l'anglais. gettext ne sait pas faire ce dernier
// choix : les traductions sont donc compilées à côté de ce fichier
// (traductions/<langue>.json, voir packaging/traductions.py).
const DOSSIER_EXTENSION = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);

function lireTraduction(langue) {
    try {
        const [ok, octets] = GLib.file_get_contents(
            DOSSIER_EXTENSION + '/traductions/' + langue + '.json');
        return ok ? JSON.parse(new TextDecoder().decode(octets)) : null;
    } catch (e) {
        return null;
    }
}

function choisirTraduction() {
    // Les langues de la session, dans l'ordre, sans leur codage (« de_DE »,
    // « de »…). GLib termine toujours la liste par « C » : seule une session
    // SANS préférence commence par lui.
    const noms = GLib.get_language_names().filter(n => !n.includes('.') && !n.includes('@'));
    for (const [rang, code] of noms.entries()) {
        if (code === 'C' || code === 'POSIX') {
            if (rang === 0)
                return null;
            break;  // la fin de liste, pas un choix : on passe à l'anglais
        }
        if (code.split('_')[0] === 'fr')
            return null;
        const traduction = lireTraduction(code);
        if (traduction)
            return traduction;
    }
    return lireTraduction('en');
}

const TRADUCTION = choisirTraduction();

// Tout texte affiché passe par _(), écrit tel quel entre guillemets simples
// (packaging/traductions.py le relève dans ce fichier), et n'est complété
// qu'APRÈS, par remplir().
function _(texte) {
    return TRADUCTION?.textes?.[texte] ?? texte;
}

function n_(singulier, pluriel, nombre) {
    const formes = TRADUCTION?.pluriels?.[singulier];
    if (formes)
        return nombre === 1 ? formes[0] : formes[1];
    return nombre <= 1 ? singulier : pluriel;
}

// « {nom} » → la valeur, insérée telle quelle : String.replace interpréterait
// un « $ » dans le nom d'un Espace.
function remplir(texte, valeurs) {
    return texte.replace(/\{(\w+)\}/g, (marque, cle) => (cle in valeurs ? String(valeurs[cle]) : marque));
}

function registreUtilisateur() {
    return GLib.get_home_dir() + '/.config/codebyr/espaces.json';
}

function lireRegistre(chemin) {
    try {
        if (!GLib.file_test(chemin, GLib.FileTest.EXISTS))
            return {espaces: [], apps: []};
        const [ok, bytes] = GLib.file_get_contents(chemin);
        if (!ok)
            return {espaces: [], apps: []};
        const data = JSON.parse(new TextDecoder().decode(bytes));
        return {espaces: data.espaces || [], apps: data.apps || []};
    } catch (e) {
        logError(e, 'Codebyr: registre illisible (' + chemin + ')');
        return {espaces: [], apps: []};
    }
}

// Les deux registres se SUPERPOSENT, clé par clé : les valeurs par défaut du
// système d'abord, recouvertes par les personnalisations de l'utilisateur.
// Choisir « l'un OU l'autre », comme avant, figeait les défauts au jour où
// l'utilisateur touchait son premier réglage : plus aucune valeur livrée par
// une mise à jour ne pouvait plus l'atteindre. Même règle que le module Python
// /usr/share/codebyr/registre.py — les deux sont vérifiés par les tests. Le
// FORMAT de chaque clé est décrit en un seul endroit, qui fait foi :
// docs/registre.md.
// Le registre est relu à chaque fenêtre créée. Deux fichiers ouverts, décodés
// et analysés en JSON pour chaque fenêtre qui s'ouvre — inutile, et c'est le
// compositeur qui paie. On garde donc le résultat, invalidé dès que l'un des
// deux fichiers change : une signature (date de modification + taille) coûte
// deux appels système, contre deux lectures et deux analyses.
let _fusionCache = null;
let _fusionSignature = '';

function signatureRegistres() {
    let signature = '';
    for (const chemin of [REGISTRE_SYSTEME, registreUtilisateur()]) {
        try {
            const info = Gio.File.new_for_path(chemin).query_info(
                'time::modified,standard::size', Gio.FileQueryInfoFlags.NONE, null);
            signature += chemin + ':' + info.get_attribute_uint64('time::modified')
                + ':' + info.get_size() + ';';
        } catch (e) {
            signature += chemin + ':absent;';
        }
    }
    return signature;
}

// La couleur d'un Espace entre telle quelle dans des feuilles de style St.
// Une valeur comme « red; background-image: url(...) » y ajouterait ses propres
// règles : la seule chose que l'on accepte est ce qu'une couleur doit être.
// C'est vérifié ICI, à la lecture, et non à chaque usage : il y en a cinq, et
// le sixième, un jour, oublierait de le faire.
//
// Le repli est le gris neutre des outils Python (docs/registre.md), et non
// plus Sentinelle : un Espace mal décrit n'a pas à porter la couleur du
// système lui-même.
const COULEUR_DEFAUT = '#888888';
const FORME_COULEUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function couleurSure(couleur) {
    return (typeof couleur === 'string' && FORME_COULEUR.test(couleur))
        ? couleur : COULEUR_DEFAUT;
}

// Les noms que le paquet livre (« Banque », « Calculatrice »…) sont traduits ;
// ceux que l'utilisateur a donnés, jamais. Même règle que registre.py. Ces
// noms ne sont pas écrits ici : l'extraction les relève dans le registre livré.
// (L'extension n'écrit jamais le registre : rien à rendre à l'écriture.)
function nomLivre(texte) {
    return TRADUCTION?.textes?.[texte] ?? texte;
}

function avecNomsTraduits(apps, livrees) {
    return apps.map(a => (a && livrees.has(a.nom + '\u0000' + a.cmd)
        ? Object.assign({}, a, {nom: nomLivre(a.nom)}) : a));
}

function fusionner() {
    const signature = signatureRegistres();
    if (_fusionCache && signature === _fusionSignature)
        return _fusionCache;

    const sys = lireRegistre(REGISTRE_SYSTEME);
    const usr = lireRegistre(registreUtilisateur());
    const livrees = new Set();
    for (const a of [...sys.apps, ...sys.espaces.flatMap(e => (e && Array.isArray(e.apps)) ? e.apps : [])]) {
        if (a)
            livrees.add(a.nom + '\u0000' + a.cmd);
    }
    const perso = new Map();
    for (const e of usr.espaces) {
        if (e && e.id)
            perso.set(e.id, e);
    }
    const espaces = [];
    const vus = new Set();
    for (const base of sys.espaces) {
        if (!base || !base.id)
            continue;
        const espace = Object.assign({}, base, perso.get(base.id) || {});
        espace.couleur = couleurSure(espace.couleur);
        espace._systeme = true;
        if (espace.nom === base.nom)
            espace.nom = nomLivre(base.nom);
        if (Array.isArray(espace.apps))
            espace.apps = avecNomsTraduits(espace.apps, livrees);
        espaces.push(espace);
        vus.add(base.id);
    }
    for (const e of usr.espaces) {
        if (!e || !e.id || vus.has(e.id))
            continue;
        const espace = Object.assign({}, e);
        espace.couleur = couleurSure(espace.couleur);
        espace._systeme = false;
        espaces.push(espace);
        vus.add(e.id);
    }
    _fusionCache = {espaces, apps: avecNomsTraduits(usr.apps.length ? usr.apps : sys.apps, livrees)};
    _fusionSignature = signature;
    return _fusionCache;
}

function chargerEspaces() {
    return fusionner().espaces;
}

const APPS_DEFAUT = [
    {nom: _('Navigateur'), cmd: 'firefox-esr'},
    {nom: _('Fichiers'), cmd: 'nautilus'},
    {nom: _('Terminal'), cmd: 'kgx'},
    {nom: _('Éditeur de texte'), cmd: 'gnome-text-editor'},
];

function chargerApps() {
    const apps = fusionner().apps;
    return (apps && apps.length) ? apps : APPS_DEFAUT;
}

function classeDe(win) {
    let wm = '';
    let app = '';
    try { wm = win.get_wm_class() || ''; } catch (e) {}
    try { app = win.get_gtk_application_id?.() || ''; } catch (e) {}
    return {wm, app, combo: (wm + ' ' + app).toLowerCase()};
}

// PPid d'un processus, lu dans /proc
function ppid(pid) {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/' + pid + '/status');
        if (!ok)
            return 0;
        const m = new TextDecoder().decode(bytes).match(/^PPid:\s*(\d+)/m);
        return m ? parseInt(m[1], 10) : 0;
    } catch (e) {
        return 0;
    }
}

// Un PID peut être réutilisé : la naissance est le champ 22 de /proc/PID/stat.
function naissanceCorrespond(pid, rundir) {
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/' + pid + '/stat');
        const [okBirth, birth] = GLib.file_get_contents(rundir + '/birth-' + pid);
        if (!ok || !okBirth)
            return false;
        const stat = new TextDecoder().decode(bytes);
        const champs = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
        return champs[19] === new TextDecoder().decode(birth).trim();
    } catch (e) {
        return false;
    }
}

// Association par filiation : on remonte les processus parents de la fenêtre
// jusqu'à trouver un marqueur « pid-<N> » posé par codebyr-space.
function espaceParProcessus(win, espaces, rundir) {
    let pid = 0;
    try { pid = win.get_pid(); } catch (e) {}
    if (!pid || pid <= 1)
        return null;
    let cur = pid;
    for (let i = 0; i < 12 && cur > 1; i++) {
        try {
            const [ok, bytes] = GLib.file_get_contents(rundir + '/pid-' + cur);
            if (ok && naissanceCorrespond(cur, rundir)) {
                const id = new TextDecoder().decode(bytes).trim();
                const esp = espaces.find(e => e.id === id);
                if (esp)
                    return esp;
            }
        } catch (e) {}
        cur = ppid(cur);
    }
    return null;
}

// « #RRGGBB » → composantes 0..1 pour Cairo.
function hexVersRGB(hex) {
    let s = (hex || '#000000').replace('#', '');
    if (s.length === 3)
        s = s.split('').map(c => c + c).join('');
    const n = parseInt(s, 16) || 0;
    return {r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255};
}

// ── Le Sceau de la barre du haut ────────────────────────────────────────────
// Dessiné, et non chargé depuis un fichier. Trois tentatives ont échoué en
// août 2026 avec une icône SVG, dont deux l'ont rendue invisible : le dessin
// est fait de TRAITS, alors que la recoloration symbolique de GNOME agit sur le
// REMPLISSAGE — passer en « fill » remplissait les arcs au lieu de les colorer.
// La couleur restait donc écrite en dur (un gris moyen), terne sur un panneau
// noir où tout le reste est blanc.
//
// Dessiné avec Cairo, comme le liseré, le Sceau prend la couleur du texte de la
// barre : blanc sur thème sombre, sombre sur thème clair, sans réglage. Les
// proportions sont choisies pour 16 points — la taille réelle d'une icône de
// barre — et non héritées d'un fichier pensé pour l'affiche : c'est ce qui rend
// le trait lisible à cette taille (variante retenue à l'aperçu,
// tools/apercu_icone_sceau.py).
const SCEAU_COTE = 16;          // taille d'une icône de barre
const SCEAU_TRAIT = 2.3;        // épaisseur du trait, à cette taille
const SCEAU_POINT = 1.7;        // rayon du point central
const SCEAU_MARGE = 0.8;        // air autour : les icônes voisines en gardent
// Les trois arcs du Sceau, en degrés, relevés sur le dessin d'origine.
const SCEAU_ARCS = [[18, 108], [138, 228], [258, 348]];

function sceauDeLaBarre() {
    const zone = new St.DrawingArea({
        style_class: 'system-status-icon',
        width: SCEAU_COTE, height: SCEAU_COTE,
        y_align: Clutter.ActorAlign.CENTER,
    });
    zone.connect('repaint', () => {
        let cr = null;
        try {
            const [w, h] = zone.get_surface_size();
            if (w < 4 || h < 4)
                return;
            cr = zone.get_context();
            // La couleur du texte de la barre, telle que le thème la donne :
            // c'est elle qui fait que l'icône reste visible partout.
            const c = zone.get_theme_node().get_foreground_color();
            cr.setSourceRGBA(c.red / 255, c.green / 255, c.blue / 255, c.alpha / 255);
            // Le dessin suit la taille réellement allouée : sur un écran à forte
            // densité, la barre demande plus de points, et le Sceau grandit avec.
            const k = Math.min(w, h) / SCEAU_COTE;
            const centre = Math.min(w, h) / 2;
            const trait = SCEAU_TRAIT * k;
            const rayon = centre - SCEAU_MARGE * k - trait / 2;
            cr.setLineWidth(trait);
            cr.setLineCap(Cairo.LineCap.ROUND);
            for (const [depart, fin] of SCEAU_ARCS) {
                cr.newSubPath();
                cr.arc(centre, centre, rayon,
                       depart * Math.PI / 180, fin * Math.PI / 180);
                cr.stroke();
            }
            cr.arc(centre, centre, SCEAU_POINT * k, 0, 2 * Math.PI);
            cr.fill();
        } catch (e) {
            logError(e, 'Codebyr: dessin du Sceau');
        } finally {
            if (cr)
                cr.$dispose();
        }
    });
    return zone;
}

// Chemin d'un rectangle à coins arrondis.
function cheminArrondi(cr, x, y, w, h, r) {
    const Q = Math.PI / 2;
    cr.newSubPath();
    cr.arc(x + w - r, y + r,     r, -Q, 0);
    cr.arc(x + w - r, y + h - r, r,  0, Q);
    cr.arc(x + r,     y + h - r, r,  Q, Math.PI);
    cr.arc(x + r,     y + r,     r,  Math.PI, Math.PI + Q);
    cr.closePath();
}

const Lisere = GObject.registerClass(
class Lisere extends St.Widget {
    _init(espace) {
        // UN CONTENEUR, DEUX ENFANTS : le trait et l'étiquette.
        //
        // St ne rend PAS les bordures CSS « dashed » (toujours pleines) : le
        // trait est donc dessiné à la main avec Cairo, dans un St.DrawingArea.
        // Les Espaces éphémères (Jetable) obtiennent un vrai pointillé — la
        // couleur seule ne suffit pas (accessibilité daltonisme, cf. charte).
        //
        // Mais un St.DrawingArea ne peint que SON dessin, jamais les acteurs
        // qu'on lui ajoute. Quand le liseré en est devenu un (1.0.4, pour le
        // pointillé), l'étiquette du nom, restée son enfant, a cessé de
        // s'afficher — sur toutes les fenêtres, pendant six semaines, sans
        // rien qui le signale. Le dessin et l'étiquette
        // sont donc FRÈRES dans un conteneur ordinaire, comme en 1.0.
        super._init({
            reactive: false, can_focus: false, track_hover: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._espace = espace;

        this._trait = new St.DrawingArea({reactive: false});
        this._trait.connect('repaint', () => this._dessiner());
        this.add_child(this._trait);

        // Le NOM de l'Espace, écrit : le seul repère qui ne dépend pas de la
        // perception des couleurs. Pour un deutéranope, Personnel et Travail
        // ont la même teinte (écart CIEDE2000 de 2,7) — l'étiquette est alors
        // ce qui dit où l'on se trouve. Elle doit donc se LIRE : 12 px gras,
        // texte sombre (contraste ≥ 4,98 sur toutes les couleurs d'Espace).
        // Ajoutée APRÈS le trait : elle se peint par-dessus.
        this._etiq = new St.Label({
            text: espace.nom,
            reactive: false,
            style: `background-color: ${espace.couleur}; color: #0A1318;` +
                   `font-weight: 700; font-size: 12px; padding: 2px 9px;` +
                   `border-radius: 7px;`,
        });
        this.add_child(this._etiq);
        // Position provisoire : la mesurer ici n'a pas de sens, le conteneur
        // n'est pas encore sur la scène. majGeometrie la corrige aussitôt.
        this._etiq.set_position(12, -10);
    }
    _dessiner() {
        let cr = null;
        try {
            const [w, h] = this._trait.get_surface_size();
            if (w <= EP || h <= EP)
                return;
            cr = this._trait.get_context();
            const {r, g, b} = hexVersRGB(this._espace.couleur);
            cr.setLineWidth(EP);
            cr.setSourceRGBA(r, g, b, 1);
            if (this._espace.ephemere)
                cr.setDash([9, 6], 0);   // pointillé : Jetable
            cheminArrondi(cr, EP / 2, EP / 2, w - EP, h - EP, 11);
            cr.stroke();
        } catch (e) {
            logError(e, 'Codebyr: dessin du liseré');
        } finally {
            if (cr)
                cr.$dispose();
        }
    }
    majGeometrie(rect, zone) {
        // le liseré épouse le bord de la fenêtre (visible même maximisée)
        this.set_position(rect.x, rect.y);
        this.set_size(rect.width, rect.height);
        this._trait.set_position(0, 0);
        this._trait.set_size(rect.width, rect.height);

        // L'étiquette est posée à cheval sur le bord supérieur. Quand la
        // fenêtre touche le haut de l'écran — maximisée, ou simplement placée
        // tout en haut —, sa moitié haute passerait SOUS la barre supérieure ;
        // rangée dans la fenêtre, elle recouvrirait le premier bouton de
        // l'application (Fichiers, par exemple). Elle est alors
        // masquée : la barre du haut affiche le nom de l'Espace de la fenêtre
        // active, à côté du Sceau, sans rien recouvrir.
        let h = 0;
        try { h = this._etiq.get_preferred_height(-1)[1]; } catch (e) {}
        h = Math.round(h || 20);
        if (zone && rect.y - Math.ceil(h / 2) < zone.y) {
            this._etiq.hide();
        } else {
            this._etiq.set_position(12, -Math.round(h / 2));
            this._etiq.show();
        }
        this._trait.queue_repaint();
    }
});

class Coloriage {
    constructor(espaces, surEspaceActif = null) {
        this._espaces = espaces;
        this._suivis = new Map();   // MetaWindow -> {lisere, esp, signals:[]}
        this._displaySignals = [];
        this._rundir = GLib.get_user_runtime_dir() + '/codebyr';
        // Prévenu à chaque changement de fenêtre active, avec son Espace — ou
        // null. C'est ce qui alimente le nom affiché à côté du Sceau.
        this._surEspaceActif = surEspaceActif;
        // Prévenu quand l'Espace d'une fenêtre est établi, ou qu'elle part :
        // les pastilles du dock se redessinent.
        this.surChangement = null;
    }

    // L'Espace d'une fenêtre, tel que son liseré l'a établi — ou null.
    espaceDe(win) {
        const rec = this._suivis.get(win);
        return rec && rec.lisere ? rec.esp : null;
    }

    _prevenirChangement() {
        if (!this.surChangement)
            return;
        try { this.surChangement(); } catch (e) {
            logError(e, 'Codebyr: pastilles du dock');
        }
    }

    // L'Espace de la fenêtre active, tel que CE liseré l'a établi : par
    // filiation des processus, avec contrôle de la date de naissance. Jamais
    // par la classe de fenêtre, qu'une application choisit elle-même — le nom
    // affiché dans la barre du haut serait sinon usurpable, et un faux
    // « Banque » y serait pire qu'aucun repère.
    _signalerEspaceActif() {
        if (!this._surEspaceActif)
            return;
        let esp = null;
        try {
            const win = global.display.focus_window;
            const rec = win ? this._suivis.get(win) : null;
            esp = rec && rec.lisere ? rec.esp : null;
        } catch (e) {}
        try { this._surEspaceActif(esp); } catch (e) {
            logError(e, 'Codebyr: nom de l\'Espace actif');
        }
    }

    activer() {
        this._displaySignals.push(
            global.display.connect('window-created', (_d, win) => this._suivre(win, true)));
        this._displaySignals.push(
            global.display.connect('notify::focus-window', () => this._signalerEspaceActif()));
        // À chaque réempilement des fenêtres, on remet chaque liseré juste
        // au-dessus de SA fenêtre (sinon il passe dessous et on ne voit rien).
        this._displaySignals.push(
            global.display.connect('restacked', () => this._reempiler()));
        for (const actor of global.get_window_actors())
            this._suivre(actor.meta_window, false);
    }

    _reempiler() {
        for (const [win, rec] of this._suivis) {
            if (!rec.lisere)
                continue;
            const actor = win.get_compositor_private();
            if (actor) {
                try { global.window_group.set_child_above_sibling(rec.lisere, actor); } catch (e) {}
            }
        }
    }

    _suivre(win, diag) {
        if (!win || this._suivis.has(win))
            return;
        // Relecture des Espaces (Espaces personnalisés compris) : passe par le
        // cache ci-dessus, donc sans coût quand rien n'a changé.
        this._espaces = chargerEspaces();
        const rec = {lisere: null, signals: []};
        this._suivis.set(win, rec);

        if (diag && DIAG) {
            const c = classeDe(win);
            Main.notify('Codebyr — fenêtre détectée',
                'classe : ' + (c.wm || '—') + '   ·   app_id : ' + (c.app || '—'));
        }

        const tenter = () => {
            if (rec.lisere)
                return;
            const esp = espaceParProcessus(win, this._espaces, this._rundir);
            if (esp)
                this._colorer(win, rec, esp);
        };

        tenter();
        // l'app_id/wm-class peut arriver après la création : on re-tente.
        // On re-tente aussi un peu plus tard (la fenêtre/le processus peut
        // n'être pleinement identifiable qu'après coup).
        try { rec.signals.push(win.connect('notify::wm-class', () => {
            if (DIAG) Main.notify('Codebyr — classe mise à jour', classeDe(win).wm || '—');
            tenter();
        })); } catch (e) {}
        try { rec.signals.push(win.connect('notify::gtk-application-id', tenter)); } catch (e) {}
        for (const delai of [200, 700, 1500]) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delai, () => {
                tenter();
                return GLib.SOURCE_REMOVE;
            });
            rec.retryTimeouts = rec.retryTimeouts || [];
            rec.retryTimeouts.push(id);
        }
        rec.signals.push(win.connect('unmanaged', () => this._retirer(win)));
    }

    _colorer(win, rec, esp) {
        try {
            const lisere = new Lisere(esp);
            rec.esp = esp;
            global.window_group.add_child(lisere);
            const actor = win.get_compositor_private();
            if (actor)
                global.window_group.set_child_above_sibling(lisere, actor);
            const sync = () => {
                let zone = null;
                try { zone = win.get_work_area_current_monitor(); } catch (e) {}
                try { lisere.majGeometrie(win.get_frame_rect(), zone); } catch (e) {}
            };
            rec.lisere = lisere;
            // Fenêtre déjà active quand son Espace est enfin établi (retentatives) :
            // le nom apparaît sans attendre le prochain changement de focus.
            this._signalerEspaceActif();
            this._prevenirChangement();
            rec.signals.push(win.connect('position-changed', sync));
            rec.signals.push(win.connect('size-changed', sync));
            sync();
            // La taille finale de la fenêtre arrive souvent APRÈS la pose du
            // liseré (fenêtre à 0 px au départ) : on resynchronise plusieurs
            // fois pour attraper la géométrie définitive.
            rec.timeouts = [];
            for (const delai of [120, 350, 800, 1500]) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delai, () => {
                    sync();
                    return GLib.SOURCE_REMOVE;
                });
                rec.timeouts.push(id);
            }
            if (DIAG)
                Main.notify('Codebyr — liseré posé', esp.nom);
        } catch (e) {
            logError(e, 'Codebyr: dessin du liseré');
        }
    }

    _retirer(win) {
        const rec = this._suivis.get(win);
        if (!rec)
            return;
        for (const id of rec.signals) {
            try { win.disconnect(id); } catch (e) {}
        }
        for (const liste of [rec.timeouts, rec.retryTimeouts]) {
            if (liste) {
                for (const id of liste) {
                    try { GLib.Source.remove(id); } catch (e) {}
                }
            }
        }
        if (rec.lisere)
            rec.lisere.destroy();
        this._suivis.delete(win);
        this._signalerEspaceActif();
        this._prevenirChangement();
    }

    detruire() {
        for (const id of this._displaySignals) {
            try { global.display.disconnect(id); } catch (e) {}
        }
        this._displaySignals = [];
        this.surChangement = null;
        for (const win of [...this._suivis.keys()])
            this._retirer(win);
        this._surEspaceActif = null;
    }
}

// ── Les pastilles du dock ───────────────────────────────────────────────────
// Sous chaque application ouverte, une pastille par fenêtre, à la couleur de
// son Espace : Firefox ouvert dans Banque et dans Navigation porte une
// pastille verte et une orange. Toutes ont la même taille — une pastille plus
// grande pour la fenêtre active passait pour une erreur (vu sur la VM) : la
// sienne est seulement cerclée de blanc, les autres de leur propre couleur.
// Une fenêtre hors de tout Espace a une pastille blanche, comme le point de
// GNOME. Au-delà de cinq fenêtres, les suivantes ne s'affichent pas : un dock
// n'est pas une liste.
//
// Pures, et testées hors de GNOME : de quoi décider des pastilles, à partir
// des fenêtres d'une application et de l'Espace de chacune.
const PASTILLES_MAX = 5;
const PASTILLE_NEUTRE = '#ffffff';

function pastillesDe(fenetres, espaceDe, active) {
    return fenetres.slice(0, PASTILLES_MAX).map(win => {
        const esp = espaceDe(win);
        return {
            couleur: esp ? couleurSure(esp.couleur) : PASTILLE_NEUTRE,
            active: win === active,
        };
    });
}

function stylePastille(pastille) {
    const contour = pastille.active ? '#ffffff' : pastille.couleur;
    return 'width: 8px; height: 8px; border-radius: 5px;' +
        ` background-color: ${pastille.couleur}; border: 1px solid ${contour};`;
}

// Une rangée de pastilles, et le nom de l'Espace en clair quand il est donné :
// la couleur seule ne se lit pas par tout le monde. Le nom passe en texte,
// jamais en balisage.
function rangeePastilles(pastilles, nom) {
    const rangee = new St.BoxLayout({
        x_align: Clutter.ActorAlign.CENTER,
        style: 'spacing: 4px; padding-top: 6px;',
    });
    for (const pastille of pastilles) {
        rangee.add_child(new St.Widget({
            style: stylePastille(pastille),
            y_align: Clutter.ActorAlign.CENTER,
        }));
    }
    if (nom !== undefined) {
        rangee.add_child(new St.Label({
            text: nom,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.9em;',
        }));
    }
    return rangee;
}

// Toute icône d'application de GNOME — le dock, la vue d'ensemble, la grille
// des applications — est un AppDisplay.AppIcon, et le dock (Dash to Dock) en
// hérite. On décore donc la classe de GNOME, pas les rouages internes du dock :
// quand le dock change, les pastilles restent. Le point blanc de GNOME est
// rendu transparent, pas caché : GNOME et le dock le montrent et le cachent
// eux-mêmes.
class Pastilles {
    constructor(coloriage) {
        this._coloriage = coloriage;
        this._icones = new Set();
        this._injections = new InjectionManager();
        this._signaux = [];
    }

    activer() {
        const pastilles = this;
        this._injections.overrideMethod(AppDisplay.AppIcon.prototype, '_init',
            original => function (...args) {
                original.call(this, ...args);
                pastilles._decorer(this);
            });
        // Alt+Tab a ses propres icônes. Sa fenêtre ne vit que le temps du
        // choix et GNOME y fige la liste des fenêtres : on décore une fois,
        // à l'ouverture. Une erreur ici ne doit jamais priver de Alt+Tab.
        this._injections.overrideMethod(AltTab.AppSwitcherPopup.prototype, '_init',
            original => function (...args) {
                original.call(this, ...args);
                try {
                    for (const icone of this._items)
                        pastilles._decorerAltTab(icone, icone.cachedWindows);
                } catch (e) {
                    logError(e, 'Codebyr: pastilles d\'Alt+Tab');
                }
            });
        // Les vignettes des fenêtres d'une application (flèche du bas).
        this._injections.overrideMethod(AltTab.AppSwitcherPopup.prototype, '_createThumbnails',
            original => function (...args) {
                original.call(this, ...args);
                try {
                    pastilles._decorerVignettes(this._thumbnails);
                } catch (e) {
                    logError(e, 'Codebyr: pastilles des vignettes');
                }
            });
        // Le sélecteur de fenêtres, quand un raccourci l'ouvre.
        this._injections.overrideMethod(AltTab.WindowIcon.prototype, '_init',
            original => function (...args) {
                original.call(this, ...args);
                try {
                    pastilles._decorerAltTab(this, [this.window]);
                } catch (e) {
                    logError(e, 'Codebyr: pastille du sélecteur de fenêtres');
                }
            });
        // Les icônes qui existent déjà (le dock a pu s'ouvrir avant nous).
        this._parcourir(Main.layoutManager.uiGroup);
        this._signaux.push(global.display.connect('notify::focus-window',
            () => this._toutRedessiner()));
        this._coloriage.surChangement = () => this._toutRedessiner();
    }

    _parcourir(acteur) {
        if (acteur instanceof AppDisplay.AppIcon)
            this._decorer(acteur);
        for (const enfant of acteur.get_children())
            this._parcourir(enfant);
    }

    _decorer(icone) {
        if (!icone.app || !icone._iconContainer || this._icones.has(icone))
            return;
        const boite = new St.BoxLayout({
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            style: 'spacing: 3px;',
        });
        icone._iconContainer.add_child(boite);
        icone._codebyrPastilles = boite;
        this._icones.add(icone);
        // La boîte porte les connexions : détruite avec l'icône, elle les
        // emporte ; GNOME garde les siennes sur l'application. Et c'est sa
        // destruction, quelle qu'en soit la cause, qui fait oublier l'icône.
        icone.app.connectObject('windows-changed', () => this._dessiner(icone), boite);
        boite.connect('destroy', () => {
            this._icones.delete(icone);
            if (icone._codebyrPastilles === boite)
                delete icone._codebyrPastilles;
        });
        this._dessiner(icone);
    }

    _dessiner(icone) {
        const boite = icone._codebyrPastilles;
        if (!boite)
            return;
        boite.destroy_all_children();
        let fenetres = [];
        try {
            fenetres = icone.app.get_windows().filter(w => !w.skip_taskbar);
        } catch (e) {}
        const pastilles = pastillesDe(fenetres, w => this._coloriage.espaceDe(w),
            global.display.focus_window);
        // Le point de GNOME s'efface dès qu'une pastille le remplace, et
        // revient sinon (application lancée sans fenêtre encore).
        if (icone._dot)
            icone._dot.opacity = pastilles.length ? 0 : 255;
        for (const pastille of pastilles)
            boite.add_child(new St.Widget({style: stylePastille(pastille)}));
        // Même hauteur que le point de GNOME, quel que soit le thème.
        boite.translation_y = icone._dot ? icone._dot.translation_y : 0;
    }

    _toutRedessiner() {
        for (const icone of this._icones)
            this._dessiner(icone);
    }

    // Sous l'image : les icônes d'Alt+Tab sont des colonnes [image, nom].
    _decorerAltTab(icone, fenetres) {
        const pastilles = pastillesDe(fenetres || [], w => this._coloriage.espaceDe(w),
            global.display.focus_window);
        if (pastilles.length)
            icone.insert_child_at_index(rangeePastilles(pastilles), 1);
    }

    // Une vignette par fenêtre, chacune une colonne [image, titre]. Une
    // fenêtre hors Espace garde une rangée vide de même hauteur : les titres
    // restent alignés.
    _decorerVignettes(vignettes) {
        if (!vignettes)
            return;
        const active = global.display.focus_window;
        vignettes._items.forEach((item, i) => {
            const win = vignettes._windows[i];
            if (!win || !item.child)
                return;
            const esp = this._coloriage.espaceDe(win);
            const pastilles = pastillesDe([win], () => esp, active);
            item.child.insert_child_at_index(
                rangeePastilles(pastilles, esp ? esp.nom : ''), 1);
        });
    }

    detruire() {
        this._injections.clear();
        for (const id of this._signaux) {
            try { global.display.disconnect(id); } catch (e) {}
        }
        this._signaux = [];
        this._coloriage.surChangement = null;
        for (const icone of [...this._icones]) {
            try {
                if (icone._dot)
                    icone._dot.opacity = 255;
                icone._codebyrPastilles?.destroy();
            } catch (e) {}
        }
        this._icones.clear();
    }
}

// Espace de la fenêtre actuellement focalisée, par filiation des processus —
// jamais par la classe de fenêtre, qu'une application choisit elle-même.
function espaceFocalise(espaces, rundir) {
    let win = null;
    try { win = global.display.focus_window; } catch (e) {}
    if (!win)
        return null;
    return espaceParProcessus(win, espaces, rundir);
}

// ── Presse-papiers inter-Espaces ─────────────────────────────────────────
// Sous un compositeur Wayland partagé, tous les Espaces voient le MÊME
// presse-papiers : un secret copié dans Banque resterait lisible en basculant
// vers Navigation. Pour l'éviter, on VIDE le presse-papiers dès que le focus
// passe à un Espace différent de celui qui l'a rempli. Le transfert volontaire
// reste possible, mais EXPLICITE et confirmé (menu « Transférer vers… »).
//
// Limite assumée : ce n'est pas l'isolation matérielle de Qubes (compositeur
// partagé). La protection est temporelle — réduire la fenêtre de fuite. Soupape
// utilisateur : créer ~/.config/codebyr/presse-papiers-libre désactive tout
// nettoyage automatique.
class PressePapiers {
    constructor(getEspaces, rundir) {
        this._getEspaces = getEspaces;
        this._rundir = rundir;
        this._dernier = null;        // id du dernier Espace focalisé (non nul)
        this._transfert = null;      // {dest} transfert explicite autorisé
        this._focusId = 0;
        this._nettoyageId = 0;
        this._clip = St.Clipboard.get_default();
    }

    _actif() {
        const f = GLib.get_home_dir() + '/.config/codebyr/presse-papiers-libre';
        return !GLib.file_test(f, GLib.FileTest.EXISTS);
    }

    _espace() {
        return espaceFocalise(this._getEspaces(), this._rundir);
    }

    activer() {
        // Approche robuste : on ne dépend PAS du signal de sélection Wayland
        // (owner-changed ne capte pas fiablement les copies des clients comme
        // Firefox). On surveille simplement le focus : dès qu'on ENTRE dans un
        // Espace différent du précédent, on vide le presse-papiers. Ainsi un
        // secret copié dans Banque n'est jamais collable dans Navigation.
        const esp = this._espace();
        this._dernier = esp ? esp.id : null;
        try {
            this._focusId = global.display.connect('notify::focus-window',
                () => this._surFocus());
        } catch (e) {
            logError(e, 'Codebyr: presse-papiers (focus)');
        }
    }

    // Un Espace « sensible » est celui dont on ne veut rien laisser filtrer :
    // Blindage actif, ou réseau restreint (donc Banque).
    _sensible(id) {
        const esp = this._getEspaces().find(e => e.id === id);
        if (!esp)
            return false;
        return esp.blindage === 'renforce'
            || (esp.reseau && esp.reseau.mode === 'liste-blanche');
    }

    _surFocus() {
        if (!this._actif())
            return;
        const esp = this._espace();

        if (!esp) {
            // Bureau, Réglages, une application lancée hors Espace… On ne
            // cassait rien ici, pour ne pas gêner. Mais c'était un passage :
            // copier dans Banque, cliquer sur le bureau, puis ouvrir n'importe
            // quelle application — le secret était encore là, intact. La
            // frontière ne se franchissait pas d'Espace à Espace, elle se
            // contournait par le bureau.
            //
            // On vide donc aussi en SORTANT d'un Espace sensible. Pour un
            // Espace qui ne l'est pas, on ne touche à rien. Attention : est
            // sensible tout Espace blindé (voir _sensible). Navigation l'est
            // depuis la 1.12.0, Personnel et Travail depuis la 1.16.1 — ce
            // commentaire affirmait à tort le contraire pour Navigation.
            // Quitter un Espace livré pour le bureau vide donc le presse-papiers.
            if (this._dernier && this._sensible(this._dernier)) {
                this._vider();
                this._dernier = null;
            }
            return;
        }

        // Transfert explicite en cours vers CET Espace : on laisse le contenu
        // arriver (une fois), puis nettoyage différé pour qu'il ne traîne pas.
        if (this._transfert && esp.id === this._transfert.dest) {
            this._dernier = esp.id;
            this._planifierNettoyage();
            return;
        }

        // On entre dans un Espace différent du dernier → le presse-papiers ne
        // franchit pas la frontière : on le vide.
        if (this._dernier && esp.id !== this._dernier)
            this._vider();
        this._dernier = esp.id;
    }

    _vider() {
        try {
            this._clip.set_text(St.ClipboardType.CLIPBOARD, '');
            this._clip.set_text(St.ClipboardType.PRIMARY, '');
        } catch (e) {}
    }

    _planifierNettoyage() {
        if (this._nettoyageId)
            return;
        this._nettoyageId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 45, () => {
            this._vider();
            this._transfert = null;
            this._nettoyageId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    // Autorise le contenu actuel à franchir la frontière vers un Espace donné.
    autoriserTransfert(destId) {
        this._transfert = {dest: destId};
    }

    // Y a-t-il un contenu copié à transférer ? (callback avec le texte)
    lireContenu(cb) {
        try {
            this._clip.get_text(St.ClipboardType.CLIPBOARD, (_c, texte) => cb(texte || ''));
        } catch (e) {
            cb('');
        }
    }

    detruire() {
        if (this._focusId) {
            try { global.display.disconnect(this._focusId); } catch (e) {}
        }
        if (this._nettoyageId) {
            try { GLib.Source.remove(this._nettoyageId); } catch (e) {}
        }
    }
}

// Un menu de GNOME ne défile pas. Arrivé à la hauteur de l'écran, c'est le
// sous-menu qu'on déplie qui est écrasé, à zéro pixel : sur un écran de 768
// pixels de haut — un portable d'entrée de gamme —, déplier un Espace
// n'affichait plus rien, ni ses applications ni « Fermer cet Espace ». Le
// contenu du menu est donc placé dans une zone qui défile ; GNOME borne déjà
// sa hauteur à celle de l'écran (PanelMenu.Button), il ne lui manquait que de
// pouvoir rétrécir.
function rendreDefilant(menu) {
    const cadre = menu.box.get_parent();
    if (!cadre || typeof cadre.set_child !== 'function')
        return null;    // structure inattendue : le menu reste tel quel, sans défilement
    cadre.set_child(null);
    const defil = new St.ScrollView({
        style_class: 'vfade',
        hscrollbar_policy: St.PolicyType.NEVER,
        vscrollbar_policy: St.PolicyType.AUTOMATIC,
        // Superposée : une barre réservée élargirait le menu même quand il
        // tient à l'écran, c'est-à-dire presque toujours.
        overlay_scrollbars: true,
        child: menu.box,
    });
    cadre.set_child(defil);
    return defil;
}

// Où placer le défilement pour voir la zone [haut, bas], ou null si elle est
// déjà visible. Plus haute que la fenêtre, on en montre le HAUT : c'est le nom
// de l'Espace qu'on vient de déplier, le reste se trouve en dessous.
function defilementPourMontrer(haut, bas, valeur, page, min, max) {
    let cible;
    if (bas - haut >= page || haut < valeur)
        cible = haut;
    else if (bas > valeur + page)
        cible = bas - page;
    else
        return null;
    return Math.max(min, Math.min(cible, max - page));
}

function montrerDans(defil, premier, dernier) {
    if (!defil || !premier.get_stage() || !dernier.get_stage())
        return;
    const adj = defil.vadjustment;
    const cible = defilementPourMontrer(premier.get_allocation_box().y1,
        dernier.get_allocation_box().y2, adj.value, adj.page_size, adj.lower, adj.upper);
    if (cible !== null)
        adj.set_value(cible);
}

const Indicateur = GObject.registerClass(
class Indicateur extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, _('Codebyr Espaces'));
        this._extension = extension;

        const boite = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        boite.add_child(sceauDeLaBarre());
        // L'Espace de la fenêtre active, écrit : toujours au même endroit, sans
        // jamais recouvrir une application. Masqué hors Espace.
        this._repere = new St.BoxLayout({visible: false, y_align: Clutter.ActorAlign.CENTER});
        this._repereCouleur = new St.Widget({
            width: 10, height: 10, y_align: Clutter.ActorAlign.CENTER,
            style: 'border-radius: 5px; margin-right: 6px;',
        });
        this._repereNom = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-weight: 700;',
        });
        this._repere.add_child(this._repereCouleur);
        this._repere.add_child(this._repereNom);
        boite.add_child(this._repere);
        this.add_child(boite);
        this.accessible_name = 'Codebyr';

        this._defil = rendreDefilant(this.menu);
        // Au clavier, l'élément choisi reste à l'écran. Pas à la souris : un
        // élément à moitié caché, survolé, ferait défiler le menu sous le
        // pointeur, qui en survolerait aussitôt un autre.
        this.menu.connect('active-changed', (m, element) => {
            const ev = Clutter.get_current_event();
            if (element && ev && ev.type() === Clutter.EventType.KEY_PRESS)
                montrerDans(this._defil, element, element);
        });
        this.connect('destroy', () => this._oublierDefilement());

        // Menu reconstruit à chaque ouverture : reflète les Espaces personnalisés.
        this.menu.connect('open-state-changed', (m, open) => {
            if (open)
                this._rebuild();
        });
        this._rebuild();
    }

    _oublierDefilement() {
        if (this._idDefil) {
            GLib.Source.remove(this._idDefil);
            this._idDefil = 0;
        }
    }

    // Un Espace qu'on déplie est amené à l'écran, une fois son sous-menu
    // déployé (GNOME l'anime pendant un quart de seconde).
    _montrerEspace(sub) {
        this._oublierDefilement();
        this._idDefil = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._idDefil = 0;
            montrerDans(this._defil, sub, sub.menu.actor);
            return GLib.SOURCE_REMOVE;
        });
    }

    afficherEspace(esp) {
        if (!esp) {
            this._repere.hide();
            this.accessible_name = 'Codebyr';
            return;
        }
        this._repereCouleur.set_style(
            `border-radius: 5px; margin-right: 6px; background-color: ${esp.couleur};`);
        this._repereNom.text = esp.nom;
        this._repere.show();
        this.accessible_name = remplir(_('Codebyr — Espace actif : {nom}'), {nom: esp.nom});
    }

    _rebuild() {
        this.menu.removeAll();
        this._oublierDefilement();
        if (this._defil)
            this._defil.vadjustment.set_value(0);
        this._apps = chargerApps();
        const espaces = chargerEspaces();

        if (redemarrageAttendu()) {
            // GNOME demande confirmation, avec son compte à rebours habituel.
            this.menu.addAction('🔄  ' + _('Redémarrer pour finir la mise à jour'), () => {
                try {
                    SystemActions.getDefault().activateRestart();
                } catch (e) {
                    logError(e, 'Codebyr: redémarrage');
                    Main.notify('Codebyr', _('Redémarrez depuis le menu en haut à droite.'));
                }
            });
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        const entete = new PopupMenu.PopupMenuItem(_('Ouvrir une app dans un Espace'), {reactive: false});
        entete.label.add_style_class_name('codebyr-entete');
        this.menu.addMenuItem(entete);

        for (const e of espaces) {
            if (e.ephemere)
                continue;
            this._ajouterEspace(e, false);
        }
        this.menu.addAction('＋  ' + _('Créer un Espace…'), () => this._ouvrirFenetre(() => this._dialogueCreer()));
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const jetable = espaces.find(e => e.ephemere);
        if (jetable)
            this._ajouterEspace(jetable, true);
        this.menu.addAction(_('Ouvrir un lien en Jetable…'), () => this._ouvrirFenetre(() => this._dialogueLienJetable()));
        this.menu.addAction(_('Mode invité (prêter le PC)'), () => this._modeInvite());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('📋  ' + _('Transférer le presse-papiers vers…'),
            () => this._ouvrirFenetre(() => this._dialogueTransfert(espaces)));
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        // L'état du poste : ce qui ne se voit pas à l'usage.
        const etat = etatMisesAJour(ageDuTemoin());
        const ligne = new PopupMenu.PopupMenuItem(
            (etat.ok ? '✔  ' : '⚠  ') + etat.texte, {reactive: false});
        this.menu.addMenuItem(ligne);
        this.menu.addAction('🩺  ' + _('Vérifier ce poste'), () => this._executer(
            'kgx -- sh -c ' + GLib.shell_quote('codebyr-space verifier-poste; echo; read _'),
            _('Vérification du poste indisponible')));
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('🛡  ' + _('Assistant de sécurité'),
            () => this._executer('/usr/bin/codebyr-assistant',
                _('Assistant de sécurité indisponible')));
        this.menu.addAction('⚙  ' + _('Configuration Codebyr'),
            () => this._executer('/usr/bin/codebyr-config',
                _('Configuration Codebyr indisponible')));
    }

    // Une fenêtre du menu qui ne peut pas se construire le DIT, au lieu de ne
    // rien faire : c'est ainsi qu'« Autres applications… » s'était tue sous
    // GNOME 48. Le détail part au journal.
    _ouvrirFenetre(construire) {
        try {
            construire();
        } catch (e) {
            logError(e, 'Codebyr: fenêtre du menu');
            Main.notify('Codebyr', _('Cette fenêtre ne s\'ouvre pas. Détail : journalctl -b _COMM=gnome-shell'));
        }
    }

    _styleSwatch(couleur, choisie) {
        return `background-color: ${couleur}; width: 32px; height: 32px; border-radius: 8px;` +
            (choisie ? 'border: 3px solid #E7EEF1;' : 'border: 3px solid rgba(255,255,255,0.15);');
    }

    _dialogueCreer() {
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 12px; min-width: 470px;'});
        boite.add_child(new St.Label({text: _('Créer un Espace'),
            style: 'font-weight: 700; font-size: 15px;'}));
        boite.add_child(new St.Label({
            text: _('Un compartiment isolé et persistant, avec sa couleur.'),
            style: 'color: #93A6B0;'}));
        const entry = new St.Entry({
            hint_text: _('Nom (ex. Achats, Études, Association…)'),
            can_focus: true, x_expand: true, style: 'margin-top: 4px;'});
        boite.add_child(entry);
        boite.add_child(new St.Label({text: _('Couleur :'), style: 'margin-top: 4px;'}));

        const palette = ['#4E8FEF', '#8F6CF0', '#2FA36B', '#BF7600',
            '#E25551', '#43C7DF', '#E5679B', '#6E7E89'];
        const rang = new St.BoxLayout({style: 'spacing: 8px;'});
        const boutons = [];
        const etat = {couleur: palette[5]};
        for (const c of palette) {
            const b = new St.Button({style: this._styleSwatch(c, c === etat.couleur), can_focus: true});
            b.connect('clicked', () => {
                etat.couleur = c;
                for (let i = 0; i < boutons.length; i++)
                    boutons[i].set_style(this._styleSwatch(palette[i], palette[i] === etat.couleur));
            });
            boutons.push(b);
            rang.add_child(b);
        }
        boite.add_child(rang);
        dlg.contentLayout.add_child(boite);

        const creer = () => {
            const nom = entry.get_text().trim();
            dlg.close();
            if (nom) {
                this._executer('/usr/bin/codebyr-space create '
                    + GLib.shell_quote(nom) + ' ' + GLib.shell_quote(etat.couleur),
                    remplir(_('Création de l\'Espace « {nom} » impossible'), {nom}));
                Main.notify('Codebyr', remplir(_('Espace créé : {nom}'), {nom}));
            }
        };
        dlg.setButtons([
            {label: _('Annuler'), action: () => dlg.close(), key: Clutter.KEY_Escape},
            {label: _('Créer'), action: creer, default: true},
        ]);
        entry.clutter_text.connect('activate', creer);
        dlg.open();
        global.stage.set_key_focus(entry.clutter_text);
    }

    // L'écran de connexion de GNOME ne se laisse pas présélectionner un compte :
    // on dit donc AVANT d'y aller ce qu'il faudra choisir, et ce qui arrivera.
    _modeInvite() {
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 10px; max-width: 460px;'});
        boite.add_child(new St.Label({text: _('Prêter le PC à un invité'),
            style: 'font-weight: 700; font-size: 15px;'}));
        for (const texte of [
            _('Votre session reste ouverte et se verrouille : l\'invité ne voit ni vos fichiers ni vos Espaces.'),
            _('Sur l\'écran qui s\'ouvre, choisissez « Invité » : aucun mot de passe n\'est demandé.'),
            _('Tout ce que l\'invité fait est effacé à la fin de sa session.'),
        ]) {
            const ligne = new St.Label({text: '•  ' + texte});
            ligne.clutter_text.line_wrap = true;
            boite.add_child(ligne);
        }
        dlg.contentLayout.add_child(boite);
        const passer = () => {
            dlg.close();
            try {
                SystemActions.getDefault().activateSwitchUser();
            } catch (e) {
                logError(e, 'Codebyr: changement d\'utilisateur');
                Main.notify(_('Codebyr — Mode invité'),
                    _('Ouvrez le menu en haut à droite → Changer d\'utilisateur → Invité (aucun mot de passe demandé).'));
            }
        };
        dlg.setButtons([
            {label: _('Annuler'), action: () => dlg.close(), key: Clutter.KEY_Escape},
            {label: _('Passer à l\'invité'), action: passer, default: true},
        ]);
        dlg.open();
    }

    _dialogueLienJetable() {
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 10px; min-width: 440px;'});
        boite.add_child(new St.Label({
            text: _('Ouvrir un lien en Jetable'),
            style: 'font-weight: 700; font-size: 15px;',
        }));
        boite.add_child(new St.Label({
            text: _('Le lien s\'ouvrira dans une bulle isolée qui s\'autodétruit à la fermeture.'),
            style: 'color: #93A6B0;',
        }));
        const entry = new St.Entry({
            hint_text: 'https://…', can_focus: true, x_expand: true,
            style: 'margin-top: 6px;',
        });
        boite.add_child(entry);
        dlg.contentLayout.add_child(boite);

        const ouvrir = () => {
            const u = entry.get_text().trim();
            dlg.close();
            if (u)
                this._executer('/usr/bin/codebyr-jetable ' + GLib.shell_quote(u),
                    _('Ouverture en Jetable impossible'));
        };
        dlg.setButtons([
            {label: _('Annuler'), action: () => dlg.close(), key: Clutter.KEY_Escape},
            {label: _('Ouvrir en Jetable'), action: ouvrir, default: true},
        ]);
        entry.clutter_text.connect('activate', ouvrir);
        dlg.open();
        global.stage.set_key_focus(entry.clutter_text);
    }

    _dialogueTransfert(espaces) {
        const pp = this._extension.pressePapiers;
        if (!pp) {
            Main.notify('Codebyr', _('Presse-papiers inter-Espaces indisponible.'));
            return;
        }
        pp.lireContenu((texte) => {
            if (!texte || !texte.trim()) {
                Main.notify(_('Codebyr — Presse-papiers'),
                    _('Rien à transférer. Copiez d\'abord un texte (Ctrl+C) dans un Espace, puis rouvrez ce menu.'));
                return;
            }
            this._ouvrirTransfert(espaces, texte, pp);
        });
    }

    _ouvrirTransfert(espaces, texte, pp) {
        const rundir = GLib.get_user_runtime_dir() + '/codebyr';
        const source = espaceFocalise(espaces, rundir);
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 10px; min-width: 460px;'});
        boite.add_child(new St.Label({
            text: _('Transférer le presse-papiers'),
            style: 'font-weight: 700; font-size: 15px;',
        }));
        // On n'affiche JAMAIS le contenu (ce peut être un mot de passe) : seulement
        // sa taille et l'Espace d'origine. Le transfert entre Espaces est une
        // action délibérée, pas une fuite silencieuse.
        boite.add_child(new St.Label({
            text: remplir(source
                ? n_('Contenu copié depuis « {source} » ({n} caractère).',
                    'Contenu copié depuis « {source} » ({n} caractères).', texte.length)
                : n_('Contenu copié ({n} caractère).', 'Contenu copié ({n} caractères).', texte.length),
                {source: source?.nom, n: texte.length})
                + '\n' + _('Vers quel Espace l\'autoriser ?'),
            style: 'color: #93A6B0;',
        }));
        for (const e of espaces) {
            if (source && e.id === source.id)
                continue;   // inutile de transférer vers soi-même
            const b = new St.Button({
                label: e.nom, can_focus: true, x_align: Clutter.ActorAlign.FILL,
                style: 'padding: 9px 14px; border-radius: 8px; margin-top: 2px;'
                    + 'background-color: ' + (e.couleur || '#43C7DF') + '22;'
                    + 'border-left: 4px solid ' + (e.couleur || '#43C7DF') + ';',
            });
            b.connect('clicked', () => {
                dlg.close();
                pp.autoriserTransfert(e.id);
                Main.notify(_('Codebyr — Presse-papiers'),
                    remplir(_('Autorisé vers « {nom} ». Basculez sur cet Espace et collez (Ctrl+V). Le presse-papiers sera ensuite effacé.'), {nom: e.nom}));
            });
            boite.add_child(b);
        }
        dlg.contentLayout.add_child(boite);
        dlg.setButtons([{label: _('Annuler'), action: () => dlg.close(),
            key: Clutter.KEY_Escape, default: true}]);
        dlg.open();
    }

    _ajouterEspace(e, jetable) {
        const blinde = e.blindage === 'renforce';
        const titre = (jetable ? _('Jetable (éphémère)') : e.nom) + (blinde ? '  🛡' : '');
        const sub = new PopupMenu.PopupSubMenuMenuItem(titre);
        const pastille = new St.Widget({
            style: `background-color: ${e.couleur}; border-radius: 6px;` +
                   (jetable ? 'border: 1.5px dashed #0A1318;' : ''),
            width: 12, height: 12,
            y_align: Clutter.ActorAlign.CENTER,
        });
        sub.insert_child_at_index(pastille, 1);
        // Applications propres à l'Espace si définies (e.apps), sinon liste commune.
        const apps = (Array.isArray(e.apps) && e.apps.length) ? e.apps : this._apps;
        for (const app of apps)
            sub.menu.addAction(app.nom, () => this._lancer(e.id, app.cmd));
        // Toute application installée (par n'importe quel moyen : magasin, apt,
        // Flatpak…) est lançable ici, sans passer par un enregistrement manuel.
        sub.menu.addAction('➕  ' + _('Autres applications…'), () => this._ouvrirFenetre(() => this._dialogueApps(e)));
        sub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        sub.menu.addAction(_('Fermer cet Espace'), () => this._gerer('close', e.id, e.nom));
        if (!jetable) {
            sub.menu.addAction(_('Vider ses données'), () => this._gerer('purge', e.id, e.nom));
            sub.menu.addAction(_('Créer un instantané (sauvegarde)'), () => this._gerer('export', e.id, e.nom));
            sub.menu.addAction(_('Revenir à un instantané…'), () => this._ouvrirFenetre(() => this._dialogueInstantanes(e.id, e.nom)));
            if (!e._systeme)
                sub.menu.addAction(_('Supprimer cet Espace'), () => this._gerer('delete', e.id, e.nom));
        }
        this.menu.addMenuItem(sub);
        // Menu à la hauteur de l'écran : GNOME rend alors le sous-menu
        // « défilant », ce qui l'autorise à rétrécir jusqu'à zéro — et c'est
        // ce qu'il devient, puisque le contenu d'une zone qui défile reçoit sa
        // hauteur MINIMALE. Avec notre défilement, le sous-menu garde toute sa
        // hauteur et c'est le menu entier qui défile.
        if (this._defil)
            sub.menu._needsScrollbar = () => false;
        sub.menu.connect('open-state-changed', (m, ouvert) => {
            if (ouvert)
                this._montrerEspace(sub);
        });
    }

    // Toutes les applications installées (magasin, apt, Flatpak…), via leurs
    // .desktop. Gio.AppInfo fait le parsing pour nous.
    _appsInstallees() {
        const out = [];
        try {
            for (const info of Gio.AppInfo.get_all()) {
                if (!info.should_show())
                    continue;
                // Les outils de Codebyr (Assistant, Configuration, Bienvenue…)
                // appartiennent au bureau : les ouvrir DANS un Espace n'a pas de
                // sens. Configuration Codebyr les écarte déjà (applications.py).
                if ((info.get_id() || '').toLowerCase().startsWith('io.codebyr.'))
                    continue;
                const nom = info.get_name();
                let cmd = info.get_commandline() || '';
                cmd = cmd.replace(/\s*%[a-zA-Z]/g, '').trim();   // retire %U, %f…
                if (nom && cmd)
                    out.push({nom, cmd});
            }
        } catch (e) {
            logError(e, 'Codebyr: liste des applications');
        }
        out.sort((a, b) => a.nom.localeCompare(b.nom));
        return out;
    }

    _dialogueApps(esp) {
        const toutes = this._appsInstallees();
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 10px; min-width: 480px;'});
        boite.add_child(new St.Label({
            text: remplir(_('Ouvrir une application dans « {nom} »'), {nom: esp.nom}),
            style: 'font-weight: 700; font-size: 15px;',
        }));
        const recherche = new St.Entry({
            hint_text: _('Rechercher une application…'), can_focus: true, x_expand: true,
        });
        boite.add_child(recherche);

        // Le contenu d'un St.ScrollView est sa propriété « child » depuis GNOME
        // 46 : c'est ainsi que GNOME 48 remplit les siens, et la bibliothèque
        // n'offre plus que set_child (add_actor a disparu).
        const liste = new St.BoxLayout({vertical: true, style: 'spacing: 2px;'});
        const scroll = new St.ScrollView({style: 'max-height: 360px;', x_expand: true, child: liste});
        boite.add_child(scroll);
        dlg.contentLayout.add_child(boite);

        // « peupler », pas « remplir » : ce nom est celui de la fonction qui
        // complète les textes traduits. Redéclaré ici, il la masquait dans
        // toute la méthode, et le titre de la fenêtre échouait avant elle
        // (ReferenceError) — « Autres applications… » ne s'ouvrait plus.
        // tests/test_traduction.py le refuse.
        const peupler = (filtre) => {
            liste.destroy_all_children();
            const f = (filtre || '').trim().toLowerCase();
            let n = 0;
            for (const app of toutes) {
                if (f && !app.nom.toLowerCase().includes(f))
                    continue;
                if (n >= 200)
                    break;
                n++;
                const b = new St.Button({
                    label: app.nom, can_focus: true, x_align: Clutter.ActorAlign.FILL,
                    style: 'padding: 9px 12px; border-radius: 8px;'
                        + 'background-color: rgba(67,199,223,0.08);',
                });
                b.connect('clicked', () => {
                    dlg.close();
                    this._lancer(esp.id, app.cmd);
                });
                liste.add_child(b);
            }
            if (n === 0)
                liste.add_child(new St.Label({
                    text: _('Aucune application trouvée.'),
                    style: 'color: #93A6B0; padding: 9px 12px;',
                }));
        };
        peupler('');
        recherche.clutter_text.connect('text-changed', () => peupler(recherche.get_text()));

        dlg.setButtons([{label: _('Fermer'), action: () => dlg.close(),
            key: Clutter.KEY_Escape, default: true}]);
        dlg.open();
        global.stage.set_key_focus(recherche.clutter_text);
    }

    // Lance une commande et SURVEILLE son sort. Avant, on lançait sans jamais
    // regarder : quand une application ne démarrait pas, il ne se passait
    // simplement rien à l'écran, et l'utilisateur n'avait aucun moyen de
    // savoir pourquoi.
    _executer(ligne, echec) {
        let argv;
        try {
            const [ok, parse] = GLib.shell_parse_argv(ligne);
            if (!ok)
                throw new Error('ligne de commande illisible');
            argv = parse;
        } catch (e) {
            Main.notify('Codebyr', echec);
            return;
        }
        let proc;
        try {
            // Aucun tuyau sur la sortie : une application bavarde (un
            // navigateur, par exemple) remplirait la mémoire de GNOME Shell.
            // Le détail va déjà dans le journal — « journalctl -t codebyr ».
            proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notify('Codebyr', echec);
            return;
        }
        const debut = GLib.get_monotonic_time();
        proc.wait_check_async(null, (p, res) => {
            try {
                p.wait_check_finish(res);
            } catch (e) {
                // Un échec RAPIDE, c'est un lancement qui n'a pas abouti. Un
                // code de sortie non nul après plusieurs secondes, c'est
                // l'application qui a fini ainsi : ça ne nous regarde pas.
                const secondes = (GLib.get_monotonic_time() - debut) / 1000000;
                if (secondes < 3) {
                    Main.notify('Codebyr — ' + echec,
                        _('Détail : ouvrez un terminal et tapez  journalctl -t codebyr -n 20'));
                }
            }
        });
    }

    _lancer(id, cmd) {
        // L'identifiant vient du registre : échappé, il reste UN argument.
        // Sans cela, « banque -- /bin/sh » ajouterait son propre « -- » et
        // choisirait le programme lancé dans l'Espace.
        let commande = '/usr/bin/codebyr-space launch ' + GLib.shell_quote(id);
        if (cmd)
            commande += ' -- ' + cmd;
        this._executer(commande, remplir(_('Impossible d\'ouvrir l\'Espace {nom}'), {nom: id}));
    }

    _gerer(action, id, nom) {
        try {
            this._executer('/usr/bin/codebyr-space ' + action + ' ' + GLib.shell_quote(id),
                remplir(_('Action « {action} » impossible sur {nom}'), {action, nom}));
            const msgs = {
                close: _('Espace fermé : {nom}'),
                purge: _('Données effacées : {nom}'),
                export: _('Sauvegardé (dossier « Espaces-Codebyr ») : {nom}'),
                import: _('Restauré depuis la dernière sauvegarde : {nom}'),
                delete: _('Espace supprimé : {nom}'),
            };
            Main.notify('Codebyr', remplir(msgs[action] || '{nom}', {nom}));
        } catch (e) {
            Main.notify('Codebyr', remplir(_('Action impossible sur {nom}'), {nom}));
        }
    }

    _dateLisible(fichier) {
        const m = fichier.match(/-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.tar\.gz$/);
        if (!m)
            return fichier;
        return remplir(_('{jour}/{mois}/{annee} à {heure}h{minute}'),
            {jour: m[3], mois: m[2], annee: m[1], heure: m[4], minute: m[5]});
    }

    _dialogueInstantanes(id, nom) {
        const dir = GLib.get_home_dir() + '/Espaces-Codebyr';
        const fichiers = [];
        try {
            const en = Gio.File.new_for_path(dir).enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null) {
                const n = info.get_name();
                if (n.startsWith(id + '-') && n.endsWith('.tar.gz'))
                    fichiers.push(n);
            }
            en.close(null);
        } catch (e) {}
        fichiers.sort().reverse();
        if (!fichiers.length) {
            Main.notify('Codebyr',
                remplir(_('Aucun instantané pour {nom}. Faites d\'abord « Créer un instantané ».'), {nom}));
            return;
        }
        const dlg = new ModalDialog.ModalDialog({destroyOnClose: true});
        const boite = new St.BoxLayout({vertical: true, style: 'spacing: 8px; min-width: 470px;'});
        boite.add_child(new St.Label({
            text: remplir(_('Revenir à un instantané de « {nom} »'), {nom}),
            style: 'font-weight: 700; font-size: 15px;',
        }));
        boite.add_child(new St.Label({
            text: _('Choisissez la date à laquelle restaurer cet Espace :'),
            style: 'color: #93A6B0; margin-bottom: 4px;',
        }));
        for (const f of fichiers) {
            const label = this._dateLisible(f);
            const b = new St.Button({
                label: label, can_focus: true, x_align: Clutter.ActorAlign.FILL,
                style: 'padding: 9px 14px; border-radius: 8px; background-color: rgba(67,199,223,0.12);',
            });
            b.connect('clicked', () => {
                dlg.close();
                this._executer(
                    '/usr/bin/codebyr-space import ' + GLib.shell_quote(id) + ' ' + GLib.shell_quote(dir + '/' + f),
                    remplir(_('Restauration de {nom} impossible'), {nom}));
                Main.notify('Codebyr', remplir(_('{nom} restauré à l\'instantané du {date}'), {nom, date: label}));
            });
            boite.add_child(b);
        }
        dlg.contentLayout.add_child(boite);
        dlg.setButtons([{label: _('Annuler'), action: () => dlg.close(),
            key: Clutter.KEY_Escape, default: true}]);
        dlg.open();
    }
});

// Un correctif qui n'agit qu'au redémarrage — un noyau, avant tout. La mise à
// jour automatique l'installe sans personne devant l'écran ; l'ancien noyau
// continue de tourner, avec ses failles, jusqu'au redémarrage, et rien ne le
// montre. Debian le note dans ce fichier (hook noyau d'unattended-upgrades) :
// on le dit une fois par session, et le menu du Sceau propose de redémarrer
// tant qu'il est là.
const REDEMARRAGE = '/run/reboot-required';

function redemarrageAttendu() {
    return GLib.file_test(REDEMARRAGE, GLib.FileTest.EXISTS);
}

// L'état du poste, dit dans le menu du Sceau : la dernière mise à jour
// automatique, d'après le témoin qu'apt pose à chaque passage. Un poste qui
// ne se met plus à jour se tait, exactement comme un poste sain : on le dit.
const TEMOIN_MISES_A_JOUR = '/var/lib/apt/periodic/upgrade-stamp';
const JOURS_SANS_MISE_A_JOUR = 4;

// ageSecondes : l'âge du témoin, ou null s'il n'existe pas.
function etatMisesAJour(ageSecondes) {
    if (ageSecondes === null || ageSecondes < 0)
        return {ok: false, texte: _('Mises à jour : jamais vérifiées sur ce poste')};
    const jours = Math.floor(ageSecondes / 86400);
    if (jours < 1)
        return {ok: true, texte: _('Mises à jour vérifiées aujourd\'hui')};
    if (jours < JOURS_SANS_MISE_A_JOUR) {
        return {ok: true, texte: remplir(
            n_('Mises à jour vérifiées il y a {n} jour', 'Mises à jour vérifiées il y a {n} jours', jours),
            {n: String(jours)})};
    }
    return {ok: false, texte: remplir(
        n_('Aucune mise à jour vérifiée depuis {n} jour', 'Aucune mise à jour vérifiée depuis {n} jours', jours),
        {n: String(jours)})};
}

function ageDuTemoin() {
    try {
        const info = Gio.File.new_for_path(TEMOIN_MISES_A_JOUR).query_info(
            'time::modified', Gio.FileQueryInfoFlags.NONE, null);
        return Math.floor(Date.now() / 1000) - info.get_attribute_uint64('time::modified');
    } catch (e) {
        return null;
    }
}

class Redemarrage {
    activer() {
        this._prevenu = false;
        this._suivi = Gio.File.new_for_path(REDEMARRAGE).monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._suivi.connect('changed', () => this._prevenir());
        this._prevenir();
    }

    _prevenir() {
        if (this._prevenu || !redemarrageAttendu())
            return;
        this._prevenu = true;
        Main.notify(_('Redémarrage conseillé'),
            _('Une mise à jour de sécurité est installée : elle n\'agira qu\'au prochain redémarrage. Menu du Sceau → « Redémarrer pour finir la mise à jour ».'));
    }

    detruire() {
        this._suivi?.cancel();
        this._suivi = null;
    }
}

export default class CodebyrExtension extends Extension {
    enable() {
        // La session s'ouvre sur le bureau, pas sur la vue d'ensemble. GNOME y
        // affiche le dock par-dessus tout, et donc par-dessus la fenêtre
        // « Bienvenue » : l'icône d'une application venait se poser sur son
        // bouton « Suivant ».
        //
        // La vue d'ensemble n'est retirée que le temps du démarrage : GNOME ne
        // l'ouvre que s'il la croit disponible à cet instant. Elle revient dès
        // « startup-complete », et la touche Super l'ouvre comme d'habitude.
        // Rien à faire quand l'extension est réactivée plus tard (après un
        // déverrouillage, par exemple) : le démarrage est passé.
        if (Main.layoutManager._startingUp) {
            this._avecVueEnsemble = Main.sessionMode.hasOverview;
            Main.sessionMode.hasOverview = false;
            this._finDemarrage = Main.layoutManager.connect('startup-complete',
                () => this._rendreVueEnsemble());
        }
        this._masquerIconesDesApercus();
        this._espaces = chargerEspaces();
        this._apps = chargerApps();
        this._indicateur = new Indicateur(this);
        Main.panel.addToStatusArea('codebyr-espaces', this._indicateur, 1, 'right');
        try {
            this._coloriage = new Coloriage(this._espaces,
                esp => this._indicateur?.afficherEspace(esp));
            this._coloriage.activer();
        } catch (e) {
            logError(e, 'Codebyr: activation du coloriage');
        }
        try {
            if (this._coloriage) {
                this._pastilles = new Pastilles(this._coloriage);
                this._pastilles.activer();
            }
        } catch (e) {
            logError(e, 'Codebyr: activation des pastilles du dock');
        }
        try {
            this.pressePapiers = new PressePapiers(
                () => chargerEspaces(), GLib.get_user_runtime_dir() + '/codebyr');
            this.pressePapiers.activer();
        } catch (e) {
            logError(e, 'Codebyr: activation du presse-papiers');
        }
        try {
            this._redemarrage = new Redemarrage();
            this._redemarrage.activer();
        } catch (e) {
            logError(e, 'Codebyr: suivi du redémarrage');
        }
    }

    _rendreVueEnsemble() {
        if (this._finDemarrage) {
            Main.layoutManager.disconnect(this._finDemarrage);
            this._finDemarrage = null;
            Main.sessionMode.hasOverview = this._avecVueEnsemble;
        }
    }

    // Vue d'ensemble : plus d'icône d'application à cheval sur le bas de
    // chaque fenêtre. Elle recouvrait son contenu — le bouton « Suivant » de
    // « Bienvenue » — et répétait ce que dit déjà le titre,
    // affiché au survol. GNOME prévoit qu'elle soit masquée : son propre code
    // teste sa visibilité (WindowPreview.vfunc_has_overlaps).
    //
    // Masquée chaque fois que GNOME la met à l'échelle : dès la création de
    // l'aperçu, puis à chaque ouverture de la vue d'ensemble — ce qui couvre
    // les aperçus déjà créés quand l'extension s'active.
    _masquerIconesDesApercus() {
        const masquees = this._iconesMasquees = new Set();
        this._injections = new InjectionManager();
        this._injections.overrideMethod(WindowPreview.WindowPreview.prototype, '_updateIconScale',
            original => function () {
                original.call(this);
                if (this._icon?.visible) {
                    this._icon.hide();
                    masquees.add(this);
                    this.connect('destroy', () => masquees.delete(this));
                }
            });
    }

    _rendreIconesDesApercus() {
        this._injections?.clear();
        this._injections = null;
        for (const apercu of this._iconesMasquees ?? [])
            apercu._icon?.show();
        this._iconesMasquees = null;
    }

    disable() {
        this._rendreVueEnsemble();
        this._rendreIconesDesApercus();
        this._pastilles?.detruire();
        this._pastilles = null;
        this._coloriage?.detruire();
        this._coloriage = null;
        this.pressePapiers?.detruire();
        this.pressePapiers = null;
        this._redemarrage?.detruire();
        this._redemarrage = null;
        this._indicateur?.destroy();
        this._indicateur = null;
        this._espaces = null;
    }
}
