/* =============================================================================
   GlassDeck v1 – app.js
   Ren JavaScript, ingen byggeverktøy og ingen avhengigheter.

   Innhold:
     0.  Hjelpefunksjoner (DOM, tid, lagring, toast, feil)
     1.  Innstillinger
     2.  Fargepalett fra coverbilde (dynamisk bakgrunnsglød)
     3.  Demo-data (fiktive spor med genererte cover)
     4.  Player – felles tilstand og visning
     5.  Motorer:  DemoEngine · Spotify (PKCE + Web API) · SoundCloud (Widget API)
     6.  Library – lister, søk og navigasjon i venstre kolonne
     7.  UI-bindinger (knapper, slidere, innstillinger, hurtigtaster)
     8.  Oppstart

   Slik henger det sammen:
     Library viser spor/spillelister  →  klikk  →  riktig «motor» spiller sporet
     Motoren rapporterer tilbake til Player  →  Player oppdaterer hele grensesnittet.
   ============================================================================= */

'use strict';


/* =============================================================================
   0. HJELPEFUNKSJONER
   ============================================================================= */

const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/** 214000 ms → "3:34" */
function fmtTime(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Enkel, deterministisk hash av en tekst → heltall (brukes til reservefarger). */
function hashString(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Liten wrapper rundt localStorage. Alle nøkler får prefikset «glassdeck.». */
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem('glassdeck.' + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('glassdeck.' + key, JSON.stringify(value)); } catch { /* privat modus e.l. */ }
  },
  del(key) {
    try { localStorage.removeItem('glassdeck.' + key); } catch { /* ignorer */ }
  },
};

/** Kort melding nederst på skjermen. */
let toastTimer = 0;
function toast(message, ms = 4200) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), ms);
}

/** Feil fra Spotify-API-et med HTTP-status og (ev.) årsakskode. */
class ApiError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
  }
}

/** Gjør en feil om til en forståelig norsk melding. */
function errorText(e) {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'Økten er utløpt. Logg inn med Spotify på nytt.';
    if (e.status === 403) return 'Spotify avslo forespørselen (403). Styring av avspilling krever Premium, og kontoen må være godkjent som bruker av appen din i Spotify Dashboard.';
    if (e.status === 404 && e.reason === 'NO_ACTIVE_DEVICE') return 'Fant ingen aktiv Spotify-enhet. Åpne Spotify på mobil eller PC, spill noe i noen sekunder, og prøv igjen.';
    if (e.status === 429) return 'For mange forespørsler til Spotify. Vent litt og prøv igjen.';
    return `Spotify-feil (${e.status}): ${e.message}`;
  }
  return e?.message || 'Noe gikk galt.';
}

/** Kjører en handling og viser en toast i stedet for å krasje hvis den feiler. */
async function guard(fn) {
  try { return await fn(); }
  catch (e) { console.error(e); toast(errorText(e)); }
}


/* =============================================================================
   1. INNSTILLINGER
   Lagres i localStorage. Redirect URI foreslås fra adressen siden kjører på.
   ============================================================================= */

const defaultRedirectUri = () => location.origin + location.pathname;

const settings = {
  clientId:       store.get('clientId', ''),
  redirectUri:    store.get('redirectUri', '') || defaultRedirectUri(),
  rememberVolume: store.get('rememberVolume', true),
  glow:           store.get('glow', true),
  trayMinimize:   store.get('trayMinimize', false),
  autostart:      store.get('autostart', false),
};

/**
 * Sender en endring videre til en eventuell skrivebordsinnpakning.
 *  - Egendefinert event:  window.addEventListener('glassdeck:setting', e => …)
 *  - Eller et objekt:     window.glassdeckNative = { setSetting(key, value) { … } }
 * I ren nettleser gjør dette ingenting, men verdien er lagret.
 */
function emitSetting(key, value) {
  window.dispatchEvent(new CustomEvent('glassdeck:setting', { detail: { key, value } }));
  try { window.glassdeckNative?.setSetting?.(key, value); } catch (e) { console.warn(e); }
}


/* =============================================================================
   2. FARGEPALETT FRA COVERBILDE
   Vi tegner bildet i 32×32 piksler, grupperer pikslene etter fargetone og
   velger de tre mest «fargerike» gruppene. Resultatet blir CSS-variabler som
   styrer bakgrunnsgløden. Hvis bildet ikke kan leses (CORS), brukes en
   reservepalett utledet fra bilde-adressen.
   ============================================================================= */

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  const d = max - min;
  if (d) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r)      h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else                h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

const hueDist = (a, b) => { const d = Math.abs(a - b); return Math.min(d, 1 - d); };

/** Gjør en HSL-farge «glødvennlig»: mettet og middels lys, slik at den lyser på mørk bunn. */
const toGlowCss = (h, s, l) =>
  `hsl(${Math.round(h * 360)} ${Math.round(clamp(s, 0.55, 0.9) * 100)}% ${Math.round(clamp(l, 0.42, 0.62) * 100)}%)`;

function paletteFromPixels(px) {
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  let tr = 0, tg = 0, tb = 0, tn = 0;

  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 200) continue;               // hopp over gjennomsiktige piksler
    const r = px[i], g = px[i + 1], b = px[i + 2];
    tr += r; tg += g; tb += b; tn++;
    const [h, s, l] = rgbToHsl(r, g, b);
    if (l < 0.1 || l > 0.93 || s < 0.18) continue; // hopp over nesten svart/hvitt/grått
    const w = s * (1 - Math.abs(l - 0.5) * 1.4) + 0.001;
    const bk = buckets[Math.min(11, Math.floor(h * 12))];
    bk.w += w; bk.r += r * w; bk.g += g * w; bk.b += b * w;
  }

  // Plukk opptil tre klart forskjellige fargetoner
  const picked = [];
  for (const bk of buckets.filter(b => b.w > 0).sort((a, b) => b.w - a.w)) {
    const hsl = rgbToHsl(bk.r / bk.w, bk.g / bk.w, bk.b / bk.w);
    if (picked.every(p => hueDist(p[0], hsl[0]) > 0.07)) picked.push(hsl);
    if (picked.length === 3) break;
  }

  // Svart-hvitt cover: bruk en rolig blåtone med omtrent samme lysstyrke
  if (!picked.length) {
    const lum = tn ? (tr + tg + tb) / (3 * tn) / 255 : 0.4;
    picked.push([0.62, 0.3, clamp(lum, 0.3, 0.6)]);
  }

  // Mangler farger? Lag naboer ved å rotere fargetonen litt
  const shifts = [0.08, -0.1];
  while (picked.length < 3) {
    const base = picked[0];
    picked.push([(base[0] + shifts[picked.length - 1] + 1) % 1, base[1], base[2]]);
  }
  return picked.map(([h, s, l]) => toGlowCss(h, s, l));
}

/** Reservepalett når bildet ikke kan leses: utledes av en hash av adressen. */
function fallbackPalette(seed) {
  const h = (hashString(String(seed)) % 360) / 360;
  return [toGlowCss(h, 0.7, 0.55), toGlowCss((h + 0.12) % 1, 0.7, 0.5), toGlowCss((h + 0.55) % 1, 0.6, 0.5)];
}

const paletteCache = new Map();

/** Henter palett for et bilde (med cache). Løser alltid, aldri avvist. */
function extractPalette(url) {
  if (!url) return Promise.resolve(fallbackPalette('tom'));
  if (paletteCache.has(url)) return Promise.resolve(paletteCache.get(url));

  return new Promise(resolve => {
    const done = colors => { paletteCache.set(url, colors); resolve(colors); };
    const img = new Image();
    img.crossOrigin = 'anonymous';               // nødvendig for å lese piksler fra andre domener
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = c.height = 32;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 32, 32);
        done(paletteFromPixels(ctx.getImageData(0, 0, 32, 32).data));
      } catch { done(fallbackPalette(url)); }    // «tainted canvas»
    };
    img.onerror = () => done(fallbackPalette(url));
    img.src = url;
  });
}

/** Skriver paletten til CSS-variablene som bakgrunnen og aksentene bruker. */
function applyPalette([c1, c2, c3]) {
  const root = document.documentElement.style;
  root.setProperty('--glow-1', c1);
  root.setProperty('--glow-2', c2);
  root.setProperty('--glow-3', c3);
}


/* =============================================================================
   3. DEMO-DATA
   Fiktive spor og artister. Cover genereres som SVG så alt fungerer uten nett.
   ============================================================================= */

/** Lager et abstrakt cover (data-URI) av to farger. `n` varierer formene. */
function demoCover(c1, c2, n = 0) {
  const a = 90 + ((n * 53) % 180), b = 110 + ((n * 71) % 170);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">` +
    `<defs>` +
    `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>` +
    `<radialGradient id="r" cx=".25" cy=".2" r=".85"><stop offset="0" stop-color="#fff" stop-opacity=".38"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
    `</defs>` +
    `<rect width="400" height="400" fill="url(#g)"/>` +
    `<circle cx="${a + 120}" cy="${b + 90}" r="128" fill="${c2}" opacity=".55"/>` +
    `<circle cx="${a}" cy="${b - 20}" r="${60 + (n % 4) * 14}" fill="${c1}" opacity=".7"/>` +
    `<path d="M0 ${300 - (n % 3) * 20} Q 120 ${230 + (n % 5) * 12} 230 ${310 - (n % 4) * 10} T 400 ${260 + (n % 3) * 18} V400 H0Z" fill="#000" opacity=".22"/>` +
    `<rect width="400" height="400" fill="url(#r)"/>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** Cover når et ekte bilde mangler eller ikke kan lastes. */
function fallbackCover(seed) {
  const [c1, c2] = fallbackPalette(seed);
  return demoCover(c1, c2, hashString(String(seed)) % 11);
}

const DEMO = (() => {
  const track = (source, n, title, artist, seconds, c1, c2) => ({
    kind: 'track', id: `demo-${source}-${n}`, source, demo: true,
    title, artist, durationMs: seconds * 1000,
    cover: demoCover(c1, c2, n), uri: `demo:${source}:${n}`,
  });

  const spotify = [
    track('spotify', 1,  'Midnight Fjord',        'Nordlys Club',        214, '#2f6bff', '#b04bff'),
    track('spotify', 2,  'Glass Hours',           'Halvmåne',            187, '#ff5e8a', '#ffb347'),
    track('spotify', 3,  'Slow Static',           'Kari & the Parallels', 245, '#16c3b0', '#1b4fd6'),
    track('spotify', 4,  'Neon Tidevann',         'Vesperline',          203, '#ff3d9a', '#6a2cff'),
    track('spotify', 5,  'Aurora Receipt',        'Sølv Atlas',          231, '#4ade80', '#0ea5e9'),
    track('spotify', 6,  'Paper Satellites',      'Ludo Fenn',           176, '#f97316', '#e11d48'),
    track('spotify', 7,  'Kveldsrute',            'Mørk Safir',          262, '#7c3aed', '#0f172a'),
    track('spotify', 8,  'Everything Is Amber',   'Tove Lund',           198, '#fbbf24', '#b45309'),
    track('spotify', 9,  'Low Orbit Lullaby',     'Nordlys Club',        289, '#38bdf8', '#312e81'),
    track('spotify', 10, 'Fjellvind',             'Halvmåne',            221, '#34d399', '#065f46'),
    track('spotify', 11, 'Chrome Rain',           'Vesperline',          194, '#a78bfa', '#ec4899'),
    track('spotify', 12, 'Tilbake til sentrum',   'Sølv Atlas',          207, '#fb7185', '#7c2d12'),
  ];

  const soundcloud = [
    track('soundcloud', 1, 'Basement Tape #4',        'dj okra',           318, '#ff6a1f', '#7a1fff'),
    track('soundcloud', 2, 'Late Bus Home (edit)',    'mellomrom',         243, '#22d3ee', '#1e3a8a'),
    track('soundcloud', 3, 'Tape Hiss Waltz',         'fjordfunk',         276, '#f43f5e', '#fb923c'),
    track('soundcloud', 4, 'Sunday Resampler',        'ploppo',            191, '#84cc16', '#0d9488'),
    track('soundcloud', 5, 'Hazelnut Drone',          'grey volt',         402, '#d97706', '#44403c'),
    track('soundcloud', 6, 'Cold Open',               'mellomrom',         222, '#60a5fa', '#c026d3'),
    track('soundcloud', 7, 'Bedroom Festival Closer', 'dj okra',          355, '#e879f9', '#4c1d95'),
    track('soundcloud', 8, 'Vinyl Snow',              'fjordfunk',         209, '#e2e8f0', '#475569'),
  ];

  const playlist = (n, title, picks, c1, c2) => ({
    kind: 'playlist', id: `demo-pl-${n}`, source: 'spotify', demo: true,
    title, subtitle: `${picks.length} spor · Demo`, cover: demoCover(c1, c2, n + 20), tracks: picks,
  });

  const playlists = [
    playlist(1, 'Late night drive', spotify.slice(0, 5),                 '#6d28d9', '#0ea5e9'),
    playlist(2, 'Fokus – ingen tekst', [spotify[2], spotify[4], spotify[6], spotify[8]], '#0ea5e9', '#0f766e'),
    playlist(3, 'Søndagsfrokost', [spotify[7], spotify[9], spotify[1], spotify[11], spotify[5]], '#f59e0b', '#be123c'),
  ];

  return { spotify, soundcloud, playlists };
})();


/* =============================================================================
   4. PLAYER – felles tilstand og visning
   Én enkelt sannhetskilde for «hva spilles nå». Motorene (seksjon 5) endrer
   tilstanden via setTrack / setPlaying / setPosition / sync, og Player tegner
   grensesnittet. En 250 ms-klokke holder tidslinjen i gang mellom oppdateringer.
   ============================================================================= */

/** Kilde (Spotify/SoundCloud) og demo-modus, delt mellom Player og Library. */
const state = {
  source: store.get('source', 'spotify'),
  demo: true,          // settes riktig i boot()
};

const Player = {
  engine: null,        // aktiv motor (DemoEngine, Spotify eller SoundCloud)
  queue: [],
  index: -1,
  track: null,
  playing: false,
  posMs: 0,
  durMs: 0,
  volume: 70,
  lastTick: performance.now(),
  _seeking: false,     // true mens brukeren drar i tidslinjen
  _volTouched: 0,      // tidspunkt for siste volumendring fra bruker
  _coverToken: 0,

  /** Motoren som skal ta imot kommandoer akkurat nå. */
  activeEngine() {
    if (this.engine) return this.engine;
    if (state.demo) return DemoEngine;
    return Spotify.isLoggedIn() ? Spotify : null;
  },

  /* ---------- tilstandsendringer ---------- */

  setQueue(queue, index) { this.queue = queue; this.index = index; },

  setTrack(track) {
    this.track = track;
    this.durMs = track?.durationMs || 0;
    this.renderTrack();
  },

  setPlaying(playing) {
    this.playing = !!playing;
    this.lastTick = performance.now();
    this.renderTransport();
  },

  setPosition(ms) {
    this.posMs = clamp(ms, 0, this.durMs || Infinity);
    this.lastTick = performance.now();
    this.renderTime();
  },

  /** Brukes av motorer som får tilstand utenfra (Spotify-polling). */
  sync({ track, playing, posMs, durMs, volume }) {
    if (track && track.id !== this.track?.id) this.setTrack(track);
    if (durMs) this.durMs = durMs;
    if (typeof posMs === 'number' && !this._seeking) this.posMs = posMs;
    this.lastTick = performance.now();
    if (typeof playing === 'boolean') this.setPlaying(playing);
    if (typeof volume === 'number' && Date.now() - this._volTouched > 3000) setVolume(volume, { fromUser: false });
    this.renderTime();
  },

  /** Tilbake til «ingenting spilles». */
  reset() {
    this.queue = []; this.index = -1; this.track = null;
    this.playing = false; this.posMs = 0; this.durMs = 0;
    this.renderTrack(); this.renderTransport(); this.renderTime();
  },

  /* ---------- kommandoer fra UI ---------- */

  toggle() { const e = this.activeEngine(); if (e) guard(() => e.toggle()); },
  next()   { const e = this.activeEngine(); if (e) guard(() => e.next()); },
  prev()   { const e = this.activeEngine(); if (e) guard(() => e.prev()); },
  seek(ms) {
    this.setPosition(ms);
    const e = this.activeEngine();
    if (e) guard(() => e.seek(ms));
  },

  /* ---------- tegning ---------- */

  renderTrack() {
    const t = this.track;
    const coverEl = $('#cover');
    const cover = t?.cover || fallbackCover('tom');

    $('#title').textContent  = t ? t.title : 'Ingenting spilles';
    $('#artist').textContent = t ? t.artist : (state.demo ? 'Velg et spor i listen' : 'Logg inn eller start Demo Mode');
    $('#demoBadge').hidden = !(t && t.demo);
    document.title = t ? `${t.title} – ${t.artist} · GlassDeck` : 'GlassDeck';

    // Bytt cover med liten innfading
    coverEl.alt = t ? `Cover for ${t.title}` : '';
    if (coverEl.getAttribute('src') !== cover) {
      coverEl.onerror = () => { coverEl.onerror = null; coverEl.src = fallbackCover(t?.id || 'tom'); };
      coverEl.src = cover;
      coverEl.classList.remove('is-swapping');
      void coverEl.offsetWidth;                  // tvinger omstart av animasjonen
      coverEl.classList.add('is-swapping');
    }

    // Hent farger fra coveret. Token hindrer at et gammelt bilde overstyrer et nyere.
    const token = ++this._coverToken;
    extractPalette(cover).then(colors => { if (token === this._coverToken) applyPalette(colors); });

    Library.markActive();
    updateMediaSession(t);
    this.renderTransport();
    this.renderTime();
  },

  renderTransport() {
    document.body.classList.toggle('is-playing', this.playing);
    $('#playBtn').setAttribute('aria-label', this.playing ? 'Pause' : 'Spill av');
  },

  renderTime() {
    $('#timeDur').textContent = fmtTime(this.durMs);
    if (this._seeking) return;                   // ikke fight mot brukerens drag
    $('#timeCur').textContent = fmtTime(this.posMs);
    const seek = $('#seek');
    seek.value = this.durMs ? Math.round((this.posMs / this.durMs) * 1000) : 0;
    setFill(seek);
  },
};

/** Oppdaterer den fylte delen av en slider (CSS-variabelen --fill). */
function setFill(rangeEl) {
  const pct = ((rangeEl.value - rangeEl.min) / (rangeEl.max - rangeEl.min)) * 100;
  rangeEl.style.setProperty('--fill', pct + '%');
}

/** Klokka som flytter tidslinjen mellom motor-oppdateringer. */
setInterval(() => {
  const now = performance.now();
  const dt = now - Player.lastTick;
  Player.lastTick = now;
  if (!Player.playing || !Player.durMs) return;

  Player.posMs = Math.min(Player.durMs, Player.posMs + dt);
  Player.renderTime();
  if (Player.posMs >= Player.durMs - 50) Player.engine?.onEnded?.();
}, 250);

/** Setter volum i UI og (ved brukerhandling) sender det til motoren. */
let volTimer = 0;
let lastNonZeroVolume = 70;
function setVolume(percent, { fromUser = true } = {}) {
  const p = clamp(Math.round(percent), 0, 100);
  Player.volume = p;
  if (p > 0) lastNonZeroVolume = p;

  const el = $('#volume');
  el.value = p;
  setFill(el);
  document.body.classList.toggle('is-muted', p === 0);
  $('#muteBtn').setAttribute('aria-label', p === 0 ? 'Opphev demping' : 'Demp');

  if (!fromUser) return;
  Player._volTouched = Date.now();
  if (settings.rememberVolume) store.set('volume', p);
  clearTimeout(volTimer);                        // ikke send hver pikselbevegelse til API-et
  volTimer = setTimeout(() => { const e = Player.activeEngine(); if (e) guard(() => e.setVolume(p)); }, 150);
}

/** Systemets mediataster og låseskjerm (der nettleseren støtter det). */
function updateMediaSession(t) {
  if (!('mediaSession' in navigator) || !t) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist,
      artwork: t.cover && !t.cover.startsWith('data:') ? [{ src: t.cover, sizes: '512x512' }] : [],
    });
  } catch { /* ikke kritisk */ }
}


/* =============================================================================
   5. MOTORER
   Alle motorer har samme grensesnitt:
     play(track, queue, index) · toggle() · next() · prev() · seek(ms)
     setVolume(percent) · stop() · onEnded()
   ============================================================================= */

/* -----------------------------------------------------------------------------
   5a. DemoEngine – simulerer avspilling uten lyd
   ----------------------------------------------------------------------------- */

const DemoEngine = {
  name: 'demo',

  async play(track, queue, index) {
    Player.engine = this;
    Player.setQueue(queue, index);
    Player.setTrack(track);
    Player.setPosition(0);
    Player.setPlaying(true);
  },

  /** Laster første demospor «pauset» slik at hovedflaten ser levende ut med en gang. */
  preload() {
    const queue = DEMO[state.source] || DEMO.spotify;
    Player.engine = this;
    Player.setQueue(queue, 0);
    Player.setTrack(queue[0]);
    Player.setPosition(42000);
    Player.setPlaying(false);
  },

  toggle()      { Player.setPlaying(!Player.playing); },
  next()        { this._step(1); },
  prev()        { if (Player.posMs > 3000) Player.setPosition(0); else this._step(-1); },
  seek(ms)      { Player.setPosition(ms); },
  setVolume()   { /* ingen lyd å justere */ },
  stop()        { /* ingenting å rydde */ },
  onEnded()     { this._step(1); },

  _step(delta) {
    const q = Player.queue;
    if (!q.length) return;
    const i = (Player.index + delta + q.length) % q.length;
    this.play(q[i], q, i);
  },
};


/* -----------------------------------------------------------------------------
   5b. Spotify – PKCE OAuth + Web API
   Doc: https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow
   Ingen Client Secret trengs: i stedet sender vi en SHA-256-hash (challenge)
   av en tilfeldig verifier, og beviser til slutt at vi eier verifieren.
   ----------------------------------------------------------------------------- */

const SPOTIFY = {
  authUrl:  'https://accounts.spotify.com/authorize',
  tokenUrl: 'https://accounts.spotify.com/api/token',
  apiBase:  'https://api.spotify.com/v1',
  scopes: [
    'user-read-private',              // kontotype (Premium?) og visningsnavn
    'user-read-playback-state',       // «Now Playing», enheter og volum
    'user-read-currently-playing',
    'user-modify-playback-state',     // play/pause/neste/forrige/seek/volum
    'playlist-read-private',          // egne spillelister
    'playlist-read-collaborative',
  ],
};

/** Tilfeldig streng med tegn tillatt i PKCE (43–128 tegn). */
function randomString(length = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}

/** SHA-256 → base64url (uten polstring), slik PKCE krever. */
async function sha256Base64Url(plain) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plain));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const Spotify = {
  name: 'spotify',
  profile: null,               // { name, premium } etter innlogging
  _refreshing: null,
  _pollTimer: 0,
  _endPoll: false,

  /* ---------- innlogging ---------- */

  get token() { return store.get('spToken', null); },
  isLoggedIn() { return !!this.token; },

  /** Steg 1: send brukeren til Spotify for å godkjenne. */
  async login() {
    if (!settings.clientId) throw new Error('Lim inn Client ID fra Spotify Dashboard først.');
    if (!settings.redirectUri) throw new Error('Fyll inn Redirect URI.');
    if (!window.crypto?.subtle) {
      throw new Error('Nettleseren tillater ikke kryptering på denne adressen. Bruk https:// (f.eks. GitHub Pages) eller http://127.0.0.1.');
    }

    const verifier  = randomString(64);
    const challenge = await sha256Base64Url(verifier);
    const stateParam = randomString(16);         // beskytter mot forfalskede redirects (CSRF)

    // Verifieren må overleve sidebyttet til Spotify og tilbake
    sessionStorage.setItem('glassdeck.pkce', JSON.stringify({
      verifier, state: stateParam, clientId: settings.clientId, redirectUri: settings.redirectUri,
    }));

    const params = new URLSearchParams({
      client_id: settings.clientId,
      response_type: 'code',
      redirect_uri: settings.redirectUri,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state: stateParam,
      scope: SPOTIFY.scopes.join(' '),
    });
    location.assign(`${SPOTIFY.authUrl}?${params}`);
  },

  /** Steg 2: Spotify sender brukeren tilbake med ?code=… i adressen. Bytt koden mot tokens. */
  async handleRedirect() {
    const params = new URLSearchParams(location.search);
    const code = params.get('code');
    const error = params.get('error');
    if (!code && !error) return false;

    // Rydd adressen med en gang, så koden ikke blir liggende i historikken
    history.replaceState({}, '', location.pathname);

    const saved = JSON.parse(sessionStorage.getItem('glassdeck.pkce') || 'null');
    sessionStorage.removeItem('glassdeck.pkce');

    if (error) { toast(error === 'access_denied' ? 'Innloggingen ble avbrutt.' : `Spotify svarte med feil: ${error}`); return false; }
    if (!saved || saved.state !== params.get('state')) { toast('Innloggingen kunne ikke verifiseres. Prøv igjen.'); return false; }

    const data = await this._tokenRequest({
      client_id: saved.clientId,
      grant_type: 'authorization_code',
      code,
      redirect_uri: saved.redirectUri,
      code_verifier: saved.verifier,
    });
    this._storeToken(data, null, saved.clientId);
    return true;
  },

  /** Felles kall mot token-endepunktet. */
  async _tokenRequest(body) {
    const res = await fetch(SPOTIFY.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error_description || data.error || res.statusText);
    return data;
  },

  _storeToken(data, oldRefresh, clientId) {
    store.set('spToken', {
      access: data.access_token,
      refresh: data.refresh_token || oldRefresh,   // Spotify sender ikke alltid ny refresh-token
      expiresAt: Date.now() + (data.expires_in - 30) * 1000,
      clientId: clientId || this.token?.clientId || settings.clientId,
    });
  },

  /** Fornyer access-token med refresh-token. Flere samtidige kall deler ett løfte. */
  refresh() {
    if (this._refreshing) return this._refreshing;
    const t = this.token;
    if (!t?.refresh) { this.logout(); return Promise.reject(new ApiError(401, 'Ingen refresh-token')); }

    this._refreshing = this._tokenRequest({
      grant_type: 'refresh_token', refresh_token: t.refresh, client_id: t.clientId || settings.clientId,
    }).then(data => this._storeToken(data, t.refresh, t.clientId))
      .catch(err => { this.logout(); throw new ApiError(401, err.message); })
      .finally(() => { this._refreshing = null; });
    return this._refreshing;
  },

  logout() {
    store.del('spToken');
    this.profile = null;
    this.stopPolling();
    if (Player.engine === this) { Player.engine = null; Player.reset(); }
    updateSettingsUI();
  },

  /* ---------- API-kall ---------- */

  /** Kaller Web API-et. Fornyer token ved behov og prøver én gang til ved 401. */
  async api(path, { method = 'GET', body, retry = true } = {}) {
    let t = this.token;
    if (!t) throw new ApiError(401, 'Ikke innlogget');
    if (Date.now() >= t.expiresAt) { await this.refresh(); t = this.token; }

    const res = await fetch(SPOTIFY.apiBase + path, {
      method,
      headers: { Authorization: `Bearer ${t.access}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 && retry) { await this.refresh(); return this.api(path, { method, body, retry: false }); }
    if (res.status === 204) return null;         // «ingen innhold» (f.eks. ingen aktiv avspilling)

    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError(res.status, data?.error?.message || res.statusText, data?.error?.reason);
    return data;
  },

  async loadProfile() {
    const me = await this.api('/me');
    this.profile = { name: me.display_name || me.id, premium: me.product === 'premium' };
    updateSettingsUI();
  },

  /* ---------- bibliotek og søk ---------- */

  async getPlaylists() {
    const data = await this.api('/me/playlists?limit=50');
    return (data.items || []).filter(Boolean).map(mapSpotifyPlaylist);
  },

  async getPlaylistTracks(playlist) {
    const q = '?limit=100&market=from_token';
    let data;
    try {
      data = await this.api(`/playlists/${playlist.id}/tracks${q}`);
    } catch (e) {
      // Spotify har endret/omdøpt dette endepunktet for nye apper – prøv det nyere navnet
      if (![400, 403, 404].includes(e.status)) throw e;
      data = await this.api(`/playlists/${playlist.id}/items${q}`);
    }
    return (data.items || [])
      .map(it => it?.track || it?.item)
      .filter(t => t && !t.is_local && (t.type ? t.type === 'track' : String(t.uri).startsWith('spotify:track')))
      .map(t => ({ ...mapSpotifyTrack(t), contextUri: playlist.uri }));
  },

  async search(query) {
    // 10 per type er trygt innenfor Spotifys grenser for nye apper
    const data = await this.api(`/search?type=track,playlist&limit=10&q=${encodeURIComponent(query)}`);
    const tracks = (data.tracks?.items || []).filter(Boolean).map(mapSpotifyTrack);
    const playlists = (data.playlists?.items || []).filter(Boolean).map(mapSpotifyPlaylist);
    return { tracks, playlists };
  },

  /* ---------- «Now Playing»-polling ---------- */

  startPolling() {
    this.stopPolling();
    this.poll();
    this._pollTimer = setInterval(() => { if (!document.hidden) this.poll(); }, 5000);
  },
  stopPolling() { clearInterval(this._pollTimer); },

  /** Henter hva som spilles på kontoen og synkroniserer Player. */
  async poll() {
    if (state.demo || !this.isLoggedIn()) return;
    try {
      const s = await this.api('/me/player?additional_types=track,episode');
      if (!s || !s.item) return;                 // ingen aktiv enhet akkurat nå

      // Ikke overstyr hvis en annen motor (f.eks. SoundCloud) spiller akkurat nå
      const other = Player.engine && Player.engine !== this && Player.playing;
      if (other) return;

      Player.engine = this;
      Player.sync({
        track: mapSpotifyTrack(s.item),
        playing: s.is_playing,
        posMs: s.progress_ms,
        durMs: s.item.duration_ms,
        volume: s.device?.volume_percent,
      });
    } catch (e) {
      if (e.status !== 401) console.warn('Spotify-polling feilet:', e.message);
    }
  },

  /* ---------- avspillingskontroll ---------- */

  async play(track, queue, index) {
    // Spiller vi fra en spilleliste bruker vi «context» slik at Neste/Forrige følger listen.
    const body = track.contextUri
      ? { context_uri: track.contextUri, offset: { uri: track.uri } }
      : { uris: queue.slice(index, index + 50).map(t => t.uri) };

    try {
      await this.api('/me/player/play', { method: 'PUT', body });
    } catch (e) {
      // Ingen aktiv enhet: forsøk å flytte avspillingen til første tilgjengelige enhet
      if (e.status === 404 && await this._wakeDevice()) await this.api('/me/player/play', { method: 'PUT', body });
      else throw e;
    }

    Player.engine = this;
    Player.setQueue(queue, index);
    Player.setTrack(track);
    Player.setPosition(0);
    Player.setPlaying(true);
    setTimeout(() => this.poll(), 700);
  },

  async _wakeDevice() {
    const data = await this.api('/me/player/devices');
    const device = data?.devices?.[0];
    if (!device) return false;
    await this.api('/me/player', { method: 'PUT', body: { device_ids: [device.id], play: false } });
    await new Promise(r => setTimeout(r, 500));
    return true;
  },

  async toggle() {
    const wantPlay = !Player.playing;
    Player.setPlaying(wantPlay);                 // optimistisk oppdatering – føles umiddelbart
    try {
      await this.api(wantPlay ? '/me/player/play' : '/me/player/pause', { method: 'PUT' });
    } catch (e) {
      Player.setPlaying(!wantPlay);              // angre den optimistiske oppdateringen
      if (e.status === 404 && wantPlay && await this._wakeDevice()) {
        await this.api('/me/player/play', { method: 'PUT' });
        Player.setPlaying(true);
      } else if (e.status !== 403) throw e;      // 403 her betyr oftest «allerede i den tilstanden»
    }
    setTimeout(() => this.poll(), 600);
  },

  async next() { await this.api('/me/player/next', { method: 'POST' }); setTimeout(() => this.poll(), 500); },
  async prev() { await this.api('/me/player/previous', { method: 'POST' }); setTimeout(() => this.poll(), 500); },
  async seek(ms) { await this.api(`/me/player/seek?position_ms=${Math.round(ms)}`, { method: 'PUT' }); },
  async setVolume(p) { await this.api(`/me/player/volume?volume_percent=${p}`, { method: 'PUT' }); },

  /** Byttet vi til en annen motor, pauser vi Spotify så ikke to ting spiller samtidig. */
  stop() { this.api('/me/player/pause', { method: 'PUT' }).catch(() => {}); },

  /** Sporet er ferdig på klokka vår: spør Spotify hva som spiller nå (én gang). */
  onEnded() {
    if (this._endPoll) return;
    this._endPoll = true;
    setTimeout(() => { this._endPoll = false; this.poll(); }, 900);
  },
};

/** Spotify-objekter → GlassDecks egne, enkle former. */
function mapSpotifyTrack(t) {
  const images = t.album?.images || t.images || [];
  return {
    kind: 'track',
    id: t.id,
    source: 'spotify',
    title: t.name,
    artist: t.artists?.length ? t.artists.map(a => a.name).join(', ') : (t.show?.publisher || 'Spotify'),
    durationMs: t.duration_ms,
    cover: (images[1] || images[0])?.url || fallbackCover(t.id),
    uri: t.uri,
  };
}

function mapSpotifyPlaylist(p) {
  const total = p.tracks?.total ?? p.items?.total;
  return {
    kind: 'playlist',
    id: p.id,
    source: 'spotify',
    title: p.name,
    subtitle: [typeof total === 'number' ? `${total} spor` : null, p.owner?.display_name].filter(Boolean).join(' · '),
    cover: p.images?.[0]?.url || fallbackCover(p.id),
    uri: p.uri,
  };
}


/* -----------------------------------------------------------------------------
   5c. SoundCloud – via den offisielle innebygde spilleren (Widget API)
   SoundCloud åpner ikke nye API-nøkler, men Widget API-et kan styre avspilling
   av alle offentlige spor/spillelister som har en vanlig soundcloud.com-lenke.
   Docs: https://developers.soundcloud.com/docs/api/html5-widget
   ----------------------------------------------------------------------------- */

const SC_URL_RE = /^https?:\/\/((www|m)\.)?soundcloud\.com\/\S+/i;

const SoundCloud = {
  name: 'soundcloud',
  widget: null,
  url: null,
  tracks: [],

  /** Laster SoundClouds widget-bibliotek første gang det trengs. */
  ensureScript() {
    if (window.SC?.Widget) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://w.soundcloud.com/player/api.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Kunne ikke laste SoundCloud-spilleren. Sjekk nettforbindelsen.'));
      document.head.appendChild(s);
    });
  },

  /**
   * Laster en SoundCloud-lenke i en skjult spiller og returnerer sporene i den.
   * Avspilling starter ikke automatisk (nettlesere blokkerer det ofte).
   */
  async open(url) {
    await this.ensureScript();

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Fant ikke noe å spille på den lenken. Er den offentlig?')), 12000);

      const finish = () => {
        this.widget.getSounds(raw => {
          clearTimeout(timeout);
          if (!raw || !raw.length) return reject(new Error('Lenken inneholdt ingen spillbare spor.'));
          this.url = url;
          this.tracks = raw.map((s, i) => mapSoundCloudSound(s, i, url));
          this.widget.setVolume(Player.volume);
          resolve(this.tracks);
        });
      };

      if (!this.widget) {
        // Første gang: lag en skjult iframe. Den må ligge i DOM-en (ikke display:none) for at lyd skal virke.
        const iframe = document.createElement('iframe');
        iframe.allow = 'autoplay';
        iframe.title = 'SoundCloud-spiller (skjult)';
        iframe.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;border:0;left:-10px;bottom:0;';
        iframe.src = 'https://w.soundcloud.com/player/?' + new URLSearchParams({
          url, auto_play: 'false', visual: 'false', show_comments: 'false', hide_related: 'true',
        });
        document.body.appendChild(iframe);

        this.widget = window.SC.Widget(iframe);
        this._bindEvents();
        this.widget.bind(window.SC.Widget.Events.READY, finish);
      } else {
        this.widget.load(url, { auto_play: false, show_comments: false, hide_related: true, callback: finish });
      }
    });
  },

  _bindEvents() {
    const E = window.SC.Widget.Events;
    this.widget.bind(E.PLAY, () => {
      Player.setPlaying(true);
      // Spilleliste kan ha gått videre til neste spor av seg selv
      this.widget.getCurrentSoundIndex(i => {
        const t = this.tracks[i];
        if (t && t.id !== Player.track?.id) { Player.index = i; Player.setTrack(t); Player.setPosition(0); }
      });
    });
    this.widget.bind(E.PAUSE, () => Player.setPlaying(false));
    this.widget.bind(E.FINISH, () => Player.setPlaying(false));
    this.widget.bind(E.PLAY_PROGRESS, e => { if (Player.engine === this && !Player._seeking) Player.setPosition(e.currentPosition); });
  },

  async play(track, queue, index) {
    if (this.url !== track.scUrl) await this.open(track.scUrl);
    Player.engine = this;
    Player.setQueue(this.tracks, track.scIndex);
    Player.setTrack(track);
    Player.setPosition(0);
    this.widget.skip(track.scIndex);
    setTimeout(() => this.widget.play(), 250);   // skip() starter ikke alltid av seg selv
    Player.setPlaying(true);
  },

  toggle() { this.widget?.toggle(); },
  next()   { this.widget?.next(); },
  prev()   { if (Player.posMs > 3000) { this.widget?.seekTo(0); Player.setPosition(0); } else this.widget?.prev(); },
  seek(ms) { this.widget?.seekTo(ms); },
  setVolume(p) { this.widget?.setVolume(p); },
  stop()   { this.widget?.pause(); },
  onEnded() { /* widgeten sender FINISH/PLAY selv */ },
};

function mapSoundCloudSound(s, i, url) {
  const art = (s.artwork_url || s.user?.avatar_url || '').replace('-large', '-t500x500');
  return {
    kind: 'track',
    id: `sc-${s.id}`,
    source: 'soundcloud',
    title: s.title,
    artist: s.user?.username || 'SoundCloud',
    durationMs: s.duration,
    cover: art || fallbackCover(s.id),
    uri: s.permalink_url,
    scUrl: url,
    scIndex: i,
  };
}


/* =============================================================================
   6. LIBRARY – listen i venstre kolonne
   Holder styr på hva som vises (rot, søk, åpnet spilleliste) og tegner listen.
   Hver ny forespørsel får et «token»; svar fra utdaterte forespørsler forkastes.
   ============================================================================= */

/** Overskrift i listen. */
const heading = title => ({ kind: 'heading', title });

const Library = {
  current: { title: '', items: [], status: '' },
  nav: [],              // stakk med tidligere visninger (for «Tilbake»)
  token: 0,

  /** Setter ny visning og tegner den. */
  set(view) {
    this.current = { title: '', items: [], status: '', ...view };
    this.render();
  },

  /* ---------- visninger ---------- */

  /** Rotvisning for valgt kilde. */
  async showRoot() {
    const my = ++this.token;
    this.nav = [];
    const src = state.source;
    this.set({ title: src === 'spotify' ? 'Spillelister' : 'SoundCloud', status: 'Laster …' });

    try {
      let items = [], status = '';

      if (state.demo) {
        items = src === 'spotify'
          ? [heading('Spillelister'), ...DEMO.playlists, heading('Populære spor'), ...DEMO.spotify]
          : [heading('Demo-spor'), ...DEMO.soundcloud];
      } else if (src === 'spotify') {
        if (!Spotify.isLoggedIn()) status = 'Logg inn med Spotify i innstillingene, eller start Demo Mode.';
        else {
          const lists = await Spotify.getPlaylists();
          items = lists.length ? [heading('Dine spillelister'), ...lists] : [];
          status = lists.length ? '' : 'Fant ingen spillelister på kontoen din. Prøv å søke i stedet.';
        }
      } else {
        const links = store.get('scLinks', []);
        items = links.length ? [heading('Dine SoundCloud-lenker'), ...links] : [];
        status = links.length ? '' : 'Lim inn lenken til et SoundCloud-spor eller en spilleliste i søkefeltet og trykk Enter.';
      }

      if (my !== this.token) return;
      this.set({ title: src === 'spotify' ? 'Spillelister' : 'SoundCloud', items, status });
    } catch (e) {
      if (my !== this.token) return;
      this.set({ title: 'Spillelister', status: errorText(e) });
    }
  },

  /** Søk i valgt kilde. Tom tekst gir rotvisningen. */
  async search(query) {
    const q = query.trim();
    if (!q) return this.showRoot();

    const my = ++this.token;
    this.nav = [];
    const src = state.source;
    const title = `Søk: ${q}`;

    try {
      let items = [], status = '';

      if (state.demo || src === 'soundcloud') {
        // Lokalt filter: demo-data (begge kilder) eller lagrede SoundCloud-lenker
        const needle = q.toLowerCase();
        const pool = state.demo
          ? (src === 'spotify' ? [...DEMO.playlists, ...DEMO.spotify] : DEMO.soundcloud)
          : store.get('scLinks', []);
        items = pool.filter(i => `${i.title} ${i.artist || ''} ${i.subtitle || ''}`.toLowerCase().includes(needle));
        if (!items.length) status = (!state.demo && src === 'soundcloud')
          ? 'Ingen treff i lagrede lenker. Lim inn en soundcloud.com-lenke og trykk Enter for å åpne den.'
          : 'Ingen treff.';
      } else {
        if (!Spotify.isLoggedIn()) status = 'Logg inn med Spotify for å søke.';
        else {
          this.set({ title, status: 'Søker …' });
          const { tracks, playlists } = await Spotify.search(q);
          items = [
            ...(tracks.length ? [heading('Spor'), ...tracks] : []),
            ...(playlists.length ? [heading('Spillelister'), ...playlists] : []),
          ];
          if (!items.length) status = 'Ingen treff.';
        }
      }

      if (my !== this.token) return;
      this.set({ title, items, status });
    } catch (e) {
      if (my !== this.token) return;
      this.set({ title, status: errorText(e) });
    }
  },

  /** Åpner en spilleliste (demo, Spotify eller SoundCloud-lenke). */
  async open(item) {
    const my = ++this.token;
    this.nav.push(this.current);
    this.set({ title: item.title, status: 'Laster …', canBack: true });

    try {
      let tracks;
      if (item.demo)         tracks = item.tracks;
      else if (item.scUrl)   tracks = await SoundCloud.open(item.scUrl);
      else                   tracks = await Spotify.getPlaylistTracks(item);

      if (my !== this.token) return;
      this.set({ title: item.title, items: tracks, status: tracks.length ? '' : 'Spillelisten er tom.' });
    } catch (e) {
      if (my !== this.token) return;
      this.set({ title: item.title, status: errorText(e) });
    }
  },

  /** Åpner en SoundCloud-URL limt inn i søkefeltet. */
  async openSoundCloudUrl(url) {
    const my = ++this.token;
    this.nav = [];
    this.set({ title: 'SoundCloud', status: 'Henter fra SoundCloud …' });
    try {
      const tracks = await SoundCloud.open(url);
      if (my !== this.token) return;

      const title = tracks.length > 1 ? `Spilleliste · ${tracks.length} spor` : tracks[0].title;
      this.set({ title, items: tracks });
      rememberSoundCloudLink(url, title, tracks);
    } catch (e) {
      if (my !== this.token) return;
      this.set({ title: 'SoundCloud', status: errorText(e) });
    }
  },

  back() {
    const prev = this.nav.pop();
    if (!prev) return this.showRoot();
    this.token++;
    this.current = prev;
    this.render();
  },

  /* ---------- tegning ---------- */

  render() {
    const { title, items, status } = this.current;
    $('#listTitle').textContent = title;
    $('#backBtn').hidden = this.nav.length === 0;
    $('#listStatus').textContent = status || '';

    const list = $('#trackList');
    list.textContent = '';
    const frag = document.createDocumentFragment();

    items.forEach((item, index) => {
      const li = document.createElement('li');

      if (item.kind === 'heading') {
        li.className = 'list-heading';
        li.textContent = item.title;
        frag.appendChild(li);
        return;
      }

      // <button class="item"> [cover] [tittel + undertekst] [varighet / pil] </button>
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'item';
      btn.dataset.index = index;
      btn.dataset.id = item.id;

      const img = document.createElement('img');
      img.className = 'item-cover';
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = item.cover || fallbackCover(item.id);
      img.onerror = () => { img.onerror = null; img.src = fallbackCover(item.id); };

      const text = document.createElement('span');
      text.className = 'item-text';
      const t = document.createElement('span');
      t.className = 'item-title';
      t.textContent = item.title;
      const sub = document.createElement('span');
      sub.className = 'item-sub';
      sub.textContent = item.kind === 'playlist' ? (item.subtitle || 'Spilleliste') : item.artist;
      text.append(t, sub);

      const end = document.createElement('span');
      end.className = 'item-dur';
      if (item.kind === 'playlist') {
        end.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-chevron"/></svg>';
      } else {
        end.textContent = fmtTime(item.durationMs);
      }

      btn.append(img, text, end);
      li.appendChild(btn);
      frag.appendChild(li);
    });

    list.appendChild(frag);
    this.markActive();
  },

  /** Markerer sporet som spilles nå. */
  markActive() {
    const id = Player.track?.id;
    $$('#trackList .item').forEach(el => el.classList.toggle('is-active', !!id && el.dataset.id === id));
  },
};

/** Husker de siste SoundCloud-lenkene lokalt (maks 20). */
function rememberSoundCloudLink(url, title, tracks) {
  const first = tracks[0];
  const entry = {
    kind: 'playlist', id: 'scl-' + hashString(url), source: 'soundcloud', scUrl: url,
    title, subtitle: tracks.length > 1 ? `${tracks.length} spor · ${first.artist}` : first.artist,
    cover: first.cover.startsWith('data:') ? '' : first.cover,
  };
  const links = store.get('scLinks', []).filter(l => l.id !== entry.id);
  links.unshift(entry);
  store.set('scLinks', links.slice(0, 20));
}

/** Klikk på et spor i listen → riktig motor spiller det, med resten av listen som kø. */
async function playTrack(track) {
  const queue = Library.current.items.filter(i => i.kind === 'track');
  const index = Math.max(0, queue.findIndex(t => t.id === track.id));
  const engine = track.demo ? DemoEngine : (track.source === 'soundcloud' ? SoundCloud : Spotify);

  if (Player.engine && Player.engine !== engine) Player.engine.stop?.();
  await guard(() => engine.play(track, queue, index));
}


/* =============================================================================
   7. UI-BINDINGER
   ============================================================================= */

/** Slår Demo Mode av eller på og tilpasser resten av UI-et. */
function setDemo(on) {
  Player.engine?.stop?.();
  Player.engine = null;
  Player.reset();

  state.demo = on;
  store.set('demo', on);

  if (on) DemoEngine.preload();
  else if (Spotify.isLoggedIn()) Spotify.startPolling();

  updateSettingsUI();
  Library.showRoot();
}

/** Oppdaterer innstillingspanelet (status, knapper, brytere). */
function updateSettingsUI() {
  const loggedIn = Spotify.isLoggedIn();
  const status = $('#spStatus');

  if (loggedIn) {
    const p = Spotify.profile;
    status.className = 'status ok';
    status.textContent = p
      ? `Innlogget som ${p.name}${p.premium ? ' (Premium)' : ' – uten Premium kan GlassDeck vise, men ikke styre avspilling.'}`
      : 'Innlogget.';
  } else {
    status.className = 'status';
    status.textContent = 'Ikke innlogget.';
  }

  $('#loginBtn').hidden = loggedIn;
  $('#logoutBtn').hidden = !loggedIn;
  $('#demoBtn').textContent = state.demo ? 'Avslutt Demo Mode' : 'Start Demo Mode';
}

/** Forklarer hvorfor en Redirect URI ikke vil fungere (de vanligste feilene). */
function updateRedirectHint() {
  const uri = $('#redirectUri').value.trim();
  let msg = 'Må stå nøyaktig likt i Spotify Dashboard (Edit settings → Redirect URIs).';

  if (location.protocol === 'file:') {
    msg = 'Du har åpnet siden som en fil. Start en lokal server (f.eks. «python -m http.server» i mappen) eller bruk GitHub Pages.';
  } else if (/^https?:\/\/localhost\b/i.test(uri)) {
    msg = 'Spotify godtar ikke «localhost». Åpne siden som http://127.0.0.1:PORT og bruk den adressen her.';
  } else if (/^http:\/\//i.test(uri) && !/^http:\/\/(127\.0\.0\.1|\[::1\])/i.test(uri)) {
    msg = 'Spotify krever https://, unntatt for http://127.0.0.1. Bruk f.eks. GitHub Pages.';
  } else {
    msg += ' Gyldig: https://… eller http://127.0.0.1:PORT/…';
  }
  $('#redirectHint').textContent = msg;
}

/** Åpner og lukker innstillingsskuffen. «inert» gjør innholdet utilgjengelig for tastatur når den er lukket. */
function toggleSettings(open) {
  const panel = $('#settingsPanel');
  panel.classList.toggle('is-open', open);
  panel.inert = !open;
  $('#settingsOpen').setAttribute('aria-expanded', String(open));
  if (open) $('#clientId').focus({ preventScroll: true });
  else $('#settingsOpen').focus({ preventScroll: true });
}

/** Aktiv kilde-fane + søkefeltets plassholder. */
function renderSource() {
  const spotify = state.source === 'spotify';
  $$('.source-btn').forEach(btn => {
    const active = btn.dataset.source === state.source;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#searchInput').placeholder = spotify ? 'Søk i Spotify …' : 'Søk, eller lim inn SoundCloud-lenke …';
}

function bindUI() {

  /* ---- kildevelger ---- */
  $$('.source-btn').forEach(btn => btn.addEventListener('click', () => {
    if (state.source === btn.dataset.source) return;
    state.source = btn.dataset.source;
    store.set('source', state.source);
    $('#searchInput').value = '';
    renderSource();
    Library.showRoot();
  }));

  /* ---- søk: skriv for å søke, Enter for å søke med en gang ---- */
  const searchInput = $('#searchInput');
  let searchTimer = 0;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = searchInput.value;
    if (state.source === 'soundcloud' && SC_URL_RE.test(q.trim())) return;   // URL åpnes først ved Enter
    const real = !state.demo && state.source === 'spotify';
    searchTimer = setTimeout(() => Library.search(q), real ? 450 : 120);
  });
  $('#searchForm').addEventListener('submit', e => {
    e.preventDefault();
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (state.source === 'soundcloud' && SC_URL_RE.test(q)) guard(() => Library.openSoundCloudUrl(q));
    else Library.search(q);
  });

  /* ---- liste: klikk på spor eller spilleliste (event delegation) ---- */
  $('#trackList').addEventListener('click', e => {
    const btn = e.target.closest('.item');
    if (!btn) return;
    const item = Library.current.items[Number(btn.dataset.index)];
    if (!item) return;
    if (item.kind === 'playlist') Library.open(item);
    else playTrack(item);
  });
  $('#backBtn').addEventListener('click', () => Library.back());

  /* ---- transportkontroller ---- */
  $('#playBtn').addEventListener('click', () => Player.toggle());
  $('#nextBtn').addEventListener('click', () => Player.next());
  $('#prevBtn').addEventListener('click', () => Player.prev());

  /* ---- tidslinje: «input» mens man drar, «change» når man slipper ---- */
  const seek = $('#seek');
  seek.addEventListener('input', () => {
    Player._seeking = true;
    $('#timeCur').textContent = fmtTime((seek.value / 1000) * Player.durMs);
    setFill(seek);
  });
  seek.addEventListener('change', () => {
    const ms = (seek.value / 1000) * Player.durMs;
    Player._seeking = false;
    Player.seek(ms);
  });

  /* ---- volum ---- */
  $('#volume').addEventListener('input', e => setVolume(Number(e.target.value)));
  $('#muteBtn').addEventListener('click', () => setVolume(Player.volume === 0 ? lastNonZeroVolume : 0));

  /* ---- innstillinger-skuff ---- */
  $('#settingsOpen').addEventListener('click', () => toggleSettings(true));
  $('#settingsClose').addEventListener('click', () => toggleSettings(false));

  const clientId = $('#clientId');
  const redirect = $('#redirectUri');
  clientId.value = settings.clientId;
  redirect.value = settings.redirectUri;
  updateRedirectHint();

  clientId.addEventListener('change', () => { settings.clientId = clientId.value.trim(); store.set('clientId', settings.clientId); });
  redirect.addEventListener('input', updateRedirectHint);
  redirect.addEventListener('change', () => { settings.redirectUri = redirect.value.trim(); store.set('redirectUri', settings.redirectUri); });
  $('#redirectReset').addEventListener('click', () => {
    redirect.value = settings.redirectUri = defaultRedirectUri();
    store.set('redirectUri', settings.redirectUri);
    updateRedirectHint();
  });

  $('#loginBtn').addEventListener('click', () => {
    // Lagre feltene selv om brukeren ikke har forlatt dem ennå
    settings.clientId = clientId.value.trim();
    settings.redirectUri = redirect.value.trim();
    store.set('clientId', settings.clientId);
    store.set('redirectUri', settings.redirectUri);
    guard(() => Spotify.login());
  });
  $('#logoutBtn').addEventListener('click', () => {
    Spotify.logout();
    setDemo(true);
    toast('Du er logget ut av Spotify.');
  });
  $('#demoBtn').addEventListener('click', () => {
    if (state.demo && !Spotify.isLoggedIn()) toast('Logg inn med Spotify for å bruke ekte data.');
    setDemo(!state.demo);
  });

  /* ---- brytere (data-setting = nøkkelen i settings-objektet) ---- */
  $$('.switch[data-setting]').forEach(input => {
    const key = input.dataset.setting;
    input.checked = !!settings[key];
    input.addEventListener('change', () => {
      settings[key] = input.checked;
      store.set(key, input.checked);
      applySetting(key, input.checked);
      emitSetting(key, input.checked);
      if ((key === 'trayMinimize' || key === 'autostart') && !window.glassdeckNative && !window.__TAURI__) {
        toast('Lagret. Dette virker først i skrivebordsversjonen av GlassDeck.');
      }
    });
    applySetting(key, input.checked);
  });

  /* ---- hurtigtaster ---- */
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#settingsPanel').classList.contains('is-open')) return toggleSettings(false);
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.code === 'Space')                         { e.preventDefault(); Player.toggle(); }
    else if (e.key === 'ArrowRight' && e.shiftKey)  Player.next();
    else if (e.key === 'ArrowLeft'  && e.shiftKey)  Player.prev();
    else if (e.key === 'ArrowUp')                   { e.preventDefault(); setVolume(Player.volume + 5); }
    else if (e.key === 'ArrowDown')                 { e.preventDefault(); setVolume(Player.volume - 5); }
    else if (e.key === 'm' || e.key === 'M')        setVolume(Player.volume === 0 ? lastNonZeroVolume : 0);
  });

  /* ---- systemets mediataster ---- */
  if ('mediaSession' in navigator) {
    const handlers = {
      play: () => { if (!Player.playing) Player.toggle(); },
      pause: () => { if (Player.playing) Player.toggle(); },
      nexttrack: () => Player.next(),
      previoustrack: () => Player.prev(),
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* ikke støttet */ }
    }
  }

  /* ---- når fanen blir synlig igjen: hent fersk status fra Spotify ---- */
  document.addEventListener('visibilitychange', () => { if (!document.hidden) Spotify.poll(); });
}

/** Bruker en innstilling på selve siden (de som har en synlig effekt i nettleseren). */
function applySetting(key, value) {
  if (key === 'glow') document.body.classList.toggle('glow-off', !value);
}


/* =============================================================================
   8. OPPSTART
   ============================================================================= */

async function boot() {
  bindUI();
  renderSource();

  // Volum: gjenopprett hvis «Husk volum» er på
  setVolume(settings.rememberVolume ? store.get('volume', 70) : 70, { fromUser: false });

  // Kom vi tilbake fra Spotify-innlogging? Bytt koden mot tokens.
  let justLoggedIn = false;
  try {
    justLoggedIn = await Spotify.handleRedirect();
  } catch (e) {
    console.error(e);
    toast(errorText(e), 7000);
    toggleSettings(true);
  }

  if (Spotify.isLoggedIn()) {
    // Ekte data: slå av demo og hent profil + «Now Playing»
    state.demo = false;
    store.set('demo', false);
    state.source = 'spotify';
    renderSource();
    Spotify.loadProfile().catch(e => { console.warn(e); updateSettingsUI(); });
    Spotify.startPolling();
    if (justLoggedIn) toast('Innlogget! Henter spillelistene dine …');
  } else {
    // Ikke innlogget: start i demo (med mindre brukeren aktivt har slått det av)
    state.demo = store.get('demo', true);
  }

  updateSettingsUI();
  Player.renderTrack();                          // tegner «Ingenting spilles»-tilstanden først
  if (state.demo) DemoEngine.preload();          // …og fyller deretter flaten med et demospor
  Library.showRoot();
}

// Praktisk for feilsøking i konsollen: GlassDeck.Player, GlassDeck.Spotify osv.
window.GlassDeck = { state, settings, Player, Library, Spotify, SoundCloud, DemoEngine };

boot();
