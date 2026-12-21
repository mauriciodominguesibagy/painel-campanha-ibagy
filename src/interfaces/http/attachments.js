/** Recebe uploads multipart limitados e converte arquivos aceitos em anexos persistíveis. */
import path from 'node:path';
import multer from 'multer';

const MIME_TYPES_BY_EXTENSION = Object.freeze({
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png'
});

export const allowedAttachmentExtensions = Object.keys(MIME_TYPES_BY_EXTENSION);

/** Armazena os bytes em memória enquanto interrompe o stream ao exceder o total permitido. */
function createBoundedMemoryStorage(maxTotalBytes) {
  return {
    _handleFile(req, file, callback) {
      const chunks = [];
      let size = 0;
      let finished = false;
      const fail = (error) => {
        if (!finished) {
          finished = true;
          callback(error);
        }
      };

      file.stream.on('data', (chunk) => {
        if (finished) {
          return;
        }
        const totalSize = req.attachmentBytes + chunk.length;
        if (totalSize > maxTotalBytes) {
          fail(new multer.MulterError('LIMIT_FILE_SIZE', file.fieldname));
          return;
        }
        req.attachmentBytes = totalSize;
        size += chunk.length;
        chunks.push(chunk);
      });
      file.stream.on('limit', () => {
        fail(new multer.MulterError('LIMIT_FILE_SIZE', file.fieldname));
      });
      file.stream.on('error', fail);
      file.stream.on('end', () => {
        if (finished) {
          return;
        }
        finished = true;
        callback(null, { buffer: Buffer.concat(chunks), size });
      });
    },
    _removeFile(req, file, callback) {
      delete file.buffer;
      callback(null);
    }
  };
}

/** Cria o middleware multipart com limites de arquivos, campos e bytes por campanha. */
export function createAttachmentUploadMiddleware(config) {
  const upload = multer({
    storage: createBoundedMemoryStorage(config.attachmentMaxTotalBytes),
    limits: {
      fileSize: config.attachmentMaxTotalBytes,
      files: config.attachmentMaxFiles,
      fields: 8,
      fieldSize: 6 * 1024 * 1024,
      parts: config.attachmentMaxFiles + 8
    }
  }).fields([
    { name: 'attachments', maxCount: config.attachmentMaxFiles },
    { name: 'inlineImages', maxCount: config.attachmentMaxFiles }
  ]);

  return (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return next();
    }
    req.attachmentBytes = 0;
    return upload(req, res, (error) => {
      if (!error) {
        return next();
      }
      if (error instanceof multer.MulterError) {
        const isTooLarge = [
          'LIMIT_FILE_SIZE',
          'LIMIT_FILE_COUNT',
          'LIMIT_PART_COUNT',
          'LIMIT_FIELD_VALUE'
        ].includes(error.code);
        return res.status(isTooLarge ? 413 : 400).json({
          error: isTooLarge ? 'attachment_limits_exceeded' : 'invalid_campaign_upload'
        });
      }
      return next(error);
    });
  };
}

/** Sanitiza nomes e define MIME pela extensão permitida antes de persistir os anexos. */
export function normalizeCampaignAttachments(files, config, inlineImageCids = []) {
  const uploads = files?.attachments || [];
  const inlineImages = files?.inlineImages || [];
  if (
    uploads.length + inlineImages.length > config.attachmentMaxFiles ||
    inlineImages.length !== inlineImageCids.length
  ) {
    return { success: false, error: 'too_many_attachments' };
  }
  const totalBytes = [...uploads, ...inlineImages]
    .reduce((total, file) => total + file.size, 0);
  if (totalBytes > config.attachmentMaxTotalBytes) {
    return { success: false, error: 'attachment_limits_exceeded' };
  }

  const attachments = [];
  for (const [file, contentId] of [
    ...uploads.map((file) => [file, null]),
    ...inlineImages.map((file, index) => [file, inlineImageCids[index]])
  ]) {
    if (
      !Buffer.isBuffer(file.buffer) ||
      file.size <= 0 ||
      file.size !== file.buffer.length
    ) {
      return { success: false, error: 'invalid_attachment' };
    }
    const originalName = path.posix.basename(file.originalname.replace(/\\/g, '/'));
    const fileName = originalName
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 180);
    const extension = path.posix.extname(fileName).toLowerCase();
    const contentType = MIME_TYPES_BY_EXTENSION[extension];
    if (!fileName || !contentType) {
      return { success: false, error: 'unsupported_attachment_type' };
    }
    if (contentId && !['.jpg', '.jpeg', '.png'].includes(extension)) {
      return { success: false, error: 'unsupported_attachment_type' };
    }
    attachments.push({
      fileName,
      contentType,
      content: file.buffer,
      size: file.size,
      contentId
    });
  }
  return { success: true, data: attachments };
}
