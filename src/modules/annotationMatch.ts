/**
 * Find where an annotation of one PDF belongs in another version of the
 * same paper. Pure: works on the characters Zotero's reader extracts from
 * each page (`pdfDocument.getPageData()`), so it can be unit-tested in Node.
 *
 * Text is compared on letters and digits only (case, accents, spaces,
 * punctuation, hyphenation and ligatures aside), first exactly and then
 * allowing small edits, so a highlight still lands when the published
 * version rewords a little or reflows the text.
 */

/** A character as Zotero's reader extracts it (only the fields used). */
export interface PdfChar {
  c: string;
  u?: string;
  /** [x1, y1, x2, y2] in PDF user space (origin bottom-left). */
  rect: number[];
  /** The line's box along the block axis; missing in older readers. */
  inlineRect?: number[];
  rotation?: number;
  lineBreakAfter?: boolean;
}

export interface PdfPage {
  chars: PdfChar[];
  /** The page's view box, [x1, y1, x2, y2]. */
  viewBox?: number[];
  pageLabel?: string;
}

/**
 * The comparable text of a whole document: letters and digits, lower case,
 * accents dropped. Each position records the page and character it comes
 * from.
 */
export interface TextIndex {
  text: string;
  page: number[];
  char: number[];
}

/** Letters and digits of `s`, lower case, without accents. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function indexDocument(pages: PdfPage[]): TextIndex {
  const parts: string[] = [];
  const page: number[] = [];
  const char: number[] = [];
  pages.forEach((p, pageIndex) => {
    p.chars.forEach((ch, charIndex) => {
      const text = normalizeText(ch.u || ch.c || "");
      for (const letter of text) {
        parts.push(letter);
        page.push(pageIndex);
        char.push(charIndex);
      }
    });
  });
  return { text: parts.join(""), page, char };
}

/** Where a text was found: positions in `TextIndex.text`, both included. */
export interface Match {
  start: number;
  end: number;
  /** Edit distance to the text looked for; 0 for an exact match. */
  distance: number;
}

/** Texts shorter than this (letters and digits) are not looked for. */
export const MIN_LENGTH = 4;
/** Texts at least this long may match with small edits. */
export const FUZZY_MIN_LENGTH = 16;
/** Edits allowed, as a share of the text's length. */
export const MAX_EDIT_RATIO = 0.15;
const SEED = 6;
const MAX_SEED_HITS = 200;
/** Places evaluated in full per text, the likeliest first. */
const MAX_WINDOWS = 8;

/**
 * Pick the one candidate to trust: the best score, then the closest page
 * to `hintPage`. Two candidates equally good are ambiguous: none is
 * returned.
 */
function pick(
  index: TextIndex,
  candidates: Match[],
  hintPage: number | undefined,
): Match | null {
  // The same place found twice (from overlapping windows) is one candidate.
  candidates = candidates.filter(
    (m, i) => candidates.findIndex((o) => o.start === m.start) === i,
  );
  if (!candidates.length) return null;
  const key = (m: Match) => [
    m.distance,
    hintPage === undefined ? 0 : Math.abs(index.page[m.start] - hintPage),
  ];
  const sorted = [...candidates].sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    return ka[0] - kb[0] || ka[1] - kb[1];
  });
  const [best, next] = sorted;
  if (next) {
    const [kb, kn] = [key(best), key(next)];
    if (kb[0] === kn[0] && kb[1] === kn[1]) return null;
  }
  return best;
}

function exactMatches(index: TextIndex, needle: string): Match[] {
  const found: Match[] = [];
  for (
    let at = index.text.indexOf(needle);
    at !== -1;
    at = index.text.indexOf(needle, at + 1)
  ) {
    found.push({ start: at, end: at + needle.length - 1, distance: 0 });
  }
  return found;
}

/**
 * Approximate substring search (Sellers): the end in `text[from, to)`
 * where `pattern` matches with the fewest edits.
 */
function bestEnd(pattern: string, text: string, from: number, to: number) {
  const m = pattern.length;
  let col = Array.from({ length: m + 1 }, (_, i) => i);
  let best = { end: -1, distance: Infinity };
  for (let j = from; j < to; j++) {
    const next = [0];
    const t = text[j];
    for (let i = 1; i <= m; i++) {
      next[i] = Math.min(
        col[i - 1] + (pattern[i - 1] === t ? 0 : 1),
        col[i] + 1,
        next[i - 1] + 1,
      );
    }
    col = next;
    if (col[m] < best.distance) best = { end: j, distance: col[m] };
  }
  return best;
}

function reverse(s: string) {
  return [...s].reverse().join("");
}

/**
 * Windows of the document where the needle may be: places where several of
 * its pieces occur in the same order, the most such pieces first.
 */
function candidateWindows(index: TextIndex, needle: string, slack: number) {
  // Each exact hit of a piece votes for where the needle would start.
  const starts: { start: number; seed: number }[] = [];
  for (let offset = 0; offset + SEED <= needle.length; offset += SEED) {
    const seed = needle.slice(offset, offset + SEED);
    let hits = 0;
    for (
      let at = index.text.indexOf(seed);
      at !== -1 && hits < MAX_SEED_HITS;
      at = index.text.indexOf(seed, at + 1), hits++
    ) {
      starts.push({ start: at - offset, seed: offset });
    }
  }
  starts.sort((a, b) => a.start - b.start);
  // Votes within `slack` of each other are the same place.
  const clusters: { from: number; to: number; seeds: Set<number> }[] = [];
  for (const { start, seed } of starts) {
    const last = clusters[clusters.length - 1];
    if (last && start - last.to <= slack) {
      last.to = start;
      last.seeds.add(seed);
    } else {
      clusters.push({ from: start, to: start, seeds: new Set([seed]) });
    }
  }
  return clusters
    .sort((a, b) => b.seeds.size - a.seeds.size)
    .slice(0, MAX_WINDOWS)
    .map(({ from, to }): [number, number] => [
      Math.max(0, from - slack),
      Math.min(index.text.length, to + needle.length + slack),
    ])
    .sort((a, b) => a[0] - b[0])
    .reduce<[number, number][]>((merged, w) => {
      const last = merged[merged.length - 1];
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else merged.push(w);
      return merged;
    }, []);
}

function fuzzyMatches(index: TextIndex, needle: string): Match[] {
  const maxEdits = Math.floor(needle.length * MAX_EDIT_RATIO);
  const found: Match[] = [];
  const reversed = reverse(needle);
  for (const [from, to] of candidateWindows(index, needle, maxEdits)) {
    // Several matches may share a merged window: take them one by one.
    let start = from;
    while (to - start >= needle.length - maxEdits) {
      const { end, distance } = bestEnd(needle, index.text, start, to);
      if (end < 0 || distance > maxEdits) break;
      // Walk back from the end to find where that match starts.
      const lo = Math.max(start, end - needle.length - maxEdits);
      const back = reverse(index.text.slice(lo, end + 1));
      const r = bestEnd(reversed, back, 0, back.length);
      found.push({ start: end - r.end, end, distance });
      start = end + 1;
    }
  }
  return found;
}

/**
 * Where `text` is in the document, or null when it is not there, too short
 * to trust, or found more than once with nothing to tell the places apart.
 * `hintPage` (the page it was on) breaks ties between equal matches.
 */
export function locate(
  index: TextIndex,
  text: string,
  hintPage?: number,
): Match | null {
  const needle = normalizeText(text);
  if (needle.length < MIN_LENGTH) return null;
  const exact = exactMatches(index, needle);
  if (exact.length) return pick(index, exact, hintPage);
  if (needle.length < FUZZY_MIN_LENGTH) return null;
  return pick(index, fuzzyMatches(index, needle), hintPage);
}

/** The match split by page: character ranges, both ends included. */
export function pageRanges(index: TextIndex, match: Match) {
  const ranges: { pageIndex: number; from: number; to: number }[] = [];
  for (let i = match.start; i <= match.end; i++) {
    const [pageIndex, char] = [index.page[i], index.char[i]];
    const last = ranges[ranges.length - 1];
    if (last && last.pageIndex === pageIndex) last.to = char;
    else ranges.push({ pageIndex, from: char, to: char });
  }
  return ranges;
}

function norm(r: number[]) {
  const [x1, y1, x2, y2] = r;
  return [
    Math.min(x1, x2),
    Math.min(y1, y2),
    Math.max(x1, x2),
    Math.max(y1, y2),
  ];
}

/**
 * The highlight rectangles of chars[from..to], one per line, as Zotero's
 * reader draws them (its getRangeRects).
 */
export function rangeRects(chars: PdfChar[], from: number, to: number) {
  const rects: number[][] = [];
  let start = from;
  for (let i = from; i <= to; i++) {
    if (!chars[i].lineBreakAfter && i !== to) continue;
    const first = norm(chars[start].rect);
    const last = norm(chars[i].rect);
    const inline = norm(chars[start].inlineRect ?? chars[start].rect);
    const rotation = chars[start].rotation ?? 0;
    rects.push(
      rotation === 90 || rotation === 270
        ? [inline[0], first[1], inline[2], last[3]]
        : [first[0], inline[1], last[2], inline[3]],
    );
    start = i + 1;
  }
  return rects;
}

/** Zotero's annotation sort key: page | character offset | top. */
export function sortIndex(
  page: PdfPage,
  pageIndex: number,
  offset: number,
  rect: number[],
) {
  const viewBox = page.viewBox ?? [0, 0, 0, 0];
  const top = Math.max(0, viewBox[3] - viewBox[1] - rect[3]);
  return [
    String(pageIndex).slice(0, 5).padStart(5, "0"),
    String(offset).slice(0, 6).padStart(6, "0"),
    String(Math.floor(top)).slice(0, 5).padStart(5, "0"),
  ].join("|");
}

// ---------------------------------------------------------------------------
// Annotation positions
// ---------------------------------------------------------------------------

/** A PDF annotation's position, as Zotero stores it. */
export interface Position {
  pageIndex: number;
  rects?: number[][];
  nextPageRects?: number[][];
  paths?: number[][];
  [key: string]: unknown;
}

/** The new position and sort key of a highlight or underline. */
export function textPosition(
  index: TextIndex,
  pages: PdfPage[],
  text: string,
  old: Position,
): { position: Position; sortIndex: string; pageLabel?: string } | null {
  const match = locate(index, text, old.pageIndex);
  if (!match) return null;
  const ranges = pageRanges(index, match);
  // Zotero keeps a highlight on one page, or across two at most.
  if (ranges.length > 2) return null;
  const [first, second] = ranges;
  const page = pages[first.pageIndex];
  const rects = rangeRects(page.chars, first.from, first.to);
  const position: Position = { pageIndex: first.pageIndex, rects };
  if (second) {
    position.nextPageRects = rangeRects(
      pages[second.pageIndex].chars,
      second.from,
      second.to,
    );
  }
  return {
    position,
    sortIndex: sortIndex(page, first.pageIndex, first.from, rects[0]),
    pageLabel: page.pageLabel,
  };
}

/** Letters and digits of context around an anchor character, per side. */
export const ANCHOR_CONTEXT = 20;

function referencePoint(position: Position): [number, number] | null {
  const rect = position.rects?.[0];
  if (rect) {
    const r = norm(rect);
    return [r[0], r[3]];
  }
  const path = position.paths?.[0];
  if (path && path.length >= 2) return [path[0], path[1]];
  return null;
}

function closestChar(chars: PdfChar[], [x, y]: [number, number]) {
  let best = -1;
  let bestDistance = Infinity;
  chars.forEach((ch, i) => {
    const [x1, y1, x2, y2] = norm(ch.rect);
    const dx = x < x1 ? x1 - x : x > x2 ? x - x2 : 0;
    const dy = y < y1 ? y1 - y : y > y2 ? y - y2 : 0;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) [best, bestDistance] = [i, distance];
  });
  return best;
}

/**
 * The new position of an annotation that is not tied to text (a note, a
 * text box, an image or a drawing): find the text nearest to it in the old
 * PDF, find that text in the new one, and move the annotation by as much
 * as the text moved. Null when the text around it is not found.
 */
export function anchoredPosition(
  oldIndex: TextIndex,
  oldPages: PdfPage[],
  newIndex: TextIndex,
  newPages: PdfPage[],
  old: Position,
): { position: Position; sortIndex: string; pageLabel?: string } | null {
  const point = referencePoint(old);
  const oldPage = oldPages[old.pageIndex];
  if (!point || !oldPage?.chars.length) return null;
  const anchor = closestChar(oldPage.chars, point);
  // The anchor's place in the old document's comparable text.
  const oldAt = oldIndex.page.findIndex(
    (p, i) => p === old.pageIndex && oldIndex.char[i] >= anchor,
  );
  if (oldAt < 0) return null;
  // Text after the anchor, before it, or around it: whichever is found
  // (an edit next to the annotation may hide one side).
  const length = 2 * ANCHOR_CONTEXT;
  const windows = [
    [oldAt, oldAt + length],
    [oldAt - length + 1, oldAt + 1],
    [oldAt - ANCHOR_CONTEXT, oldAt + ANCHOR_CONTEXT],
  ].map(([a, b]) => [Math.max(0, a), Math.min(oldIndex.text.length, b)]);
  let at = -1;
  for (const [from, to] of windows) {
    const context = oldIndex.text.slice(from, to);
    const match = locate(newIndex, context, old.pageIndex);
    if (!match) continue;
    // The same letter in the new text (proportional when there are edits).
    const scale = (match.end - match.start + 1) / Math.max(1, context.length);
    at = Math.min(match.end, match.start + Math.round((oldAt - from) * scale));
    break;
  }
  if (at < 0) return null;
  const pageIndex = newIndex.page[at];
  const newPage = newPages[pageIndex];
  const newChar = newPage.chars[newIndex.char[at]];
  const oldChar = oldPage.chars[oldIndex.char[oldAt]];
  const [ox, oy] = norm(oldChar.rect);
  const [nx, ny] = norm(newChar.rect);
  const [dx, dy] = [nx - ox, ny - oy];

  const shift = (r: number[]) => r.map((v, i) => v + (i % 2 ? dy : dx));
  const position: Position = { ...old, pageIndex };
  if (old.rects) position.rects = old.rects.map(shift);
  if (old.paths) position.paths = old.paths.map(shift);
  delete position.nextPageRects;
  const box = position.rects?.[0] ?? [
    point[0] + dx,
    point[1] + dy,
    point[0] + dx,
    point[1] + dy,
  ];
  return {
    position,
    sortIndex: sortIndex(newPage, pageIndex, newIndex.char[at], norm(box)),
    pageLabel: newPage.pageLabel,
  };
}
