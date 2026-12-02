<?php
declare(strict_types=1);

function studyConsent(PDO $db, int $profileId): ?string
{
    $select = $db->prepare('SELECT consent_id FROM study_consents WHERE profile_id = ?');
    $select->execute([$profileId]);
    $value = $select->fetchColumn();
    return $value === false ? null : $value;
}

function changeStudyConsent(PDO $db, int $profileId, bool $enabled): ?string
{
    if (!$enabled) {
        // The foreign key also removes every raw event for this profile.
        $delete = $db->prepare('DELETE FROM study_consents WHERE profile_id = ?');
        $delete->execute([$profileId]);
        return null;
    }
    $active = studyConsent($db, $profileId);
    if ($active !== null) {
        return $active;
    }
    $consent = bin2hex(random_bytes(16));
    $insert = $db->prepare('INSERT INTO study_consents (profile_id, consent_id) VALUES (?, ?)');
    $insert->execute([$profileId, $consent]);
    return $consent;
}

function validateStudyEvents(mixed $events, bool $impressionsOnly): array
{
    if (!is_array($events) || !array_is_list($events) || count($events) > 250) {
        respond(422, ['error' => 'Invalid study events.']);
    }
    $types = $impressionsOnly ? ['impression'] : ['like', 'dislike', 'skip', 'dial', 'remove_like', 'reset'];
    $pools = [null, 'starter', 'familiar', 'adventurous'];
    foreach ($events as $event) {
        if (!is_array($event)
            || !is_string($event['id'] ?? null) || !preg_match('/\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/', $event['id'])
            || !in_array($event['type'] ?? null, $types, true)
            || !in_array($event['level'] ?? null, [0, 1, 2, 3, 4], true)
            || !is_int($event['time'] ?? null) || $event['time'] < 0 || $event['time'] > 9999999999999
            || !is_string($event['version'] ?? null) || !preg_match('/\A[0-9a-z.]{1,24}\z/i', $event['version'])
            || !in_array($event['requested'] ?? null, $pools, true)
            || !in_array($event['actual'] ?? null, $pools, true)
            || (($event['track'] ?? null) !== null || !in_array($event['type'], ['dial', 'reset'], true))
                && !validTrackId($event['track'] ?? null)) {
            respond(422, ['error' => 'Invalid study event.']);
        }
    }
    return $events;
}

function insertStudyEvents(PDO $db, int $profileId, mixed $consent, array $events): void
{
    if (!$events || !is_string($consent) || studyConsent($db, $profileId) !== $consent) {
        return;
    }
    // This random identifier is separate from the cookie that authenticates the user.
    $_SESSION['study_session'] ??= bin2hex(random_bytes(16));
    $sql = 'INSERT INTO tracking_events
        (event_id, profile_id, session_key, event_type, track_id, occurred_ms,
         exploration_level, requested_pool, actual_pool, app_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    $sql .= $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite'
        ? ' ON CONFLICT(event_id) DO NOTHING'
        : ' ON DUPLICATE KEY UPDATE event_id = VALUES(event_id)';
    $insert = $db->prepare($sql);
    foreach ($events as $event) {
        $insert->execute([
            $event['id'], $profileId, $_SESSION['study_session'], $event['type'], $event['track'] ?? null,
            $event['time'], $event['level'], $event['requested'] ?? null, $event['actual'] ?? null, $event['version'],
        ]);
    }
}
