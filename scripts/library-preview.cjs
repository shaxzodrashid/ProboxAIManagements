// Child process for untrusted thumbnails. Input and output use pipes only.
const sharp = require("sharp");
const chunks = [];
let size = 0;
process.stdin.on("data", (chunk) => {
  size += chunk.length;
  if (size > 64 * 1024 * 1024) process.exit(2);
  chunks.push(chunk);
});
process.stdin.on("end", async () => {
  const b = Buffer.concat(chunks);
  const raster =
    b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    b.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ||
    (b.toString("ascii", 0, 4) === "RIFF" &&
      b.toString("ascii", 8, 12) === "WEBP");
  if (!raster) {
    process.exitCode = 2;
    return;
  }
  try {
    sharp.cache(false);
    sharp.concurrency(1);
    const png = await sharp(b, {
      limitInputPixels: 16777216,
      failOn: "error",
      animated: false,
    })
      .rotate()
      .resize({
        width: 640,
        height: 640,
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer();
    process.stdout.write(png);
  } catch {
    process.exitCode = 2;
  }
});
