import { BadRequestException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import * as AdmZip from 'adm-zip';
import { fileTypeFromBuffer } from 'file-type';

export const MAX_ASSIGNMENT_UPLOAD_BYTES = 20 * 1024 * 1024;

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * Explicit allowlist of accepted submission file types (issue #1597).
 * Keyed by the canonical extension; values are the MIME types that may be
 * reported by the client and/or detected from the file's magic bytes.
 */
const ALLOWED_FILE_TYPES: Record<string, { mimes: string[]; detectedMimes: string[] }> = {
  '.pdf': { mimes: ['application/pdf'], detectedMimes: ['application/pdf'] },
  '.docx': { mimes: [DOCX_MIME], detectedMimes: ['application/zip', DOCX_MIME] },
  '.zip': { mimes: ['application/zip', 'application/x-zip-compressed'], detectedMimes: ['application/zip'] },
  '.png': { mimes: ['image/png'], detectedMimes: ['image/png'] },
  '.jpg': { mimes: ['image/jpeg', 'image/jpg'], detectedMimes: ['image/jpeg'] },
};

const OOXML_MAIN_PARTS: Record<string, string> = {
  [DOCX_MIME]: 'word/document.xml',
};

const IMAGE_SIGNATURES: Record<string, (buffer: Buffer) => boolean> = {
  'image/jpeg': (buffer) =>
    buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
  'image/png': (buffer) => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
};

function hasZipSignature(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    [0x03, 0x05, 0x07].includes(buffer[2]) &&
    [0x04, 0x06, 0x08].includes(buffer[3])
  );
}

function hasValidOpenXmlPackage(mimetype: string, buffer: Buffer): boolean {
  const mainPart = OOXML_MAIN_PARTS[mimetype];
  if (!mainPart || !hasZipSignature(buffer)) return false;

  try {
    const archive = new AdmZip(buffer);
    return archive.getEntry('[Content_Types].xml') !== null && archive.getEntry(mainPart) !== null;
  } catch {
    return false;
  }
}

function hasPdfSignature(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.toString('ascii', 0, 5) === '%PDF-';
}

function extensionOf(originalname: string): string {
  const match = /(\.[A-Za-z0-9]+)$/.exec(originalname ?? '');
  return match ? match[1].toLowerCase() : '';
}

export async function validateAssignmentUpload(file?: Express.Multer.File): Promise<void> {
  if (!file) throw new BadRequestException('No file uploaded');
  if (file.size > MAX_ASSIGNMENT_UPLOAD_BYTES) {
    throw new PayloadTooLargeException('Assignment files must be 20 MB or smaller');
  }

  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) {
    throw new BadRequestException('Uploaded file is empty');
  }

  const extension = extensionOf(file.originalname);
  const allowed = ALLOWED_FILE_TYPES[extension];
  if (!allowed) {
    throw new UnprocessableEntityException(
      'File type is not allowed. Accepted types: .pdf, .docx, .zip, .png, .jpg',
    );
  }

  const declaredMime = (file.mimetype ?? '').toLowerCase().split(';', 1)[0].trim();
  if (declaredMime && !allowed.mimes.includes(declaredMime)) {
    throw new UnprocessableEntityException('File type or content is not allowed');
  }

  // Inspect the actual file signature rather than trusting the client-supplied
  // Content-Type header or the file extension.
  const detected = await fileTypeFromBuffer(buffer);
  if (!detected || !allowed.detectedMimes.includes(detected.mime)) {
    throw new UnprocessableEntityException('File type or content is not allowed');
  }

  switch (extension) {
    case '.pdf':
      if (!hasPdfSignature(buffer)) {
        throw new UnprocessableEntityException('File type or content is not allowed');
      }
      break;
    case '.docx':
      if (!hasValidOpenXmlPackage(DOCX_MIME, buffer)) {
        throw new UnprocessableEntityException('File type or content is not allowed');
      }
      break;
    case '.zip':
      if (!hasZipSignature(buffer)) {
        throw new UnprocessableEntityException('File type or content is not allowed');
      }
      break;
    case '.png':
    case '.jpg': {
      const signatureCheck = IMAGE_SIGNATURES[detected.mime];
      if (!signatureCheck || !signatureCheck(buffer)) {
        throw new UnprocessableEntityException('File type or content is not allowed');
      }
      break;
    }
    default:
      throw new UnprocessableEntityException('File type or content is not allowed');
  }
}
