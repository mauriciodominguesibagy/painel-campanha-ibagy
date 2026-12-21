import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import {
  createAttachmentUploadMiddleware,
  normalizeCampaignAttachments
} from '../src/interfaces/http/attachments.js';

test('accepts allowlisted files and rejects aggregate upload size over the limit', async (t) => {
  const config = {
    attachmentMaxFiles: 2,
    attachmentMaxTotalBytes: 5
  };
  const app = express();
  app.post('/upload', createAttachmentUploadMiddleware(config), (req, res) => {
    const inlineImageCids = req.body.inlineImageCids
      ? JSON.parse(req.body.inlineImageCids)
      : [];
    const parsed = normalizeCampaignAttachments(req.files, config, inlineImageCids);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error });
    }
    return res.json({
      attachments: parsed.data.map(({ fileName, contentType, size, contentId }) => ({
        fileName,
        contentType,
        size,
        ...(contentId ? { contentId } : {})
      }))
    });
  });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/upload`;

  const acceptedForm = new FormData();
  acceptedForm.append('attachments', new Blob(['a,b']), 'contacts.csv');
  const acceptedResponse = await fetch(url, { method: 'POST', body: acceptedForm });
  assert.equal(acceptedResponse.status, 200);
  assert.deepEqual(await acceptedResponse.json(), {
    attachments: [{
      fileName: 'contacts.csv',
      contentType: 'text/csv',
      size: 3
    }]
  });

  const inlineImageForm = new FormData();
  const contentId = 'c0ffee00-0000-4000-8000-000000000000@campaign.local';
  inlineImageForm.append('inlineImages', new Blob(['image']), 'banner.png');
  inlineImageForm.append('inlineImageCids', JSON.stringify([contentId]));
  const inlineImageResponse = await fetch(url, { method: 'POST', body: inlineImageForm });
  assert.equal(inlineImageResponse.status, 200);
  assert.deepEqual(await inlineImageResponse.json(), {
    attachments: [{
      fileName: 'banner.png',
      contentType: 'image/png',
      size: 5,
      contentId
    }]
  });

  const oversizedForm = new FormData();
  oversizedForm.append('attachments', new Blob(['123']), 'one.txt');
  oversizedForm.append('attachments', new Blob(['456']), 'two.txt');
  const oversizedResponse = await fetch(url, { method: 'POST', body: oversizedForm });
  assert.equal(oversizedResponse.status, 413);
  assert.deepEqual(await oversizedResponse.json(), { error: 'attachment_limits_exceeded' });

  const unsupportedForm = new FormData();
  unsupportedForm.append('attachments', new Blob(['x']), 'program.exe');
  const unsupportedResponse = await fetch(url, { method: 'POST', body: unsupportedForm });
  assert.equal(unsupportedResponse.status, 400);
  assert.deepEqual(await unsupportedResponse.json(), { error: 'unsupported_attachment_type' });

  const emptyFileForm = new FormData();
  emptyFileForm.append('attachments', new Blob([]), 'empty.txt');
  const emptyFileResponse = await fetch(url, { method: 'POST', body: emptyFileForm });
  assert.equal(emptyFileResponse.status, 400);
  assert.deepEqual(await emptyFileResponse.json(), { error: 'invalid_attachment' });

  const tooManyFilesForm = new FormData();
  for (const name of ['one.txt', 'two.txt', 'three.txt']) {
    tooManyFilesForm.append('attachments', new Blob(['x']), name);
  }
  const tooManyFilesResponse = await fetch(url, { method: 'POST', body: tooManyFilesForm });
  assert.equal(tooManyFilesResponse.status, 413);
  assert.deepEqual(await tooManyFilesResponse.json(), { error: 'attachment_limits_exceeded' });
});
// Testa a validação de tipos permitidos e dos limites de tamanho dos anexos.
