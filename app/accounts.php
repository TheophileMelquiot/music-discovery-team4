<?php
declare(strict_types=1);

// Ouvre la base locale, dans un répertoire que le serveur ne publie pas.
function openAccountDatabase(): PDO
{
    $directory = getenv('ONDE_B_DATA_DIR') ?: __DIR__ . '/.local';
    if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('Cannot create the data directory.');
    }

    $db = new PDO('sqlite:' . $directory . '/accounts.sqlite');
    $db->exec('PRAGMA busy_timeout = 5000');
    $db->exec('CREATE TABLE IF NOT EXISTS profiles (
        id INTEGER PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        progress TEXT,
        revision INTEGER NOT NULL DEFAULT 0
    )');
    return $db;
}

// Crée un profil ou change son code en conservant sa progression.
function issueAccessCode(PDO $db, ?int $id): void
{
    $code = bin2hex(random_bytes(16));
    $hash = hash('sha256', $code);

    if ($id === null) {
        $insert = $db->prepare('INSERT INTO profiles (code_hash) VALUES (?)');
        $insert->execute([$hash]);
        $id = (int) $db->lastInsertId();
    } else {
        $update = $db->prepare('UPDATE profiles SET code_hash = ? WHERE id = ?');
        $update->execute([$hash, $id]);
        if ($update->rowCount() !== 1) {
            throw new RuntimeException('Profile not found.');
        }
    }

    // Le code est affiché une fois. La base conserve uniquement son empreinte.
    echo "Profile $id, access code: " . implode('-', str_split($code, 8)) . PHP_EOL;
}

// La gestion des codes est réservée au terminal de l'équipe.
if (PHP_SAPI === 'cli') {
    $command = $argv[1] ?? '';
    $id = filter_var($argv[2] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!(($command === 'create' && $argc === 2) || ($command === 'reissue' && $argc === 3 && $id))) {
        fwrite(STDERR, "Usage: php app/accounts.php create | reissue PROFILE_ID" . PHP_EOL);
        exit(1);
    }
    try {
        issueAccessCode(openAccountDatabase(), $command === 'create' ? null : $id);
    } catch (Throwable $error) {
        fwrite(STDERR, $error->getMessage() . PHP_EOL);
        exit(1);
    }
}
