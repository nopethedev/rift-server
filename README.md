# rift-server

Backend for [Rift Solo](https://github.com/nopethedev/rift-solo):

- **Accounts.** Sign up and sign in, so a library, playlists, likes, follows and taste sync between the phone and the desktop app.
- **Shared, anonymous cache.** Rift Solo apps share search results, "similar songs", Spotify imports, lyrics, artist data and CDN stream links. This means the free Lavalink nodes (which rate-limit hard) get asked much less.
- **Admin page** at `/admin`. It shows stats, lets you search users, sign out, disable or delete them, and clear the cache.

It's built with Node 22, Fastify, and SQLite through Node's built-in `node:sqlite`. There are no native modules and no build step.

## Run

```bash
npm install
ADMIN_PASSWORD=change-me npm start        # http://localhost:8787
```

Settings can go in a `.env` file next to `package.json`; it's loaded on start. On start, Fastify lists every address it's reachable at (`127.0.0.1`, your LAN IP...), which is normal for `0.0.0.0`.

Or with Docker:

```bash
docker build -t rift-server .
docker run -d -p 8787:8787 -v rift-data:/data -e ADMIN_PASSWORD=change-me rift-server
```

Put it behind HTTPS (Caddy, nginx, Cloudflare Tunnel...) and set `TRUST_PROXY=1`. Then, in Rift Solo, go to **Profile → Account → Sign up** and enter your server's address.

| Env | Default | |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | `SERVER_PORT` / `SERVER_IP` work too (hosting panels). |
| `DATA_DIR` | `./data` | Where `rift.db` lives (`DB_FILE` sets the exact path). |
| `ADMIN_PASSWORD` | – | Turns on `/admin`. When it's unset, the admin page is off. |
| `ALLOW_SIGNUPS` | `1` | Set `0` to close sign-ups. |
| `TRUST_PROXY` | – | Set `1` behind a reverse proxy, so client IPs are right. |

## API

Sign-in returns a bearer token. Send it as `Authorization: Bearer <token>`.

| | |
|---|---|
| `POST /v1/auth/signup` `{email, password, name?, device?}` | → `{token, user}` |
| `POST /v1/auth/signin` `{email, password, device?}` | → `{token, user}` |
| `POST /v1/auth/signout` | Ends this device's session. |
| `GET /v1/me`, `PATCH /v1/me` `{name?, password?, newPassword?}`, `DELETE /v1/me` | `DELETE` removes the account and all of its synced data. |
| `GET /v1/sync/:kind` | Returns `{version, data}`. `kind` is `library` or `settings`. |
| `PUT /v1/sync/:kind` `{baseVersion, data}` | → `{version}`, or **409** with the newer copy, which the app merges before trying again. |
| `GET /v1/cache/:ns?key=…`, `POST /v1/cache/:ns/lookup` `{keys}` | Shared cache reads. No account needed. |
| `PUT /v1/cache/:ns` `{key, value, expiresAt?}` | Shared cache writes. |

Sync conflicts are resolved in the app, item by item. Each like, playlist, playlist entry, follow and exclusion carries a "changed at" time, and the newer change wins, including removals.

## Privacy

- **Passwords** are stored with scrypt. **Session tokens** are stored only as SHA-256 hashes.
- **The cache isn't tied to accounts.** Entries carry no user id, cache keys are stored as hashes, and apps can opt out at any time (Profile → Account → *Share cache anonymously*). Entries expire on their own: streams after a few hours, searches after 3 days, and so on. Expired entries are removed every hour.
- **YouTube stream links are locked to one IP address.** Each link carries the `ip=` of the device that fetched it, and YouTube only lets that IP play it. The server therefore hands a locked link only to requests from that same IP (for example, your phone and PC on the same home network). Links that aren't locked, like SoundCloud's, are shared with everyone.

## Test

```bash
npm test
```
