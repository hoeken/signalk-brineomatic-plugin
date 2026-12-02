/*
 * Copyright 2026 Zach Hoeken <hoeken@gmail.com>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// board-proxy.js — reusable SignalK integration helper for exposing an
// ESP32 board's own webapp remotely. SignalK/ESP32-aware but otherwise generic:
// it takes a plain board-descriptor list and knows nothing about
// yarrboard-client, watermaker.* paths, or any specific plugin. Drop it into any
// SignalK plugin alongside reverse-proxy.js and public/, feed it descriptors,
// and register its /boards route.

const fs = require("fs");
const path = require("path");
const nodeTls = require("tls");
const { ReverseProxy } = require("./reverse-proxy");

// A descriptor value may be a plain value or a getter function so callers can
// expose live state (name/status change after the board connects).
function resolve(v) {
  return typeof v === "function" ? v() : v;
}

// Split a PEM bundle into its individual certificates.
function splitPem(pem) {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
}

// TLS options for the proxies when the SignalK server itself runs with SSL,
// read from the same files the server uses (ssl-key.pem, ssl-cert.pem and an
// optional ssl-chain.pem, in ./settings or the config directory). Browsers that
// reached SignalK over HTTPS usually hold an HSTS entry for the host that also
// covers the proxy ports, so a plain-HTTP proxy is unreachable from them.
// Returns null when SignalK is not using SSL; throws if the files can't be read.
function getServerTls(app) {
  const config = (app && app.config) || {};
  if (!(config.settings && config.settings.ssl))
    return null;

  const dir = !config.configPath || fs.existsSync("./settings/ssl-cert.pem") ? "./settings" : config.configPath;
  const tls = {
    key: fs.readFileSync(path.join(dir, "ssl-key.pem")),
    cert: fs.readFileSync(path.join(dir, "ssl-cert.pem")),
  };
  const chainFile = path.join(dir, "ssl-chain.pem");
  if (fs.existsSync(chainFile))
    tls.ca = splitPem(fs.readFileSync(chainFile, "utf8"));
  return tls;
}

class BoardProxyManager {
  constructor(app) {
    this.app = app;
    this.proxies = [];
    this.secure = false;
  }

  /**
   * Start one reverse proxy per enabled descriptor.
   *
   * @param {Array<object>} descriptors  Board descriptors, each:
   *   { host, use_ssl, proxy_port, enable_proxy, name, status }
   *   - host          board hostname or IP (required)
   *   - use_ssl       connect to the board over https/wss (default false)
   *   - proxy_port    local listen port for this board's proxy (required)
   *   - enable_proxy  opt-in flag — no port opens unless truthy
   *   - name          display name; value or getter (falls back to host)
   *   - status        connection state; value or getter
   */
  start(descriptors) {
    // Serve the proxies over HTTPS when SignalK does, so they are reachable
    // from the same browsers. Fall back to plain HTTP if the certificate can't
    // be read, and say why.
    let tls = null;
    if ((descriptors || []).some((b) => b.enable_proxy)) {
      try {
        tls = getServerTls(this.app);
        // Build the TLS context once here: a key that doesn't match its
        // certificate (e.g. mid-renewal) would otherwise throw synchronously
        // inside https.createServer, outside this fallback.
        if (tls)
          nodeTls.createSecureContext(tls);
      } catch (err) {
        tls = null;
        this.app.setPluginError(`SignalK runs with SSL, but its certificate could not be read for the proxy, serving plain HTTP: ${err.message}`);
      }
    }
    this.secure = Boolean(tls);

    const seen = new Set();
    for (const b of descriptors || []) {
      if (!b.enable_proxy)
        continue;
      if (!b.proxy_port) {
        this.app.error(`no proxy_port set for ${b.host}, skipping proxy`);
        continue;
      }
      if (seen.has(b.proxy_port)) {
        this.app.error(`duplicate proxy_port ${b.proxy_port}, skipping ${b.host}`);
        continue;
      }
      seen.add(b.proxy_port);

      const proxy = new ReverseProxy({
        target: `${b.use_ssl ? "https" : "http"}://${String(b.host).trim()}`,
        port: b.proxy_port,
        tls: tls || undefined,
        onError: (msg) => this.app.setPluginError(`[${b.host}] ${msg}`),
        log: (msg) => this.app.debug(msg),
      });
      proxy.start();
      this.proxies.push({ proxy, descriptor: b });
    }
  }

  stop() {
    for (const p of this.proxies)
      p.proxy.close();
    this.proxies = [];
  }

  // Metadata for the landing page: one entry per running proxy.
  boards() {
    return this.proxies.map(({ descriptor: b }) => ({
      host: b.host,
      name: resolve(b.name) || b.host,
      proxy_port: b.proxy_port,
      secure: this.secure,
      state: resolve(b.status),
    }));
  }

  // Mount the /boards metadata route on the plugin's express router. Served at
  // /plugins/<plugin-id>/boards, same origin as the webapp — no CORS needed.
  registerWithRouter(router) {
    router.get("/boards", (req, res) => res.json(this.boards()));
  }
}

module.exports = { BoardProxyManager, getServerTls };
