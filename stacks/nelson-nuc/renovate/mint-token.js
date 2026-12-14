// Mints a GitHub App installation token for Renovate and prints it on stdout.
// Renovate can't sign App JWTs itself. Uses only Node built-ins (crypto, fetch).
// Env: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_KEY_FILE (PEM private key).
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');

function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`mint-token: ${name} is not set`);
    process.exit(1);
  }
  return v;
}

const appId = need('GITHUB_APP_ID');
const installationId = need('GITHUB_APP_INSTALLATION_ID');
let key;
try {
  key = fs.readFileSync(need('GITHUB_APP_KEY_FILE'), 'utf8');
} catch (err) {
  // Usually the host file's mode: it must be readable by uid 12021 (see docker-compose.yml)
  console.error(`mint-token: can't read the App key: ${err.code ?? err.message}`);
  process.exit(1);
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
// iat 60 s in the past allows for clock drift; GitHub caps exp at 10 min.
const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iat: now - 60, exp: now + 540, iss: appId })}`;
const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url');
const jwt = `${unsigned}.${signature}`;

(async () => {
  const res = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${jwt}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'homelab-renovate',
    },
  });
  const body = await res.json();
  if (!res.ok || !body.token) {
    console.error(`mint-token: GitHub answered ${res.status}: ${body.message ?? 'no token'}`);
    process.exit(1);
  }
  console.error(`mint-token: installation token minted, expires ${body.expires_at}`);
  process.stdout.write(body.token);
})().catch((err) => {
  console.error(`mint-token: ${err.message}`);
  process.exit(1);
});
