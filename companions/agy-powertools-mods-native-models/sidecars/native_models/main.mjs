import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import api from '../../lib/api.cjs';
export function createUiHtml() {
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const css = read('ui.css'), js = read('ui.js');
  const hash = value => createHash('sha256').update(value).digest('base64');
  return read('ui.html').replace("script-src 'self'; style-src 'self'", `script-src 'self' 'sha256-${hash(js)}'; style-src 'self' 'sha256-${hash(css)}'`)
    .replace('<link rel="stylesheet" href="ui.css">', `<style>${css}</style>`)
    .replace('<script defer src="ui.js"></script>', `<script>${js}</script>`);
}
export const dispatchApi = api.createApi;
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) throw new Error('请从 Antigravity Sidecar 启动；不提供无鉴权独立服务。');
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const dispatch = api.createApi();
  app.page('/', () => createUiHtml());
  for (const route of ['/api/status', '/api/connections', '/api/sources']) app.api(route, () => dispatch('GET', route), 'GET');
  for (const route of ['/api/discover', '/api/save', '/api/update', '/api/remove', '/api/probe-chat', '/api/probe-tools', '/api/sources/save', '/api/sources/select']) {
    app.api(route, input => dispatch('POST', route, input), 'POST');
  }
  app.run();
}
