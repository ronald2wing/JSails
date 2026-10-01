/**
 * The doubles of an upload's two requests: an `XMLHttpRequest` a test answers
 * by hand, and the ticket answer of the endpoint `fetch` asks first.
 */

import type {
  ComponentUploadXhr,
  ComponentUploadXhrFactory,
} from '../../src/client/component-upload.js';

/** A recorded upload request, settled by the test. */
export interface FakeUploadXhr extends ComponentUploadXhr {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Blob | null;
  status: number;
  responseText: string;
  aborted: boolean;
  /** Answer the request. */
  respond(status: number, body: unknown): void;
}

/** A factory recording every request it makes. */
export function fakeUploadXhrFactory(): {
  factory: ComponentUploadXhrFactory;
  created: FakeUploadXhr[];
} {
  const created: FakeUploadXhr[] = [];
  const factory: ComponentUploadXhrFactory = () => {
    const xhr: FakeUploadXhr = {
      method: '',
      url: '',
      headers: {},
      body: null,
      upload: { onprogress: null },
      status: 0,
      responseText: '',
      aborted: false,
      onload: null,
      onerror: null,
      onabort: null,
      open(method, url) {
        xhr.method = method;
        xhr.url = url;
      },
      setRequestHeader(name, value) {
        xhr.headers[name] = value;
      },
      send(body) {
        xhr.body = body;
      },
      abort() {
        xhr.aborted = true;
        xhr.onabort?.();
      },
      respond(status, body) {
        xhr.status = status;
        xhr.responseText = typeof body === 'string' ? body : JSON.stringify(body);
        xhr.onload?.();
      },
    };
    created.push(xhr);
    return xhr;
  };
  return { factory, created };
}

/** The ticket endpoint's answer. */
export function ticketResponse(ticket: string): Response {
  return Response.json({ ticket, expiresInMs: 60_000 }, { status: 201 });
}

/** A small PNG-typed file. */
export function testFile(name = 'avatar.png', content = 'image-bytes'): File {
  return new File([new Uint8Array(Buffer.from(content, 'utf8'))], name, { type: 'image/png' });
}
