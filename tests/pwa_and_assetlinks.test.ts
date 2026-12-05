import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app';

describe('PWA Manifest, Service Worker & Android Digital Asset Links', () => {
  let db: DatabaseType;
  let app: FastifyInstance;
  const originalEnv = process.env.ANDROID_ASSETLINKS_SHA256;

  beforeEach(async () => {
    delete process.env.ANDROID_ASSETLINKS_SHA256;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const schemaPath = path.resolve(__dirname, '../src/server/db/schema.sql');
    db.exec(fs.readFileSync(schemaPath, 'utf8'));
    app = buildApp(db, { logger: false });
    await app.ready();
  });

  afterEach(async () => {
    if (originalEnv === undefined) {
      delete process.env.ANDROID_ASSETLINKS_SHA256;
    } else {
      process.env.ANDROID_ASSETLINKS_SHA256 = originalEnv;
    }
    await app.close();
    db.close();
  });

  it('serves /.well-known/assetlinks.json with Play App Signing and upload certificate fingerprints', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/.well-known/assetlinks.json'
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');

    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0].relation).toContain('delegate_permission/common.handle_all_urls');
    expect(body[0].target.namespace).toBe('android_app');
    expect(body[0].target.package_name).toBe('de.foodsharing.abgabestellen');
    expect(body[0].target.sha256_cert_fingerprints).toContain(
      'F1:30:A4:80:62:6E:A3:1C:37:19:67:E2:BF:0A:1A:74:FC:68:EA:8D:17:EE:4D:EB:EA:97:B4:5B:FF:7F:F2:5B'
    );
    expect(body[0].target.sha256_cert_fingerprints).toContain(
      'BF:F2:92:F9:FC:0F:1E:EC:C2:CA:D0:D3:6D:F9:A9:27:DD:62:29:7A:9B:ED:A2:17:83:C7:42:05:CD:E1:54:88'
    );
  });

  it('merges valid extra fingerprints from ANDROID_ASSETLINKS_SHA256 and ignores invalid entries', async () => {
    const playSig =
      'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
    process.env.ANDROID_ASSETLINKS_SHA256 = `${playSig}, invalid-value, ${playSig.toUpperCase()}`;

    const res = await app.inject({
      method: 'GET',
      url: '/.well-known/assetlinks.json'
    });

    expect(res.statusCode).toBe(200);
    const fingerprints: string[] = res.json()[0].target.sha256_cert_fingerprints;
    expect(fingerprints).toContain(playSig.toUpperCase());
    expect(fingerprints).not.toContain('INVALID-VALUE');
    expect(fingerprints.filter((fp) => fp === playSig.toUpperCase())).toHaveLength(1);
  });

  it('provides valid PWA manifest, icons and API-safe service worker', () => {
    const publicDir = path.resolve(__dirname, '../src/client/public');
    const manifestPath = path.join(publicDir, 'manifest.webmanifest');
    const swPath = path.join(publicDir, 'sw.js');
    const offlinePath = path.join(publicDir, 'offline.html');

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(swPath)).toBe(true);
    expect(fs.existsSync(offlinePath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.name).toBe('Abgabestellen');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    for (const icon of manifest.icons) {
      const iconFile = path.join(publicDir, icon.src.replace(/^\//, ''));
      expect(fs.existsSync(iconFile)).toBe(true);
    }

    const swContent = fs.readFileSync(swPath, 'utf8');
    expect(swContent).toContain("'/api/'");
    expect(swContent).toContain("'/.well-known/'");

    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../src/client/index.html'), 'utf8');
    expect(indexHtml).toContain('viewport-fit=cover');

    const styleCss = fs.readFileSync(path.resolve(__dirname, '../src/client/style.css'), 'utf8');
    expect(styleCss).toContain('env(safe-area-inset-top');
    expect(styleCss).toContain('env(safe-area-inset-bottom');
  });
});
