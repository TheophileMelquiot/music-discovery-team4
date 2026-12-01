"""Check the sample by ISRC and analyze the four CC BY 4.0 audio files."""

import argparse
from collections import Counter
import importlib
import json
import math
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


catalogue_import = importlib.import_module("import")
ROOT = catalogue_import.ROOT
LOCAL = {"monkeys": "monkeys.mp3", "sneaky": "sneaky.mp3", "childhood": "childhood.mp3", "signal": "signal.mp3"}
USER_AGENT = "MusicDiscoverySaclay/2.0 (academic catalogue verification)"


def get_json(url):
    request = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urlopen(request, timeout=12) as response:
        return json.load(response)


def match_recordings(tracks, checks):
    mbids = {}
    next_request = 0.0
    for track in tracks:
        reference = str(track["deezerId"])
        if not track.get("isrc"):
            checks[reference] = "missing ISRC"
            continue
        time.sleep(max(0, next_request - time.monotonic()))
        next_request = time.monotonic() + 1.08
        try:
            response = get_json(f"https://musicbrainz.org/ws/2/isrc/{track['isrc']}?fmt=json")
        except HTTPError as error:
            checks[reference] = "ISRC not found in MusicBrainz" if error.code == 404 else f"MusicBrainz HTTP {error.code}"
            continue
        except (URLError, TimeoutError, ValueError):
            checks[reference] = "MusicBrainz unavailable"
            continue
        recordings = response.get("recordings", [])
        if len(recordings) != 1:
            checks[reference] = "ambiguous or missing MusicBrainz ISRC"
            continue
        recording = recordings[0]
        title = catalogue_import.normalize(track["title"])
        candidate = catalogue_import.normalize(recording["title"])
        version = catalogue_import.normalize(track.get("version") or "")
        duration = recording.get("length")
        if (
            candidate not in (title, title.removesuffix(version))
            or duration is None or abs(duration / 1000 - track["duration"]) > 3
            or recording.get("video")
        ):
            checks[reference] = "uncertain MusicBrainz version or duration"
            continue
        mbids[reference] = recording["id"]
    return mbids


def archive_features(tracks, checks):
    mbids = match_recordings(tracks, checks)
    if not mbids:
        return {}, 0
    features = {}
    ids = sorted(set(mbids.values()))
    for start in range(0, len(ids), 20):
        # The API filter returns BPM but omits beat positions.
        query = urlencode({"recording_ids": ";".join(ids[start:start + 20])})
        try:
            features.update(get_json("https://acousticbrainz.org/api/v1/low-level?" + query))
        except (URLError, TimeoutError, ValueError) as error:
            print(f"AcousticBrainz: {error}", flush=True)
    enriched = {}
    for track in tracks:
        reference = str(track["deezerId"])
        if reference not in mbids:
            continue
        document = features.get(mbids[reference], {}).get("0", {})
        rhythm = document.get("rhythm", {})
        tempo = rhythm.get("bpm")
        beats = rhythm.get("beats_position", [])
        length = document.get("metadata", {}).get("audio_properties", {}).get("length")
        if not document:
            checks[reference] = "AcousticBrainz descriptors missing"
            continue
        if not length or abs(length - track["duration"]) > 3:
            checks[reference] = "uncertain AcousticBrainz duration"
            continue
        if not tempo or not 30 <= tempo <= 300 or len(beats) < 12:
            checks[reference] = "too few AcousticBrainz beats"
            continue
        # Beat intervals expressed as fractions of a beat period.
        period = 60 / tempo
        intervals = [(right - left) / period for left, right in zip(beats, beats[1:]) if right > left]
        if not intervals or sum(0.82 <= distance <= 1.18 for distance in intervals) < 0.6 * len(intervals):
            checks[reference] = "unstable AcousticBrainz beat"
            continue
        bins = [0] * 12
        for distance in intervals:
            index = min(11, max(0, math.floor(6 + 4 * math.log2(distance))))
            bins[index] += 1
        feature = {"rhythm": {"method": "intervalles-acousticbrainz-v1", "bins": [round(value / len(intervals), 4) for value in bins]},
                   "rhythmSource": "AcousticBrainz", "musicBrainzId": mbids[reference]}
        if track["bpmSource"] != "Deezer":
            feature.update(bpm=round(tempo, 1), bpmSource="AcousticBrainz")
        enriched[reference] = feature
        checks[reference] = "AcousticBrainz data validated"
    return enriched, len(mbids)


def waveform(track):
    import librosa
    import numpy as np

    path = ROOT.parent / "public" / "audio" / LOCAL[track["id"]]
    duration = librosa.get_duration(path=path)
    if abs(duration - track["duration"]) > 3:
        return None, f"local file duration mismatch ({duration:.1f} s versus {track['duration']} s)"
    signal, rate = librosa.load(path, offset=5, duration=min(90, duration - 5))
    onset = librosa.onset.onset_strength(y=signal, sr=rate)
    tempo, beats = librosa.beat.beat_track(onset_envelope=onset, sr=rate)
    tempo = float(np.asarray(tempo).item())
    if len(beats) < 12 or not 30 <= tempo <= 300:
        return None, "too few clear beats"
    # Both halves must confirm the same tempo up to an octave.
    for part in np.array_split(onset, 2):
        segment_tempo, _ = librosa.beat.beat_track(onset_envelope=part, sr=rate)
        segment_tempo = float(np.asarray(segment_tempo).item())
        if not segment_tempo:
            return None, "unstable beat in local file"
        octave = math.log2(segment_tempo / tempo)
        if abs(octave - round(octave)) > 0.13:
            return None, "unstable beat in local file"
    gram = librosa.feature.tempogram(onset_envelope=onset, sr=rate)
    summary = np.maximum(0, np.median(gram, axis=1))
    period = 60 * rate / (tempo * 512)
    lags = period * np.geomspace(0.30, 4, num=24)
    bins = np.interp(lags, np.arange(len(summary)), summary)
    if bins.max() < 0.12:
        return None, "periodic patterns too weak"
    profile = (bins / bins.max()).round(4).tolist()
    result = {"rhythm": {"method": "tempogramme-librosa-v1", "bins": profile}, "rhythmSource": "librosa (audio CC BY 4.0)"}
    if track["bpmSource"] != "Deezer":
        result.update(bpm=round(tempo, 1), bpmSource="librosa (audio CC BY 4.0)")
    return result, "local file tempogram validated"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample", "--temoin", type=int, default=50)
    parser.add_argument("--skip-local-audio", "--sans-audio-local", action="store_true")
    parser.add_argument("--skip-archive", "--sans-archive", action="store_true")
    args = parser.parse_args()
    tracks = catalogue_import.read_published()
    sample = tracks[:args.sample]
    archive_checks, local_checks = {}, {}
    features_path = ROOT / "rythmes.json"
    existing = catalogue_import.read_json(features_path, {})
    mbids = 0
    if not args.skip_archive:
        features, mbids = archive_features(sample, archive_checks)
        print(f"Archive: {mbids} ISRC matches, {len(features)} profiles validated.", flush=True)
    else:
        features = existing
    if args.skip_local_audio:
        features.update({reference: data for reference, data in existing.items()
                         if data.get("rhythmSource", "").startswith("librosa")})
    if not args.skip_local_audio:
        for track in tracks:
            if track["id"] in LOCAL:
                data, reason = waveform(track)
                reference = str(track["deezerId"])
                if data:
                    features.setdefault(reference, {}).update(data)
                local_checks[track["title"]] = reason
                print(f"{track['title']}: {reason}.", flush=True)
    previous_report = catalogue_import.read_json(ROOT / "bilan-rythmes.json", {})
    report = {
        "sample": args.sample if not args.skip_archive else previous_report.get("sample", previous_report.get("temoin")),
        "musicBrainzMatches": mbids if not args.skip_archive else previous_report.get("musicBrainzMatches", previous_report.get("correspondancesMusicBrainz")),
        "archive": Counter(archive_checks.values()) if not args.skip_archive else previous_report.get("archive"),
        "localAudio": local_checks if not args.skip_local_audio else previous_report.get("localAudio", previous_report.get("audioLocal")),
    }
    for path, data in ((features_path, features), (ROOT / "bilan-rythmes.json", report)):
        catalogue_import.write(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
