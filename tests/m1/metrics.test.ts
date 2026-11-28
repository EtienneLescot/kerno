/** Métriques Prometheus (M5) : format d'exposition, étiquettes échappées, routes à cardinalité bornée. */
import { Metrics } from '@kerno/core';
import { describe, expect, it } from 'vitest';
import { routeOf } from '../../apps/bus/src/app.ts';
import { controlRoute } from '../../apps/control/src/app.ts';

describe('métriques', () => {
  it('compteurs et histogrammes au format texte Prometheus', async () => {
    const m = new Metrics('bus');
    m.observe('POST', '/mcp', 200, 0.012);
    m.observe('POST', '/mcp', 200, 0.3);
    m.observe('GET', '/v1/topics', 404, 0.001);
    const c = m.counter('kerno_test_total', 'test');
    c.inc({ reason: 'a"b\\c' });
    const t = m.render();
    expect(t).toContain('kerno_http_requests_total{method="POST",route="/mcp",service="bus",status="200"} 2');
    expect(t).toContain(
      'kerno_http_request_duration_seconds_bucket{method="POST",route="/mcp",service="bus",le="0.025"} 1',
    );
    expect(t).toContain(
      'kerno_http_request_duration_seconds_bucket{method="POST",route="/mcp",service="bus",le="+Inf"} 2',
    );
    expect(t).toContain(
      'kerno_http_request_duration_seconds_count{method="POST",route="/mcp",service="bus"} 2',
    );
    expect(t).toContain('kerno_test_total{reason="a\\"b\\\\c"} 1');
    expect(t).toMatch(/process_resident_memory_bytes \d+/);
    const srv = m.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const r = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(r.headers.get('content-type')).toMatch(/text\/plain/);
    expect(await r.text()).toContain('kerno_http_requests_total');
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    srv.close();
  });

  it('les routes ne contiennent ni chemin de topic ni identifiant', () => {
    expect(routeOf('/v1/topics/projets/alpha/secret')).toBe('/v1/topics');
    expect(routeOf('/mcp')).toBe('/mcp');
    expect(routeOf('/wp-admin')).toBe('other');
    expect(controlRoute('/api/cp/orgs/0b5e…/api-keys/abc')).toBe('/api/cp/orgs/:id/api-keys');
    expect(controlRoute('/api/cp/orgs/xyz')).toBe('/api/cp/orgs/:id');
    expect(controlRoute('/api/auth/sign-in/magic-link')).toBe('/api/auth/sign-in');
    expect(controlRoute('/orgs/acme/keys')).toBe('console');
  });
});
