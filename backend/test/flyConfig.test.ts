/**
 * fly.toml must agree with the code, the same way render.yaml must
 * (renderBlueprint.test.ts): every non-secret it sets is read by src/, the
 * port it routes to is the port it tells server.ts to listen on, and no
 * credential-shaped name sits in [env] where it would be committed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const BACKEND = join(__dirname, '..');
const FLY = readFileSync(join(BACKEND, 'fly.toml'), 'utf8');

function section(name: string): string {
  const start = FLY.indexOf(`[${name}]`);
  assert.ok(start >= 0, `fly.toml should have [${name}]`);
  const rest = FLY.slice(start + name.length + 2);
  const next = rest.search(/^\s*\[/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function envVars(): Map<string, string> {
  return new Map(
    [...section('env').matchAll(/^\s*([A-Z_0-9]+)\s*=\s*"([^"]*)"/gm)].map((m) => [m[1]!, m[2]!]),
  );
}

function srcReads(): Set<string> {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []);
  const found = new Set<string>();
  for (const f of walk(join(BACKEND, 'src'))) {
    const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
    for (const m of code.matchAll(/process\.env\.([A-Z_0-9]+)/g)) found.add(m[1]!);
    for (const m of code.matchAll(/\benv\.([A-Z_0-9]{4,})/g)) found.add(m[1]!);
  }
  return found;
}

test('every [env] value in fly.toml is read by src', () => {
  const reads = srcReads();
  // NODE_ENV is read by express and its middleware, not by src/.
  const LIBRARY_READ = new Set(['NODE_ENV']);
  const unread = [...envVars().keys()].filter((k) => !reads.has(k) && !LIBRARY_READ.has(k));
  assert.deepEqual(unread, [], `fly.toml sets variables nothing reads: ${unread.join(', ')}`);
});

test('[env] PORT equals http_service.internal_port, and server.ts reads PORT', () => {
  const port = envVars().get('PORT');
  const internal = /internal_port\s*=\s*(\d+)/.exec(section('http_service'))?.[1];
  assert.ok(port && internal, 'PORT and internal_port must both be set');
  assert.equal(port, internal);
  assert.match(readFileSync(join(BACKEND, 'src', 'server.ts'), 'utf8'), /process\.env\.PORT/);
  assert.match(readFileSync(join(BACKEND, 'Dockerfile'), 'utf8'), new RegExp(`EXPOSE ${internal}`));
});

test('[env] holds no credential-shaped name', () => {
  const secret = /(KEY|TOKEN|SECRET|PASS|PASSWORD|CLIENT_ID|URL|ORIGINS)$/;
  const bad = [...envVars().keys()].filter((k) => secret.test(k));
  assert.deepEqual(bad, [], `set these with fly secrets, not [env]: ${bad.join(', ')}`);
});

test('[env] non-secret values agree with render.yaml where both set them', () => {
  const yaml = readFileSync(join(BACKEND, '..', 'render.yaml'), 'utf8');
  for (const [k, v] of envVars()) {
    const m = new RegExp(`key:\\s*${k}\\s*\\n\\s*value:\\s*"?([^"\\n]+)"?`).exec(yaml);
    if (m) assert.equal(v, m[1]!.trim(), `${k} differs between fly.toml and render.yaml`);
  }
});

test('health check targets /api/health', () => {
  assert.match(FLY, /path\s*=\s*"\/api\/health"/);
});
