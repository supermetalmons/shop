# Commercial invoice template

Render only on an explicit request. This local command creates a single A4
PDF in USD. It has no connection to checkout, shipping, email or a scheduler.

## Setup

Use macOS with Helvetica Neue, Avenir Next and Menlo in `/System/Library/Fonts`.
Use Python 3.11 or newer for the latest ReportLab and Pillow. The requirements
file also pins compatible releases for Python 3.9 and 3.10.
Set up the local Python environment once per checkout, or after clearing it.

```sh
python3 -m venv .cache/invoice-venv
.cache/invoice-venv/bin/python -m pip install -r scripts/invoice/requirements.txt
```

## Render on request

Create a fresh JSON file under `.operations/invoices/` with private permissions
(`umask 077`). Keep the exporter address, customer details, orders and all
rendered files out of Git. Supply both addresses every time. Use confirmed
descriptions and values for the shipment.

Copy this blank structure into the private file and replace the placeholders.

```json
{
  "invoiceNumber": "",
  "issueDate": "YYYY-MM-DD",
  "exporterAddress": ["", "", ""],
  "recipientName": "",
  "recipientAddress": ["", "", ""],
  "items": [
    { "description": "", "quantity": 1, "unitPrice": "" }
  ],
  "shipping": "",
  "orderNumbers": [""],
  "trackingNumber": ""
}
```

Use a unique invoice number made of letters, digits, hyphens and underscores.
Keep identifiers and USD amounts as strings, without currency symbols. Use
positive integer quantities. The layout fits up to five lines per address,
six items and six order numbers. The renderer calculates line amounts,
subtotal and total, and rejects text that exceeds its column.

```sh
npm run render:invoice -- --input .operations/invoices/request.json
```

The result is `.operations/output/pdf/mons-shop-invoice-<invoiceNumber>.pdf`.
The command refuses to replace an existing file. Review the PDF locally
before sharing. Keep the private input with the PDF if it needs to be reproduced.
