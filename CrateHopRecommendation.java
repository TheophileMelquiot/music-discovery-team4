import java.util.*;

/**
 * CrateHop: how the next track is chosen.
 * Short Java version of the ranking used by the web app (app/public/discovery.js).
 * Principle: learn from likes and dislikes, then let an exploration dial decide
 * how often to leave familiar territory. All parameters are hardcoded.
 * Left out for brevity: tag normalisation and the optional rhythm-profile bonus.
 */
public class CrateHopRecommendation {
    // A tempo (bpm) of 0 means "unknown".
    record Track(String id, String artist, String genre, String subgenre, String mood, double bpm) {}

    // Dial 0 ("Stay close") to 4 ("Surprise me"): 1 = adventurous card, in a cycle of 4.
    static final int[][] DIAL = {{0,0,0,0}, {0,0,1,0}, {0,1,0,1}, {1,0,1,1}, {1,1,1,1}};

    // votes: track id -> +1 (like) or -1 (dislike). seen: ids already shown, oldest first.
    // slot: position in the cycle. Returns null when no unseen track is left.
    static Track next(List<Track> catalog, Map<String, Integer> votes, List<String> seen,
                      int level, int slot, Random random) {
        Set<String> recent = new HashSet<>(seen.subList(Math.max(0, seen.size() - 5), seen.size()));
        Set<String> recentArtists = new HashSet<>();
        Map<String, Double> liking = new HashMap<>();   // preference per tag, from votes
        Map<String, Double> visits = new HashMap<>();   // exposure per tag, from shown cards
        List<Double> likedTempos = new ArrayList<>();

        // Step 1: build the listener profile. A skip counts as exposure, not as a dislike.
        for (Track t : catalog) {
            if (seen.contains(t.id())) {
                for (String key : List.of("G:" + t.genre(), "S:" + t.subgenre(), "A:" + t.artist()))
                    visits.merge(key, 1.0, Double::sum);
                if (recent.contains(t.id())) recentArtists.add(t.artist());
            }
            int vote = votes.getOrDefault(t.id(), 0);
            if (vote == 0) continue;
            double weight = vote > 0 ? 1.0 : -0.75;
            for (String key : List.of("G:" + t.genre(), "S:" + t.subgenre(),
                                      "M:" + t.mood(), "A:" + t.artist()))
                liking.merge(key, weight, Double::sum);
            if (vote > 0 && isTempo(t.bpm())) likedTempos.add((double) Math.round(t.bpm()));
        }

        // Step 2: what does the dial ask for? Nothing until the first vote (-1).
        boolean hasVotes = !liking.isEmpty();
        int requested = hasVotes ? DIAL[level][slot % 4] : -1;

        // Step 3: score every unseen track and keep the best one.
        Track best = null;
        boolean bestMatched = false;
        double bestScore = 0;
        int ties = 0;
        for (Track t : catalog) {
            if (votes.containsKey(t.id()) || seen.contains(t.id())) continue;
            double shown = visits.getOrDefault("A:" + t.artist(), 0.0);
            boolean nearby = recentArtists.contains(t.artist());
            double subLiking = liking.getOrDefault("S:" + t.subgenre(), 0.0);
            double artistLiking = liking.getOrDefault("A:" + t.artist(), 0.0);

            // Adventurous = nothing liked yet about this subgenre or artist, artist rarely seen.
            boolean adventurous = subLiking <= 0 && artistLiking <= 0 && !nearby && shown <= 1;
            boolean matched = requested == -1 || adventurous == (requested == 1);

            double novelty = Math.log1p(visits.getOrDefault("S:" + t.subgenre(), 0.0));
            double repetition = 0.2 * Math.log1p(shown) + (nearby ? 1.65 : 0);
            double taste = 1.15 * damp(subLiking)
                    + 0.55 * damp(liking.getOrDefault("G:" + t.genre(), 0.0))
                    + 0.70 * damp(liking.getOrDefault("M:" + t.mood(), 0.0))
                    + 0.45 * damp(artistLiking);

            double score;
            if (!hasVotes) {            // cold start: spread across genres and subgenres
                score = -visits.getOrDefault("G:" + t.genre(), 0.0) - 0.4 * novelty - repetition;
            } else {
                score = adventurous ? 0.55 * taste - 0.65 * novelty - 0.4 * shown
                                    : taste - 0.1 * novelty;
                score += tempoBonus(t.bpm(), likedTempos) - repetition;
            }

            // The requested pool wins over score. If it is empty, the other pool is used.
            if (best == null || (matched && !bestMatched)
                    || (matched == bestMatched && score > bestScore)) {
                best = t;
                bestMatched = matched;
                bestScore = score;
                ties = 1;
            } else if (!hasVotes && score == bestScore && random.nextDouble() < 1.0 / ++ties) {
                best = t;               // random choice among equal starter tracks
            }
        }
        return best;
    }

    // Each new vote on the same tag counts less than the previous one.
    static double damp(double x) {
        return Math.signum(x) * Math.log1p(Math.abs(x));
    }

    static boolean isTempo(double bpm) {
        return bpm >= 30 && bpm <= 300;
    }

    // Small bonus (below 0.38) for a tempo close to liked ones, half or double speed included.
    static double tempoBonus(double bpm, List<Double> likedTempos) {
        if (!isTempo(bpm)) return 0;
        double match = 0;
        for (double liked : likedTempos) {
            double gap = Math.abs(Math.log(bpm / liked) / Math.log(2));   // in octaves
            double same = Math.max(0, 1 - gap / 0.24);
            double halfOrDouble = 0.6 * Math.max(0, 1 - Math.abs(1 - gap) / 0.24);
            match += Math.pow(Math.max(same, halfOrDouble), 2);
        }
        return 0.38 * (1 - 1 / (1 + match));
    }

    // Demo with fictional tracks: two calm jazz likes and one rock dislike.
    public static void main(String[] args) {
        List<Track> catalog = List.of(
                new Track("Morning Tide", "Ada", "jazz", "modal jazz", "calm", 80),
                new Track("Slow Harbor", "Ben", "jazz", "modal jazz", "calm", 84),
                new Track("Red Static", "Cleo", "rock", "indie rock", "energetic", 150),
                new Track("Blue Window", "Dan", "jazz", "modal jazz", "calm", 82),
                new Track("Late Train", "Eve", "soul", "neo-soul", "calm", 90),
                new Track("Bright Wire", "Fay", "rock", "indie rock", "energetic", 148));
        Map<String, Integer> votes = Map.of("Morning Tide", 1, "Slow Harbor", 1, "Red Static", -1);
        List<String> seen = List.of("Morning Tide", "Slow Harbor", "Red Static");

        for (int level = 0; level < DIAL.length; level++) {
            System.out.print("Dial " + level + ":");
            for (int slot = 0; slot < 4; slot++) {
                Track t = next(catalog, votes, seen, level, slot, new Random(1));
                System.out.print("  [" + t.id() + "]");
            }
            System.out.println();
        }
    }
}
