import argparse
import json
import os
import re
from calendar import month_name
from datetime import date
from decimal import Decimal
from io import BytesIO
from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas


PRIVATE = Path(__file__).resolve().parents[2] / ".operations"
LEFT, RIGHT = 44, A4[0] - 44
INK, GRAY, LINE, BLUE = "#14181D", "#525C68", "#CBD0D5", "#1449B8"


class InvoiceError(ValueError):
    pass


def field(value):
    if not isinstance(value, str) or not value.strip() or not value.isprintable():
        raise InvoiceError("Each text field must be a nonempty, printable line.")
    return value


def lines(values, limit):
    if not isinstance(values, list) or not 1 <= len(values) <= limit:
        raise InvoiceError(f"Expected between 1 and {limit} entries.")
    return [field(value) for value in values]


def dollars(value):
    if not re.fullmatch(r"[0-9]{1,9}(?:\.[0-9]{1,2})?", field(value)):
        raise InvoiceError("Use nonnegative USD strings with at most two decimal places.")
    return Decimal(value)


def render(data):
    number = field(data["invoiceNumber"])
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", number):
        raise InvoiceError("Start the invoice number with a letter or digit. Only hyphens and underscores may separate them.")
    try:
        issued = date.fromisoformat(field(data["issueDate"]))
    except ValueError:
        raise InvoiceError("Supply the issue date in YYYY-MM-DD format.") from None
    orders = lines(data["orderNumbers"], 6)
    shipping = dollars(data["shipping"])
    items = data["items"]
    if not isinstance(items, list) or not 1 <= len(items) <= 6:
        raise InvoiceError("The one-page layout fits one to six line items.")

    for name, family, index in [
        ("Reg", "HelveticaNeue", 0), ("Med", "HelveticaNeue", 10), ("Bold", "HelveticaNeue", 1),
        ("Mark", "Avenir Next", 8), ("Mono", "Menlo", 0),
    ]:
        pdfmetrics.registerFont(TTFont(name, f"/System/Library/Fonts/{family}.ttc", subfontIndex=index))

    output = BytesIO()
    pdf = canvas.Canvas(output, pagesize=A4, pageCompression=1)
    pdf.setTitle(f"Commercial invoice {number} | mons.shop")
    pdf.setAuthor("mons.shop")
    pdf.setCreator("mons.shop")
    pdf.setSubject("Commercial invoice for orders " + " and ".join(orders))

    def text(x, top, value, size, font="Reg", color=INK, align="left", spacing=0, width=None):
        face = pdfmetrics.getFont(font).face
        if any(ord(char) not in face.charToGlyph for char in value):
            raise InvoiceError(f"Unsupported character on the line at {top:g} pt.")
        length = pdfmetrics.stringWidth(value, font, size) + (len(value) - 1) * spacing
        if width and length > width:
            raise InvoiceError(f"Text exceeds its column at {top:g} pt. Shorten it or split the address.")
        start = x - {"left": 0, "center": length / 2, "right": length}[align]
        obj = pdf.beginText(start, A4[1] - top)
        obj.setFillColor(HexColor(color))
        obj.setFont(font, size)
        obj.setCharSpace(spacing)
        obj.textOut(value)
        obj.setCharSpace(0)
        pdf.drawText(obj)

    def rule(top, start=LEFT, color=LINE, weight=0.65):
        pdf.setStrokeColor(HexColor(color))
        pdf.setLineWidth(weight)
        pdf.line(start, A4[1] - top, RIGHT, A4[1] - top)

    def label(x, y, value, align="left", color=GRAY):
        text(x, y, value.upper(), 8.5, "Bold", color, align, 0.82)

    def address(x, title, name, rows):
        label(x, 203, title, color=BLUE)
        text(x, 229, name, 14, "Bold", spacing=-0.2, width=240)
        for i, row in enumerate(lines(rows, 5)):
            text(x, 249 + 16 * i, row, 11.5, width=240)

    text(LEFT, 70, "Commercial invoice", 29, "Bold", spacing=-0.96)
    text(RIGHT, 69, "mons.shop", 21, "Mark", BLUE, "right", -0.79)
    rule(93, color=INK, weight=1.6)
    label(LEFT, 119, "Invoice number")
    label(257, 119, "Date of issue")
    label(RIGHT, 119, "Currency", "right")
    text(LEFT, 141, number, 11.8, "Med", width=195)
    text(257, 141, f"{issued.day} {month_name[issued.month]} {issued.year}", 11.8, "Med")
    text(RIGHT, 141, "USD", 11.8, "Med", align="right")
    rule(163)
    address(LEFT, "Exporter", "mons.shop", data["exporterAddress"])
    address(310, "Recipient", field(data["recipientName"]), data["recipientAddress"])
    rule(339, color=INK, weight=1.1)
    label(LEFT, 362, "Item description")
    label(322, 362, "Qty", "center")
    label(437, 362, "Unit price", "right")
    label(RIGHT, 362, "Amount", "right")
    rule(375)

    subtotal = Decimal(0)
    height = min(46, 144 / len(items))
    bottom = 375
    for i, item in enumerate(items):
        quantity = item["quantity"]
        if type(quantity) is not int or quantity < 1:
            raise InvoiceError("Quantities must be positive integers.")
        price = dollars(item["unitPrice"])
        amount = price * quantity
        subtotal += amount
        y = bottom + height / 2 + (6 if height == 46 else 4)
        text(LEFT, y, field(item["description"]), 12, "Med", width=245)
        text(322, y, str(quantity), 12, align="center", width=40)
        text(437, y, f"${price:.2f}", 12, align="right", width=84)
        text(RIGHT, y, f"${amount:.2f}", 12, "Med", align="right", width=100)
        bottom += height
        if i + 1 < len(items):
            rule(bottom)
    rule(bottom, color=INK, weight=1.1)
    for offset, title, value in [(31, "Goods subtotal", subtotal), (57, "Shipping", shipping)]:
        text(303, bottom + offset, title, 11.5, "Reg", GRAY)
        text(RIGHT, bottom + offset, f"${value:.2f}", 11.5, "Med", align="right")
    rule(bottom + 78, 303, INK, 1)
    text(303, bottom + 110, "Total (USD)", 15, "Bold")
    text(RIGHT, bottom + 110, f"${subtotal + shipping:.2f}", 21, "Bold", BLUE, "right", -0.38, width=150)

    rule(650)
    label(LEFT, 679, "Order number" if len(orders) == 1 else "Order numbers")
    label(310, 679, "Tracking number")
    for i in range(0, len(orders), 2):
        text(LEFT, 703 + 16 * (i // 2), " / ".join(orders[i:i + 2]), 11, "Mono", width=245)
    text(310, 703, field(data["trackingNumber"]), 11, "Mono", width=240)
    rule(758)
    text(LEFT, 780, "mons.shop", 10, "Bold", GRAY)
    text(RIGHT, 780, "Page 1 of 1", 9, "Reg", GRAY, "right")
    pdf.showPage()
    pdf.save()
    return output.getvalue()


def main():
    parser = argparse.ArgumentParser(description="Render one private mons.shop commercial invoice.")
    parser.add_argument("--input", type=Path, required=True, help="JSON file under .operations/")
    args = parser.parse_args()
    os.umask(0o077)
    destination = PRIVATE / "output" / "pdf"
    source = args.input.resolve()
    if destination.resolve() != destination or not source.is_relative_to(PRIVATE) or not source.is_file():
        parser.error("Use a private input file and output directory under .operations/.")
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
        document = render(data)
        destination.mkdir(parents=True, exist_ok=True)
        path = destination / f"mons-shop-invoice-{data['invoiceNumber']}.pdf"
        with path.open("xb") as file:
            file.write(document)
    except InvoiceError as error:
        parser.error(str(error))
    except KeyError as error:
        parser.error(f"Missing field {error.args[0]}.")
    except FileExistsError:
        parser.error("Invoice already exists. No file was replaced.")
    except (TypeError, ValueError, OSError):
        parser.error("Check the private JSON and file permissions. See scripts/invoice/README.md.")
    print(path)


if __name__ == "__main__":
    main()
