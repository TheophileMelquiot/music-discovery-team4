"use strict";

const schedules = [[0, 0, 0, 0], [0, 0, 1, 0], [0, 1, 0, 1], [1, 0, 1, 1], [1, 1, 1, 1]];
const normalized = new WeakMap();
const normalizeTag = value => String(value || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLowerCase();

function tagsOf(track) {
  if (!normalized.has(track)) {
    normalized.set(track, {
      artist: track.artistId || normalizeTag(track.artist),
      genre: normalizeTag(track.genre),
      subgenre: normalizeTag(track.subgenre || track.genre),
      mood: normalizeTag(track.mood)
    });
  }
  return normalized.get(track);
}

const count = (map, key) => map.get(key) || 0;
const add = (map, key, amount) => { if (key) map.set(key, count(map, key) + amount); };
const isTempo = bpm => Number.isFinite(bpm) && bpm >= 30 && bpm <= 300;

function tempoMatch(first, second) {
  if (!isTempo(first) || !isTempo(second)) return 0;
  const interval = Math.abs(Math.log2(first / second));
  const proximity = distance => Math.max(0, 1 - distance / 0.24);
  return Math.max(proximity(interval), 0.6 * proximity(Math.abs(1 - interval)));
}

function profileMatch(first, second) {
  if (!first?.bins || !second?.bins || first.method !== second.method || first.bins.length !== second.bins.length) return 0;
  let overlap = 0, firstPower = 0, secondPower = 0;
  for (let index = 0; index < first.bins.length; index++) {
    overlap += first.bins[index] * second.bins[index];
    firstPower += first.bins[index] ** 2;
    secondPower += second.bins[index] ** 2;
  }
  return firstPower && secondPower ? overlap / Math.sqrt(firstPower * secondPower) : 0;
}

function rankNext(tracks, votes, seen, level, slot, variant = "rhythm", random = Math.random) {
  const heard = new Set(seen), recent = new Set(seen.slice(-5));
  const genreVote = new Map(), subgenreVote = new Map(), moodVote = new Map(), artistVote = new Map();
  const genreVisits = new Map(), subgenreVisits = new Map(), artistVisits = new Map(), artistRecent = new Set();
  const likedTempos = new Map(), likedProfiles = [];
  let hasVotes = false;

  // Skips balance exposure. Only votes contribute to preferences.
  for (const track of tracks) {
    const { artist, genre, subgenre, mood } = tagsOf(track);
    if (heard.has(track.id)) {
      add(genreVisits, genre, 1);
      add(subgenreVisits, subgenre, 1);
      add(artistVisits, artist, 1);
      if (recent.has(track.id)) artistRecent.add(artist);
    }
    const vote = votes[track.id];
    if (!vote) continue;
    hasVotes = true;
    const weight = vote > 0 ? 1 : -0.75;
    add(genreVote, genre, weight);
    add(subgenreVote, subgenre, weight);
    add(moodVote, mood, weight);
    add(artistVote, artist, weight);
    if (vote > 0 && isTempo(track.bpm)) add(likedTempos, Math.round(track.bpm), 1);
    if (vote > 0 && track.rhythm?.bins) likedProfiles.push(track.rhythm);
  }

  const tempoScores = new Map();
  const scores = raw => Math.sign(raw) * Math.log1p(Math.abs(raw));
  function rhythmBonus(track) {
    let tempo = 0, profile = 0;
    if (variant !== "metadata" && isTempo(track.bpm) && likedTempos.size) {
      if (!tempoScores.has(track.bpm)) {
        let match = 0;
        for (const [bpm, amount] of likedTempos) match += tempoMatch(track.bpm, bpm) ** 2 * amount;
        tempoScores.set(track.bpm, 0.38 * (1 - 1 / (1 + match)));
      }
      tempo = tempoScores.get(track.bpm);
    }
    if (variant === "rhythm" && track.rhythm) {
      let match = 0;
      for (const rhythm of likedProfiles) match += profileMatch(track.rhythm, rhythm) ** 3;
      profile = 0.24 * (1 - 1 / (1 + match));
    }
    return tempo + profile;
  }

  const requested = hasVotes ? schedules[level][slot % 4] : null;
  let best = null;
  let bestScore = -Infinity;
  let ties = 0;
  for (const track of tracks) {
    if (votes[track.id] || heard.has(track.id)) continue;
    const { artist, genre, subgenre, mood } = tagsOf(track);
    const shown = count(artistVisits, artist);
    const nearby = artistRecent.has(artist);
    const repetition = 0.2 * Math.log1p(shown) + Number(nearby) * 1.65;
    const subgenreAffinity = count(subgenreVote, subgenre);
    const artistAffinity = count(artistVote, artist);
    const adventure = Number(artistAffinity <= 0 && !nearby && shown <= 1 && subgenreAffinity <= 0);
    const matched = requested === null || adventure === requested;
    const novelty = Math.log1p(count(subgenreVisits, subgenre));
    const taste = 1.15 * scores(subgenreAffinity) + 0.55 * scores(count(genreVote, genre))
      + 0.7 * scores(count(moodVote, mood)) + 0.45 * scores(artistAffinity);
    let score = -count(genreVisits, genre) - 0.4 * novelty - repetition;
    if (hasVotes) {
      score = adventure ? 0.55 * taste - 0.65 * novelty - 0.4 * shown : taste - 0.1 * novelty;
      score += rhythmBonus(track) - repetition;
    }
    // Prefer the requested pool. One pass ranks the available candidates.
    if (!best || (matched && !best.matched) || (matched === best.matched && score > bestScore)) {
      best = { track, requested, adventure: Boolean(adventure), matched };
      bestScore = score;
      ties = 1;
    } else if (requested === null && score === bestScore) {
      // Sample equally among the best starter tracks while preserving exposure balance.
      ties++;
      if (random() < 1 / ties) best = { track, requested, adventure: Boolean(adventure), matched };
    }
  }
  return best;
}

function pickNext(tracks, votes, seen, level, slot, variant) {
  return rankNext(tracks, votes, seen, level, slot, variant)?.track || null;
}

if (typeof module !== "undefined") {
  module.exports = { catalogue: require("./catalogue.js"), pickNext, rankNext, profileMatch, tempoMatch };
}
