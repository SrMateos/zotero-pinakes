/**
 * Copy the annotations of a PDF to a newer version of the same paper (the
 * published version of a preprint, a revised arXiv version...). Each
 * highlight is placed where its text is in the new PDF; notes, text boxes,
 * images and drawings move with the text next to them. Annotations whose
 * text is not found stay only on the old PDF, which is never changed or
 * removed: it is up to the user to delete it.
 *
 * The page text comes from Zotero's own reader (its pdf.js), so the new
 * highlights have exactly the rectangles a highlight made by hand would.
 */
import { config } from "../../package.json";
import { log } from "../utils/log";
import {
  anchoredPosition,
  indexDocument,
  normalizeText,
  textPosition,
  type PdfChar,
  type PdfPage,
  type Position,
} from "./annotationMatch";

export interface TransferResult {
  /** Annotations copied to the new PDF. */
  copied: number;
  /** Annotations the new PDF already had (from an earlier transfer). */
  present: number;
  /** Annotations not found in the new PDF; they stay on the old one. */
  notFound: Zotero.Item[];
}

const TEXT_TYPES = ["highlight", "underline"];

/** Zotero.Annotations' JSON helpers, which its typings leave out. */
const annotationJSON = (item: Zotero.Item): any =>
  (Zotero.Annotations as any).toJSONSync(item);
const newKey = (): string => (Zotero as any).DataObjectUtilities.generateKey();
const READER_TIMEOUT_MS = 60_000;

/** The PDF attachments of an item, trashed ones aside, oldest first. */
export function itemPDFs(item: Zotero.Item) {
  return item
    .getAttachments()
    .map((id) => Zotero.Items.get(id))
    .filter((a): a is Zotero.Item => !!a && a.isPDFAttachment() && !a.deleted)
    .sort((a, b) => a.dateAdded.localeCompare(b.dateAdded) || a.id - b.id);
}

function annotationsOf(attachment: Zotero.Item) {
  return attachment.getAnnotations().filter((a) => !a.deleted);
}

// ---------------------------------------------------------------------------
// Page text, from Zotero's reader
// ---------------------------------------------------------------------------

function readersFor(itemID: number): any[] {
  return ((Zotero.Reader as any)._readers ?? []).filter(
    (r: any) => r.itemID === itemID && !r._isTabClosed,
  );
}

/**
 * The reader's pdf.js document, once it has loaded, and the reader's
 * window: what is passed to the document must belong to that window.
 */
async function pdfDocumentOf(reader: any) {
  const until = Date.now() + READER_TIMEOUT_MS;
  while (Date.now() < until) {
    const view = reader._internalReader?._primaryView;
    const win = view?._iframeWindow;
    const content = win?.wrappedJSObject ?? win;
    const app = content?.PDFViewerApplication;
    if (app?.pdfDocument) return { doc: app.pdfDocument, content };
    await Zotero.Promise.delay(100);
  }
  throw new Error("The PDF did not open in time.");
}

/** A plain copy of what the matcher needs from a page. */
function plainPage(data: any, pageLabel?: string): PdfPage {
  const chars: PdfChar[] = (data?.chars ?? []).map((c: any) => ({
    c: String(c.c ?? ""),
    u: c.u === undefined ? undefined : String(c.u),
    rect: Array.from(c.rect as number[]),
    inlineRect: c.inlineRect ? Array.from(c.inlineRect as number[]) : undefined,
    rotation: c.rotation,
    lineBreakAfter: !!c.lineBreakAfter,
  }));
  return {
    chars,
    viewBox: data?.viewBox ? Array.from(data.viewBox as number[]) : undefined,
    pageLabel,
  };
}

/**
 * The characters of every page of a PDF. Opens it in a background reader
 * tab, closed afterwards, unless it is open already.
 */
export async function readPages(attachment: Zotero.Item): Promise<PdfPage[]> {
  let [reader] = readersFor(attachment.id);
  const opened = !reader;
  if (opened) {
    reader = await Zotero.Reader.open(attachment.id, undefined, {
      openInBackground: true,
    });
    // An unloaded tab for the PDF gets selected instead of a new one.
    reader ??= readersFor(attachment.id)[0];
    if (!reader) throw new Error("Could not open the PDF.");
  }
  try {
    const { doc, content } = await pdfDocumentOf(reader);
    let labels: string[] | null = null;
    try {
      labels = await doc.getPageLabels();
    } catch {
      // No page labels: page numbers are used.
    }
    const pages: PdfPage[] = [];
    for (let pageIndex = 0; pageIndex < doc.numPages; pageIndex++) {
      const data = await doc.getPageData(
        Components.utils.cloneInto({ pageIndex }, content),
      );
      pages.push(plainPage(data, labels?.[pageIndex] || String(pageIndex + 1)));
    }
    return pages;
  } finally {
    if (opened && reader.tabID) {
      Zotero.getMainWindow()?.Zotero_Tabs.close(reader.tabID);
    }
  }
}

// ---------------------------------------------------------------------------
// The transfer
// ---------------------------------------------------------------------------

function sameAnnotation(a: any, b: any) {
  return (
    a.type === b.type &&
    a.position?.pageIndex === b.position?.pageIndex &&
    normalizeText(a.text ?? "") === normalizeText(b.text ?? "") &&
    (a.comment ?? "") === (b.comment ?? "")
  );
}

/**
 * Copy the annotations of `from` to `to`, another PDF of the same item.
 * Running it again copies nothing twice. `from` is left as it is.
 */
export async function transferAnnotations(
  from: Zotero.Item,
  to: Zotero.Item,
): Promise<TransferResult> {
  const result: TransferResult = { copied: 0, present: 0, notFound: [] };
  const sources = annotationsOf(from);
  if (!sources.length) return result;

  const newPages = await readPages(to);
  const newIndex = indexDocument(newPages);
  const needsOld = sources.some((a) => !TEXT_TYPES.includes(a.annotationType));
  const oldPages = needsOld ? await readPages(from) : [];
  const oldIndex = indexDocument(oldPages);
  const existing = annotationsOf(to).map((a) => annotationJSON(a));

  let images = false;
  for (const source of sources) {
    const json = annotationJSON(source);
    const old = json.position as Position;
    const placed = TEXT_TYPES.includes(json.type)
      ? textPosition(newIndex, newPages, json.text ?? "", old)
      : anchoredPosition(oldIndex, oldPages, newIndex, newPages, old);
    if (!placed) {
      result.notFound.push(source);
      continue;
    }
    const copy = {
      ...json,
      key: newKey(),
      isExternal: false,
      position: placed.position,
      sortIndex: placed.sortIndex,
      pageLabel: placed.pageLabel ?? json.pageLabel,
    };
    if (existing.some((e) => sameAnnotation(e, copy))) {
      result.present++;
      continue;
    }
    delete copy.libraryID;
    delete copy.dateModified;
    delete copy.readOnly;
    await Zotero.Annotations.saveFromJSON(to, copy);
    existing.push(copy);
    result.copied++;
    if (["image", "ink"].includes(json.type)) images = true;
  }
  if (images) {
    // Image and ink annotations show a picture of the page under them.
    try {
      await Zotero.PDFWorker.renderAttachmentAnnotations(to.id);
    } catch (e) {
      log(`Could not render the image annotations of item ${to.id}`, e);
    }
  }
  log(
    `Annotations ${from.id} → ${to.id}: ${result.copied} copied, ` +
      `${result.present} already there, ${result.notFound.length} not found`,
  );
  return result;
}

/** One line for the user about a transfer. */
export function describeTransfer(result: TransferResult) {
  const total = result.copied + result.present + result.notFound.length;
  if (!total) return "The previous PDF has no annotations.";
  const parts = [
    `${result.copied} of ${total} annotations copied to the new PDF`,
  ];
  if (result.present) parts.push(`${result.present} were already there`);
  if (result.notFound.length) {
    parts.push(
      `${result.notFound.length} not found in its text stay only on the previous PDF`,
    );
  }
  return `${parts.join("; ")}.`;
}

// ---------------------------------------------------------------------------
// The "transfer annotations to the newest PDF" command
// ---------------------------------------------------------------------------

/** Copy the annotations of `sources` to `target`, all PDFs of one item. */
export interface TransferPlan {
  target: Zotero.Item;
  sources: Zotero.Item[];
}

/**
 * What the command does for a selection. Two or more PDFs of one item,
 * selected: the newest one receives the others' annotations. Otherwise,
 * for each selected item (or the item of a selected attachment) with two
 * or more PDFs: the newest PDF receives the annotations of the older ones.
 * "Newest" is the one added to Zotero last.
 */
export function transferPlans(selection: Zotero.Item[]): TransferPlan[] {
  const pdfs = selection.filter((i) => i.isPDFAttachment() && !i.deleted);
  if (
    pdfs.length >= 2 &&
    pdfs.length === selection.length &&
    new Set(pdfs.map((p) => p.parentID)).size === 1 &&
    pdfs[0].parentID
  ) {
    const sorted = itemPDFs(pdfs[0].parentItem!).filter((p) =>
      pdfs.includes(p),
    );
    return [{ target: sorted.at(-1)!, sources: sorted.slice(0, -1) }];
  }
  const parents = new Map<number, Zotero.Item>();
  for (const item of selection) {
    const parent = item.isRegularItem() ? item : item.parentItem;
    if (parent?.isRegularItem() && !parent.deleted)
      parents.set(parent.id, parent);
  }
  const plans: TransferPlan[] = [];
  for (const parent of parents.values()) {
    const all = itemPDFs(parent);
    if (all.length < 2) continue;
    plans.push({ target: all.at(-1)!, sources: all.slice(0, -1) });
  }
  return plans;
}

const MENU_ID = `${config.addonRef}-transfer-annotations`;
const MENU_ICON = `chrome://${config.addonRef}/content/icons/pinakes-menu.svg`;
const MENU_DARK_ICON = `chrome://${config.addonRef}/content/icons/pinakes-menu-dark.svg`;

export function registerTransferMenu() {
  Zotero.MenuManager.registerMenu({
    menuID: MENU_ID,
    pluginID: config.addonID,
    target: "main/library/item",
    menus: [
      {
        menuType: "menuitem",
        l10nID: "pinakes-transfer-annotations",
        icon: MENU_ICON,
        darkIcon: MENU_DARK_ICON,
        onShowing: (_event, context) => {
          context.setVisible(transferPlans(context.items ?? []).length > 0);
        },
        onCommand: (_event, context) => {
          const plans = transferPlans(context.items ?? []);
          if (plans.length) void runTransfers(plans);
        },
      },
    ],
  });
}

export function unregisterTransferMenu() {
  Zotero.MenuManager.unregisterMenu(MENU_ID);
}

function fileName(attachment: Zotero.Item) {
  return attachment.attachmentFilename || attachment.getDisplayTitle();
}

/** Run the plans, showing progress, then say what was copied. */
export async function runTransfers(plans: TransferPlan[]) {
  const progress = new Zotero.ProgressWindow({ closeOnClick: false });
  progress.changeHeadline(`${config.addonName}: transferring annotations`);
  progress.show();
  const lines: string[] = [];
  for (const { target, sources } of plans) {
    const title = target.parentItem?.getDisplayTitle() ?? fileName(target);
    const line = new progress.ItemProgress(
      "attachmentPDF",
      `${title} → ${fileName(target)}`,
    );
    const library = Zotero.Libraries.get(target.libraryID);
    const messages: string[] = [];
    try {
      if (library && !library.editable) {
        throw new Error(`"${library.name}" is read-only.`);
      }
      for (const source of sources) {
        if (!annotationsOf(source).length) continue;
        const result = await transferAnnotations(source, target);
        messages.push(`From ${fileName(source)}: ${describeTransfer(result)}`);
      }
      line.setProgress(100);
    } catch (e) {
      log(`Annotation transfer failed for item ${target.id}`, e);
      line.setError();
      messages.push(`Failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    lines.push(
      `${title} → ${fileName(target)}\n` +
        (messages.length
          ? messages.join("\n")
          : "The older PDFs have no annotations."),
    );
  }
  progress.startCloseTimer(3000);
  Services.prompt.alert(
    Zotero.getMainWindow() as any,
    config.addonName,
    lines.join("\n\n"),
  );
}
