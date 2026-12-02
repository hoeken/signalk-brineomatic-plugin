const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeApp } = require("./helpers");

// Replace ReverseProxy with a lightweight fake BEFORE loading the module under
// test, so start() never opens a real TCP port. node --test runs each test file
// in its own process, so this require.cache surgery cannot leak into other files.
const reverseProxyPath = require.resolve("../src/reverse-proxy");
const created = [];
class FakeReverseProxy {
  constructor(opts) {
    this.opts = opts;
    this.started = false;
    this.closed = false;
    created.push(this);
  }

  start() {
    this.started = true;
  }

  close() {
    this.closed = true;
  }
}
require.cache[reverseProxyPath] = {
  id: reverseProxyPath,
  filename: reverseProxyPath,
  loaded: true,
  exports: { ReverseProxy: FakeReverseProxy },
};

const { BoardProxyManager } = require("../src/board-proxy");

test("BoardProxyManager", async (t) => {
  await t.test("only starts proxies for enabled descriptors with a unique port", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);

    mgr.start([
      { host: " wm1.local ", use_ssl: false, proxy_port: 3200, enable_proxy: true },
      { host: "wm2.local", use_ssl: true, proxy_port: 3201, enable_proxy: true },
      { host: "wm3.local", proxy_port: 3202, enable_proxy: false }, // disabled → skip
      { host: "wm4.local", enable_proxy: true }, // no port → error + skip
      { host: "wm5.local", proxy_port: 3200, enable_proxy: true }, // dup port → error + skip
    ]);

    assert.equal(created.length, 2, "only the two valid, enabled boards start");
    assert.ok(created.every((p) => p.started));

    assert.equal(created[0].opts.target, "http://wm1.local", "host is trimmed, http for non-ssl");
    assert.equal(created[0].opts.port, 3200);
    assert.equal(created[1].opts.target, "https://wm2.local", "https when use_ssl is set");

    assert.equal(app.errors.length, 2, "missing-port and duplicate-port both logged");
    assert.match(app.errors[0], /no proxy_port set for wm4\.local/);
    assert.match(app.errors[1], /duplicate proxy_port 3200/);

    mgr.stop();
  });

  await t.test("wires onError and log callbacks through to the app", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true }]);

    created[0].opts.onError("boom");
    created[0].opts.log("chatter");

    assert.equal(app.pluginErrors.length, 1);
    assert.match(app.pluginErrors[0], /\[wm1\.local\] boom/);
    assert.deepEqual(app.debugLogs, ["chatter"]);

    mgr.stop();
  });

  await t.test("boards() resolves value-or-getter name/status and falls back to host", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);

    mgr.start([
      { host: "wm1.local", proxy_port: 3200, enable_proxy: true, name: () => "Live Name", status: () => "RETRYING" },
      { host: "wm2.local", proxy_port: 3201, enable_proxy: true, name: "Static", status: "CONNECTED" },
      { host: "wm3.local", proxy_port: 3202, enable_proxy: true }, // no name → falls back to host
    ]);

    assert.deepEqual(mgr.boards(), [
      { host: "wm1.local", name: "Live Name", proxy_port: 3200, secure: false, state: "RETRYING" },
      { host: "wm2.local", name: "Static", proxy_port: 3201, secure: false, state: "CONNECTED" },
      { host: "wm3.local", name: "wm3.local", proxy_port: 3202, secure: false, state: undefined },
    ]);

    mgr.stop();
  });

  await t.test("stop() closes every proxy and clears the board list", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true }]);

    const proxy = created[0];
    mgr.stop();

    assert.ok(proxy.closed);
    assert.deepEqual(mgr.boards(), []);
  });

  await t.test("start() tolerates undefined and empty descriptor lists", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);

    assert.doesNotThrow(() => mgr.start(undefined));
    assert.doesNotThrow(() => mgr.start([]));
    assert.equal(created.length, 0);
    assert.deepEqual(mgr.boards(), []);
  });

  await t.test("registerWithRouter mounts a /boards route returning boards()", () => {
    created.length = 0;
    const app = createFakeApp();
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true, name: "One" }]);

    const routes = {};
    mgr.registerWithRouter({
      get(path, handler) {
        routes[path] = handler;
      },
    });

    assert.equal(typeof routes["/boards"], "function");
    let sent;
    routes["/boards"]({}, { json: (v) => (sent = v) });
    assert.deepEqual(sent, mgr.boards());

    mgr.stop();
  });
});

test("proxies follow the SignalK server's SSL setting", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { getServerTls } = require("../src/board-proxy");

  // getServerTls prefers ./settings over configPath, like signalk-server. Run
  // from an empty directory so a local ./settings can't leak into the tests.
  const cwd = process.cwd();
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "brineomatic-cwd-"));
  process.chdir(emptyDir);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  const CERT = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
  const CA1 = "-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n";
  const CA2 = "-----BEGIN CERTIFICATE-----\nCCCC\n-----END CERTIFICATE-----\n";

  function configDir(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brineomatic-tls-"));
    for (const [name, content] of Object.entries(files))
      fs.writeFileSync(path.join(dir, name), content);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function appWith(config) {
    const app = createFakeApp();
    app.config = config;
    return app;
  }

  await t.test("getServerTls returns null when SignalK runs without SSL", () => {
    assert.equal(getServerTls(createFakeApp()), null, "no app.config");
    assert.equal(getServerTls(appWith({ settings: { ssl: false }, configPath: "/nowhere" })), null);
  });

  await t.test("getServerTls reads key, cert and the split chain from the config dir", () => {
    const dir = configDir({ "ssl-key.pem": "KEY", "ssl-cert.pem": CERT, "ssl-chain.pem": CA1 + CA2 });
    const tls = getServerTls(appWith({ settings: { ssl: true }, configPath: dir }));
    assert.equal(tls.key.toString(), "KEY");
    assert.equal(tls.cert.toString(), CERT);
    assert.deepEqual(tls.ca, [CA1.trim(), CA2.trim()]);
  });

  await t.test("getServerTls leaves out ca without a chain file, and throws without a key", () => {
    const dir = configDir({ "ssl-key.pem": "KEY", "ssl-cert.pem": CERT });
    assert.equal(getServerTls(appWith({ settings: { ssl: true }, configPath: dir })).ca, undefined);

    const noKey = configDir({ "ssl-cert.pem": CERT });
    assert.throws(() => getServerTls(appWith({ settings: { ssl: true }, configPath: noKey })));
  });

  // Throwaway self-signed key/cert pair made at test time (no key checked in).
  // Returns null when openssl isn't available.
  function makeCert() {
    const { execFileSync } = require("node:child_process");
    const dir = configDir({});
    const keyFile = path.join(dir, "k.pem");
    const certFile = path.join(dir, "c.pem");
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    } catch {
      return null;
    }
    return { key: fs.readFileSync(keyFile, "utf8"), cert: fs.readFileSync(certFile, "utf8") };
  }

  await t.test("with SSL the proxies get the server's TLS options and /boards reports secure", (st) => {
    const pair = makeCert();
    if (!pair)
      return st.skip("openssl not available");

    created.length = 0;
    const dir = configDir({ "ssl-key.pem": pair.key, "ssl-cert.pem": pair.cert });
    const app = appWith({ settings: { ssl: true }, configPath: dir });
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true }]);

    assert.equal(created[0].opts.tls.cert.toString(), pair.cert);
    assert.equal(mgr.boards()[0].secure, true);
    assert.equal(app.pluginErrors.length, 0);
    mgr.stop();
  });

  await t.test("a key that doesn't match its certificate falls back to HTTP for every board", (st) => {
    const a = makeCert();
    const b = makeCert();
    if (!a || !b)
      return st.skip("openssl not available");

    created.length = 0;
    const dir = configDir({ "ssl-key.pem": a.key, "ssl-cert.pem": b.cert });
    const app = appWith({ settings: { ssl: true }, configPath: dir });
    const mgr = new BoardProxyManager(app);
    mgr.start([
      { host: "wm1.local", proxy_port: 3200, enable_proxy: true },
      { host: "wm2.local", proxy_port: 3201, enable_proxy: true },
    ]);

    assert.equal(created.length, 2, "all proxies still start");
    assert.ok(created.every((p) => p.opts.tls === undefined));
    assert.ok(mgr.boards().every((x) => x.secure === false));
    assert.match(app.pluginErrors[0], /certificate could not be read/);
    mgr.stop();
  });

  await t.test("without SSL the proxies stay plain HTTP", () => {
    created.length = 0;
    const mgr = new BoardProxyManager(appWith({ settings: { ssl: false } }));
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true }]);

    assert.equal(created[0].opts.tls, undefined);
    assert.equal(mgr.boards()[0].secure, false);
    mgr.stop();
  });

  await t.test("an unreadable certificate falls back to HTTP and reports a plugin error", () => {
    created.length = 0;
    const app = appWith({ settings: { ssl: true }, configPath: configDir({}) });
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: true }]);

    assert.equal(created.length, 1, "proxy still starts");
    assert.equal(created[0].opts.tls, undefined);
    assert.equal(mgr.boards()[0].secure, false);
    assert.match(app.pluginErrors[0], /certificate could not be read/);
    mgr.stop();
  });

  await t.test("no certificate is read when no proxy is enabled", () => {
    const app = appWith({ settings: { ssl: true }, configPath: configDir({}) });
    const mgr = new BoardProxyManager(app);
    mgr.start([{ host: "wm1.local", proxy_port: 3200, enable_proxy: false }]);
    assert.equal(app.pluginErrors.length, 0);
  });
});
