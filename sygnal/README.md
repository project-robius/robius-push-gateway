# Running Sygnal instead

Instead of this repository's Cloudflare Worker, you can run
[Sygnal](https://github.com/element-hq/sygnal) 0.17.0 or newer on a server of your own, set up with
`sygnal.yaml` from this folder. It only sends to APNs, for iOS and macOS. It takes the same APNs
pushers as the Worker (see [How apps use it](../README.md#how-apps-use-it)), except that pushkeys
must be base64. Android devices with Google Play services still need the Worker.

1. In the Apple Developer portal, under Certificates, IDs & Profiles → Keys, create a key with
   Apple Push Notifications service (APNs) enabled and download its `.p8` file, or use the
   Worker's. One key works for both APNs environments and all of the team's apps.
2. Fill in `keyfile`, `key_id` and `team_id` in `sygnal.yaml`. It's set up for Robrix's bundle ID,
   `rs.robius.robrix`: for another app, use its bundle ID as the `topic` and in both app IDs
   (`<bundle id>.apns` and `<bundle id>.apns.dev`). For several apps, copy both entries for each.
3. Run Sygnal, for example with its container image, with the config and key in `/srv/sygnal`
   (set `bind_addresses` to `['0.0.0.0']` and `keyfile` to `/sygnal/AuthKey_<KEYID>.p8`):

   ```sh
   docker run -d --name sygnal --restart unless-stopped -p 127.0.0.1:5000:5000 \
       -v /srv/sygnal:/sygnal -e SYGNAL_CONF=/sygnal/sygnal.yaml matrixdotorg/sygnal
   ```

4. Serve it over HTTPS with a reverse proxy that forwards `/_matrix/push/v1/notify` to it, for
   example with Caddy:

   ```
   push.example.org {
       reverse_proxy /_matrix/push/v1/notify 127.0.0.1:5000
   }
   ```

The apps' APNs pushers then use `https://push.example.org/_matrix/push/v1/notify` as their
`data.url`.
