/**
 * Shape checks for the JSON, HTTP, component, and page contract types.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createElement } from 'preact';

import { SERVER_ONLY } from '../../src/contracts/component.js';
import type { Component, RenderChild, VNode } from '../../src/contracts/component.js';
import type { JsonObject, JsonValue, RequestContext } from '../../src/contracts/http.js';
import type { PageModule } from '../../src/contracts/render.js';
import { createRootTrace } from '../../src/context/trace-context.js';
import { anonymousActor, type Actor } from '../../src/security/principal.js';
import { createTestUser } from '../../src/testing/fixtures.js';

function makeContext(actor: Actor, params: Record<string, string> = {}): RequestContext {
  const request = new Request('https://example.com/posts/42', { method: 'GET' });
  return { request, url: new URL(request.url), params, actor, trace: createRootTrace() };
}

describe('json and http contracts', () => {
  it('accepts representative JSON values', () => {
    const value: JsonValue = { list: [1, 'two', null, true], nested: { ok: false } };
    const object: JsonObject = { userId: 'u1', count: 3, active: true };
    assert.deepEqual(value, { list: [1, 'two', null, true], nested: { ok: false } });
    assert.deepEqual(object, { userId: 'u1', count: 3, active: true });
  });

  it('shapes a RequestContext for a user and for anonymous', () => {
    const authed = makeContext(createTestUser({ id: 'u1' }), { id: '42' });
    const anon = makeContext(anonymousActor);

    assert.equal(authed.url.pathname, '/posts/42');
    assert.equal(authed.params.id, '42');
    assert.equal(authed.actor.kind === 'user' ? authed.actor.id : null, 'u1');
    assert.equal(anon.actor.kind, 'anonymous');
    assert.equal(anon.request.method, 'GET');
    assert.match(authed.trace.traceId, /^[0-9a-f]{32}$/);
  });
});

describe('component contracts', () => {
  it('represents an intrinsic VNode produced by createElement', () => {
    const node: VNode = createElement('h1', null, 'Hello');
    assert.equal(node.type, 'h1');
    assert.equal(node.props.children, 'Hello');
  });

  it('renders a sync function component', () => {
    const Greeting: Component<{ name: string }> = (props) =>
      createElement('h1', null, `Hello ${props.name}`);

    const node = Greeting({ name: 'Ada' }) as VNode;
    assert.equal(node.type, 'h1');
    assert.equal(node.props.children, 'Hello Ada');
  });

  it('accepts arrays, text, and empty render children', () => {
    const children: RenderChild[] = ['a', 1, null, false, createElement('span', null)];
    assert.equal(children.length, 5);
    assert.equal(children[0], 'a');
  });

  it('marks a server-only component and rejects nothing statically itself', () => {
    const Dashboard: Component = () => createElement('aside', null);
    Dashboard[SERVER_ONLY] = true;

    assert.equal(typeof SERVER_ONLY, 'symbol');
    assert.equal(Dashboard[SERVER_ONLY], true);
  });
});

describe('page contracts', () => {
  it('types a filesystem page module', async () => {
    interface Post {
      title: string;
      body: string;
    }

    const postPage: PageModule<{ post: Post }> = {
      async load(context) {
        return { post: { title: `Post ${context.params.id ?? ''}`, body: 'body' } };
      },
      async getStaticPaths() {
        return [{ id: '1' }, { id: '2' }];
      },
      default(props) {
        const node: VNode = createElement('article', null, props.post.title);
        return node;
      },
    };

    const ctx = makeContext(anonymousActor, { id: '42' });
    const loaded = await postPage.load!(ctx);
    // A load may also answer with a reply; this one returns plain props.
    assert.ok('post' in loaded);
    assert.equal(loaded.post.title, 'Post 42');

    const paths = await postPage.getStaticPaths!();
    assert.equal(paths.length, 2);

    const rendered = postPage.default!({ post: { title: 'Static', body: 'b' } }) as VNode;
    assert.equal(rendered.type, 'article');
  });
});
