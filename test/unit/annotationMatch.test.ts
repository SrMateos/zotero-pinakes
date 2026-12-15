import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchoredPosition,
  indexDocument,
  locate,
  normalizeText,
  rangeRects,
  sortIndex,
  textPosition,
  type PdfChar,
  type PdfPage,
} from "../../src/modules/annotationMatch.ts";

const PAGE_HEIGHT = 800;

/**
 * A page laid out on a grid: one line of text per "\n", 10 points per
 * character and 20 per line. Spaces are not characters, as in Zotero's
 * reader; they mark the end of a word.
 */
function page(text: string, label?: string): PdfPage {
  const chars: PdfChar[] = [];
  text.split("\n").forEach((line, row) => {
    const y = PAGE_HEIGHT - 20 * (row + 1);
    [...line].forEach((c, col) => {
      if (c === " ") return;
      chars.push({
        c,
        rect: [10 * col, y, 10 * col + 8, y + 12],
        inlineRect: [0, y - 2, 500, y + 14],
      });
    });
    if (chars.length) chars[chars.length - 1].lineBreakAfter = true;
  });
  return { chars, viewBox: [0, 0, 600, PAGE_HEIGHT], pageLabel: label };
}

function textAt(p: PdfPage, from: number, to: number) {
  return p.chars
    .slice(from, to + 1)
    .map((c) => c.c)
    .join("");
}

test("normalizeText keeps letters and digits only", () => {
  assert.equal(
    normalizeText("Efﬁcient  Café-au-lait, 2nd!"),
    "efficientcafeaulait2nd",
  );
});

test("locate finds a highlight across a line break and a hyphen", () => {
  const pages = [
    page("Introduction\nWe study the transfor-\nmation of the input data."),
  ];
  const index = indexDocument(pages);
  const match = locate(index, "the transformation of the input");
  assert.ok(match);
  assert.equal(match.distance, 0);
  const p = pages[0];
  const from = index.char[match.start];
  const to = index.char[match.end];
  assert.equal(textAt(p, from, to), "thetransfor-mationoftheinput");
});

test("locate tolerates small rewording in long highlights", () => {
  const pages = [
    page(
      "Our method improves accuracy by a large margin on all benchmarks\nwhile using fewer parameters.",
    ),
  ];
  const index = indexDocument(pages);
  const match = locate(
    index,
    "Our method improves the accuracy by a wide margin on all benchmarks",
  );
  assert.ok(match);
  assert.ok(match.distance > 0);
  assert.match(
    textAt(pages[0], index.char[match.start], index.char[match.end]),
    /^Ourmethod.*benchmarks$/,
  );
});

test("locate gives up on text that changed too much or is too short", () => {
  const index = indexDocument([page("A completely different sentence here.")]);
  assert.equal(locate(index, "Nothing in common with the page at all"), null);
  assert.equal(locate(index, "A c"), null);
});

test("locate uses the page to choose between repeated text, else gives up", () => {
  const pages = [
    page("the proposed model works"),
    page("filler text"),
    page("the proposed model works"),
  ];
  const index = indexDocument(pages);
  assert.equal(index.page[locate(index, "proposed model", 2)!.start], 2);
  assert.equal(index.page[locate(index, "proposed model", 0)!.start], 0);
  // Page 1 is as far from page 0 as from page 2.
  assert.equal(locate(index, "proposed model", 1), null);
  assert.equal(locate(index, "proposed model"), null);
});

test("rangeRects draws one rectangle per line, on the line's box", () => {
  const p = page("first line\nsecond line");
  // "line" on row 1 through "second" on row 2.
  const rects = rangeRects(p.chars, 5, 14);
  assert.deepEqual(rects, [
    [60, PAGE_HEIGHT - 22, 98, PAGE_HEIGHT - 6],
    [0, PAGE_HEIGHT - 42, 58, PAGE_HEIGHT - 26],
  ]);
});

test("sortIndex follows Zotero's page|offset|top format", () => {
  const p = page("x");
  assert.equal(sortIndex(p, 3, 42, [0, 700, 10, 712.5]), "00003|000042|00087");
});

test("textPosition moves a highlight to its new page and lines", () => {
  const oldPosition = { pageIndex: 0, rects: [[0, 780, 100, 792]] };
  const pages = [
    page("A new first page", "i"),
    page("Inserted line\nWe propose a novel method for parsing.", "1"),
  ];
  const index = indexDocument(pages);
  const moved = textPosition(
    index,
    pages,
    "a novel method for parsing",
    oldPosition,
  );
  assert.ok(moved);
  assert.equal(moved.position.pageIndex, 1);
  assert.equal(moved.position.rects!.length, 1);
  assert.equal(moved.position.rects![0][1], PAGE_HEIGHT - 42);
  assert.equal(moved.pageLabel, "1");
  assert.match(moved.sortIndex, /^00001\|\d{6}\|\d{5}$/);
});

test("textPosition keeps a highlight that spans two pages", () => {
  const pages = [
    page("the end of one page and"),
    page("the start of the next"),
  ];
  const index = indexDocument(pages);
  const moved = textPosition(index, pages, "one page and the start", {
    pageIndex: 0,
  });
  assert.ok(moved);
  assert.equal(moved.position.pageIndex, 0);
  assert.equal(moved.position.nextPageRects!.length, 1);
});

test("anchoredPosition moves a note with the text next to it", () => {
  const oldPages = [
    page("Some heading\nThe results in Table two show a clear gain."),
  ];
  const newPages = [
    page(
      "Some heading\nAn added sentence.\nThe results in Table two show a clear gain.",
    ),
  ];
  // A note at the start of "The results", one line lower in the new PDF.
  const note = { pageIndex: 0, rects: [[0, 750, 22, 772]] };
  const moved = anchoredPosition(
    indexDocument(oldPages),
    oldPages,
    indexDocument(newPages),
    newPages,
    note,
  );
  assert.ok(moved);
  assert.equal(moved.position.pageIndex, 0);
  assert.deepEqual(moved.position.rects, [[0, 730, 22, 752]]);
});

test("anchoredPosition shifts ink paths and gives up without text", () => {
  const oldPages = [page("Figure one shows the architecture of the network.")];
  const newPages = [
    page("\n\nFigure one shows the architecture of the network."),
  ];
  const ink = { pageIndex: 0, width: 2, paths: [[10, 790, 20, 785]] };
  const moved = anchoredPosition(
    indexDocument(oldPages),
    oldPages,
    indexDocument(newPages),
    newPages,
    ink,
  );
  assert.ok(moved);
  assert.deepEqual(moved.position.paths, [[10, 750, 20, 745]]);
  assert.equal(moved.position.width, 2);

  const blank = [page("")];
  assert.equal(
    anchoredPosition(
      indexDocument(blank),
      blank,
      indexDocument(newPages),
      newPages,
      ink,
    ),
    null,
  );
});

test("locate finds a reworded highlight in a long, repetitive document", () => {
  const filler = "the model learns the data and the network shows results ";
  const pages = Array.from({ length: 8 }, (_, i) =>
    page(
      i === 5
        ? `${filler}\nWe propose a sparse attention scheme that scales linearly.\n${filler}`
        : `${filler}\n${filler}`,
    ),
  );
  const index = indexDocument(pages);
  const match = locate(
    index,
    "We propose a sparse attention method that scales linearly",
    5,
  );
  assert.ok(match);
  assert.equal(index.page[match.start], 5);
  assert.ok(match.distance > 0);
});
