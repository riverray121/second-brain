# Mail

Files attachments worth keeping from Gmail into the vault, where intake reads them like any other document. Read-only (`gmail.readonly`).

- Job `mail.gmail`, every 30 minutes when the three `GMAIL_*` secrets are set. The first run looks back 400 days (at most 150 messages); later runs look back 7 days. A message already taken (raw source `mail.gmail`, keyed by message id) is skipped.
- Query: messages with a PDF, CSV, OFX/QFX, XLSX, or image attachment whose text mentions statements, receipts, invoices, bills, tax forms, lab results, reports, policies, leases, contracts, warranties, or prescriptions, in English or Chinese. Sent mail, promotions, social, and recruiting mail (ATS senders, application and interview subjects) are excluded.
- Kept attachments: those types up to 30 MB; images under 40 KB (logos, signatures) are skipped.
- Each document's note records the sender, subject, and date.
- Tools: `mail_sync` (run now), `mail_import(query, max)` (file the attachments of any Gmail search).
