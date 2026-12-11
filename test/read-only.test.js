// Read-only guarantees: the server may only read from Spotify, create
// playlists and add items to playlists. Nothing it exposes, and nothing the
// SDK it embeds could be made to do, may delete, remove, unfollow, edit,
// reorder or control playback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withSpotifyRequestToken } from '../build/request-context.js';
import {
  assertAllowedSpotifyRequest,
  createSpotifyApi,
  SPOTIFY_SCOPES,
  spotifyFetch,
} from '../build/utils.js';
import { connect, mockConfig } from './helpers.js';

const ALLOWED_WRITES = [
  /^\/v1\/me\/playlists\/?$/,
  /^\/v1\/playlists\/[A-Za-z0-9]+\/items\/?$/,
];

function isAllowed({ method, url }) {
  const { hostname, pathname } = new URL(url);
  if (hostname !== 'api.spotify.com') return false;
  if (method === 'GET') return true;
  return method === 'POST' && ALLOWED_WRITES.some((re) => re.test(pathname));
}

// A response generic enough that every tool's formatter gets past parsing.
const genericBody = {
  id: 'id1',
  name: 'Name',
  uri: 'spotify:track:id1',
  total: 0,
  items: [],
  next: null,
  external_urls: { spotify: 'https://open.spotify.com/x' },
  owner: { display_name: 'Owner' },
  tracks: { items: [], total: 0 },
  albums: { items: [], total: 0 },
  artists: { items: [], total: 0, cursors: {} },
  playlists: { items: [], total: 0 },
  shows: { items: [], total: 0 },
  episodes: { items: [], total: 0 },
  audiobooks: { items: [], total: 0 },
  devices: [],
  queue: [],
  currently_playing: null,
};

// Capture what the request guard logs when it refuses a request.
function captureBlocked(t) {
  const blocked = [];
  t.mock.method(console, 'error', (...args) => {
    const text = args.map(String).join(' ');
    if (text.startsWith('Blocked Spotify API')) blocked.push(text);
  });
  return blocked;
}

// Record every request that reaches the network layer.
function recordFetch(t) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const request = new Request(input, init);
    requests.push({ method: request.method, url: request.url });
    if (request.url.startsWith('https://accounts.spotify.com/')) {
      return Response.json({
        access_token: 'test-access',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    }
    return Response.json(genericBody);
  });
  return requests;
}

// Every endpoint group the Spotify SDK exposes, including nested ones.
function sdkEndpointGroups(api) {
  const groups = [];
  const visit = (label, object, depth) => {
    if (!object || typeof object !== 'object' || depth > 2) return;
    const proto = Object.getPrototypeOf(object);
    if (!proto || proto === Object.prototype) return;
    const methods = Object.getOwnPropertyNames(proto).filter(
      (name) =>
        name !== 'constructor' &&
        !/Request$/.test(name) &&
        typeof object[name] === 'function',
    );
    if (methods.length > 0) groups.push({ label, object, methods });
    for (const key of Object.keys(object)) {
      if (key === 'api') continue;
      visit(`${label}.${key}`, object[key], depth + 1);
    }
  };
  for (const key of Object.keys(api)) {
    if (/^(sdkConfig|authenticationStrategy)$/.test(key)) continue;
    visit(key, api[key], 0);
  }
  return groups;
}

const ARG_SETS = [
  [],
  ['abc'],
  [['abc']],
  ['abc', ['abc']],
  ['abc', 'abc', 'abc'],
  [
    'abc',
    { uris: ['spotify:track:abc'], tracks: [{ uri: 'spotify:track:abc' }] },
  ],
  ['abc', { name: 'x', range_start: 0, insert_before: 1 }],
  [{ uris: ['spotify:track:abc'] }],
  [50, 'abc'],
];

async function sweepSdk(t, api) {
  captureBlocked(t);
  const requests = recordFetch(t);
  const blocked = new Set();
  const groups = sdkEndpointGroups(api);
  let calls = 0;
  for (const { label, object, methods } of groups) {
    for (const method of methods) {
      for (const args of ARG_SETS) {
        calls++;
        try {
          await object[method](...args);
        } catch (error) {
          const match = /Blocked Spotify API (\w+)/.exec(String(error));
          if (match) blocked.add(`${label}.${method} (${match[1]})`);
        }
      }
    }
  }
  return { requests, blocked, calls, groups };
}

function assertSweep({ requests, blocked, calls, groups }) {
  const methodCount = groups.reduce((n, g) => n + g.methods.length, 0);
  // Guard against a vacuous sweep that never reached the SDK.
  assert.ok(methodCount > 80, `only ${methodCount} SDK methods found`);
  assert.ok(calls > 700, `only ${calls} SDK calls made`);
  const apiRequests = requests.filter((r) =>
    r.url.startsWith('https://api.spotify.com/'),
  );
  assert.ok(apiRequests.length > 100, 'SDK reads did not reach the network');
  for (const request of apiRequests) {
    assert.ok(
      isAllowed(request),
      `disallowed request reached the network: ${request.method} ${request.url}`,
    );
  }
  // These are the SDK's destructive or mutating calls; each must be refused.
  for (const name of [
    'currentUser.tracks.removeSavedTracks (DELETE)',
    'currentUser.albums.removeSavedAlbums (DELETE)',
    'currentUser.shows.removeSavedShows (DELETE)',
    'currentUser.episodes.removeSavedEpisodes (DELETE)',
    'currentUser.audiobooks.removeSavedAudiobooks (DELETE)',
    'currentUser.unfollowArtistsOrUsers (DELETE)',
    'currentUser.playlists.unfollow (DELETE)',
    'playlists.removeItemsFromPlaylist (DELETE)',
    'playlists.updatePlaylistItems (PUT)',
    'playlists.movePlaylistItems (PUT)',
    'playlists.changePlaylistDetails (PUT)',
    'playlists.addCustomPlaylistCoverImageFromBase64String (PUT)',
    'currentUser.tracks.saveTracks (PUT)',
    'currentUser.albums.saveAlbums (PUT)',
    'currentUser.followArtistsOrUsers (PUT)',
    'currentUser.playlists.follow (PUT)',
    'player.pausePlayback (PUT)',
    'player.startResumePlayback (PUT)',
    'player.setPlaybackVolume (PUT)',
    'player.transferPlayback (PUT)',
    'player.skipToNext (POST)',
    'player.addItemToPlaybackQueue (POST)',
  ]) {
    assert.ok(blocked.has(name), `expected ${name} to be blocked`);
  }
}

test('no SDK method can send a destructive request (config-file token)', async (t) => {
  mockConfig(t);
  assertSweep(await sweepSdk(t, await createSpotifyApi()));
});

test('no SDK method can send a destructive request (per-request OAuth token)', async (t) => {
  const api = await withSpotifyRequestToken('sweep-token', () =>
    createSpotifyApi(),
  );
  assertSweep(await sweepSdk(t, api));
});

test('spotifyFetch refuses every non-allowlisted method and path before sending', async (t) => {
  mockConfig(t);
  const logged = captureBlocked(t);
  const requests = recordFetch(t);
  const endpoints = [
    'me/tracks',
    'me/library',
    'me/albums',
    'me/shows',
    'me/episodes',
    'me/audiobooks',
    'me/following',
    'me/player',
    'me/player/play',
    'me/player/pause',
    'me/player/next',
    'me/player/previous',
    'me/player/queue',
    'me/player/volume',
    'me/player/seek',
    'me/player/repeat',
    'me/player/shuffle',
    'playlists/abc',
    'playlists/abc/items',
    'playlists/abc/tracks',
    'playlists/abc/followers',
    'playlists/abc/images',
    'me/playlists',
    'users/abc/playlists',
  ];
  for (const endpoint of endpoints) {
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      await assert.rejects(
        spotifyFetch(endpoint, { method }),
        /Blocked Spotify API/,
        `${method} ${endpoint}`,
      );
    }
  }
  for (const endpoint of [
    'me/player/next',
    'me/player/previous',
    'me/player/queue',
    'playlists/abc/tracks',
    'playlists/abc/followers',
    'users/abc/playlists',
    'me/playlists/../player/next',
    'playlists/abc/items/../followers',
    'playlists/abc%2Ffollowers/items',
  ]) {
    await assert.rejects(
      spotifyFetch(endpoint, { method: 'POST' }),
      /Blocked Spotify API/,
      `POST ${endpoint}`,
    );
  }
  assert.deepEqual(requests, [], 'a blocked request reached the network');
  assert.equal(logged.length, endpoints.length * 3 + 9);
});

test('the request guard allows exactly reads, playlist creation and adding items', (t) => {
  captureBlocked(t);
  for (const [method, url] of [
    ['GET', 'https://api.spotify.com/v1/me'],
    ['get', 'https://api.spotify.com/v1/me/tracks?limit=50'],
    ['POST', 'https://api.spotify.com/v1/me/playlists'],
    ['post', 'https://api.spotify.com/v1/playlists/abc123/items'],
    ['POST', 'https://API.SPOTIFY.COM/v1/me/playlists'],
  ]) {
    assert.doesNotThrow(() => assertAllowedSpotifyRequest(method, url));
  }
  for (const [method, url] of [
    ['HEAD', 'https://api.spotify.com/v1/me'],
    ['OPTIONS', 'https://api.spotify.com/v1/me'],
    ['POST', 'https://api.spotify.com/v1/me/playlists/x'],
    ['POST', 'https://api.spotify.com/v1/playlists/abc/items/x'],
    ['POST', 'https://api.spotify.com/v1/playlists//items'],
    ['POST', 'https://api.spotify.com/v2/me/playlists'],
    ['POST', 'https://api.spotify.com/me/playlists'],
    ['DELETE', 'https://api.spotify.com/v1/me/playlists'],
    ['PUT', 'https://api.spotify.com/v1/me/playlists'],
  ]) {
    assert.throws(
      () => assertAllowedSpotifyRequest(method, url),
      /Blocked Spotify API/,
      `${method} ${url}`,
    );
  }
});

test('no write-to-library or playback-control scope is requested', () => {
  for (const scope of SPOTIFY_SCOPES) {
    assert.ok(
      /-read(-|$)|^playlist-modify-(public|private)$/.test(scope),
      `unexpected scope: ${scope}`,
    );
  }
  for (const scope of [
    'user-library-modify',
    'user-modify-playback-state',
    'user-follow-modify',
    'ugc-image-upload',
    'app-remote-control',
    'streaming',
  ]) {
    assert.ok(!SPOTIFY_SCOPES.includes(scope), scope);
  }
});

// Values for a JSON-schema property: valid ones plus hostile strings.
const HOSTILE = [
  '../me/tracks',
  'abc/followers',
  'abc?x=1',
  'abc#',
  'a%2Fb',
  'spotify:playlist:abc',
  '',
];
function valuesFor(schema) {
  if (schema.anyOf) return schema.anyOf.flatMap(valuesFor);
  if (schema.enum) return schema.enum;
  switch (schema.type) {
    case 'string':
      return ['abc123', ...HOSTILE];
    case 'number':
    case 'integer':
      return [schema.minimum ?? 0, schema.maximum ?? 5, -1];
    case 'boolean':
      return [true, false];
    case 'array':
      return [
        valuesFor(schema.items ?? { type: 'string' }).slice(0, 3),
        ['spotify:episode:abc', 'spotify:playlist:abc', '../x'],
        [],
      ];
    default:
      return [undefined];
  }
}

function argumentSets(inputSchema) {
  const properties = inputSchema.properties ?? {};
  const required = inputSchema.required ?? [];
  const sets = [{}];
  const base = {};
  for (const key of required) base[key] = valuesFor(properties[key])[0];
  sets.push({ ...base });
  for (const [key, schema] of Object.entries(properties)) {
    for (const value of valuesFor(schema)) {
      sets.push({ ...base, [key]: value });
    }
  }
  return sets;
}

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
  test(`fuzzing every tool never sends a destructive request (${JSON.stringify(mode)})`, async (t) => {
    mockConfig(t);
    const blocked = captureBlocked(t);
    const requests = recordFetch(t);
    const client = await connect(t, mode);
    const { tools } = await client.listTools();
    let calls = 0;
    for (const tool of tools) {
      for (const args of argumentSets(tool.inputSchema)) {
        calls++;
        await client
          .request({
            method: 'tools/call',
            params: { name: tool.name, arguments: args },
          })
          .catch(() => {});
      }
    }
    assert.ok(calls > 150, `only ${calls} tool calls made`);
    // No tool may even attempt a blocked request, even if it hides the error.
    assert.deepEqual(blocked, [], 'a tool attempted a blocked request');
    const apiRequests = requests.filter((r) =>
      r.url.startsWith('https://api.spotify.com/'),
    );
    assert.ok(apiRequests.length > 50, 'tools did not reach the network');
    for (const request of apiRequests) {
      assert.ok(
        isAllowed(request),
        `disallowed request: ${request.method} ${request.url}`,
      );
    }
    const writes = new Set(
      apiRequests
        .filter((r) => r.method !== 'GET')
        .map((r) => `${r.method} ${new URL(r.url).pathname}`),
    );
    assert.deepEqual([...writes].sort(), [
      'POST /v1/me/playlists',
      'POST /v1/playlists/abc123/items',
    ]);
  });
}
