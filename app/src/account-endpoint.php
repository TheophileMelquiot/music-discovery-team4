<?php
declare(strict_types=1);

ini_set('display_errors', '0');
require dirname(__DIR__) . '/accounts.php';
require __DIR__ . '/study.php';

// Termine la requête avec une réponse JSON privée et sans cache.
function respond(int $status, array $data): void
{
    http_response_code($status);
    echo json_encode($data, JSON_THROW_ON_ERROR);
    exit;
}

// Vérifie le format et la taille d'un identifiant du catalogue.
function validTrackId(mixed $id): bool
{
    return is_string($id) && preg_match('/\A[a-z0-9][a-z0-9_-]{0,63}\z/i', $id) === 1;
}

// Valide l'instantané et ne conserve que les champs utilisés par le lecteur.
function validateProgress(mixed $data): array
{
    if (!is_array($data)
        || !array_key_exists('current', $data)
        || ($data['current'] !== null && !validTrackId($data['current']))
        || !in_array($data['level'] ?? null, [0, 1, 2, 3, 4], true)
        || !in_array($data['slot'] ?? null, [0, 1, 2, 3], true)) {
        respond(422, ['error' => 'Invalid progress.']);
    }

    $progress = ['current' => $data['current'], 'level' => $data['level'], 'slot' => $data['slot']];
    foreach (['seen', 'likes', 'dislikes'] as $field) {
        $ids = $data[$field] ?? null;
        if (!is_array($ids) || !array_is_list($ids) || count($ids) > 5000) {
            respond(422, ['error' => 'Invalid progress.']);
        }
        foreach ($ids as $id) {
            if (!validTrackId($id)) {
                respond(422, ['error' => 'Invalid track ID.']);
            }
        }
        $progress[$field] = array_values(array_unique($ids));
    }
    return $progress;
}

// Le client reçoit uniquement les données nécessaires à son compte.
function publicProfile(PDO $db, array $row): array
{
    return [
        'id' => (int) $row['id'],
        'nickname' => $row['nickname'],
        'revision' => (int) $row['revision'],
        'progress' => $row['progress'] === null ? null : json_decode($row['progress'], true, 16, JSON_THROW_ON_ERROR),
        'studyConsent' => studyConsent($db, (int) $row['id']),
    ];
}

// Vérifie la session en base pour tenir compte d'une éventuelle réinitialisation du PIN.
function sessionProfile(PDO $db): array|false
{
    if (!isset($_SESSION['profile_id'], $_SESSION['code_hash'], $_SESSION['expires_at'])
        || $_SESSION['expires_at'] <= time()) {
        $_SESSION = [];
        return false;
    }
    $find = $db->prepare('SELECT profiles.id, revision, progress, nickname
        FROM profiles JOIN account_credentials ON profile_id = profiles.id
        WHERE profiles.id = ? AND code_hash = ?');
    $find->execute([$_SESSION['profile_id'], $_SESSION['code_hash']]);
    $row = $find->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        $_SESSION = [];
    }
    return $row;
}

// Serialize study enrollment changes, progress saves, and event writes for this profile.
function lockSessionProfile(PDO $db, int $profileId): array
{
    $lock = $db->prepare('UPDATE profiles SET revision = revision WHERE id = ? AND code_hash = ?');
    $lock->execute([$profileId, $_SESSION['code_hash']]);
    $row = sessionProfile($db);
    if (!$row) {
        $db->rollBack();
        respond(401, ['error' => 'Your session ended.']);
    }
    return $row;
}

// Compte les tentatives en base même si le navigateur n'envoie aucun cookie.
function countAccountAttempt(PDO $db, string $scope, int $expiresAt): int
{
    $upsert = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite'
        ? 'ON CONFLICT(scope) DO UPDATE SET
            hits = CASE WHEN expires_at = excluded.expires_at THEN MIN(hits + 1, 61) ELSE 1 END,
            expires_at = excluded.expires_at'
        : 'ON DUPLICATE KEY UPDATE
            hits = CASE WHEN expires_at = VALUES(expires_at) THEN LEAST(hits + 1, 61) ELSE 1 END,
            expires_at = VALUES(expires_at)';
    $write = $db->prepare('INSERT INTO account_attempts (scope, hits, expires_at) VALUES (?, 1, ?) ' . $upsert);
    $write->execute([$scope, $expiresAt]);
    $read = $db->prepare('SELECT hits FROM account_attempts WHERE scope = ?');
    $read->execute([$scope]);
    return (int) $read->fetchColumn();
}

function limitAccountAttempts(PDO $db, ?string $nicknameScope): void
{
    $now = time();
    $expiresAt = (intdiv($now, 3600) + 1) * 3600;
    $ip = 'ip:' . ($_SERVER['REMOTE_ADDR'] ?? 'unknown');
    $db->beginTransaction();
    $limited = countAccountAttempt($db, $ip, $expiresAt) > 60;
    if (!$limited && $nicknameScope !== null) {
        $limited = countAccountAttempt($db, $nicknameScope, $expiresAt) > 5;
    }
    $db->commit();
    if ($limited) {
        header('Retry-After: ' . ($expiresAt - $now));
        respond(429, ['error' => 'Too many attempts. Try again later.']);
    }
    if (random_int(1, 100) === 1) {
        $delete = $db->prepare('DELETE FROM account_attempts WHERE expires_at <= ?');
        $delete->execute([$now]);
    }
}

function findAccount(PDO $db, string $nickname): array|false
{
    $find = $db->prepare('SELECT profiles.id, code_hash, revision, progress, nickname, pin_hash
        FROM account_credentials JOIN profiles ON profiles.id = profile_id WHERE nickname = ?');
    $find->execute([$nickname]);
    return $find->fetch(PDO::FETCH_ASSOC);
}

function registerAccount(PDO $db, string $nickname, string $pin): array
{
    $pinHash = password_hash(accountPinInput($pin), PASSWORD_BCRYPT);
    $sessionVersion = bin2hex(random_bytes(32));
    $db->beginTransaction();
    $insert = $db->prepare('INSERT INTO profiles (code_hash) VALUES (?)');
    $insert->execute([$sessionVersion]);
    $profileId = (int) $db->lastInsertId();

    try {
        $insert = $db->prepare('INSERT INTO account_credentials (profile_id, nickname, pin_hash) VALUES (?, ?, ?)');
        $insert->execute([$profileId, $nickname, $pinHash]);
    } catch (PDOException $error) {
        $db->rollBack();
        if ($error->getCode() === '23000' && findAccount($db, $nickname)) {
            respond(409, ['error' => 'This nickname is already taken.']);
        }
        throw $error;
    }
    $db->commit();
    return ['id' => $profileId, 'nickname' => $nickname, 'revision' => 0, 'progress' => null, 'code_hash' => $sessionVersion];
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

try {
    // Les écritures passent uniquement par des requêtes JSON du site.
    $method = $_SERVER['REQUEST_METHOD'];
    $action = null;
    if ($method === 'POST') {
        $type = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]));
        if ($type !== 'application/json') {
            respond(415, ['error' => 'JSON required.']);
        }
        $body = file_get_contents('php://input', false, null, 0, 262145);
        if (strlen($body) > 262144) {
            respond(413, ['error' => 'Request too large.']);
        }
        $data = json_decode($body, true, 16);
        $action = is_array($data) ? ($data['action'] ?? null) : null;
        if (!in_array($action, ['login', 'register', 'save', 'logout', 'study', 'track'], true)) {
            respond(400, ['error' => 'Invalid action.']);
        }
    } elseif ($method !== 'GET') {
        header('Allow: GET, POST');
        respond(405, ['error' => 'Method not allowed.']);
    }

    // Utilise un répertoire privé pour que le nettoyage d'une autre application ne coupe pas la session.
    $db = openAccountDatabase(PHP_SAPI !== 'cli-server');
    $sessionLifetime = 30 * 24 * 60 * 60;
    $sessionDirectory = accountDataDirectory() . '/sessions';
    ensureAccountDirectory($sessionDirectory);
    session_save_path($sessionDirectory);
    session_name('onde_b');
    $cookie = [
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Strict',
        'secure' => !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off',
    ];
    session_set_cookie_params($cookie + ['lifetime' => $sessionLifetime]);
    if (!session_start([
        'use_strict_mode' => 1, 'use_only_cookies' => 1,
        'gc_maxlifetime' => $sessionLifetime, 'gc_probability' => 1, 'gc_divisor' => 100,
    ])) {
        throw new RuntimeException('Cannot start the session.');
    }

    if ($action === 'login' || $action === 'register') {
        $nickname = is_string($data['nickname'] ?? null) ? trim($data['nickname']) : '';
        $pin = $data['pin'] ?? null;
        if (!preg_match('/\A[A-Za-z0-9_-]{1,24}\z/', $nickname) || !is_string($pin) || !preg_match('/\A[0-9]{4}\z/', $pin)) {
            respond(422, ['error' => 'Enter a valid nickname and a four-digit PIN.']);
        }

        $nicknameScope = 'nickname:' . strtolower($nickname);
        limitAccountAttempts($db, $action === 'login' ? $nicknameScope : null);
        if ($action === 'login') {
            $row = findAccount($db, $nickname);
            if (!$row || !password_verify(accountPinInput($pin), $row['pin_hash'])) {
                respond(401, ['error' => 'Incorrect nickname or PIN.']);
            }
            $reset = $db->prepare('DELETE FROM account_attempts WHERE scope = ?');
            $reset->execute([$nicknameScope]);
        } else {
            $row = registerAccount($db, $nickname, $pin);
        }

        if (!session_regenerate_id(true)) {
            throw new RuntimeException('Cannot renew the session ID.');
        }
        $_SESSION = [
            'profile_id' => (int) $row['id'], 'code_hash' => $row['code_hash'], 'expires_at' => time() + $sessionLifetime,
        ];
        respond($action === 'register' ? 201 : 200, ['profile' => publicProfile($db, $row)]);
    }

    // Les écritures utilisent l'identité de la session. L'ID envoyé détecte un changement d'onglet.
    $row = sessionProfile($db);
    if ($method === 'GET') {
        respond(200, ['profile' => $row ? publicProfile($db, $row) : null]);
    }
    if (!$row) {
        respond(401, ['error' => 'Your session ended.']);
    }
    if (($data['profileId'] ?? null) !== (int) $row['id']) {
        respond(409, ['error' => 'The active profile changed.']);
    }
    if ($action === 'logout') {
        $_SESSION = [];
        session_destroy();
        setcookie(session_name(), '', $cookie + ['expires' => time() - 3600]);
        respond(200, ['profile' => null]);
    }

    $profileId = (int) $row['id'];
    if ($action === 'study' || $action === 'track') {
        if ($action === 'study' && !is_bool($data['enabled'] ?? null)) {
            respond(422, ['error' => 'Invalid study preference.']);
        }
        $events = $action === 'track' ? validateStudyEvents($data['events'] ?? null, true) : [];
        $db->beginTransaction();
        $lockedProfile = lockSessionProfile($db, $profileId);
        if ($action === 'study') {
            $consent = changeStudyConsent($db, $profileId, $data['enabled']);
            $result = ['studyConsent' => $consent, 'profile' => publicProfile($db, $lockedProfile)];
        } else {
            insertStudyEvents($db, $profileId, $data['studyConsent'] ?? null, $events);
            $result = ['studyConsent' => studyConsent($db, $profileId)];
        }
        $db->commit();
        respond(200, $result);
    }

    // Compare la version pendant l'écriture pour éviter d'écraser une reprise plus récente.
    $revision = $data['revision'] ?? null;
    if (!is_int($revision) || $revision < 0) {
        respond(422, ['error' => 'Invalid revision.']);
    }
    $progress = json_encode(validateProgress($data['progress'] ?? null), JSON_THROW_ON_ERROR);
    $events = validateStudyEvents($data['events'] ?? [], false);
    $db->beginTransaction();
    lockSessionProfile($db, $profileId);
    $consent = studyConsent($db, $profileId);
    if ($consent === null || $consent !== ($data['studyConsent'] ?? null)) {
        $db->rollBack();
        respond(403, ['error' => 'Join the study to continue.']);
    }
    $update = $db->prepare('UPDATE profiles SET progress = ?, revision = revision + 1
        WHERE id = ? AND code_hash = ? AND revision = ?');
    $update->execute([$progress, $profileId, $_SESSION['code_hash'], $revision]);
    $updated = $update->rowCount() === 1;
    $saved = $updated ? null : sessionProfile($db);
    if ($updated) {
        insertStudyEvents($db, $profileId, $consent, $events);
        $db->commit();
        respond(200, ['revision' => $revision + 1]);
    }
    $db->rollBack();
    // The original transaction already stored its events if its response was lost.
    if ($saved && $saved['progress'] === $progress) {
        respond(200, ['revision' => (int) $saved['revision']]);
    }
    respond(409, ['error' => 'Saved progress changed.']);
} catch (Throwable $error) {
    if (isset($db) && $db->inTransaction()) {
        $db->rollBack();
    }
    error_log($error->getMessage());
    respond(500, ['error' => 'The account service is unavailable.']);
}
