import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { expect, it } from 'vitest';

const { importModelArchive } = createRequire(import.meta.url)('../../electron/model-archive.cjs');

it('preserves the applied model through a failed or unapplied re-import of the same ZIP name', () => {
  const root = mkdtempSync(join(tmpdir(), 'vtuber-archive-'));
  const archive = join(root, 'avatar.zip');
  const models = join(root, 'models');
  const pack = (config: string, name = 'nested/host.model3.json') => {
    const zip = new AdmZip();
    zip.addFile(name, Buffer.from(config));
    zip.writeZip(archive);
  };
  try {
    pack('{"Version":3}');
    const original = importModelArchive(archive, models);
    pack('invalid');
    expect(() => importModelArchive(archive, models)).toThrow();
    pack('{}', 'not-a-model.json');
    expect(() => importModelArchive(archive, models)).toThrow();
    expect(readdirSync(models)).toHaveLength(1);
    pack('{"Version":3,"updated":true}');
    const replacement = importModelArchive(archive, models);
    expect(replacement.modelPath).not.toBe(original.modelPath);
    expect(readFileSync(replacement.modelPath, 'utf8')).toContain('updated');
    expect(readFileSync(original.modelPath, 'utf8')).toBe('{"Version":3}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
