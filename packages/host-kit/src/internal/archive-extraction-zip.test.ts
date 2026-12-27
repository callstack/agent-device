import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { extractZipArchive } from './archive-extraction-zip.ts';
import { ArchiveBudget } from './archive-safety.ts';
import {
  createArchiveWorkspace,
  createZipWithEncryptedSecondEntry,
  writeZipFixture,
} from '../archive.fixtures.ts';

test('zip inspection stops at the entry budget before inspecting later entries', async () => {
  const workspace = await createArchiveWorkspace();
  try {
    await createZipWithEncryptedSecondEntry(workspace.archivePath);
    const budget = new ArchiveBudget({ maxEntries: 1 });
    const error = await extractZipArchive({
      archivePath: workspace.archivePath,
      outputRoot: workspace.outputRoot,
      budget,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    assert.equal(error instanceof AppError, true);
    assert.equal((error as AppError).details?.reason, 'ARCHIVE_ENTRY_LIMIT');
    assert.equal(budget.bytes, 0);
    assert.equal(budget.entries, 0);
    assert.deepEqual(await fs.readdir(workspace.outputRoot), []);
  } finally {
    await fs.rm(workspace.root, { recursive: true, force: true });
  }
});

test('ZIP selection validates the manifest and charges only published files', async () => {
  const workspace = await createArchiveWorkspace();
  try {
    const budget = new ArchiveBudget();
    await writeZipFixture(workspace.archivePath, [
      { name: 'one', mode: 0o100644, data: 'abc' },
      { name: 'two', mode: 0o100644, data: 'xyz' },
    ]);
    await extractZipArchive({
      ...workspace,
      budget,
      selectZipEntry: (entry) => entry.name === 'two',
    });
    assert.deepEqual(await fs.readdir(workspace.outputRoot), ['two']);
    assert.equal(await fs.readFile(path.join(workspace.outputRoot, 'two'), 'utf8'), 'xyz');
    assert.equal(budget.entries, 1);
    assert.equal(budget.bytes, 3);
  } finally {
    await fs.rm(workspace.root, { recursive: true, force: true });
  }
});

test('an unselected ZIP symlink prevents publication of selected files', async () => {
  const workspace = await createArchiveWorkspace();
  try {
    await writeZipFixture(workspace.archivePath, [
      { name: 'selected.so', mode: 0o100644, data: 'safe' },
      { name: 'link', mode: 0o120777, data: '/' },
    ]);
    await assert.rejects(
      extractZipArchive({
        ...workspace,
        selectZipEntry: (entry) => entry.name === 'selected.so',
      }),
      (error: unknown) =>
        error instanceof AppError && error.details?.reason === 'ARCHIVE_UNSAFE_ENTRY',
    );
    assert.deepEqual(await fs.readdir(workspace.outputRoot), []);
  } finally {
    await fs.rm(workspace.root, { recursive: true, force: true });
  }
});
