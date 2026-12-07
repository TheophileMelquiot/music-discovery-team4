"use strict";

const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { catalogue, pickNext, rankNext, profileMatch, tempoMatch } = require("../public/discovery.js");
const legacy = require("../catalogue/legacy.json");
const report = require("../catalogue/bilan.json");

const song = (id, genre, subgenre = genre, options = {}) => ({ id, genre, subgenre, mood: "Calm", artist: id, ...options });
const sample = [song("a", "jazz"), song("b", "rock"), song("c", "jazz", "jazz", { artist: "a" }), song("d", "rock")];
assert.equal(pickNext(sample, { a: 1 }, ["a"], 0, 0).id, "c");
assert.equal(pickNext(sample, { a: 1 }, ["a"], 4, 0).id, "b");
assert.equal(rankNext(sample, {}, ["a"], 2, 0, "rhythm", () => 0.99).track.id, "b");
assert.equal(rankNext(sample, {}, ["a"], 2, 0, "rhythm", () => 0).track.id, "d");
assert.equal(rankNext(sample, {}, [], 2, 0, "rhythm", () => 0).requested, null);
assert.equal(rankNext(sample, { a: 1 }, ["a"], 0, 0, "rhythm", () => 0).track.id, "c");
assert.equal(pickNext(sample, { a: 1 }, ["a", "b", "d"], 4, 0).id, "c");
assert.equal(pickNext(sample, { a: 1 }, ["b", "c", "d"], 4, 0), null);
assert.equal(rankNext(sample, {}, ["a"], 2, 0, "rhythm", () => 0).track,
  rankNext(sample, { a: 0 }, ["a"], 2, 0, "rhythm", () => 0).track);

// The profile likes both main genres. Unexplored subgenres remain reachable.
const cadence = [song("initial", "Jazz", "JAZZ MODAL"), song("initial-rock", "Rock", "INDIE ROCK")];
const cadenceVotes = { initial: 1, "initial-rock": 1 };
for (let index = 0; index < 8; index++) {
  cadence.push(song(`candidate-${index}`, index % 2 ? "Jazz" : "Rock",
    index < 4 ? (index % 2 ? "jazz modal" : "indie rock") : (index % 2 ? "fusion" : "shoegaze")));
}
for (let level = 0; level < 5; level++) {
  const seen = ["initial", "initial-rock"];
  let adventurous = 0;
  for (let slot = 0; slot < 4; slot++) {
    const result = rankNext(cadence, cadenceVotes, seen, level, slot);
    assert.ok(result.matched);
    adventurous += Number(result.adventure);
    seen.push(result.track.id);
  }
  assert.equal(adventurous, level);
}
const repeat = [song("liked", "Jazz"), song("recent", "Jazz", "Jazz", { artist: "liked" }), song("fresh", "Jazz")];
assert.equal(pickNext(repeat, { liked: 1 }, ["liked"], 0, 0).id, "fresh");

const steady = { method: "tempogram", bins: [0, 1, 0] };
const syncopated = { method: "tempogram", bins: [1, 0, 0] };
const tempos = [song("liked", "Jazz", "Jazz", { bpm: 110, rhythm: steady }),
  song("missing", "Jazz", "Jazz", { bpm: 0 }), song("tempo", "Jazz", "Jazz", { bpm: 112, rhythm: syncopated }),
  song("rhythm", "Jazz", "Jazz", { bpm: 112, rhythm: steady })];
for (const [variant, expected] of [["metadata", "missing"], ["bpm", "tempo"], ["rhythm", "rhythm"]]) {
  assert.equal(pickNext(tempos, { liked: 1 }, ["liked"], 0, 0, variant).id, expected);
}
assert.equal(tempoMatch(0, 70), 0);
assert.equal(tempoMatch(null, 70), 0);
assert.ok(tempoMatch(70, 140) > tempoMatch(70, 100));
assert.ok(tempoMatch(70, 70) > tempoMatch(70, 140));
assert.equal(profileMatch(null, steady), 0);
assert.equal(profileMatch(steady, syncopated), 0);
assert.equal(profileMatch(steady, steady), 1);

assert.equal(catalogue.length, 2500);
assert.equal(report.validated, catalogue.length);
assert.deepEqual(catalogue.slice(0, 24).map(track => [track.id, track.deezerId]), legacy.map(track => [track.id, track.deezerId]));
assert.equal(new Set(catalogue.map(track => track.id)).size, catalogue.length);
assert.equal(new Set(catalogue.map(track => track.deezerId)).size, catalogue.length);
const isrcs = catalogue.map(track => track.isrc).filter(Boolean);
assert.equal(new Set(isrcs).size, isrcs.length);
assert.equal(isrcs.length, report.withIsrc);
for (const track of catalogue) {
  assert.match(track.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(Number.isSafeInteger(track.deezerId) && track.deezerId > 0, track.id);
  assert.ok(track.title && track.artist && track.album && track.genre && track.subgenre && track.mood, track.id);
  assert.equal(track.previewMarket, "FR");
  assert.match(track.cover, /^https:\/\/[^/]+\.dzcdn\.net\//);
  assert.ok(track.bpm === null || (track.bpm >= 30 && track.bpm <= 300 && track.bpmSource));
  assert.ok(track.rhythm === null || (track.rhythmSource && track.rhythm.bins.every(Number.isFinite)));
}

const profiles = [
  { likes: ["French touch", "House"], dislikes: ["Metal"], favored: "Electronic" },
  { likes: ["Modal jazz", "Neo-soul"], dislikes: ["Bass music"], favored: "Jazz" },
  { likes: ["French rap", "Alternative rap"], dislikes: ["Ambient"], favored: "Hip-hop" }
];
const benchmark = [];
for (const variant of ["metadata", "bpm", "rhythm"]) {
  let artistTotal = 0, subgenreTotal = 0, matches = 0, selections = 0, preferred = 0;
  const elapsed = [];
  for (const profile of profiles) {
    const voted = new Map();
    for (const subgenre of profile.likes) {
      for (const track of catalogue.filter(row => row.subgenre === subgenre && row.bpm).slice(0, 3)) voted.set(track.id, 1);
    }
    for (const subgenre of profile.dislikes) {
      for (const track of catalogue.filter(row => row.subgenre === subgenre).slice(0, 2)) voted.set(track.id, -1);
    }
    for (let level = 0; level < 5; level++) {
      const history = [...voted.keys()];
      const picks = [];
      const voteMap = Object.fromEntries(voted);
      let adventureCount = 0;
      for (let index = 0; index < 20; index++) {
        const before = performance.now();
        const result = rankNext(catalogue, voteMap, history, level, index % 4, variant);
        elapsed.push(performance.now() - before);
        picks.push(result.track);
        history.push(result.track.id);
        adventureCount += Number(result.adventure);
        matches += Number(result.matched);
        preferred += Number(result.track.genre === profile.favored);
        selections++;
      }
      assert.equal(adventureCount, level * 5);
      artistTotal += new Set(picks.map(track => track.artistId)).size;
      subgenreTotal += new Set(picks.map(track => track.subgenre)).size;
    }
  }
  elapsed.sort((a, b) => a - b);
  benchmark.push({ variant: variant, "artists / 20": (artistTotal / 15).toFixed(2),
    "subgenres / 20": (subgenreTotal / 15).toFixed(2), "favorite genre / 300": preferred,
    cadence: `${matches}/${selections}`, p95Ms: elapsed[Math.floor(elapsed.length * 0.95)].toFixed(2) });
}
console.table(benchmark);
console.log("Verified 2,500 tracks, randomized starters, ranking, half/double-tempo matching, and cadence.");
