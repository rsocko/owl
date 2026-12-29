import type { ComparisonAnalysis } from '../../lib/api';
import { documentCurrency, type ComparisonRow, type MetadataState } from './comparisonRows';

type TextStatus = 'same' | 'different' | 'insufficient' | 'unavailable' | 'checking';
type ChecksumStatus = 'same' | 'different' | 'unavailable' | 'checking';

export function comparisonConfidence(
  rows: ComparisonRow[],
  ids: [number, number],
  metadata: Record<number, MetadataState>,
  checksum: ChecksumStatus,
  ocr: TextStatus,
  analysis: ComparisonAnalysis | null,
): { score: number | null; evidence: string[] } {
  const row = (key: string) => rows.find((item) => item.key === key);
  const matches = (key: string) => {
    const item = row(key);
    return item?.result === 'match' && !item.cells.some((cell) => cell.conflict);
  };
  const evidence: string[] = [];
  let score = 0;
  let observed = false;
  const add = (condition: boolean, points: number, label: string) => {
    if (condition) {
      score += points;
      observed = true;
      evidence.push(label);
    }
  };

  add(matches('title'), 10, 'Titles match.');
  add(matches('date'), 12, 'Document dates match.');
  const first = metadata[ids[0]];
  const second = metadata[ids[1]];
  const firstCorrespondent = first?.status === 'ready' ? first.core.document.correspondent : null;
  const secondCorrespondent = second?.status === 'ready' ? second.core.document.correspondent : null;
  add(firstCorrespondent != null && secondCorrespondent != null && firstCorrespondent === secondCorrespondent,
    10, 'Correspondents match.');
  add(matches('pages'), 5, 'Page counts match.');
  add(matches('due'), 12, 'Due dates match.');
  add(matches('invoice'), 18, 'Invoice numbers match.');
  add(matches('account'), 4, 'Visible account endings match.');

  const amountCells = row('amount')?.cells;
  const firstCurrency = amountCells?.[0].saved?.match(/^([A-Z]{3})\s*/)?.[1]
    ?? (first?.status === 'ready' ? documentCurrency(first.core) : null);
  const secondCurrency = amountCells?.[1].saved?.match(/^([A-Z]{3})\s*/)?.[1]
    ?? (second?.status === 'ready' ? documentCurrency(second.core) : null);
  const currenciesCompatible = (!firstCurrency && !secondCurrency) || Boolean(firstCurrency && secondCurrency
    && firstCurrency.trim().toUpperCase() === secondCurrency.trim().toUpperCase());
  const amountMatch = matches('amount') && currenciesCompatible;
  add(amountMatch, 6, 'Amounts match; their meaning still needs review.');
  add(amountMatch && (matches('due') || matches('invoice') || analysis?.result.assessment === 'possibly_same'),
    8, 'Amount is supported by a due date, invoice number, or AI assessment.');

  if (analysis?.result.assessment === 'possibly_same') {
    const confidence = analysis.result.duplicate_confidence;
    if (typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1) {
      add(true, Math.round(confidence * 45), `AI estimates ${Math.round(confidence * 100)}% duplicate confidence.`);
    }
  }
  if (analysis?.result.image_match === 'identical') {
    if (analysis.result.assessment !== 'different') {
      score += 10;
      observed = true;
    }
    evidence.push('AI says the supplied page images appear identical (not pixel-verified).');
  }
  if (analysis?.result.image_match === 'different') evidence.push('AI noticed visible image differences.');
  if (analysis?.result.image_match === 'uncertain') evidence.push('AI could not determine whether the images match.');
  if (analysis && !analysis.result.image_match) evidence.push('AI image comparison unavailable.');

  if (ocr === 'same') {
    observed = true;
    score = Math.max(score, matches('pages') ? 95 : 85);
    evidence.push('Substantial OCR text matches exactly after whitespace normalization; OCR may omit content.');
  } else if (ocr === 'different') {
    evidence.push('OCR text differs; this does not reduce the score.');
  } else if (ocr === 'insufficient') {
    evidence.push('OCR text is too short or repetitive to establish a match.');
  } else if (ocr === 'unavailable') {
    evidence.push('OCR comparison unavailable.');
  }

  if (row('pages')?.result === 'differs') {
    observed = true;
    score = Math.min(Math.max(0, score - 10), 60);
    evidence.push('Page counts differ; the score is limited.');
  }
  if (analysis?.result.assessment === 'different') {
    observed = true;
    score = Math.min(score, 35);
    evidence.push('AI considers the visible documents different; the score is limited.');
  }
  if (checksum === 'same') {
    observed = true;
    score = 99;
    evidence.push('Paperless file checksums match.');
  } else if (checksum === 'different') {
    evidence.push('File checksums differ; different scans may still match.');
  } else if (checksum === 'unavailable') {
    evidence.push('File checksum comparison unavailable.');
  }
  if (ocr === 'checking' || checksum === 'checking') evidence.push('Some evidence is still being checked.');
  if (analysis && analysis.page_counts.some((count) => count > analysis.page_limit)) {
    evidence.push(`AI saw only the first ${analysis.page_limit} pages of each document.`);
  }
  evidence.push('This is an advisory heuristic, not a calibrated probability or proof of duplication.');
  return { score: observed ? Math.min(score, checksum === 'same' ? 99 : 95) : null, evidence };
}
