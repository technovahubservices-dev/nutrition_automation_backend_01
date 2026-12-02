const { fromBufferPromise, parseExtraFields } = require("yauzl");
const XLSX = require("xlsx");
const { parseNutritionSpreadsheet } = require("./excelParser");
const { parseNutritionPdf } = require("./pdfParser");
const {
  NutritionPlanLimitError,
  MAX_WORKBOOK_BYTES,
  MAX_WORKBOOK_ENTRIES
} = require("./nutritionPlanLimits");

async function isExcelWorkbook(buffer) {
  if (buffer.readUInt32LE(0) !== 0x04034b50) return false;

  const zip = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true });
  try {
    if (zip.entryCount > MAX_WORKBOOK_ENTRIES) throw new NutritionPlanLimitError();
    if (zip.comment.includes("PK\x05\x06")) return false;

    let bytes = 0;
    let contentTypes = "";
    const entries = new Set();
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) return false;
      entries.add(entry.fileName);
      bytes += entry.uncompressedSize;
      if (bytes > MAX_WORKBOOK_BYTES) throw new NutritionPlanLimitError();
      if (entry.fileName.endsWith("/") && entry.uncompressedSize !== 0) return false;

      // SheetJS also reads local headers, so reject any size or filename disagreement.
      const local = await zip.readLocalFileHeaderPromise(entry, {});
      const hasDescriptor = (entry.generalPurposeBitFlag & 8) !== 0;
      if (!local.fileName.equals(entry.fileNameRaw)
          || local.generalPurposeBitFlag !== entry.generalPurposeBitFlag
          || local.compressionMethod !== entry.compressionMethod
          || entry.extraFields.some(field => field.id === 1)
          || parseExtraFields(local.extraField).some(field => field.id === 1)
          || (local.compressedSize !== entry.compressedSize && !(hasDescriptor && local.compressedSize === 0))
          || (local.uncompressedSize !== entry.uncompressedSize && !(hasDescriptor && local.uncompressedSize === 0))) {
        return false;
      }

      const stream = await zip.openReadStreamPromise(entry);
      for await (const chunk of stream) {
        // Drain and validate actual size before handing the archive to SheetJS.
        if (entry.fileName === "[Content_Types].xml") {
          if (entry.uncompressedSize > 256 * 1024) throw new NutritionPlanLimitError();
          contentTypes += chunk.toString("utf8");
        }
      }
    }

    return entries.has("xl/workbook.xml")
      && /ContentType\s*=\s*["']application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet\.main\+xml["']/.test(contentTypes);
  } finally {
    zip.close();
  }
}

function startsWithBiff(buffer) {
  if (!buffer || buffer.length < 8) return false;
  return [0x0009, 0x0209, 0x0409, 0x0809].includes(buffer.readUInt16LE(0))
    && buffer.readUInt16LE(2) >= 4 && buffer.readUInt16LE(2) <= buffer.length - 4;
}

function isLegacyWorkbook(buffer) {
  if (startsWithBiff(buffer)) return true;
  if (!buffer.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) return false;
  const container = XLSX.CFB.read(buffer, { type: "buffer" });
  const workbook = XLSX.CFB.find(container, "/Workbook") || XLSX.CFB.find(container, "/Book");
  return startsWithBiff(workbook?.content);
}

function readCsv(buffer) {
  let text;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = new TextDecoder("utf-16le", { fatal: true }).decode(buffer);
  } else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    text = new TextDecoder("utf-16be", { fatal: true }).decode(buffer);
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      text = new TextDecoder("windows-1252").decode(buffer);
    }
  }

  // CSV has no magic bytes. Require delimited text and validate its plan headers during parsing.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || /^[\s]*</.test(text) || !/[,;\t]/.test(text)) return null;
  return text;
}

const mismatch = { status: 415, message: "File contents do not match the selected file format." };

async function parseUpload({ file, extension }) {
  const buffer = file;
  if (buffer.length < 4) return mismatch;

  let input = buffer;
  let matches;
  switch (extension) {
    case ".xlsx": matches = await isExcelWorkbook(buffer); break;
    case ".xls": matches = isLegacyWorkbook(buffer); break;
    case ".csv": input = readCsv(buffer); matches = input !== null; break;
    case ".pdf": matches = /^%PDF-\d\.\d/.test(buffer.toString("ascii", 0, 8)); break;
  }
  if (!matches) return mismatch;

  const preview = extension === ".pdf"
    ? await parseNutritionPdf(buffer)
    : parseNutritionSpreadsheet(input, { csv: extension === ".csv" });
  return { preview };
}

process.once("message", async input => {
  let result;
  try {
    result = await parseUpload(input);
  } catch (error) {
    result = error instanceof NutritionPlanLimitError
      ? { status: 413, message: "Nutrition plan exceeds the parsing limits." }
      : { status: 422, message: "Could not read the nutrition plan. Check the file and its schedule entries." };
  }
  process.send(result);
});
