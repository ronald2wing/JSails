/**
 * The cross-site check (`security/origin-check.ts`): the verdict reads only
 * `Origin`, compared exactly, and `Sec-Fetch-Site` when `Origin` is absent;
 * it applies to an unsafe method on a cookie-accepting surface; a header
 * credential marker is read only from the session's own data.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  crossSiteVerdict,
  isUnsafeMethod,
  requiresOriginCheck,
} from '../../src/security/origin-check.js';

const APP = 'https://app.example.com';

function post(headers: Record<string, string>, url = `${APP}/api/posts`): Request {
  return new Request(url, { method: 'POST', headers });
}

describe('crossSiteVerdict', () => {
  it('is same-origin only when Origin equals the expected origin exactly', () => {
    assert.equal(crossSiteVerdict(post({ origin: APP }), APP), 'same-origin');
    for (const origin of [
      'http://app.example.com',
      'https://app.example.com:8443',
      'https://evil.example.com',
      'https://APP.example.com',
      `${APP}/`,
      'null',
      '',
    ]) {
      assert.equal(crossSiteVerdict(post({ origin }), APP), 'cross-site', origin);
    }
  });

  it('lets Origin decide over Sec-Fetch-Site when both are sent', () => {
    const request = post({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' });
    assert.equal(crossSiteVerdict(request, APP), 'cross-site');
  });

  it('falls back to Sec-Fetch-Site: same-origin only when Origin is absent', () => {
    assert.equal(crossSiteVerdict(post({ 'sec-fetch-site': 'same-origin' }), APP), 'same-origin');
    for (const site of ['same-site', 'cross-site', 'none', 'SAME-ORIGIN']) {
      assert.equal(crossSiteVerdict(post({ 'sec-fetch-site': site }), APP), 'cross-site', site);
    }
  });

  it('fails closed for a request naming no site, or naming it only in Referer', () => {
    assert.equal(crossSiteVerdict(post({}), APP), 'cross-site');
    assert.equal(crossSiteVerdict(post({ referer: `${APP}/form` }), APP), 'cross-site');
  });

  it('never derives the expected origin from the request URL', () => {
    // A request addressed over plain HTTP behind a TLS proxy: the caller's
    // expected origin decides, not the URL the proxy forwarded.
    const request = post({ origin: 'http://internal:3000' }, 'http://internal:3000/api/posts');
    assert.equal(crossSiteVerdict(request, APP), 'cross-site');
  });
});

describe('isUnsafeMethod and requiresOriginCheck', () => {
  it('treats everything but GET, HEAD and OPTIONS as unsafe', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      assert.equal(isUnsafeMethod(method), false, method);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'post']) {
      assert.equal(isUnsafeMethod(method), true, method);
    }
  });

  it('applies to an unsafe method on a surface accepting cookies or asking for it, and only there', () => {
    assert.equal(requiresOriginCheck('POST', { credentials: ['cookie'] }), true);
    assert.equal(requiresOriginCheck('DELETE', { credentials: ['cookie', 'token'] }), true);
    assert.equal(requiresOriginCheck('GET', { credentials: ['cookie'] }), false);
    assert.equal(requiresOriginCheck('POST', { credentials: ['token'] }), false);
    assert.equal(requiresOriginCheck('POST', { credentials: [] }), false);
    assert.equal(requiresOriginCheck('POST', { credentials: [], sameOrigin: true }), true);
    assert.equal(requiresOriginCheck('GET', { credentials: [], sameOrigin: true }), false);
  });
});
