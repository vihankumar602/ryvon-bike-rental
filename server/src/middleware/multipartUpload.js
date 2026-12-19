const { AppError } = require('../utils/errors');

/**
 * Pure-Node streaming RFC 7578 multipart/form-data middleware.
 * Eliminates 33% JSON base64 bloat for image/PDF uploads while enforcing strict byte limits.
 * Populates `req.file` ({ buffer, originalname, mimetype, size, fieldname }) and `req.body`
 * when `Content-Type` is `multipart/form-data`; passes JSON requests through unchanged.
 */
function parseMultipartUpload({ maxFileBytes = 8 * 1024 * 1024, maxTotalBytes = 9 * 1024 * 1024, fileFieldName = 'file' } = {}) {
  return (req, res, next) => {
    const contentType = String(req.headers['content-type'] || '');
    if (!/^multipart\/form-data/i.test(contentType)) {
      return next();
    }

    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : '';
    if (!boundary) {
      return next(new AppError(400, 'INVALID_MULTIPART_BOUNDARY', 'Malformed multipart/form-data request boundary.'));
    }

    const hardSocketCutoffBytes = Math.max(25 * 1024 * 1024, maxTotalBytes * 3);
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > hardSocketCutoffBytes) {
      return next(
        new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body too large. Uploaded file must be under ${Math.round(maxFileBytes / (1024 * 1024))} MB.`
        )
      );
    }

    const chunks = [];
    let received = 0;
    let exceededLimit = contentLength > maxTotalBytes;
    let hardDestroyed = false;

    req.on('data', (chunk) => {
      if (hardDestroyed) return;
      received += chunk.length;
      if (received > hardSocketCutoffBytes) {
        hardDestroyed = true;
        req.pause();
        return next(
          new AppError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body too large. Uploaded file must be under ${Math.round(maxFileBytes / (1024 * 1024))} MB.`
          )
        );
      }
      if (exceededLimit || received > maxTotalBytes) {
        // Stop allocating buffers once limit exceeded, drain cleanly so client receives 413 JSON instead of ECONNRESET
        exceededLimit = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', (err) => {
      if (!hardDestroyed) {
        hardDestroyed = true;
        next(new AppError(400, 'UPLOAD_STREAM_ERROR', err?.message || 'Unable to read upload stream.'));
      }
    });

    req.on('end', () => {
      if (hardDestroyed) return;
      if (exceededLimit) {
        return next(
          new AppError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body too large. Uploaded file must be under ${Math.round(maxFileBytes / (1024 * 1024))} MB.`
          )
        );
      }
      try {
        const raw = Buffer.concat(chunks);
        const sepBuf = Buffer.from(`--${boundary}`, 'latin1');
        const bodyFields = {};
        let uploadedFile = null;

        let offset = raw.indexOf(sepBuf);
        while (offset !== -1) {
          const partStart = offset + sepBuf.length;
          // Final boundary `--`
          if (raw[partStart] === 0x2d && raw[partStart + 1] === 0x2d) break;

          const nextSep = raw.indexOf(sepBuf, partStart);
          if (nextSep === -1) break;

          // Skip leading CRLF after boundary
          let headerStart = partStart;
          if (raw[headerStart] === 0x0d && raw[headerStart + 1] === 0x0a) headerStart += 2;
          else if (raw[headerStart] === 0x0a) headerStart += 1;

          const headerEnd = raw.indexOf(Buffer.from('\r\n\r\n', 'latin1'), headerStart);
          if (headerEnd === -1 || headerEnd > nextSep) {
            offset = nextSep;
            continue;
          }

          const headerText = raw.slice(headerStart, headerEnd).toString('utf8');
          let dataEnd = nextSep;
          if (raw[dataEnd - 2] === 0x0d && raw[dataEnd - 1] === 0x0a) dataEnd -= 2;
          else if (raw[dataEnd - 1] === 0x0a) dataEnd -= 1;

          const partData = raw.slice(headerEnd + 4, dataEnd);
          const dispLine = headerText.split(/\r?\n/).find((l) => /^content-disposition:/i.test(l)) || '';
          const nameMatch = dispLine.match(/\bname="([^"]+)"/i);
          const filenameMatch = dispLine.match(/\bfilename="([^"]*)"/i);
          const fieldName = nameMatch ? nameMatch[1] : '';

          if (filenameMatch) {
            if (partData.length > maxFileBytes) {
              return next(
                new AppError(
                  413,
                  'PAYLOAD_TOO_LARGE',
                  `Uploaded file exceeds the ${Math.round(maxFileBytes / (1024 * 1024))} MB limit.`
                )
              );
            }
            const ctLine = headerText.split(/\r?\n/).find((l) => /^content-type:/i.test(l)) || '';
            const partMime = ctLine.split(':')[1]?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
            if (!uploadedFile || fieldName === fileFieldName) {
              uploadedFile = {
                fieldname: fieldName || fileFieldName,
                originalname: filenameMatch[1] || 'upload.bin',
                mimetype: partMime,
                size: partData.length,
                buffer: Buffer.from(partData),
              };
            }
          } else if (fieldName) {
            const val = partData.toString('utf8');
            if (val === 'true') bodyFields[fieldName] = true;
            else if (val === 'false') bodyFields[fieldName] = false;
            else bodyFields[fieldName] = val;
          }

          offset = nextSep;
        }

        req.body = { ...(req.body && typeof req.body === 'object' ? req.body : {}), ...bodyFields };
        if (uploadedFile) {
          req.file = uploadedFile;
          if (!req.body.originalName) req.body.originalName = String(uploadedFile.originalname || 'upload.bin').slice(0, 120);
          if (!req.body.mimeType) req.body.mimeType = uploadedFile.mimetype;
        }
        return next();
      } catch (err) {
        return next(new AppError(400, 'MULTIPART_PARSE_ERROR', err?.message || 'Unable to parse uploaded file.'));
      }
    });
  };
}

module.exports = {
  parseMultipartUpload,
};
