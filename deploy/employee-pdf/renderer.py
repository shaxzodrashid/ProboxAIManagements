"""Render one private report. Input is text on stdin, never a filename or markup."""

import json
import sys
from html import escape
from io import BytesIO
from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, SimpleDocTemplate
from reportlab.platypus.doctemplate import LayoutError


class InvalidReport(ValueError):
    pass


def fonts():
    system = Path("/usr/share/fonts/truetype/dejavu")
    bundled = Path(__file__).resolve().parents[2] / "node_modules/pdfjs-dist/standard_fonts"
    paths = [system / f"DejaVuSans{suffix}.ttf" for suffix in ("", "-Bold")]
    if not all(path.is_file() for path in paths):
        paths = [bundled / f"LiberationSans-{style}.ttf" for style in ("Regular", "Bold")]
    for name, path in zip(("Body", "Heading"), paths):
        font = TTFont(name, str(path))
        # The bundled subset lacks the two Uzbek modifier letters. Reuse the
        # matching quote outlines while keeping the original text in ToUnicode.
        face = font.face
        for letter, quote in (("ʻ", "‘"), ("ʼ", "’")):
            if ord(letter) not in face.charToGlyph:
                face.charToGlyph[ord(letter)] = face.charToGlyph[ord(quote)]
                face.charWidths[ord(letter)] = face.charWidths[ord(quote)]
        pdfmetrics.registerFont(font)


def decorate(canvas, doc):
    if doc.page > 80:
        raise InvalidReport()
    left, right = 54, A4[0] - 54
    canvas.saveState()
    canvas.setStrokeColor(HexColor("#11766E"))
    canvas.setLineWidth(2)
    canvas.line(left, A4[1] - 44, right, A4[1] - 44)
    canvas.setStrokeColor(HexColor("#D3E0E3"))
    canvas.setLineWidth(0.6)
    canvas.line(left, 46, right, 46)
    canvas.setFont("Body", 9)
    canvas.setFillColor(HexColor("#526874"))
    canvas.drawRightString(right, 28, str(doc.page))
    canvas.restoreState()


def render(name, body):
    fonts()
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    if not lines or len(lines) > 3000:
        raise InvalidReport()
    title = lines.pop(0)[2:].strip() if lines[0].startswith("# ") else name[:-4].replace("_", " ")
    styles = {
        "title": ParagraphStyle("Title", fontName="Heading", fontSize=24, leading=30,
                                textColor=HexColor("#163346"), spaceAfter=14),
        "section": ParagraphStyle("Section", fontName="Heading", fontSize=15, leading=20,
                                  textColor=HexColor("#096C66"), spaceBefore=12, spaceAfter=6),
        "body": ParagraphStyle("Body", fontName="Body", fontSize=11, leading=16,
                               textColor=HexColor("#263F4D"), spaceAfter=7, allowOrphans=0),
    }
    styles["item"] = ParagraphStyle("Item", parent=styles["body"], leftIndent=16,
                                    bulletFontName="Body", bulletFontSize=10, spaceAfter=4)
    story = []

    def add(text, kind):
        style = styles[kind]
        glyphs = pdfmetrics.getFont(style.fontName).face.charToGlyph
        text = text.replace("\t", "    ")
        if not text or any(ord(c) not in glyphs for c in text):
            raise InvalidReport()
        # Every character of untrusted text is escaped. Never accept HTML,
        # image sources, paths, links or other ReportLab tags from the model.
        p = Paragraph(escape(text, quote=False), style, bulletText="•" if kind == "item" else None)
        if story and story[-1].style == styles["section"] and kind != "section":
            story[-1].keepWithNext = True
        story.append(p)

    add(title, "title")
    for line in lines:
        if line.startswith(("# ", "## ", "### ")):
            add(line.split(" ", 1)[1].strip(), "section")
        elif line.startswith(("- ", "* ", "• ")):
            add(line[2:].strip(), "item")
        else:
            add(line, "body")
    stream = BytesIO()
    doc = SimpleDocTemplate(stream, pagesize=A4, title=title, author="",
                            topMargin=56, bottomMargin=55, leftMargin=48, rightMargin=48,
                            pageCompression=1, invariant=1)
    doc.build(story, onFirstPage=decorate, onLaterPages=decorate)
    return stream.getvalue()


if __name__ == "__main__":
    data = json.loads(sys.stdin.buffer.read())
    try:
        sys.stdout.buffer.write(render(data["name"], data["body"]))
    except (InvalidReport, LayoutError):
        sys.exit(65)
