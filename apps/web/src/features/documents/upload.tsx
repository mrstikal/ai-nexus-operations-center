'use client';

import { useRef, useState } from 'react';
import {
  DocumentUploadResponseSchema,
  MAX_DOCUMENT_BYTES,
  type DocumentUploadResponse,
} from '@nexus/contracts';
import { Feedback } from '@nexus/ui';
import { loadCsrfToken } from '../../lib/commands';
import { readProblem } from '../../lib/browser';

export interface DocumentUploadProps {
  readonly canOperate: boolean;
  readonly onUploaded: (result: DocumentUploadResponse) => void;
}

export function DocumentUpload({ canOperate, onUploaded }: DocumentUploadProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(): Promise<void> {
    const file = inputRef.current?.files?.[0] ?? null;
    if (file === null) {
      setError('Choose a PDF, email, text, PNG or JPEG file first.');
      return;
    }
    if (file.size > MAX_DOCUMENT_BYTES) {
      setError('The file exceeds the 15 MiB document limit.');
      return;
    }
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const body = new FormData();
      body.append('file', file);
      const response = await fetch('/api/v1/documents', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'x-csrf-token': token.token,
          'idempotency-key': crypto.randomUUID(),
        },
        body,
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The document was rejected.');
        return;
      }
      const parsed = DocumentUploadResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The upload response was not valid.');
        return;
      }
      setNotice(
        parsed.data.duplicateOf === null
          ? `Stored ${parsed.data.document.originalFilename}. Deterministic parsing runs in the background; structured AI extraction starts only from the document's Standalone document AI panel with an explicit admitted operation.`
          : `Stored ${parsed.data.document.originalFilename}; identical bytes already exist as document ${parsed.data.duplicateOf}.`,
      );
      if (inputRef.current) {
        inputRef.current.value = '';
      }
      onUploaded(parsed.data);
    } catch {
      setError('The upload could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="nexus-panel" aria-labelledby="upload-heading" data-testid="document-upload">
      <div className="nexus-panel__header">
        <h2 id="upload-heading">Upload a source document</h2>
        <span className="nexus-hint">15 MiB · PDF, email, text, PNG or JPEG</span>
      </div>
      <p className="nexus-hint">
        Uploaded bytes stay inert: the source is stored privately, parsed in the isolated extractor and
        never executed in the browser. Unsupported or oversized files are rejected before extraction.
      </p>
      <div className="nexus-form-grid">
        <label className="nexus-field" htmlFor="document-file">
          <span className="nexus-field__label">Source file</span>
          <input
            id="document-file"
            data-testid="document-upload-input"
            disabled={!canOperate || pending}
            ref={inputRef}
            type="file"
            accept=".pdf,.eml,.txt,.png,.jpg,.jpeg,application/pdf,message/rfc822,text/plain,image/png,image/jpeg"
          />
        </label>
      </div>
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="document-upload-submit"
          disabled={!canOperate || pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Uploading…' : 'Upload document'}
        </button>
        {!canOperate ? (
          <span className="nexus-hint">Upload requires the operator role.</span>
        ) : null}
      </div>
      {notice !== null ? (
        <Feedback variant="notice" title="Document stored" testId="document-upload-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Upload not accepted" testId="document-upload-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
