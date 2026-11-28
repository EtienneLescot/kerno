// Migrations sans rôles (Serverless SQL) : GRANT/REVOKE et AUTHORIZATION retirés, le reste intact.
import { stripRoleStatements } from '@kerno/db';
import { describe, expect, it } from 'vitest';

describe('stripRoleStatements', () => {
  it('retire GRANT/REVOKE de premier niveau et AUTHORIZATION kerno_migrator', () => {
    const sql = `CREATE SCHEMA IF NOT EXISTS kerno AUTHORIZATION kerno_migrator;
GRANT SELECT, INSERT ON kerno.a,
  kerno.b TO kerno_control;
revoke all on function kerno.f(uuid) from public;
CREATE TABLE kerno.t (id int);
DO $$ BEGIN IF EXISTS (SELECT 1) THEN EXECUTE 'GRANT SELECT ON kerno.t TO kerno_bus'; END IF; END $$;`;
    const out = stripRoleStatements(sql);
    expect(out).toContain('CREATE SCHEMA IF NOT EXISTS kerno;');
    expect(out).not.toMatch(/^\s*(GRANT|REVOKE)/im);
    expect(out).toContain('CREATE TABLE kerno.t (id int);');
    // Les GRANT conditionnels dans un bloc DO restent (ils testent l'existence des rôles).
    expect(out).toContain("EXECUTE 'GRANT SELECT ON kerno.t TO kerno_bus'");
  });
});
