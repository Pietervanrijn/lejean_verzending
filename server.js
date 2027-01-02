require('dotenv').config();
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const crypto = require('crypto');
const { PDFDocument, degrees } = require('pdf-lib');
const { OAuth2Client } = require('google-auth-library');
// --- Eenmalige Chrome-aanwezigheid-check bij opstarten (puppeteer-printen) --
// Diagnostiek voor het terugkerende "Could not find Chrome"-probleem: logt
// bij elke opstart keihard of Puppeteer's Chrome daadwerkelijk bestaat op de
// plek waar hij 'm verwacht (PUPPETEER_CACHE_DIR), in plaats van pas te
// ontdekken dat hij ontbreekt zodra iemand een pakbon probeert te printen.
try {
  var puppeteerStartupCheck = require('puppeteer');
  var chromeCheckPath = puppeteerStartupCheck.executablePath();
  var chromeCheckExists = fs.existsSync(chromeCheckPath);
  console.log('[chrome-check] PUPPETEER_CACHE_DIR=' + (process.env.PUPPETEER_CACHE_DIR || '(niet gezet)') + ' | verwacht Chrome op: ' + chromeCheckPath + ' | bestaat: ' + chromeCheckExists);
} catch (chromeCheckErr) {
  console.error('[chrome-check] kon Chrome-executable niet bepalen:', chromeCheckErr.message);
}
const app = express();
// Railway zet TLS af bij zijn eigen proxy en stuurt intern gewoon HTTP door
// naar deze container. Zonder "trust proxy" denkt Express daardoor dat elk
// verzoek plain-HTTP is (req.protocol === "http"), ook als de bezoeker via
// https:// binnenkwam. Dat gaf op 2026-08-31 een concreet probleem: het
// gegenereerde print-agent-scriptje (zie buildPrintAgentScript) bakte zijn
// eigen BASE_URL met "http://", waardoor elk verzoek van het scriptje bij
// Railway een 301-redirect naar https:// terugkreeg die het scriptje niet
// volgt - het station kon daardoor nooit printjobs ophalen. Met trust proxy
// aan leest Express de X-Forwarded-Proto-header van Railway's proxy en klopt
// req.protocol weer.
app.set('trust proxy', 1);
// Standaard limiet van express.json() is 100kb - genoeg voor 1 pakbon, maar
// de pakbon-HTML bevat per pagina een ingebakken base64-vervoerderslogo
// (5-8kb) plus opmaak/producttabel. Bij het in 1x afdrukken van meerdere
// geselecteerde pakbonnen (POST naar /api/print-stations/:id/print-pakbon,
// zie printPakbonnen() in index.html) werd die 100kb al bij een handvol
// orders overschreden - Express verwierp het verzoek dan stilzwijgend vóór
// de route-code ooit draaide, wat als generieke "Pakbon versturen naar
// printer mislukt" bij de gebruiker terechtkwam terwijl 1 pakbon tegelijk
// wel altijd werkte. 25mb is ruim voldoende voor een hele dagselectie.
app.use(express.json({ limit: '25mb' }));
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.LIGHTSPEED_API_KEY;
const API_SECRET = process.env.LIGHTSPEED_API_SECRET;
const SHOP = 'nl';

// --- Trunkrs-labelintegratie ---------------------------------------------
// TRUNKRS_BASE_URL staat standaard op productie, maar is overschrijfbaar
// (bv. naar de staging-omgeving van Trunkrs) zonder codewijziging.
const TRUNKRS_API_KEY = process.env.TRUNKRS_API_KEY;
const TRUNKRS_BASE_URL = process.env.TRUNKRS_BASE_URL || 'https://api.trunkrs.nl/api/v2';
const trunkrsHeaders = () => ({ 'x-api-key': TRUNKRS_API_KEY, 'Content-Type': 'application/json' });

// Volledige, officiële lijst van Trunkrs state.code-waarden (uit hun v2 API-
// schema, https://github.com/Trunkrs/v2-api-documentation) - ter referentie
// en voor de auto-transitie hieronder. DATA_RECEIVED/DATA_PROCESSED zijn
// zuiver administratief (label aangemaakt, nog niets fysiek gebeurd).
// SHIPMENT_SORTED is de eerste fysieke scan: de zending is binnengekomen en
// gesorteerd op het Trunkrs-warehouse. Alles daarna (sub-depot, bij de
// bezorger, bezorgd) impliceert dat die eerste warehouse-scan al heeft
// plaatsgevonden. Op verzoek van Pieter (2026-08-29) is dít het moment
// waarop een order automatisch van "Gecreëerde labels" naar "Verzonden"
// overgaat.
const TRUNKRS_WAREHOUSE_SCAN_OR_LATER_CODES = [
  'SHIPMENT_SORTED',
  'SHIPMENT_SORTED_AT_SUB_DEPOT',
  'SHIPMENT_ACCEPTED_BY_DRIVER',
  'SHIPMENT_DELIVERED',
  'SHIPMENT_DELIVERED_TO_NEIGHBOR',
  'SHIPMENT_NOT_DELIVERED'
];
// Uitzonderingscodes worden bewust NIET automatisch als "verzonden" geteld:
// EXCEPTION_SHIPMENT_NOT_ARRIVED betekent expliciet dat de warehouse-scan nog
// niet heeft plaatsgevonden, en de overige EXCEPTION_*/RETURN_*-codes vragen
// om aparte aandacht i.p.v. stilzwijgend als "verzonden" te tellen. Zulke
// orders blijven in "Gecreëerde labels" staan, met hun eigen statusbadge.

// Codes die we als "definitief bezorgd" beschouwen - gebruikt om te bepalen
// wanneer we mogen stoppen met statussen verversen bij Trunkrs (zie
// /api/trunkrs/refresh-statuses verderop, TRUNKRS_REFRESH_DELIVERED_GRACE_MS).
// Zonder zo'n afkap blijft ELKE ooit aangemaakte Trunkrs-zending voor altijd
// meegenomen bij "Statussen verversen" (elke tabwissel naar "Gecreëerde
// labels"/"Verzonden", en de knop), wat die actie na verloop van maanden
// steeds trager maakt - gemeld door Pieter (19-09-2026: het duurt lang
// voordat de status van de zending wordt bijgewerkt).
// Bewust een kleinere set dan TRUNKRS_WAREHOUSE_SCAN_OR_LATER_CODES
// hierboven, en bewust ZONDER SHIPMENT_NOT_DELIVERED (bug gemeld door
// Pieter, 25-09-2026, ORD81274): die status bleek in de praktijk geen
// eindpunt maar een tussenstap voor een nieuwe bezorgpoging - bij ORD81274
// gaf Trunkrs deze status met reasonCode NO_TIME_LEFT_IN_TIMESLOT (de
// bezorger kwam er die dag niet meer aan toe), waarna de zending alsnog is
// bezorgd. Toen deze status hier nog wel bij stond, werd zo'n order als
// "klaar" beschouwd, stopte het pollen, en bleef de kaart in LJ Verzending
// op "Niet bezorgd" staan terwijl Trunkrs allang "Bezorgd" liet zien.
// Zulke orders (en overige EXCEPTION_*/RETURN_*-codes) blijven daarom
// gewoon meedoen met "Statussen verversen" - tot de 14-dagen-afkap
// hieronder, net als elke andere nog niet (definitief) bezorgde zending.
const TRUNKRS_DELIVERED_CODES = ['SHIPMENT_DELIVERED', 'SHIPMENT_DELIVERED_TO_NEIGHBOR'];

// Codes die we voor de Insights-tab ("Zendingen") als "definitief niet
// (meer) bezorgd" tellen - dus NIET SHIPMENT_NOT_DELIVERED (zie hierboven,
// dat kan nog een latere bezorgpoging krijgen), wel de EXCEPTION_*/RETURN_*-
// codes en Trunkrs' eigen CANCELLED (te onderscheiden van onze eigen
// trunkrsLabelsStore[key].cancelledAt, die juist uitgesloten wordt van de
// Zendingen-telling - zie aggregateZendingenInsights).
const TRUNKRS_PROBLEEM_CODES_PREFIXEN = ['EXCEPTION_', 'RETURN_'];
function isTrunkrsProbleemCode(code) {
  if (!code) return false;
  if (code === 'CANCELLED') return true;
  return TRUNKRS_PROBLEEM_CODES_PREFIXEN.some(function(p) { return code.indexOf(p) === 0; });
}

// --- Pack & Go: aparte PIN-beveiliging (wie heeft een label geprint?) ----
// Op verzoek van Pieter (2026-08-29): geen volledige gebruikersaccounts,
// alleen een lichte PIN-check specifiek voor het Pack & Go-scherm, zodat
// duidelijk is wie een label heeft aangemaakt/geprint. Medewerkers (naam +
// PIN) worden beheerd via het instellingenpaneel in de app zelf (rechter
// zijbalk, tandwiel-icoon) en persistent opgeslagen op DATA_DIR — zie
// packgoMedewerkersStore verderop, samen met de andere status-bestanden.

// --- Toegangsbeveiliging -----------------------------------------------
// Deze app toonde eerst klantgegevens en liet acties uitvoeren zonder enige
// login, en draaide daarna een tijd achter één gedeeld HTTP Basic Auth-
// wachtwoord (APP_USERNAME/APP_PASSWORD) voor de hele app. Op verzoek van
// Pieter (31-12-2026) is dat vervangen door een echte inlogpagina (/login,
// zie login.html) met twee rollen:
//  - "admin": inloggen met Google ("Inloggen met Google"), getoetst tegen de
//    ADMIN_EMAILS-lijst hieronder. Ziet de hele app, net als voorheen.
//  - "inpakker": eenvoudige naam+pincode-inlog, met dezelfde namen/pincodes
//    als het bestaande Pack & Go-medewerkerspaneel (packgoMedewerkersStore,
//    zie verderop) - geen nieuwe lijst om te onderhouden. Komt na inloggen
//    direct op Pack & Go/Scan & Go terecht; de andere tabbladen en het
//    instellingenpaneel worden in index.html verborgen voor deze rol.
//    Dit is bewust alleen een UI-niveau-scheiding: de onderliggende
//    API-routes (bv. /api/orders) checken niet apart op rol, dus een
//    inpakmedewerker die dat bewust zou proberen te omzeilen zou nog bij
//    data van andere tabbladen kunnen. Pieter heeft dit afgewogen tegen een
//    volledig aparte pagina+databeveiliging en expliciet voor deze lichtere
//    aanpak gekozen (past beter bij de schaal van de app).
//
// De sessie zelf is een door de server ondertekend cookie (HMAC-SHA256 met
// SESSION_SECRET) - geen database of sessiestore nodig, dus overleeft dit
// ook een Railway-redeploy probleemloos, zelfde lichte aanpak als de rest
// van deze app (vergelijk de losse JSON-bestanden op DATA_DIR).
const SESSION_SECRET = process.env.SESSION_SECRET;
const SESSION_COOKIE_NAME = 'lj_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 dagen
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(function(e) { return e.trim().toLowerCase(); }).filter(Boolean);

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function base64urlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64urlDecode(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}
// Ondertekent een sessie-payload (rol + naam/e-mail + vervaldatum) tot één
// cookie-waarde "payload.handtekening". Geen aparte opslag nodig: de server
// hoeft bij elk verzoek alleen de handtekening opnieuw te berekenen en te
// vergelijken (safeEqual hierboven, dus ook hier timing-safe).
function signSession(data) {
  const payload = base64urlEncode(JSON.stringify(data));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return payload + '.' + sig;
}
function verifySessionToken(token) {
  if (!token || !SESSION_SECRET) return null;
  const dot = token.lastIndexOf('.');
  if (dot === -1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  if (!safeEqual(sig, expected)) return null;
  let data;
  try { data = JSON.parse(base64urlDecode(payload)); } catch (e) { return null; }
  if (!data || typeof data.exp !== 'number' || Date.now() > data.exp) return null;
  return data;
}
function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach(function(part) {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { out[key] = decodeURIComponent(val); } catch (e) { out[key] = val; }
  });
  return out;
}
function getSession(req) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
}
// "Secure" mag niet gezet worden als een verzoek niet via https binnenkomt
// (bv. lokaal testen op http://127.0.0.1) - de browser negeert het cookie
// dan namelijk helemaal. req.secure klopt ook achter Railway's proxy dankzij
// "trust proxy" hierboven (zelfde reden als bij het print-agent-scriptje).
function setSessionCookie(req, res, data) {
  const exp = Date.now() + SESSION_MAX_AGE_MS;
  const token = signSession(Object.assign({}, data, { exp: exp }));
  const secureAttr = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', SESSION_COOKIE_NAME + '=' + encodeURIComponent(token) + '; HttpOnly' + secureAttr + '; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_MAX_AGE_MS / 1000));
}
function clearSessionCookie(req, res) {
  const secureAttr = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', SESSION_COOKIE_NAME + '=; HttpOnly' + secureAttr + '; SameSite=Lax; Path=/; Max-Age=0');
}

const googleOAuthClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// Paden die zonder sessie bereikbaar moeten zijn: de inlogpagina zelf en de
// handvol endpoints die ze nodig heeft (Google-cliënt-ID ophalen, de lijst
// inpaknamen voor de dropdown, en de twee inlog-acties zelf).
const PUBLIC_AUTH_PATHS = ['/login', '/api/auth/config', '/api/auth/inpak-namen', '/api/auth/google', '/api/auth/inpakker'];

// De print-agent (het kleine programmaatje dat op elk inpakstation draait,
// zie print-stations verderop) heeft geen eigen sessie-cookie - die draait
// onbeheerd op een gedeelde pc. Elk station krijgt in plaats daarvan een
// eigen smal token (alleen bruikbaar voor zijn eigen printjobs). Daarom
// slaan deze paden de sessiecheck hieronder over en hebben ze hun eigen
// requirePrintAgentToken-check (zie bij de print-station routes).
app.use((req, res, next) => {
  if (req.path.indexOf('/api/print-agent/') === 0) return next();
  if (PUBLIC_AUTH_PATHS.indexOf(req.path) !== -1) return next();
  if (!SESSION_SECRET) {
    console.error('SESSION_SECRET is niet ingesteld: alle verzoeken worden geweigerd. Zet deze env var in Railway.');
    return res.status(503).send('Server niet geconfigureerd: ontbrekende SESSION_SECRET.');
  }
  const session = getSession(req);
  if (!session) {
    const wantsHtml = (req.headers.accept || '').indexOf('text/html') !== -1;
    if (wantsHtml) return res.redirect('/login');
    return res.status(401).json({ error: 'Niet ingelogd.' });
  }
  req.ljSession = session;
  next();
});

app.get('/login', (req, res) => res.sendFile(__dirname + '/login.html'));

app.get('/api/auth/config', (req, res) => {
  res.json({ googleClientId: GOOGLE_CLIENT_ID || null });
});

// Alleen de namen (geen pincodes!) uit het Pack & Go-medewerkerspaneel, voor
// de naam-dropdown op de inlogpagina - die pagina heeft nog geen sessie.
app.get('/api/auth/inpak-namen', (req, res) => {
  const namen = Object.keys(packgoMedewerkersStore).sort(function(a, b) { return a.localeCompare(b); });
  res.json({ namen: namen });
});

app.get('/api/auth/session', (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ role: null });
  res.json({ role: session.role, naam: session.naam || null, email: session.email || null });
});

app.post('/api/auth/google', async (req, res) => {
  const { credential } = req.body || {};
  if (!credential) return res.status(400).json({ error: 'Geen Google-token ontvangen.' });
  if (!GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'Google-login is niet geconfigureerd (GOOGLE_CLIENT_ID ontbreekt in Railway).' });
  try {
    const ticket = await googleOAuthClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    const email = payload && payload.email ? String(payload.email).toLowerCase() : '';
    if (!payload || !payload.email_verified || !email || ADMIN_EMAILS.indexOf(email) === -1) {
      return res.status(403).json({ error: 'Dit Google-account heeft geen toegang tot LJ Verzending.' });
    }
    setSessionCookie(req, res, { role: 'admin', email: email });
    res.json({ ok: true });
  } catch (e) {
    console.error('Google-login mislukt:', e.message);
    res.status(401).json({ error: 'Google-inloggen mislukt.' });
  }
});

// "Algemeen" is een generieke inpak-optie zonder persoonlijke attributie
// (bv. voor losse/tijdelijke hulp) en heeft daarom bewust geen pincode nodig
// - net als op het voorbeeldscherm dat Pieter aanleverde (31-12-2026).
app.post('/api/auth/inpakker', (req, res) => {
  const { naam, pincode } = req.body || {};
  const naamTrimmed = naam != null ? String(naam).trim() : '';
  if (!naamTrimmed) return res.status(400).json({ error: 'Kies een naam.' });
  if (naamTrimmed === 'Algemeen') {
    setSessionCookie(req, res, { role: 'inpakker', naam: 'Algemeen' });
    return res.json({ ok: true });
  }
  const pinTrimmed = pincode != null ? String(pincode).trim() : '';
  const echtePin = packgoMedewerkersStore[naamTrimmed];
  if (!echtePin || !pinTrimmed || !safeEqual(echtePin, pinTrimmed)) {
    return res.status(401).json({ error: 'Onjuiste pincode.' });
  }
  setSessionCookie(req, res, { role: 'inpakker', naam: naamTrimmed });
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});
// -------------------------------------------------------------------------

const getAuth = () => Buffer.from(API_KEY + ':' + API_SECRET).toString('base64');
const apiHeaders = () => ({ Authorization: 'Basic ' + getAuth() });

// printStatusStore/orderStatusStore/trunkrsLabelsStore worden overal
// gelezen op het KALE ordernummer (String(order.number), bv. "80384") - nooit
// op de "ORD"-weergavewaarde (bv. "ORD80384"). Een aantal client-aanroepen
// stuurde per ongeluk toch die weergavewaarde mee als ordernummer, waardoor
// de bijbehorende statuswijziging op een sleutel terechtkwam die nergens
// meer gelezen werd - een stille no-op (gevonden en gefixt op verzoek van
// Pieter, 2026-08-30). Deze helper normaliseert dat bij elke schrijfactie,
// als vangnet ook voor eventuele toekomstige aanroepen die het per ongeluk
// weer fout doen.
function bareOrderNumberKey(n) {
  return String(n == null ? '' : n).replace(/^ORD/i, '');
}

// Ruimt eenmalig (bij opstarten) foutief "ORD"-gesleutelde entries op die
// hierdoor eerder al in een van deze bestanden terecht zijn gekomen. Heeft de
// kale sleutel nog geen waarde, dan wordt de tot dusver genegeerde ORD-waarde
// alsnog toegepast (dat herstelt de status die stilletjes verloren ging);
// heeft de kale sleutel al een waarde, dan blijft die leidend - dat is de
// sleutel die de app al die tijd daadwerkelijk las - en wordt de foutieve
// entry gewoon opgeruimd.
function migrateOrdPrefixedKeys(store, label) {
  var changed = false;
  Object.keys(store).forEach(function(k) {
    if (!/^ORD/i.test(k)) return;
    var bareKey = bareOrderNumberKey(k);
    if (bareKey && !(bareKey in store)) {
      console.log('[migratie] ' + label + ': "' + k + '" -> "' + bareKey + '" (' + store[k] + ')');
      store[bareKey] = store[k];
    }
    delete store[k];
    changed = true;
  });
  return changed;
}

// Opslaglocatie voor de status-bestanden. Standaard naast de code (net als
// voorheen), maar via DATA_DIR is dit te verplaatsen naar een gekoppeld
// Railway Volume zodat de data een redeploy overleeft.
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* bestaat al of geen rechten, negeren */ }

// --- Asynchrone, niet-blokkerende bestandsopslag (voor de "hot path":
// printjobs, printstations, trunkrs-labels, orderstatus) -------------------
// fs.writeFileSync blokkeert de hele (single-threaded) Node-event loop
// totdat de schrijfactie naar de Railway-volume helemaal klaar is. Bij een
// korte hapering van die netwerkvolume (ook een fractie van een seconde kan
// al genoeg zijn) loopt daardoor ELK verzoek vast dat op dat moment
// binnenkomt - ook van andere stations/gebruikers - totdat Railway's eigen
// edge-proxy na ~15s de verbinding afbreekt met een 502 "Application failed
// to respond" (ontdekt 31-12-2026 via Railway's eigen HTTP-logs, n.a.v. een
// terugkerende melding van Pieter: bij Scan & Go verschijnt na het scannen
// van het laatste item soms zo'n Railway-foutpagina, terwijl het label zelf
// al wel was aangemaakt - Scan & Go doet bij dat moment meerdere van deze
// writes vlak na elkaar, wat de kans op zo'n stilval vergroot; bij Pack & Go
// zit er van nature meer lucht tussen de writes).
// saveFileAsync schrijft daarom altijd asynchroon, met per bestand een eigen
// wachtrij (writeQueues) zodat 2 kort na elkaar aangeroepen writes naar
// hetzelfde bestand niet door elkaar heen lopen (schrijven blijft dus in
// volgorde gebeuren) zonder de rest van de app te blokkeren. Schrijft via
// een tijdelijk bestand + hernoemen, zodat een crash/herstart middenin een
// write nooit een half weggeschreven (corrupt) bestand kan achterlaten.
const writeQueues = new Map();
function saveFileAsync(filePath, data) {
  const json = JSON.stringify(data);
  const prevInQueue = writeQueues.get(filePath) || Promise.resolve();
  const thisWrite = prevInQueue.then(function() {
    const tmpPath = filePath + '.tmp';
    return fs.promises.writeFile(tmpPath, json).then(function() {
      return fs.promises.rename(tmpPath, filePath);
    });
  }).catch(function(e) {
    console.error('saveFileAsync error voor ' + filePath + ':', e.message);
  });
  writeQueues.set(filePath, thisWrite);
  return thisWrite;
}

const PRINT_STATUS_FILE = DATA_DIR + '/print-status.json';
function loadPrintStatus() {
  try { return JSON.parse(fs.readFileSync(PRINT_STATUS_FILE, 'utf8')); } catch(e) { return {}; }
}
function savePrintStatus(data) {
  try { fs.writeFileSync(PRINT_STATUS_FILE, JSON.stringify(data)); } catch(e) { console.error('savePrintStatus error:', e.message); }
}
let printStatusStore = loadPrintStatus();

const ORDER_STATUS_FILE = DATA_DIR + '/order-status.json';
function loadOrderStatus() {
try { return JSON.parse(fs.readFileSync(ORDER_STATUS_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderStatus(data) {
saveFileAsync(ORDER_STATUS_FILE, data);
}
let orderStatusStore = loadOrderStatus();
if (migrateOrdPrefixedKeys(printStatusStore, 'print-status')) savePrintStatus(printStatusStore);
if (migrateOrdPrefixedKeys(orderStatusStore, 'order-status')) saveOrderStatus(orderStatusStore);

// De "Genegeerd"-functie (bestellingen op Inkomend lokaal verbergen, met een
// eigen tabblad om ze weer terug te zetten) is op verzoek van Pieter
// (19-09-2026) vervangen door de "Afgehaald"-scanfunctie - er is dus geen
// tabblad meer waar een 'genegeerd'-order nog zichtbaar/terug te zetten is.
// Orders die op het moment van deze wijziging nog als 'genegeerd' stonden,
// zetten we daarom eenmalig terug naar 'inkomend', zodat ze niet stilletjes
// voor altijd onvindbaar blijven. Draait bewust bij elke opstart (niet alleen
// eenmalig): volledig ongevaarlijk om vaker te draaien, want status
// 'genegeerd' kan hierna nergens meer opnieuw ontstaan (geaccepteerd door
// geen enkel endpoint meer, zie allowedStatuses bij /api/order-status).
function migrateGenegeerdStatusToInkomend(store) {
var changed = false;
Object.keys(store).forEach(function(key) {
if (store[key] === 'genegeerd') { store[key] = 'inkomend'; changed = true; }
});
return changed;
}
if (migrateGenegeerdStatusToInkomend(orderStatusStore)) saveOrderStatus(orderStatusStore);

// Handmatige correcties op verzendmethode/adres vanuit het "Bewerk order"-
// potlood-icoon in het Inkomend-tabblad (op verzoek van Pieter, 2026-09-10).
// Bewust ALLEEN een lokale override in deze app - er wordt nooit iets
// teruggeschreven naar de echte Lightspeed-order. Gekeyed op het kale
// ordernummer (zie bareOrderNumberKey), net als de andere stores hierboven.
const ORDER_OVERRIDES_FILE = DATA_DIR + '/order-overrides.json';
function loadOrderOverrides() {
try { return JSON.parse(fs.readFileSync(ORDER_OVERRIDES_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderOverrides(data) {
try { fs.writeFileSync(ORDER_OVERRIDES_FILE, JSON.stringify(data)); } catch(e) { console.error('saveOrderOverrides error:', e.message); }
}
let orderOverridesStore = loadOrderOverrides();
if (migrateOrdPrefixedKeys(orderOverridesStore, 'order-overrides')) saveOrderOverrides(orderOverridesStore);

// Past een eventuele opgeslagen override toe op een rauwe Lightspeed-order,
// VOORDAT deze verder verwerkt wordt (zie enrichOrders() en de
// labelaanmaak-route hieronder). Omdat vrijwel alle logica in deze app
// (verzendmethode-badge, dropdown, en het adres dat daadwerkelijk naar
// Trunkrs gaat bij het aanmaken van een label) gewoon van deze
// order.addressShipping*/shipmentTitle-velden leest, hoeft er verder nergens
// iets aangepast te worden zodra dit vroeg genoeg gebeurt - de correctie
// stroomt vanzelf door.
function applyOrderOverride(order) {
const ov = orderOverridesStore[bareOrderNumberKey(order.number)];
if (!ov) return order;
const merged = Object.assign({}, order);
if (ov.name) merged.addressShippingName = ov.name;
if (ov.street) merged.addressShippingStreet = ov.street;
if (ov.number) merged.addressShippingNumber = ov.number;
if (ov.extension !== undefined) merged.addressShippingExtension = ov.extension;
if (ov.zipcode) merged.addressShippingZipcode = ov.zipcode;
if (ov.city) merged.addressShippingCity = ov.city;
if (ov.countryCode) merged.addressShippingCountry = { code: ov.countryCode, code3: ov.countryCode };
if (ov.shippingMethod) merged.shipmentTitle = ov.shippingMethod;
// _carrierOverride/_frozenOverride zijn geen echte Lightspeed-velden - ze
// worden hier alleen "doorgeprikt" op het (rauwe) orderobject zodat ze,
// samen met alle andere velden hierboven, automatisch meeliften in
// enrichOrders()'s `{ ...order, ... }`-spread verderop, zonder dat
// enrichOrders() zelf iets van deze override hoeft te weten. _frozenOverride
// wordt daarnaast ook direct in de labelaanmaak-route hieronder gebruikt.
if (ov.carrier) merged._carrierOverride = ov.carrier;
if (typeof ov.frozen === 'boolean') merged._frozenOverride = ov.frozen;
return merged;
}

// Bepaalt de weergegeven verzendmethode-tekst en of dit een afhaalorder is -
// zelfde regels als voorheen inline in enrichOrders() hieronder stonden, nu
// een losse functie zodat /api/trunkrs/label (zie verderop) dezelfde,
// consistente tekst/afhaal-bepaling kan gebruiken om de vervoerder vast te
// stellen vóórdat er een Trunkrs-label wordt aangemaakt.
function deriveShippingMethodAndPickup(order) {
let shippingMethod = order.shipmentTitle || order.shippingMethod || 'Onbekend';
const orderStr = JSON.stringify(order);
const dagMatch = orderStr.match(/"([^"]*[Dd][Aa][Gg][Bb][Ee][Zz][Oo][Rr][Gg][Ii][Nn][Gg][^"]*)"/);
if (dagMatch) shippingMethod = dagMatch[1];
const pickupMatch = orderStr.match(/"([^"]*[Aa][Ff][Hh][Aa][Ll][Ee][Nn]\s+[Bb][Ii][Jj]\s+[Ll][Ee][Jj][Ee][Aa][Nn][^"]*)"/);
if (pickupMatch) shippingMethod = pickupMatch[1];
const isPickup = !!(order.shipmentIsPickup || /AFHALEN BIJ LEJEAN/i.test(shippingMethod));
return { shippingMethod: shippingMethod, isPickup: isPickup };
}

// --- Vervoerder-detectie -------------------------------------------------
// Zelfde regels als resolveCarrierKey()/detectCarrierKey() in index.html
// (badge/pakbon/filter), hier bewust herhaald zodat de server dit ook kan
// controleren vóórdat een Trunkrs-label wordt aangemaakt (zie
// /api/trunkrs/label hieronder) - anders werd tot 19-09-2026 voor ELKE
// gescande order een Trunkrs-label aangemaakt, ook als de verzendmethode
// eigenlijk Chill-Bill, PostNL of Afhalen was (gemeld door Pieter). Bij
// wijziging van de detectielogica dus op BEIDE plekken aanpassen.
function isPostNLMethodServer(method) {
if (!method) return false;
return /postnl/i.test(method);
}
function isTrunkrsMethodServer(method) {
if (!method) return false;
if (isPostNLMethodServer(method)) return false;
if (/[A-Z]{2,}/.test(method)) return false;
const m = method.match(/(\d{1,2}):(\d{2})/);
if (!m) return false;
return parseInt(m[1], 10) >= 17;
}
function detectCarrierKeyServer(shipMethod) {
if (isPostNLMethodServer(shipMethod)) return 'postnl';
if (/[A-Z]{2,}/.test(shipMethod || '')) return 'chillbill';
if (isTrunkrsMethodServer(shipMethod)) return 'trunkrs';
return 'onbekend';
}
function resolveCarrierKeyServer(order, shippingMethod, isPickup) {
if (order && order._carrierOverride) return order._carrierOverride;
if (isPickup) return 'afhalen';
return detectCarrierKeyServer(shippingMethod);
}

const VERZEND_COUNT_FILE = DATA_DIR + '/verzend-count.json';
function loadVerzendCounts() {
try { return JSON.parse(fs.readFileSync(VERZEND_COUNT_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveVerzendCounts(data) {
try { fs.writeFileSync(VERZEND_COUNT_FILE, JSON.stringify(data)); } catch(e) { console.error('saveVerzendCounts error:', e.message); }
}
let verzendCountStore = loadVerzendCounts();

// Trunkrs-labels per order (keyed op ordernummer, bv. "ORD80406"): bewaart
// trunkrsNr, het label (pdf/zpl), de gebruikte service en de laatst bekende
// status, zodat we deze na een herstart/redeploy niet kwijtraken.
const TRUNKRS_LABELS_FILE = DATA_DIR + '/trunkrs-labels.json';
function loadTrunkrsLabels() {
try { return JSON.parse(fs.readFileSync(TRUNKRS_LABELS_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveTrunkrsLabels(data) {
saveFileAsync(TRUNKRS_LABELS_FILE, data);
}
let trunkrsLabelsStore = loadTrunkrsLabels();

// Koppelt ordernummer -> Lightspeed-order-id (bv. "80442" -> 12345678).
// Nodig om orders die lokaal als "label"/"verzonden"/"geannuleerd" staan
// gericht te kunnen opzoeken zodra ze buiten fetchOrders()'s statusfilter
// vallen (zie fetchLocallyTrackedMissingOrders hieronder).
const ORDER_ID_MAP_FILE = DATA_DIR + '/order-id-map.json';
function loadOrderIdMap() {
try { return JSON.parse(fs.readFileSync(ORDER_ID_MAP_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderIdMap(data) {
try { fs.writeFileSync(ORDER_ID_MAP_FILE, JSON.stringify(data)); } catch(e) { console.error('saveOrderIdMap error:', e.message); }
}
let orderIdMapStore = loadOrderIdMap();
// trunkrsLabelsStore/orderIdMapStore werden hier eerder bewust NIET
// gemigreerd (aanname: "server-derived, dus altijd kaal gesleuteld"). Die
// aanname bleek onjuist: het testorder ORD80456 (Lightspeed-ordernummer dat
// zelf al de tekst "ORD" bevat) liet zien dat /api/trunkrs/label (zie
// orderKey hieronder) en de order-id-cache hierboven wél degelijk een
// ongestripte "ORD..."-sleutel konden wegschrijven, die vervolgens nergens
// meer gelezen werd zodra de order via "genegeerd" weer als kaal
// ordernummer werd bijgewerkt - gevonden en gefixt op verzoek van Pieter,
// 2026-08-31 (zie ook enrichOrders() en orderKey verderop in dit bestand).
if (migrateOrdPrefixedKeys(trunkrsLabelsStore, 'trunkrs-labels')) saveTrunkrsLabels(trunkrsLabelsStore);
if (migrateOrdPrefixedKeys(orderIdMapStore, 'order-id-map')) saveOrderIdMap(orderIdMapStore);

// Onthoudt WANNEER een order op "geannuleerd" is gezet (ordernummer -> ISO-
// tijdstip). Nodig voor de opruimtaak hieronder (cleanupOldGeannuleerdOrders,
// op verzoek van Pieter, 2026-09-19: geannuleerde orders na 30 dagen
// definitief verwijderen). trunkrsLabelsStore's eigen "cancelledAt" volstaat
// hiervoor NIET: sinds de Trunkrs-blokkade voor niet-Trunkrs-zendingen heeft
// een geannuleerde Chill-Bill/PostNL/Afhalen-order vaak helemaal geen
// trunkrsLabelsStore-entry, en ook een handmatige statuswissel via het
// "/api/order-status"-endpoint raakt trunkrsLabelsStore niet aan. Deze store
// dekt dus beide gevallen.
const GEANNULEERD_AT_FILE = DATA_DIR + '/geannuleerd-at.json';
function loadGeannuleerdAt() {
try { return JSON.parse(fs.readFileSync(GEANNULEERD_AT_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveGeannuleerdAt(data) {
try { fs.writeFileSync(GEANNULEERD_AT_FILE, JSON.stringify(data)); } catch(e) { console.error('saveGeannuleerdAt error:', e.message); }
}
let geannuleerdAtStore = loadGeannuleerdAt();
if (migrateOrdPrefixedKeys(geannuleerdAtStore, 'geannuleerd-at')) saveGeannuleerdAt(geannuleerdAtStore);

// Onthoudt WANNEER een order voor het eerst op "verzonden" is gezet
// (ordernummer -> ISO-tijdstip). Nodig om fetchLocallyTrackedMissingOrders()
// hieronder (RETENTION_DAYS_VERZONDEN) de 14-dagen-grens betrouwbaar te
// kunnen toepassen op ALLE verzonden orders - niet alleen de orders die
// toevallig nog een trunkrsLabelsStore-entry met createdAt hebben (bv.
// Chill-Bill/PostNL/afhaal-orders hebben vaak geen Trunkrs-label). Zonder
// deze store was er voor zo'n order geen enkel signaal om hem ooit als "oud"
// te herkennen, waardoor de historische achterstand
// (fetchLocallyTrackedMissingOrders) onbegrensd bleef doorgroeien - ontdekt
// 11-12-2026 (~1700 bijgehouden orders, 2 maanden oud i.p.v. de bedoelde 14
// dagen), wat de periodieke achterhaal-ronde (zie extraOrdersCache) elke
// keer meerdere minuten liet duren.
const VERZONDEN_AT_FILE = DATA_DIR + '/verzonden-at.json';
function loadVerzondenAt() {
try { return JSON.parse(fs.readFileSync(VERZONDEN_AT_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveVerzondenAt(data) {
try { fs.writeFileSync(VERZONDEN_AT_FILE, JSON.stringify(data)); } catch(e) { console.error('saveVerzondenAt error:', e.message); }
}
let verzondenAtStore = loadVerzondenAt();
if (migrateOrdPrefixedKeys(verzondenAtStore, 'verzonden-at')) saveVerzondenAt(verzondenAtStore);

// "Ingepakt"-kolom op het Afgehaald-tabblad (28-12-2026, op verzoek van
// Pieter): een kleine, puur lokale momentopname van afhaal-orders die via dit
// tabblad als afgehaald zijn gemarkeerd. Bewust NIET hetzelfde als
// orderStatusStore/verzondenAtStore hierboven - markAfgehaald() (index.html)
// zet de order via /api/orders/mark-shipped rechtstreeks in Lightspeed op
// "shipped", exact dezelfde status als een gewoon per vervoerder verzonden
// pakket. Zodra dat gebeurd is, is de order dus niet meer te onderscheiden
// van een normale verzending en verdwijnt hij uit de gewone orders-fetch. Dit
// bestandje bewaart daarom apart naam/verzendmethode/tijdstip van het moment
// van afhalen zelf, puur om de "Ingepakt"-lijst (vandaag al afgehaald) te
// kunnen tonen. Kleine, niet-kritieke dataset - bij een kapot/leeg bestand
// is het ergste gevolg een lege lijst, nooit een probleem voor Lightspeed
// zelf.
const AFGEHAALD_FILE = DATA_DIR + '/afgehaald.json';
function loadAfgehaald() {
  try { return JSON.parse(fs.readFileSync(AFGEHAALD_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveAfgehaald(data) {
  try { fs.writeFileSync(AFGEHAALD_FILE, JSON.stringify(data)); } catch(e) { console.error('saveAfgehaald error:', e.message); }
}
let afgehaaldStore = loadAfgehaald();
// Rolbuffer: entries ouder dan 4 dagen opruimen bij opstarten, zodat dit
// bestand nooit onbeperkt doorgroeit - de UI toont toch alleen "vandaag".
(function pruneAfgehaaldStoreAtBoot() {
  var grens = Date.now() - 4 * 86400000;
  var gewijzigd = false;
  Object.keys(afgehaaldStore).forEach(function(key) {
    var t = Date.parse(afgehaaldStore[key] && afgehaaldStore[key].afgehaaldAt);
    if (!t || t < grens) { delete afgehaaldStore[key]; gewijzigd = true; }
  });
  if (gewijzigd) saveAfgehaald(afgehaaldStore);
})();

// --- Insights: inpakfouten -------------------------------------------------
// Op verzoek van Pieter (1-1-2027, "Insights"-tab nabouwen uit de Halalmeat-
// app): lijst van gemelde inpakfouten, nieuwste eerst. Net als in Halalmeat
// wordt de inpakker NIET handmatig gekozen in het formulier - we zoeken zelf
// op wie de bestelling inpakte (trunkrsLabelsStore[key].printedBy op het
// moment van melden) en de fout telt bij die inpakker. Bewust een simpele
// array (niet gekeyed op ordernummer): dezelfde order kan in theorie 2x een
// andere fout hebben, en we willen nooit een eerdere melding overschrijven.
const PACK_ERRORS_FILE = DATA_DIR + '/pack-errors.json';
function loadPackErrors() {
  try { return JSON.parse(fs.readFileSync(PACK_ERRORS_FILE, 'utf8')); } catch(e) { return []; }
}
function savePackErrors(data) {
  try { fs.writeFileSync(PACK_ERRORS_FILE, JSON.stringify(data)); } catch(e) { console.error('savePackErrors error:', e.message); }
}
let packErrorsStore = loadPackErrors();

// --- Insights: verzendkeuze-logboek ---------------------------------------
// Op verzoek van Pieter (1-1-2027): voor de Insights-tab "Bezorging" (welke
// verzendmethode/dag kiezen klanten) houden we - APPEND-ONLY, 1x per order,
// nooit overschrijven - vast: de gedetecteerde vervoerder (zelfde regels als
// resolveCarrierKeyServer hierboven), of het een afhaalorder is, de
// (indien aanwezig) uit de verzendmethode-tekst geparste gewenste
// bezorgdatum, en de Lightspeed-orderdatum (voor "dagen vooruit besteld").
// Dit bestaat nog niet voor bestaande/oudere orders - de Insights-tab bouwt
// deze historie dus vanaf nu op, net als elke nieuwe metriek die niet met
// terugwerkende kracht te reconstrueren is uit reeds bestaande opslag.
const VERZENDKEUZE_LOG_FILE = DATA_DIR + '/verzendkeuze-log.json';
function loadVerzendkeuzeLog() {
  try { return JSON.parse(fs.readFileSync(VERZENDKEUZE_LOG_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveVerzendkeuzeLog(data) {
  saveFileAsync(VERZENDKEUZE_LOG_FILE, data);
}
let verzendkeuzeLogStore = loadVerzendkeuzeLog();

// Medewerkers (naam -> PIN) voor de Pack & Go PIN-check, beheerd via het
// instellingenpaneel (rechter zijbalk) i.p.v. een Railway env var die elke
// keer handmatig aangepast moet worden. Backwards compatible: als er nog
// geen opgeslagen medewerkers zijn maar wel een (oudere) Railway env var
// PACKGO_MEDEWERKERS staat ingesteld ("Naam1:1234,Naam2:5678"), wordt die
// eenmalig ingelezen als startpunt en meteen weggeschreven naar het bestand.
const PACKGO_MEDEWERKERS_FILE = DATA_DIR + '/packgo-medewerkers.json';
function loadPackgoMedewerkers() {
  try { return JSON.parse(fs.readFileSync(PACKGO_MEDEWERKERS_FILE, 'utf8')); } catch(e) { return null; }
}
function savePackgoMedewerkers(data) {
  try { fs.writeFileSync(PACKGO_MEDEWERKERS_FILE, JSON.stringify(data)); } catch(e) { console.error('savePackgoMedewerkers error:', e.message); }
}

// --- "Scan en Go": instellingen voor itemverificatie bij het inpakken ----
// Server-side opgeslagen (i.p.v. localStorage per werkstation) omdat dit een
// bedrijfsbreed beleid is: elk inpakstation moet zich aan dezelfde regels
// houden (zie Sendcloud-voorbeeld "Item controle" op pagina 2 van de
// instellingen). Zelfde bestandspatroon als packgo-medewerkers hierboven.
const SCANENGO_SETTINGS_FILE = DATA_DIR + '/scanengo-settings.json';
const SCANENGO_SETTINGS_DEFAULTS = {
  itemVerificatieEnabled: false,
  // 'alleen_geverifieerd' | 'waarschuwing' | 'altijd'
  labelBeleid: 'alleen_geverifieerd',
  autoLabelBijLaatsteItem: false
};
function loadScanGoSettings() {
  try {
    const opgeslagen = JSON.parse(fs.readFileSync(SCANENGO_SETTINGS_FILE, 'utf8'));
    return Object.assign({}, SCANENGO_SETTINGS_DEFAULTS, opgeslagen);
  } catch(e) { return Object.assign({}, SCANENGO_SETTINGS_DEFAULTS); }
}
function saveScanGoSettings(data) {
  try { fs.writeFileSync(SCANENGO_SETTINGS_FILE, JSON.stringify(data)); } catch(e) { console.error('saveScanGoSettings error:', e.message); }
}
let scanGoSettingsStore = loadScanGoSettings();

// --- "Scan en Go": leveranciersbarcodes koppelen aan artikelcode ---------
// Eén artikel (Lightspeed-artikelcode) kan meerdere leveranciersbarcodes
// hebben (bv. dezelfde kalkoenfilet van twee leveranciers, elk met hun eigen
// barcode op het etiket). Bewust niet in Lightspeed zelf opgeslagen (geen
// apart EAN-veld daarvoor) maar hier als eigen koppeltabel: barcode (exacte
// gescande string) -> artikelcode. Werkt naast parseLejeanBarcode() hierboven
// (onze eigen DIGI/WinDigi-barcodes): bij het scannen wordt dat formaat eerst
// geprobeerd, en pas als dat niet lukt wordt hier opgezocht (zie
// handleScanGoItemScan in index.html).
const LEVERANCIER_BARCODES_FILE = DATA_DIR + '/leverancier-barcodes.json';
function loadLeverancierBarcodes() {
  try { return JSON.parse(fs.readFileSync(LEVERANCIER_BARCODES_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveLeverancierBarcodes(data) {
  try { fs.writeFileSync(LEVERANCIER_BARCODES_FILE, JSON.stringify(data)); } catch(e) { console.error('saveLeverancierBarcodes error:', e.message); }
}
let leverancierBarcodesStore = loadLeverancierBarcodes();

// --- "Scan en Go": samengestelde artikelen (pakketten zoals BBQ-pakketten) -
// Sommige artikelen die LeJean verkoopt bestaan zelf uit meerdere losse
// artikelen die ook los verkocht worden (bv. een "BBQ pakket" van spareribs +
// kipspiesjes + saus). Lightspeed kent dit verband niet - de order toont
// alleen de pakket-artikelcode met een aantal, niet waar dat pakket uit
// bestaat. Daarom leggen we dat hier zelf vast: artikelcode van het pakket
// (als string-key) -> { omschrijving, onderdelen:[{articleCode, aantal,
// omschrijving}, ...] }. Wordt door index.html (expandBundleProducts, Scan en
// Go) gebruikt om zo'n pakket-orderregel uit te klappen naar de losse
// onderdelen die de inpakker daadwerkelijk scant.
const SAMENGESTELDE_ARTIKELEN_FILE = DATA_DIR + '/samengestelde-artikelen.json';
function loadSamengesteldeArtikelen() {
  try { return JSON.parse(fs.readFileSync(SAMENGESTELDE_ARTIKELEN_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveSamengesteldeArtikelen(data) {
  try { fs.writeFileSync(SAMENGESTELDE_ARTIKELEN_FILE, JSON.stringify(data)); } catch(e) { console.error('saveSamengesteldeArtikelen error:', e.message); }
}
let samengesteldeArtikelenStore = loadSamengesteldeArtikelen();

// --- Afdrukopties: inpakstations + print-agent ---------------------------
// Elk inpakstation heeft zijn eigen (netwerk)labelprinter (Zebra/Intermec,
// aangesproken via IP - geen normale Windows/Mac-printerinstallatie). Omdat
// die printers alleen bereikbaar zijn vanaf het eigen lokale netwerk, en
// Railway in de cloud draait, kan de app een label niet rechtstreeks naar
// zo'n printer sturen. Elk station draait daarom een klein, zelf-
// gegenereerd Node-scriptje (de "print-agent", te downloaden vanuit het
// instellingenpaneel) dat naar deze app toe polt, en de rauwe ZPL-labeldata
// (die Trunkrs al meelevert naast de PDF, zie trunkrsLabelsStore) via een
// kale TCP-verbinding (poort 9100, standaard voor labelprinters) naar zijn
// eigen printer-IP doorstuurt. Dit is bewust dezelfde soort opzet als
// Sendcloud's eigen download-print-app.
//
// Sinds 2026-09-02 draait de print-agent ook een klein lokaal statuspunt
// (http://127.0.0.1:9743, zie startLocalStatusServer() in
// buildPrintAgentScript) dat alleen vanaf de pc zelf bereikbaar is. Pack &
// Go in de browser roept dit bij het laden aan om automatisch te herkennen
// welk inpakstation dit is - geen handmatige "welk station ben ik"-keuze
// meer nodig (zie findDirectPrintStation()/detectLocalPrintStation() in
// index.html). Werkt op precies dezelfde manier als Sendcloud's eigen
// client: eenmalig het scriptje downloaden/starten op die pc, daarna weet
// de webpagina het vanzelf.
const PRINT_STATIONS_FILE = DATA_DIR + '/print-stations.json';
function loadPrintStations() {
  try { return JSON.parse(fs.readFileSync(PRINT_STATIONS_FILE, 'utf8')); } catch(e) { return {}; }
}
function savePrintStations(data) {
  saveFileAsync(PRINT_STATIONS_FILE, data);
}
let printStationsStore = loadPrintStations();

// Elk inpakstation had tot 2026-08-31 maar 1 printer (voor labels, kaal
// printerIp/printerPort op het station zelf). Op verzoek van Pieter komt daar
// een volledig gelijkwaardige tweede printer bij (voor pakbonnen), elk met
// een eigen formaat en een "eerst bekijken voordat er geprint wordt"-
// schakelaar (zie Sendcloud's Afdrukopties-scherm). Deze migratie verplaatst
// bestaande stations naar de nieuwe geneste vorm zonder de al werkende
// labelprinter-configuratie te verliezen.
// Sinds 12-09-2026 slaan we per documenttype geen printerIp/printerPort meer
// op maar een Windows-printernaam (zie parsePrinterConfig hierboven - alles
// gaat nu via de Windows-driver i.p.v. een kale TCP-verbinding, zodat het
// werkt ongeacht printermerk). Bestaande stations van vóór die datum hebben
// nog het oude ip/poort-schema; die kunnen we niet automatisch omzetten naar
// een printernaam (een IP-adres vertelt ons niet welke Windows-printer daar
// destijds bij hoorde), dus die velden worden hier leeggemaakt - Pieter kiest
// dan eenmalig opnieuw de juiste Windows-printer via de instellingen
// (dezelfde gedetecteerde-printers-keuzelijst als voorheen, nu met namen
// i.p.v. IP-adressen).
function migrateDocTypeToPrinterNaam(cfg, fallbackFormaat) {
  if (!cfg || cfg.printerNaam !== undefined) return cfg;
  return {
    printerNaam: '',
    formaat: cfg.formaat || fallbackFormaat,
    previewFirst: cfg.previewFirst !== false
  };
}

function migratePrintStationsShape(store) {
  let changed = false;
  Object.keys(store).forEach(function(id) {
    const s = store[id];
    if (!s.label) {
      s.label = { printerNaam: '', formaat: 'A6', previewFirst: true };
      changed = true;
    } else {
      const migrated = migrateDocTypeToPrinterNaam(s.label, 'A6');
      if (migrated !== s.label) { s.label = migrated; changed = true; }
    }
    if (!s.pakbon) {
      s.pakbon = { printerNaam: '', formaat: 'A4', previewFirst: true };
      changed = true;
    } else {
      const migrated = migrateDocTypeToPrinterNaam(s.pakbon, 'A4');
      if (migrated !== s.pakbon) { s.pakbon = migrated; changed = true; }
    }
    if (!s.detectedPrinters || (s.detectedPrinters[0] && s.detectedPrinters[0].ip !== undefined)) {
      // Ook oude gedetecteerde-printerlijsten (met .ip) opruimen - die tonen
      // anders nog IP-adressen in een keuzelijst die nu namen verwacht.
      s.detectedPrinters = [];
      changed = true;
    }
  });
  return changed;
}
if (migratePrintStationsShape(printStationsStore)) savePrintStations(printStationsStore);

const PRINT_JOBS_FILE = DATA_DIR + '/print-jobs.json';
function loadPrintJobs() {
  try { return JSON.parse(fs.readFileSync(PRINT_JOBS_FILE, 'utf8')); } catch(e) { return {}; }
}
function savePrintJobs(data) {
  saveFileAsync(PRINT_JOBS_FILE, data);
}
let printJobsStore = loadPrintJobs();

// Eenmalige opschoning bij opstarten (02-11-2026, n.a.v. een door Pieter
// aangeleverd scan-logje met [timing]-regels uit PR #77): een printjob-record
// draagt de volledige base64-PDF mee in `content` (nodig zolang de print-agent
// 'm nog moet ophalen), maar die bleef tot nu toe voor altijd in dit bestand
// staan, ook voor allang afgeleverde/afgeronde jobs - er was geen opschoning.
// Doordat print-jobs.json bij elke stap in de printjob-cyclus (aanmaken,
// ophalen door de print-agent, ack) in zijn geheel synchroon wordt
// weggeschreven, werd die schrijfactie met duizenden opgestapelde PDF's erin
// steeds trager. Uit het timinglogje bleek het daadwerkelijke printen
// (SumatraPDF, execFile) gemiddeld maar ~365ms te duren, terwijl de hele
// job-afhandeling gemiddeld ~3,2s kostte - de ontbrekende ~2,8s paste precies
// bij deze onnodig meegesleepte PDF-inhoud. Deze opschoning verwijdert de
// content eenmalig met terugwerkende kracht uit alle al afgeleverde/
// afgeronde jobs; de GET /jobs- en /ack-routes hieronder doen dit voortaan
// doorlopend zodra een job die content niet meer nodig heeft.
(function cleanupOldPrintJobContent() {
  let changed = false;
  Object.keys(printJobsStore).forEach(function(jobId) {
    const j = printJobsStore[jobId];
    if (j && j.status !== 'pending' && (j.content != null || j.zpl != null)) {
      delete j.content;
      delete j.zpl;
      changed = true;
    }
  });
  if (changed) savePrintJobs(printJobsStore);
})();

// Zoekt het station dat bij dit Bearer-token hoort. Losse, lichte check t.o.v.
// de kantoor-Basic-Auth hierboven - een print-agent-token mag alleen zijn
// eigen printjobs ophalen/afvinken, verder niets in de app.
function findStationByToken(token) {
  if (!token) return null;
  for (const id in printStationsStore) {
    if (safeEqual(printStationsStore[id].token, token)) return printStationsStore[id];
  }
  return null;
}
function requirePrintAgentToken(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  const station = scheme === 'Bearer' && token ? findStationByToken(token) : null;
  if (!station) return res.status(401).json({ error: 'Onbekend of ongeldig station-token.' });
  req.printStation = station;
  next();
}

let packgoMedewerkersStore = loadPackgoMedewerkers();
if (!packgoMedewerkersStore) {
  packgoMedewerkersStore = {};
  (process.env.PACKGO_MEDEWERKERS || '').split(',').map(function(s){ return s.trim(); }).filter(Boolean).forEach(function(pair) {
    const idx = pair.indexOf(':');
    if (idx === -1) return;
    const naam = pair.slice(0, idx).trim();
    const pin = pair.slice(idx + 1).trim();
    if (naam && pin) packgoMedewerkersStore[naam] = pin;
  });
  savePackgoMedewerkers(packgoMedewerkersStore);
}

// Voert fn uit over items met maximaal `limit` gelijktijdige API-calls,
// in plaats van alles in één keer (voorkomt rate-limit fouten bij Lightspeed
// wanneer er veel orders tegelijk verrijkt moeten worden).
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// --- Caches om Lightspeed rate-limiting (429) te voorkomen ----------------
// Ontdekt op 2026-08-30: bij ELKE keer dat /api/orders werd opgehaald (elke
// 30s door de auto-refresh in index.html, per open tabblad) werd voor ELKE
// order opnieuw de productenlijst bij Lightspeed opgehaald (voor het
// aantal artikelen), en voor elke order die al buiten de "inkomend"-status
// viel (label/verzonden/geannuleerd) óók nog eens de volledige orderdata.
// Bij tientallen orders x meerdere open tabbladen liep dit binnen enkele
// minuten tegen Lightspeed's rate limit aan. Zodra dat gebeurde faalde
// fetchOrders() zelf óók (dezelfde rate limit), waardoor alle tabs leeg
// leken ("geen orders gevonden") - dit is de oorzaak van het "ik zie geen
// orders"-probleem.
// Productdata en orderdata van een reeds geplaatste order veranderen in de
// praktijk niet meer, dus we cachen ze hier i.p.v. elke 30 seconden opnieuw
// op te halen. Als een order-detail toch een keer handmatig gecorrigeerd moet
// worden: het bijbehorende JSON-bestand hieronder op DATA_DIR verwijderen
// forceert een verse ophaal bij Lightspeed.
// Ontdekt 12-12-2026 (vervolg op de 11-12-2026-fixes hierboven): deze twee
// caches zaten alleen in het geheugen en werden dus bij IEDERE herstart/
// nieuwe deploy volledig leeggemaakt - waardoor een deploy (zoals vandaag,
// meerdere keren achter elkaar voor de Puppeteer/Chrome-fix) steevast de
// VOLLEDIGE historische achterstand (nu ~300 orders) in 1x opnieuw bij
// Lightspeed moest opvragen zodra extraOrdersCache voor het eerst gevuld
// werd. Die burst (concurrency 5, maar alsnog honderden aanvragen vlak na
// elkaar) verzadigde Lightspeed's rate limit zo hard dat zelfs de kleine,
// losse aanvraag voor NIEUWE orders (fetchOrders() hierboven) daarna
// minutenlang bleef falen - precies het "er worden helemaal geen orders
// geladen"-beeld dat na iedere deploy terugkwam. Oplossing: beide caches nu
// persistent op DATA_DIR, net als de andere stores in dit bestand - een
// deploy hoeft hierdoor alleen nog de orders op te halen die ECHT nieuw zijn
// sinds de vorige keer, niet de hele backlog opnieuw.
const ORDER_PRODUCTS_SUMMARY_FILE = DATA_DIR + '/order-products-summary.json';
function loadOrderProductsSummary() {
try { return JSON.parse(fs.readFileSync(ORDER_PRODUCTS_SUMMARY_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderProductsSummary(data) {
try { fs.writeFileSync(ORDER_PRODUCTS_SUMMARY_FILE, JSON.stringify(data)); } catch(e) { console.error('saveOrderProductsSummary error:', e.message); }
}
const orderProductsSummaryCache = new Map(Object.entries(loadOrderProductsSummary()).map(function(e){ return [Number(e[0]), e[1]]; })); // orderId -> {itemCount, quantityOrdered}
let orderProductsSummaryCacheDirty = false;

const ORDER_DETAIL_FILE = DATA_DIR + '/order-detail.json';
function loadOrderDetail() {
try { return JSON.parse(fs.readFileSync(ORDER_DETAIL_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderDetail(data) {
try { fs.writeFileSync(ORDER_DETAIL_FILE, JSON.stringify(data)); } catch(e) { console.error('saveOrderDetail error:', e.message); }
}
const orderDetailCache = new Map(Object.entries(loadOrderDetail()).map(function(e){ return [Number(e[0]), e[1]]; })); // orderId -> volledig order-object van Lightspeed
let orderDetailCacheDirty = false;
// Ontdekt 11-12-2026: zodra fetchLocallyTrackedMissingOrders() hieronder voor
// ook maar 1 order een 429 (rate limit) van Lightspeed terugkreeg, werd die
// order NIET gecached (expres, zie verderop) en dus bij de ALLERVOLGENDE
// /api/orders-aanroep (10s later, zie ORDERS_CACHE_MS) gewoon opnieuw
// geprobeerd - samen met de rest van de (soms 800+ orders tellende) 14-dagen-
// backlog. Bij een koude start (herstart/nieuwe deploy, caches leeg) of een
// tijdelijke Lightspeed-storing faalde daardoor in 1x de HELE backlog, wat
// Lightspeed's rate limit continu bezet hield - met als gevolg dat ook de
// aanvraag voor NIEUWE binnenkomende orders (fetchOrders() hierboven) telkens
// op diezelfde 429 stuitte. Zonder afkoelperiode herhaalde dit zich elke
// 10-30 seconden opnieuw, oneindig, zonder dat het ooit kon herstellen (zie
// Pieter's melding "de app laadt nog steeds geen nieuwe orders in").
// Oplossing: mislukte opzoekingen hier nu ook cachen, maar met een korte
// afkoelperiode i.p.v. voorgoed - zodat een falende order niet bij iedere
// losse poll opnieuw wordt geprobeerd, maar de Lightspeed rate limit ook echt
// de kans krijgt om te herstellen.
const orderDetailFailureCache = new Map(); // orderId -> tijdstip (ms) van laatste mislukte poging
const ORDER_DETAIL_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
// Fix 27-12-2026: een order zonder bekend Lightspeed-order-id (zie "geen
// bekend order-id"-tak in fetchLocallyTrackedMissingOrders hieronder - kan
// gebeuren voor orders die al 'label'/'verzonden' waren voordat order-id-map
// bestond, zoals het allereerste testorder ORD80442 uit 2026-08-29) werd
// hierdoor NIET gedekt: dat pad sloeg orderDetailFailureCache/de 429-cooldown
// helemaal over en deed dus bij ELKE verversronde (elke ~5 min, zonder enige
// afkoeling) opnieuw een console.error - ontdekt doordat dit exacte bericht
// in de Railway-logs 1787 van de 1811 fouten over de volledige
// (7 dagen-)bewaarperiode bleek te zijn. Zelfde afkoelpatroon toegepast,
// alleen met een langere periode (deze order-id komt toch nooit vanzelf
// terug zonder handmatig ingrijpen).
const missingOrderIdLogCache = new Map(); // ordernummer -> tijdstip (ms) van laatste gelogde "geen bekend order-id"
const MISSING_ORDER_ID_LOG_BACKOFF_MS = 24 * 60 * 60 * 1000;
// Aanvullende fix 11-12-2026: bovenstaande afkoelperiode voorkwam dat EEN
// falende order bij iedere poll opnieuw geprobeerd werd, maar loste de kern
// niet op. index.html ververst elke 60s (AUTO_REFRESH_MS), en zodra de 10s-
// cache van /api/orders (ORDERS_CACHE_MS) verlopen is, draait
// fetchLocallyTrackedMissingOrders() hieronder gewoon de HELE lokale
// backlog (op dit moment 5000+ orders) opnieuw door. Bij een verzadigde
// Lightspeed rate limit duurt zo'n volledige ronde zelf al enkele minuten -
// dus zodra die klaar is, start de eerstvolgende poll meteen een identieke
// nieuwe ronde. Per-order afkoelperiodes zijn dan allang verlopen tegen de
// tijd dat de volgende ronde er weer langskomt, en de 429-storm houdt
// zichzelf zo in stand (gezien 11-12-2026: ononderbroken fetchLocally-
// TrackedMissingOrders-fouten, ook na de afkoelperiode hierboven).
// Oplossing: het resultaat van fetchLocallyTrackedMissingOrders() zelf nu
// ook cachen, los van de 10s-cache voor nieuwe orders - zodat deze zware
// historische achterhaal-ronde hooguit eens per 5 minuten draait, ongeacht
// hoe vaak er ververst wordt. Nieuwe binnenkomende orders (het eerste deel
// van fetchOrders() hieronder) blijven gewoon elke keer vers opgehaald.
let extraOrdersCache = { data: [], ts: 0 };
const EXTRA_ORDERS_CACHE_MS = 5 * 60 * 1000;

// Laatst succesvol opgehaalde lijst per status, als vangnet voor een
// mislukte aanroep hieronder (zie primaryOrdersCache verderop) - voorkomt
// dat "Inkomende orders"/"Klaar voor afhalen" stil leeg leek te worden bij
// een voorbijgaande Lightspeed-429, los van hoe groot de historische
// achterstand is (gemeld door Pieter, 11-12-2026, ook na het terugbrengen
// van die achterstand naar 14 dagen: de periodieke achterhaal-ronde kan nog
// altijd kort overlappen met deze kleine aanvraag, en zonder vangnet werd
// het resultaat dan stilletjes leeg i.p.v. de laatst bekende orders te
// tonen).
let primaryOrdersCache = { processing_awaiting_shipment: [], processing_awaiting_pickup: [] };

async function fetchOrders() {
const statuses = ['processing_awaiting_shipment', 'processing_awaiting_pickup'];
let all = [];
for (const status of statuses) {
let page = 1, more = true, statusOrders = [], failed = false;
while (more) {
try {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/orders.json', {
headers: apiHeaders(),
params: { status: status, limit: 250, page }
});
const orders = r.data.orders || [];
statusOrders = statusOrders.concat(orders);
more = orders.length >= 250;
page++;
} catch(e) { console.error('fetchOrders error (status ' + status + '):', e.message); more = false; failed = true; }
}
if (failed) {
statusOrders = primaryOrdersCache[status];
console.error('fetchOrders: val terug op laatst bekende ' + status + '-lijst (' + statusOrders.length + ' orders) na mislukte aanroep.');
} else {
primaryOrdersCache[status] = statusOrders;
}
all = all.concat(statusOrders);
}

// Onthoud ordernummer -> order-id voor alles wat we nu zien, zodat we
// deze orders later (als ze uit bovenstaande statussen vallen) alsnog
// gericht kunnen opzoeken.
let idMapChanged = false;
for (const o of all) {
const key = bareOrderNumberKey(o.number);
if (orderIdMapStore[key] !== o.id) { orderIdMapStore[key] = o.id; idMapChanged = true; }
}
if (idMapChanged) saveOrderIdMap(orderIdMapStore);

// Bug (ontdekt 2026-08-29): zodra een Trunkrs-label wordt aangemaakt, zet
// syncTrunkrsToLightspeed() de bijbehorende shipment op status 'shipped',
// waardoor de order zelf bij Lightspeed ook buiten bovenstaande twee
// statussen valt en dus helemaal uit fetchOrders() (en dus alle tabs)
// verdwijnt — inclusief "Gecreëerde labels"/"Verzonden", waar hij juist
// zichtbaar zou moeten blijven. Orders die lokaal als 'label', 'verzonden'
// of 'geannuleerd' gemarkeerd staan, of waarvoor een Trunkrs-label bestaat,
// halen we daarom hieronder alsnog gericht op via hun bekende order-id.
const now = Date.now();
if ((now - extraOrdersCache.ts) >= EXTRA_ORDERS_CACHE_MS) {
// Aanvullende fix 11-12-2026 (vervolg op extraOrdersCache hierboven): het
// cachen van de RUWE historische orderdata loste de volledige-backlog-
// storm op fetchLocallyTrackedMissingOrders() op, maar enrichOrders()
// (hieronder, haalt per order de artikel-samenvatting op via
// fetchOrderProductsSummary()) werd in de /api/orders-route nog altijd op
// de VOLLEDIGE lijst (nieuw + historisch) aangeroepen, bij IEDERE poll -
// dus de 5000+ historische orders werden hun artikel-samenvatting nog
// steeds elke 60s opnieuw geprobeerd op te halen zodra hun eigen 5-minuten
// afkoelperiode (orderProductsSummaryFailureCache) verlopen was. Gezien
// 11-12-2026: dit bleef Lightspeed's rate limit net zo verzadigd houden,
// waardoor zelfs de 2 kleine aanvragen voor NIEUWE orders hierboven af en
// toe weer 429 terugkregen en "Inkomende orders" opnieuw leeg leek terwijl
// er wel degelijk orders klaarstonden. Oplossing: het historische deel nu
// ook meteen VERRIJKT cachen (samen met de ruwe data), zodat
// fetchOrderProductsSummary() voor die 5000+ orders ook nog maar hooguit
// eens per 5 minuten wordt geprobeerd i.p.v. elke poll. Alleen de nieuwe
// binnenkomende orders (klein aantal) worden straks in de route hieronder
// nog los en vers verrijkt.
const extraRaw = await fetchLocallyTrackedMissingOrders(all);
const extraEnriched = await enrichOrders(extraRaw);
extraOrdersCache = { data: extraEnriched, ts: Date.now() };
}
return { primary: all, extra: extraOrdersCache.data };
}

// Ontdekt 12-12-2026 (vervolg): de for-loop hieronder deed GEEN enkele
// pauze tussen aanvragen - bij een verzadigde Lightspeed rate limit (429)
// ging hij gewoon non-stop door met de volgende order, honderden aanvragen
// per minuut, zonder Lightspeed ooit de kans te geven te herstellen (gezien
// 12-12-2026: na de deploy van de caches hierboven liep deze ronde continu
// door, 100% 429, zonder ooit te herstellen). Oplossing: bij de EERSTE 429
// in een ronde meteen pauzeren en de rest van de backlog deze ronde gewoon
// overslaan (ze blijven "nog niet opgehaald" en worden bij de eerstvolgende
// ronde - over 5 minuten, zie EXTRA_ORDERS_CACHE_MS - opnieuw geprobeerd)
// i.p.v. door te blijven hameren op een rate limit die toch al verzadigd is.
let lightspeedRateLimitCooldownUntil = 0;
const LIGHTSPEED_RATE_LIMIT_COOLDOWN_MS = 15 * 1000;

async function fetchLocallyTrackedMissingOrders(alreadyFetched) {
// bareOrderNumberKey hier ook: orderStatusStore/trunkrsLabelsStore zijn kaal
// gesleuteld, dus zonder normalisatie zou een order met een al "ORD"-bevattend
// Lightspeed-ordernummer hier ten onrechte als "nog niet aanwezig" gezien
// worden en dubbel in de resultaten belanden.
const present = new Set(alreadyFetched.map(o => bareOrderNumberKey(o.number)));
const trackedNumbers = new Set([
...Object.keys(orderStatusStore).filter(n => orderStatusStore[n] && orderStatusStore[n] !== 'inkomend'),
...Object.keys(trunkrsLabelsStore)
]);
// Oude VERZONDEN orders niet voor altijd blijven meeslepen: zonder grens
// groeit deze lijst - en dus het aantal individuele Lightspeed-opzoekingen
// hierbeneden - iedere maand verder door, wat /api/orders steeds trager en
// zwaarder maakt (gemeld door Pieter 19-09-2026: "Verzonden"-tab bevat te
// veel data). Op verzoek van Pieter (19-09-2026) verlaagd naar 14 dagen -
// gelijk aan de langste vaste periode die de "Verzonden"-tab zelf aanbiedt
// (een "Aangepaste periode" verder terug in de tijd toont dan dus niets
// meer voor deze orders, maar die is voor dit doeleinde ook niet meer
// bedoeld sinds deze orders sowieso niet langer worden opgehaald).
// BELANGRIJK: dit NIET ook op 'geannuleerd' toepassen (fout gemaakt in de
// eerste versie van deze fix, 19-09-2026) - "Geannuleerd" heeft geen eigen
// datumfilter zoals "Verzonden" om terug te vallen op, dus elke oudere
// geannuleerde order werd daardoor stilletjes helemaal onvindbaar (Pieter
// meldde: "geen orders meer zichtbaar in de tab Geannuleerd"). Geannuleerde
// orders krijgen in plaats daarvan hun eigen, definitieve opruiming na 30
// dagen - zie cleanupOldGeannuleerdOrders() verderop. "label"-orders (nog
// niet verzonden, dus nog actie nodig in Pack & Go) worden hier sowieso al
// bewust NIET op ouderdom uitgesloten.
const RETENTION_DAYS_VERZONDEN = 14;
const retentionCutoffMs = Date.now() - RETENTION_DAYS_VERZONDEN * 24 * 60 * 60 * 1000;
const extra = [];
for (const num of trackedNumbers) {
if (present.has(num)) continue;
const statusForNum = orderStatusStore[num];
const labelForNum = trunkrsLabelsStore[num];
if (statusForNum === 'verzonden') {
// Leeftijd bepalen: liefst het label-moment (bestaat voor zo goed als alle
// via Trunkrs verzonden orders), anders het moment waarop de order zelf
// voor het eerst op "verzonden" is gezet (verzondenAtStore hierboven -
// dekt Chill-Bill/PostNL/afhaal-orders zonder label). Een order zonder
// BEIDE signalen is per definitie van vóór deze fix (11-12-2026) en kan
// niet betrouwbaar als "recent" aangemerkt worden - die behandelen we,
// net als cleanupOldGeannuleerdOrders() voor geannuleerde orders zonder
// bekend moment, als (eenmalig) te oud, zodat de achterstand niet langer
// onbegrensd blijft groeien.
const verzondenAt = (labelForNum && labelForNum.createdAt) || verzondenAtStore[num];
if (!verzondenAt || new Date(verzondenAt).getTime() < retentionCutoffMs) continue;
}
const id = (trunkrsLabelsStore[num] && trunkrsLabelsStore[num].orderId) || orderIdMapStore[num];
if (!id) {
// Kan gebeuren voor orders die al 'label'/'verzonden' waren VOORDAT deze
// fix live ging (order-id nog niet bekend) — deze blijven helaas
// onvindbaar totdat er handmatig iets aan te doen is; nieuwe gevallen
// worden vanaf nu altijd correct bijgehouden. Wel afkoelen (zie
// missingOrderIdLogCache hierboven): dit verandert toch nooit vanzelf,
// dus 1x per dag loggen is genoeg i.p.v. elke ~5 minuten voor altijd.
const lastLogged = missingOrderIdLogCache.get(num);
if (!lastLogged || (Date.now() - lastLogged) >= MISSING_ORDER_ID_LOG_BACKOFF_MS) {
missingOrderIdLogCache.set(num, Date.now());
console.error('fetchLocallyTrackedMissingOrders: geen bekend order-id voor order ' + num + ', kan niet opzoeken (los op te lossen via "Bewerk order" of een statuswissel naar Verzonden - zie README).');
}
continue;
}
if (orderDetailCache.has(id)) { extra.push(orderDetailCache.get(id)); continue; }
const lastFailure = orderDetailFailureCache.get(id);
if (lastFailure && (Date.now() - lastFailure) < ORDER_DETAIL_FAILURE_BACKOFF_MS) continue;
if (Date.now() < lightspeedRateLimitCooldownUntil) continue;
try {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + id + '.json', { headers: apiHeaders() });
if (r.data.order) { orderDetailCache.set(id, r.data.order); orderDetailFailureCache.delete(id); orderDetailCacheDirty = true; extra.push(r.data.order); }
} catch(e) {
orderDetailFailureCache.set(id, Date.now());
const is429 = e.response && e.response.status === 429;
if (is429 && Date.now() >= lightspeedRateLimitCooldownUntil) {
lightspeedRateLimitCooldownUntil = Date.now() + LIGHTSPEED_RATE_LIMIT_COOLDOWN_MS;
console.error('fetchLocallyTrackedMissingOrders: Lightspeed rate limit (429) geraakt bij order ' + num + ' - pauzeer ' + (LIGHTSPEED_RATE_LIMIT_COOLDOWN_MS/1000) + 's i.p.v. door te blijven hameren.');
} else if (!is429) {
console.error('fetchLocallyTrackedMissingOrders error voor order ' + num + ' (id ' + id + '):', e.message);
}
}
}
if (orderDetailCacheDirty) { saveOrderDetail(Object.fromEntries(orderDetailCache)); orderDetailCacheDirty = false; }
return extra;
}

// Ruimt geannuleerde orders 30 dagen na hun annulering definitief op: anders
// dan bij "Verzonden" (die alleen stopt met verversen, zie RETENTION_DAYS_
// VERZONDEN hierboven) is dit op verzoek van Pieter (19-09-2026) een echte
// verwijdering uit orderStatusStore/trunkrsLabelsStore/orderIdMapStore, zodat
// deze bestanden niet voor altijd blijven doorgroeien.
// Orders zonder bekend annuleringsmoment (geannuleerdAtStore) zijn per
// definitie orders van vóór deze fix - geannuleerdAtStore bestond toen nog
// niet. Pieter wil deze achterstand ook in één keer opgeruimd hebben
// (19-09-2026: "graag ook de oudere orders eenmalig verwijderen"), dus die
// worden hieronder direct verwijderd i.p.v. op hun 30-dagen-termijn te
// wachten. Omdat vanaf nu élke nieuwe annulering (zowel via de Trunkrs-
// annuleerknop als een handmatige statuswissel) meteen een moment in
// geannuleerdAtStore krijgt, is dit pad na deze eenmalige inhaalslag alleen
// nog relevant voor eventuele toekomstige orders die per ongeluk zonder
// tijdstip in orderStatusStore belanden. Draait 1x bij opstarten en daarna
// elke 24 uur.
const RETENTION_DAYS_GEANNULEERD = 30;
function cleanupOldGeannuleerdOrders() {
const cutoffMs = Date.now() - RETENTION_DAYS_GEANNULEERD * 24 * 60 * 60 * 1000;
let statusChanged = false;
let labelsChanged = false;
let idMapChanged = false;
let timestampsChanged = false;
const geannuleerdKeys = Object.keys(orderStatusStore).filter(function(k) {
return orderStatusStore[k] === 'geannuleerd';
});
geannuleerdKeys.forEach(function(key) {
const stampedAt = geannuleerdAtStore[key];
let shouldDelete;
let reden;
if (!stampedAt) {
shouldDelete = true;
reden = 'eenmalige opruiming, onbekend annuleringsmoment (van vóór deze fix)';
} else {
const ts = new Date(stampedAt).getTime();
shouldDelete = !isNaN(ts) && ts < cutoffMs;
reden = 'ouder dan ' + RETENTION_DAYS_GEANNULEERD + ' dagen';
}
if (!shouldDelete) return;
delete orderStatusStore[key];
statusChanged = true;
if (trunkrsLabelsStore[key]) { delete trunkrsLabelsStore[key]; labelsChanged = true; }
if (orderIdMapStore[key]) { delete orderIdMapStore[key]; idMapChanged = true; }
if (geannuleerdAtStore[key]) { delete geannuleerdAtStore[key]; timestampsChanged = true; }
console.log('[opruiming] geannuleerde order ' + key + ' definitief verwijderd (' + reden + ').');
});
// Eventuele wees-tijdstippen opruimen: order staat niet (meer) op
// geannuleerd (bv. handmatig teruggezet naar een andere tab), dus het oude
// annuleringsmoment is niet meer relevant.
Object.keys(geannuleerdAtStore).forEach(function(key) {
if (orderStatusStore[key] !== 'geannuleerd') {
delete geannuleerdAtStore[key];
timestampsChanged = true;
}
});
if (statusChanged) saveOrderStatus(orderStatusStore);
if (labelsChanged) saveTrunkrsLabels(trunkrsLabelsStore);
if (idMapChanged) saveOrderIdMap(orderIdMapStore);
if (timestampsChanged) saveGeannuleerdAt(geannuleerdAtStore);
}
cleanupOldGeannuleerdOrders();
setInterval(cleanupOldGeannuleerdOrders, 24 * 60 * 60 * 1000);

const orderProductsSummaryFailureCache = new Map(); // orderId -> tijdstip (ms) van laatste mislukte poging
// Volledige artikelenlijst (titel, SKU, aantal - nodig voor de pakbon), apart
// van orderProductsSummaryCache hieronder (die alleen een samenvatting
// bewaart). Eenmaal gevuld (via enrichOrders() bij het tonen van de
// orderlijst, OF via een printopdracht) wordt een order nooit meer opnieuw
// bij Lightspeed opgevraagd - de artikelen van een geplaatste order
// veranderen nooit meer. Toegevoegd 11-12-2026 n.a.v. ORD87062: het printen
// van een pakbon deed hiervoor altijd een eigen, volledig ongecachte
// Lightspeed-aanroep (zie /api/orders/:id/products hieronder) en werd zo
// alsnog slachtoffer van de 429's tijdens de periodieke achterhaal-ronde
// (zie extraOrdersCache hierboven) - ook al had enrichOrders() de artikelen
// van diezelfde order vlak daarvoor al succesvol opgehaald en weggegooid
// (er werd alleen itemCount/quantityOrdered bewaard, niet de artikelen
// zelf).
// Ontdekt 12-12-2026: deze cache stond, net als orderProductsSummaryCache/
// orderDetailCache hierboven, alleen in het geheugen en werd dus ook bij
// IEDERE deploy leeggemaakt. Pieter meldde dat bij het printen van 71
// pakbonnen vlak na een reeks deploys vandaag 4 stuks de rode melding "FOUT
// BIJ OPHALEN ARTIKELEN - NIET INPAKKEN" kregen - precies de orders die nog
// niet gecached waren EN toevallig in de circuit breaker-afkoelperiode
// vielen (zie lightspeedRateLimitCooldownUntil hierboven) binnen de korte
// 3-pogingen-retry die het printen zelf al heeft. Nu persistent op DATA_DIR,
// zodat een eenmaal afgedrukte/opgehaalde order nooit meer opnieuw bij
// Lightspeed hoeft te worden opgevraagd, ook niet na een volgende deploy.
const ORDER_PRODUCTS_RAW_FILE = DATA_DIR + '/order-products-raw.json';
function loadOrderProductsRaw() {
try { return JSON.parse(fs.readFileSync(ORDER_PRODUCTS_RAW_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveOrderProductsRaw(data) {
try { fs.writeFileSync(ORDER_PRODUCTS_RAW_FILE, JSON.stringify(data)); } catch(e) { console.error('saveOrderProductsRaw error:', e.message); }
}
const orderProductsRawCache = new Map(Object.entries(loadOrderProductsRaw())); // orderId (als string) -> artikelenlijst
async function fetchOrderProductsRaw(orderId) {
const key = String(orderId);
if (orderProductsRawCache.has(key)) return orderProductsRawCache.get(key);
// Zelfde afkoelperiode-aanpak als orderDetailFailureCache hierboven: zonder
// dit sloeg enrichOrders() (via mapWithConcurrency) bij een rate limit de
// opslag van het resultaat bewust over "zodat een volgende poll het alsnog
// kon proberen" - maar bij een grote gelijktijdige 429-golf (zie
// orderDetailFailureCache) betekende dat ALLE orders iedere 10-30 seconden
// opnieuw, wat Lightspeed's rate limit net zo min liet herstellen als het
// probleem hierboven. Ontdekt 11-12-2026 toen dit NA de orderDetail-fix
// alsnog de rate limit bleef volpompen.
const lastFailure = orderProductsSummaryFailureCache.get(key);
if (lastFailure && (Date.now() - lastFailure) < ORDER_DETAIL_FAILURE_BACKOFF_MS) {
return null;
}
// Zelfde circuit breaker als fetchLocallyTrackedMissingOrders (zie
// lightspeedRateLimitCooldownUntil hierboven, 12-12-2026): enrichOrders()
// roept dit via mapWithConcurrency(orders, 5, ...) aan - 5 gelijktijdige
// aanvragen, zonder deze check bleven die bij een verzadigde rate limit
// gewoon doorbeuken (bevestigd in de live logs: tientallen 429's per
// seconde op fetchOrderProductsSummary, los van de hierboven al gefixte
// fetchLocallyTrackedMissingOrders-storm). Beide hotspots delen nu dezelfde
// afkoelperiode, want het is toch 1 en dezelfde Lightspeed rate limit.
if (Date.now() < lightspeedRateLimitCooldownUntil) {
return null;
}
try {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + orderId + '/products.json', { headers: apiHeaders() });
const products = r.data.orderProducts || r.data.products || [];
orderProductsRawCache.set(key, products);
saveOrderProductsRaw(Object.fromEntries(orderProductsRawCache));
orderProductsSummaryFailureCache.delete(key);
return products;
} catch(e) {
orderProductsSummaryFailureCache.set(key, Date.now());
const is429 = e.response && e.response.status === 429;
if (is429 && Date.now() >= lightspeedRateLimitCooldownUntil) {
lightspeedRateLimitCooldownUntil = Date.now() + LIGHTSPEED_RATE_LIMIT_COOLDOWN_MS;
console.error('fetchOrderProductsSummary: Lightspeed rate limit (429) geraakt bij order ' + orderId + ' - pauzeer ' + (LIGHTSPEED_RATE_LIMIT_COOLDOWN_MS/1000) + 's i.p.v. door te blijven hameren.');
} else if (!is429) {
console.error('fetchOrderProductsSummary error:', e.message);
}
return null;
}
}
async function fetchOrderProductsSummary(orderId) {
if (orderProductsSummaryCache.has(orderId)) return orderProductsSummaryCache.get(orderId);
const products = await fetchOrderProductsRaw(orderId);
if (products === null) return { itemCount: null, quantityOrdered: null };
const itemCount = products.length;
const quantityOrdered = products.reduce(function(s,p){ return s + (p.quantityOrdered || 0); }, 0);
const result = { itemCount: itemCount, quantityOrdered: quantityOrdered };
orderProductsSummaryCache.set(orderId, result);
orderProductsSummaryCacheDirty = true;
return result;
}

async function enrichOrders(orders) {
// Voorheen werd hier gefilterd op alleen DAGBEZORGING/afhaal-orders. De tool
// (nu LJ Verzending) dekt inmiddels alle verzendmethodes, dus alle orders
// met status "klaar voor verzending"/"klaar voor afhalen" worden verrijkt
// en getoond; de verzendmethode zelf blijft gewoon zichtbaar per order.
const enriched = await mapWithConcurrency(orders, 5, async (rawOrder) => {
const order = applyOrderOverride(rawOrder);
const firstName = order.firstname || '';
const middleName = order.middlename || '';
const lastName = order.lastname || '';
const klant = [firstName, middleName, lastName].filter(Boolean).join(' ') || order.email || 'Onbekend';
const shipInfo = deriveShippingMethodAndPickup(order);
const shippingMethod = shipInfo.shippingMethod;
const isPickup = shipInfo.isPickup;
const ordNummer = String(order.number || '').toUpperCase().startsWith('ORD') ? String(order.number) : 'ORD' + order.number;
// Let op: NIET String(order.number) hier - Lightspeed geeft voor sommige
// (test)orders een ordernummer terug dat zelf al "ORD" bevat (bv.
// "ORD80456"), terwijl deze stores overal elders juist kaal gesleuteld
// worden (zie bareOrderNumberKey hierboven). Zonder deze normalisatie mist
// de lookup dan stil de eerder opgeslagen status/printstatus/label - precies
// het bugbeeld dat Pieter meldde (order bleef als "inkomend" tonen na
// "genegeerd", 2026-08-31).
const printStatus = printStatusStore[bareOrderNumberKey(order.number)] || 'geen';
const orderStatus = orderStatusStore[bareOrderNumberKey(order.number)] || 'inkomend';
const summary = await fetchOrderProductsSummary(order.id);
const trunkrsLabel = trunkrsLabelsStore[bareOrderNumberKey(order.number)] || null;
const hasOverride = !!orderOverridesStore[bareOrderNumberKey(order.number)];
logVerzendkeuzeOnce(order, shippingMethod, isPickup);
// Tot 31-12-2026 ging hier `{ ...order, ... }` - het VOLLEDIGE ruwe
// Lightspeed-orderobject (adresgegevens, betaalinfo, kortingen, alle
// orderregels, etc.) werd zo bij elke /api/orders-aanroep opnieuw
// meegestuurd naar de browser, voor alle "lopende" orders tegelijk. Met
// index.html's automatische ververssing elke 60s (AUTO_REFRESH_MS) op elk
// open tabblad/inpakstation liep dat op tot verreweg de grootste kostenpost
// van de Railway-rekening (egress): ~600+ GB/maand, tegenover een luttele
// paar KB per order aan daadwerkelijk gebruikte velden. Onderstaande lijst
// is een whitelist van exact de velden die index.html gebruikt (tabel,
// bewerk-order-modal, pakbon, Afgehaald/Scan & Go) - zie de toelichting bij
// addressShippingName hieronder voor de twee velden die niet uit Lightspeed
// zelf komen maar hier alsnog expliciet mee moeten, omdat ze anders stil
// zouden verdwijnen.
return {
id: order.id,
number: order.number,
status: order.status,
createdAt: order.createdAt,
email: order.email,
firstname: order.firstname,
middlename: order.middlename,
lastname: order.lastname,
telephone: order.telephone,
mobile: order.mobile,
phone: order.phone,
comment: order.comment,
memo: order.memo,
priceIncl: order.priceIncl,
// Alleen het ene subveld dat index.html hiervan gebruikt (fallback voor
// het e-mailadres) - niet de rest van dit (vaak met addressBilling* dubbel
// overlappende) adresobject.
billingAddress: order.billingAddress ? { email: order.billingAddress.email } : undefined,
// addressShipping*/addressBilling* kunnen hier ook een door Pieter via de
// "Bewerk order"-modal opgeslagen handmatige correctie bevatten (zie
// applyOrderOverride hierboven) - dat loopt al via `order` hierboven, dus
// zit automatisch goed in onderstaande velden.
addressShippingName: order.addressShippingName,
addressShippingStreet: order.addressShippingStreet,
addressShippingNumber: order.addressShippingNumber,
addressShippingExtension: order.addressShippingExtension,
addressShippingZipcode: order.addressShippingZipcode,
addressShippingCity: order.addressShippingCity,
addressShippingCountry: order.addressShippingCountry,
addressBillingZipcode: order.addressBillingZipcode,
addressBillingCity: order.addressBillingCity,
addressBillingCountry: order.addressBillingCountry,
shipmentIsPickup: order.shipmentIsPickup,
shipmentStatus: order.shipmentStatus,
// _carrierOverride/_frozenOverride zijn geen Lightspeed-velden maar worden
// door applyOrderOverride() op `order` geprikt juist zodat ze normaliter
// via de (nu verwijderde) `...order`-spread meeliften - nu moeten ze dus
// hier met zoveel woorden mee, anders verdwijnt een opgeslagen "Frozen
// zending"/vervoerder-correctie stil uit de UI.
_carrierOverride: order._carrierOverride,
_frozenOverride: order._frozenOverride,
_klant: klant,
_ordNummer: ordNummer,
_shippingMethod: shippingMethod,
_isPickup: isPickup,
_printStatus: printStatus,
_orderStatus: orderStatus,
itemCount: summary.itemCount,
quantityOrdered: summary.quantityOrdered,
_trunkrsLabel: trunkrsLabel,
_hasOverride: hasOverride
};
});
if (orderProductsSummaryCacheDirty) { saveOrderProductsSummary(Object.fromEntries(orderProductsSummaryCache)); orderProductsSummaryCacheDirty = false; }
if (verzendkeuzeLogDirty) { saveVerzendkeuzeLog(verzendkeuzeLogStore); verzendkeuzeLogDirty = false; }
return enriched;
}

// Legt - precies 1x per order, nooit opnieuw overschreven - vast welke
// verzendmethode/dag een klant koos, voor de Insights-tab "Bezorging" (zie
// verzendkeuzeLogStore hierboven). Wordt bij elke enrichOrders()-aanroep
// aangeroepen (dus ook voor orders die hier al honderden keren zijn langsgekomen)
// - de bareOrderNumberKey-check zorgt dat dit per order maar 1x iets opslaat.
var verzendkeuzeLogDirty = false;
function logVerzendkeuzeOnce(order, shippingMethod, isPickup) {
  const key = bareOrderNumberKey(order.number);
  if (verzendkeuzeLogStore[key]) return;
  const gewenst = parseGewensteLevering(shippingMethod, new Date());
  verzendkeuzeLogStore[key] = {
    carrier: resolveCarrierKeyServer(order, shippingMethod, isPickup),
    isPickup: !!isPickup,
    gewenstDatum: gewenst ? { y: gewenst.y, m: gewenst.m, d: gewenst.d, vanMin: gewenst.vanMin } : null,
    orderCreatedAt: order.createdAt || null,
    loggedAt: new Date().toISOString()
  };
  verzendkeuzeLogDirty = true;
}

// --- Trunkrs: houdbaar/frozen-bepaling -----------------------------------
// Afspraak met Pieter (2026-08-28, bovengrens verruimd naar 9999 op
// 14-09-2026): artikelnummers 8000 t/m 9999 zijn "houdbaar". Een order is
// ALLEEN houdbaar (SAME_DAY) als ALLE producten in de order een
// artikelnummer in dat bereik hebben; zodra er ook maar 1 product buiten dat
// bereik valt (of het artikelnummer niet numeriek is) wordt de veilige/
// conservatieve default gebruikt: SAME_DAY_FROZEN_FOOD.
// De gebruiker kan dit in de UI altijd handmatig overschrijven.
const HOUDBAAR_ARTIKEL_MIN = 8000;
const HOUDBAAR_ARTIKEL_MAX = 9999;

function isHoudbaarArticleCode(code) {
const n = parseInt(String(code == null ? '' : code).trim(), 10);
return !isNaN(n) && n >= HOUDBAAR_ARTIKEL_MIN && n <= HOUDBAAR_ARTIKEL_MAX;
}

function bepaalTrunkrsService(products) {
if (!Array.isArray(products) || products.length === 0) return 'SAME_DAY_FROZEN_FOOD';
const alleHoudbaar = products.every(function(p) {
return isHoudbaarArticleCode(p.articleCode || p.sku || p.itemNumber || p.ean || p.ean13 || p.code);
});
return alleHoudbaar ? 'SAME_DAY' : 'SAME_DAY_FROZEN_FOOD';
}

// --- Trunkrs: gewicht schatten uit producttitel ---------------------------
// Lightspeed/de webshop heeft geen apart gewichtsveld; het gewicht staat als
// vrije tekst in de producttitel, bv. "3750~3850 gram" of "2000 gram". We
// pakken de bovengrens van een range (conservatief: liever te zwaar
// ingeschat dan te licht). Trunkrs vereist een gewicht alleen bij
// BE-zendingen; voor NL laten we het weg (niet verplicht volgens de docs).
// LET OP: de eenheid ("kg" hieronder) is een aanname — nog niet bevestigd
// tegen een echte Trunkrs-response, zie project-notities.
function parseWeightGramsFromTitle(title) {
if (!title) return 0;
const m = String(title).match(/(\d+(?:[.,]\d+)?)\s*(?:~\s*(\d+(?:[.,]\d+)?))?\s*gram/i);
if (!m) return 0;
const a = parseFloat(m[1].replace(',', '.'));
const b = m[2] ? parseFloat(m[2].replace(',', '.')) : null;
return b != null ? Math.max(a, b) : a;
}

function estimateParcelWeightKg(products) {
const totalGrams = (products || []).reduce(function(sum, p) {
const title = (p.productTitle || p.title || p.fulltitle || p.name || '') + ' ' + (p.variantTitle || '');
const qty = p.quantityOrdered || p.quantity || p.amount || 1;
return sum + parseWeightGramsFromTitle(title) * qty;
}, 0);
return totalGrams > 0 ? Math.round((totalGrams / 1000) * 100) / 100 : null;
}

// --- Trunkrs: shipment-payload opbouwen -----------------------------------
function buildTrunkrsShipmentPayload(order, products, service) {
const naam = order.addressShippingName || [order.firstname, order.middlename, order.lastname].filter(Boolean).join(' ') || order._klant || order.email || '-';
const straatRegel = [order.addressShippingStreet, order.addressShippingNumber].filter(Boolean).join(' ') + (order.addressShippingExtension ? (' ' + order.addressShippingExtension) : '');
const countryCode = (order.addressShippingCountry && (order.addressShippingCountry.code || order.addressShippingCountry.code3)) || 'NL';
// Let op: reference krijgt bewust een korte unieke suffix i.p.v. kaal
// String(order.number). Op 2026-08-31 wees Trunkrs een verzendlabel voor
// ORD80535 af met "Shipment(s) with barcode [ORD80535] is already
// existing.", terwijl Pieter zowel via een barcode-zoekopdracht als in de
// volledige recente-zendingenlijst in het echte Trunkrs-portaal geen enkele
// zending met die referentie kon terugvinden - Trunkrs's eigen
// dubbel-check op dit veld is dus aantoonbaar niet 1-op-1 betrouwbaar/
// zichtbaar. Onze eigen bescherming tegen per ongeluk twee keer aanmaken
// zit voortaan in de route hierboven (trunkrsLabelsStore-check); deze
// suffix zorgt er alleen voor dat we nooit meer tegen Trunkrs's eigen
// (kennelijk soms hangende/spook-)blokkade op dit exacte veld aanlopen, nu
// niet meer voor ORD80535 en ook niet voor toekomstige orders.
const parcel = {
description: 'LJ Verzending order ' + order.number,
reference: String(order.number) + '-' + crypto.randomBytes(3).toString('hex')
};
// Trunkrs vereist 'weight' op elke parcel, niet alleen bij BE (empirisch
// vastgesteld op 2026-08-29: INVALID_REQUEST "the key 'weight' is required
// but was not present" op een NL-zending zonder gewicht). Als we niets
// kunnen schatten uit de variant-titel, nemen we een conservatieve
// minimum-waarde i.p.v. de aanvraag te laten mislukken.
const kg = estimateParcelWeightKg(products);
parcel.weight = { value: kg != null ? kg : 1, unit: 'kg' };
return {
orderReference: 'LJ-' + order.number,
recipient: {
name: naam,
emailAddress: order.email || '',
// Bug (gemeld door Pieter, 23-09-2026): het telefoonnummer kwam nooit aan
// in het Trunkrs-portaal. Oorzaak: Lightspeed levert het telefoonnummer in
// de praktijk altijd in het veld 'phone' (en soms daarnaast een los
// 'mobile'-nummer) - de velden 'telephone'/'addressShippingPhone' die hier
// eerder werden gelezen bestaan niet in de Lightspeed-orderdata (op alle
// 470 gecontroleerde orders 0x aanwezig, tegenover 'phone' op alle 470).
// Zelfde volgorde als het label-detailscherm in index.html (openLabelDetail)
// al gebruikt voor de weergave (o.telephone || o.mobile || o.phone).
phoneNumber: order.phone || order.mobile || order.telephone || order.addressShippingPhone || '',
address: straatRegel,
postalCode: order.addressShippingZipcode || '',
city: order.addressShippingCity || '',
country: String(countryCode).toUpperCase()
},
parcel: [parcel],
service: service
};
}

// --- Trunkrs: juiste tijdvak (leverdatum) meesturen ------------------------
// Op verzoek van Pieter (11-12-2026). Tot dan toe stuurde LJ Verzending geen
// timeSlotId mee bij POST /shipments. Trunkrs kiest in dat geval zelf "the
// first open time slot" (letterlijk uit hun API-documentatie) - dus NIET de
// bezorgdatum die de klant in de webshop koos. Een label dat bv. op
// donderdag werd aangemaakt voor een order met "Zaterdag 12 december
// (17:00-22:30)" kon daardoor op de verkeerde dag ingepland worden.
// Nu: de bezorgdatum (+ eventueel tijdvenster) wordt uit de verzendmethode-
// tekst gehaald (zelfde manier als parseDateFromMethod() in index.html), via
// GET /timeslots/ worden de beschikbare Trunkrs-tijdvakken voor die postcode
// opgehaald, en het tijdvak op die datum (en binnen dat tijdvenster) wordt
// als timeSlotId meegestuurd. Is er geen passend tijdvak, dan wordt het label
// NIET aangemaakt maar volgt een duidelijke foutmelding - liever dat dan
// stilletjes een zending op een andere dag.
const NL_MAANDEN = { januari:1, februari:2, maart:3, april:4, mei:5, juni:6, juli:7, augustus:8, september:9, oktober:10, november:11, december:12 };
const NL_MAAND_NAMEN = ['', 'januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];

// Datum/tijd-onderdelen in Nederlandse tijd (Railway draait in UTC).
function amsterdamParts(date) {
const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(date);
const get = function(t) { const p = parts.find(function(x) { return x.type === t; }); return p ? parseInt(p.value, 10) : NaN; };
return { y: get('year'), m: get('month'), d: get('day'), min: (get('hour') % 24) * 60 + get('minute') };
}

// Haalt de gewenste bezorgdatum (+ optioneel tijdvenster) uit de
// verzendmethode-tekst, bv. "Zaterdag 12 december (17:00-22:30)".
function parseGewensteLevering(shippingMethod, now) {
const tekst = String(shippingMethod || '');
const dm = tekst.match(/(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)/i);
if (!dm) return null;
const d = parseInt(dm[1], 10);
const m = NL_MAANDEN[dm[2].toLowerCase()];
const nu = amsterdamParts(now || new Date());
let y = nu.y;
// Zelfde jaarwisseling-regel als index.html: ligt de datum meer dan ~60
// dagen in het verleden, dan is volgend jaar bedoeld.
if ((Date.UTC(nu.y, nu.m - 1, nu.d) - Date.UTC(y, m - 1, d)) / 86400000 > 60) y += 1;
const res = { y: y, m: m, d: d, vanMin: null, totMin: null };
const tm = tekst.match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/);
if (tm) {
res.vanMin = parseInt(tm[1], 10) * 60 + parseInt(tm[2], 10);
res.totMin = parseInt(tm[3], 10) * 60 + parseInt(tm[4], 10);
}
return res;
}

function formatGewenst(g) {
const pad = function(n) { return String(n).padStart(2, '0'); };
let t = g.d + ' ' + NL_MAAND_NAMEN[g.m] + ' ' + g.y;
if (g.vanMin != null) t += ' (' + Math.floor(g.vanMin / 60) + ':' + pad(g.vanMin % 60) + '-' + Math.floor(g.totMin / 60) + ':' + pad(g.totMin % 60) + ')';
return t;
}

// Korte cache per land+postcode: scheelt aanroepen bij het aanmaken van
// meerdere labels achter elkaar (Trunkrs: max. 10 aanvragen per seconde).
const trunkrsTimeslotCache = {};
const TRUNKRS_TIMESLOT_CACHE_MS = 60 * 1000;

async function fetchTrunkrsTimeslots(country, postalCode) {
const key = country + '|' + postalCode;
const hit = trunkrsTimeslotCache[key];
if (hit && Date.now() - hit.ts < TRUNKRS_TIMESLOT_CACHE_MS) return hit.data;
const r = await axios.get(TRUNKRS_BASE_URL + '/timeslots/', { params: { country: country, postalCode: postalCode }, headers: trunkrsHeaders() });
const data = (r.data && Array.isArray(r.data.data)) ? r.data.data : [];
trunkrsTimeslotCache[key] = { ts: Date.now(), data: data };
return data;
}

// Kiest het Trunkrs-tijdvak dat bij de gewenste bezorgdatum past.
// Resultaat: { timeSlotId, slot, gewenst } of { error, gewenst }, of
// { timeSlotId: null } als de verzendmethode geen datum bevat (dan blijft
// het oude gedrag: Trunkrs kiest zelf).
async function kiesTrunkrsTijdvak(order, shippingMethod) {
const gewenst = parseGewensteLevering(shippingMethod, new Date());
if (!gewenst) return { timeSlotId: null, gewenst: null };
const country = String((order.addressShippingCountry && (order.addressShippingCountry.code || order.addressShippingCountry.code3)) || 'NL').toUpperCase().slice(0, 2);
const postalCode = String(order.addressShippingZipcode || '').replace(/\s+/g, '').toUpperCase();
if (!postalCode) return { error: 'Geen postcode bij deze order - kan geen Trunkrs-tijdvak opzoeken.', gewenst: gewenst };
let slots;
try {
slots = await fetchTrunkrsTimeslots(country, postalCode);
} catch (e) {
const detail = e.response ? JSON.stringify(e.response.data) : e.message;
return { error: 'Kon de Trunkrs-tijdvakken niet ophalen (' + detail + '). Label niet aangemaakt, zodat het niet op een verkeerde dag wordt ingepland - probeer het zo opnieuw.', gewenst: gewenst };
}
const nu = Date.now();
const opDag = slots.filter(function(s) {
if (!s || s.id == null || !s.deliveryWindow || !s.deliveryWindow.start) return false;
const cut = s.cutOffTime ? Date.parse(s.cutOffTime) : NaN;
if (!isNaN(cut) && cut < nu) return false; // aanmeldtijd voor dit tijdvak al verstreken
const st = amsterdamParts(new Date(s.deliveryWindow.start));
return st.y === gewenst.y && st.m === gewenst.m && st.d === gewenst.d;
});
let kandidaten = opDag;
if (gewenst.vanMin != null) {
// Alleen tijdvakken die overlappen met het gekozen tijdvenster (bv. avond
// 17:00-22:30 mag niet op een dagtijdvak terechtkomen).
kandidaten = opDag.filter(function(s) {
const a = amsterdamParts(new Date(s.deliveryWindow.start)).min;
const b = s.deliveryWindow.end ? amsterdamParts(new Date(s.deliveryWindow.end)).min : a;
return a < gewenst.totMin && b > gewenst.vanMin;
});
kandidaten.sort(function(x, y2) {
return Math.abs(amsterdamParts(new Date(x.deliveryWindow.start)).min - gewenst.vanMin) - Math.abs(amsterdamParts(new Date(y2.deliveryWindow.start)).min - gewenst.vanMin);
});
} else {
kandidaten.sort(function(x, y2) { return Date.parse(x.deliveryWindow.start) - Date.parse(y2.deliveryWindow.start); });
}
if (!kandidaten.length) {
const beschikbaar = slots.filter(function(s) {
if (!s || !s.deliveryWindow || !s.deliveryWindow.start) return false;
const cut = s.cutOffTime ? Date.parse(s.cutOffTime) : NaN;
return isNaN(cut) || cut >= nu;
}).slice(0, 6).map(function(s) {
return new Date(s.deliveryWindow.start).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
});
return {
error: 'Geen Trunkrs-tijdvak beschikbaar voor de gewenste bezorgdatum ' + formatGewenst(gewenst) + ' (postcode ' + postalCode + '). Label NIET aangemaakt.' +
(beschikbaar.length ? ' Beschikbare tijdvakken bij Trunkrs: ' + beschikbaar.join(', ') + '.' : ' Trunkrs geeft voor deze postcode op dit moment geen tijdvakken terug.') +
' Is de aanmeldtijd voor die dag al verstreken, of is de datum te ver vooruit? Pas zo nodig de verzendmethode aan via "Bewerk order".',
gewenst: gewenst
};
}
return { timeSlotId: kandidaten[0].id, slot: kandidaten[0], gewenst: gewenst };
}

// Controle-endpoint: welke tijdvakken geeft Trunkrs voor een postcode?
// (alleen lezen, achter dezelfde inlog als de rest van de app). Handig om
// te zien hoe ver vooruit Trunkrs tijdvakken aanbiedt, bv.
// /api/trunkrs/timeslots?postcode=2264AB&country=NL
app.get('/api/trunkrs/timeslots', async (req, res) => {
if (!TRUNKRS_API_KEY) return res.status(503).json({ error: 'TRUNKRS_API_KEY is niet ingesteld (Railway env var).' });
const postalCode = String(req.query.postcode || '').replace(/\s+/g, '').toUpperCase();
const country = String(req.query.country || 'NL').toUpperCase().slice(0, 2);
if (!postalCode) return res.status(400).json({ error: 'postcode verplicht, bv. ?postcode=2264AB' });
try {
const slots = await fetchTrunkrsTimeslots(country, postalCode);
const fmt = function(iso) { return iso ? new Date(iso).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null; };
res.json({ country: country, postalCode: postalCode, aantal: slots.length, tijdvakken: slots.map(function(s) {
return { id: s.id, aanmeldenUiterlijk: fmt(s.cutOffTime), van: fmt(s.deliveryWindow && s.deliveryWindow.start), tot: fmt(s.deliveryWindow && s.deliveryWindow.end) };
}) });
} catch (e) {
res.status(502).json({ error: e.response ? JSON.stringify(e.response.data) : e.message });
}
});

app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));

// Korte gedeelde cache + samenvoeging van gelijktijdige aanvragen: als
// meerdere tabbladen/medewerkers (of de auto-refresh + een handmatige klik)
// toevallig tegelijk verversen, start dit maar 1x een volledige Lightspeed-
// ronde i.p.v. elke aanvraag apart - scheelt nog eens extra belasting bovenop
// de caches in fetchOrderProductsSummary/fetchLocallyTrackedMissingOrders.
let ordersResultCache = { data: null, ts: 0 };
let ordersFetchInFlight = null;
const ORDERS_CACHE_MS = 10000;

// Uit /api/orders getrokken (31-12-2026) zodat de Artikelscan-functionaliteit
// hieronder (open-orders-check bij "Vervangen"-tellingen) dezelfde al
// gecachete orderlijst kan hergebruiken in plaats van Lightspeed nog een keer
// te belasten.
async function getCurrentOrdersPayload() {
const now = Date.now();
if (ordersResultCache.data && (now - ordersResultCache.ts) < ORDERS_CACHE_MS) {
return ordersResultCache.data;
}
if (!ordersFetchInFlight) {
ordersFetchInFlight = (async () => {
const { primary, extra } = await fetchOrders();
// Alleen de nieuwe/binnenkomende orders (primary) hier vers verrijken -
// extra (het historische deel) is al verrijkt en gecached door
// fetchOrders() hierboven (zie extraOrdersCache), en wordt hier dus
// bewust NIET nogmaals door enrichOrders()/fetchOrderProductsSummary()
// gehaald.
const enrichedPrimary = await enrichOrders(primary);
const enriched = enrichedPrimary.concat(extra);
const methods = [...new Set(enriched.map(o => o._shippingMethod).filter(Boolean))].sort();
const payload = { orders: enriched, total: enriched.length, shippingMethods: methods };
ordersResultCache = { data: payload, ts: Date.now() };
return payload;
})().finally(() => { ordersFetchInFlight = null; });
}
return ordersFetchInFlight;
}

app.get('/api/orders', async (req, res) => {
try {
const payload = await getCurrentOrdersPayload();
res.json(payload);
} catch(e) {
console.error('API error:', e.message);
res.status(500).json({ error: e.message });
}
});

// Gericht 1 order opzoeken op gescande pakbon-barcode (PS000...<id>) of
// ordernummer (ORD81234 / 81234) - voor het "Afgehaald"-tabblad (25-09-2026).
// Nodig omdat een afhaal-order na het printen van de pakbon automatisch op
// "Klaar om opgehaald te worden" (isReadyForPickup) wordt gezet: Lightspeed
// verplaatst 'm dan naar status "Ready for pickup", die NIET in fetchOrders()
// zit (alleen awaiting_shipment/awaiting_pickup). Precies de orders die aan
// de balie gescand worden, stonden dus nooit in de lijst -> "Geen order
// gevonden", zowel bij scannen als bij intypen van het ordernummer.
// Altijd vers bij Lightspeed opgehaald (geen orderDetailCache), zodat een al
// afgehaalde/verzonden order ook als zodanig herkend wordt.
app.get('/api/orders/lookup/:code', async (req, res) => {
try {
const raw = String(req.params.code || '').trim().toUpperCase();
let id = null;
let expectNumber = null; // bij intypen ordernummer: controle dat de gevonden order dat nummer ook echt heeft
const ps = raw.match(/^PS0*(\d+)$/);
if (ps) {
id = ps[1];
} else {
const bare = bareOrderNumberKey(raw).replace(/\D/g, '');
if (!bare) return res.status(400).json({ error: 'Ongeldige code' });
expectNumber = bare.replace(/^0+/, '');
id = orderIdMapStore[bare] || orderIdMapStore[bare.replace(/^0+/, '')] || null;
// Onbekend ordernummer: als laatste poging de code als order-id proberen.
if (!id) id = bare;
}
let order;
try {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + id + '.json', { headers: apiHeaders() });
order = r.data && r.data.order;
} catch(e) {
if (e.response && e.response.status === 404) return res.status(404).json({ error: 'Order niet gevonden' });
throw e;
}
if (!order) return res.status(404).json({ error: 'Order niet gevonden' });
if (expectNumber && String(order.id) !== expectNumber && bareOrderNumberKey(order.number).replace(/^0+/, '') !== expectNumber) {
return res.status(404).json({ error: 'Order niet gevonden' });
}
const [enriched] = await enrichOrders([order]);
res.json({ order: enriched });
} catch(e) {
console.error('order lookup error:', e.message);
res.status(500).json({ error: e.message });
}
});

app.get('/api/orders/:id/products', async (req, res) => {
try {
// Hergebruikt dezelfde cache/aanroep als enrichOrders() (zie
// fetchOrderProductsRaw hierboven) i.p.v. een eigen ongecachte
// Lightspeed-aanroep - zie uitleg bij orderProductsRawCache.
const products = await fetchOrderProductsRaw(req.params.id);
if (products === null) return res.status(503).json({ error: 'Lightspeed rate limit - probeer over een paar seconden opnieuw' });
res.json({ products });
} catch(e) {
console.error('order products error:', e.message);
res.status(500).json({ error: e.message });
}
});

app.post('/api/print-status', (req, res) => {
const { orderNumbers, status } = req.body || {};
if (!Array.isArray(orderNumbers) || !status) return res.status(400).json({ error: 'orderNumbers en status verplicht' });
orderNumbers.forEach(n => {
const key = bareOrderNumberKey(n);
const current = printStatusStore[key] || 'geen';
if (status === 'pakbon' && current === 'beide') return;
printStatusStore[key] = status;
});
savePrintStatus(printStatusStore);
res.json({ ok: true, printStatus: printStatusStore });
});

app.post('/api/order-status', (req, res) => {
const { orderNumbers, status } = req.body || {};
// Dit is puur een lokale statuswissel in deze app - er wordt nooit iets bij
// Lightspeed of de vervoerder aangepast of verwijderd.
// "genegeerd" bestaat hier bewust niet meer bij: die functie (bestellingen
// lokaal verbergen/terugzetten via een eigen tabblad) is op verzoek van
// Pieter (19-09-2026) vervangen door de "Afgehaald"-scanfunctie - zie
// migrateGenegeerdStatusToInkomend() hierboven voor het opruimen van nog
// bestaande 'genegeerd'-orders van vóór deze wijziging.
const allowedStatuses = ['inkomend', 'label', 'verzonden', 'geannuleerd'];
if (!Array.isArray(orderNumbers) || !allowedStatuses.includes(status)) return res.status(400).json({ error: 'orderNumbers en een geldige status (inkomend, label, verzonden, geannuleerd) zijn verplicht' });
const nowIso = new Date().toISOString();
orderNumbers.forEach(n => {
const key = bareOrderNumberKey(n);
orderStatusStore[key] = status;
// Annuleringsmoment vastleggen (zie geannuleerdAtStore hierboven) zodat
// ook handmatig geannuleerde orders na 30 dagen definitief opgeruimd
// kunnen worden - niet alleen orders die via de Trunkrs-annuleerknop
// geannuleerd zijn.
if (status === 'geannuleerd') geannuleerdAtStore[key] = nowIso;
// Zie verzondenAtStore hierboven - nodig zodat ook HANDMATIG op "verzonden"
// gezette orders (zonder Trunkrs-label) na 14 dagen kunnen afvallen.
if (status === 'verzonden') verzondenAtStore[key] = nowIso;
});
saveOrderStatus(orderStatusStore);
if (status === 'geannuleerd') saveGeannuleerdAt(geannuleerdAtStore);
if (status === 'verzonden') saveVerzondenAt(verzondenAtStore);
res.json({ ok: true, orderStatus: orderStatusStore });
});

// "Bewerk order" (potlood-icoon, Inkomend-tabblad): verzendmethode + adres
// lokaal corrigeren zonder dit ooit naar Lightspeed terug te schrijven (op
// verzoek van Pieter, 2026-09-10 - zie ook applyOrderOverride() hierboven).
app.post('/api/order-overrides/:ordNummer', (req, res) => {
const key = bareOrderNumberKey(req.params.ordNummer);
if (!key) return res.status(400).json({ error: 'ordNummer verplicht' });
const { name, street, number, extension, zipcode, city, countryCode, shippingMethod, carrier, frozen } = req.body || {};
const override = {};
if (name) override.name = String(name).trim();
if (street) override.street = String(street).trim();
if (number) override.number = String(number).trim();
if (extension !== undefined) override.extension = String(extension).trim();
if (zipcode) override.zipcode = String(zipcode).trim();
if (city) override.city = String(city).trim();
if (countryCode) override.countryCode = String(countryCode).trim().toUpperCase();
if (shippingMethod) override.shippingMethod = String(shippingMethod).trim();
// "Automatisch" (lege waarde) slaat bewust geen verzender op - dat is geen
// foutieve invoer maar de expliciete keuze om terug te vallen op de
// bestaande tekst-gebaseerde detectie (zie resolveCarrierKey() in
// index.html). ALLOWED_CARRIERS = alleen vervoerders die de app al kent.
const ALLOWED_CARRIERS = ['trunkrs', 'postnl', 'chillbill'];
if (carrier && ALLOWED_CARRIERS.includes(String(carrier).toLowerCase())) override.carrier = String(carrier).toLowerCase();
// "frozen" komt van een vinkje (altijd true/false, geen "geen keuze"), dus
// hier op type checken i.p.v. op truthy-heid - anders zou "niet frozen"
// (false) ten onrechte als "niet meegegeven" behandeld worden.
if (typeof frozen === 'boolean') override.frozen = frozen;
if (!Object.keys(override).length) return res.status(400).json({ error: 'Geen velden om op te slaan' });
override.updatedAt = new Date().toISOString();
orderOverridesStore[key] = override;
saveOrderOverrides(orderOverridesStore);
ordersResultCache = { data: null, ts: 0 };
res.json({ ok: true, override: orderOverridesStore[key] });
});

// Herstelt een order weer naar de originele Lightspeed-gegevens (verwijdert
// de lokale override).
app.delete('/api/order-overrides/:ordNummer', (req, res) => {
const key = bareOrderNumberKey(req.params.ordNummer);
delete orderOverridesStore[key];
saveOrderOverrides(orderOverridesStore);
ordersResultCache = { data: null, ts: 0 };
res.json({ ok: true });
});

app.post('/api/mark-ready-pickup', async (req, res) => {
const { orderIds } = req.body || {};
if (!Array.isArray(orderIds) || !orderIds.length) return res.status(400).json({ error: 'orderIds verplicht' });
const results = [];
for (const id of orderIds) {
try {
const check = await axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + id + '.json', { headers: apiHeaders() });
const already = check.data.order && check.data.order.isReadyForPickup;
if (already) { results.push({ id, skipped: true }); continue; }
// Status bijwerken naar "Klaar om opgehaald te worden" (verstuurt zelf geen mail)
await axios.put('https://api.webshopapp.com/' + SHOP + '/orders/' + id + '.json', { order: { isReadyForPickup: true } }, { headers: apiHeaders() });
// De juiste "klaar om op te halen" mail versturen via het shipment-niveau veld
const shipRes = await axios.get('https://api.webshopapp.com/' + SHOP + '/shipments.json', { headers: apiHeaders(), params: { order: id } });
const shipment = shipRes.data.shipments && shipRes.data.shipments[0];
if (shipment) {
await axios.put('https://api.webshopapp.com/' + SHOP + '/shipments/' + shipment.id + '.json', { shipment: { doNotifyReadyForPickup: true } }, { headers: apiHeaders() });
}
results.push({ id, ok: true });
} catch(e) {
console.error('mark-ready-pickup error for order ' + id + ':', e.message);
results.push({ id, ok: false, error: e.message });
}
}
res.json({ results });
});

// Beste-poging, zelfde patroon als syncTrunkrsToLightspeed hieronder, maar dan
// voor vervoerders zonder eigen carrier-API-koppeling (Chill-Bill/DAGBEZORGING):
// op het moment dat de Verzendinformatie-export voor zulke orders wordt
// gegenereerd, zet dit de Lightspeed-shipment toch op "shipped" - net als bij
// het aanmaken van een Trunkrs-label. Geen trackingCode: die heeft Chill-Bill
// niet. Mag per order falen zonder de andere orders in de batch te blokkeren.
// Sinds 19-09-2026 ook de aanroep achter het "Afgehaald"-tabblad (scannen van
// een afhaal-order aan de balie markeert 'm hiermee als verzonden in
// Lightspeed) - altijd met precies 1 orderId in die aanroep.
app.post('/api/orders/mark-shipped', async (req, res) => {
const { orderIds } = req.body || {};
if (!Array.isArray(orderIds) || !orderIds.length) return res.status(400).json({ error: 'orderIds verplicht' });
const results = [];
for (const id of orderIds) {
try {
const shipRes = await axios.get('https://api.webshopapp.com/' + SHOP + '/shipments.json', { headers: apiHeaders(), params: { order: id } });
const shipment = shipRes.data.shipments && shipRes.data.shipments[0];
if (!shipment) { results.push({ id, ok: false, error: 'geen shipment gevonden voor order ' + id }); continue; }
await axios.put('https://api.webshopapp.com/' + SHOP + '/shipments/' + shipment.id + '.json', { shipment: { status: 'shipped' } }, { headers: apiHeaders() });
results.push({ id, ok: true });
} catch(e) {
console.error('mark-shipped error for order ' + id + ':', e.response ? JSON.stringify(e.response.data) : e.message);
results.push({ id, ok: false, error: e.message });
}
}
res.json({ results });
});

// Zie afgehaaldStore hierboven. Puur lokale boekhouding (geen Lightspeed-
// aanroep hier) - wordt door de client meteen NA een geslaagde
// /api/orders/mark-shipped-aanroep vanuit het Afgehaald-tabblad aangeroepen,
// met de order-gegevens die de client op dat moment toch al in handen heeft
// (zodat hier geen aparte Lightspeed-fetch nodig is).
app.post('/api/afgehaald/mark', (req, res) => {
  const { orderNumber, klant, shippingMethod, email } = req.body || {};
  if (!orderNumber) return res.status(400).json({ error: 'orderNumber verplicht' });
  const key = bareOrderNumberKey(orderNumber);
  afgehaaldStore[key] = {
    ordNummer: String(orderNumber),
    klant: klant || '',
    shippingMethod: shippingMethod || '',
    email: email || '',
    afgehaaldAt: new Date().toISOString()
  };
  saveAfgehaald(afgehaaldStore);
  res.json({ ok: true });
});

// Geeft alle bijgehouden afgehaald-momentopnames terug (zie afgehaaldStore
// hierboven) - het filteren op "vandaag" gebeurt bewust client-side (op basis
// van de lokale dag van de medewerker achter de balie), niet hier op basis
// van de servertijd, om verrassingen rond middernacht te voorkomen.
app.get('/api/afgehaald/lijst', (req, res) => {
  const items = Object.values(afgehaaldStore).sort(function(a, b) {
    return (b.afgehaaldAt || '').localeCompare(a.afgehaaldAt || '');
  });
  res.json({ items: items });
});

// Beste-poging: schrijft trunkrsNr/tracking terug naar de Lightspeed-order
// (zichtbaar bij "Verzending" in de Back Office) en zet de shipment op
// "verzonden". De exacte veldnamen (status/trackingCode) zijn nog niet
// empirisch bevestigd tegen de echte Lightspeed-API (zie project-notities) —
// dit mag dus falen zonder de labelaanmaak zelf te laten mislukken; de
// aanroeper krijgt lightspeedSync:false + de foutmelding terug om dit zelf
// te kunnen controleren/corrigeren.
async function syncTrunkrsToLightspeed(orderId, trunkrsNr) {
try {
const shipRes = await axios.get('https://api.webshopapp.com/' + SHOP + '/shipments.json', { headers: apiHeaders(), params: { order: orderId } });
const shipment = shipRes.data.shipments && shipRes.data.shipments[0];
if (!shipment) return { ok: false, error: 'geen shipment gevonden voor order ' + orderId };
await axios.put('https://api.webshopapp.com/' + SHOP + '/shipments/' + shipment.id + '.json', {
shipment: { status: 'shipped', trackingCode: String(trunkrsNr) }
}, { headers: apiHeaders() });
return { ok: true };
} catch(e) {
console.error('syncTrunkrsToLightspeed error for order ' + orderId + ':', e.response ? JSON.stringify(e.response.data) : e.message);
return { ok: false, error: e.message };
}
}

// Orders waarvoor DEZE instantie op dit moment al een Trunkrs-label aan het
// aanmaken is (tussen het ontvangen van de aanvraag en het wegschrijven naar
// trunkrsLabelsStore). Nodig naast de bestaande idempotentie-check hieronder:
// die check leest/schrijft trunkrsLabelsStore, maar schrijft pas NA de trage
// aanroep naar Trunkrs zelf (vaak enkele honderden ms) - twee aanvragen voor
// dezelfde order die vlak na elkaar binnenkomen (dubbele scan in Pack & Go
// omdat de eerste scan geen zichtbare feedback leek te geven, een dubbelklik,
// of een netwerk-retry) lezen dan allebei nog een "nog geen label"-store en
// komen er dus allebei doorheen - precies wat er gebeurde met ORD82323
// (2026-10-14, 2 echte Trunkrs-zendingen aangemaakt, 420678591 + 420678593,
// waarvan de tweede de eerste in trunkrsLabelsStore overschreef zodat er
// maar 1 zichtbaar was in "Gecreëerde labels"). Deze lock sluit dat gat:
// sleutelt op orderId (synchroon bekend, geen Lightspeed-aanroep nodig) en
// wijst een tweede, overlappende aanvraag voor dezelfde order direct af
// i.p.v. ook bij Trunkrs aan te kloppen.
const labelCreationInFlight = new Set();

app.post('/api/trunkrs/label', async (req, res) => {
if (!TRUNKRS_API_KEY) return res.status(503).json({ error: 'TRUNKRS_API_KEY is niet ingesteld (Railway env var).' });
const { orderId, serviceOverride } = req.body || {};
if (!orderId) return res.status(400).json({ error: 'orderId verplicht' });
const inFlightKey = String(orderId);
if (labelCreationInFlight.has(inFlightKey)) {
return res.status(409).json({ error: 'Voor deze order wordt al een Trunkrs-label aangemaakt (dubbele aanvraag, bv. 2x gescand vlak na elkaar) - wacht het resultaat van de eerste aanvraag af in plaats van opnieuw te scannen.' });
}
labelCreationInFlight.add(inFlightKey);
try {
// Order + producten tegelijk opvragen i.p.v. na elkaar (was tot
// 2026-10-26 2 losse, na elkaar afgewachte Lightspeed-aanroepen - zie de
// toelichting bij SYNC_RESPONSE_BUDGET_MS hieronder voor de aanleiding).
// Kost in het zeldzame geval dat de carrier-check hieronder alsnog
// blokkeert 1 nutteloze producten-aanroep, maar dat ruim goedgemaakt door
// de tijd die dit scheelt op het normale (succesvolle) pad.
const [orderRes, productsRes] = await Promise.all([
axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + orderId + '.json', { headers: apiHeaders() }),
axios.get('https://api.webshopapp.com/' + SHOP + '/orders/' + orderId + '/products.json', { headers: apiHeaders() })
]);
let order = orderRes.data.order;
if (!order) return res.status(404).json({ error: 'Order niet gevonden' });
// Past een eventuele lokale correctie (potlood-icoon, Inkomend-tabblad) toe
// zodat een fout adres/verzendmethode ook daadwerkelijk in het bij Trunkrs
// aangemaakte label terechtkomt - zie applyOrderOverride() hierboven.
order = applyOrderOverride(order);

// Blokkeert het aanmaken van een Trunkrs-label voor een order die helemaal
// geen Trunkrs-zending is. Tot 19-09-2026 werd hier voor ELKE order die
// gescand/aangeboden werd een Trunkrs-label aangemaakt, ook als de
// verzendmethode eigenlijk Chill-Bill, PostNL of Afhalen was (gemeld door
// Pieter) - voor die vervoerders bestaat nog geen eigen koppeling, dus dit
// blokkeert het voorlopig hard i.p.v. per ongeluk een onterechte Trunkrs-
// zending te boeken. Een expliciete vervoerder-correctie via "Bewerk order"
// (_carrierOverride, potlood-icoon) gaat hier altijd voor en kan dit dus
// bewust overrulen als een order toch echt via Trunkrs moet.
const shipInfoForLabel = deriveShippingMethodAndPickup(order);
const carrierKeyForLabel = resolveCarrierKeyServer(order, shipInfoForLabel.shippingMethod, shipInfoForLabel.isPickup);
if (carrierKeyForLabel !== 'trunkrs') {
return res.status(409).json({
error: 'Verzendmethode "' + shipInfoForLabel.shippingMethod + '" is geen Trunkrs-zending (herkend als: ' + carrierKeyForLabel + '). Trunkrs-label wordt niet aangemaakt. Gebruik "Bewerk order" om de vervoerder handmatig te corrigeren als dit toch via Trunkrs moet.',
carrierKey: carrierKeyForLabel,
shippingMethod: shipInfoForLabel.shippingMethod
});
}

// Eigen idempotentie-check, VOORDAT we Trunkrs uberhaupt aanroepen: als we
// voor deze order al eerder succesvol een label hebben aangemaakt (staat in
// trunkrsLabelsStore), geef die gewoon terug i.p.v. opnieuw bij Trunkrs aan
// te kloppen. Nodig geworden na een geval (ORD80535, 2026-08-31) waarbij
// Trunkrs's eigen "barcode already existing"-check afging op een referentie
// die nergens in het Trunkrs-portaal terug te vinden was (dus kennelijk niet
// betrouwbaar is als bescherming tegen dubbel aanmaken) - zie ook de nieuwe
// unieke suffix in buildTrunkrsShipmentPayload() hieronder. Zo blijven we
// zelf in controle over "is dit al aangemaakt?" i.p.v. te vertrouwen op een
// check aan Trunkrs's kant die aantoonbaar kan haperen.
const bestaandOrderKey = bareOrderNumberKey(order.number);
const bestaandLabel = trunkrsLabelsStore[bestaandOrderKey];
if (bestaandLabel && bestaandLabel.trunkrsNr && !bestaandLabel.cancelledAt) {
res.json({
ok: true,
alreadyExisted: true,
orderId: order.id,
trunkrsNr: bestaandLabel.trunkrsNr,
label: bestaandLabel.label,
service: bestaandLabel.service,
autoService: bestaandLabel.autoService,
state: bestaandLabel.state,
weightKg: bestaandLabel.weightKg,
createdAt: bestaandLabel.createdAt,
lightspeedSync: true,
lightspeedSyncError: null
});
return;
}

const products = productsRes.data.orderProducts || productsRes.data.products || [];

const autoService = bepaalTrunkrsService(products);
// Prioriteit: (1) expliciete serviceOverride die met DEZE aanvraag is
// meegestuurd (bv. het potloodje in Pack & Go, per-scan), (2) een via
// "Bewerk order" opgeslagen "Frozen zending"-vinkje (order._frozenOverride,
// al toegepast door applyOrderOverride() hierboven), (3) de automatische
// inschatting op basis van artikelcodes.
const persistedService = typeof order._frozenOverride === 'boolean'
? (order._frozenOverride ? 'SAME_DAY_FROZEN_FOOD' : 'SAME_DAY')
: null;
const service = (serviceOverride === 'SAME_DAY' || serviceOverride === 'SAME_DAY_FROZEN_FOOD') ? serviceOverride : (persistedService || autoService);
const payload = buildTrunkrsShipmentPayload(order, products, service);

// Juiste Trunkrs-tijdvak voor de gewenste bezorgdatum meesturen (zie
// kiesTrunkrsTijdvak hierboven). Geen passend tijdvak = geen label.
const tijdvak = await kiesTrunkrsTijdvak(order, shipInfoForLabel.shippingMethod);
if (tijdvak.error) {
return res.status(422).json({ error: tijdvak.error, gewensteLevering: tijdvak.gewenst ? formatGewenst(tijdvak.gewenst) : null });
}
if (tijdvak.timeSlotId != null) payload.timeSlotId = tijdvak.timeSlotId;

const trunkrsRes = await axios.post(TRUNKRS_BASE_URL + '/shipments', payload, { headers: trunkrsHeaders() });
const shipment = trunkrsRes.data.data && trunkrsRes.data.data[0] ? trunkrsRes.data.data[0] : trunkrsRes.data.data;

// Kaal sleutelen (zie bareOrderNumberKey) i.p.v. String(order.number): anders
// belandt een order waarvan Lightspeed zelf al een "ORD..."-ordernummer
// teruggeeft ongestript in trunkrsLabelsStore/orderStatusStore, terwijl alle
// andere plekken in deze app die stores juist kaal gesleuteld lezen.
const orderKey = bareOrderNumberKey(order.number);
const nowIso = new Date().toISOString();
trunkrsLabelsStore[orderKey] = {
orderId: order.id,
trunkrsNr: shipment.trunkrsNr,
label: shipment.label,
service: service,
autoService: autoService,
serviceOverride: serviceOverride || null,
state: shipment.state,
// Het gewicht dat we daadwerkelijk naar Trunkrs hebben gestuurd (zie
// buildTrunkrsShipmentPayload) - los opgeslagen zodat het ook later nog
// getoond kan worden (labeldetails), niet alleen ten tijde van aanmaken.
weightKg: payload.parcel[0].weight.value,
// Gewenste bezorgdatum (uit de verzendmethode) + het tijdvak dat we
// daadwerkelijk bij Trunkrs hebben geboekt - voor latere controle.
gewensteLevering: tijdvak.gewenst ? formatGewenst(tijdvak.gewenst) : null,
timeSlotId: payload.timeSlotId != null ? payload.timeSlotId : null,
timeSlot: shipment.timeSlot || (tijdvak.slot ? { id: tijdvak.slot.id, cutOffTime: tijdvak.slot.cutOffTime, deliveryWindow: tijdvak.slot.deliveryWindow } : null),
printedBy: null,
printedAt: null,
cancelledAt: null,
createdAt: nowIso
};
saveTrunkrsLabels(trunkrsLabelsStore);

// Lokaal automatisch verplaatsen naar "Labels aangemaakt"
orderStatusStore[orderKey] = 'label';
saveOrderStatus(orderStatusStore);

// Was hiervoor altijd volledig afgewacht (await) - 2 extra, na elkaar
// uitgevoerde Lightspeed-aanroepen (GET shipments + PUT shipment) terwijl
// het Trunkrs-label zelf allang klaar is. Dat was altijd al traag (dit is
// geen nieuwe aanroep), maar werd pas voor Pieter merkbaar nadat PR #74
// (14-10-2026, dubbele-scan-race-fix) de automatische labelaanmaak in
// Pack & Go van "fire-and-forget" naar "await" veranderde - de operator
// wacht nu écht op deze hele keten i.p.v. dat de UI al verderging terwijl
// dit op de achtergrond nog liep. Daarom hier een tijdsbudget: ronden de
// 2 Lightspeed-aanroepen binnen SYNC_RESPONSE_BUDGET_MS af, dan gaat het
// echte resultaat (incl. eventuele foutmelding) gewoon mee in de respons
// zoals voorheen; duurt het langer, dan antwoordt deze route alvast en
// loopt de sync op de achtergrond door (met een foutmelding in de
// serverlog als die alsnog mislukt) - de operator hoeft daar niet meer op
// te wachten.
const SYNC_RESPONSE_BUDGET_MS = 2000;
let syncSettledInTime = false;
const syncPromise = syncTrunkrsToLightspeed(orderId, shipment.trunkrsNr).then(function(r) { syncSettledInTime = true; return r; });
const lightspeedSync = await Promise.race([
syncPromise,
new Promise(function(resolve) { setTimeout(function() { resolve({ ok: true, pending: true }); }, SYNC_RESPONSE_BUDGET_MS); })
]);
if (!syncSettledInTime) {
syncPromise.then(function(r) {
if (!r.ok) console.error('syncTrunkrsToLightspeed (op de achtergrond, na time-out) mislukt voor order ' + orderId + ':', r.error);
});
}

res.json({
ok: true,
orderId: order.id,
trunkrsNr: shipment.trunkrsNr,
label: shipment.label,
service: service,
autoService: autoService,
state: shipment.state,
weightKg: trunkrsLabelsStore[orderKey].weightKg,
gewensteLevering: trunkrsLabelsStore[orderKey].gewensteLevering,
timeSlotId: trunkrsLabelsStore[orderKey].timeSlotId,
timeSlot: trunkrsLabelsStore[orderKey].timeSlot,
createdAt: nowIso,
lightspeedSync: lightspeedSync.ok,
lightspeedSyncError: lightspeedSync.ok ? null : lightspeedSync.error
});
} catch(e) {
const detail = e.response ? JSON.stringify(e.response.data) : e.message;
console.error('trunkrs/label error for order ' + orderId + ':', detail);
res.status(500).json({ error: 'Trunkrs-label aanmaken mislukt: ' + detail });
} finally {
labelCreationInFlight.delete(inFlightKey);
}
});

app.get('/api/trunkrs/labels', (req, res) => {
res.json({ labels: trunkrsLabelsStore });
});

// Trunkrs levert label.pdf/label.zpl in de praktijk altijd als een https-URL
// naar hun eigen API (bv. https://api.trunkrs.nl/api/v2/shipments/.../label),
// die zelf weer met onze x-api-key beveiligd is. Een browser die zo'n URL
// rechtstreeks opent (window.open) stuurt die header niet mee en krijgt dus
// "Unauthorized" terug (ontdekt door Pieter bij het printen van ORD80535,
// 2026-08-31 - de eerste keer dat een echt Trunkrs-label ook echt geopend
// werd, i.p.v. alleen aangemaakt). Deze route haalt het bestand daarom
// server-side op (mét de API-key) en stuurt het door naar de browser.
async function fetchTrunkrsLabelBuffer(url) {
const r = await axios.get(url, { headers: trunkrsHeaders(), responseType: 'arraybuffer' });
return Buffer.from(r.data);
}

// Trunkrs levert het verzendlabel-PDF liggend aan (breder dan hoog, ca.
// 160x105mm), terwijl de Zebra-printers op de inpakstations al langer op
// staand etiketformaat staan ingesteld (nodig voor Sendcloud, dat wél
// staande labels levert - Pieter wil de printerinstellingen bewust niet
// aanpassen, dat zou Sendcloud juist weer breken). Zonder correctie wordt
// het liggende Trunkrs-PDF "noscale" op een staand canvas geplaatst en komt
// het gedraaid/afgesneden uit de printer (ontdekt 13-09-2026, foto van een
// fysiek label bevestigde het patroon 1-op-1 met een testrotatie van
// precies dit PDF). Draait hier daarom zelf 270° (tegen de klok in) zodat
// het label past op het al bestaande, ongewijzigde staande printerprofiel -
// zelfde aanpak als bij de printerdriver-omschakeling in PR #44: het
// probleem in software oplossen i.p.v. per-printer instellingen aanpassen.
// Raakt alleen de automatische print-agent-route hieronder; het handmatig
// bekijken/downloaden van een label (/api/trunkrs/label-file) blijft het
// PDF ongewijzigd tonen zoals Trunkrs het aanlevert.
async function rotateLandscapeLabelPdf(buffer) {
const pdfDoc = await PDFDocument.load(buffer);
const page = pdfDoc.getPage(0);
const { width, height } = page.getSize();
if (width <= height) return buffer;
// Alleen opnieuw serialiseren (pdfDoc.save(), niet gratis) als er ook echt
// iets gedraaid is - scheelt die stap in het (in de praktijk nooit
// voorkomende, maar voor de snelheid geen enkele reden om 'm dan alsnog te
// doen) geval dat Trunkrs ooit al staand aanlevert.
page.setRotation(degrees(270));
return Buffer.from(await pdfDoc.save());
}

// --- Pakbon-PDF-rendering (voor direct/silent printen naar de pakbonprinter) --
// Rendert de door de browser-client opgebouwde pakbon-HTML (dezelfde HTML
// die tot 2026-08-31 alleen via window.print() gebruikt werd) server-side
// naar echte PDF-bytes met puppeteer - dat is een echte (headless) Chromium,
// dus de al bestaande layout/CSS/barcode (JsBarcode) werkt hier ongewijzigd,
// zonder dat de pakbon-opmaak ergens opnieuw nagebouwd hoeft te worden.
// 1 gedeelde browserinstantie wordt hergebruikt over meerdere aanroepen heen
// (opstarten van Chromium kost ruim 1 seconde, dat wil je niet per pakbon
// opnieuw doen); alleen de pagina zelf wordt per aanroep geopend/gesloten.
// Op Railway installeert nixpacks.toml een kant-en-klare Chromium via Nix
// (zie dat bestand) i.p.v. dat Puppeteer die zelf downloadt bij npm install -
// dat scheelde flink in deploytijd. Deze functie zoekt die Chromium op via
// "which chromium"; lukt dat niet (bv. lokaal op een Mac/Windows-pc, waar
// nixpacks.toml niet van toepassing is), dan valt Puppeteer terug op zijn
// eigen gedownloade Chromium zoals voorheen - lokaal ontwikkelen verandert
// dus niet.
function resolvePuppeteerExecutablePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  try {
    const path = require('child_process').execSync('which chromium', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return path || undefined;
  } catch (e) {
    return undefined;
  }
}
let puppeteerBrowserPromise = null;
function getPuppeteerBrowser() {
  if (!puppeteerBrowserPromise) {
    const puppeteer = require('puppeteer');
    puppeteerBrowserPromise = puppeteer.launch({
      headless: 'new',
      executablePath: resolvePuppeteerExecutablePath(),
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    }).catch(function(e) { puppeteerBrowserPromise = null; throw e; });
  }
  return puppeteerBrowserPromise;
}
async function renderHtmlToPdf(html) {
  const browser = await getPuppeteerBrowser();
  const page = await browser.newPage();
  try {
    // networkidle0: de pakbon-HTML laadt JsBarcode via een <script src>
    // (CDN) om de barcode te tekenen - wachten tot dat script binnen is en
    // heeft kunnen draaien, anders is de barcode leeg op de PDF.
    // 60s i.p.v. 20s: bij een grote selectie (veel pakbonnen in 1 PDF) kost
    // het renderen van alle pagina's/logo's meer tijd dan bij 1 pakbon.
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 60000 });
    // Puppeteer v22+ geeft hier een Uint8Array terug i.p.v. een echte Node
    // Buffer - .toString('base64') daarop negeert de encoding stilzwijgend en
    // levert een kommagescheiden lijst getallen op i.p.v. base64 (gevonden
    // tijdens het lokaal testen van de pakbon-PDF-route, 2026-08-31). Expliciet
    // naar Buffer wrappen voorkomt dat.
    const bytes = await page.pdf({ printBackground: true, preferCSSPageSize: true });
    return Buffer.from(bytes);
  } finally {
    await page.close().catch(function(){});
  }
}

app.get('/api/trunkrs/label-file/:orderNumber', async (req, res) => {
const key = bareOrderNumberKey(req.params.orderNumber);
const tl = key && trunkrsLabelsStore[key];
if (!tl || !tl.label) return res.status(404).json({ error: 'Geen label bekend voor deze order.' });
const format = req.query.format === 'zpl' ? 'zpl' : 'pdf';
const src = format === 'zpl' ? tl.label.zpl : tl.label.pdf;
if (!src) return res.status(404).json({ error: 'Geen ' + format.toUpperCase() + '-data bekend voor dit label.' });
try {
if (/^https?:/i.test(src)) {
const buf = await fetchTrunkrsLabelBuffer(src);
res.set('Content-Type', format === 'zpl' ? 'text/plain; charset=utf-8' : 'application/pdf');
return res.send(buf);
}
// Testdata-fallback (mock-Trunkrs/lokale tests leveren soms al kant-en-
// klare data zonder tussenliggende URL): een data:-URI voor pdf, of kale
// ZPL-tekst - beide direct doorsturen, geen extra ophaalstap nodig.
if (format === 'pdf' && /^data:/i.test(src)) {
const b64 = src.split(',')[1] || '';
res.set('Content-Type', 'application/pdf');
return res.send(Buffer.from(b64, 'base64'));
}
res.set('Content-Type', 'text/plain; charset=utf-8');
return res.send(src);
} catch (e) {
const detail = e.response ? JSON.stringify(e.response.data) : e.message;
console.error('label-file proxy error voor order ' + key + ':', detail);
res.status(502).json({ error: 'Label ophalen bij Trunkrs mislukt: ' + detail });
}
});

// --- Instellingenpaneel: inpakstations beheren (Afdrukopties) ------------
// Zit achter dezelfde HTTP Basic Auth als de rest van het instellingenpaneel
// (packgo-medewerkers hierboven volgt hetzelfde patroon).
app.get('/api/settings/print-stations', (req, res) => {
  const stations = Object.keys(printStationsStore).sort(function(a, b) {
    return (printStationsStore[a].naam || '').localeCompare(printStationsStore[b].naam || '');
  }).map(function(id) {
    const s = printStationsStore[id];
    // Token bewust niet meegeven in de lijst - alleen relevant voor de
    // print-agent zelf, die zit in het gegenereerde scriptje (zie
    // agent-script-route hieronder).
    return {
      id: s.id,
      naam: s.naam,
      label: s.label,
      pakbon: s.pakbon,
      detectedPrinters: s.detectedPrinters || [],
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt || null
    };
  });
  res.json({ stations: stations });
});

// Sinds 12-09-2026 wordt hier bewust geen printer-IP/poort meer opgeslagen.
// We stuurden voorheen kale printertaal (ZPL) rechtstreeks over een TCP-
// socket naar het IP van de printer - dat werkt alleen als de printer die
// exacte taal ook spreekt (Zebra: ZPL). Op mini inpak bleek de Intermec PM43
// een andere printertaal (Fingerprint/IPL) te spreken: de bytes kwamen aan,
// de verbinding sloot netjes, maar er kwam niets uit - weer een ander,
// printermerk-specifiek probleem boven op de eerdere ZPL/base64-bugs. Op
// verzoek van Pieter (die hier terecht op wees dat Sendcloud ook geen
// per-merk-uitzonderingen heeft) printen we nu altijd op dezelfde, merk-
// onafhankelijke manier: het document als PDF stil afdrukken via de
// Windows-printerdriver (met SumatraPDF, zie buildPrintAgentScript) - die
// driver (Zebra's eigen driver, Intermec's eigen driver, of welk merk dan
// ook) zet een gewone PDF zelf om naar wat die printer nodig heeft. Daarom
// volstaat hier de Windows-printernaam (zoals Get-Printer 'm kent) i.p.v.
// IP+poort.
function parsePrinterConfig(input, fallbackFormaat) {
  const c = input || {};
  const printerNaam = c.printerNaam != null ? String(c.printerNaam).trim() : '';
  return {
    printerNaam: printerNaam,
    formaat: c.formaat ? String(c.formaat) : fallbackFormaat,
    previewFirst: c.previewFirst !== false
  };
}

app.post('/api/settings/print-stations', (req, res) => {
  const { naam, printerNaam } = req.body || {};
  const naamTrimmed = naam != null ? String(naam).trim() : '';
  const printerNaamTrimmed = printerNaam != null ? String(printerNaam).trim() : '';
  if (!naamTrimmed || !printerNaamTrimmed) return res.status(400).json({ error: 'Naam en Windows-printernaam (voor labels) zijn verplicht.' });
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('hex');
  printStationsStore[id] = {
    id: id,
    naam: naamTrimmed,
    token: token,
    createdAt: new Date().toISOString(),
    lastSeenAt: null,
    label: { printerNaam: printerNaamTrimmed, formaat: 'A6', previewFirst: true },
    // Pakbonprinter is bewust leeg bij aanmaken - Pieter vult 'm apart in via
    // de Afdrukopties-instellingen (of kiest 'm uit de door de print-agent
    // gedetecteerde Windows-printers), zodra de print-agent op deze pc draait.
    pakbon: { printerNaam: '', formaat: 'A4', previewFirst: true },
    detectedPrinters: []
  };
  savePrintStations(printStationsStore);
  res.json({ ok: true, id: id, naam: naamTrimmed, label: printStationsStore[id].label, pakbon: printStationsStore[id].pakbon });
});

// Werkt de label- en/of pakbon-printerconfiguratie van 1 station bij (naam,
// Windows-printernaam, formaat, preview-schakelaar). Overschrijft alleen de
// meegegeven delen - stuur bv. alleen { pakbon: {...} } mee om enkel de
// pakbonprinter aan te passen zonder de labelconfiguratie aan te raken.
app.patch('/api/settings/print-stations/:id', (req, res) => {
  const s = printStationsStore[req.params.id];
  if (!s) return res.status(404).json({ error: 'Station niet gevonden.' });
  const { naam, label, pakbon } = req.body || {};
  if (naam != null && String(naam).trim()) s.naam = String(naam).trim();
  if (label) s.label = parsePrinterConfig(label, 'A6');
  if (pakbon) s.pakbon = parsePrinterConfig(pakbon, 'A4');
  savePrintStations(printStationsStore);
  res.json({ ok: true, id: s.id, naam: s.naam, label: s.label, pakbon: s.pakbon });
});

app.delete('/api/settings/print-stations/:id', (req, res) => {
  const id = req.params.id;
  if (!printStationsStore[id]) return res.status(404).json({ error: 'Station niet gevonden.' });
  delete printStationsStore[id];
  savePrintStations(printStationsStore);
  // Openstaande printjobs voor dit station opruimen - niemand zal ze nog ophalen.
  Object.keys(printJobsStore).forEach(function(jobId) {
    if (printJobsStore[jobId].stationId === id) delete printJobsStore[jobId];
  });
  savePrintJobs(printJobsStore);
  res.json({ ok: true });
});

// Genereert het kleine print-agent-scriptje voor 1 station, met het eigen
// token/printernaam er al in verwerkt - de medewerker hoeft alleen nog maar
// "node print-agent.js" te draaien op die pc. Gebruikt verder alleen Node
// core modules; SumatraPDF (voor het echte, merkonafhankelijke printen, zie
// buildPrintAgentScript) wordt door het scriptje zelf eenmalig gedownload.
// Kan altijd opnieuw gedownload worden (bv. na het wijzigen van de gekozen
// printer) - het token wordt niet ingetrokken bij het downloaden.
app.get('/api/settings/print-stations/:id/agent-script', (req, res) => {
  const s = printStationsStore[req.params.id];
  if (!s) return res.status(404).send('Station niet gevonden.');
  const baseUrl = req.protocol + '://' + req.get('host');
  const script = buildPrintAgentScript({
    baseUrl: baseUrl,
    token: s.token,
    naam: s.naam,
    stationId: s.id,
    labelPrinterNaam: s.label.printerNaam,
    pakbonPrinterNaam: s.pakbon.printerNaam
  });
  const safeNaam = s.naam.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'station';
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="print-agent-' + safeNaam + '.js"');
  res.send(script);
});

// Kleine .bat-starter erbij (op verzoek van Pieter, 2026-08-31): zonder dit
// moest je elke keer zelf Command Prompt openen en "node ...js" intypen, wat
// in de praktijk best omslachtig bleek. Dit bestand mag je gewoon dubbel-
// klikken. Het zoekt zelf naar het print-agent-scriptje in dezelfde map (met
// een wildcard, want Windows plakt bij herhaald downloaden vanzelf "(1)",
// "(2)" etc. achter de bestandsnaam) i.p.v. een vaste naam te verwachten.
app.get('/api/settings/print-stations/:id/agent-launcher.bat', (req, res) => {
  const s = printStationsStore[req.params.id];
  if (!s) return res.status(404).send('Station niet gevonden.');
  const safeNaam = s.naam.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'station';
  const bat = buildPrintAgentLauncherBat({ naam: s.naam, safeNaam: safeNaam });
  res.set('Content-Type', 'application/bat; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="start-print-agent-' + safeNaam + '.bat"');
  res.send(bat);
});

// Eén-bestand-starter (sinds 14-09-2026, op verzoek van Pieter: het twee-
// bestanden-systeem hierboven - los .js-scriptje + los .bat-starter, die
// toevallig in dezelfde map moesten staan - bleek in de praktijk te
// omslachtig/foutgevoelig. Dit .bat-bestand is nu het ENIGE dat gedownload
// hoeft te worden: bij elke start haalt het zelf de laatste versie van het
// scriptje op (via /api/print-agent/self-update, met het eigen ingebakken
// station-token) en bewaart die als vaste bestandsnaam naast zichzelf, dus
// geen wildcards/"(1)"-varianten meer nodig. Voordeel t.o.v. het oude
// systeem: een serverfix of een gewijzigde printerkeuze werkt vanzelf mee
// bij de eerstvolgende (her)start, zonder dat iemand handmatig iets hoeft
// te herdownloaden. Lukt het verversen niet (geen internet/server niet
// bereikbaar), dan valt hij terug op de laatst bekende lokale kopie, zodat
// een tijdelijke storing niet meteen het printen blokkeert.
function buildPrintAgentStartBat(cfg) {
  const scriptBestand = 'print-agent-' + cfg.safeNaam + '.js';
  return [
    '@echo off',
    'cd /d "%~dp0"',
    'echo Print-agent voor station "' + cfg.naam + '" wordt gestart...',
    'echo Scriptje wordt eerst ververst...',
    'curl -fsS -H "Authorization: Bearer ' + cfg.token + '" "' + cfg.baseUrl + '/api/print-agent/self-update" -o "' + scriptBestand + '.new" 2>nul',
    'if %errorlevel%==0 (',
    '  move /y "' + scriptBestand + '.new" "' + scriptBestand + '" >nul',
    ') else (',
    '  del "' + scriptBestand + '.new" 2>nul',
    '  if not exist "' + scriptBestand + '" (',
    '    echo Kon het scriptje niet ophalen ^(geen internet, of de LJ Verzending-server is niet bereikbaar^)',
    '    echo en er is ook nog geen eerder gedownloade versie in deze map. Printen is nu niet mogelijk.',
    '    pause',
    '    exit /b 1',
    '  )',
    '  echo Kon niet verversen ^(geen internet?^) - ga verder met de laatst bekende versie.',
    ')',
    'echo Laat dit venster openstaan zolang je labels/pakbonnen wilt kunnen printen.',
    'echo.',
    'node "' + scriptBestand + '"',
    'pause'
  ].join('\r\n') + '\r\n';
}

// Nieuwe, simpelere manier om de print-agent te starten - zie
// buildPrintAgentStartBat hierboven. Dit is voortaan de enige download die
// nodig is; de oudere agent-script/agent-launcher.bat routes hierboven/
// hieronder blijven bestaan voor wie ze al gebruikt, maar de knop in de
// instellingenpagina wijst naar deze route.
app.get('/api/settings/print-stations/:id/agent-start.bat', (req, res) => {
  const s = printStationsStore[req.params.id];
  if (!s) return res.status(404).send('Station niet gevonden.');
  const baseUrl = req.protocol + '://' + req.get('host');
  const safeNaam = s.naam.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'station';
  const bat = buildPrintAgentStartBat({ baseUrl: baseUrl, token: s.token, naam: s.naam, safeNaam: safeNaam });
  res.set('Content-Type', 'application/bat; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="print-agent-' + safeNaam + '.bat"');
  res.send(bat);
});

function buildPrintAgentLauncherBat(cfg) {
  // \r\n: Windows .bat-bestanden verwachten CRLF-regeleindes.
  //
  // Let op: "for %%f in (...)" (de vorige aanpak) doorloopt bestanden in de
  // volgorde die Windows toevallig teruggeeft - meestal alfabetisch, dus bij
  // een herhaalde download (Windows hangt dan zelf " (1)", " (2)", etc. aan
  // de bestandsnaam) kon dit een VEROUDERDE kopie van het scriptje pakken
  // i.p.v. de nieuwste, bijvoorbeeld nog een kopie van vóór een serverfix.
  // "dir /b /o-d" sorteert i.p.v. daarvan op laatst-gewijzigd-datum (nieuwste
  // eerst), zodat altijd het meest recent gedownloade scriptje gebruikt
  // wordt, ook als er per ongeluk oudere kopieën in dezelfde map staan
  // (gevonden op verzoek van Pieter, 2026-08-31, na een HTTP-301-fout die
  // bleek te komen van een oud scriptje dat de .bat nog steeds oppikte).
  return [
    '@echo off',
    'cd /d "%~dp0"',
    'echo Print-agent voor station "' + cfg.naam + '" wordt gestart...',
    'echo Laat dit venster openstaan zolang je labels wilt kunnen printen.',
    'echo.',
    'set GEVONDEN=0',
    'for /f "delims=" %%f in (\'dir /b /o-d "print-agent-' + cfg.safeNaam + '*.js" 2^>nul\') do (',
    '  set GEVONDEN=1',
    '  node "%%f"',
    '  goto :klaar',
    ')',
    'if %GEVONDEN%==0 echo Kon het print-agent-scriptje (print-agent-' + cfg.safeNaam + '*.js) niet vinden in deze map.',
    ':klaar',
    'pause'
  ].join('\r\n') + '\r\n';
}

function buildPrintAgentScript(cfg) {
  return [
    '// LJ Verzending — print-agent voor station "' + cfg.naam + '"',
    '// Automatisch gegenereerd - draai dit met: node print-agent.js',
    '// Gebruikt alleen Node core modules; SumatraPDF (zie printPdfOnPrinter',
    '// hieronder) wordt bij het eerste label/pakbon automatisch eenmalig',
    '// gedownload, geen handmatige installatie nodig.',
    '//',
    '// Sinds 12-09-2026: printen gaat altijd via de Windows-printerdriver (PDF',
    '// -> SumatraPDF -> gekozen Windows-printernaam), nooit meer via een kale',
    '// TCP-verbinding met printertaal-specifieke bytes (ZPL e.d.) rechtstreeks',
    '// naar een IP-adres. Dat laatste bleek niet merkonafhankelijk: op mini',
    '// inpak sprak de Intermec PM43 gewoon een andere printertaal dan de',
    '// Zebra, dus kwam er - ondanks een geslaagde TCP-verbinding - niets uit.',
    '// Door altijd de Windows-driver te gebruiken (net als bij een gewoon',
    '// "Print"-commando, en zoals Sendcloud dit ook doet) is er precies 1',
    '// codepad voor elk printermerk: de driver zet de PDF zelf om naar wat',
    '// die specifieke printer nodig heeft. Herdownload dit bestand als de',
    '// gekozen printer voor dit station wijzigt.',
    "const http = require('http');",
    "const https = require('https');",
    "const fs = require('fs');",
    "const os = require('os');",
    "const path = require('path');",
    "const { exec, execFile } = require('child_process');",
    '',
    'const BASE_URL = ' + JSON.stringify(cfg.baseUrl) + ';',
    'const TOKEN = ' + JSON.stringify(cfg.token) + ';',
    'const STATION_ID = ' + JSON.stringify(cfg.stationId) + ';',
    'const STATION_NAAM = ' + JSON.stringify(cfg.naam) + ';',
    'const APP_ORIGIN = ' + JSON.stringify(cfg.baseUrl) + ';',
    'const LABEL_PRINTER_NAAM = ' + JSON.stringify(cfg.labelPrinterNaam) + ';',
    'const PAKBON_PRINTER_NAAM = ' + JSON.stringify(cfg.pakbonPrinterNaam) + ';',
    '// 1s i.p.v. 3s sinds 14-09-2026: hoe hoger dit staat, hoe langer het duurt',
    '// tussen scannen en fysiek printen (in het slechtste geval wacht de',
    '// vorige tick nog bijna de volledige POLL_MS voordat een nieuwe',
    '// printopdracht wordt opgehaald). 1x per seconde ophalen per station is',
    '// verwaarloosbaar voor de server, en scheelt tot 2s wachttijd per label.',
    'const POLL_MS = 1000;',
    'const DISCOVER_MS = 60000;',
    'const LOCAL_STATUS_PORT = 9743;',
    '// Sinds 09-10-2026: elke aanvraag naar LJ Verzending krijgt een time-out.',
    '// Zonder time-out kon een aanvraag bij een wegvallende (wifi-)verbinding',
    '// minutenlang blijven hangen, waardoor het ophalen van printjobs na herstel',
    '// van het netwerk nog lang stil bleef liggen.',
    'const REQUEST_TIMEOUT_MS = 15000;',
    '// Zolang de verbinding weg blijft: hoogstens eens per zoveel tijd een',
    '// herinnering, i.p.v. elke seconde dezelfde foutmelding.',
    'const STORING_HERINNERING_MS = 10 * 60 * 1000;',
    '',
    '// Tijdstip voor elke logregel, zodat terug te zien is wanneer iets gebeurde.',
    '(function() {',
    '  function pad(n) { return String(n).padStart(2, "0"); }',
    '  function ts() { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }',
    '  ["log", "error", "warn"].forEach(function(k) {',
    '    const orig = console[k].bind(console);',
    '    console[k] = function() { orig.apply(null, ["[" + ts() + "]"].concat(Array.prototype.slice.call(arguments))); };',
    '  });',
    '})();',
    '',
    '// Verbindingsstatus: bij een storing 1 melding "verbroken", 1 melding',
    '// "hersteld" (met de duur), en tussendoor alleen een herinnering per',
    '// STORING_HERINNERING_MS - i.p.v. honderden identieke regels.',
    'let storingSinds = null;',
    'let laatsteStoringMelding = 0;',
    'let laatsteFoutTekst = "";',
    'function meldVerbindingFout(e) {',
    '  const tekst = (e && e.message) || String(e);',
    '  const nu = Date.now();',
    '  if (storingSinds === null) {',
    '    storingSinds = nu;',
    '    laatsteStoringMelding = nu;',
    '    laatsteFoutTekst = tekst;',
    '    console.error("[print-agent] VERBINDING VERBROKEN met LJ Verzending (" + tekst + ") - controleer het netwerk/internet van deze pc. De print-agent blijft automatisch opnieuw proberen; openstaande printjobs worden na herstel alsnog geprint.");',
    '    return;',
    '  }',
    '  if (tekst !== laatsteFoutTekst || nu - laatsteStoringMelding >= STORING_HERINNERING_MS) {',
    '    laatsteStoringMelding = nu;',
    '    laatsteFoutTekst = tekst;',
    '    console.error("[print-agent] nog steeds geen verbinding (al " + Math.round((nu - storingSinds) / 60000) + " min): " + tekst);',
    '  }',
    '}',
    'function meldVerbindingOk() {',
    '  if (storingSinds === null) return;',
    '  const duurSec = Math.round((Date.now() - storingSinds) / 1000);',
    '  storingSinds = null;',
    '  laatsteFoutTekst = "";',
    '  console.log("[print-agent] VERBINDING HERSTELD na " + (duurSec >= 60 ? Math.round(duurSec / 60) + " min" : duurSec + " s") + ".");',
    '}',
    '',
    'function apiRequest(method, path, body) {',
    '  return new Promise(function(resolve, reject) {',
    '    const url = new URL(path, BASE_URL);',
    '    const lib = url.protocol === "https:" ? https : http;',
    '    const payload = body ? JSON.stringify(body) : null;',
    '    const opts = {',
    '      method: method,',
    '      headers: Object.assign({ Authorization: "Bearer " + TOKEN }, payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})',
    '    };',
    '    const r = lib.request(url, opts, function(res) {',
    '      let data = "";',
    '      res.on("data", function(chunk) { data += chunk; });',
    '      res.on("end", function() {',
    '        if (res.statusCode >= 200 && res.statusCode < 300) {',
    '          try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }',
    '        } else {',
    '          reject(new Error("HTTP " + res.statusCode + ": " + data));',
    '        }',
    '      });',
    '    });',
    '    r.setTimeout(REQUEST_TIMEOUT_MS, function() {',
    '      r.destroy(new Error("geen antwoord binnen " + (REQUEST_TIMEOUT_MS / 1000) + "s (time-out)"));',
    '    });',
    '    r.on("error", reject);',
    '    if (payload) r.write(payload);',
    '    r.end();',
    '  });',
    '}',
    '',
    '// --- SumatraPDF: eenmalig, automatisch downloaden + uitpakken --------',
    '// Vaste versie (i.p.v. een "laatste versie"-link) zodat dit stabiel',
    '// blijft werken en niet op een onaangekondigd moment ander gedrag krijgt.',
    'const SUMATRA_VERSION = "3.6.1";',
    'const SUMATRA_ZIP_URL = "https://www.sumatrapdfreader.org/dl/rel/" + SUMATRA_VERSION + "/SumatraPDF-" + SUMATRA_VERSION + "-64.zip";',
    'const SUMATRA_EXE = path.join(__dirname, "SumatraPDF.exe");',
    'let sumatraReadyPromise = null;',
    '',
    'function downloadFile(url, destPath) {',
    '  return new Promise(function(resolve, reject) {',
    '    const file = fs.createWriteStream(destPath);',
    '    https.get(url, function(res) {',
    '      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {',
    '        file.close();',
    '        fs.unlink(destPath, function() {});',
    '        downloadFile(res.headers.location, destPath).then(resolve, reject);',
    '        return;',
    '      }',
    '      if (res.statusCode !== 200) {',
    '        file.close();',
    '        fs.unlink(destPath, function() {});',
    '        reject(new Error("download mislukt (HTTP " + res.statusCode + ")"));',
    '        return;',
    '      }',
    '      res.pipe(file);',
    '      file.on("finish", function() { file.close(resolve); });',
    '    }).on("error", function(e) {',
    '      fs.unlink(destPath, function() {});',
    '      reject(e);',
    '    });',
    '  });',
    '}',
    '',
    'function psQuote(s) {',
    '  return "\'" + String(s).replace(/\'/g, "\'\'") + "\'";',
    '}',
    '',
    '// Zet zichzelf maar 1x in werking, ook als er meerdere printjobs vlak na',
    '// elkaar binnenkomen terwijl de download nog bezig is (sumatraReadyPromise',
    '// wordt hergebruikt i.p.v. dat elke job een eigen download start).',
    'function ensureSumatraPdf() {',
    '  if (fs.existsSync(SUMATRA_EXE)) return Promise.resolve(SUMATRA_EXE);',
    '  if (sumatraReadyPromise) return sumatraReadyPromise;',
    '  sumatraReadyPromise = (async function() {',
    '    console.log("[print-agent] SumatraPDF (voor stil printen via de Windows-printerdriver) wordt eenmalig gedownload...");',
    '    const zipPath = path.join(__dirname, "sumatra-download.zip");',
    '    await downloadFile(SUMATRA_ZIP_URL, zipPath);',
    '    await new Promise(function(resolve, reject) {',
    '      const psCmd = "Expand-Archive -LiteralPath " + psQuote(zipPath) + " -DestinationPath " + psQuote(__dirname) + " -Force";',
    '      const encoded = Buffer.from(psCmd, "utf16le").toString("base64");',
    '      exec("powershell -NoProfile -NonInteractive -EncodedCommand " + encoded, { timeout: 30000 }, function(err) {',
    '        if (err) { reject(err); return; }',
    '        resolve();',
    '      });',
    '    });',
    '    fs.unlink(zipPath, function() {});',
    '    const gevonden = fs.readdirSync(__dirname).filter(function(f) { return /^SumatraPDF.*\\.exe$/i.test(f); });',
    '    if (!gevonden.length) throw new Error("kon SumatraPDF.exe niet vinden na het uitpakken");',
    '    const uitgepakt = path.join(__dirname, gevonden[0]);',
    '    if (uitgepakt !== SUMATRA_EXE) fs.copyFileSync(uitgepakt, SUMATRA_EXE);',
    '    console.log("[print-agent] SumatraPDF gereed.");',
    '    return SUMATRA_EXE;',
    '  })();',
    '  return sumatraReadyPromise;',
    '}',
    '',
    '// --- Printen: altijd dezelfde weg, ongeacht printermerk -----------------',
    '// pdfBuffer gaat naar een tijdelijk bestand en wordt daarna stil (geen',
    '// vensters, geen printvenster) via SumatraPDF naar de opgegeven Windows-',
    '// printernaam gestuurd - exact dezelfde manier als een normale "Print"-',
    '// opdracht vanuit een programma, alleen dan zonder de dialoogvensters.',
    '// "-print-settings noscale,simplex": het PDF-document (Trunkrs-label of',
    '// onze eigen pakbon) staat al op het juiste formaat, dus niet laten',
    '// schalen. "simplex" erbij sinds 14-09-2026: bij een pakbon-bulkprint',
    '// (na de 25mb-fix in PR #48) staan er nu meerdere pakbonnen als aparte',
    '// pagina\'s in 1 PDF, en dan bleek de printer standaard op dubbelzijdig',
    '// te staan - met 1 pakbon per printopdracht (de situatie hiervoor) viel',
    '// dat nooit op, want dan bleef de achterkant van dat ene vel gewoon leeg.',
    '// Forceert hier per printopdracht enkelzijdig, ongeacht de standaard-',
    '// instelling van de Windows-printerdriver - raakt dus niet de driver zelf.',
    '// Tijdelijke timing-logs (26-10-2026, op verzoek van Pieter: printen van',
    '// een label duurt nu ca. 10s tussen "Label aangemaakt" op het scherm en',
    '// het fysieke label uit de printer, voor beide labelprinters, terwijl dit',
    '// met deze zelfde aanpak (SumatraPDF/Windows-driver, sinds 12-09-2026)',
    '// eerder sneller was - niets in de git-historie van dit scriptje sinds',
    '// toen verklaart dat. Deze logregels splitsen de tijd die printPdfOnPrinter',
    '// kost op in 2 stukken, zodat in de console van dit scriptje te zien is',
    '// WAAR die ~10s zit: (a) ensureSumatraPdf (zou na de allereerste keer ~0ms',
    '// moeten zijn, SumatraPDF staat dan al lokaal) en (b) de eigenlijke',
    '// execFile-aanroep naar SumatraPDF.exe (proces starten + Windows-',
    '// printerdriver + spooler + fysiek printen - de verdachte voor deze 10s).',
    '// Puur extra console.log-regels, geen enkele gedragsverandering - veilig',
    '// om weer te verwijderen zodra de oorzaak duidelijk is.',
    'function printPdfOnPrinter(printerNaam, pdfBuffer) {',
    '  const tSumatraStart = Date.now();',
    '  return ensureSumatraPdf().then(function(sumatraPath) {',
    '    const sumatraWachttijdMs = Date.now() - tSumatraStart;',
    '    return new Promise(function(resolve, reject) {',
    '      if (!printerNaam) { reject(new Error("Geen Windows-printer ingesteld voor dit documenttype.")); return; }',
    '      const tmpFile = path.join(os.tmpdir(), "lj-print-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".pdf");',
    '      fs.writeFile(tmpFile, pdfBuffer, function(err) {',
    '        if (err) { reject(err); return; }',
    '        const tExecStart = Date.now();',
    '        execFile(sumatraPath, ["-print-to", printerNaam, "-silent", "-exit-when-done", "-print-settings", "noscale,simplex", tmpFile], { timeout: 30000 }, function(err2) {',
    '          const execMs = Date.now() - tExecStart;',
    '          fs.unlink(tmpFile, function() {});',
    '          console.log("[print-agent][timing] ensureSumatraPdf=" + sumatraWachttijdMs + "ms, SumatraPDF-print (execFile)=" + execMs + "ms, printer=" + printerNaam);',
    '          if (err2) { reject(new Error("SumatraPDF-printopdracht mislukt (printernaam \'" + printerNaam + "\' correct overgenomen uit Windows?): " + err2.message)); return; }',
    '          resolve();',
    '        });',
    '      });',
    '    });',
    '  });',
    '}',
    '',
    'async function tick() {',
    '  try {',
    '    const tPollStart = Date.now();',
    '    const jobs = await apiRequest("GET", "/api/print-agent/jobs");',
    '    meldVerbindingOk();',
    '    for (const job of (jobs.jobs || [])) {',
    '      const tJobStart = Date.now();',
    '      try {',
    '        const printerNaam = job.type === "pakbon" ? PAKBON_PRINTER_NAAM : LABEL_PRINTER_NAAM;',
    '        await printPdfOnPrinter(printerNaam, Buffer.from(job.content, "base64"));',
    '        await apiRequest("POST", "/api/print-agent/jobs/" + job.id + "/ack", { ok: true });',
    '        console.log("[print-agent] " + job.type + " geprint voor order " + job.orderNumber + " (totaal " + (Date.now() - tJobStart) + "ms, " + (jobs.jobs.length - 1) + " overige job(s) in dit ophaalmoment)");',
    '      } catch (e) {',
    '        console.error("[print-agent] printen mislukt voor order " + job.orderNumber + ":", e.message);',
    '        await apiRequest("POST", "/api/print-agent/jobs/" + job.id + "/ack", { ok: false, error: e.message }).catch(function(){});',
    '      }',
    '    }',
    '  } catch (e) {',
    '    meldVerbindingFout(e);',
    '  }',
    '  setTimeout(tick, POLL_MS);',
    '}',
    '',
    '// Vraagt Windows via PowerShell om de namen van alle geïnstalleerde',
    '// printers (netwerk én USB - dat laatste kon met de oude IP-gebaseerde',
    '// aanpak niet, want die had een netwerkadres nodig; via de Windows-driver',
    '// maakt dat niet meer uit) voor het printerkeuzemenu in de instellingen.',
    'const PS_CMD = "Get-Printer | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress";',
    '',
    '// -EncodedCommand (base64 UTF-16LE) i.p.v. de PowerShell-opdracht als',
    '// tekst mee te geven - dat laatste struikelt al snel over de dubbele',
    '// aanhalingstekens die ConvertTo-Json nodig heeft zodra dit ook nog eens',
    '// door de Windows-shell heen moet. Dit is de standaard, escape-vrije',
    '// manier om een PowerShell-opdracht vanuit Node.js aan te roepen.',
    'function discoverPrinters() {',
    '  if (process.platform !== "win32") return; // alleen zinvol op de Windows-pc\'s van de inpakstations',
    '  const encoded = Buffer.from(PS_CMD, "utf16le").toString("base64");',
    '  exec("powershell -NoProfile -NonInteractive -EncodedCommand " + encoded, { timeout: 15000 }, function(err, stdout) {',
    '    if (err) { console.error("[print-agent] printer-detectie mislukt:", err.message); return; }',
    '    let parsed;',
    '    try { parsed = JSON.parse((stdout || "").trim() || "[]"); } catch (e) { console.error("[print-agent] kon printerlijst niet lezen:", e.message); return; }',
    '    const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);',
    '    const printers = list.filter(Boolean).map(function(naam) { return { name: String(naam) }; });',
    '    apiRequest("POST", "/api/print-agent/printers", { printers: printers }).then(meldVerbindingOk, meldVerbindingFout);',
    '  });',
    '}',
    '',
    '// Klein lokaal statuspunt, alleen bereikbaar vanaf déze pc zelf',
    '// (127.0.0.1) - hierdoor kan Pack & Go in de browser, zolang die op',
    '// dezelfde pc open staat, vanzelf herkennen welk inpakstation dit is,',
    '// zonder dat iemand dat handmatig moet aangeven of onthouden. Zelfde',
    '// principe als Sendcloud\'s eigen download-print-client. Draait er om',
    '// wat voor reden dan ook geen print-agent op een pc, dan blijft alles',
    '// gewoon werken zoals voorheen (browser-printvenster als terugval).',
    'function startLocalStatusServer() {',
    '  const server = http.createServer(function(req, res) {',
    '    res.setHeader("Access-Control-Allow-Origin", APP_ORIGIN);',
    '    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");',
    '    res.setHeader("Access-Control-Allow-Headers", "Content-Type");',
    '    // Chrome/Edge vereisen dit expliciet (Private Network Access) zodra',
    '    // een https-pagina een lokaal adres (127.0.0.1) aanroept - zonder',
    '    // deze header wordt de aanvraag stilzwijgend geblokkeerd.',
    '    res.setHeader("Access-Control-Allow-Private-Network", "true");',
    '    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }',
    '    if (req.method === "GET" && req.url.indexOf("/lj-print-agent-status") === 0) {',
    '      res.setHeader("Content-Type", "application/json; charset=utf-8");',
    '      res.writeHead(200);',
    '      res.end(JSON.stringify({ ok: true, stationId: STATION_ID, naam: STATION_NAAM }));',
    '      return;',
    '    }',
    '    res.writeHead(404);',
    '    res.end();',
    '  });',
    '  server.on("error", function(e) {',
    '    console.error("[print-agent] kon lokaal statuspunt (poort " + LOCAL_STATUS_PORT + ") niet starten - draait hier per ongeluk al een andere print-agent? Automatische stationherkenning in Pack & Go werkt dan niet mee, maar het printen zelf (via printjobs) blijft gewoon werken. Details: " + e.message);',
    '  });',
    '  server.listen(LOCAL_STATUS_PORT, "127.0.0.1", function() {',
    '    console.log("[print-agent] lokaal statuspunt actief op http://127.0.0.1:" + LOCAL_STATUS_PORT + " (voor automatische stationherkenning door Pack & Go op deze pc)");',
    '  });',
    '}',
    '',
    'console.log("[print-agent] gestart voor station \\"' + cfg.naam + '\\""); ',
    'console.log("[print-agent] label -> Windows-printer " + JSON.stringify(LABEL_PRINTER_NAAM || "(niet ingesteld)") + ", pakbon -> " + JSON.stringify(PAKBON_PRINTER_NAAM || "(niet ingesteld)"));',
    'console.log("[print-agent] elke " + (POLL_MS/1000) + "s printjobs ophalen bij " + BASE_URL);',
    'tick();',
    'discoverPrinters();',
    'setInterval(discoverPrinters, DISCOVER_MS);',
    'startLocalStatusServer();',
    ''
  ].join('\n');
}

// Stuurt het (al aangemaakte) Trunkrs-verzendlabel van 1 order als printjob
// naar 1 specifiek inpakstation.
//
// Tot 11-09-2026 gebruikte dit de rauwe ZPL die Trunkrs meelevert, rechtstreeks
// naar het IP van de labelprinter. Dat bleek geen begaanbare weg: eerst zat
// er een dubbele base64-laag in (zie de git-historie van dit bestand voor
// die uitzoekerij), en toen dát opgelost was bleek de Intermec PM43 op mini
// inpak sowieso een andere printertaal te spreken dan de Zebra op Kantoor
// Pieter - ZPL is geen universele taal, elk printermerk heeft zijn eigen.
//
// Sinds 12-09-2026 (op verzoek van Pieter, die er terecht op wees dat
// Sendcloud ook geen printer-specifieke uitzonderingen heeft) gebruiken we
// daarom altijd de PDF-variant van het label en printen die stil via de
// Windows-printerdriver (zie buildPrintAgentScript/printPdfOnPrinter) - die
// driver zet 'm zelf om naar wat de aangesloten printer nodig heeft, welk
// merk dat ook is. Dit is exact dezelfde weg als de pakbon hieronder al
// gebruikte, dus label en pakbon delen nu ook echt 1 printpad.
app.post('/api/print-stations/:id/print-label', async (req, res) => {
  const station = printStationsStore[req.params.id];
  if (!station) return res.status(404).json({ error: 'Station niet gevonden.' });
  const { orderNumber } = req.body || {};
  const key = bareOrderNumberKey(orderNumber);
  const tl = key && trunkrsLabelsStore[key];
  if (!tl) return res.status(404).json({ error: 'Geen Trunkrs-label bekend voor deze order.' });
  const pdfSrc = tl.label && tl.label.pdf;
  if (!pdfSrc) return res.status(422).json({ error: 'Dit label heeft geen PDF-data (onverwacht - normaal levert Trunkrs dit altijd mee).' });
  let pdfBuffer;
  try {
    if (/^https?:/i.test(pdfSrc)) {
      // Trunkrs levert hier in de praktijk een https-URL (met auth erachter,
      // vandaar server-side ophalen i.p.v. de url zelf doorgeven - zie ook
      // /api/trunkrs/label-file hieronder waar hetzelfde speelde).
      pdfBuffer = await fetchTrunkrsLabelBuffer(pdfSrc);
    } else if (/^data:/i.test(pdfSrc)) {
      // Testdata-fallback (mock-Trunkrs levert soms al een kant-en-klare
      // data:-URI zonder tussenliggende url).
      pdfBuffer = Buffer.from(pdfSrc.split(',')[1] || '', 'base64');
    } else {
      pdfBuffer = Buffer.from(pdfSrc, 'base64');
    }
  } catch (e) {
    const detail = e.response ? JSON.stringify(e.response.data) : e.message;
    console.error('print-label: PDF ophalen bij Trunkrs mislukt voor order ' + key + ':', detail);
    return res.status(502).json({ error: 'Label ophalen bij Trunkrs mislukt: ' + detail });
  }
  try {
    pdfBuffer = await rotateLandscapeLabelPdf(pdfBuffer);
  } catch (e) {
    // Mag het aanmaken van de printjob niet blokkeren - dan liever het
    // origineel (mogelijk verkeerd gedraaid) label printen dan helemaal
    // niets. Zou normaal nooit mogen gebeuren (Trunkrs levert altijd een
    // geldig PDF), dus wel loggen om op te vallen.
    console.error('print-label: label roteren mislukt voor order ' + key + ':', e.message);
  }
  const jobId = crypto.randomUUID();
  printJobsStore[jobId] = {
    id: jobId,
    stationId: station.id,
    orderNumber: key,
    type: 'label',
    content: pdfBuffer.toString('base64'),
    status: 'pending',
    createdAt: new Date().toISOString(),
    deliveredAt: null,
    doneAt: null,
    error: null
  };
  savePrintJobs(printJobsStore);
  res.json({ ok: true, jobId: jobId });
});

// Rendert de door de klant/client al opgebouwde pakbon-HTML (dezelfde HTML
// die tot 2026-08-31 rechtstreeks naar een nieuw browsertabblad ging voor
// window.print()) server-side naar echte PDF-bytes en stuurt die als
// printjob (type 'pakbon') naar de pakbonprinter van 1 specifiek inpakstation.
// Hergebruikt bewust de bestaande, al werkende pakbon-layout/-opmaak in
// plaats van die server-side opnieuw op te bouwen - puppeteer rendert exact
// dezelfde HTML/CSS/JS (incl. de JsBarcode-barcode) als de browser zou doen.
//
// Splitst de gerenderde PDF voortaan op in 1 printjob per pakbon(-pagina)
// i.p.v. 1 printjob voor de hele geselecteerde batch (gevonden n.a.v. Pieters
// melding, 09-11-2026: bij een grote selectie - bv. 59 pakbonnen in 1x -
// toonde de app wel "pakbon geprint", maar kwamen in werkelijkheid niet alle
// pakbonnen uit de printer). Oorzaak: printPdfOnPrinter() in
// buildPrintAgentScript roept SumatraPDF aan met een harde timeout van 30s
// per printopdracht; bij 1 job met alle pagina's samen kan het fysiek printen
// van zo'n grote batch die 30s overschrijden, waarna Node het SumatraPDF-
// proces midden in de opdracht afbreekt - de pagina's die de printer al had
// ontvangen komen er nog wel uit, de rest nooit meer. De app had de status
// op dat moment allang op "pakbon geprint" gezet (dat gebeurt zodra de
// printjob is aangemaakt, niet pas als 'm echt geprint is), dus niets wees
// hier ooit op. Door elke pakbon als eigen printjob te versturen - exact
// zoals een verzendlabel al werkt - blijft elke afzonderlijke SumatraPDF-
// aanroep ruim binnen de 30s, ongeacht hoe groot de selectie is, en raakt een
// eventuele printerhapering voortaan hoogstens 1 pakbon i.p.v. de hele batch.
app.post('/api/print-stations/:id/print-pakbon', async (req, res) => {
  const station = printStationsStore[req.params.id];
  if (!station) return res.status(404).json({ error: 'Station niet gevonden.' });
  const { html, orderNumbers } = req.body || {};
  if (!html || typeof html !== 'string') return res.status(400).json({ error: 'Geen pakbon-HTML meegegeven.' });
  try {
    const pdfBuffer = await renderHtmlToPdf(html);
    const nums = Array.isArray(orderNumbers) ? orderNumbers : [];
    // Elke pakbon staat als eigen pagina in de gerenderde PDF (zie
    // buildPakbonHtml/buildPakbonPrintHtml in index.html: 1 ".pakbon-page"-
    // div per order, met page-break-after ertussen) - dus evenveel pagina's
    // als geselecteerde orders. Alleen opsplitsen als dat aantal ook echt
    // klopt; komt dat onverhoopt niet overeen, dan liever terugvallen op 1
    // job voor de hele batch (het oude gedrag) dan een pakbon per ongeluk aan
    // de verkeerde order toewijzen.
    let perPageBuffers = null;
    try {
      const srcDoc = await PDFDocument.load(pdfBuffer);
      const pageCount = srcDoc.getPageCount();
      if (pageCount > 0 && pageCount === nums.length) {
        perPageBuffers = [];
        for (let i = 0; i < pageCount; i++) {
          const pageDoc = await PDFDocument.create();
          const [copiedPage] = await pageDoc.copyPages(srcDoc, [i]);
          pageDoc.addPage(copiedPage);
          perPageBuffers.push(Buffer.from(await pageDoc.save()));
        }
      }
    } catch (splitErr) {
      console.error('print-pakbon: PDF opsplitsen per pagina mislukt, valt terug op 1 printjob voor de hele batch:', splitErr.message);
    }
    const jobIds = [];
    if (perPageBuffers) {
      perPageBuffers.forEach(function(buf, i) {
        const jobId = crypto.randomUUID();
        printJobsStore[jobId] = {
          id: jobId,
          stationId: station.id,
          orderNumber: bareOrderNumberKey(nums[i]),
          type: 'pakbon',
          content: buf.toString('base64'),
          status: 'pending',
          createdAt: new Date().toISOString(),
          deliveredAt: null,
          doneAt: null,
          error: null
        };
        jobIds.push(jobId);
      });
    } else {
      const jobId = crypto.randomUUID();
      printJobsStore[jobId] = {
        id: jobId,
        stationId: station.id,
        orderNumber: nums.map(bareOrderNumberKey).join(','),
        type: 'pakbon',
        content: pdfBuffer.toString('base64'),
        status: 'pending',
        createdAt: new Date().toISOString(),
        deliveredAt: null,
        doneAt: null,
        error: null
      };
      jobIds.push(jobId);
    }
    savePrintJobs(printJobsStore);
    res.json({ ok: true, jobId: jobIds[0], jobIds: jobIds });
  } catch (e) {
    console.error('print-pakbon: PDF-rendering mislukt:', e.message);
    res.status(502).json({ error: 'Pakbon omzetten naar PDF mislukt: ' + e.message });
  }
});

// --- Print-agent-endpoints (eigen token, geen kantoor-Basic-Auth) --------
// Zie requirePrintAgentToken hierboven en de bypass in de Basic-Auth-
// middleware bovenaan dit bestand.

// Levert hetzelfde scriptje als /api/settings/print-stations/:id/agent-script,
// maar met het eigen station-token i.p.v. de kantoor-Basic-Auth - zodat de
// pc dit zelf kan opvragen (zie buildPrintAgentStartBat) zonder dat daar
// het kantoor-wachtwoord voor nodig/ingebakken is. Toegevoegd 14-09-2026:
// hiervoor moest je na élke serverfix (of na het wijzigen van de gekozen
// printer) het scriptje handmatig opnieuw downloaden en het oude venster
// sluiten/herstarten - in de praktijk werd dat vaak vergeten, waardoor een
// station soms weken met een verouderd scriptje bleef draaien. Nu haalt de
// .bat dit bij elke start zelf op, dus een fix/wijziging landt vanzelf de
// eerstvolgende keer dat iemand de print-agent (her)start.
app.get('/api/print-agent/self-update', requirePrintAgentToken, (req, res) => {
  const s = req.printStation;
  const baseUrl = req.protocol + '://' + req.get('host');
  const script = buildPrintAgentScript({
    baseUrl: baseUrl,
    token: s.token,
    naam: s.naam,
    stationId: s.id,
    labelPrinterNaam: s.label.printerNaam,
    pakbonPrinterNaam: s.pakbon.printerNaam
  });
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.send(script);
});

// Deze route wordt door elk inpakstation continu gepolld (elke paar
// seconden, ongeacht of er een printjob klaarstaat), en werkte tot 31-12-2026
// bij elke losse poll ook meteen lastSeenAt naar schijf weg - daarmee was dit
// de verreweg frequentste schrijfactie in de hele app. printAgentLastSeenAt
// houdt dat moment nu alleen in het geheugen bij; er wordt pas (asynchroon,
// zie saveFileAsync) naar schijf geschreven als het al minstens 20s geleden
// is, zodat een station dat even offline gaat nog steeds op tijd als
// "niet gezien" te herkennen is zonder bij elke poll te hoeven schrijven.
const printAgentLastPersistedSeenAt = new Map();
app.get('/api/print-agent/jobs', requirePrintAgentToken, (req, res) => {
  const station = req.printStation;
  const now = Date.now();
  station.lastSeenAt = new Date(now).toISOString();
  const lastPersisted = printAgentLastPersistedSeenAt.get(station.id) || 0;
  if (now - lastPersisted > 20000) {
    printAgentLastPersistedSeenAt.set(station.id, now);
    savePrintStations(printStationsStore);
  }
  const jobs = Object.keys(printJobsStore)
    .map(function(id) { return printJobsStore[id]; })
    .filter(function(j) { return j.stationId === station.id && j.status === 'pending'; });
  // Content (de base64-PDF) wordt hier nog gelezen voor de response, maar is
  // daarna niet meer nodig - de print-agent heeft 'm vanaf nu zelf. Door 'm
  // direct uit het opgeslagen record te verwijderen blijft print-jobs.json
  // klein, ook na maanden gebruik (zie de opschoning bij opstarten hierboven).
  const responseJobs = jobs.map(function(j) { return { id: j.id, orderNumber: j.orderNumber, type: j.type || 'label', content: j.content != null ? j.content : j.zpl, createdAt: j.createdAt }; });
  jobs.forEach(function(j) { j.status = 'delivered'; j.deliveredAt = new Date().toISOString(); delete j.content; delete j.zpl; });
  if (jobs.length) savePrintJobs(printJobsStore);
  res.json({ jobs: responseJobs });
});

// Ontvangt de door de print-agent gedetecteerde Windows-printers (zie
// discoverPrinters() in buildPrintAgentScript) en bewaart ze bij het
// station, zodat de instellingenpagina er een keuzelijst van kan tonen i.p.v.
// dat Pieter zelf de exacte Windows-printernaam moet opzoeken en overtypen.
// Sinds 12-09-2026 alleen nog de naam (geen IP meer nodig, want er wordt
// altijd via de Windows-driver geprint - dat werkt dus ook voor USB-
// aangesloten printers, die voorheen niet in deze lijst konden voorkomen).
app.post('/api/print-agent/printers', requirePrintAgentToken, (req, res) => {
  const station = req.printStation;
  const { printers } = req.body || {};
  station.detectedPrinters = Array.isArray(printers)
    ? printers.filter(function(p) { return p && p.name; }).map(function(p) { return { name: String(p.name).trim() }; })
    : [];
  station.lastSeenAt = new Date().toISOString();
  savePrintStations(printStationsStore);
  res.json({ ok: true });
});

app.post('/api/print-agent/jobs/:jobId/ack', requirePrintAgentToken, (req, res) => {
  const job = printJobsStore[req.params.jobId];
  if (!job || job.stationId !== req.printStation.id) return res.status(404).json({ error: 'Printjob niet gevonden.' });
  const { ok, error } = req.body || {};
  job.status = ok ? 'done' : 'failed';
  job.doneAt = new Date().toISOString();
  job.error = ok ? null : (error || 'Onbekende fout');
  // Defensieve opruiming (zie de opschoning bij opstarten hierboven): content
  // hoort hier normaal al weg te zijn (verwijderd bij het ophalen in GET
  // /jobs), maar voor de zekerheid ook hier - zodat deze route nooit per
  // ongeluk weer PDF-inhoud permanent laat staan.
  delete job.content;
  delete job.zpl;
  savePrintJobs(printJobsStore);
  res.json({ ok: true });
});

// PIN-check voor het Pack & Go-scherm (zie packgoMedewerkersStore hierboven).
// Geeft alleen de naam terug bij een geldige PIN, nooit de lijst van
// PIN's/namen zelf - de client kent alleen het resultaat van 1 invoer.
app.post('/api/packgo/login', (req, res) => {
const { pin } = req.body || {};
const pinTrimmed = pin != null ? String(pin).trim() : '';
let naam = null;
if (pinTrimmed) {
for (const key in packgoMedewerkersStore) {
if (packgoMedewerkersStore[key] === pinTrimmed) { naam = key; break; }
}
}
if (!naam) return res.status(401).json({ error: 'Onjuiste PIN' });
res.json({ ok: true, naam: naam });
});

// --- Instellingenpaneel: Pack & Go-medewerkers beheren (rechter zijbalk) --
// Zit achter dezelfde HTTP Basic Auth als de rest van de app - geen aparte
// beveiliging nodig, net zoals klantgegevens elders in de app ook alleen
// achter die ene inlog zitten.
app.get('/api/settings/packgo-medewerkers', (req, res) => {
const medewerkers = Object.keys(packgoMedewerkersStore).sort(function(a, b) { return a.localeCompare(b); }).map(function(naam) {
return { naam: naam, pin: packgoMedewerkersStore[naam] };
});
res.json({ medewerkers: medewerkers });
});

app.post('/api/settings/packgo-medewerkers', (req, res) => {
const { naam, pin } = req.body || {};
const naamTrimmed = naam != null ? String(naam).trim() : '';
const pinTrimmed = pin != null ? String(pin).trim() : '';
if (!naamTrimmed || !pinTrimmed) return res.status(400).json({ error: 'Naam en PIN zijn verplicht.' });
if (!/^[0-9]{4,6}$/.test(pinTrimmed)) return res.status(400).json({ error: 'PIN moet 4 tot 6 cijfers zijn.' });
const dubbeleNaam = Object.keys(packgoMedewerkersStore).find(function(k) { return k !== naamTrimmed && packgoMedewerkersStore[k] === pinTrimmed; });
if (dubbeleNaam) return res.status(409).json({ error: 'Deze PIN is al in gebruik door ' + dubbeleNaam + '.' });
packgoMedewerkersStore[naamTrimmed] = pinTrimmed;
savePackgoMedewerkers(packgoMedewerkersStore);
res.json({ ok: true });
});

app.delete('/api/settings/packgo-medewerkers/:naam', (req, res) => {
const naam = decodeURIComponent(req.params.naam);
if (!packgoMedewerkersStore[naam]) return res.status(404).json({ error: 'Medewerker niet gevonden.' });
delete packgoMedewerkersStore[naam];
savePackgoMedewerkers(packgoMedewerkersStore);
res.json({ ok: true });
});

// --- Instellingenpaneel: "Scan en Go" - itemverificatiebeleid -------------
app.get('/api/settings/scanengo', (req, res) => {
res.json(scanGoSettingsStore);
});

app.post('/api/settings/scanengo', (req, res) => {
const body = req.body || {};
const toegestaneBeleiden = ['alleen_geverifieerd', 'waarschuwing', 'altijd'];
const nieuw = {
itemVerificatieEnabled: !!body.itemVerificatieEnabled,
labelBeleid: toegestaneBeleiden.indexOf(body.labelBeleid) !== -1 ? body.labelBeleid : SCANENGO_SETTINGS_DEFAULTS.labelBeleid,
autoLabelBijLaatsteItem: !!body.autoLabelBijLaatsteItem
};
scanGoSettingsStore = nieuw;
saveScanGoSettings(scanGoSettingsStore);
res.json({ ok: true, settings: scanGoSettingsStore });
});

// --- Instellingenpaneel: "Scan en Go" - leveranciersbarcodes koppelen ----
app.get('/api/settings/leverancier-barcodes', (req, res) => {
const lijst = Object.keys(leverancierBarcodesStore).map(function(barcode) {
return { barcode: barcode, articleCode: leverancierBarcodesStore[barcode].articleCode, omschrijving: leverancierBarcodesStore[barcode].omschrijving || '' };
}).sort(function(a, b) { return (a.articleCode - b.articleCode) || a.barcode.localeCompare(b.barcode); });
res.json({ barcodes: lijst });
});

app.post('/api/settings/leverancier-barcodes', (req, res) => {
const body = req.body || {};
const barcode = body.barcode != null ? String(body.barcode).trim() : '';
const articleCode = parseInt(body.articleCode, 10);
const omschrijving = body.omschrijving != null ? String(body.omschrijving).trim() : '';
if (!barcode) return res.status(400).json({ error: 'Barcode is verplicht.' });
if (!articleCode || articleCode <= 0) return res.status(400).json({ error: 'Artikelcode moet een geldig nummer zijn.' });
leverancierBarcodesStore[barcode] = { articleCode: articleCode, omschrijving: omschrijving };
saveLeverancierBarcodes(leverancierBarcodesStore);
res.json({ ok: true });
});

app.delete('/api/settings/leverancier-barcodes/:barcode', (req, res) => {
const barcode = decodeURIComponent(req.params.barcode);
if (!leverancierBarcodesStore[barcode]) return res.status(404).json({ error: 'Barcode niet gevonden.' });
delete leverancierBarcodesStore[barcode];
saveLeverancierBarcodes(leverancierBarcodesStore);
res.json({ ok: true });
});

// --- Instellingenpaneel: "Scan en Go" - samengestelde artikelen (pakketten) -
// Eén POST voegt steeds 1 onderdeel toe aan 1 pakket (zelfde eenvoudige
// "voeg 1 regel toe"-opzet als de leveranciersbarcodes hierboven) - meerdere
// POSTs met dezelfde pakket-artikelcode bouwen zo de lijst van onderdelen
// van dat pakket op. Een onderdeel dat al in het pakket zit (zelfde
// artikelcode) wordt bijgewerkt i.p.v. verdubbeld.
app.get('/api/settings/samengestelde-artikelen', (req, res) => {
const lijst = Object.keys(samengesteldeArtikelenStore).map(function(code) {
const pk = samengesteldeArtikelenStore[code];
return { articleCode: parseInt(code, 10), omschrijving: pk.omschrijving || '', onderdelen: pk.onderdelen || [] };
}).sort(function(a, b) { return a.articleCode - b.articleCode; });
res.json({ pakketten: lijst });
});

app.post('/api/settings/samengestelde-artikelen', (req, res) => {
const body = req.body || {};
const articleCode = parseInt(body.articleCode, 10);
const omschrijving = body.omschrijving != null ? String(body.omschrijving).trim() : '';
const onderdeelArticleCode = parseInt(body.onderdeelArticleCode, 10);
const onderdeelAantal = parseInt(body.onderdeelAantal, 10) || 1;
const onderdeelOmschrijving = body.onderdeelOmschrijving != null ? String(body.onderdeelOmschrijving).trim() : '';
if (!articleCode || articleCode <= 0) return res.status(400).json({ error: 'Artikelcode van het pakket moet een geldig nummer zijn.' });
if (!onderdeelArticleCode || onderdeelArticleCode <= 0) return res.status(400).json({ error: 'Artikelcode van het onderdeel moet een geldig nummer zijn.' });
if (articleCode === onderdeelArticleCode) return res.status(400).json({ error: 'Een pakket kan niet zichzelf als onderdeel bevatten.' });
const key = String(articleCode);
const bestaand = samengesteldeArtikelenStore[key] || { omschrijving: '', onderdelen: [] };
if (omschrijving) bestaand.omschrijving = omschrijving;
const idx = bestaand.onderdelen.findIndex(function(o) { return o.articleCode === onderdeelArticleCode; });
const nieuwOnderdeel = { articleCode: onderdeelArticleCode, aantal: onderdeelAantal, omschrijving: onderdeelOmschrijving };
if (idx === -1) bestaand.onderdelen.push(nieuwOnderdeel); else bestaand.onderdelen[idx] = nieuwOnderdeel;
samengesteldeArtikelenStore[key] = bestaand;
saveSamengesteldeArtikelen(samengesteldeArtikelenStore);
res.json({ ok: true });
});

app.delete('/api/settings/samengestelde-artikelen/:articleCode/:onderdeelArticleCode', (req, res) => {
const key = String(parseInt(req.params.articleCode, 10));
const onderdeelCode = parseInt(req.params.onderdeelArticleCode, 10);
const bestaand = samengesteldeArtikelenStore[key];
if (!bestaand) return res.status(404).json({ error: 'Pakket niet gevonden.' });
bestaand.onderdelen = (bestaand.onderdelen || []).filter(function(o) { return o.articleCode !== onderdeelCode; });
if (!bestaand.onderdelen.length) delete samengesteldeArtikelenStore[key]; else samengesteldeArtikelenStore[key] = bestaand;
saveSamengesteldeArtikelen(samengesteldeArtikelenStore);
res.json({ ok: true });
});

// ===========================================================================
// Artikelscan: voorraad bijwerken in Lightspeed door het scannen van eigen
// gewicht-etiketten (zelfde formaat als Scan & Go) en leveranciersbarcodes
// (op verzoek van Pieter, 31-12-2026).
//
// Twee soorten sessies:
// - "toevoegen": het gescande aantal wordt bij de HUIDIGE Lightspeed-
//   voorraad OPGETELD (bv. een nieuwe levering wordt bijgeboekt).
// - "vervangen": de HELE voorraad van een artikel wordt in één keer gescand
//   (nulmeting) - het gescande aantal VERVANGT de voorraad, maar wordt eerst
//   verminderd met de hoeveelheid van datzelfde artikel die nog in
//   openstaande (niet-verzonden, niet-geannuleerde) orders staat: die
//   eenheden liggen weliswaar nog fysiek in het magazijn, maar zijn al aan
//   een klant toegezegd en horen dus niet als "nog verkoopbare voorraad" te
//   gelden (zie getOpenOrderQuantityForArticle hieronder - automatische
//   aftrek, zoals met Pieter afgesproken).
//
// Scannen kan door iedereen (inpak + beheer) binnen een lopende sessie. Het
// voorstel bekijken en daadwerkelijk doorvoeren naar Lightspeed kan alleen
// door beheer (requireAdmin) - scannen alleen is dus nooit genoeg om zelf
// voorraad in Lightspeed te wijzigen. Sessies worden benoemd (bv. "Telling
// 31-12") en blijven als geschiedenis bewaard, in plaats van één doorlopende
// gedeelde scanlijst.
// ===========================================================================

const ARTIKELSCAN_FILE = DATA_DIR + '/artikelscan-sessies.json';
function loadArtikelscanSessies() {
try { return JSON.parse(fs.readFileSync(ARTIKELSCAN_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveArtikelscanSessies(data) {
try { fs.writeFileSync(ARTIKELSCAN_FILE, JSON.stringify(data)); } catch(e) { console.error('saveArtikelscanSessies error:', e.message); }
}
let artikelscanStore = loadArtikelscanSessies();

function requireAdmin(req, res, next) {
if (!req.ljSession || req.ljSession.role !== 'admin') {
return res.status(403).json({ error: 'Alleen beheer kan dit doen.' });
}
next();
}

function nieuwArtikelscanId() {
return 'as_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// Zelfde barcode-indeling als parseLejeanBarcode() in index.html (zie de
// toelichting daar: 13-cijferige EAN van de DIGI/WinDigi-weegschalen,
// cijfers 3-7 = artikelcode, cijfers 9-12 = gewicht in grammen, laatste
// cijfer = standaard EAN-13-controlecijfer). Hier server-side nodig omdat
// matchen (en de Lightspeed-aanroepen) server-side gebeurt.
// Let op (2-1-2027, gemeld door Pieter n.a.v. niet-herkende eendenbout-
// barcodes): alleen de 13-cijfers+controlecijfer-check is NIET genoeg om
// vast te stellen dat een scan van onze eigen weegschalen komt - praktisch
// elke correct gedrukte barcode (ook van een leverancier/producent zelf,
// zoals de Franse GS1 "restricted circulation"-barcodes die met "2x.."
// beginnen, zie leverancierBarcodesStore hieronder) heeft een geldig EAN-13-
// controlecijfer, simpelweg omdat dat controlecijfer een vaste rekenregel
// over de andere 12 cijfers is - dat zegt niets over wie de barcode heeft
// uitgegeven. Zonder prefix-check werd zo'n externe barcode hier dus ten
// onrechte als eigen DIGI/WinDigi-formaat gelezen (onzinnige artikelcode uit
// cijfer 3-7, "gewicht" uit cijfer 9-12) i.p.v. dat de aanroeper de kans
// kreeg 'm via leverancierBarcodesStore te herkennen. Daarom nu ook de
// prefix (cijfer 1-2) controleren tegen de daadwerkelijk bij Pieter bekende
// WinDigi-prefixen.
function parseLejeanBarcodeServer(raw) {
const code = String(raw || '').trim();
if (!/^[0-9]{13}$/.test(code)) return null;
const prefix = code.slice(0, 2);
if (prefix !== '87' && prefix !== '25') return null;
const digits = code.split('').map(Number);
let sum = 0;
for (let i = 0; i < 12; i++) sum += digits[i] * (i % 2 === 0 ? 1 : 3);
const check = (10 - (sum % 10)) % 10;
if (check !== digits[12]) return null;
const codeField = code.slice(2, 7);
return {
articleCode: parseInt(codeField, 10),
articleCodeAlt: parseInt(codeField.slice(0, 4), 10),
weightGrams: parseInt(code.slice(8, 12), 10)
};
}

// Zoekt een leveranciersbarcode-koppeling op: eerst een exacte match (het
// bestaande gedrag - ongewijzigd voor de 14 al bestaande koppelingen), en
// anders een voorvoegsel-match. Dat laatste is nodig voor gewicht/prijs-
// variabele leveranciersbarcodes (zoals hierboven bij parseLejeanBarcodeServer
// toegelicht): de leverancier codeert een wisselend gewicht/prijs in de
// laatste cijfers, dus elke nieuw gescande zak van hetzelfde product heeft
// een andere volledige 13-cijferige code, met als gemeenschappelijke,
// onveranderlijke kern alleen het voorvoegsel (bv. "2863611" voor
// eendenbout - geverifieerd tegen meerdere fysieke zakken op 2-1-2027). Met
// 1 koppeling op dat voorvoegsel (i.p.v. de volledige, exacte code) in
// leverancierBarcodesStore worden dan alle zakken van dat product herkend.
// Bij meerdere overlappende voorvoegsels wint de langste (specifiekste).
function findLeverancierBarcodeMatch(code) {
if (Object.prototype.hasOwnProperty.call(leverancierBarcodesStore, code)) return leverancierBarcodesStore[code];
let langsteMatch = null;
Object.keys(leverancierBarcodesStore).forEach(function(key) {
if (key.length < code.length && code.indexOf(key) === 0) {
if (!langsteMatch || key.length > langsteMatch.length) langsteMatch = key;
}
});
return langsteMatch != null ? leverancierBarcodesStore[langsteMatch] : null;
}

// Matcht één scan tegen een bekend artikel: eerst ons eigen etiketformaat,
// anders een leveranciersbarcode (leverancierBarcodesStore, exact of op
// voorvoegsel - zie findLeverancierBarcodeMatch hierboven).
function matchArtikelscanBarcode(raw) {
const code = String(raw || '').trim();
const eigen = parseLejeanBarcodeServer(code);
if (eigen) {
return { matchType: 'eigen', articleCode: eigen.articleCode, articleCodeAlt: eigen.articleCodeAlt, weightGrams: eigen.weightGrams };
}
const gekoppeld = findLeverancierBarcodeMatch(code);
if (gekoppeld && gekoppeld.articleCode) {
return { matchType: 'leverancier', articleCode: parseInt(gekoppeld.articleCode, 10), weightGrams: null };
}
return { matchType: 'ongematched', articleCode: null, weightGrams: null };
}

// Zoekt hoeveel stuks van een artikel nog in openstaande (niet-verzonden,
// niet-geannuleerde) orders staan. Hergebruikt dezelfde gecachete orderlijst
// als /api/orders (getCurrentOrdersPayload) en de per-order productcache
// (fetchOrderProductsRaw) - geen extra belasting van de Lightspeed-API voor
// orders die toch al in de app zichtbaar zijn.
async function getOpenOrderQuantityForArticle(articleCode) {
const payload = await getCurrentOrdersPayload();
const openOrders = (payload.orders || []).filter(function(o) {
const status = o._orderStatus || 'inkomend';
return status !== 'verzonden' && status !== 'geannuleerd';
});
let totaal = 0;
const orderNummers = [];
for (const o of openOrders) {
let producten;
try { producten = await fetchOrderProductsRaw(o.id); } catch(e) { continue; }
if (!producten || !producten.length) continue;
let gevonden = 0;
for (const p of producten) {
const code = parseInt(p.articleCode != null ? p.articleCode : (p.sku != null ? p.sku : p.code), 10);
if (code === articleCode) {
gevonden += parseInt(p.quantityOrdered != null ? p.quantityOrdered : (p.quantity != null ? p.quantity : (p.amount != null ? p.amount : 1)), 10) || 0;
}
}
if (gevonden > 0) { totaal += gevonden; orderNummers.push(o._ordNummer || o.number); }
}
return { aantal: totaal, orders: orderNummers };
}

// --- Lightspeed: variant opzoeken/bijwerken op basis van artikelcode ------
// Nog niet eerder gebruikt in deze app (tot dusver alleen orders/producten
// VAN een order gelezen, nooit de productcatalogus zelf). De exacte
// veldnamen van de Variant-resource staan achter een afgeschermde
// developer-portal en konden niet met 100% zekerheid worden bevestigd;
// onderstaande is de best mogelijke inschatting op basis van de publieke
// documentatie (variants.json, filterbaar op articleCode; voorraadveld
// vermoedelijk "stockLevel"). Mocht Lightspeed een andere veldnaam
// verwachten, dan komt dat als duidelijke foutmelding terug in het
// goedkeurscherm (zie de catch bij /goedkeuren hieronder) - dan passen we
// de veldnaam in 1 regel aan zodra we de echte foutmelding zien.
async function fetchLightspeedVariantByArticleCode(articleCode) {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/variants.json', {
headers: apiHeaders(),
params: { articleCode: articleCode, limit: 1 }
});
const variants = (r.data && r.data.variants) || [];
return variants.length ? variants[0] : null;
}

async function updateLightspeedVariantStock(variantId, nieuweVoorraad) {
await axios.put('https://api.webshopapp.com/' + SHOP + '/variants/' + variantId + '.json', {
variant: { stockLevel: Math.max(0, nieuweVoorraad) }
}, { headers: apiHeaders() });
}

// Een variant verwijst naar z'n product als los resource-object (net als bij
// orders/orderProducts elders in deze app) - geen titel erbij, alleen een id.
// Voor de "ter controle"-weergave in het voorstel (op verzoek van Pieter,
// 31-12-2026) halen we die titel op met een losse /products/{id}.json-call.
// De exacte vorm van die product-referentie op de variant kon niet met
// zekerheid uit de documentatie worden bevestigd, vandaar de meerdere
// kandidaat-veldnamen hieronder - net als bij fetchLightspeedVariantByArticleCode
// hierboven komt een verkeerde aanname hier gewoon neer op "geen artikelnaam
// erbij" (geen harde fout), dus veilig om te proberen.
function lightspeedVariantProductId(variant) {
if (!variant) return null;
if (typeof variant.product === 'number') return variant.product;
if (variant.product && typeof variant.product === 'object' && variant.product.id != null) return variant.product.id;
if (variant.productId != null) return variant.productId;
if (variant.product_id != null) return variant.product_id;
return null;
}

async function fetchLightspeedProductTitle(productId) {
if (!productId) return null;
try {
const r = await axios.get('https://api.webshopapp.com/' + SHOP + '/products/' + productId + '.json', { headers: apiHeaders() });
const product = r.data && r.data.product;
if (!product) return null;
return product.title || product.fulltitle || product.name || null;
} catch(e) {
return null;
}
}

app.get('/api/artikelscan/sessies', (req, res) => {
const lijst = Object.keys(artikelscanStore).map(function(id) {
const s = artikelscanStore[id];
return { id: id, naam: s.naam, type: s.type, status: s.status, aangemaaktOp: s.aangemaaktOp, aangemaaktDoor: s.aangemaaktDoor, aantalScans: (s.scans || []).length };
}).sort(function(a, b) { return (b.aangemaaktOp || '').localeCompare(a.aangemaaktOp || ''); });
res.json({ sessies: lijst });
});

app.post('/api/artikelscan/sessies', (req, res) => {
const body = req.body || {};
const naam = body.naam != null ? String(body.naam).trim() : '';
const type = body.type === 'vervangen' ? 'vervangen' : (body.type === 'toevoegen' ? 'toevoegen' : null);
if (!naam) return res.status(400).json({ error: 'Geef de sessie een naam (bv. "Telling 31-12").' });
if (!type) return res.status(400).json({ error: 'Kies type "toevoegen" of "vervangen".' });
const id = nieuwArtikelscanId();
artikelscanStore[id] = {
id: id,
naam: naam,
type: type,
status: 'open',
aangemaaktOp: new Date().toISOString(),
aangemaaktDoor: (req.ljSession && (req.ljSession.naam || req.ljSession.email)) || 'onbekend',
scans: []
};
saveArtikelscanSessies(artikelscanStore);
res.json({ ok: true, id: id, sessie: artikelscanStore[id] });
});

app.get('/api/artikelscan/sessies/:id', (req, res) => {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
res.json(s);
});

app.post('/api/artikelscan/sessies/:id/scan', (req, res) => {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
if (s.status !== 'open') return res.status(400).json({ error: 'Deze sessie is al afgesloten.' });
const raw = req.body && req.body.raw != null ? String(req.body.raw).trim() : '';
if (!raw) return res.status(400).json({ error: 'Lege scan.' });
const match = matchArtikelscanBarcode(raw);
const scan = {
id: nieuwArtikelscanId(),
raw: raw,
matchType: match.matchType,
articleCode: match.articleCode,
articleCodeAlt: match.articleCodeAlt != null ? match.articleCodeAlt : null,
weightGrams: match.weightGrams,
scannedAt: new Date().toISOString(),
scannedDoor: (req.ljSession && (req.ljSession.naam || req.ljSession.email)) || 'onbekend'
};
s.scans.push(scan);
saveArtikelscanSessies(artikelscanStore);
res.json({ ok: true, scan: scan });
});

app.delete('/api/artikelscan/sessies/:id/scans/:scanId', (req, res) => {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
if (s.status !== 'open') return res.status(400).json({ error: 'Deze sessie is al afgesloten.' });
const voor = s.scans.length;
s.scans = s.scans.filter(function(sc) { return sc.id !== req.params.scanId; });
if (s.scans.length === voor) return res.status(404).json({ error: 'Scan niet gevonden.' });
saveArtikelscanSessies(artikelscanStore);
res.json({ ok: true });
});

app.post('/api/artikelscan/sessies/:id/afsluiten', (req, res) => {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
if (s.status === 'open') { s.status = 'klaar'; s.afgeslotenOp = new Date().toISOString(); saveArtikelscanSessies(artikelscanStore); }
res.json({ ok: true });
});

app.post('/api/artikelscan/sessies/:id/heropenen', requireAdmin, (req, res) => {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
if (s.status === 'klaar') { s.status = 'open'; delete s.afgeslotenOp; saveArtikelscanSessies(artikelscanStore); }
res.json({ ok: true });
});

// Groepeert de losse scans van een sessie per artikelcode en berekent per
// artikel het voorstel: huidige Lightspeed-voorraad, gescand aantal, en de
// voorgestelde nieuwe voorraad (toevoegen: optellen; vervangen: gescand
// aantal minus nog openstaande orderhoeveelheid van datzelfde artikel).
// Alleen voor beheer (requireAdmin) - hierin zitten de live Lightspeed-
// aanroepen die bepalen wat er straks daadwerkelijk wordt doorgevoerd.
app.get('/api/artikelscan/sessies/:id/voorstel', requireAdmin, async (req, res) => {
try {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
const perArtikel = {};
const ongematched = [];
(s.scans || []).forEach(function(scan) {
if (!scan.articleCode) { ongematched.push(scan); return; }
const key = String(scan.articleCode);
if (!perArtikel[key]) perArtikel[key] = { articleCode: scan.articleCode, articleCodeAlt: (scan.articleCodeAlt != null ? scan.articleCodeAlt : null), gescand: 0, scans: [] };
perArtikel[key].gescand += 1;
perArtikel[key].scans.push(scan.id);
});
// Zelfde aanpak als handleScanGoItemScan in index.html: eerst de volledige
// 5-cijferige lezing proberen, en pas als die niet in Lightspeed bestaat de
// 4-cijferige variant (nodig bij stuksartikelen zonder gewicht - zie de
// toelichting bij parseLejeanBarcodeServer). Zo hoeven we niet te gokken
// welke lezing klopt: we kijken gewoon welke van de twee daadwerkelijk een
// variant oplevert.
const regels = await mapWithConcurrency(Object.values(perArtikel), 4, async function(regel) {
let variant = null;
let variantFout = null;
let effectieveCode = regel.articleCode;
try { variant = await fetchLightspeedVariantByArticleCode(regel.articleCode); } catch(e) { variantFout = e.response ? ('HTTP ' + e.response.status) : e.message; }
if (!variant && !variantFout && regel.articleCodeAlt != null && regel.articleCodeAlt !== regel.articleCode) {
try {
const altVariant = await fetchLightspeedVariantByArticleCode(regel.articleCodeAlt);
if (altVariant) { variant = altVariant; effectieveCode = regel.articleCodeAlt; }
} catch(e) { variantFout = e.response ? ('HTTP ' + e.response.status) : e.message; }
}
const huidigeVoorraad = variant ? (variant.stockLevel != null ? variant.stockLevel : variant.stock) : null;
let openOrderInfo = { aantal: 0, orders: [] };
if (s.type === 'vervangen') {
try { openOrderInfo = await getOpenOrderQuantityForArticle(effectieveCode); } catch(e) { /* best effort */ }
}
const nieuweVoorraad = s.type === 'vervangen'
? Math.max(0, regel.gescand - openOrderInfo.aantal)
: (huidigeVoorraad != null ? huidigeVoorraad + regel.gescand : null);
let productTitel = variant && variant.product && typeof variant.product === 'object' ? variant.product.title : null;
if (variant && !productTitel) { productTitel = await fetchLightspeedProductTitle(lightspeedVariantProductId(variant)); }
return {
articleCode: effectieveCode,
gescandeCode: effectieveCode !== regel.articleCode ? regel.articleCode : null,
titel: variant ? [productTitel, variant.title].filter(Boolean).join(' - ') : null,
gevondenInLightspeed: !!variant,
variantId: variant ? variant.id : null,
variantFout: variantFout,
huidigeVoorraad: huidigeVoorraad,
gescand: regel.gescand,
openstaandeOrders: openOrderInfo.aantal,
openstaandeOrderNummers: openOrderInfo.orders,
nieuweVoorraad: nieuweVoorraad
};
});
res.json({
sessie: { id: s.id, naam: s.naam, type: s.type, status: s.status },
regels: regels.sort(function(a, b) { return a.articleCode - b.articleCode; }),
ongematched: ongematched
});
} catch(e) {
console.error('Artikelscan voorstel-fout:', e.message);
res.status(500).json({ error: e.message });
}
});

// Voert het voorstel daadwerkelijk door naar Lightspeed (voorraad per
// gevonden variant bijwerken) en sluit de sessie af als "verwerkt". Alleen
// voor beheer. Nieuwe-variant-aanmaken voor ongematchte eigen-barcodes is
// bewust (nog) niet geautomatiseerd: Lightspeed's API lijkt dit volgens de
// (beperkt beschikbare) documentatie niet te ondersteunen voor variants -
// die regels blijven hier dus met een duidelijke melding staan zodat Pieter
// ze (voorlopig) zelf in Lightspeed aanmaakt.
app.post('/api/artikelscan/sessies/:id/goedkeuren', requireAdmin, async (req, res) => {
try {
const s = artikelscanStore[req.params.id];
if (!s) return res.status(404).json({ error: 'Sessie niet gevonden.' });
if (s.status === 'verwerkt') return res.status(400).json({ error: 'Deze sessie is al doorgevoerd.' });
const regelsBody = Array.isArray(req.body && req.body.regels) ? req.body.regels : [];
const resultaten = [];
for (const regel of regelsBody) {
const articleCode = parseInt(regel.articleCode, 10);
const variantId = regel.variantId;
const nieuweVoorraad = parseInt(regel.nieuweVoorraad, 10);
if (!variantId || isNaN(nieuweVoorraad)) {
resultaten.push({ articleCode: articleCode, ok: false, fout: 'Geen variant-id of ongeldige nieuwe voorraad - overgeslagen.' });
continue;
}
try {
await updateLightspeedVariantStock(variantId, nieuweVoorraad);
resultaten.push({ articleCode: articleCode, ok: true, nieuweVoorraad: nieuweVoorraad });
} catch(e) {
const detail = e.response ? ('HTTP ' + e.response.status + ': ' + JSON.stringify(e.response.data)) : e.message;
console.error('Artikelscan: voorraad bijwerken mislukt voor artikel ' + articleCode + ':', detail);
resultaten.push({ articleCode: articleCode, ok: false, fout: detail });
}
}
const alleGeslaagd = resultaten.every(function(r) { return r.ok; });
s.status = alleGeslaagd ? 'verwerkt' : 'deels_verwerkt';
s.verwerktOp = new Date().toISOString();
s.verwerktDoor = (req.ljSession && (req.ljSession.naam || req.ljSession.email)) || 'onbekend';
s.verwerktResultaat = resultaten;
saveArtikelscanSessies(artikelscanStore);
res.json({ ok: alleGeslaagd, resultaten: resultaten });
} catch(e) {
console.error('Artikelscan goedkeuren-fout:', e.message);
res.status(500).json({ error: e.message });
}
});

// Legt vast wie een label heeft geprint (voor de "Geprint door"-kolom).
// Geen aparte beveiliging op deze route zelf - de PIN-check bij inloggen
// (hierboven) is het beveiligingsmoment; dit endpoint registreert alleen
// het resultaat daarvan.
app.post('/api/trunkrs/mark-printed', (req, res) => {
const { orderNumber, naam } = req.body || {};
if (!orderNumber || !naam) return res.status(400).json({ error: 'orderNumber en naam verplicht' });
const key = bareOrderNumberKey(orderNumber);
if (!trunkrsLabelsStore[key]) return res.status(404).json({ error: 'Geen Trunkrs-label bekend voor deze order' });
trunkrsLabelsStore[key].printedBy = naam;
trunkrsLabelsStore[key].printedAt = new Date().toISOString();
saveTrunkrsLabels(trunkrsLabelsStore);
res.json({ ok: true });
});

// Annuleert een aangemaakt Trunkrs-label (echte annulering bij Trunkrs zelf
// via DELETE /shipments/{trunkrsNr}) en zet de order lokaal op "geannuleerd".
app.post('/api/trunkrs/cancel-label', async (req, res) => {
if (!TRUNKRS_API_KEY) return res.status(503).json({ error: 'TRUNKRS_API_KEY is niet ingesteld (Railway env var).' });
const { orderNumber } = req.body || {};
if (!orderNumber) return res.status(400).json({ error: 'orderNumber verplicht' });
const key = bareOrderNumberKey(orderNumber);
const entry = trunkrsLabelsStore[key];
if (!entry || !entry.trunkrsNr) return res.status(404).json({ error: 'Geen Trunkrs-label bekend voor deze order' });
try {
await axios.delete(TRUNKRS_BASE_URL + '/shipments/' + entry.trunkrsNr, { headers: trunkrsHeaders() });
entry.cancelledAt = new Date().toISOString();
saveTrunkrsLabels(trunkrsLabelsStore);
orderStatusStore[key] = 'geannuleerd';
geannuleerdAtStore[key] = entry.cancelledAt;
saveOrderStatus(orderStatusStore);
saveGeannuleerdAt(geannuleerdAtStore);
res.json({ ok: true });
} catch(e) {
const detail = e.response ? JSON.stringify(e.response.data) : e.message;
console.error('trunkrs/cancel-label error for order ' + orderNumber + ':', detail);
res.status(500).json({ error: 'Label annuleren mislukt: ' + detail });
}
});

// Haalt de actuele status (state.code) live op bij Trunkrs voor alle bekende
// labels (behalve al geannuleerde) en werkt trunkrsLabelsStore bij. Bedoeld
// voor de "STATUS"-kolom in "Gecreëerde labels" en "Verzonden" - Pieter wil
// deze gevuld zien vanuit het Trunkrs-portaal i.p.v. een statische waarde.
// Fase-2-webhooks (automatisch, zie project-notities) zijn nog niet gebouwd;
// dit endpoint pollt op aanvraag (bv. bij het openen van een tabblad) i.p.v.
// continu op de achtergrond, om binnen de Trunkrs-rate-limits te blijven.
// Hoe lang blijven we een label meenemen in de refresh-poll hieronder -
// zonder afkap wordt dit elke keer dat iemand "Gecreëerde labels" of
// "Verzonden" opent een lookup bij Trunkrs voor ELK label dat ooit is
// aangemaakt, ook labels van maanden geleden die allang bezorgd zijn. Dat
// kost niets zolang de winkel klein is, maar schaalt met het totale aantal
// ooit aangemaakte labels i.p.v. met de dagelijkse drukte, en loopt zo op
// termijn tegen Trunkrs' eigen rate limit aan - precies het probleem dat we
// eerder al bij Lightspeed hadden (zie mapWithConcurrency hierboven).
// Op verzoek van Pieter (12-09-2026): een label stopt met pollen zodra het
// 14 dagen oud is (sowieso niet meer relevant), of zodra het al 12 uur
// geleden voor het eerst op "bezorgd" stond (nog een korte marge voor een
// eventuele latere statuscorrectie van Trunkrs, maar niet voor altijd).
const TRUNKRS_REFRESH_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const TRUNKRS_REFRESH_DELIVERED_GRACE_MS = 12 * 60 * 60 * 1000;

app.post('/api/trunkrs/refresh-statuses', async (req, res) => {
if (!TRUNKRS_API_KEY) return res.status(503).json({ error: 'TRUNKRS_API_KEY is niet ingesteld (Railway env var).' });
// force=true (alleen de "Statussen verversen"-knop op "Verzonden" stuurt dit
// mee) negeert de 12-uurs-"al bezorgd"-afkap hieronder: zonder die uitzondering
// deed die knop voor zo goed als alle zendingen op "Verzonden" niets, want
// die orders zijn doorgaans juist al langer dan 12u geleden bezorgd (op
// verzoek van Pieter, 2026-10-14). De 14-dagen-afkap blijft wel altijd
// gelden, ook bij een handmatige klik - die labels zijn sowieso niet meer
// relevant.
const force = !!(req.body && req.body.force);
const now = Date.now();
const keys = Object.keys(trunkrsLabelsStore).filter(function(k) {
const entry = trunkrsLabelsStore[k];
if (!entry || !entry.trunkrsNr || entry.cancelledAt) return false;
if (entry.createdAt && (now - new Date(entry.createdAt).getTime()) > TRUNKRS_REFRESH_MAX_AGE_MS) return false;
if (!force && entry.deliveredAt && (now - new Date(entry.deliveredAt).getTime()) > TRUNKRS_REFRESH_DELIVERED_GRACE_MS) return false;
return true;
});
let orderStatusChanged = false;
try {
await mapWithConcurrency(keys, 5, async function(key) {
const entry = trunkrsLabelsStore[key];
try {
const r = await axios.get(TRUNKRS_BASE_URL + '/shipments/' + entry.trunkrsNr, { headers: trunkrsHeaders() });
const data = (r.data && r.data.data) ? r.data.data : r.data;
if (data && data.state) entry.state = data.state;
const code = data && data.state && data.state.code;
// Peildatum voor de 12-uurs-afkap hierboven - alleen de eerste keer
// gezet (nooit overschrijven), anders schuift "12 uur na bezorgd" elke
// refresh weer op en stopt het nooit met pollen.
if (code && TRUNKRS_DELIVERED_CODES.indexOf(code) !== -1 && !entry.deliveredAt) {
entry.deliveredAt = new Date().toISOString();
}
// Voor de Insights-tab "Zendingen": onthoudt (alleen vooruit, nooit meer
// weg) of deze zending ooit op SHIPMENT_NOT_DELIVERED heeft gestaan - dat
// onderscheidt "in 1x bezorgd" van "bezorgd na nieuwe poging" zodra hij
// alsnog SHIPMENT_DELIVERED bereikt (zie aggregateZendingenInsights).
if (code === 'SHIPMENT_NOT_DELIVERED') {
entry.hadNotDeliveredAttempt = true;
}
// Automatische overgang "Gecreëerde labels" -> "Verzonden" zodra Trunkrs
// de zending voor het eerst fysiek scant (binnenkomst/sortering op hun
// warehouse) - op verzoek van Pieter (2026-08-29). Alleen vooruit, nooit
// een al op "geannuleerd" gezette order overschrijven.
if (code && TRUNKRS_WAREHOUSE_SCAN_OR_LATER_CODES.indexOf(code) !== -1 &&
orderStatusStore[key] !== 'geannuleerd' && orderStatusStore[key] !== 'verzonden') {
orderStatusStore[key] = 'verzonden';
// Zie verzondenAtStore hierboven - dit is het automatische (Trunkrs-scan)
// pad, naast de handmatige statuswissel in /api/order-status hieronder.
verzondenAtStore[key] = new Date().toISOString();
orderStatusChanged = true;
}
} catch (e) {
// 1 mislukte status-lookup mag de andere orders niet blokkeren.
console.error('refresh-statuses: status ophalen mislukt voor ' + key + ':', e.response ? JSON.stringify(e.response.data) : e.message);
}
});
saveTrunkrsLabels(trunkrsLabelsStore);
if (orderStatusChanged) { saveOrderStatus(orderStatusStore); saveVerzondenAt(verzondenAtStore); }
// Let op (fix 2-1-2027, gemeld door Pieter: "verversen duurt lang"): hier
// gingen voorheen trunkrsLabelsStore/orderStatusStore in hun GEHEEL mee
// terug - dus ook elk label dat ooit is aangemaakt, niet alleen de `keys`
// die deze aanroep daadwerkelijk bij Trunkrs heeft opgevraagd. Die twee
// stores groeien voor altijd door (nooit opgeschoond), dus dat antwoord
// werd met de tijd steeds groter en trager, terwijl de client
// (refreshTrunkrsStatuses in index.html) toch alleen naar labels[key]/
// orderStatus[key] voor de huidige allOrders kijkt. Labels die hierboven
// waren overgeslagen (te oud, of allang bezorgd en force=false) hadden
// toch al geen nieuwe data - hun al bekende _trunkrsLabel komt sowieso
// apart, via de gewone /api/orders-fetch-cyclus, opnieuw binnen.
const labelsSubset = {};
const statusSubset = {};
keys.forEach(function(k) {
labelsSubset[k] = trunkrsLabelsStore[k];
if (Object.prototype.hasOwnProperty.call(orderStatusStore, k)) statusSubset[k] = orderStatusStore[k];
});
res.json({ labels: labelsSubset, orderStatus: statusSubset });
} catch (e) {
res.status(500).json({ error: 'Statussen ophalen mislukt: ' + e.message });
}
});

app.post('/api/verzend-print-count', (req, res) => {
const { shippingMethod } = req.body || {};
if (!shippingMethod) return res.status(400).json({ error: 'shippingMethod verplicht' });
const current = (verzendCountStore[shippingMethod] || 0) + 1;
verzendCountStore[shippingMethod] = current;
saveVerzendCounts(verzendCountStore);
res.json({ ok: true, count: current });
});

// ============================================================================
// Insights-tab (op verzoek van Pieter, 1-1-2027, nagebouwd uit de Halalmeat-
// beheer-app): Zendingen/Inpakken/Bezorging. Bewust NIET nagebouwd: Marge,
// Marketing, Klantwaarde, Reviews - die vereisen databronnen die deze app
// niet heeft (inkoopprijzen, advertentieplatforms, meerjarige klantdata,
// Trustpilot/Google-koppeling), zie overleg met Pieter.
// ============================================================================

// Geeft het [startMs, endMs]-bereik voor "deze week" (vanaf afgelopen
// maandag 00:00 Nederlandse tijd) of "deze maand" (vanaf de 1e 00:00),
// tot nu. amsterdamMidnightUtcMs rekent Nederlandse middernacht correct om
// naar een UTC-tijdstip, incl. zomer-/wintertijd (via amsterdamParts/Intl).
function amsterdamMidnightUtcMs(y, m, d) {
const guessUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
const parts = amsterdamParts(new Date(guessUtc));
return guessUtc - parts.min * 60000;
}
function resolveInsightsPeriodRange(period) {
const now = new Date();
const nowParts = amsterdamParts(now);
if (period === 'week') {
const weekdayShort = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', weekday: 'short' }).format(now);
const isoDow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[weekdayShort] || 1;
const mondayMs = amsterdamMidnightUtcMs(nowParts.y, nowParts.m, nowParts.d) - (isoDow - 1) * 86400000;
return { startMs: mondayMs, endMs: now.getTime(), label: 'Deze week' };
}
const firstOfMonthMs = amsterdamMidnightUtcMs(nowParts.y, nowParts.m, 1);
return { startMs: firstOfMonthMs, endMs: now.getTime(), label: 'Deze maand' };
}

// --- Insights: "Zendingen" (bezorgprestatie, uit trunkrsLabelsStore) ------
// Bezorgdag = de dag waarop het label is aangemaakt (createdAt). Omdat LJ
// Verzending uitsluitend SAME_DAY/SAME_DAY_FOOD/SAME_DAY_FROZEN_FOOD-
// zendingen aanmaakt (zie bepaalTrunkrsService), valt dit in de praktijk
// vrijwel altijd samen met de daadwerkelijke bezorgdag - en is dit, anders
// dan een nieuw apart datumveld, meteen bruikbaar voor alle al bestaande
// labels, niet pas voor nieuwe.
function aggregateZendingenInsights(startMs, endMs) {
let totaal = 0, inEenKeer = 0, bijBuren = 0, naPoging = 0, nietBezorgd = 0, onderweg = 0;
const perDag = {};
Object.keys(trunkrsLabelsStore).forEach(function(key) {
const e = trunkrsLabelsStore[key];
if (!e || !e.trunkrsNr || e.cancelledAt || !e.createdAt) return;
const t = new Date(e.createdAt).getTime();
if (isNaN(t) || t < startMs || t > endMs) return;
totaal++;
const code = e.state && e.state.code;
let bucket;
if (code === 'SHIPMENT_DELIVERED_TO_NEIGHBOR') { bucket = 'bijBuren'; bijBuren++; }
else if (code === 'SHIPMENT_DELIVERED') {
if (e.hadNotDeliveredAttempt) { bucket = 'naPoging'; naPoging++; }
else { bucket = 'inEenKeer'; inEenKeer++; }
} else if (code === 'SHIPMENT_NOT_DELIVERED' || isTrunkrsProbleemCode(code)) { bucket = 'nietBezorgd'; nietBezorgd++; }
else { bucket = 'onderweg'; onderweg++; }
const dp = amsterdamParts(new Date(t));
const dagKey = dp.y + '-' + String(dp.m).padStart(2, '0') + '-' + String(dp.d).padStart(2, '0');
if (!perDag[dagKey]) perDag[dagKey] = { datum: dagKey, inEenKeer: 0, bijBuren: 0, naPoging: 0, nietBezorgd: 0, onderweg: 0, totaal: 0 };
perDag[dagKey][bucket]++;
perDag[dagKey].totaal++;
});
return {
totaal: totaal,
inEenKeer: inEenKeer,
bijBuren: bijBuren,
naPoging: naPoging,
nietBezorgd: nietBezorgd,
onderweg: onderweg,
inEenKeerPercentage: totaal ? Math.round((inEenKeer / totaal) * 1000) / 10 : 0,
perDag: Object.keys(perDag).sort().reverse().map(function(k) { return perDag[k]; })
};
}

// --- Insights: "Inpakken" (pack-prestatie, uit trunkrsLabelsStore + pack-errors) ---
// "Tijd per order" is een benadering (geen aparte start/eind-klokmeting
// bestaat in Pack & Go/Scan & Go): het tijdsverschil tussen 2 opeenvolgende
// printedAt-tijdstippen van dezelfde inpakker op dezelfde dag, met
// tussenpozen > 20 minuten uitgesloten (dan is het een pauze, geen inpaktijd).
const INSIGHTS_PACKTIJD_MAX_GAP_MS = 20 * 60 * 1000;
function aggregateInpakkenInsights(startMs, endMs) {
const perInpakker = {};
const tijdenPerInpakkerPerDag = {};
let totaalIngepakt = 0;
Object.keys(trunkrsLabelsStore).forEach(function(key) {
const e = trunkrsLabelsStore[key];
if (!e || !e.printedBy || !e.printedAt) return;
const t = new Date(e.printedAt).getTime();
if (isNaN(t) || t < startMs || t > endMs) return;
totaalIngepakt++;
const naam = e.printedBy;
if (!perInpakker[naam]) perInpakker[naam] = { ingepakt: 0, fouten: 0 };
perInpakker[naam].ingepakt++;
const dp = amsterdamParts(new Date(t));
const dagKey = dp.y + '-' + String(dp.m).padStart(2, '0') + '-' + String(dp.d).padStart(2, '0');
if (!tijdenPerInpakkerPerDag[naam]) tijdenPerInpakkerPerDag[naam] = {};
if (!tijdenPerInpakkerPerDag[naam][dagKey]) tijdenPerInpakkerPerDag[naam][dagKey] = [];
tijdenPerInpakkerPerDag[naam][dagKey].push(t);
});
let totaalFouten = 0;
(packErrorsStore || []).forEach(function(f) {
const t = f && f.createdAt ? new Date(f.createdAt).getTime() : NaN;
if (isNaN(t) || t < startMs || t > endMs) return;
totaalFouten++;
const naam = f.inpakker || 'Onbekend';
if (!perInpakker[naam]) perInpakker[naam] = { ingepakt: 0, fouten: 0 };
perInpakker[naam].fouten++;
});
const nowParts = amsterdamParts(new Date());
const vandaagKey = nowParts.y + '-' + String(nowParts.m).padStart(2, '0') + '-' + String(nowParts.d).padStart(2, '0');
let actiefVandaag = 0;
Object.keys(perInpakker).forEach(function(naam) {
var dagen = tijdenPerInpakkerPerDag[naam] || {};
if (dagen[vandaagKey] && dagen[vandaagKey].length) actiefVandaag++;
var deltas = [];
Object.keys(dagen).forEach(function(dagKey) {
var tijden = dagen[dagKey].slice().sort(function(a, b) { return a - b; });
for (var i = 1; i < tijden.length; i++) {
var gap = tijden[i] - tijden[i - 1];
if (gap > 0 && gap <= INSIGHTS_PACKTIJD_MAX_GAP_MS) deltas.push(gap);
}
});
perInpakker[naam].minutenPerOrder = deltas.length ? Math.round((deltas.reduce(function(a, b) { return a + b; }, 0) / deltas.length / 60000) * 10) / 10 : null;
});
const perInpakkerArr = Object.keys(perInpakker).sort().map(function(naam) {
var p = perInpakker[naam];
return {
naam: naam,
ingepakt: p.ingepakt,
fouten: p.fouten,
foutpercentage: p.ingepakt ? Math.round((p.fouten / p.ingepakt) * 1000) / 10 : 0,
minutenPerOrder: p.minutenPerOrder != null ? p.minutenPerOrder : null
};
});
return {
totaalIngepakt: totaalIngepakt,
totaalFouten: totaalFouten,
foutpercentage: totaalIngepakt ? Math.round((totaalFouten / totaalIngepakt) * 1000) / 10 : 0,
actiefVandaag: actiefVandaag,
perInpakker: perInpakkerArr
};
}

// --- Insights: "Bezorging" (leverkeuze klant, uit verzendkeuze-log) ------
// Bouwt pas historie op vanaf het moment dat deze PR live gaat (zie
// verzendkeuzeLogStore hierboven) - bestaande orders van vóór die datum
// staan hier nog niet in.
const INSIGHTS_CARRIER_LABELS = { trunkrs: 'Trunkrs (avond)', chillbill: 'Chill-Bill (dag)', postnl: 'PostNL', afhalen: 'Afhalen bij LeJean', onbekend: 'Onbekend' };
const INSIGHTS_WEEKDAG_NAMEN = ['Maandag', 'Dinsdag', 'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag'];
function aggregateBezorgingInsights(startMs, endMs) {
const perCarrier = {};
const perWeekdag = {};
let totaal = 0, dagenVooruitSom = 0, dagenVooruitCount = 0;
Object.keys(verzendkeuzeLogStore).forEach(function(key) {
const e = verzendkeuzeLogStore[key];
const t = e && e.loggedAt ? new Date(e.loggedAt).getTime() : NaN;
if (!e || isNaN(t) || t < startMs || t > endMs) return;
totaal++;
const carrier = e.isPickup ? 'afhalen' : (e.carrier || 'onbekend');
perCarrier[carrier] = (perCarrier[carrier] || 0) + 1;
if (e.gewenstDatum) {
const gdMs = Date.UTC(e.gewenstDatum.y, e.gewenstDatum.m - 1, e.gewenstDatum.d);
const dow = new Date(gdMs).getUTCDay();
const isoDow = dow === 0 ? 7 : dow;
perWeekdag[isoDow] = (perWeekdag[isoDow] || 0) + 1;
if (e.orderCreatedAt) {
const orderMs = new Date(e.orderCreatedAt).getTime();
const dagen = Math.round((gdMs - orderMs) / 86400000);
if (!isNaN(dagen) && dagen >= 0) { dagenVooruitSom += dagen; dagenVooruitCount++; }
}
}
});
const perCarrierArr = Object.keys(perCarrier).map(function(c) {
return { carrier: c, label: INSIGHTS_CARRIER_LABELS[c] || c, aantal: perCarrier[c], percentage: totaal ? Math.round((perCarrier[c] / totaal) * 1000) / 10 : 0 };
}).sort(function(a, b) { return b.aantal - a.aantal; });
const perWeekdagArr = [1, 2, 3, 4, 5, 6, 7].map(function(d) { return { dag: INSIGHTS_WEEKDAG_NAMEN[d - 1], aantal: perWeekdag[d] || 0 }; });
return {
totaal: totaal,
perCarrier: perCarrierArr,
perWeekdag: perWeekdagArr,
gemiddeldDagenVooruit: dagenVooruitCount ? Math.round((dagenVooruitSom / dagenVooruitCount) * 10) / 10 : null
};
}

app.get('/api/insights', (req, res) => {
const period = req.query.period === 'week' ? 'week' : 'month';
const range = resolveInsightsPeriodRange(period);
res.json({
period: period,
periodLabel: range.label,
zendingen: aggregateZendingenInsights(range.startMs, range.endMs),
inpakken: aggregateInpakkenInsights(range.startMs, range.endMs),
bezorging: aggregateBezorgingInsights(range.startMs, range.endMs)
});
});

// Meldt een inpakfout (zie PACK_ERRORS_FILE hierboven). Net als in Halalmeat
// wordt de inpakker automatisch opgezocht (niet handmatig gekozen) - we
// zoeken op wie de bestelling als laatst heeft geprint/ingepakt. Is dat
// onbekend (bv. een order van vóór dit label bestond), dan loggen we de fout
// toch gewoon onder "Onbekend" i.p.v. de melding te weigeren.
app.post('/api/pack-errors', (req, res) => {
const { orderNumber, reden, toelichting } = req.body || {};
if (!orderNumber) return res.status(400).json({ error: 'Bestelnummer is verplicht.' });
if (!reden) return res.status(400).json({ error: "Kies wat er mis ging." });
const key = bareOrderNumberKey(orderNumber);
const label = trunkrsLabelsStore[key];
const inpakker = (label && label.printedBy) || 'Onbekend';
const ordNummer = String(orderNumber).toUpperCase().startsWith('ORD') ? String(orderNumber).toUpperCase() : 'ORD' + orderNumber;
packErrorsStore.unshift({
orderNumber: ordNummer,
inpakker: inpakker,
reden: String(reden),
toelichting: toelichting ? String(toelichting).slice(0, 500) : '',
createdAt: new Date().toISOString()
});
savePackErrors(packErrorsStore);
res.json({ ok: true, inpakker: inpakker });
});

app.get('/api/pack-errors', (req, res) => {
const period = req.query.period === 'week' ? 'week' : 'month';
const range = resolveInsightsPeriodRange(period);
const items = (packErrorsStore || []).filter(function(f) {
const t = f && f.createdAt ? new Date(f.createdAt).getTime() : NaN;
return !isNaN(t) && t >= range.startMs && t <= range.endMs;
});
res.json({ items: items });
});

app.listen(PORT, () => console.log('LJ Verzending running on port ' + PORT));
