# robius-push-gateway

A [Matrix push gateway](https://spec.matrix.org/latest/push-gateway-api/) that runs as a Cloudflare
Worker, for Matrix apps that get push notifications with the `robius-push` crate from
[Robius](https://github.com/project-robius/robius). Project Robius and the GOSIM Foundation deploy
it on Cloudflare's free plan for [Robrix](https://github.com/project-robius/robrix), at
`https://push.robius.rs/_matrix/push/v1/notify`. Older versions of Robrix use its other address,
`https://robius-push-gateway.gosim-foundation.workers.dev/_matrix/push/v1/notify`.

Homeservers can't send pushes to Apple's Push Notification service (APNs) or to Firebase Cloud
Messaging (FCM), which only take pushes signed with the app developer's keys. So each pusher names
a push gateway, the homeserver sends it the notifications, and the gateway forwards them. This one
holds the app's APNs key and a VAPID key that the app's Android devices register with. The pushers
use the `event_id_only` format, so the gateway only sees room and event IDs (and unread counts).
The app fetches and decrypts the message itself.

UnifiedPush distributors, such as ntfy, bring their own gateway, so Android devices that use one
don't need this.

## What it supports

- **APNs, for iOS and macOS.** Pushers with the app ID `<bundle id>.apns` go to APNs's production
  servers, and those with `<bundle id>.apns.dev` to its sandbox, for the bundle IDs in
  `APNS_TOPICS`. The push is an alert made of the pusher's `default_payload` plus `room_id` and
  `event_id`, as Sygnal sends for `event_id_only` pushers, and `sent_at`, when the gateway sent it.
  Its priority is always 10, because APNs holds back pushes with a lower one while the app isn't in
  front, and drops all but the newest.
- **FCM Web Push, for Android with Google Play services.** Pushers with the app ID
  `<app id>.webpush` and an endpoint on `https://fcm.googleapis.com/fcm/send/` as the pushkey go to
  FCM. The push is the notification JSON with only that device in it, as UnifiedPush's Matrix
  gateway sends. It's signed with the gateway's VAPID key (RFC 8292), and encrypted for the device
  (RFC 8291) when the pusher's data has `p256dh` and `auth`. Notifications that name an event and
  aren't low priority get `Urgency: high`, which lets Android start the app in the background right
  away.

Pushers that can never work, such as those with other app IDs, other endpoints or bundle IDs not in
`APNS_TOPICS`, are answered as `rejected`, and so are devices that APNs or FCM say are gone: the
homeserver then deletes those pushers. Other failures answer 502, so the homeserver sends the
notification again later. While a device is offline, APNs and FCM keep a push for up to 28 days,
though APNs only keeps the newest one for each app. Pushes over 4096 bytes aren't sent, since APNs and
FCM refuse them.

Homeservers also send badge updates, which don't name an event: they say that the number of rooms with
unread messages changed, for example because the user read some on another device. FCM gets those like
any other notification, with `Urgency: normal`. APNs only gets them for pushers with a `badge_payload`,
and only keeps them for a device that's offline if the pusher asks for that with `keep_badge_updates`.
After an error, homeservers don't send a badge update again, so the gateway tries up to four times.
The gateway never sets the app's badge itself.

Homeservers call a notification low priority (`"prio": "low"`) if its push rule has no sound, which by
default goes for messages in unencrypted rooms with more than two people. A sleeping Android device may
only get those once it wakes up. If an app makes a sound for them anyway, its pusher can ask for all of
its notifications right away, with `"prio": "high"` in its data.

## Deploying it

You need Node.js 22.19 or newer (`brew install node`), a Cloudflare account (the free plan is
enough), and two keys:

- an APNs key: a `.p8` file from the Apple Developer portal, under Certificates, IDs & Profiles →
  Keys, with Apple Push Notifications service enabled. One key works for both APNs environments and
  all of its team's apps.
- a VAPID key pair, with the private key in a file.

Keep the key files outside this repository. The GOSIM deployment keeps them in
`~/apns/AuthKey_SU7V2FR6S5.p8` and `~/apns/robrix_vapid_private_key.txt`, the paths in the
commands below. For a deployment of your own, put your values in `wrangler.toml` (see
[Settings](#settings)), and change or remove its `routes` line, which has GOSIM's domain. This
creates a VAPID key pair: it writes the private key to the file you name, and prints the public
key.

```sh
node -e '
const { generateKeyPairSync } = require("node:crypto");
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
require("node:fs").writeFileSync(process.argv[1], privateKey.export({ format: "jwk" }).d, { mode: 0o600, flag: "wx" });
console.log(publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64url"));
' ~/vapid_private_key.txt
```

Then, in a clone of this repository:

```sh
npm ci                      # installs Wrangler, Cloudflare's command-line tool, in node_modules
npx wrangler login          # logs in to the Cloudflare account in your browser
npx wrangler deploy         # deploys the Worker and prints its address
npx wrangler secret put APNS_KEY < ~/apns/AuthKey_SU7V2FR6S5.p8
npx wrangler secret put VAPID_PRIVATE_KEY < ~/apns/robrix_vapid_private_key.txt
```

The gateway is then at `https://robius-push-gateway.<subdomain>.workers.dev/_matrix/push/v1/notify`,
where the subdomain is the Cloudflare account's. On a new account, the first deploy names it after
the Worker, `robius-push-gateway`, and prints a link to change it (GOSIM's is `gosim-foundation`).
Change it before any app uses the address. Each `secret put` deploys the Worker again with that
secret. The first deploy also creates a Durable Object, which signs the APNs tokens for all of the
Worker's instances. That's included in the free plan too.

To also serve it on a domain whose zone is in the same Cloudflare account, like GOSIM's
push.robius.rs, first turn off two of the zone's settings, both under Security → Settings:

- **Bot Fight Mode** challenges requests that look automated, like a homeserver's POSTs, and can't
  be skipped for one path.
- **Browser Integrity Check** blocks requests with a missing or unusual `User-Agent`, which a
  homeserver may send. It's on by default, and always on for workers.dev addresses.

Then put your domain in the `routes` line of `wrangler.toml`, and run `npx wrangler deploy` again.
The workers.dev address keeps working (`workers_dev = true`). Pushers keep the address their app
set, so keep every address that released apps use working.

## Checking that it works

```sh
GATEWAY=https://robius-push-gateway.<subdomain>.workers.dev/_matrix/push/v1/notify
curl $GATEWAY
```

This answers `{"unifiedpush":{"gateway":"matrix"}}`. Then send it a made-up device for each
service, with a bundle ID from `APNS_TOPICS` (here `rs.robius.robrix`):

```sh
curl -X POST $GATEWAY -d '{"notification":{"event_id":"$test","room_id":"!test:example.org","devices":[
  {"app_id":"rs.robius.robrix.apns","pushkey":"q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=",
   "data":{"default_payload":{"aps":{"mutable-content":1,"alert":{"body":"New message"}}}}}]}}'
curl -X POST $GATEWAY -d '{"notification":{"event_id":"$test","room_id":"!test:example.org","devices":[
  {"app_id":"rs.robius.robrix.webpush","pushkey":"https://fcm.googleapis.com/fcm/send/test","data":{}}]}}'
```

Both must answer `{"rejected":[...]}` with the pushkey you sent: the gateway reached Apple and
Google with working keys, and they said the device doesn't exist. If one answers
`Couldn't send the push` instead, run `npx wrangler tail` and send it again to see why:

- `APNs answered 403 InvalidProviderToken`: the APNs key, `APNS_KEY_ID` or `APNS_TEAM_ID` is
  wrong.
- `Invalid PKCS8 input` or `Invalid EC key in JSON Web Key`: the `APNS_KEY` secret isn't the `.p8`
  file, or the `VAPID_PRIVATE_KEY` secret doesn't match `VAPID_PUBLIC_KEY`.
- A network error for APNs: the Worker can't reach APNs over HTTP/2, which APNs requires. It
  could when this was written. If that changes, run [Sygnal](#sygnal-instead) for APNs.

The dashboard keeps the Worker's own logs of the last few days too, on its Observability page: the
pushes that failed or were rejected. It doesn't keep Cloudflare's log of every request, since that
has the sender's IP address (`invocation_logs = false` in `wrangler.toml`).
`npx wrangler dev` runs the gateway on your computer at
`http://localhost:8787/_matrix/push/v1/notify`, with secrets from a `.dev.vars` file, but it can't
reach APNs there.

## Settings

Secrets are set with `npx wrangler secret put <name>`. The other settings are in `wrangler.toml`,
with the GOSIM deployment's values: change them there and run `npx wrangler deploy`. None of them
is secret: push requests and app builds contain them.

| Name | Where | What |
|---|---|---|
| `APNS_KEY` | secret | The APNs key file (`.p8`) |
| `APNS_KEY_ID` | `wrangler.toml` | Its key ID |
| `APNS_TEAM_ID` | `wrangler.toml` | The Apple team it belongs to |
| `APNS_TOPICS` | `wrangler.toml` | The bundle IDs that the gateway sends APNs pushes for, separated by commas. They must be that team's. |
| `VAPID_PRIVATE_KEY` | secret | The VAPID private key, base64url |
| `VAPID_PUBLIC_KEY` | `wrangler.toml` | The VAPID public key, base64url, which apps register with Google Play services |
| `VAPID_SUBJECT` | `wrangler.toml` | A contact for push services, a `mailto:` or `https:` URL |

## How apps use it

An app sets a pusher (`POST /_matrix/client/v3/pushers/set`) for each account on each device, with
`kind` `http`, `data.url` the gateway's address (`https://<host>/_matrix/push/v1/notify`), and
`data.format` `event_id_only`. With `data.prio` `high`, low-priority notifications come right away on
Android too.

For APNs (iOS and macOS):

- `app_id`: `<bundle id>.apns` for builds signed for distribution (TestFlight, the App Store,
  Developer ID), or `<bundle id>.apns.dev` for builds signed for development and the simulator.
- `pushkey`: the device token's bytes in padded base64, as Sygnal takes them. Hex also works here.
- `data.default_payload` (optional): a JSON object, which the gateway adds `room_id`, `event_id`, and
  `sent_at` (in milliseconds since the Unix epoch) to. A notification service extension only runs if its
  `aps` has `"mutable-content": 1` and an alert. Robrix, for example, uses
  `{"aps":{"mutable-content":1,"alert":{"body":"New message"}}}`.
- `data.badge_payload` (optional): a JSON object, which the gateway only adds `sent_at` to, for badge
  updates. With `"mutable-content": 1` and an alert, it also runs the extension, which can then take down
  the notifications of what the user read on another device, and hide the push itself.
- `data.keep_badge_updates` (optional): `true` if APNs should also keep badge updates for a device that's
  offline. Since it only keeps the newest push, that can take the place of the one for the newest message.
  So only set it if the app, once it gets a badge update with an old `sent_at`, asks the homeserver for the
  messages it missed.

For FCM (Android with Google Play services):

- `app_id`: `<app id>.webpush`.
- `pushkey`: the endpoint, `https://fcm.googleapis.com/fcm/send/<token>`.
- `data.p256dh` and `data.auth`: the endpoint's public key and auth secret, base64url. Without them,
  the push goes unencrypted, and Google can read its room and event IDs.

With robius-push, `PushEvent::NewEndpoint` brings these:

- `Endpoint::Apns { token, environment, topic }`: `topic` is the bundle ID, `environment` is
  `Production` (`.apns`) or `Development` (`.apns.dev`), and `token` is the token in hex.
- `Endpoint::WebPush { url, public_key, auth }`: `url` is the pushkey, `public_key` goes in
  `p256dh`, and `auth` in `auth`. Google Play services gives endpoints for this gateway when the
  app registers with its VAPID public key:

```rust
use robius_push::{FcmGateway, RegisterOptions};

let options = RegisterOptions::new().fcm_gateway(FcmGateway {
    // VAPID_PUBLIC_KEY in wrangler.toml.
    vapid_public_key: "BPJk2uuKRooJE1JaqtCmixoJUNcf2Oivz9PRk3mbJ31c92m96hLUafyqtVC1VB17WdF7FZOqtxdk3eWbSiG8ths".into(),
    endpoint_template: "https://fcm.googleapis.com/fcm/send/{token}".into(),
});
robius_push::register("@alice:example.org", options)?;
```

Use `fcm_gateway`, not `RegisterOptions::vapid_public_key`: robius-push also gives that key to
UnifiedPush distributors, which may then refuse the homeserver's unsigned pushes. Only point
pushers for endpoints on `https://fcm.googleapis.com/fcm/send/` here. A UnifiedPush distributor's
endpoints use its own gateway: this one rejects them, and the homeserver would delete the pusher.

Robrix sets its pushers this way: APNs pushers on iOS and macOS, and, on Android with Google Play
services, FCM pushers registered with this VAPID public key and sent here with `p256dh` and `auth`.

## Keeping the keys

Cloudflare never shows a secret again, and Apple lets you download an APNs key only once, so keep
backups of both key files outside this repository. Neither key expires.

- A new APNs key only needs new `APNS_KEY` and `APNS_KEY_ID` values. Devices keep working.
- A new VAPID key pair needs app builds with the new public key, and every Android device has to
  register again: FCM only takes pushes signed with the key that the device registered with. Until
  then, its pushes fail.

## Limits

- **Cloudflare's free plan** allows 100,000 requests a day (homeservers send one per notification
  and device) and 10 ms of CPU time per request. A push takes about 1–2 ms. Past the daily limit,
  requests fail until midnight UTC, and homeservers try them again later. Anyone can POST to the
  gateway, so a flood could use up a day's requests: a rate-limiting rule on a custom domain, or
  the Workers Paid plan, prevents that.
- **Notification service extensions on iOS** can't drop a push without Apple's notification
  filtering entitlement (`com.apple.developer.usernotifications.filtering`, granted on request).
  So pushes for events that an app wouldn't show, like encrypted events that turn out not to
  notify once decrypted, still show the `default_payload`'s alert, e.g. "New message".

## Sygnal instead

[`sygnal/`](sygnal/README.md) has a config for running [Sygnal](https://github.com/element-hq/sygnal)
on a server of your own instead. It only sends to APNs, for the same pushers, so FCM pushers still
need this Worker.
