<?php
declare(strict_types=1);

// Let PHP serve public files and keep the original local API URL working.
if (parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH) !== '/api/account') {
    return false;
}

require __DIR__ . '/public/api/account.php';
