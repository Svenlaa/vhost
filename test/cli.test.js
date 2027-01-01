import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../src/cli.js';

test('link and proxy commands call vhost.link with parsed flags and targets', async () => {
  const calls = [];
  const vhost = {
    cwd: '/tmp/clipback-site',
    link: async (opts) => {
      calls.push(opts);
      const explicitPort = opts.proxy ?? opts.port ?? opts.target;
      return {
        serverName: `${opts.siteName}.test`,
        driver: explicitPort ? 'proxy' : 'nuxt',
        mode: explicitPort ? 'proxy' : 'static',
        upstream: explicitPort ? `http://localhost:${explicitPort}` : undefined,
        documentRoot: opts.projectDir,
        ssl: opts.ssl,
      };
    },
  };

  const output = await captureOutput(async () => {
    await main(['link', '--port', '3001', '--insecure', '--preserve-host'], { vhost });
    await main(['proxy', 'api', '8080'], { vhost });
    await main(['link', '3000'], { vhost });
  });

  assert.equal(calls[0].siteName, 'clipback-site');
  assert.equal(calls[0].port, '3001');
  assert.equal(calls[0].ssl, false);
  assert.equal(calls[0].preserveHost, true);

  assert.equal(calls[1].siteName, 'api');
  assert.equal(calls[1].proxy, '8080');
  assert.equal(calls[1].ssl, true);

  assert.equal(calls[2].siteName, 'clipback-site');
  assert.equal(calls[2].target, '3000');

  assert.deepEqual(output, [
    'Linked http://clipback-site.test -> http://localhost:3001 (proxy)',
    'Linked https://api.test -> http://localhost:8080 (proxy)',
    'Linked https://clipback-site.test -> http://localhost:3000 (proxy)',
  ]);
});

test('info and list format table and JSON output', async () => {
  const sites = [
    {
      serverName: 'clipback-site.test',
      url: 'https://clipback-site.test',
      driver: 'nuxt',
      mode: 'proxy',
      target: 'http://localhost:3000',
      upstream: 'http://localhost:3000',
      projectRoot: '/tmp/clipback-site',
      ssl: true,
    },
    {
      serverName: 'docs.test',
      url: 'http://docs.test',
      driver: 'static',
      mode: 'static',
      target: '/tmp/docs',
      documentRoot: '/tmp/docs',
      projectRoot: '/tmp/docs',
      ssl: false,
    },
  ];

  const tableOutput = await captureOutput(() => main(['info'], {
    vhost: { cwd: '/tmp', listSites: async () => sites },
  }));

  assert.deepEqual(tableOutput.map((line) => line.trimEnd()), [
    'URL                         Driver  Target',
    'https://clipback-site.test  nuxt    http://localhost:3000',
    'http://docs.test            static  /tmp/docs',
  ]);

  const jsonOutput = await captureOutput(() => main(['list', '--json'], {
    vhost: { cwd: '/tmp', listSites: async () => sites },
  }));

  const parsed = JSON.parse(jsonOutput.join('\n'));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].serverName, 'clipback-site.test');
  assert.equal(parsed[1].documentRoot, '/tmp/docs');
});

test('doctor prints checks and sets non-zero exitCode when failing', async () => {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;

  try {
    const output = await captureOutput(() => main(['doctor'], {
      vhost: {
        doctor: async () => [
          { name: 'caddy', ok: true, detail: 'v2.11.9' },
          { name: 'dns-resolution', ok: false, detail: 'ENOTFOUND' },
        ],
      },
    }));

    assert.equal(process.exitCode, 1);
    assert.match(output[0], /^✓ caddy/);
    assert.match(output[1], /^✗ dns-resolution/);
    assert.match(output[2], /setup\.sh/);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test('help lists supported commands', async () => {
  const [output] = await captureOutput(() => main(['help']));
  assert.match(output, /vhost link/);
  assert.match(output, /vhost proxy/);
  assert.match(output, /vhost start/);
  assert.match(output, /vhost stop/);
  assert.match(output, /vhost restart/);
  assert.match(output, /vhost logs/);
  assert.match(output, /vhost doctor/);
  assert.match(output, /vhost setup/);
});

test('managed service CLI flags and service commands invoke vhost methods', async () => {
  const calls = [];
  const vhost = {
    cwd: '/tmp/nuxt-app',
    link: async (opts) => {
      calls.push(['link', opts]);
      return {
        serverName: 'nuxt-app.test',
        driver: 'nuxt-service',
        mode: 'service',
        upstream: 'http://127.0.0.1:4100',
        serviceUnit: 'vhost-service-nuxt-app.test.service',
        ssl: true,
      };
    },
    controlService: async (siteName, action) => {
      calls.push(['service', siteName, action]);
      return {
        site: { serverName: 'nuxt-app.test', serviceUnit: 'vhost-service-nuxt-app.test.service' },
        serviceStatus: action === 'stop' ? 'inactive' : 'active',
      };
    },
    restart: async () => {
      calls.push(['restart-caddy']);
    },
  };

  const output = await captureOutput(async () => {
    await main(['link', '--service'], { vhost });
    await main(['link', '--ssr'], { vhost });
    await main(['start', 'nuxt-app'], { vhost });
    await main(['stop', 'nuxt-app'], { vhost });
    await main(['restart', 'nuxt-app'], { vhost });
    await main(['restart'], { vhost });
  });

  assert.equal(calls[0][1].serviceMode, true);
  assert.equal(calls[1][1].serviceMode, true);
  assert.deepEqual(calls[2], ['service', 'nuxt-app', 'start']);
  assert.deepEqual(calls[3], ['service', 'nuxt-app', 'stop']);
  assert.deepEqual(calls[4], ['service', 'nuxt-app', 'restart']);
  assert.deepEqual(calls[5], ['restart-caddy']);
  assert.match(output[0], /vhost-service-nuxt-app\.test\.service/);
  assert.equal(output[5], 'Caddy restarted');
});

async function captureOutput(callback) {
  const originalLog = console.log;
  const output = [];
  console.log = (...values) => output.push(values.join(' '));

  try {
    await callback();
    return output;
  } finally {
    console.log = originalLog;
  }
}
