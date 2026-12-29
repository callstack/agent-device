import { describe, expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { BLACK, solidPng, WHITE } from '../png-pixels.fixtures.ts';
import { decodePng } from '../png.ts';
import { CONTACT_SHEET_FRAME_WIDTH } from './contact-sheet-plan.ts';
import {
  MIN_CONTACT_SHEET_CELL_WIDTH,
  formatContactSheetTimestamp,
  renderContactSheet,
} from './contact-sheet-render.ts';
import type { ContactSheetCell } from './contact-sheet-selection.ts';

function cell(timeMs: number, width = 20, height = 10): ContactSheetCell {
  return { timeMs, changedPixelRatio: 1, image: solidPng(width, height, BLACK) };
}

function countPixels(png: ReturnType<typeof decodePng>, color: readonly number[]): number {
  let count = 0;
  for (let offset = 0; offset < png.data.length; offset += 4) {
    if (
      png.data[offset] === color[0] &&
      png.data[offset + 1] === color[1] &&
      png.data[offset + 2] === color[2]
    ) {
      count += 1;
    }
  }
  return count;
}

describe('formatContactSheetTimestamp', () => {
  test('prints elapsed time the glyph table can spell', () => {
    expect(formatContactSheetTimestamp(0)).toBe('00:00:00.000');
    expect(formatContactSheetTimestamp(1_234)).toBe('00:00:01.234');
    expect(formatContactSheetTimestamp(3_723_456)).toBe('01:02:03.456');
    expect(formatContactSheetTimestamp(3_600_000)).toBe('01:00:00.000');
  });
});

describe('renderContactSheet', () => {
  test('encodes one grid whose bytes carry the reported size', () => {
    const sheet = renderContactSheet({
      cells: [cell(0, CONTACT_SHEET_FRAME_WIDTH), cell(250, CONTACT_SHEET_FRAME_WIDTH)],
      maxPixels: 20_000_000,
    });

    const decoded = decodePng(sheet.bytes, 'contact sheet');
    expect([decoded.width, decoded.height]).toEqual([sheet.width, sheet.height]);
    // Two cells in one row of four columns: padding, two cells, and the gap between them.
    expect(sheet.width).toBe(CONTACT_SHEET_FRAME_WIDTH * 2 + 8 * 3);
  });

  test('copies exact RGBA rows and resizes a same-width cell with a different height', () => {
    const width = CONTACT_SHEET_FRAME_WIDTH;
    const rowBytes = width * 4;
    const data = new Uint8Array(rowBytes * 2 + 5).subarray(3, -2);
    data.set([1, 2, 3, 4]);
    data.set([5, 6, 7, 8], data.length - 4);
    const taller = cell(250, width, 4);
    taller.image.data.set([20, 40, 60, 1]);
    taller.image.data.set([40, 60, 80, 3], rowBytes);

    const sheet = renderContactSheet({
      cells: [{ timeMs: 0, changedPixelRatio: 1, image: { width, height: 2, data } }, taller],
      maxPixels: 100_000,
    });

    const decoded = decodePng(sheet.bytes, 'contact sheet');
    const start = ((sheet.height - 8 - 2) * sheet.width + 8) * 4;
    for (let row = 0; row < 2; row += 1) {
      const offset = start + row * sheet.width * 4;
      expect(decoded.data.subarray(offset, offset + rowBytes)).toEqual(
        Buffer.from(data.subarray(row * rowBytes, (row + 1) * rowBytes)),
      );
    }
    const second = start + rowBytes + 8 * 4;
    expect([...decoded.data.subarray(second - 4, second + 4)]).toEqual([
      17, 24, 39, 255, 30, 50, 70, 2,
    ]);
  });

  test('burns a timestamp label above every cell', () => {
    const sheet = renderContactSheet({
      cells: [cell(0), cell(250), cell(500)],
      maxPixels: 20_000_000,
    });

    const decoded = decodePng(sheet.bytes, 'contact sheet');
    expect(countPixels(decoded, WHITE)).toBeGreaterThan(0);
  });

  test('starts at the narrowest decoded width before trying smaller budget steps', () => {
    const cells = [cell(0, 180, 360), cell(250, 165, 330)];
    const sheet = renderContactSheet({ cells, maxPixels: 200_000 });
    expect(sheet.cellWidth).toBe(165);
    expect(sheet.width).toBe(165 * 2 + 24);
    const smaller = renderContactSheet({ cells, maxPixels: sheet.width * sheet.height - 1 });
    expect(smaller.cellWidth).toBe(160);
  });

  test('reserves room for full timestamps without enlarging narrow frames', () => {
    const cells = [cell(0), cell(0)];
    const sheet = renderContactSheet({ cells, maxPixels: 20_000 });
    const decoded = decodePng(sheet.bytes, 'narrow sheet');
    expect(sheet.width).toBe(MIN_CONTACT_SHEET_CELL_WIDTH * 2 + 24);
    expect(countPixels(decoded, BLACK)).toBe(2 * 20 * 10);
    const reference = renderContactSheet({ cells: [cell(0, 360)], maxPixels: 20_000 });
    expect(countPixels(decoded, WHITE)).toBe(
      2 * countPixels(decodePng(reference.bytes, 'label'), WHITE),
    );
  });

  test('shrinks cells to stay inside the caller’s pixel budget', () => {
    const sheet = renderContactSheet({
      cells: Array.from({ length: 12 }, (_, index) => cell(index * 250, 360, 180)),
      maxPixels: 250_000,
    });

    expect(sheet.width * sheet.height).toBeLessThanOrEqual(250_000);
    expect(sheet.cellWidth).toBeLessThan(CONTACT_SHEET_FRAME_WIDTH);
    expect(sheet.cellWidth).toBeGreaterThanOrEqual(MIN_CONTACT_SHEET_CELL_WIDTH);
  });

  test('refuses rather than printing a sheet nobody can read', () => {
    expect(() =>
      renderContactSheet({ cells: [cell(0, 40, 400), cell(250, 40, 400)], maxPixels: 4_000 }),
    ).toThrow(/maxImagePixels/);
  });

  test('refuses a sheet with no cells instead of writing an empty page', () => {
    try {
      renderContactSheet({ cells: [], maxPixels: 20_000_000 });
      throw new Error('expected renderContactSheet to refuse');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
    }
  });
});
