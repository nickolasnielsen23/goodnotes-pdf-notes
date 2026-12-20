# GoodNotes PDF notes

https://nickolasnielsen23.github.io/goodnotes-pdf-notes/

![The sample GoodNotes export open, with numbered boxes on each note and the list of notes beside it](docs/screenshot.png)

Shows where the handwriting, highlights and comments are in a PDF exported from GoodNotes, with a list of all of them, similar to Acrobat's comments pane.

## Exporting from GoodNotes

Share → Export → PDF.

- **Editable**: exact note boxes. Keeps the GoodNotes outline.
- **Flattened** with **Handwriting recognition** on: handwriting is searchable.

## Features

- Numbered box on each note, and a list you can filter by type, color, starred or reviewed
- Outline from bookmarks, page headings and your own sections, with notes under each
- Handwriting to text from GoodNotes recognition, or an optional in-browser model (63 MB download)
- Review mode, search across PDFs, tags and stars
- Export a printable summary, Markdown, CSV or a ZIP of note images

Press <kbd>?</kbd> for keyboard shortcuts.

## Privacy

PDFs are stored in your browser and never uploaded. PDF.js loads from cdn.jsdelivr.net. The handwriting model, if you use it, loads from cdn.jsdelivr.net and huggingface.co.

## Running locally

```bash
python3 -m http.server 8000
```

To regenerate the sample PDFs (macOS, uses the Bradley Hand font):

```bash
cd tools && npm install && node make-samples.mjs
```
