<?php
declare(strict_types=1);

// La configuration privée choisit MariaDB. Sans configuration, SQLite sert aux tests locaux.
function openAccountDatabase(bool $requireHostedDatabase = false): PDO
{
    $directory = getenv('ONDE_B_DATA_DIR') ?: __DIR__ . '/.local';
    $configuration = $directory . '/database.php';
    if (is_file($configuration)) {
        $settings = require $configuration;
        foreach (['host', 'database', 'username', 'password'] as $name) {
            if (!is_string($settings[$name] ?? null) || $settings[$name] === '') {
                throw new RuntimeException("Missing database setting: $name");
            }
        }
        $port = $settings['port'] ?? 3306;
        if (!is_int($port) || $port < 1 || $port > 65535) {
            throw new RuntimeException('Invalid database port.');
        }
        return new PDO(
            "mysql:host={$settings['host']};port=$port;dbname={$settings['database']};charset=utf8mb4",
            $settings['username'],
            $settings['password'],
            [PDO::ATTR_EMULATE_PREPARES => false]
        );
    }
    if ($requireHostedDatabase) {
        throw new RuntimeException('Missing private database configuration.');
    }
    if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('Cannot create the data directory.');
    }

    $db = new PDO('sqlite:' . $directory . '/accounts.sqlite');
    $db->exec('PRAGMA busy_timeout = 5000');
    $db->exec('PRAGMA foreign_keys = ON');
    $db->exec(file_get_contents(__DIR__ . '/sql/sqlite.sql'));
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
