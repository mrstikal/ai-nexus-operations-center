// Generates the checked-in synthetic scan/image fixtures for F26.
// Run from apps/document-extractor: node scripts/generate-fixtures.mjs
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const scans = path.join(root, 'fixtures/documents/scans');
const images = path.join(root, 'fixtures/documents/images');

function drawInvoice() {
  const canvas = createCanvas(1240, 1754); // A4 at ~150 DPI
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#111111';
  context.font = 'bold 54px sans-serif';
  context.fillText('BALTIC COMPONENTS OU', 90, 130);
  context.font = '34px sans-serif';
  const lines = [
    'SUPPLIER INVOICE',
    'Invoice number: INV-2026-0042',
    'Invoice date: 2026-10-28',
    'Purchase order: PO-2026-1001',
    'Delivery date: 2026-11-02',
    'Description: Hydraulic valve assembly',
    'Quantity: 24',
    'Unit price: EUR 50.00',
    'Net amount: EUR 1200.00',
    'Tax rate: 20 percent',
    'Tax amount: EUR 240.00',
    'Gross amount: EUR 1440.00',
  ];
  lines.forEach((line, index) => {
    context.fillText(line, 90, 240 + index * 64);
  });
  return canvas.toBuffer('image/png');
}

async function main() {
  await mkdir(scans, { recursive: true });
  await mkdir(images, { recursive: true });
  const png = drawInvoice();
  await writeFile(path.join(scans, 'scan-invoice.png'), png);

  const rotated = await sharp(png)
    .rotate(-90)
    .jpeg({ quality: 82 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  await writeFile(path.join(images, 'rotated-invoice.jpg'), rotated);

  const document = await PDFDocument.create();
  const embedded = await document.embedPng(png);
  const page = document.addPage([595, 842]);
  page.drawImage(embedded, { x: 40, y: 40, width: 515, height: 760 });
  const pdf = await document.save();
  await writeFile(path.join(scans, 'scan-invoice.pdf'), pdf);
  console.log('F26 fixtures written');
}

await main();
