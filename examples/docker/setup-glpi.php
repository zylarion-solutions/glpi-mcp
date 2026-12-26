<?php

/**
 * Prepares a Dockerized GLPI 11 for glpi-mcp, without opening the web interface.
 *
 * It runs inside the GLPI container and creates:
 *   - the service user "svc-mcp", with the built-in Read-Only profile on the root entity;
 *   - the API client "glpi-mcp", limited to the Docker network and with its own App-Token;
 *   - the legacy REST API switched on, for token logins only.
 *
 * stdout carries only the two token lines, ready for an env file; messages go to stderr.
 * Running it again changes nothing and prints the same tokens.
 *
 *   umask 077
 *   docker exec -i -e SUBNET=172.20.0.0/16 glpi php < setup-glpi.php > .env.tokens
 *
 * It refuses to run while a factory account still has its public default password.
 */
chdir('/var/www/glpi');
require 'vendor/autoload.php';
$kernel = new Glpi\Kernel\Kernel();
$kernel->boot();

function info(string $message): void
{
    fwrite(STDERR, $message . "\n");
}

function fail(string $message): never
{
    info("ERROR: $message");
    exit(1);
}

[$network, $bits] = array_pad(explode('/', (string) getenv('SUBNET')), 2, '');
$start = ip2long($network);
if ($start === false || !ctype_digit($bits) || (int) $bits < 16 || (int) $bits > 32) {
    fail('SUBNET must be the network the MCP server connects from, e.g. 172.20.0.0/16 (prefix 16 to 32)');
}
$size = 2 ** (32 - (int) $bits);
$start -= $start % $size;
$end = $start + $size - 1;

// The factory passwords are public: nothing gets connected until they are changed or the account is off.
foreach (['glpi' => 'glpi', 'tech' => 'tech', 'normal' => 'normal', 'post-only' => 'postonly'] as $login => $default) {
    $user = new User();
    if (
        $user->getFromDBbyName($login)
        && $user->fields['is_active']
        && !$user->fields['is_deleted']
        && Auth::checkPassword($default, (string) $user->fields['password'])
    ) {
        fail("user \"$login\" still has its factory password. Change it first; nothing was modified.");
    }
}

$_SESSION['glpi_currenttime'] = date('Y-m-d H:i:s');

$profile = new Profile();
if (!$profile->getFromDBByCrit(['name' => 'Read-Only'])) {
    fail('the built-in Read-Only profile does not exist');
}

$user = new User();
if (!$user->getFromDBbyName('svc-mcp')) {
    // Random and never stored: this account signs in with its API token only.
    $password = bin2hex(random_bytes(32));
    $id = $user->add([
        'name'      => 'svc-mcp',
        'realname'  => 'glpi-mcp',
        'password'  => $password,
        'password2' => $password,
        'is_active' => 1,
        'comment'   => 'glpi-mcp service account (read-only)',
    ]);
    if (!$id) {
        fail('could not create the user svc-mcp');
    }
    // GLPI assigns the default profile to new users: replace it.
    $link = new Profile_User();
    $link->deleteByCriteria(['users_id' => $id], true);
    if (!$link->add(['users_id' => $id, 'profiles_id' => $profile->getID(), 'entities_id' => 0, 'is_recursive' => 1])) {
        fail('could not assign the Read-Only profile');
    }
    info('created: user svc-mcp (Read-Only)');
}
$user->getFromDBbyName('svc-mcp');
$links = Profile_User::getForUser($user->getID());
if (count($links) !== 1 || (int) reset($links)['profiles_id'] !== $profile->getID()) {
    fail('svc-mcp must have the Read-Only profile and no other; review it in Administration > Users');
}

// GLPI takes the range as dotted addresses and stores numbers; anything else is saved as "no limit".
$range = ['ipv4_range_start' => long2ip($start), 'ipv4_range_end' => long2ip($end), 'is_active' => 1];
$client = new APIClient();
if ($client->getFromDBByCrit(['name' => 'glpi-mcp'])) {
    $client->update($range + ['id' => $client->getID()]);
} else {
    if (!$client->add($range + ['name' => 'glpi-mcp', 'entities_id' => 0, 'is_recursive' => 1, '_reset_app_token' => 1])) {
        fail('could not create the API client');
    }
    info('created: API client glpi-mcp');
}
$client->getFromDBByCrit(['name' => 'glpi-mcp']);

if ((int) $client->fields['ipv4_range_start'] !== $start || (int) $client->fields['ipv4_range_end'] !== $end) {
    fail('GLPI did not store the network limit of the API client');
}

$appToken = (new GLPIKey())->decrypt((string) $client->fields['app_token']);
$userToken = $user->getAuthToken('api_token');
if (!$appToken || !$userToken) {
    fail('GLPI did not return the tokens');
}

Config::setConfigurationValues('core', [
    'enable_api'                      => 1,
    'enable_api_login_external_token' => 1,
    'enable_api_login_credentials'    => 0,
]);
info('legacy REST API on, token logins only, for ' . long2ip($start) . ' - ' . long2ip($end));

echo "GLPI_APP_TOKEN=$appToken\nGLPI_USER_TOKEN=$userToken\n";
