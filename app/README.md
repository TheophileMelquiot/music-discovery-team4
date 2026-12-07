# CrateHop

CrateHop is a web app for exploring **2,500 tracks**, playing 30-second previews, and saving favorites. The pilot is designed for up to 15 people in France, with a €0 budget and no music account to connect. [Pilot scope](../docs/project/web-application-plan.md)

## Run the app

From the repository root, use PHP 8.1+ with the `pdo_sqlite` extension enabled to run the local app with accounts. Ctrl+C stops the server. [Open CrateHop](http://127.0.0.1:8000)

```powershell
php -S 127.0.0.1:8000 -t app/public
```

Sign in with a nickname and a four-digit PIN, or select **Create an account** first. Then select **Join study** to unlock the app. Signing in on another device restores your study enrollment, current track, favorites, dislikes, skipped tracks, and exploration setting. The browser stays signed in for 30 days or until **Sign out**.

To replace a lost PIN, run `php app/accounts.php reissue 1`, using the participant's profile ID. Share the generated PIN with that participant. Their progress stays on the account and their existing sessions expire.

The local database, session files, and PIN key live under `app/.local/`, outside the public directory and excluded from Git.

## Deploy on alwaysdata

Use the Free plan for the non-commercial pilot. Select PHP 8.3 or later with `pdo_mysql`. Create a MariaDB database and a database user with rights on that database. In phpMyAdmin, select the new database and import [`sql/mariadb.sql`](sql/mariadb.sql). [alwaysdata plans](https://help.alwaysdata.com/fr/docs/admin-facturation/facturation/prix-cloud-public/) · [PHP hosting](https://help.alwaysdata.com/en/docs/web-hosting/languages/php/configuration/) · [MariaDB setup](https://help.alwaysdata.com/fr/docs/hebergement-web/bases-de-donnees/mariadb/)

1. Use SSH/SFTP to put `accounts.php`, `database.example.php`, `public/`, `src/`, and `sql/` together in `~/cratehop/`. If using the deployment ZIP, upload it to your alwaysdata home directory and extract it with `unzip -o ~/cratehop-alwaysdata.zip -d ~/cratehop`. [SSH/SFTP access](https://help.alwaysdata.com/en/docs/web-hosting/remote-access/ssh/)
2. In `~/cratehop/`, create the private `.local/` directory. Copy `database.example.php` to `.local/database.php`, fill in the host, database name, user and password from the dashboard, and make the configuration readable only by the hosting account. Keep this file and the ZIP outside the web root. Use your actual database password only in the private configuration.
3. In **Web > Sites**, create or edit the PHP site for your `alwaysdata.net` address. Set its root directory to `cratehop/public` and force HTTPS. Open `https://YOUR-ACCOUNT.alwaysdata.net/api/account.php` in a private window. The expected response is `{"profile":null}`. This checks the API route and database connection. The test account in the next step checks the schema and writes. [HTTPS certificates](https://help.alwaysdata.com/en/docs/web-hosting/sites/ssl-tls/lets-encrypt/)
4. Create a test account and verify that the feed stays locked until you select **Join study**. Like a track, then close and reopen the browser to check that the account stays signed in. Sign in from a second browser or device and check the same favorites and feed position. Confirm the site opens over mobile data and the Deezer preview plays on physical phones.

For the nickname and PIN update, export the hosted database and reimport `sql/mariadb.sql` before updating the application files. The script creates the required tables if they are missing. Keep `.local/` and the MariaDB database in place on updates. Back up the private `.local/pin.key` once it is created, so PINs can still be checked if the server is restored. The test data in the team's local SQLite copy is separate from the hosted pilot.

### Pilot tracking

The class pilot requires study enrollment to use the app. Tracking begins when a signed-in participant selects **Join study**. The server stores pseudonymous card impressions, reactions, exploration changes and timestamps. Votes and their study events are saved together. Participants can select **Leave study and delete activity** on any device to remove raw study events from the active database and lock the feed again. Their saved favorites and progress stay on the account.

Before inviting testers, give them the study information and contact for data requests, and agree on the retention period. Keep the mapping from participant names to profile IDs outside the app. In phpMyAdmin, run [`sql/pilot-report.sql`](sql/pilot-report.sql) against MariaDB for participation, time to first like, recommendation pools and individual activity. The session identifier represents a signed-in browser session. A restored card may have no pool attribution because its original selection happened in a prior page load.

## Discover and save tracks

The cover, title, artist, and vote buttons fit on the first mobile screen. The **Exploration** dial under the buttons has five positions. Tap a mark, drag the dial, or focus it and use the arrow keys. Select **Turn on sound**, then swipe up over the cover or rate the track to move on. On desktop, scrolling over the cover also advances the feed.

The player and dial use CSS for depth. The cover animation respects the browser’s reduced-motion preference. The app serves Space Grotesk locally. [SIL Open Font License](public/fonts/space-grotesk-OFL.txt)

The preview plays with the widget collapsed. **Deezer**, next to the artist, opens the player controls and a link to the track on Deezer’s English site. If autoplay is blocked, open the player and press **Play**. Closing the controls leaves the preview playing. Changing tracks stops the previous player. The sound button can turn off autoplay for the session.

The theme button switches between light and dark. On desktop, **Phone view** displays the app in a 390 px column. Changing the view, theme, or dial setting keeps the current track open. The playing widget adopts a new theme when the next track loads.

## Catalog

The catalog contains **2,500 tracks from 221 artists across eight genres**. The December 2 expansion preserves the 1,000 previously published recordings and adds 1,500 checked against Deezer for metadata, artwork, preview availability, and availability in France. [App catalog](public/catalogue.js) · [50-track report](catalogue/bilan-50.json) · [Expansion report](catalogue/bilan.json)

Well-known tracks and discoveries come from an editorial list of albums with a subgenre and dominant mood. The importer takes turns sampling each album, starting with the tracks Deezer ranks highest. For new tracks, the mood describes the album. ISRCs are used for deduplication and for generating a stable local key distinct from the Deezer ID. Matches with discrepancies in artist, title, edition, or duration are flagged for review. Deezer serves official covers and its widget plays the previews. [Editorial list](catalogue/albums.txt) · [Importer](catalogue/import.py) · [Deezer widget](https://widget.deezer.com/) · [Deezer developer terms](https://cdns-content.dzcdn.net/pdf/CGV-ww.pdf#page=27)

To repeat the 50-track batch or extend the published catalog, run these commands from the repository root. The local cache lets the import resume without requesting the same metadata again. To rebuild from the editorial list, omit `--extend`. Use a new `--cache` path to recheck availability with Deezer. Signed preview URLs are omitted from the cache and catalog.

```powershell
python app/catalogue/import.py --target 50 --report app/catalogue/bilan-50.json
python app/catalogue/import.py --extend --target 2500
```

## Recommendations

Before the first vote, the feed draws randomly among its best-scoring tracks and favors genres and artists it has shown less often. The first card for a new account is stable across reloads. The first like or dislike activates recommendations based on subgenres, genres, moods, and artists. The dial asks for zero to four adventurous cards per cycle of four. If the requested pool is empty, the feed falls back to the other pool. Skipping counts as exposure and leaves preferences as they were. [Ranking code](public/discovery.js)

Tempo and rhythm profiles each give a small bonus when available. A Deezer tempo of `0` becomes `null`. A tempo at half or double speed gets a smaller bonus than an exact match. For the 50-track sample, the AcousticBrainz archive is queried when an ISRC identifies a single MusicBrainz recording and the title and duration match. For the four original CC BY 4.0 MP3 tracks, the local analysis detects onsets, estimates BPM, and uses a tempogram to summarize periodic patterns if the beat is stable enough. The source is recorded for each track. [Rhythm report](catalogue/bilan-rythmes.json) · [MusicBrainz](https://musicbrainz.org/doc/MusicBrainz_API) · [AcousticBrainz](https://acousticbrainz.org/data) · [librosa](https://librosa.org/doc/0.11.0/beat.html) · [License](https://creativecommons.org/licenses/by/4.0/)

The catalog has **1,228 tempos** and **19 rhythm profiles**. The sample yielded 16 AcousticBrainz profiles and local analysis supplied three tempograms. MusicBrainz returned 13 HTTP 503 responses. “Signal to Noise” has no tempo value because its segments did not confirm the same beat.

Kevin MacLeod made “Monkeys Spinning Monkeys” and “Sneaky Snitch.” Scott Buckley made “Childhood” and “Signal to Noise.” [Kevin MacLeod](https://incompetech.com/music/royalty-free/) · [Childhood](https://www.scottbuckley.com.au/library/childhood/) · [Signal to Noise](https://www.scottbuckley.com.au/library/signal-to-noise/)

```powershell
python -m pip install librosa==0.11.0
python app/catalogue/rythmes.py
python app/catalogue/import.py
```

## Ranking and playback tests

The benchmark tests three taste profiles at five dial positions, with 20 recommendations per combination. It checks all 2,500 tracks, randomized starters, original IDs, missing metadata, half/double-tempo matching, and cadence even when the profile likes all major genres. It reports artist and subgenre diversity and the 95th percentile of selection time. Time to the first favorite will be measured with pilot participants.

| Variant | Avg. distinct artists per 20 | Avg. distinct subgenres per 20 | Cadence matched |
| --- | ---: | ---: | ---: |
| Metadata | 14.27 | 11.13 | 300/300 |
| Metadata and BPM | 14.20 | 11.13 | 300/300 |
| Metadata, BPM, and rhythm profile | 14.20 | 11.13 | 300/300 |

The two rhythm variants selected 155 of 300 tracks from the favorite genre in this simulation, versus 151 with metadata alone. The rhythm profile resolves ties in a test with equal tempos. The 0.76% coverage limits conclusions about its effect on diversity.

The playback test uses a simulated widget. It checks the dial with touch and keyboard, swipes, votes, rapid skips, widget failures, favorites, reloads, themes, and phone view. It checks first-screen visibility at 320 × 568, 360 × 640, 390 × 667, and 390 × 844 px, including a long title. With `APP_URL`, the tests connect to the local server. Otherwise, Playwright serves the same files in an isolated profile.

```powershell
npm install --prefix app --no-save --no-package-lock playwright
$env:APP_URL = 'http://127.0.0.1:8000'
node app/tests/discovery.test.js
node app/tests/playback.test.js
node app/tests/playback.test.js --real
```

Run `node app/tests/accounts.test.js` with PHP on the path to test the sign-in and enrollment requirements, session persistence across an Edge restart, progress on another device, and study withdrawal using a temporary local database.

## Real Deezer playback

The `--real` test runs the Deezer player in Edge with a simulated Pixel 7 touchscreen. It waits for the `playing` event and checks that the audio time advances. It measures the delay from the track change or from touching **Turn on sound**. It also checks that the previous player is removed when moving to another track or opening favorites.

On December 1, 2026, all four actions started the 29.99-second previews automatically with the player collapsed. One run measured about 2.2 s after **Turn on sound**, 1.2 s after a vote, 1.5 s after a swipe, and 1.0 s from favorites. The test also started a preview manually through **Deezer** and confirmed that sound continues when the controls close. In a separate test of an earlier version, swiping took 1.04 s with document prefetch and 1.07 s without it. The feed uses Deezer preconnections. Safari on iOS and Chrome on Android still need testing on physical phones. [Chrome autoplay rules](https://developer.chrome.com/blog/autoplay) · [WebKit media rules](https://webkit.org/blog/6784/new-video-policies-for-ios/)

## Physical phone test and next steps

Open the deployed HTTPS pilot link on a physical phone in a private browsing window. Verify sign-in and study enrollment, then check autoplay with the player collapsed, playback after a swipe or vote, and manual playback through **Deezer**. Replay a favorite and check that sound stops when you return to the list. Repeat over mobile data. Record the device, browser version, and perceived delay. [Build plan](../docs/project/build-plan.md)
