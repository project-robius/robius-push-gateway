// A Matrix push gateway, as a Cloudflare Worker. See README.md.
//
// Homeservers POST notifications here (https://spec.matrix.org/latest/push-gateway-api/). The apps'
// pushers use the `event_id_only` format, so a notification only names a room and an event, and the
// app fetches and decrypts the message itself. Each device in a notification names its pusher's app
// ID, which says where the push goes:
// - `<topic>.apns` and `<topic>.apns.dev`: Apple's push service (APNs), production and sandbox, for
//   iOS and macOS. The pushkey is the device token, and the topic is the app's bundle ID.
// - `<app id>.webpush`: Web Push to Firebase Cloud Messaging (FCM), for Android with Google Play
//   services. The pushkey is an FCM endpoint registered with this gateway's VAPID key.
// Pushkeys that can never work are answered as `rejected`, so the homeserver deletes their pushers.

import { DurableObject } from 'cloudflare:workers';

const NOTIFY_PATH = '/_matrix/push/v1/notify';

// How long APNs and FCM keep a push for a device that's offline: 28 days, the most that FCM allows.
// APNs only keeps the newest one for each app, but the app can ask the homeserver for the others then.
const PUSH_TTL_SECONDS = 28 * 24 * 60 * 60;
// Homeservers send one device per notification. This bounds the requests one notification makes
// (the free plan allows 50).
const MAX_DEVICES = 20;
// How long APNs or FCM get to answer before the homeserver is told to try again later.
const SEND_TIMEOUT_MS = 10_000;
// Homeservers send a notification again after an error, but never a badge update, so the gateway tries
// those again itself, after each of these delays. That fits into the 60 seconds that Synapse waits.
const BADGE_UPDATE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
// APNs and FCM refuse bigger payloads.
const APNS_MAX_PAYLOAD_BYTES = 4096;
const WEB_PUSH_MAX_BODY_BYTES = 4096;
// APNs answers these (with 400) for tokens that will never work for the app ID's topic; 410 means
// the app was uninstalled.
const APNS_TOKEN_ERRORS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);
// The only host the gateway posts Web Push messages to, so it can't be made to send requests anywhere.
const FCM_ORIGIN = 'https://fcm.googleapis.com';

const SENT = 'sent';
const SKIPPED = 'skipped';
const REJECTED = 'rejected';

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== NOTIFY_PATH) {
      return jsonResponse(404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' });
    }
    if (request.method === 'GET') {
      // What UnifiedPush's Matrix gateways answer. Handy to check that the gateway is up.
      return jsonResponse(200, { unifiedpush: { gateway: 'matrix' } });
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { errcode: 'M_NOT_JSON', error: 'The body is not JSON' });
    }
    const notification = body?.notification;
    const devices = notification?.devices;
    if (!Array.isArray(devices) || devices.length === 0 || devices.length > MAX_DEVICES) {
      return jsonResponse(400, {
        errcode: 'M_BAD_JSON',
        error: `notification.devices must list 1 to ${MAX_DEVICES} devices`,
      });
    }

    const send = isBadgeUpdate(notification) ? sendBadgeUpdate : sendToDevice;
    const results = await Promise.allSettled(devices.map((device) => send(notification, device, env)));
    const rejected = [];
    let failed = false;
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        failed = true;
        console.error(`Couldn't push to ${describe(devices[index])}: ${result.reason}`);
      } else if (result.value === REJECTED) {
        rejected.push(devices[index].pushkey);
      }
    });
    // An error makes the homeserver send the notification again later.
    if (failed) {
      return jsonResponse(502, { errcode: 'M_UNKNOWN', error: "Couldn't send the push" });
    }
    return jsonResponse(200, { rejected });
  },
};

// Returns whether a notification only says that the number of rooms with unread messages changed, for
// example because the user read some on another device. Such a badge update doesn't name an event.
function isBadgeUpdate(notification) {
  return typeof notification.event_id !== 'string';
}

async function sendBadgeUpdate(notification, device, env) {
  for (const delay of BADGE_UPDATE_RETRY_DELAYS_MS) {
    try {
      return await sendToDevice(notification, device, env);
    } catch (error) {
      console.warn(`Pushing to ${describe(device)} again in ${delay} ms: ${error}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return sendToDevice(notification, device, env);
}

async function sendToDevice(notification, device, env) {
  if (typeof device?.pushkey !== 'string') {
    return SKIPPED;
  }
  const appId = typeof device.app_id === 'string' ? device.app_id : '';
  const apns = /^(.+)\.apns(\.dev)?$/.exec(appId);
  if (apns) {
    const [, topic, sandbox] = apns;
    // APNs takes any topic of the key's team, so only push for the apps this gateway is for.
    const topics = (env.APNS_TOPICS ?? '').split(/[\s,]+/).filter(Boolean);
    if (topics.length === 0) {
      throw new Error('APNs is not set up: set APNS_TOPICS');
    }
    if (!topics.includes(topic)) {
      return reject(device, `topic ${topic} isn't in APNS_TOPICS`);
    }
    return sendApns(notification, device, topic, Boolean(sandbox), env);
  }
  if (appId.endsWith('.webpush')) {
    return sendWebPush(notification, device, env);
  }
  return reject(device, 'unknown app ID');
}

// Returns whether a notification can wait until a sleeping Android device wakes up. Homeservers say so
// if its push rule has no sound, but the pusher can ask for all of its notifications right away.
function canWait(notification, device) {
  return notification.prio === 'low' && device.data?.prio !== 'high';
}

// APNs

async function sendApns(notification, device, topic, sandbox, env) {
  // Only pushers that say what to send for a badge update get those.
  const isBadge = isBadgeUpdate(notification);
  if (isBadge && device.data?.badge_payload === undefined) {
    return SKIPPED;
  }
  const token = parseApnsToken(device.pushkey);
  if (!token) {
    return reject(device, 'not an APNs device token');
  }
  const payloadKey = isBadge ? 'badge_payload' : 'default_payload';
  const pusherPayload = device.data?.[payloadKey] ?? {};
  if (!isObject(pusherPayload)) {
    return reject(device, `${payloadKey} is not an object`);
  }
  // What Sygnal sends for `event_id_only` pushers: the pusher's default payload (e.g. an alert that
  // the app's notification service extension replaces), plus the IDs the app reads. With `sent_at`, the
  // app can tell whether the push had to wait for the device, and so may have taken the place of others.
  const payload = JSON.stringify({
    ...pusherPayload,
    room_id: notification.room_id,
    event_id: notification.event_id,
    sent_at: Date.now(),
  });
  if (new TextEncoder().encode(payload).length > APNS_MAX_PAYLOAD_BYTES) {
    // The IDs count too, so other notifications may fit. Retrying this one wouldn't help.
    console.warn(`Dropped a notification too big for APNs for ${describe(device)}`);
    return SKIPPED;
  }

  // While a device is offline, APNs only keeps the newest push for each app. A badge update would take
  // the place of the newest message there, so it's only kept if the app then gets its messages itself.
  const isKept = !isBadge || device.data.keep_badge_updates === true;

  const { jwt, port } = await getApnsJwt(env);
  const host = sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const response = await fetch(`https://${host}:${port}/3/device/${token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${jwt}`,
      // Notification service extensions only run for alerts.
      'apns-push-type': 'alert',
      // Even if the homeserver says it's low priority: APNs holds back anything below 10 while the app
      // isn't in front, and only keeps the newest one for each app, so the others would never show.
      'apns-priority': '10',
      'apns-topic': topic,
      // With 0, APNs only tries once.
      'apns-expiration': isKept ? String(Math.floor(Date.now() / 1000) + PUSH_TTL_SECONDS) : '0',
      'content-type': 'application/json',
    },
    body: payload,
    // Only ever send to APNs: a redirect is an error.
    redirect: 'manual',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (response.ok) {
    return SENT;
  }
  const reason = (await response.json().catch(() => null))?.reason;
  if (response.status === 410 || (response.status === 400 && APNS_TOKEN_ERRORS.has(reason))) {
    return reject(device, `APNs answered ${response.status} ${reason}`);
  }
  throw new Error(`APNs answered ${response.status} ${reason ?? ''}`);
}

// Returns the device token in a pushkey as hex. Pushkeys are the token's bytes in base64, as Sygnal
// takes them, or hex. Base64 of a real token (32 bytes or more) has padding or letters past `f`,
// all but certainly, so a pushkey of hex digits is taken as hex.
function parseApnsToken(pushkey) {
  if (/^(?:[0-9a-f]{2})+$/i.test(pushkey)) {
    return pushkey.toLowerCase();
  }
  const bytes = decodeBase64(pushkey);
  return bytes?.length ? Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') : null;
}

// APNs takes a token for up to an hour. The gateway uses a new one every 30 minutes.
const APNS_JWT_PERIOD_SECONDS = 30 * 60;
let apnsJwt = { iat: 0 };

// Returns the token for APNs, and which of APNs's ports to use with it.
//
// On each connection, APNs only takes a new token every 20 minutes, and refuses pushes with any other
// (429 TooManyProviderTokenUpdates). Cloudflare sends the pushes of several Worker instances over the
// same connections, and a connection may only be a minute old when the next token is due. So:
// - All instances use the same token. ECDSA signatures are random, so tokens that the instances sign
//   themselves would differ. That's why a Durable Object signs them.
// - Every other token goes to APNs's second port, 2197. So each connection only gets a new token every
//   hour, and has had the one before for at least 30 minutes.
async function getApnsJwt(env) {
  if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) {
    throw new Error('APNs is not set up: set APNS_KEY, APNS_KEY_ID and APNS_TEAM_ID');
  }
  if (Date.now() / 1000 >= apnsJwt.iat + APNS_JWT_PERIOD_SECONDS) {
    // The name changes with the settings, so a token signed with an old key is never used again.
    const settings = new TextEncoder().encode([env.APNS_KEY, env.APNS_KEY_ID, env.APNS_TEAM_ID].join());
    const name = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', settings)));
    apnsJwt = await env.APNS_JWT_SIGNER.getByName(name).getJwt();
  }
  return { jwt: apnsJwt.jwt, port: (apnsJwt.iat / APNS_JWT_PERIOD_SECONDS) % 2 ? 2197 : 443 };
}

// Signs the tokens for APNs for all of the Worker's instances.
export class ApnsJwtSigner extends DurableObject {
  async getJwt() {
    // One call at a time, so that two calls can't sign different tokens.
    return this.ctx.blockConcurrencyWhile(async () => {
      const iat = Math.floor(Date.now() / 1000 / APNS_JWT_PERIOD_SECONDS) * APNS_JWT_PERIOD_SECONDS;
      let saved = await this.ctx.storage.get('jwt');
      if (!saved || saved.iat < iat) {
        saved = { iat, jwt: await signApnsJwt(this.env, iat) };
        await this.ctx.storage.put('jwt', saved);
      }
      return saved;
    });
  }
}

async function signApnsJwt(env, iat) {
  // The .p8 file is a PKCS #8 key in PEM. Accept it with escaped line breaks too.
  const key = await crypto.subtle.importKey(
    'pkcs8',
    decodeBase64(env.APNS_KEY.replace(/\\n/g, '\n').replace(/-----[^-]+-----|\s/g, '')),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  return signJwt(key, { alg: 'ES256', kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat });
}

// Web Push (FCM)

async function sendWebPush(notification, device, env) {
  const endpoint = parseFcmEndpoint(device.pushkey);
  if (!endpoint) {
    return reject(device, 'not an FCM Web Push endpoint');
  }
  // What UnifiedPush's Matrix gateway sends, which robius-push hands to the app as it is: the
  // notification with only this device in it.
  let body = new TextEncoder().encode(JSON.stringify({ notification: { ...notification, devices: [device] } }));
  const { p256dh, auth } = device.data ?? {};
  if (typeof p256dh === 'string' && typeof auth === 'string') {
    try {
      body = await encryptWebPush(body, decodeBase64(p256dh), decodeBase64(auth));
    } catch {
      return reject(device, 'p256dh or auth is invalid');
    }
  }
  if (body.length > WEB_PUSH_MAX_BODY_BYTES) {
    // Only notifications in the full format get this big. Retrying wouldn't help.
    console.warn(`Dropped a notification too big for Web Push for ${describe(device)}`);
    return SKIPPED;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: await getVapidAuthorization(env),
      // Also for plaintext, like UnifiedPush's Matrix gateway: FCM wants it, and a body that can't
      // be decrypted reaches the app as it is.
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(PUSH_TTL_SECONDS),
      // High-priority messages let the app work in the background at once (Android's temporary
      // allowlist); normal ones may wait while the device dozes. Badge updates (no event) can wait,
      // and FCM demotes apps whose high-priority messages show nothing.
      urgency: notification.event_id && !canWait(notification, device) ? 'high' : 'normal',
    },
    body,
    // Only ever send to FCM: a redirect is an error.
    redirect: 'manual',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (response.ok) {
    return SENT;
  }
  // FCM forgets endpoints whose registration was deleted or expired.
  if (response.status === 404 || response.status === 410) {
    return reject(device, `FCM answered ${response.status}`);
  }
  throw new Error(`FCM answered ${response.status} ${(await response.text()).slice(0, 200)}`);
}

function parseFcmEndpoint(pushkey) {
  try {
    const url = new URL(pushkey);
    if (url.origin === FCM_ORIGIN && url.pathname.startsWith('/fcm/send/') && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Not a URL.
  }
  return null;
}

// Encrypts `plaintext` for a Web Push subscription's keys, as one `aes128gcm` record (RFC 8291).
async function encryptWebPush(plaintext, uaPublic, authSecret) {
  if (uaPublic?.length !== 65 || authSecret?.length !== 16) {
    throw new Error('wrong key length');
  }
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, ecdh, false, []);
  // A new key pair and salt for every message.
  const asKeys = await crypto.subtle.generateKey(ecdh, false, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ecdhSecret = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256);
  const keyInfo = concat(new TextEncoder().encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // The record is the plaintext and the last record's delimiter (2), without padding.
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, concat(plaintext, [2]));
  // The header: salt, record size (4096), key ID length, key ID (the sender's public key).
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, new Uint8Array(ciphertext));
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// FCM takes VAPID tokens (RFC 8292) that expire within a day. Sign one for 12 hours, and a new one
// when it has less than an hour left.
const VAPID_TOKEN_SECONDS = 12 * 60 * 60;
let vapidKey;
let vapid = { expires: 0, authorization: '' };

async function getVapidAuthorization(env) {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY || !env.VAPID_SUBJECT) {
    throw new Error('Web Push is not set up: set VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY and VAPID_SUBJECT');
  }
  const now = Math.floor(Date.now() / 1000);
  if (vapid.expires - now < 60 * 60) {
    const publicKey = env.VAPID_PUBLIC_KEY.trim();
    if (!vapidKey) {
      const point = decodeBase64(publicKey);
      const jwk = {
        kty: 'EC',
        crv: 'P-256',
        d: env.VAPID_PRIVATE_KEY.trim().replace(/=+$/, ''),
        x: encodeBase64Url(point.subarray(1, 33)),
        y: encodeBase64Url(point.subarray(33, 65)),
      };
      vapidKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    }
    const expires = now + VAPID_TOKEN_SECONDS;
    const claims = { aud: FCM_ORIGIN, exp: expires, sub: env.VAPID_SUBJECT };
    const jwt = await signJwt(vapidKey, { typ: 'JWT', alg: 'ES256' }, claims);
    vapid = { expires, authorization: `vapid t=${jwt}, k=${publicKey}` };
  }
  return vapid.authorization;
}

// Helpers

async function signJwt(key, header, claims) {
  const encodeJson = (value) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${encodeJson(header)}.${encodeJson(claims)}`;
  // WebCrypto's ECDSA signatures are r and s, as ES256 wants them.
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return `${input}.${encodeBase64Url(new Uint8Array(signature))}`;
}

// Decodes base64 or base64url, with or without padding, or returns null.
function decodeBase64(text) {
  try {
    return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts) {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function reject(device, why) {
  console.warn(`Rejected ${describe(device)}: ${why}`);
  return REJECTED;
}

// Pushkeys let anyone push to the device, so logs only show their end.
function describe(device) {
  return `${device?.app_id} pushkey …${String(device?.pushkey).slice(-6)}`;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
