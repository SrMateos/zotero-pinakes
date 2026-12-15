/**
 * Integration tests, run inside a throwaway Zotero profile by
 * `npm run test:zotero`. They need network access (Semantic Scholar,
 * OpenAlex and the DOI/arXiv translators).
 */
import { assert } from "chai";
import { config } from "../../package.json";
import { importReference, resolveTarget } from "../../src/modules/importer";
import { findInLibrary, getPaperId } from "../../src/modules/library";
import { applyPaperOrder, referencesFromPdf } from "../../src/modules/pdf";
import {
  transferAnnotations,
  transferPlans,
} from "../../src/modules/annotationTransfer";
import { openReport } from "../../src/modules/publishedReport";
import {
  addPublishedFullText,
  checkableItems,
  searchPublishedVersion,
  updateToPublished,
} from "../../src/modules/publishedVersions";
import { fetchReferences } from "../../src/modules/sources";
import type { Reference } from "../../src/modules/types";

const PREF = `${config.prefsPrefix}.targetMode`;
const ACM_DOI = "10.1145/3292500.3330701"; // Optuna, KDD 2019

async function createGroup(name: string) {
  // Zotero.Group's typings mark these as read-only; tests set them directly.
  const group = new Zotero.Group() as any;
  group.id = 900000 + Math.floor(Math.random() * 99999);
  group.name = name;
  group.description = "";
  group.editable = true;
  group.filesEditable = true;
  group.version = 0;
  await group.saveTx();
  return group as Zotero.Group;
}

async function createCollection(libraryID: number, name: string) {
  const collection = new Zotero.Collection({ libraryID, name });
  await collection.saveTx();
  return collection;
}

async function selectCollection(collection: Zotero.Collection) {
  const pane = Zotero.getMainWindow().ZoteroPane as any;
  await pane.collectionsView.selectCollection(collection.id);
}

async function selectLibrary(libraryID: number) {
  const pane = Zotero.getMainWindow().ZoteroPane as any;
  await pane.collectionsView.selectLibrary(libraryID);
}

function reference(over: Partial<Reference>): Reference {
  return {
    index: 1,
    title: "Untitled",
    authors: ["Ada Lovelace"],
    kind: "journal",
    ...over,
  };
}

describe("startup", function () {
  it("exposes the plugin instance", function () {
    assert.isOk((Zotero as any)[config.addonInstance]?.data.initialized);
  });
});

describe("getPaperId", function () {
  it("prefers the DOI field, then arXiv sources", async function () {
    const item = new Zotero.Item("journalArticle");
    item.setField("DOI", `https://doi.org/${ACM_DOI.toUpperCase()}`);
    item.setField("url", "https://arxiv.org/abs/1907.10902");
    assert.deepEqual(getPaperId(item), { kind: "DOI", value: ACM_DOI });

    const preprint = new Zotero.Item("preprint");
    preprint.setField("archiveID", "arXiv:1706.03762");
    assert.deepEqual(getPaperId(preprint), {
      kind: "arXiv",
      value: "1706.03762",
    });

    const viaExtra = new Zotero.Item("journalArticle");
    viaExtra.setField("extra", "arXiv: 1706.03762v5");
    assert.deepEqual(getPaperId(viaExtra), {
      kind: "arXiv",
      value: "1706.03762",
    });

    assert.isUndefined(getPaperId(new Zotero.Item("journalArticle")));
  });
});

describe("resolveTarget", function () {
  it("supports the three target modes", async function () {
    const group = await createGroup("Pinakes target test");
    const selected = await createCollection(group.libraryID, "Selected");
    const parent = await createCollection(group.libraryID, "Parent");
    const citing = new Zotero.Item("journalArticle");
    citing.libraryID = group.libraryID;
    citing.setCollections([parent.id]);
    await citing.saveTx();
    const personal = new Zotero.Item("journalArticle");
    await personal.saveTx();

    // "selected": the collection selected in the main window wins, even if
    // it is in another library than the citing item.
    await selectCollection(selected);
    let target = resolveTarget(personal, "selected");
    assert.equal(target.libraryID, group.libraryID);
    assert.equal(target.collectionID, selected.id);

    // No collection selected: the citing item's library root.
    await selectLibrary(Zotero.Libraries.userLibraryID);
    target = resolveTarget(citing, "selected");
    assert.equal(target.libraryID, group.libraryID);
    assert.isUndefined(target.collectionID);

    target = resolveTarget(citing, "parent");
    assert.equal(target.collectionID, parent.id);
    target = resolveTarget(personal, "parent");
    assert.equal(target.libraryID, Zotero.Libraries.userLibraryID);
    assert.isUndefined(target.collectionID);

    await selectCollection(selected);
    target = resolveTarget(citing, "root");
    assert.equal(target.libraryID, group.libraryID);
    assert.isUndefined(target.collectionID);
  });
});

describe("importReference into a group collection", function () {
  let group: Zotero.Group;
  let collection: Zotero.Collection;

  before(async function () {
    group = await createGroup("Pinakes import test");
    collection = await createCollection(group.libraryID, "Imports");
  });

  const target = () => ({
    libraryID: group.libraryID,
    collectionID: collection.id,
    label: "test",
  });

  function assertInGroup(item: Zotero.Item) {
    assert.equal(
      item.libraryID,
      group.libraryID,
      "item is in the group library",
    );
    assert.include(
      item.getCollections(),
      collection.id,
      "item is in the collection",
    );
  }

  it("imports by DOI (ACM)", async function () {
    const { item, method } = await importReference(
      reference({ title: "Optuna", doi: ACM_DOI }),
      target(),
    );
    assert.equal(method, "DOI");
    assertInGroup(item);
    assert.match(item.getField("title") as string, /Optuna/i);
  });

  it("imports by arXiv ID", async function () {
    const { item, method } = await importReference(
      reference({ title: "Attention", arxiv: "1706.03762", kind: "preprint" }),
      target(),
    );
    assert.equal(method, "arXiv");
    assertInGroup(item);
  });

  it("creates an item from metadata when there is no identifier", async function () {
    const { item, method } = await importReference(
      reference({
        title: "A paper without identifiers about catalogues",
        authors: ["Callimachus of Cyrene"],
        year: 2001,
        venue: "Journal of Alexandrian Studies",
      }),
      target(),
    );
    assert.equal(method, "metadata");
    assertInGroup(item);
    assert.equal(item.itemType, "journalArticle");
    assert.equal(
      item.getField("publicationTitle"),
      "Journal of Alexandrian Studies",
    );
    assert.equal(item.getCreators()[0].lastName, "Cyrene");
  });

  it("marks imported references as in library", async function () {
    const matches = await findInLibrary(group.libraryID, [
      reference({ index: 1, doi: ACM_DOI }),
      reference({ index: 2, arxiv: "1706.03762" }),
      reference({
        index: 3,
        title: "A Paper Without Identifiers About Catalogues!",
      }),
      reference({
        index: 4,
        title: "Something that is certainly not in the library",
      }),
    ]);
    assert.isOk(matches.get(1), "matched by DOI");
    assert.isOk(matches.get(2), "matched by arXiv ID");
    assert.isOk(matches.get(3), "matched by title");
    assert.isUndefined(matches.get(4));
  });
});

describe("fetchReferences", function () {
  it("fetches references for an ACM DOI", async function () {
    const list = await fetchReferences(
      { kind: "DOI", value: ACM_DOI },
      () => {},
    );
    assert.isAbove(list.references.length, 10);
    assert.isOk(list.references[0].title);
  });

  it("fetches references for an arXiv-only paper", async function () {
    const list = await fetchReferences(
      { kind: "arXiv", value: "1706.03762" },
      () => {},
    );
    assert.isAbove(list.references.length, 10);
  });
});

describe("item pane section", function () {
  let collection: Zotero.Collection;
  let win: _ZoteroTypes.MainWindow;

  before(async function () {
    // A personal-library collection: selecting items of a group created in
    // the test profile freezes headless Zotero (independent of the plugin).
    // Group imports are covered above through the same importReference().
    collection = await createCollection(
      Zotero.Libraries.userLibraryID,
      "Section",
    );
    win = Zotero.getMainWindow();
    Zotero.Prefs.set(PREF, "parent", true);
  });

  after(function () {
    Zotero.Prefs.set(PREF, "selected", true);
  });

  // Failures in this suite may carry non-ASCII text (labels contain "›" and
  // "…"), which the scaffold reporter cannot transmit; log them as well.
  afterEach(async function () {
    const test = this.currentTest;
    if (test?.state === "failed") {
      const err = test.err as (Error & { stack?: string }) | undefined;
      Zotero.debug(
        `[Pinakes test] ${test.title}: ${err?.message ?? err}\n${err?.stack ?? ""}`,
      );
    }
  });

  async function waitFor<T>(
    fn: () => T | undefined | null | false,
    what: string,
  ) {
    for (let i = 0; i < 120; i++) {
      const value = fn();
      if (value) return value;
      await Zotero.Promise.delay(250);
    }
    const status = $(".pinakes-status")?.textContent ?? "";
    // ASCII only: the scaffold reporter hangs on non-ASCII messages.
    throw new Error(
      `Timed out waiting for ${what} (status: ${encodeURIComponent(status)})`,
    );
  }

  // The main item pane's Pinakes section (the reader context pane has its own).
  const section = () =>
    (
      Array.from(
        win.document.querySelectorAll("#zotero-item-pane [data-pane]"),
      ) as Element[]
    ).find((el) => el.getAttribute("data-pane")?.endsWith("-references"))!;
  const $ = (sel: string) => section().querySelector(sel) as HTMLElement | null;
  const rows = () =>
    Array.from(section().querySelectorAll(".pinakes-row")) as HTMLElement[];
  const shownRows = () => rows().filter((r) => !r.hidden);
  const click = (selector: string) => $(selector)!.click();

  it("loads the list without scrolling, filters and batch-imports", async function () {
    const item = new Zotero.Item("journalArticle");
    item.setField("title", "Optuna");
    item.setField("DOI", ACM_DOI);
    item.setCollections([collection.id]);
    await item.saveTx();
    await selectCollection(collection);
    await win.ZoteroPane.selectItem(item.id);

    // Eager loading: rows appear although the section was never scrolled to.
    await waitFor(() => rows().length > 10, "rows");
    const first = rows()[0];
    assert.isOk(first.querySelector(".pinakes-title")?.textContent);
    const labels = (
      Array.from(first.querySelectorAll("button")) as Element[]
    ).map((b) => b.textContent);
    assert.includeMembers(labels, ["Copy DOI", "Open"]);
    // Keep assertion messages ASCII: the scaffold reporter hangs on others.
    const label = $(".pinakes-target")?.textContent;
    assert.isTrue(
      label === "Import to: My Library \u203a Section",
      `target label: ${encodeURIComponent(label ?? "")}`,
    );

    // Filter on the first two titles' distinctive words: only matching rows stay.
    const titles = rows()
      .slice(0, 2)
      .map((r) => r.querySelector(".pinakes-title")!.textContent!);
    const filter = $(".pinakes-filter") as HTMLInputElement;
    filter.value = titles[0];
    filter.dispatchEvent(new win.Event("input"));
    assert.isAtLeast(shownRows().length, 1);
    assert.isBelow(shownRows().length, rows().length);
    assert.match($(".pinakes-count")?.textContent ?? "", / of /);

    // Import all shown, then clear the filter.
    const before = collection.getChildItems().length;
    click(".pinakes-import-all");
    await waitFor(
      () =>
        $(".pinakes-progress")?.hidden &&
        /Imported/.test($(".pinakes-status")?.textContent ?? ""),
      "batch to finish",
    );
    assert.isTrue(
      /Imported \d+ of \d+/.test($(".pinakes-status")!.textContent!),
    );
    assert.isAbove(collection.getChildItems().length, before);
    for (const child of collection.getChildItems()) {
      assert.equal(child.libraryID, Zotero.Libraries.userLibraryID);
    }
    assert.isOk(shownRows()[0].querySelector(".pinakes-in-library"));

    filter.value = "";
    filter.dispatchEvent(new win.Event("input"));
    assert.equal(shownRows().length, rows().length);

    // Multi-select with shift-click, then "Import selected".
    const candidates = rows().filter((r) => r.querySelector(".pinakes-import"));
    const a = candidates[0].querySelector(".pinakes-check") as HTMLInputElement;
    const b = candidates[1].querySelector(".pinakes-check") as HTMLInputElement;
    a.click();
    b.dispatchEvent(
      new win.MouseEvent("click", { shiftKey: true, bubbles: true }),
    );
    const button = $(".pinakes-import-selected")!;
    assert.match(button.textContent!, /Import selected \(\d+\)/);
    assert.notEqual(button.textContent, "Import selected (0)");
    const count = collection.getChildItems().length;
    (button as HTMLElement).click();
    await waitFor(
      () =>
        $(".pinakes-progress")?.hidden &&
        collection.getChildItems().length > count,
      "selected import",
    );
  });
});

describe("PDF fallback", function () {
  let item: Zotero.Item;

  before(async function () {
    this.timeout(120_000);
    // Optuna's arXiv PDF: 29 bracketed references.
    const xhr = await Zotero.HTTP.request(
      "GET",
      "https://arxiv.org/pdf/1907.10902v1",
      { responseType: "arraybuffer" },
    );
    const path = PathUtils.join(PathUtils.tempDir, "pinakes-test-optuna.pdf");
    await IOUtils.write(path, new Uint8Array(xhr.response as ArrayBuffer));
    item = new Zotero.Item("journalArticle");
    item.setField("title", "A paper whose identifier is unknown");
    await item.saveTx();
    await Zotero.Attachments.importFromFile({
      file: path,
      parentItemID: item.id,
    });
  });

  it("extracts and resolves the bibliography", async function () {
    this.timeout(300_000);
    const notes: string[] = [];
    const list = await referencesFromPdf(
      item,
      undefined,
      notes,
      () => {},
      () => false,
    );
    assert.equal(list.source, "pdf");
    assert.isAtLeast(list.references.length, 25);
    assert.equal(list.references[0].label, "1");
    assert.match(list.references[0].raw!, /Hyperopt/);
    const resolved = list.references.filter((r) => r.doi && !r.unresolved);
    assert.isAtLeast(resolved.length, 5, "some entries resolved via Crossref");
    assert.isTrue(
      /Extracted \d+ references from the PDF/.test(notes.join(" ")),
    );
  });

  it("puts an API list in the paper's order", async function () {
    this.timeout(120_000);
    const fetched = await fetchReferences(
      { kind: "DOI", value: ACM_DOI },
      () => {},
    );
    const list = await applyPaperOrder(item, fetched);
    assert.equal(list.order, "paper");
    assert.equal(list.references[0].label, "1");
    assert.match(list.references[0].title, /hyperopt/i);
    assert.match(list.references[1].title, /bayesian optimization/i);
    assert.deepEqual(
      list.references.slice(0, 5).map((r) => r.index),
      [1, 2, 3, 4, 5],
    );
  });

  it("offers the PDF in the library view and lists the entries", async function () {
    this.timeout(300_000);
    const win = Zotero.getMainWindow();
    await (win.ZoteroPane as any).collectionsView.selectLibrary(
      Zotero.Libraries.userLibraryID,
    );
    await win.ZoteroPane.selectItem(item.id);
    const section = () =>
      (
        Array.from(
          win.document.querySelectorAll("#zotero-item-pane [data-pane]"),
        ) as Element[]
      ).find((el) => el.getAttribute("data-pane")?.endsWith("-references"))!;
    const find = (sel: string) =>
      section().querySelector(sel) as HTMLElement | null;
    const waitFor = async (fn: () => unknown, what: string, tries = 1000) => {
      for (let i = 0; i < tries; i++) {
        if (fn()) return;
        await Zotero.Promise.delay(250);
      }
      throw new Error(`Timed out waiting for ${what}`);
    };
    await waitFor(
      () => find(".pinakes-status button"),
      "the read-from-PDF button",
      40,
    );
    find(".pinakes-status button")!.click();
    await waitFor(
      () => section().querySelectorAll(".pinakes-row").length > 20,
      "rows",
    );
    assert.equal(find(".pinakes-num")!.textContent, "1");
    assert.isTrue(/from the PDF/.test(find(".pinakes-source")!.textContent!));
  });

  it("shows a reference card when hovering a citation marker in the reader", async function () {
    this.timeout(180_000);
    const pref = `${config.prefsPrefix}.citationPopups`;
    Zotero.Prefs.set(pref, true, true);
    try {
      const attachmentID = item.getAttachments()[0];
      const reader: any = await (Zotero as any).Reader.open(attachmentID);
      await reader._initPromise;

      // PDF.js re-renders text layers while loading, so look the marker up
      // again on every attempt rather than keeping a reference to it.
      const findMarker = () => {
        const doc: Document | undefined =
          reader._internalReader?._primaryView?._iframeWindow?.document;
        const span = (
          Array.from(
            doc?.querySelectorAll(".textLayer span") ?? [],
          ) as Element[]
        ).find((s) => /\[\d{1,2}\]/.test(s.firstChild?.textContent ?? ""));
        if (!doc || !span) return undefined;
        // Hit-testing only works inside the visible viewport.
        const viewport = doc.defaultView!.innerHeight;
        const box = span.getBoundingClientRect();
        if (box.top < 0 || box.bottom > viewport) {
          span.scrollIntoView({ block: "center" });
          return undefined;
        }
        const textNode = span.firstChild!;
        const at = (textNode.textContent ?? "").search(/\[\d/) + 1;
        const range = doc.createRange();
        range.setStart(textNode, at);
        range.setEnd(textNode, at + 1);
        const label = (textNode.textContent ?? "").slice(at).match(/^\d+/)![0];
        return { doc, rect: range.getBoundingClientRect(), label };
      };

      // Real mouse events cannot be delivered to the reader's view in the
      // headless test profile, so run the plugin's hover handler directly
      // at the marker's position.
      const plugin = (Zotero as any)[config.addonInstance];
      let popup: Element | null = null;
      let label = "";
      for (let i = 0; i < 120 && !popup; i++) {
        await Zotero.Promise.delay(500);
        const marker = findMarker();
        if (!marker) continue;
        label = marker.label;
        await plugin.testHooks.hoverForTest(
          reader.tabID,
          marker.rect.left + marker.rect.width / 2,
          marker.rect.top + marker.rect.height / 2,
        );
        popup = marker.doc.querySelector(".pinakes-citation-popup");
      }
      assert.isOk(popup, "popup shown");
      assert.isTrue(
        popup!.textContent!.includes(`[${label}]`),
        `popup for [${label}]`,
      );
    } finally {
      Zotero.Prefs.set(pref, false, true);
    }
  });
});

describe("published versions in DBLP", function () {
  let collection: Zotero.Collection;

  /** The arXiv preprint of Optuna, as "Add Item by Identifier" creates it. */
  async function optunaPreprint() {
    const item = new Zotero.Item("preprint");
    item.setField(
      "title",
      "Optuna: A Next-generation Hyperparameter Optimization Framework",
    );
    item.setField("date", "2019-07-25");
    item.setField("repository", "arXiv");
    item.setField("archiveID", "arXiv:1907.10902");
    item.setField("DOI", "10.48550/arXiv.1907.10902");
    item.setField("url", "http://arxiv.org/abs/1907.10902");
    item.setCreators([
      { firstName: "Takuya", lastName: "Akiba", creatorType: "author" },
      { firstName: "Shotaro", lastName: "Sano", creatorType: "author" },
      { firstName: "Toshihiko", lastName: "Yanase", creatorType: "author" },
    ]);
    item.setCollections([collection.id]);
    await item.saveTx();
    return item;
  }

  /**
   * Trash anything already updated to the published DOI (left by earlier
   * runs): the merge looks the published version up by DOI.
   */
  async function clearPublishedCopies() {
    const items = await Zotero.Items.getAll(
      Zotero.Libraries.userLibraryID,
      true,
    );
    for (const item of items) {
      if (
        item.isRegularItem() &&
        !item.deleted &&
        item.getField("DOI") === ACM_DOI
      ) {
        item.deleted = true;
        await item.saveTx();
      }
    }
  }

  before(async function () {
    collection = await createCollection(
      Zotero.Libraries.userLibraryID,
      "Published versions",
    );
  });

  it("adds an entry to the item context menu", async function () {
    const pane = Zotero.getMainWindow().ZoteroPane as any;
    const item = await optunaPreprint();
    await pane.selectItem(item.id);
    await pane.buildItemContextMenu();
    const doc = Zotero.getMainWindow().document;
    const entry = doc.querySelector(
      '#zotero-itemmenu [data-l10n-id="pinakes-find-published"]',
    );
    assert.isOk(entry, "menu entry for the selected items");
  });

  it("checks the selected regular items only", async function () {
    const preprint = await optunaPreprint();
    const note = new Zotero.Item("note");
    note.parentID = preprint.id;
    note.setNote("<p>My reading notes</p>");
    await note.saveTx();
    // Notes stand for their parent, and repeats are dropped.
    const ids = checkableItems([preprint, note, preprint]).map((i) => i.id);
    assert.deepEqual(ids, [preprint.id]);
    // A standalone note has no paper to check.
    const standalone = new Zotero.Item("note");
    standalone.setNote("<p>Unrelated</p>");
    await standalone.saveTx();
    assert.isEmpty(checkableItems([standalone]));
  });

  it("finds the KDD version of the Optuna preprint", async function () {
    const outcome = await searchPublishedVersion(
      await optunaPreprint(),
      () => {},
    );
    assert.equal(outcome.kind, "found");
    if (outcome.kind !== "found") return;
    assert.equal(outcome.match.key, "conf/kdd/AkibaSYOK19");
    assert.equal(outcome.match.doi, "10.1145/3292500.3330701");
  });

  it("merges the published version when it is already in the library", async function () {
    await clearPublishedCopies();
    const item = await optunaPreprint();
    const duplicate = new Zotero.Item("conferencePaper");
    duplicate.setField(
      "title",
      "Optuna: A Next-generation Hyperparameter Optimization Framework",
    );
    duplicate.setField("DOI", "10.1145/3292500.3330701");
    duplicate.setCollections([collection.id]);
    await duplicate.saveTx();

    const outcome = await searchPublishedVersion(item, () => {});
    if (outcome.kind !== "found") throw new Error(outcome.kind);
    const merged = await updateToPublished(item, outcome.match);

    assert.isTrue(merged);
    // Zotero's merge moves the other item to the trash.
    assert.isTrue(duplicate.deleted, "duplicate goes to the trash");
    assert.equal(item.getField("DOI"), "10.1145/3292500.3330701");
    assert.isTrue(item.inCollection(collection.id));
  });

  it("keeps the PDF you have when the published full text is the same file", async function () {
    const item = await optunaPreprint();
    const holder = await optunaPreprint();
    const importPDF = async (parentID: number, name: string, body: string) => {
      const file = Zotero.getTempDirectory().clone();
      file.append(`${name}.pdf`);
      await Zotero.File.putContentsAsync(file, body);
      return Zotero.Attachments.importFromFile({
        file,
        parentItemID: parentID,
        title: name,
      });
    };
    const body =
      "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
    const existing = await importPDF(item.id, `pinakes-${item.key}`, body);
    const downloaded = await importPDF(
      holder.id,
      `pinakes-${item.key}-again`,
      body,
    );
    assert.isTrue(existing.isPDFAttachment());

    // Pretend Zotero's Find Full Text came back with that file.
    const attachments = Zotero.Attachments as any;
    const original = attachments.addAvailableFile;
    let other: Zotero.Item | undefined;
    try {
      attachments.addAvailableFile = async () => downloaded;
      assert.equal((await addPublishedFullText(item)).outcome, "same");

      // A different document is added next to the one you have.
      other = await importPDF(
        holder.id,
        `pinakes-${item.key}-other`,
        "%PDF-1.4\n1 0 obj<</Type/Catalog/ViewerPreferences 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
      );
      attachments.addAvailableFile = async () => other!;
      assert.equal((await addPublishedFullText(item)).outcome, "kept");
    } finally {
      attachments.addAvailableFile = original;
    }
    assert.isFalse(existing.deleted, "the PDF you had is kept");
    assert.isTrue(downloaded.deleted, "the duplicate download is dropped");
    assert.isFalse(other!.deleted, "the published PDF is attached");
  });

  it("updates an item to the published version, keeping its children", async function () {
    await clearPublishedCopies();
    const item = await optunaPreprint();
    const note = new Zotero.Item("note");
    note.parentID = item.id;
    note.setNote("<p>My reading notes</p>");
    await note.saveTx();
    const attachment = await Zotero.Attachments.linkFromURL({
      url: "https://arxiv.org/pdf/1907.10902",
      parentItemID: item.id,
      title: "Preprint PDF",
    });
    item.addTag("to-read");
    await item.saveTx();

    const outcome = await searchPublishedVersion(item, () => {});
    if (outcome.kind !== "found") throw new Error(outcome.kind);
    await updateToPublished(item, outcome.match);

    assert.equal(Zotero.ItemTypes.getName(item.itemTypeID), "conferencePaper");
    assert.equal(item.getField("DOI"), "10.1145/3292500.3330701");
    assert.match(item.getField("extra") as string, /^arXiv: 1907\.10902$/m);
    assert.include(item.getAttachments(), attachment.id);
    assert.include(item.getNotes(), note.id);
    assert.lengthOf(item.getNotes(), 2, "plus the note with the old metadata");
    assert.isTrue(item.hasTag("to-read"));
    assert.isTrue(item.inCollection(collection.id));
    assert.isAtLeast(
      item.getCreators().length,
      5,
      "authors from the publisher",
    );
  });

  it("shows the report window and checks the selected items", async function () {
    const item = await optunaPreprint();
    const report = await openReport(Zotero.getMainWindow(), [item]);
    try {
      const doc = report.doc;
      (doc.querySelector(".pinakes-check-button") as HTMLElement).click();
      for (let i = 0; i < 240 && report.run !== undefined; i++) {
        await Zotero.Promise.delay(250);
      }
      assert.isUndefined(report.run, "check finished");
      const found = doc.querySelectorAll(".pinakes-found");
      assert.isAtLeast(found.length, 1);
      assert.match(found[0].textContent ?? "", /Published: KDD 2019/);
      assert.isFalse(
        (doc.querySelector(".pinakes-dialog-footer") as HTMLElement).hidden,
      );
      assert.match(
        doc.querySelector(".pinakes-apply")?.textContent ?? "",
        /Update selected \(\d+\)/,
      );
    } finally {
      report.win.close();
    }
  });
});

/**
 * A one-page PDF with a line of Helvetica text per entry: 12 pt, 16 pt
 * apart, the first baseline at y = 704 (line n at 720 - 16 n).
 */
function textPDF(lines: string[]) {
  const content = `BT /F1 12 Tf 72 720 Td 16 TL ${lines
    .map((line) => `(${line}) '`)
    .join(" ")} ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj${body}endobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)
    .join("");
  pdf += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

describe("transferring annotations to a new PDF", function () {
  const OLD = [
    "Pinakes annotation transfer test document.",
    "Deep networks learn useful representations of the input.",
    "We evaluate the method on three public benchmarks.",
    "Results show a consistent improvement over baselines.",
  ];
  const NEW = [
    "Pinakes annotation transfer test document.",
    "This line was added in the published version.",
    "Deep networks learn useful representations of the input.",
    "We evaluate the method on four public benchmarks.",
    "Results show a consistent improvement over baselines.",
  ];

  async function attachPDF(parentID: number, name: string, lines: string[]) {
    const file = Zotero.getTempDirectory().clone();
    file.append(`${name}.pdf`);
    await Zotero.File.putContentsAsync(file, textPDF(lines));
    return Zotero.Attachments.importFromFile({
      file,
      parentItemID: parentID,
      title: name,
    });
  }

  async function annotate(attachment: Zotero.Item, json: Record<string, any>) {
    return (Zotero.Annotations as any).saveFromJSON(attachment, {
      key: (Zotero as any).DataObjectUtilities.generateKey(),
      color: "#ffd400",
      comment: "",
      pageLabel: "1",
      sortIndex: "00000|000000|00000",
      ...json,
    });
  }

  it("copies what it finds, leaves the rest on the old PDF and never repeats", async function () {
    this.timeout(120_000);
    const item = new Zotero.Item("journalArticle");
    item.setField("title", "Annotation transfer test");
    await item.saveTx();
    const old = await attachPDF(item.id, `pinakes-old-${item.key}`, OLD);
    const fresh = await attachPDF(item.id, `pinakes-new-${item.key}`, NEW);

    await annotate(old, {
      type: "highlight",
      text: OLD[1],
      comment: "key idea",
      position: { pageIndex: 0, rects: [[72, 685, 380, 700]] },
      tags: [{ name: "important" }],
    });
    await annotate(old, {
      type: "underline",
      text: "We evaluate the method on three public benchmarks",
      position: { pageIndex: 0, rects: [[72, 669, 350, 684]] },
    });
    await annotate(old, {
      type: "highlight",
      text: "This sentence is in neither version of the paper.",
      position: { pageIndex: 0, rects: [[72, 600, 300, 612]] },
    });
    // A note next to the start of the last line (baseline 656).
    await annotate(old, {
      type: "note",
      comment: "check the baselines",
      position: { pageIndex: 0, rects: [[72, 640, 94, 662]] },
    });

    const plans = transferPlans([item]);
    assert.lengthOf(plans, 1);
    assert.equal(plans[0].target.id, fresh.id, "the newest PDF receives");
    assert.deepEqual(
      plans[0].sources.map((s) => s.id),
      [old.id],
    );

    const tabs = Zotero.getMainWindow().Zotero_Tabs.numTabs;
    const result = await transferAnnotations(old, fresh);
    assert.equal(result.copied, 3);
    assert.equal(result.present, 0);
    assert.lengthOf(result.notFound, 1);
    assert.match(result.notFound[0].annotationText, /neither version/);
    assert.equal(
      Zotero.getMainWindow().Zotero_Tabs.numTabs,
      tabs,
      "the reader tabs it opened are closed",
    );

    const copies = fresh.getAnnotations();
    const byType = (type: string) =>
      copies.find((a) => a.annotationType === type)!;
    const position = (a: Zotero.Item) => JSON.parse(a.annotationPosition);

    // The highlighted line moved down one line: baseline 688 → 672.
    const highlight = byType("highlight");
    assert.equal(highlight.annotationText, OLD[1]);
    assert.equal(highlight.annotationComment, "key idea");
    assert.isTrue(highlight.hasTag("important"));
    const [hx1, hy1, , hy2] = position(highlight).rects[0];
    assert.approximately(hx1, 72, 2);
    assert.isBelow(hy1, 672);
    assert.isAbove(hy2, 672 + 6);
    assert.isBelow(hy2, 688);

    // Reworded ("three" → "four"), still found, on the fourth line now.
    const underline = byType("underline");
    const [, uy1, , uy2] = position(underline).rects[0];
    assert.isBelow(uy1, 656);
    assert.isAbove(uy2, 656 + 6);

    // The note moved down with its line, 16 points.
    const note = byType("note");
    assert.equal(note.annotationComment, "check the baselines");
    const [nx1, ny1] = position(note).rects[0];
    assert.approximately(nx1, 72, 1);
    assert.approximately(ny1, 624, 1);

    // The old PDF keeps all its annotations.
    assert.isFalse(old.deleted);
    assert.lengthOf(old.getAnnotations(), 4);

    const again = await transferAnnotations(old, fresh);
    assert.equal(again.copied, 0);
    assert.equal(again.present, 3);
    assert.lengthOf(fresh.getAnnotations(), 3);
  });

  it("copies them when the published full text is a new PDF", async function () {
    this.timeout(120_000);
    const item = new Zotero.Item("journalArticle");
    item.setField("title", "Published full text transfer test");
    await item.saveTx();
    const old = await attachPDF(item.id, `pinakes-pre-${item.key}`, OLD);
    await annotate(old, {
      type: "highlight",
      text: OLD[3],
      position: { pageIndex: 0, rects: [[72, 653, 380, 668]] },
    });
    const holder = new Zotero.Item("journalArticle");
    await holder.saveTx();
    const published = await attachPDF(
      holder.id,
      `pinakes-pub-${item.key}`,
      NEW,
    );

    const attachments = Zotero.Attachments as any;
    const original = attachments.addAvailableFile;
    let result;
    try {
      attachments.addAvailableFile = async () => {
        published.parentID = item.id;
        await published.saveTx();
        return published;
      };
      result = await addPublishedFullText(item);
    } finally {
      attachments.addAvailableFile = original;
    }
    assert.equal(result.outcome, "kept");
    assert.lengthOf(result.transfers, 1);
    assert.equal(result.transfers[0].copied, 1);
    assert.isFalse(old.deleted, "the previous PDF is never removed");
    assert.lengthOf(old.getAnnotations(), 1);
    assert.lengthOf(published.getAnnotations(), 1);
  });

  it("offers the command for an item with two PDFs only", async function () {
    const item = new Zotero.Item("journalArticle");
    item.setField("title", "Annotation transfer menu test");
    await item.saveTx();
    const first = await attachPDF(item.id, `pinakes-a-${item.key}`, OLD);
    assert.lengthOf(transferPlans([item]), 0);
    const second = await attachPDF(item.id, `pinakes-b-${item.key}`, NEW);
    // Selecting the two PDFs: the newest receives.
    const [plan] = transferPlans([second, first]);
    assert.equal(plan.target.id, second.id);

    const pane = Zotero.getMainWindow().ZoteroPane as any;
    await pane.selectItem(item.id);
    await pane.buildItemContextMenu();
    const entry = Zotero.getMainWindow().document.querySelector(
      '#zotero-itemmenu [data-l10n-id="pinakes-transfer-annotations"]',
    ) as XULElement | null;
    assert.exists(entry);
    assert.isFalse(entry!.hidden);
  });
});
