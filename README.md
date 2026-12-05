# Inkmark

**See every note you wrote in your GoodNotes PDFs.**

Open a PDF exported from GoodNotes and Inkmark finds your handwriting, highlights and comments. It draws a numbered box around each one and lists them all in a side panel, like the comments list in Adobe Acrobat. Jump to any note, search it, tag it, review it and export it.

**Open it:** https://nickolasnielsen23.github.io/inkmark/

Everything runs in your browser. Your PDFs are never uploaded anywhere. They are stored only in that browser on that device.

---

## Exporting from GoodNotes

In GoodNotes: **Share → Export → PDF**, then choose one of these:

| Export option | What Inkmark gets | Best for |
| --- | --- | --- |
| **Editable** | Each stroke, highlight and text box is a separate PDF annotation, so notes are found exactly. GoodNotes outlines are kept as bookmarks. | Most accurate note boxes |
| **Flattened** with **Handwriting recognition** on | Ink is drawn into the page. GoodNotes adds invisible text of what you wrote, which Inkmark attaches to each note and makes searchable. | Searching your handwriting |

Both work. If you can, export both ways and open both. Notes exported from GoodNotes on Windows or Android are images, so use **Colored ink** detection for those (see below).

## What it does

**Find notes (like Acrobat's comments list)**
- A numbered box around every handwritten note, highlight, text box and sticky note.
- A notes list with filters by type, pen color, starred, reviewed or hidden. Sort by page, color, type or recently edited.
- A strip down the side of the page view that shows where the notes are in the document. Click a mark to jump to it.
- <kbd>N</kbd> / <kbd>P</kbd> jump to the next or previous note. The page scrolls to it and the box flashes.
- Mark as reviewed (✓), star (★), hide things that aren't notes, or draw your own box with **Mark area** (<kbd>M</kbd>).

**Smart outline (better than GoodNotes' outline)**
- Combines the PDF's bookmarks, the headings printed on the pages, and sections you add yourself.
- Every note is filed under the section it belongs to, with a count and color dots for each section.
- Rename sections, add your own anywhere, and choose what the outline shows.

**Read your handwriting**
- **GoodNotes recognition:** with a Flattened export that has Handwriting recognition on, the text GoodNotes recognized is attached to each note and is searchable.
- **On-device AI (optional):** the **Read** button on a note, or **Read all handwriting** in settings, runs a handwriting-recognition model ([TrOCR](https://huggingface.co/Xenova/trocr-small-handwritten)) in your browser. The first time, it downloads about 63 MB, which is then cached. It reads written words well. It does not read diagrams, arrows, circles or math symbols.

**Review and look back**
- **Review mode** (<kbd>R</kbd>): go through your notes one at a time, like flashcards, with the whole page available for context. Add your own explanation and tags as you go.
- **Search** the printed text, your handwriting, and your own notes and tags. Search one PDF or all of them.
- **Library:** keep many notebooks. Starred notes and tags are collected across all of them.
- **Hide ink** (for Editable exports) shows the page underneath your writing.
- Dark pages for night reading.

**Export**
- **Summary:** a printable page with each PDF page and its numbered boxes next to a list of the notes. Print it or save it as a PDF.
- **Markdown**, **CSV** (spreadsheet), or a **ZIP** with an image of every note.
- **Backup / restore** your tags, notes and outline as a JSON file.

## How notes are found

The settings button (sliders icon) chooses how notes are found:

- **Automatic:** saved annotations if the PDF has them, otherwise ink drawn into the page.
- **Saved annotations:** GoodNotes Editable exports, and PDFs marked up in Acrobat, Preview, Notability and similar apps.
- **Ink drawn into the page:** GoodNotes Flattened exports. GoodNotes draws the original page (or notebook template) as one layer and your ink on top of it. Inkmark reads only the ink layer.
- **Colored ink (pixels):** for scans or image-only exports. Finds anything written in color. Black ink on a black-text page isn't found this way.
- **Compare with the original PDF:** pick the PDF you imported into GoodNotes, and anything that changed counts as a note.

**Group strokes** (Tight / Normal / Loose) controls how close together strokes must be to count as one note.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| <kbd>N</kbd> / <kbd>P</kbd> | Next / previous note |
| <kbd>J</kbd> / <kbd>K</kbd> | Next / previous page |
| <kbd>S</kbd> | Star the selected note |
| <kbd>X</kbd> | Mark the selected note reviewed |
| <kbd>E</kbd> / <kbd>T</kbd> | Add a note / tag to the selected note |
| <kbd>R</kbd> | Review mode |
| <kbd>M</kbd> | Mark an area |
| <kbd>B</kbd> / <kbd>I</kbd> / <kbd>D</kbd> | Boxes / hide ink / dark pages |
| <kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd> | Zoom in / out / fit width |
| <kbd>/</kbd> | Filter the notes list |
| <kbd>⌘F</kbd> / <kbd>Ctrl+F</kbd> | Search |
| <kbd>[</kbd> / <kbd>]</kbd> | Show or hide the side panels |
| <kbd>?</kbd> | Help |

## Privacy

- PDFs are opened and stored with your browser's own storage (IndexedDB) on your device. Nothing is uploaded.
- The PDF reader ([PDF.js](https://mozilla.github.io/pdf.js/)) loads from cdn.jsdelivr.net.
- The optional handwriting model loads from cdn.jsdelivr.net and huggingface.co, only when you ask it to read. Your pages stay on the device.
- Clearing your browser's site data deletes your library. Use **Library → Backup** to keep your tags and notes.

## Running it yourself

This is a static site with no build step. Serve the folder with any web server:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. A web server is needed because ES modules don't load from `file://`.

The sample PDFs in `samples/` are made by `tools/make-samples.mjs`, which imitates GoodNotes' Editable and Flattened exports. To regenerate them (on a Mac, because it uses the Bradley Hand font for the "handwriting"):

```bash
cd tools && npm install && node make-samples.mjs
```
