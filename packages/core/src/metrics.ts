/**
 * Métriques Prometheus minimales (aucune dépendance) : compteurs et histogrammes étiquetés, format
 * texte d'exposition 0.0.4. Servies sur un port interne (METRICS_PORT, 9464) que seul l'OTel
 * Collector du cluster atteint (NetworkPolicy) ; jamais via l'ingress.
 */
import { createServer, type Server } from 'node:http';

type Labels = Record<string, string>;
const key = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${String(l[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join(',');

export class Counter {
  private readonly v = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(l: Labels = {}, n = 1) {
    const k = key(l);
    this.v.set(k, (this.v.get(k) ?? 0) + n);
  }
  render() {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [k, n] of this.v) out.push(`${this.name}${k ? `{${k}}` : ''} ${n}`);
    return out.join('\n');
  }
}

export class Histogram {
  private readonly v = new Map<string, { b: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  ) {}
  observe(l: Labels, seconds: number) {
    const k = key(l);
    let s = this.v.get(k);
    if (!s) {
      s = { b: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.v.set(k, s);
    }
    for (let i = 0; i < this.buckets.length; i++) if (seconds <= this.buckets[i]!) s.b[i]!++;
    s.sum += seconds;
    s.count++;
  }
  render() {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, s] of this.v) {
      const p = k ? `${k},` : '';
      this.buckets.forEach((le, i) => {
        out.push(`${this.name}_bucket{${p}le="${le}"} ${s.b[i]}`);
      });
      out.push(`${this.name}_bucket{${p}le="+Inf"} ${s.count}`);
      out.push(`${this.name}_sum${k ? `{${k}}` : ''} ${s.sum}`);
      out.push(`${this.name}_count${k ? `{${k}}` : ''} ${s.count}`);
    }
    return out.join('\n');
  }
}

export class Metrics {
  readonly requests: Counter;
  readonly duration: Histogram;
  private readonly extra: (Counter | Histogram)[] = [];
  constructor(readonly service: string) {
    this.requests = new Counter('kerno_http_requests_total', 'Requêtes HTTP par route et statut');
    this.duration = new Histogram('kerno_http_request_duration_seconds', 'Durée des requêtes HTTP');
  }
  counter(name: string, help: string) {
    const c = new Counter(name, help);
    this.extra.push(c);
    return c;
  }
  /** route = motif (jamais le chemin brut : cardinalité bornée, pas de données client). */
  observe(method: string, route: string, status: number, seconds: number) {
    const l = { service: this.service, method, route, status: String(status) };
    this.requests.inc(l);
    this.duration.observe({ service: this.service, method, route }, seconds);
  }
  render() {
    const m = process.memoryUsage();
    const proc = [
      '# TYPE process_resident_memory_bytes gauge',
      `process_resident_memory_bytes ${m.rss}`,
      '# TYPE nodejs_heap_used_bytes gauge',
      `nodejs_heap_used_bytes ${m.heapUsed}`,
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds ${process.uptime()}`,
    ];
    return `${[this.requests.render(), this.duration.render(), ...this.extra.map((x) => x.render()), ...proc].join('\n')}\n`;
  }
  listen(port: number): Server {
    return createServer((req, res) => {
      if (req.url !== '/metrics') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      res.end(this.render());
    }).listen(port);
  }
}
