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

// Le client reçoit la progression et sa version, sans l'empreinte du code.
function publicProfile(PDO $db, array $row): array
{
    return [
        'id' => (int) $row['id'],
        'revision' => (int) $row['revision'],
        'progress' => $row['progress'] === null ? null : json_decode($row['progress'], true, 16, JSON_THROW_ON_ERROR),
        'studyConsent' => studyConsent($db, (int) $row['id']),
    ];
}

// Vérifie la session en base pour tenir compte d'un éventuel changement de code.
function sessionProfile(PDO $db): array|false
{
    if (!isset($_SESSION['profile_id'], $_SESSION['code_hash'])) {
        return false;
    }
    $find = $db->prepare('SELECT id, revision, progress FROM profiles WHERE id = ? AND code_hash = ?');
    $find->execute([$_SESSION['profile_id'], $_SESSION['code_hash']]);
    $row = $find->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        $_SESSION = [];
    }
    return $row;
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
        if (!in_array($action, ['login', 'save', 'logout', 'study', 'track'], true)) {
            respond(400, ['error' => 'Invalid action.']);
        }
    } elseif ($method !== 'GET') {
        header('Allow: GET, POST');
        respond(405, ['error' => 'Method not allowed.']);
    }

    // La session associe un navigateur au profil stocké dans la base.
    session_name('onde_b');
    $cookie = [
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Strict',
        'secure' => !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off',
    ];
    session_set_cookie_params($cookie);
    if (!session_start(['use_strict_mode' => 1, 'use_only_cookies' => 1])) {
        throw new RuntimeException('Cannot start the session.');
    }
    $db = openAccountDatabase(PHP_SAPI !== 'cli-server');

    if ($action === 'login') {
        $code = $data['code'] ?? null;
        $code = is_string($code) ? strtolower(str_replace('-', '', trim($code))) : '';
        if (!preg_match('/\A[0-9a-f]{32}\z/', $code)) {
            respond(401, ['error' => 'Invalid access code.']);
        }

        $hash = hash('sha256', $code);
        $find = $db->prepare('SELECT id, revision, progress FROM profiles WHERE code_hash = ?');
        $find->execute([$hash]);
        $row = $find->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            respond(401, ['error' => 'Invalid access code.']);
        }

        if (!session_regenerate_id(true)) {
            throw new RuntimeException('Cannot renew the session ID.');
        }
        $_SESSION = ['profile_id' => (int) $row['id'], 'code_hash' => $hash];
        respond(200, ['profile' => publicProfile($db, $row)]);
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
        // Serialize consent changes and event writes with saves, including requests from other devices.
        $lock = $db->prepare('UPDATE profiles SET revision = revision WHERE id = ? AND code_hash = ?');
        $lock->execute([$profileId, $_SESSION['code_hash']]);
        if (!sessionProfile($db)) {
            $db->rollBack();
            respond(401, ['error' => 'Your session ended.']);
        }
        if ($action === 'study') {
            $consent = changeStudyConsent($db, $profileId, $data['enabled']);
        } else {
            insertStudyEvents($db, $profileId, $data['studyConsent'] ?? null, $events);
            $consent = studyConsent($db, $profileId);
        }
        $db->commit();
        respond(200, ['studyConsent' => $consent]);
    }

    // Compare la version pendant l'écriture pour éviter d'écraser une reprise plus récente.
    $revision = $data['revision'] ?? null;
    if (!is_int($revision) || $revision < 0) {
        respond(422, ['error' => 'Invalid revision.']);
    }
    $progress = json_encode(validateProgress($data['progress'] ?? null), JSON_THROW_ON_ERROR);
    $events = validateStudyEvents($data['events'] ?? [], false);
    $db->beginTransaction();
    $update = $db->prepare('UPDATE profiles SET progress = ?, revision = revision + 1
        WHERE id = ? AND code_hash = ? AND revision = ?');
    $update->execute([$progress, $row['id'], $_SESSION['code_hash'], $revision]);
    $updated = $update->rowCount() === 1;
    $saved = $updated ? null : sessionProfile($db);
    if ($updated) {
        insertStudyEvents($db, $profileId, $data['studyConsent'] ?? null, $events);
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
