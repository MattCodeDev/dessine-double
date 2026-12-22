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
const IMIT_PHASES = ['imitWord', 'imitRecord', 'imitListen'];
const IMIT_TOTAL_ROUNDS = 20; // par défaut, l'hôte choisit dans le salon
const IMIT_ROUND_CHOICES = [5, 10, 15, 20, 30];
function cleanImitRounds(v) { const n = parseInt(v, 10); return IMIT_ROUND_CHOICES.includes(n) ? n : null; }
const IMIT_WORDS = [
  'un chat qui miaule','un chien qui aboie','une sirène de pompiers','un bébé qui pleure',
  'un lion qui rugit','une poule qui caquette','un train qui démarre','un réveil qui sonne',
  'un fantôme dans un château','un robot qui parle','une grenouille qui coasse','un cochon qui grogne',
  'un singe qui crie','une vache qui meugle','un cheval qui hennit','un canard qui cancane',
  'une chèvre qui bêle','un loup qui hurle','un hibou dans la nuit','une abeille qui bourdonne',
  'un moustique près de l’oreille','une voiture qui klaxonne','une moto qui accélère','un avion qui décolle',
  'une fusée qui part','un sous-marin qui plonge','une porte qui grince','un tonnerre qui gronde',
  'la pluie sur un toit','une tempête en mer','un feu de cheminée','une casserole qui bout',
  'du pop-corn qui éclate','un ballon qui se dégonfle','une trompette de fête','une guitare électrique',
  'un tambour de fanfare','un présentateur de foot','un commentateur de course','un vendeur de marché',
  'un professeur très strict','un bébé qui rit','quelqu’un qui éternue','quelqu’un qui bâille',
  'quelqu’un qui ronfle','un vampire qui rit','une sorcière qui rit','un pirate qui crie',
  'un cow-boy qui siffle','un singe qui mange une banane','un éléphant qui barrit','un pingouin qui glisse',
  'un kangourou qui saute','une tortue très lente','un crabe qui claque ses pinces','un poisson qui fait des bulles',
  'un dinosaure géant','un dragon qui crache du feu','une licorne magique','un zombie qui avance'
];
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
function publicPlayer(p) { return { id: p.id, name: p.name, avatar: p.avatar, color: p.color, host: p.host, flash67: !!p.flash67 }; }
// Easter egg 67 : pseudo « 67 » + son à 67 % (musique ou effets) = pseudo
// bleu et jaune clignotant, visible par tout le salon via l'état serveur.
function updateFlash67(player, body) {
  const vols = [body && body.musicVol, body && body.fxVol].map(v => parseInt(v, 10));
  player.flash67 = String(player.name || '').trim() === '67' &&
    (vols.includes(67) || (body && body.sound67 === true));
  return player.flash67;
}
// Joueurs encore dans le salon. Un joueur expulsé reste en mémoire comme
// participant fantôme de la partie en cours : la rotation des histoires ne
// bouge pas, mais il n'apparaît plus, ne peut plus agir ni revenir.
function activePlayers(room) { return room.players.filter(p => !p.kicked); }
function participantPlayers(room) {
  if (room.participantIds && room.participantIds.length)
    return room.participantIds.map(id => room.players.find(p => p.id === id)).filter(Boolean);
  return activePlayers(room);
}
function normalizedName(name) { return clean(name, 20).toLowerCase(); }


// Rotation : histoire i créée par joueur i, dessinée par i+1, dialogues par i+2, doublée par i+3 (modulo nb joueurs).
// 2 joueurs : alternance. Solo testeur : même joueur partout.
const PHASE_OFFSET = { premise: 0, drawing: 1, lines: 2, dubbing: 3 };
function assignedStory(room, player, phase) {
  const participants = participantPlayers(room);
  const n = participants.length; if (!n) return null;
  const idx = participants.findIndex(p => p.id === player.id); if (idx < 0) return null;
  const ownerIdx = ((idx - (PHASE_OFFSET[phase] || 0)) % n + n) % n;
  const owner = participants[ownerIdx];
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
  for (const player of participantPlayers(room)) {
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
  const active = participantPlayers(room).filter(p => !p.kicked);
  if (!active.length || !room.stories.length) return false;
  if (!active.every(p => storyDoneForPhase(room, p, room.phase))) return false;
  applyDrafts(room, room.phase);
  const i = PHASES.indexOf(room.phase);
  if (i >= 0 && i < PHASES.length - 1) { setPhase(room, PHASES[i + 1]); return true; }
  return false;
}
function playerName(room, id) { const p = room.players.find(x => x.id === id); return p ? p.name : null; }

// ----- Mode Imitation : nombre de rounds choisi par l'hôte (5/10/15/20/30,
// 20 par défaut), mot aléatoire, tous les 5 rounds un
// joueur tiré au hasard écrit le mot. Vote pour la meilleure imitation,
// 100 points par vote reçu, classement à la fin. Tout est forcé ici.
function imitRanking(room) {
  const imit = room.imit || { scores: {} };
  return activePlayers(room).map(p => ({ id: p.id, name: p.name, avatar: p.avatar, color: p.color,
      flash67: !!p.flash67, points: (imit.scores && imit.scores[p.id]) || 0 }))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
}
function randomImitWord(room) {
  let word = IMIT_WORDS[crypto.randomInt(IMIT_WORDS.length)];
  if (room.imit && room.imit.word === word) word = IMIT_WORDS[(IMIT_WORDS.indexOf(word) + 1) % IMIT_WORDS.length];
  return word;
}
function setupImitRound(room) {
  const imit = room.imit;
  imit.recordings = {}; imit.votes = {}; imit.drafts = {};
  imit.votesAwarded = false;
  imit.playControl = { playerId: null, playing: false, nonce: 0 };
  imit.version = token();
  imit.custom = imit.round % 5 === 0; imit.draftWord = '';
  if (imit.custom) {
    const active = activePlayers(room);
    let chooser = active[crypto.randomInt(active.length)];
    if (active.length > 1 && imit.lastChooserId === chooser.id)
      chooser = active[(active.indexOf(chooser) + 1) % active.length];
    imit.chooserId = chooser.id; imit.lastChooserId = chooser.id;
    imit.word = ''; imit.wordById = null;
    setPhase(room, 'imitWord');
  } else {
    imit.chooserId = null; imit.wordById = null;
    imit.word = randomImitWord(room);
    setPhase(room, 'imitRecord');
  }
}
function applyImitDrafts(room) {
  const imit = room.imit; if (!imit || !imit.drafts) return;
  for (const [playerId, draft] of Object.entries(imit.drafts)) {
    if (imit.recordings[playerId]) continue;
    const player = room.players.find(p => p.id === playerId); if (!player) continue;
    if (draft.audio || draft.fallbackText)
      imit.recordings[playerId] = { byId: playerId, byName: player.name,
        audio: draft.audio || null, fallbackText: draft.fallbackText || null };
  }
  imit.drafts = {};
}
function awardImitVotes(room) {
  const imit = room.imit; if (!imit || imit.votesAwarded) return;
  imit.votesAwarded = true;
  const awarded = {};
  for (const [voterId, targetId] of Object.entries(imit.votes || {})) {
    if (!activePlayers(room).some(p => p.id === voterId)) continue;
    if (!activePlayers(room).some(p => p.id === targetId)) continue;
    imit.scores[targetId] = (imit.scores[targetId] || 0) + 100;
    awarded[targetId] = (awarded[targetId] || 0) + 100;
  }
  imit.history.push({ round: imit.round, word: imit.word,
    wordByName: imit.wordById ? playerName(room, imit.wordById) : null,
    awarded: Object.entries(awarded).map(([id, points]) => ({ name: playerName(room, id), points })) });
}
function advanceImit(room) {
  const imit = room.imit; if (!imit) return false;
  if (room.phase === 'imitWord') {
    if (!imit.word && imit.draftWord) { imit.word = imit.draftWord; imit.wordById = imit.chooserId; }
    if (!imit.word) { imit.word = randomImitWord(room); imit.wordById = null; }
    imit.draftWord = '';
    setPhase(room, 'imitRecord'); return true;
  }
  if (room.phase === 'imitRecord') {
    applyImitDrafts(room);
    imit.version = token();
    imit.playControl = { playerId: null, playing: false, nonce: 0 };
    setPhase(room, 'imitListen'); return true;
  }
  if (room.phase === 'imitListen') {
    awardImitVotes(room);
    if (imit.round >= (imit.totalRounds || room.imitRounds || IMIT_TOTAL_ROUNDS)) { setPhase(room, 'imitFinal'); }
    else { imit.round++; setupImitRound(room); }
    return true;
  }
  return false;
}
function imitDone(room, player) {
  const imit = room.imit; if (!imit) return false;
  if (room.phase === 'imitWord') return player.id === imit.chooserId ? !!imit.word : true;
  if (room.phase === 'imitRecord') return !!imit.recordings[player.id];
  if (room.phase === 'imitListen') return !!imit.votes[player.id];
  return false;
}
function imitState(room, me, opts) {
  if (room.mode !== 'imitation' || !room.imit) return null;
  const imit = room.imit;
  const inListen = room.phase === 'imitListen';
  return {
    round: imit.round, totalRounds: imit.totalRounds || room.imitRounds || IMIT_TOTAL_ROUNDS, custom: !!imit.custom,
    word: room.phase === 'imitWord' ? '' : imit.word,
    wordByName: imit.wordById ? playerName(room, imit.wordById) : null,
    chooserId: imit.chooserId, chooserName: imit.chooserId ? playerName(room, imit.chooserId) : null,
    isChooser: me.id === imit.chooserId,
    myRecorded: !!imit.recordings[me.id],
    myVote: imit.votes[me.id] || null,
    votedCount: Object.keys(imit.votes || {}).filter(id => activePlayers(room).some(p => p.id === id)).length,
    playControl: imit.playControl || { playerId: null, playing: false, nonce: 0 },
    version: inListen ? (imit.version || null) : null,
    omitted: !!(inListen && opts.omitImitAudio),
    // Menu des cris : tous les joueurs, leur imitation du round en cours.
    entries: (inListen && !opts.omitImitAudio) ? activePlayers(room).map(p => {
      const rec = imit.recordings[p.id];
      return { playerId: p.id, name: p.name, avatar: p.avatar, color: p.color, flash67: !!p.flash67,
        audio: rec ? rec.audio : null, fallbackText: rec ? rec.fallbackText : null,
        hasImitation: !!rec };
    }) : null,
    ranking: imitRanking(room),
    history: room.phase === 'imitFinal' ? imit.history : null
  };
}

function roomState(room, me, opts) {
  opts = opts || {};
  const myStory = assignedStory(room, me, room.phase) || room.stories.find(x => x.ownerId === me.id) || null;
  const dubStory = assignedStory(room, me, 'dubbing');
  const dubOwner = dubStory ? room.players.find(p => p.id === dubStory.ownerId) : null;
  const done = {};
  for (const p of activePlayers(room)) done[p.id] = room.mode === 'imitation' ? imitDone(room, p) : storyDoneForPhase(room, p, room.phase);
  return {
    code: room.code, phase: room.phase, mode: room.mode || 'classique', roundSeconds: room.roundSeconds,
    imitRounds: room.imitRounds || IMIT_TOTAL_ROUNDS, imitRoundChoices: IMIT_ROUND_CHOICES,
    phaseEndsAt: room.phaseEndsAt, players: activePlayers(room).map(publicPlayer),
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
    imit: imitState(room, me, opts),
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
  // Écoute et vote Imitation : aucun timer, jamais d'expiration automatique.
  // On avance quand tout le monde a voté, ou quand l'hôte passe au round suivant.
  if (room.phase === 'imitListen') { room.phaseEndsAt = null; return false; }
  if (IMIT_PHASES.includes(room.phase)) {
    if (!room.phaseEndsAt || Date.now() < room.phaseEndsAt) return false;
    return advanceImit(room);
  }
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
  // Pas de chrono pendant l'écoute et le vote Imitation (imitListen).
  room.phaseEndsAt = (phase === 'lobby' || phase === 'screening' || phase === 'imitListen' || phase === 'imitFinal') ? null : Date.now() + room.roundSeconds * 1000;
}

function auth(body) {
  const room = rooms.get(clean(body.code, 6).toUpperCase());
  if (!room) return { error: 'Salon introuvable. Vérifie le code.' };
  const me = room.players.find(p => p.id === body.playerId);
  if (!me || me.tokenHash !== hash(body.token || '')) return { error: 'Joueur non reconnu.' };
  if (me.kicked) return { error: 'Tu as été expulsé du salon par l’hôte.', kicked: true, code: room.code };
  return { room, me };
}

const api = {
  createRoom(body) {
    const name = clean(body.name, 20) || 'Joueur';
    const room = { code: code6(), phase: 'lobby', mode: ['animation','imitation'].includes(body.mode) ? body.mode : 'classique', roundSeconds: 120, imitRounds: cleanImitRounds(body.imitRounds) || IMIT_TOTAL_ROUNDS, phaseEndsAt: null, players: [], stories: [], imit: null, bannedNames: [], participantIds: [] };
    const me = { id: crypto.randomUUID(), name, avatar: cleanAvatar(body.avatar),
      color: clean(body.color, 9) || '#7c3aed', host: true, tokenHash: '', flash67: false };
    updateFlash67(me, body);
    const t = token(); me.tokenHash = hash(t);
    room.players.push(me); rooms.set(room.code, room);
    return { code: room.code, playerId: me.id, token: t, state: roomState(room, me) };
  },
  joinRoom(body) {
    const room = rooms.get(clean(body.code, 6).toUpperCase());
    if (!room) return { error: 'Salon introuvable. Vérifie le code.' };
    const bannedByName = (room.bannedNames || []).includes(normalizedName(body.name));
    const bannedBySession = room.players.some(p => p.kicked && p.id === body.playerId && p.tokenHash === hash(body.token || ''));
    if (bannedByName || bannedBySession)
      return { error: 'Tu as été expulsé de ce salon par l’hôte, tu ne peux pas y revenir.', kicked: true, code: room.code };
    if (room.phase !== 'lobby') return { error: 'La partie a déjà commencé.' };
    if (activePlayers(room).length >= 12) return { error: 'Salon plein (12 joueurs max).' };
    const me = { id: crypto.randomUUID(), name: clean(body.name, 20) || 'Joueur',
      avatar: cleanAvatar(body.avatar), color: clean(body.color, 9) || '#2563eb', host: false, tokenHash: '', flash67: false };
    updateFlash67(me, body);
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
    const omitImit = a.room.phase === 'imitListen' && a.room.imit && a.room.imit.version &&
      body.imitVersion === a.room.imit.version;
    return { state: roomState(a.room, a.me, { omitScreeningAudio: omit, omitImitAudio: omitImit }) };
  },
  setSound67(body) {
    const a = auth(body); if (a.error) return a;
    updateFlash67(a.me, body);
    return { state: roomState(a.room, a.me) };
  },
  leaveRoom(body) {
    const a = auth(body); if (a.error) return a;
    a.room.players = a.room.players.filter(p => p.id !== a.me.id);
    if (!activePlayers(a.room).length) rooms.delete(a.room.code);
    else if (a.me.host) activePlayers(a.room)[0].host = true;
    return { ok: true };
  },
  kickPlayer(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut expulser un joueur.' };
    const targetId = String(body.targetId || '');
    if (targetId === a.me.id) return { error: 'Tu ne peux pas t’expulser toi-même.' };
    const target = activePlayers(a.room).find(p => p.id === targetId);
    if (!target) return { error: 'Joueur introuvable dans le salon.' };
    target.kicked = true; target.host = false;
    a.room.bannedNames = a.room.bannedNames || [];
    const banned = normalizedName(target.name);
    if (banned && !a.room.bannedNames.includes(banned)) a.room.bannedNames.push(banned);
    // Son brouillon en cours ne part pas tout seul après l'expulsion.
    for (const s of a.room.stories || []) {
      if (!s.drafts) continue;
      for (const key of Object.keys(s.drafts)) if (key.endsWith(':' + target.id)) delete s.drafts[key];
    }
    if (a.room.imit) {
      const imit = a.room.imit;
      delete imit.recordings[target.id];
      delete imit.drafts[target.id];
      delete imit.votes[target.id];
      for (const voterId of Object.keys(imit.votes)) if (imit.votes[voterId] === target.id) delete imit.votes[voterId];
      delete imit.scores[target.id];
      if (imit.playControl && imit.playControl.playerId === target.id) {
        imit.playControl.playing = false;
        imit.playControl.nonce = (imit.playControl.nonce || 0) + 1;
      }
      imit.version = token();
      if (a.room.phase === 'imitWord' && imit.chooserId === target.id) {
        const active = activePlayers(a.room);
        const chooser = active[crypto.randomInt(active.length)];
        imit.chooserId = chooser.id; imit.lastChooserId = chooser.id;
        imit.word = ''; imit.wordById = null; imit.draftWord = '';
        setPhase(a.room, 'imitWord');
      } else if (a.room.phase === 'imitRecord' &&
          activePlayers(a.room).every(p => imit.recordings[p.id])) {
        advanceImit(a.room);
      } else if (a.room.phase === 'imitListen' && activePlayers(a.room).length &&
          activePlayers(a.room).every(p => imit.votes[p.id])) {
        advanceImit(a.room);
      }
    }
    // Classique/Animation : si l'expulsé était le seul à ne pas avoir fini,
    // la manche avance tout seule au lieu de rester bloquée.
    maybeAutoAdvance(a.room);
    return { state: roomState(a.room, a.me) };
  },
  setMode(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut changer le mode.' };
    if (a.room.phase !== 'lobby') return { error: 'Le mode se change dans le salon, avant de lancer.' };
    if (['classique','animation','imitation'].includes(body.mode)) a.room.mode = body.mode;
    return { state: roomState(a.room, a.me) };
  },
  setRoundSeconds(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut régler le temps.' };
    const secs = parseInt(body.seconds != null ? body.seconds : body.roundSeconds, 10);
    if (Number.isFinite(secs)) a.room.roundSeconds = Math.min(600, Math.max(15, secs));
    return { state: roomState(a.room, a.me) };
  },
  setImitRounds(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut choisir le nombre de manches.' };
    if (a.room.phase !== 'lobby') return { error: 'Le nombre de manches se choisit dans le salon, avant de lancer.' };
    const n = cleanImitRounds(body.imitRounds != null ? body.imitRounds : body.totalRounds);
    if (n) a.room.imitRounds = n;
    return { state: roomState(a.room, a.me) };
  },
  startGame(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut lancer la partie.' };
    if (activePlayers(a.room).length < 2 && !isTesteur(a.me.name)) return { error: 'En attente d’autres joueurs, minimum 2 pour lancer la partie.' };
    if (a.room.mode === 'imitation') {
      // En Imitation, l'hôte choisit le nombre de manches, pas le temps.
      const n = cleanImitRounds(body.imitRounds != null ? body.imitRounds : body.totalRounds);
      if (n) a.room.imitRounds = n;
    } else {
      const secs = parseInt(body.seconds != null ? body.seconds : body.roundSeconds, 10);
      if (Number.isFinite(secs)) a.room.roundSeconds = Math.min(600, Math.max(15, secs));
    }
    if (a.room.mode === 'imitation') {
      a.room.stories = [];
      a.room.imit = { round: 1, totalRounds: a.room.imitRounds || IMIT_TOTAL_ROUNDS, word: '', wordById: null, chooserId: null, lastChooserId: null,
        custom: false, recordings: {}, votes: {}, drafts: {}, scores: {}, history: [],
        votesAwarded: false, version: null, playControl: { playerId: null, playing: false, nonce: 0 } };
      a.room.participantIds = activePlayers(a.room).map(p => p.id);
      for (const p of activePlayers(a.room)) a.room.imit.scores[p.id] = 0;
      setupImitRound(a.room);
      return { state: roomState(a.room, a.me) };
    }
    a.room.imit = null;
    a.room.participantIds = activePlayers(a.room).map(p => p.id);
    a.room.stories = activePlayers(a.room).map(p => ({ ownerId: p.id, premise: '', drawing: null, frames: [], lines: [], recordings: {}, credits: {}, drafts: {} }));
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
    if (IMIT_PHASES.includes(a.room.phase)) { advanceImit(a.room); return { state: roomState(a.room, a.me) }; }
    applyDrafts(a.room, a.room.phase);
    const i = PHASES.indexOf(a.room.phase);
    if (i >= 0 && i < PHASES.length - 1) setPhase(a.room, PHASES[i + 1]);
    return { state: roomState(a.room, a.me) };
  },
  resetRoom(body) {
    const a = auth(body); if (a.error) return a;
    if (!a.me.host) return { error: 'Seul l’hôte peut relancer.' };
    if (a.room.phase !== 'screening' && a.room.phase !== 'imitFinal') return { error: 'On ne repart au salon qu’après la projection ou le classement.' };
    a.room.stories = []; a.room.imit = null; a.room.participantIds = []; setPhase(a.room, 'lobby');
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
    if (phase === 'imitWord' && a.room.phase === 'imitWord' && a.room.imit && a.me.id === a.room.imit.chooserId) {
      if (a.room.phaseEndsAt && Date.now() >= a.room.phaseEndsAt) {
        expirePhaseIfNeeded(a.room);
        return { ok: true, saved: false, state: roomState(a.room, a.me) };
      }
      a.room.imit.draftWord = clean(body.word, 80);
      return { ok: true, saved: !!a.room.imit.draftWord };
    }
    if (phase === 'imitRecord' && a.room.phase === 'imitRecord' && a.room.imit) {
      if (a.room.phaseEndsAt && Date.now() >= a.room.phaseEndsAt) {
        expirePhaseIfNeeded(a.room);
        return { ok: true, saved: false, state: roomState(a.room, a.me) };
      }
      const audio = body.audio ? String(body.audio) : null;
      const fallbackText = clean(body.fallbackText, 300) || null;
      if (audio && !validAudioData(audio)) return { ok: true, saved: false };
      if (!audio && !fallbackText) return { ok: true, saved: false };
      a.room.imit.drafts[a.me.id] = { audio, fallbackText };
      return { ok: true, saved: true };
    }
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
  },
  submitImitWord(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'imitWord'); if (expired) return expired;
    if (a.room.phase !== 'imitWord' || !a.room.imit) return { state: roomState(a.room, a.me) };
    if (a.me.id !== a.room.imit.chooserId) return { error: 'C’est au joueur tiré au sort d’écrire le mot.' };
    const word = clean(body.word, 80);
    if (!word) return { error: 'Écris un mot à imiter.' };
    a.room.imit.word = word; a.room.imit.wordById = a.me.id;
    setPhase(a.room, 'imitRecord');
    return { state: roomState(a.room, a.me) };
  },
  submitImitRecording(body) {
    const a = auth(body); if (a.error) return a;
    const expired = rejectIfExpired(a, 'imitRecord'); if (expired) return expired;
    if (a.room.phase !== 'imitRecord' || !a.room.imit) return { state: roomState(a.room, a.me) };
    const audio = body.audio ? String(body.audio) : null;
    const fallbackText = clean(body.fallbackText, 300) || null;
    if (!audio && !fallbackText) return { error: 'Enregistre ton imitation ou écris un texte.' };
    if (audio && !validAudioData(audio)) return { error: 'Audio invalide, vide ou trop lourd. Réenregistre ton imitation.' };
    const prev = a.room.imit.recordings[a.me.id];
    a.room.imit.recordings[a.me.id] = { byId: a.me.id, byName: a.me.name,
      audio: audio || (prev ? prev.audio : null),
      fallbackText: fallbackText || (prev ? prev.fallbackText : null) };
    delete a.room.imit.drafts[a.me.id];
    if (activePlayers(a.room).every(p => a.room.imit.recordings[p.id])) advanceImit(a.room);
    return { state: roomState(a.room, a.me) };
  },
  voteImit(body) {
    const a = auth(body); if (a.error) return a;
    // Aucun timer au vote : un vote n'est jamais refusé pour temps écoulé.
    if (a.room.phase !== 'imitListen' || !a.room.imit) return { state: roomState(a.room, a.me) };
    const targetId = String(body.targetId || '');
    if (!activePlayers(a.room).some(p => p.id === targetId)) return { error: 'Joueur introuvable.' };
    if (targetId === a.me.id && activePlayers(a.room).length > 1) return { error: 'Vote pour un autre joueur que toi.' };
    a.room.imit.votes[a.me.id] = targetId;
    // Tout le monde a voté : round suivant tout seul, sans attendre l'hôte.
    // Sinon on reste en écoute/vote, sans chrono, jusqu'au dernier vote ou
    // jusqu'à ce que l'hôte passe au round suivant.
    if (activePlayers(a.room).every(p => a.room.imit.votes[p.id])) {
      advanceImit(a.room);
      return { state: roomState(a.room, a.me) };
    }
    return { state: roomState(a.room, a.me, { omitImitAudio: true }) };
  },
  imitPlay(body) {
    const a = auth(body); if (a.error) return a;
    if (a.room.phase !== 'imitListen' || !a.room.imit) return { error: 'Pas en écoute des imitations.' };
    if (!a.me.host) return { error: 'Seul l’hôte peut appuyer sur Play.' };
    const targetId = String(body.targetId || '');
    if (!activePlayers(a.room).some(p => p.id === targetId)) return { error: 'Joueur introuvable.' };
    const c = a.room.imit.playControl || (a.room.imit.playControl = { playerId: null, playing: false, nonce: 0 });
    c.playerId = targetId; c.playing = true; c.nonce = (c.nonce || 0) + 1;
    return { state: roomState(a.room, a.me, { omitImitAudio: true }) };
  },
  imitStop(body) {
    const a = auth(body); if (a.error) return a;
    if (a.room.phase !== 'imitListen' || !a.room.imit) return { error: 'Pas en écoute des imitations.' };
    if (!a.me.host) return { error: 'Seul l’hôte peut arrêter la lecture.' };
    const c = a.room.imit.playControl || (a.room.imit.playControl = { playerId: null, playing: false, nonce: 0 });
    c.playing = false; c.nonce = (c.nonce || 0) + 1;
    return { state: roomState(a.room, a.me, { omitImitAudio: true }) };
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
