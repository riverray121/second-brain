# Photos

Files food and document photos from the owner's photo library with nothing sent by hand. Photos taken on the iPhone reach this Mac through iCloud Photos.

## How it works

- `helper.swift`, compiled on first use into `data/cache/bin/photos-helper` (and again when the source changes), reads the library through PhotoKit and classifies images with Vision, on this Mac. The Photos app is never opened, so nothing appears on the shared screen.
- Job `photos.scan`, every 30 minutes: assets created after the watermark (kv `photos.watermark`, unix seconds; the first run looks back 3 days), oldest first, at most 60 per run. Screenshots and videos are skipped. Each asset is exported as a JPEG (longest side 2048), classified, and:
  - food (Vision `food`, or a dish label such as `soup`, `sushi`, `meat`, at confidence 0.35 or more) or a paper document (`document`, `receipt`, `printed_page`, `handwriting`, `newspaper` at 0.3 or more, with at least 60 characters of recognized text, and not scored as a `screenshot`, `sign`, or `map`) is ingested with origin `photos` and a note giving the local time taken and the label, so intake's classifier routes it (`meal_photo`, `receipt`, `id_document`, ...);
  - every other photo's export is deleted.
- Every asset looked at is a raw record (source `photos.library`, kind `asset`, keyed by PhotoKit local identifier) with its filed kind, top labels, or the error that made it unreadable, so nothing is looked at twice. An unreadable asset (a failed iCloud download) is recorded and skipped.
- The watermark moves past everything looked at, so a run capped at 60 continues where it stopped.

## Tools

- `photos_scan`: run the scan now.
- `photos_import(from, to, label?)`: file food or document photos taken between two local dates, at most 60 per call; call again for the rest.

## Owner steps

- Keep iCloud Photos on for the host Mac's Photos library.
- The first scan from the worker asks on the host Mac's screen for "node" to access Photos: click Allow (or Allow Full Access).
