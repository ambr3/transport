# Public Transport PWA (Draft)

Local-only, privacy-focused UK transport map PWA (planes, buses, and trains) built with plain HTML, CSS, JavaScript, and a Python standard-library proxy bound strictly to `127.0.0.1`.

See `PLAN.md` for architecture, privacy boundaries, and provider roadmap.

## Run locally

```bash
python3 proxy/server.py --port 8765
```

Then open `http://127.0.0.1:8765/` in a browser on this machine (use another port such as `--port 8785` if `8765` is busy).

Options:
- `--port 8765` — port on `127.0.0.1` (non-loopback hosts are refused)
- `--demo` — use local UK stand-in vehicles for all modes instead of live feeds
- `--offline-tiles` — serve only cached tiles from `.cache/tiles` without fetching from OpenStreetMap
- `--tile-url "https://..."` — custom XYZ PNG tile server template (recommended if self-hosting for multiple users, per OpenStreetMap Tile Usage Policy)
- `--plane-url "https://..."` — custom `readsb` / ADSBx-v2 JSON URL (defaults to `adsb.lol`; easily swapped to `https://opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{dist}` or a local USB SDR receiver like `http://127.0.0.1:8080/data/aircraft.json`)

## Active data sources, licences & GPL notes

App source code (**GPL-3.0**, see [LICENSE.txt](LICENSE.txt)) and live runtime data are separate: none of these feeds are bundled into the app repository, and each user's local `127.0.0.1` proxy fetches them directly only when that mode is toggled on.

- **Map tiles — OpenStreetMap (`ODbL 1.0`):** Only tiles actively viewed on screen are fetched from `tile.openstreetmap.org` and cached locally in `.cache/tiles/` for 14 days (no bulk downloading or offline prefetching, per the OSMF Tile Usage Policy). Override with `--tile-url` if self-hosting for multiple users. Attribution: *Map © OpenStreetMap contributors (`openstreetmap.org/copyright`)*.
- **Planes (UK) — `adsb.lol` (`ODbL 1.0`, default) or local `readsb`:** Generic `readsb` / ADSBx-v2 adapter. Fetches one fixed UK-wide 250 NM circle (`54.0°N, 2.2°W`), cached for 35 s, and filters locally on this device. Free keyless tier on `adsb.lol` is 500 requests/day per IP with automatic HTTP `429` backoff. Swappable via `--plane-url` to a local USB SDR `readsb`/`tar1090` receiver (zero internet traffic) or `adsb.fi` (*note: `adsb.fi` is personal, non-commercial use only*).
- **Buses (England) — DfT Bus Open Data Service (`OGL v3.0`):** Downloads the national SIRI-VM ZIP snapshot (`data.bus-data.dft.gov.uk/avl/download/bulk_archive`), cached for 35 s, drops reports older than 15 min, and filters locally. Attribution: *Contains public sector information licensed under the Open Government Licence v3.0. Source: Department for Transport (`data.bus-data.dft.gov.uk`).*
- **Trains (Great Britain) — `railinfo.uk` (Network Rail & National Rail Darwin):** Downloads the whole-GB estimated-positions snapshot (`api.railinfo.uk/map/trains`, free fair-use community API at 240 req/min/IP, no formal standalone licence file or SLA), cached for 30 s, and filters locally. Positions are timing-point estimates, not GPS. Upstream attributions: *Powered by National Rail Enquiries. Data source: Rail Delivery Group. Contains public sector information licensed under the Open Government Licence v3.0.*

All transport modes start **off** on launch so no transport feed is fetched until you toggle `Bus`, `Train`, `Plane`, or `All`.

## Deploy on GitHub Pages + Cloudflare Worker (friends & family)

GitHub Pages cannot run `proxy/server.py`, and browsers block direct calls to `adsb.lol`, `railinfo.uk`, and the DfT bus ZIP via CORS. To share this PWA as a phone link with friends and family while protecting upstream API limits, deploy the tiny passphrase-gated Worker in `worker/`:

1. **Create the Cloudflare Worker** from `worker/worker.js` (either paste `worker/worker.js` in the Cloudflare Dashboard or run `npx wrangler deploy` inside `worker/`).
2. **Set Worker variables and secrets** (in Cloudflare Dashboard → *Settings → Variables and Secrets*, or via `wrangler secret put`):
   - `ACCESS_PASSPHRASE` *(secret, required)* — shared friends-and-family passphrase; checked server-side before any upstream call or cache read.
   - `ALLOWED_ORIGINS` *(var, required)* — your exact GitHub Pages origin, e.g. `https://<username>.github.io` (no trailing slash).
   - `ADSB_API_KEY` *(secret, optional, recommended)* — free key from `https://www.adsb.lol/mmb` (500/day anonymous or 1,000/day adhoc) so your quota is independent of shared Cloudflare IPs.
   - `PLANE_CACHE_TTL_SEC` *(optional, default `60`)* and `TRAIN_CACHE_TTL_SEC` *(optional, default `30`)*.
3. **Point the PWA at your Worker:** set `workerUrl` in `static/js/config.js` to your Worker URL (e.g. `https://seclusa-transport-proxy.<subdomain>.workers.dev`). Never put the passphrase or any API key in `static/js/config.js`.
4. *(Optional hardening)* Replace `https://*.workers.dev` in `index.html`’s `Content-Security-Policy` with your exact Worker origin.
5. **Upload to GitHub Pages** (repo root). On `127.0.0.1` the app continues using `proxy/server.py`; on GitHub Pages it shows the passphrase lock screen first, then loads OpenStreetMap tiles directly (`strict-origin-when-cross-origin` Referer per OSM policy), UK planes and GB trains through your Worker, and UK buses from `bustimes.org` when zoomed in.

## Run tests

```bash
node --test test/*.test.mjs
python3 -m unittest discover -s proxy/tests -v
```
