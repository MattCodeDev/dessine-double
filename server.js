// Dessine & Double ! — serveur autonome, aucune dépendance externe.
// État des salons en mémoire (perdu au redémarrage, normal pour un party game).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const rooms = new Map(); // code -> room
const PHASES = ['lobby', 'premise', 'drawing', 'lines', 'dubbing', 'screening'];
const MAX_BODY = 64 * 1024 * 1024; // animations jusqu'à 50 feuilles + audio en base64

function code6() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({length: 6}, () => letters[crypto.randomInt(letters.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
function token() { return crypto.randomBytes(24).toString('hex'); }
function hash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function clean(s, max) { return String(s == null ? '' : s).trim().slice(0, max); }

function isTesteur(name) { return String(name || '').trim().toLowerCase() === 'testeur'; }
function cleanAvatar(a){ if(typeof a==='string' && a.startsWith('data:image/') && a.length<=80000) return a; return clean(a,4)||'🎨'; }
function publicPlayer(p) { return { id: p.id, name: p.name, avatar: p.avatar, color: p.color, host: p.host }; }


// Rotation : histoire i créée par joueur i, dessinée par i+1, dialogues par i+2, doublée par i+3 (modulo nb joueurs).
// 2 joueurs : alternance. Solo testeur : même joueur partout.
const PHASE_OFFSET = { premise: 0, drawing: 1, lines: 2, dubbing: 3 };
function assignedStory(room, player, phase) {
  const n = room.players.length; if (!n) return null;
  const idx = room.players.findIndex(p => p.id === player.id); if (idx < 0) return null;
  const ownerIdx = ((idx - (PHASE_OFFSET[phase] || 0)) % n + n) % n;
  const owner = room.players[ownerIdx];
  return room.stories.find(x => x.ownerId === (owner && owner.id)) || null;
}
function storyDoneForPhase(room, player, phase) {
  const s = assignedStory(room, player, phase);
  if (!s) return false;
  if (phase === 'premise') return !!s.premise;
  if (phase === 'drawing') return !!(s.drawing || (s.frames && s.frames.length));
  if (phase === 'lines') return s.lines.length > 0;
  if (phase === 'dubbing') {
    if (!s.lines.length) return true;
    return s.lines.every((l, i) => s.recordings[i] && s.recordings[i].byId === player.id && (s.recordings[i].audio || s.recordings[i].fallbackText));
  }
  return false;
}
// Brouillons envoyés automatiquement pendant chaque manche : si le temps
// s'écoule ou si l'hôte passe à la suite avant validation, le travail commencé
// est validé tout seul. Un brouillon vide n'écrase jamais rien.
function validImgData(d) {
  return typeof d === 'string' &&
    (d.startsWith('data:image/png;base64,') || d.startsWith('data:image/jpeg;base64,')) &&
    d.length <= 2 * 1024 * 1024;
}
function validAudioData(audio) {
  return audio && audio.length >= 100 && audio.length <= 6 * 1024 * 1024 &&
    /^data:audio\/(mp4|mpeg|webm|ogg|wav|x-wav|aac|m4a|x-m4a)(;codecs=[^;,]+)?;base64,[A-Za-z0-9+/]+={0,2}$/.test(audio);
}
function cleanLines(lines) {
  return (Array.isArray(lines) ? lines.slice(0, 6) : []).map(l => ({
    character: clean(l && l.character, 30) || 'Personnage',
    text: clean(l && l.text, 200),
    direction: clean(l && l.direction, 40) || 'Normal'
  })).filter(l => l.text);
}
function storeDraft(room, me, phase, body) {
  const s = assignedStory(room, me, phase); if (!s) return false;
  s.drafts = s.drafts || {};
  let draft = null;
  if (phase === 'premise') {
    const premise = clean(body.premise, 300);
    if (premise) draft = { premise };
  } else if (phase === 'drawing') {
    if (Array.isArray(body.frames) && body.frames.length && body.hasDrawing) {
      if (body.frames.length > 50 || !body.frames.every(validImgData)) return false;
      draft = { frames: body.frames.slice(), drawing: body.frames[0] };
    } else if (body.hasDrawing && validImgData(String(body.drawing || ''))) {
      draft = { frames: [String(body.drawing)], drawing: String(body.drawing) };
    }
  } else if (phase === 'lines') {
    const lines = cleanLines(body.lines);
    if (lines.length) draft = { lines };
  } else if (phase === 'dubbing') {
    const items = Array.isArray(body.recordings) ? body.recordings : [];
    const recordings = {};
    for (const item of items) {
      const i = parseInt(item && item.index, 10);
      if (!(i >= 0 && i < s.lines.length)) continue;
      const audio = item.audio ? String(item.audio) : null;
      const fallbackText = clean(item.fallbackText, 300) || null;
      if (audio && !validAudioData(audio)) continue;
      if (audio || fallbackText) recordings[i] = { audio, fallbackText };
    }
    if (Object.keys(recordings).length) draft = { recordings };
  }
  if (!draft) return false;
  s.drafts[phase + ':' + me.id] = draft;
  return true;
}
function applyDrafts(room, phase) {
  if (!PHASE_OFFSET.hasOwnProperty(phase)) return;
  for (const player of room.players) {
    const s = assignedStory(room, player, phase); if (!s || !s.drafts) continue;
    const draft = s.drafts[phase + ':' + player.id]; if (!draft) continue;
    if (phase === 'premise' && draft.premise) s.premise = draft.premise;
    else if (phase === 'drawing' && draft.frames && draft.frames.length) {
      s.frames = draft.frames; s.drawing = draft.drawing;
      s.credits = s.credits || {}; s.credits.drawingById = player.id;
    } else if (phase === 'lines' && draft.lines && draft.lines.length) {
      s.lines = draft.lines;
      s.credits = s.credits || {}; s.credits.linesById = player.id;
    } else if (phase === 'dubbing' && draft.recordings) {
      for (const [i, rec] of Object.entries(draft.recordings)) {
        const prev = s.recordings[i] && s.recordings[i].byId === player.id ? s.recordings[i] : null;
        s.recordings[i] = { byId: player.id, byName: player.name,
          audio: rec.audio || (prev ? prev.audio : null),
          fallbackText: rec.fallbackText || (prev ? prev.fallbackText : null) };
      }
    }
    delete s.drafts[phase + ':' + player.id];
  }
}
function clearDraft(room, me, phase) {
  const s = assignedStory(room, me, phase);
  if (s && s.drafts) delete s.drafts[phase + ':' + me.id];
}
function maybeAutoAdvance(room) {
  if (!PHASE_OFFSET.hasOwnProperty(room.phase)) return false;
  if (!room.players.length || !room.stories.length) return false;
  if (!room.players.every(p => storyDoneForPhase(room, p, room.phase))) return false;
  applyDrafts(room, room.phase);
  const i = PHASES.indexOf(room.phase);
  if (i >= 0 && i < PHASES.length - 1) { setPhase(room, PHASES[i + 1]); return true; }
  return false;
}
function playerName(room, id) { const p = room.players.find(x => x.id === id); return p ? p.name : null; }

function roomState(room, me, opts) {
  opts = opts || {};
  const myStory = assignedStory(room, me, room.phase) || room.stories.find(x => x.ownerId === me.id) || null;
  const dubStory = assignedStory(room, me, 'dubbing');
  const dubOwner = dubStory ? room.players.find(p => p.id === dubStory.ownerId) : null;
  const done = {};
  for (const p of room.players) done[p.id] = storyDoneForPhase(room, p, room.phase);
  return {
    code: room.code, phase: room.phase, mode: room.mode || 'classique', roundSeconds: room.roundSeconds,
    phaseEndsAt: room.phaseEndsAt, players: room.players.map(publicPlayer),
    meId: me.id, isHost: me.host, done,
    myStory: myStory ? { ownerName: playerName(room, myStory.ownerId), premise: myStory.premise, drawing: myStory.drawing, frames: myStory.frames || [], lines: myStory.lines } : null,
    dub: (room.phase === 'dubbing' && dubStory) ? {
      ownerName: dubOwner.name,
      // Durée de l'animation à doubler, sans jamais envoyer les feuilles au doubleur
      frameCount: room.mode === 'animation' ? (dubStory.frames || []).length : 0,
      frameMs: room.mode === 'animation' ? 300 : 0,
      durationMs: room.mode === 'animation' ? (dubStory.frames || []).length * 300 : 0,
      durationSeconds: room.mode === 'animation' ? (dubStory.frames || []).length * 300 / 1000 : 0,
      lines: dubStory.lines.map((l, i) => ({ index: i, character: l.character, text: l.text, direction: l.direction,
        recorded: !!(dubStory.recordings[i] && dubStory.recordings[i].byId === me.id && (dubStory.recordings[i].audio || dubStory.recordings[i].fallbackText)) }))
    } : null,
    screeningVersion: room.phase === 'screening' ? (room.screeningVersion || null) : null,
    screeningControl: room.phase === 'screening' ? Object.assign({ index: 0, playing: false, startedAt: null, pausedElapsedMs: 0, total: room.stories.length }, room.screeningControl || {}, { total: room.stories.length }) : null,
    screeningOmitted: !!(room.phase === 'screening' && opts.omitScreeningAudio),
    screening: (room.phase === 'screening' && !opts.omitScreeningAudio) ? room.stories.map(s => {
      const owner = room.players.find(p => p.id === s.ownerId);
      return { ownerName: owner ? owner.name : '?', premise: s.premise, drawing: s.drawing, frames: s.frames || [],
        credits: { premiseBy: playerName(room, s.ownerId),
          drawingBy: s.credits ? playerName(room, s.credits.drawingById) : null,
          linesBy: s.credits ? playerName(room, s.credits.linesById) : null,
          dubbingBy: (() => { const r = Object.values(s.recordings || {}).find(x => x && x.byName); return r ? r.byName : null; })() },
        lines: s.lines.map((l, i) => ({ character: l.character, text: l.text, direction: l.direction,
          audio: (s.recordings[i] && s.recordings[i].audio) || null,
          fallbackText: (s.recordings[i] && s.recordings[i].fallbackText) || null,
          dubbedBy: s.recordings[i] ? s.recordings[i].byName : null })) };
    }) : null
  };
}
function dubDone(room, player) { return storyDoneForPhase(room, player, 'dubbing'); }
// Timeout autoritaire côté serveur : dès que le temps d'une étape est écoulé,
// la partie passe à l'étape suivante. Un F5 après timeout ne rouvre donc
// jamais l'étape terminée, et aucune soumission tardive n'est acceptée.
function expirePhaseIfNeeded(room) {
  if (!PHASE_OFFSET.hasOwnProperty(room.phase)) return false;
  if (!room.phaseEndsAt || Date.now() < room.phaseEndsAt) return false;
  applyDrafts(room, room.phase);
  const i = PHASES.indexOf(room.phase);
  if (i >= 0 && i < PHASES.length - 1) { setPhase(room, PHASES[i + 1]); return true; }
  return false;
}
function rejectIfExpired(a, phase) {
  if (a.room.phase !== phase) return null;
  if (!a.room.phaseEndsAt || Date.now() < a.room.phaseEndsAt) return null;
  expirePhaseIfNeeded(a.room);
  return { error: 'Temps écoulé, cette étape est terminée.', state: roomState(a.room, a.me) };
}
function setPhase(room, phase) {
  room.phase = phase;
  if (phase === 'screening') { room.screeningVersion = token(); room.screeningControl = { index: 0, playing: false, startedAt: null, pausedElapsedMs: 0 }; }
  room.phaseEndsAt = (phase === 'lobby' || phase === 'screening') ? null : Date.now() + room.roundSeconds * 1000;
}

function auth(body) {
  const room = rooms.get(clean(body.code, 6).toUpperCase());
  if (!room) return { error: 'Salon introuvable. Vérifie le code.' };
  const me = room.players.find(p => p.id === body.playerId);
  if (!me || me.tokenHash !== hash(body.token || '')) return { error: 'Joueur non reconnu.' };
  return { room, me };
}

const api = {
  createRoom(body) {
    const name = clean(body.name, 20) || 'Joueur';
    const room = { code: code6(), phase: 'lobby', mode: body.mode === 'animation' ? 'animation' : 'classique', roundSeconds: 120, phaseEndsAt: null, players: [], stories: [] };
    const me = { id: crypto.randomUUID(), name, avatar: cleanAvatar(body.avatar),
      color: clean(body.color, 9) || '#7c3aed', host: true, tokenHash: '' };
    const t = token(); me.tokenHash = hash(t);
    room.players.push(me); rooms.set(room.code, room);
    return { code: room.code, playerId: me.id, token: t, state: roomState(room, me) };
  },
  joinRoom(body) {
    const room = rooms.get(clean(body.code, 6).toUpperCase());
    if (!room) return { error: 'Salon introuvable. Vérifie le code.' };
    if (room.phase !== 'lobby') return { error: 'La partie a déjà commencé.' };
    if (room.players.length >= 12) return { error: 'Salon plein (12 joueurs max).' };
    const me = { id: crypto.randomUUID(), name: clean(body.name, 20) || 'Joueur',
      avatar: cleanAvatar(body.avatar), color: clean(body.color, 9) || '#2563eb', host: false, tokenHash: '' };
    const t = token(); me.tokenHash = hash(t);
    room.players.push(me);
    return { code: room.code, playerId: me.id, token: t, state: roomState(room, me) };
  },
  getState(body) {
    const a = auth(body); if (a.error) return a;
    expirePhaseIfNeeded(a.room);
    // À la projection, ne pas renvoyer toutes les voix en base64 à chaque synchro (1,5 s) :
    // le client qui a déjà cette version garde ses audios, ça évite les saccades de lecture.
    const omit = a.room.phase === 'screening' && a.room.screeningVersion &&
      body.screeningVersion === a.room.screeningVersion;
    return { state: roomState(a.room, a.me, { omitScreeningAudio: omit }) };
  },
  leaveRoom(body) {
    const a = auth(body); if (a.error) return a;
    a.room.players = a.room.players.filter(p => p.id !== a.me.id);
    if (!a.room.players.length) rooms.delete(a.room.code);
    else if (a.me.host) a.room.players[0].host = true;
    return { ok: true };
  },
  setRoundSeconds(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut régler le temps.' };
    const secs = parseInt(body.seconds != null ? body.seconds : body.roundSeconds, 10);
    if (Number.isFinite(secs)) a.room.roundSeconds = Math.min(600, Math.max(15, secs));
    return { state: roomState(a.room, a.me) };
  },
  startGame(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut lancer la partie.' };
    if (a.room.players.length < 2 && !isTesteur(a.me.name)) return { error: 'En attente d’autres joueurs, minimum 2 pour lancer la partie.' };
    const secs = parseInt(body.seconds != null ? body.seconds : body.roundSeconds, 10);
    if (Number.isFinite(secs)) a.room.roundSeconds = Math.min(600, Math.max(15, secs));
    a.room.stories = a.room.players.map(p => ({ ownerId: p.id, premise: '', drawing: null, frames: [], lines: [], recordings: {}, credits: {}, drafts: {} }));
    setPhase(a.room, 'premise');
    return { state: roomState(a.room, a.me) };
  },
  advancePhase(body) {
    const a = auth(body); if (a.error) return a;
    const expired = a.room.phaseEndsAt && Date.now() >= a.room.phaseEndsAt;
    if (!a.me.host && !expired) return { error: 'Seul l’hôte peut passer à la suite (ou attends la fin du temps).' };
    if (expired && expirePhaseIfNeeded(a.room)) return { state: roomState(a.room, a.me) };
    // Clic périmé : l'auto-skip a déjà fait avancer la partie, on ne saute pas une étape de plus.
    if (body.fromPhase && body.fromPhase !== a.room.phase) return { state: roomState(a.room, a.me) };
    applyDrafts(a.room, a.room.phase);
    const i = PHASES.indexOf(a.room.phase);
    if (i >= 0 && i < PHASES.length - 1) setPhase(a.room, PHASES[i + 1]);
    return { state: roomState(a.room, a.me) };
  },
  resetRoom(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut relancer.' };
    if (a.room.phase !== 'screening') return { error: 'On ne repart au salon qu’après la projection.' };
    a.room.stories = []; setPhase(a.room, 'lobby');
    return { state: roomState(a.room, a.me) };
  },
  screeningPlay(body) {
    const a = auth(body); if (a.error) return a;
    if (a.room.phase !== 'screening') return { error: 'Pas en projection.' };
    if (!a.me.host) return { error: 'Seul l’hôte peut lancer la projection.' };
    const c = a.room.screeningControl || (a.room.screeningControl = { index: 0, playing: false, startedAt: null, pausedElapsedMs: 0 });
    if (!c.playing) { c.playing = true; c.startedAt = Date.now() - (c.pausedElapsedMs || 0); }
    return { state: roomState(a.room, a.me) };
  },
  screeningPause(body) {
    const a = auth(body); if (a.error) return a;
    if (a.room.phase !== 'screening') return { error: 'Pas en projection.' };
    if (!a.me.host) return { error: 'Seul l’hôte peut mettre la projection en pause.' };
    const c = a.room.screeningControl || (a.room.screeningControl = { index: 0, playing: false, startedAt: null, pausedElapsedMs: 0 });
    if (c.playing && c.startedAt) c.pausedElapsedMs = Math.max(0, Date.now() - c.startedAt);
    c.playing = false; c.startedAt = null;
    return { state: roomState(a.room, a.me) };
  },
  screeningNext(body) {
    const a = auth(body); if (a.error) return a;
    if (a.room.phase !== 'screening') return { error: 'Pas en projection.' };
    if (!a.me.host) return { error: 'Seul l’hôte peut passer à l’histoire suivante.' };
    const c = a.room.screeningControl || (a.room.screeningControl = { index: 0, playing: false, startedAt: null, pausedElapsedMs: 0 });
    c.index = Math.min(a.room.stories.length - 1, (c.index || 0) + 1);
    c.playing = false; c.startedAt = null; c.pausedElapsedMs = 0;
    return { state: roomState(a.room, a.me) };
  },
  saveDraft(body) {
    const a = auth(body); if (a.error) return a;
    const phase = String(body.phase || '');
    // Brouillon accepté uniquement pendant sa manche et avant la fin du temps :
    // après timeout, aucun redessin ni resoumission, même via un brouillon.
    if (phase !== a.room.phase || !PHASE_OFFSET.hasOwnProperty(phase)) return { ok: true, saved: false };
    if (a.room.phaseEndsAt && Date.now() >= a.room.phaseEndsAt) {
      expirePhaseIfNeeded(a.room);
      return { ok: true, saved: false, state: roomState(a.room, a.me) };
    }
    return { ok: true, saved: storeDraft(a.room, a.me, phase, body) };
  },
  submitPremise(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'premise'); if (expired) return expired;
    if (a.room.phase !== 'premise') return { state: roomState(a.room, a.me) };
    const s = assignedStory(a.room, a.me, 'premise'); if (!s) return { error: 'Pas d’histoire.' };
    s.premise = clean(body.premise, 300);
    if (!s.premise) return { error: 'Écris une histoire.' };
    clearDraft(a.room, a.me, 'premise');
    maybeAutoAdvance(a.room);
    return { state: roomState(a.room, a.me) };
  },
  submitDrawing(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'drawing'); if (expired) return expired;
    if (a.room.phase !== 'drawing') return { state: roomState(a.room, a.me) };
    const s = assignedStory(a.room, a.me, 'drawing'); if (!s) return { error: 'Pas d’histoire.' };
    const validImg = validImgData;
    if (Array.isArray(body.frames) && body.frames.length) {
      if (body.frames.length > 50) return { error: '50 feuilles maximum.' };
      if (!body.frames.every(validImg)) return { error: 'Animation invalide ou trop lourde.' };
      s.frames = body.frames;
      s.drawing = body.frames[0];
      s.credits = s.credits || {}; s.credits.drawingById = a.me.id;
      clearDraft(a.room, a.me, 'drawing');
      maybeAutoAdvance(a.room);
      return { state: roomState(a.room, a.me) };
    }
    const d = String(body.drawing || '');
    if (!validImg(d)) return { error: 'Dessin invalide ou trop lourd.' };
    s.drawing = d;
    s.frames = [d];
    s.credits = s.credits || {}; s.credits.drawingById = a.me.id;
    clearDraft(a.room, a.me, 'drawing');
    maybeAutoAdvance(a.room);
    return { state: roomState(a.room, a.me) };
  },
  submitLines(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'lines'); if (expired) return expired;
    if (a.room.phase !== 'lines') return { state: roomState(a.room, a.me) };
    const s = assignedStory(a.room, a.me, 'lines'); if (!s) return { error: 'Pas d’histoire.' };
    s.lines = cleanLines(body.lines);
    if (!s.lines.length) return { error: 'Écris au moins une réplique.' };
    s.credits = s.credits || {}; s.credits.linesById = a.me.id;
    clearDraft(a.room, a.me, 'lines');
    maybeAutoAdvance(a.room);
    return { state: roomState(a.room, a.me) };
  },
  submitRecording(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'dubbing'); if (expired) return expired;
    if (a.room.phase !== 'dubbing') return { state: roomState(a.room, a.me) };
    const s = assignedStory(a.room, a.me, 'dubbing');
    if (!s) return { error: 'Pas d’histoire à doubler.' };
    const i = parseInt(body.index, 10);
    if (!(i >= 0 && i < s.lines.length)) return { error: 'Réplique introuvable.' };
    const audio = body.audio ? String(body.audio) : null;
    const fallbackText = clean(body.fallbackText, 300) || null;
    if (!audio && !fallbackText) return { error: 'Enregistre ta voix ou écris un texte.' };
    // Formats acceptés : ceux que les téléphones savent enregistrer et relire.
    // Le client convertit en WAV ; mp4/webm/ogg restent acceptés en secours.
    const audioOk = validAudioData(audio);
    if (audio && !audioOk) return { error: 'Audio invalide, vide ou trop lourd. Réenregistre ta voix.' };
    // Fusion sans perte : envoyer un texte n'efface pas la voix déjà envoyée, et inversement.
    const prev = s.recordings[i] && s.recordings[i].byId === a.me.id ? s.recordings[i] : null;
    s.recordings[i] = { byId: a.me.id, byName: a.me.name,
      audio: audio || (prev ? prev.audio : null),
      fallbackText: fallbackText || (prev ? prev.fallbackText : null) };
    if (s.drafts && s.drafts['dubbing:' + a.me.id]) {
      delete s.drafts['dubbing:' + a.me.id].recordings[i];
      if (!Object.keys(s.drafts['dubbing:' + a.me.id].recordings).length) delete s.drafts['dubbing:' + a.me.id];
    }
    maybeAutoAdvance(a.room);
    return { state: roomState(a.room, a.me) };
  }
};

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    const action = url.pathname.slice(5);
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { /* corps vide */ }
      const fn = api[action];
      let out;
      try { out = fn ? fn(body) : { error: 'Action inconnue.' }; }
      catch (e) { console.error('Erreur API', action, e); out = { error: 'Petit bug serveur, réessaie.' }; }
      res.writeHead(out.error ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  // Fichiers statiques
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Introuvable'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => console.log('Dessine & Double ! sur le port ' + PORT));
