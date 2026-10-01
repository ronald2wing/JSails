/**
 * File-upload glue for the component binding layer.
 *
 * Owns the `type=file` bound-input path: the fixed failure messages, the
 * in-flight (`data-jsails-uploading`) marker, the size-hint check, the error
 * element next to a failed input, the change handler that drives a
 * controller's upload and reflects its success/failure on the input, and the
 * uploads a form's submit waits for. The transport lives in
 * `../component-upload.js` and `../upload-lane.js`, and reference
 * serialization in the controller; this module only glues the DOM to it.
 */

import {
  COMPONENT_UPLOAD_MAX_BYTES_ATTRIBUTE,
  COMPONENT_UPLOADING_ATTRIBUTE,
  MODEL_ATTRIBUTE,
} from '../../server-components/protocol.js';
import { ComponentControllerError, type ComponentController } from '../component-controller.js';
import type { ComponentUploadFile } from '../component-upload.js';
import { MODEL_SELECTOR, isFileInput, type ResolveOwner } from './control-values.js';
import {
  ComponentBindingError,
  type ComponentDocument,
  type ComponentElement,
} from './dom-contract.js';

/** Fixed plaintext shown next to a file input whose upload failed. */
export const COMPONENT_UPLOAD_FAILED_MESSAGE = 'This file could not be uploaded. Please try again.';

/** Fixed plaintext for a file over a size cap, the hint's or the server's. */
const TOO_LARGE_MESSAGE = 'This file is too large.';

/** Fixed plaintext for the failures another attempt with the same file will not fix. */
const UPLOAD_MESSAGES: Readonly<Record<string, string>> = {
  too_large: TOO_LARGE_MESSAGE,
  unsupported_content_type: 'This type of file is not accepted.',
  quota_exceeded: 'There is no room for this file right now. Please try again later.',
};

/** The fixed message shown for an upload's failure. */
function messageFor(error: unknown): string {
  const code = error instanceof ComponentControllerError ? error.code : undefined;
  return (
    (code === undefined ? undefined : UPLOAD_MESSAGES[code]) ?? COMPONENT_UPLOAD_FAILED_MESSAGE
  );
}

/** The slice of a live binding the upload path touches. */
interface UploadBindingView {
  readonly element: ComponentElement;
  readonly controller: ComponentController;
  /** Upload error elements keyed by the file input they belong to. */
  readonly uploadErrors: WeakMap<ComponentElement, ComponentElement>;
  disposed: boolean;
}

/** First selected file of a file input, or `undefined` when none. */
function firstFile(input: ComponentElement): ComponentUploadFile | undefined {
  const files = input.files;
  if (files === undefined || files.length === 0) {
    return undefined;
  }
  return files[0];
}

/** Read the optional upload size hint from the root; `null` when absent/invalid. */
function readMaxBytesHint(binding: UploadBindingView): number | null {
  const raw = binding.element.getAttribute(COMPONENT_UPLOAD_MAX_BYTES_ATTRIBUTE);
  if (raw === null || raw === '') {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Set or clear the in-flight upload marker on a file input. */
function setUploading(input: ComponentElement, uploading: boolean): void {
  if (uploading) {
    input.setAttribute(COMPONENT_UPLOADING_ATTRIBUTE, 'true');
  } else {
    input.removeAttribute(COMPONENT_UPLOADING_ATTRIBUTE);
  }
}

/** Clear a file input's selection so the user can retry the pick. */
function clearInputFiles(input: ComponentElement): void {
  input.value = '';
}

/** Resolve the bound file input for a field name (for progress bridging). */
export function findUploadInput(
  binding: UploadBindingView,
  field: string,
  rootFor: ResolveOwner,
): ComponentElement | null {
  for (const [input, name] of fileInputs(binding, binding.element, rootFor)) {
    if (name === field) {
      return input;
    }
  }
  return null;
}

/** Render a fixed upload-failure message next to a file input, replacing an earlier one. */
function showUploadError(
  binding: UploadBindingView,
  input: ComponentElement,
  message: string,
  doc: ComponentDocument,
): void {
  binding.uploadErrors.get(input)?.remove();
  const errorElement = doc.createElement('span');
  errorElement.textContent = message;
  input.insertAdjacentElement('afterend', errorElement);
  binding.uploadErrors.set(input, errorElement);
  input.setAttribute('aria-invalid', 'true');
}

/** Remove a previously rendered upload-failure message, if present. */
function clearUploadError(binding: UploadBindingView, input: ComponentElement): void {
  const errorElement = binding.uploadErrors.get(input);
  if (errorElement !== undefined) {
    errorElement.remove();
    binding.uploadErrors.delete(input);
  }
  input.removeAttribute('aria-invalid');
}

/**
 * Handle a file selection: upload the chosen file and store its reference.
 * Upload failures are non-fatal — a fixed message is shown and the input is
 * cleared, but the controller stays usable for the next attempt.
 */
export function handleFileChange(
  binding: UploadBindingView,
  input: ComponentElement,
  name: string,
  doc: ComponentDocument,
  report: (error: unknown, element: ComponentElement) => void,
  rootFor: ResolveOwner,
): void {
  const file = firstFile(input);
  if (file === undefined) {
    // The picker was canceled: drop any stale error from a prior attempt.
    clearUploadError(binding, input);
    return;
  }

  const maxBytes = readMaxBytesHint(binding);
  if (maxBytes !== null && file.size > maxBytes) {
    showUploadError(binding, input, TOO_LARGE_MESSAGE, doc);
    clearInputFiles(input);
    report(new ComponentBindingError('file exceeds the maximum upload size'), input);
    return;
  }

  clearUploadError(binding, input);
  setUploading(input, true);

  binding.controller.uploadField(name, file).then(
    () => {
      if (!binding.disposed) {
        markUploads(binding, rootFor);
      }
    },
    (error: unknown) => {
      // A newer file for the field owns its markers now.
      if (
        binding.disposed ||
        (error instanceof ComponentControllerError && error.code === 'upload_superseded')
      ) {
        return;
      }
      markUploads(binding, rootFor);
      // A render that arrived meanwhile may have replaced the input.
      const current = findUploadInput(binding, name, rootFor) ?? input;
      showUploadError(binding, current, messageFor(error), doc);
      clearInputFiles(current);
      report(error, current);
    },
  );
}

/** Every bound file input of the root, with the field it uploads for. */
function* fileInputs(
  binding: UploadBindingView,
  within: ComponentElement,
  rootFor: ResolveOwner,
): Generator<readonly [input: ComponentElement, field: string]> {
  for (const element of Array.from(within.querySelectorAll(MODEL_SELECTOR))) {
    const field = isFileInput(element) ? element.getAttribute(MODEL_ATTRIBUTE) : null;
    if (field !== null && field !== '' && rootFor(element) === binding.element) {
      yield [element, field];
    }
  }
}

/**
 * Put the in-flight marker on the file inputs whose upload is in progress and
 * take it off the others. Run after a render as well: uploads run beside
 * actions, and the server's HTML knows nothing of them.
 */
export function markUploads(binding: UploadBindingView, rootFor: ResolveOwner): void {
  for (const [input, field] of fileInputs(binding, binding.element, rootFor)) {
    setUploading(input, binding.controller.isUploading(field));
  }
}

/**
 * The fields of the file inputs in `form` with an upload in progress: what a
 * submit of the form waits for, so the action carries their references.
 */
export function uploadsIn(
  binding: UploadBindingView,
  form: ComponentElement,
  rootFor: ResolveOwner,
): readonly string[] {
  const fields: string[] = [];
  for (const [, field] of fileInputs(binding, form, rootFor)) {
    if (binding.controller.isUploading(field)) {
      fields.push(field);
    }
  }
  return fields;
}
