<?php
declare(strict_types=1);

function accountDataDirectory(): string
{
    return getenv('ONDE_B_DATA_DIR') ?: __DIR__ . '/.local';
}

function ensureAccountDirectory(string $directory): void
{
    if (!is_dir($directory) && !@mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('Cannot create the private data directory.');
    }
}

// La configuration privée choisit MariaDB. Sans configuration, SQLite sert aux tests locaux.
function openAccountDatabase(bool $requireHostedDatabase = false): PDO
{
    $directory = accountDataDirectory();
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
    ensureAccountDirectory($directory);

    $db = new PDO('sqlite:' . $directory . '/accounts.sqlite');
    $db->exec('PRAGMA busy_timeout = 5000');
    $db->exec('PRAGMA foreign_keys = ON');
    $db->exec(file_get_contents(__DIR__ . '/sql/sqlite.sql'));
    return $db;
}

// La clé reste privée et indépendante de la base de données.
function accountPinInput(string $pin): string
{
    $path = accountDataDirectory() . '/pin.key';
    $file = fopen($path, 'c+b');
    if ($file === false) {
        throw new RuntimeException('Cannot open the PIN key.');
    }
    try {
        if (!flock($file, LOCK_EX) || !chmod($path, 0600)) {
            throw new RuntimeException('Cannot secure the PIN key.');
        }
        $key = stream_get_contents($file);
        if ($key === '') {
            $key = random_bytes(32);
            if (fwrite($file, $key) !== 32 || !fflush($file)) {
                throw new RuntimeException('Cannot store the PIN key.');
            }
        }
        if ($key === false || strlen($key) !== 32) {
            throw new RuntimeException('Invalid PIN key.');
        }
        return hash_hmac('sha256', $pin, $key);
    } finally {
        fclose($file);
    }
}

// Change le PIN en conservant la progression et en invalidant les sessions.
function resetAccountPin(PDO $db, int $id): void
{
    $db->beginTransaction();
    $update = $db->prepare('UPDATE profiles SET code_hash = ? WHERE id = ?');
    $update->execute([bin2hex(random_bytes(32)), $id]);
    $find = $db->prepare('SELECT nickname, pin_hash FROM account_credentials WHERE profile_id = ?');
    $find->execute([$id]);
    $credentials = $find->fetch(PDO::FETCH_ASSOC);
    if (!$credentials) {
        $db->rollBack();
        throw new RuntimeException('Account not found.');
    }

    do {
        $pin = sprintf('%04d', random_int(0, 9999));
        $input = accountPinInput($pin);
    } while (password_verify($input, $credentials['pin_hash']));
    $update = $db->prepare('UPDATE account_credentials SET pin_hash = ? WHERE profile_id = ?');
    $update->execute([password_hash($input, PASSWORD_BCRYPT), $id]);
    $reset = $db->prepare('DELETE FROM account_attempts WHERE scope = ?');
    $reset->execute(['nickname:' . strtolower($credentials['nickname'])]);
    $db->commit();
    echo "Profile $id, nickname: {$credentials['nickname']}, new PIN: $pin" . PHP_EOL;
}

// La gestion des codes est réservée au terminal de l'équipe.
if (PHP_SAPI === 'cli') {
    $command = $argv[1] ?? '';
    $id = filter_var($argv[2] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if ($command !== 'reissue' || $argc !== 3 || !$id) {
        fwrite(STDERR, "Usage: php app/accounts.php reissue PROFILE_ID" . PHP_EOL);
        exit(1);
    }
    try {
        resetAccountPin(openAccountDatabase(), $id);
    } catch (Throwable $error) {
        fwrite(STDERR, $error->getMessage() . PHP_EOL);
        exit(1);
    }
}
