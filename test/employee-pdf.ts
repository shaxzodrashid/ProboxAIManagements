export function pdf(title = "Fixture PDF") {
  const text = "BT /F1 14 Tf 30 80 Td (" + title + ") Tj ET";
  let data = "%PDF-1.4\n";
  const offsets = [];
  for (const body of [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]) {
    offsets.push(data.length);
    data += offsets.length + " 0 obj\n" + body + "\nendobj\n";
  }
  const start = data.length;
  data +=
    "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map((n) => String(n).padStart(10, "0") + " 00000 n \n").join("");
  return Buffer.from(
    data +
      "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      start +
      "\n%%EOF\n",
  );
}
