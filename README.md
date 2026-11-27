# Seclusa Transport

A live map of UK planes, buses, and trains that you can add to your phone or computer like a normal app.

No sign-up, no adverts, no tracking, and it never asks for your GPS location.

---

## How it works (in plain English)

1. Open the map, search for a UK town, station, or airport, and tap **Plane**, **Bus**, **Train**, or **All**.
2. Every transport button starts **switched off** when you open the app, so nothing is looked up until you tap one.
3. Because the web version is made for friends and family, it asks for a **shared password** first. Type it once on your phone and the app remembers it until you tap **Lock** or clear your saved data.

**What happens behind the scenes:**
- **The map** loads straight from OpenStreetMap — only the squares you are looking at right now.
- **Planes and trains** pass through a tiny helper running on Cloudflare. First, that helper checks your password. If it matches, it grabs one big picture of the whole UK and sends it to your phone, and your phone shows only the patch on your screen. The helper also remembers that UK picture for 30 to 60 seconds, so if five family members look at the same time, the free data services only get asked once.
- **Buses** (on the web version) load straight from `bustimes.org` once you zoom into a town or city.
- **Computer-only mode (no Cloudflare at all):** If you run the included local helper on your own computer instead of using the web link, your computer talks straight to the free public services itself — no password, no Cloudflare, and no `bustimes.org`.

---

## Why I made an exception here

Normally, I build every Seclusa app to be as simple and private as possible: plain files sitting on your device with no passwords and no servers in the middle. Apps like Notes and Calendar work completely offline, and Weather talks straight to one free weather service.

I had to make an exception for Transport for two reasons:

1. **Web browsers block direct lookups.** The free UK plane and train services do not let a normal web page talk to them directly from a phone browser. Without a small helper sitting in between, planes and trains simply will not load on a phone.
2. **Free daily limits.** The live feeds are provided free by volunteers and public bodies and have fair-use limits each day. Putting a shared password on the helper stops strangers and automated bots from burning through those free limits.

---

## Privacy and security — the good parts

- **No accounts, no adverts, no trackers.** Nothing follows you around, and nothing is sold or shared for advertising.
- **No GPS location.** The app never asks where you are. You type a town, station, or airport name instead, and the built-in UK place list lives inside the app itself so your place searches do not leave your device.
- **Nothing loads until you unlock and tap.** On the web version, neither the map nor any live transport loads until the right password is entered. Even after unlocking, Plane, Bus, and Train all start off.
- **The password is never in the public code.** It lives privately inside Cloudflare and is checked there before any live plane or train lookup happens. Changing the password in Cloudflare automatically locks existing phones the next time they open or refresh.
- **Whole-UK lookups for planes and trains.** Because the app fetches one whole-UK picture and picks out your screen area on your own device, the plane and train services never see which airport, flight, station, or town you zoomed into.
- **Short memory on your device.** Recent searches stay on your device only and delete themselves after 3 days. Tapping **Lock** or **Clear all saved data** wipes everything the app saved straight away.
- **Respectful of free public services.** Short-term remembering on the helper and on your phone means sliding the map around does not keep hitting the plane and train services over and over.

---

## Privacy and security — the downsides (honest trade-offs)

- **Live transport needs the internet.** Unlike offline Seclusa apps such as Notes or Calendar, live vehicle positions come from outside services, so requests have to leave your device whenever you turn a mode on.
- **Cloudflare sits in the middle on the web version.** Because the plane and train helper runs on Cloudflare, Cloudflare can see your internet address and when you check planes or trains (in the same way GitHub sees visits to the web page).
- **Buses on the web version share the area you look at.** To keep mobile data light without paying for a full server, the web version asks `bustimes.org` only for the patch of map you are zoomed into. That means `bustimes.org` (and Cloudflare in front of it) sees your internet address and roughly which town or area you are checking for buses.
- **OpenStreetMap sees which map squares you view.** Map squares are fetched straight from OpenStreetMap, so OpenStreetMap sees your internet address, which part of the map is on your screen, and that the page came from `ambr3.github.io` (OpenStreetMap requires web pages to share their site address — it never sees what you type into search).
- **Train dots are estimates, not live GPS.** Passenger trains in Britain do not share live GPS publicly. Each train marker is an estimate between the last station or signal passed and the next one. Always check station boards before travelling, and never use this app for navigation.
- **Want the strictest privacy?** Run the computer-only version below. That skips Cloudflare and `bustimes.org` completely, downloads whole-country files straight to your own computer, and keeps your map squares saved on your own hard drive.

---

## Using the app

### Web version (friends & family)
1. Open [https://ambr3.github.io/transport/](https://ambr3.github.io/transport/).
2. Enter the shared password and tap **Unlock**.
3. To add it to your phone’s home screen so it opens like a normal app, open your browser’s menu and choose **Add to Home Screen**.

### Run your own private copy on a computer (no password, no Cloudflare)
1. Download this project folder onto your computer.
2. Open a terminal inside the folder and run:
   ```bash
   python3 proxy/server.py
   ```
3. Open `http://127.0.0.1:8765/` in your browser. It only listens on your own computer — nothing else on your Wi-Fi or the internet can reach it.

### Set up your own friends-and-family web copy
1. Copy the contents of `worker/worker.js` into a free Cloudflare Worker.
2. In Cloudflare’s Worker settings (**Variables and Secrets**), add two entries:
   - `ACCESS_PASSPHRASE` — the shared password you want to give friends and family.
   - `ALLOWED_ORIGINS` — your GitHub Pages site address (for example `https://yourname.github.io`, with nothing after `.io`).
   - *(Optional)* If Planes ever hits a daily limit because of shared Cloudflare addresses, add a free key from [adsb.lol/mmb](https://www.adsb.lol/mmb) as `ADSB_API_KEY`.
3. Put your Cloudflare Worker web address into `static/js/config.js` (and tighten the matching line in `index.html`). Never put your password or any key in those files.
4. Upload the folder to GitHub and switch on **Settings → Pages** (`main` branch, root folder).

---

## Where the live data comes from

None of the live map or vehicle feeds are bundled into this app — they are fetched live from the free services below:

- **Maps — OpenStreetMap:** Map © OpenStreetMap contributors ([openstreetmap.org/copyright](https://www.openstreetmap.org/copyright)), Open Database Licence 1.0.
- **Planes (UK) — adsb.lol:** Public radio signals shared by volunteer receivers. Aircraft data © adsb.lol contributors, Open Database Licence 1.0. Provided as-is and not for navigation.
- **Buses (UK) — bustimes.org / UK Bus Open Data Service:** Web version loads live UK bus positions via `bustimes.org`; computer-only version loads England’s live bus file directly from the Department for Transport (`data.bus-data.dft.gov.uk`). Contains public sector information licensed under the Open Government Licence v3.0. Independent app — not run by the government, bustimes.org, or any bus company.
- **Trains (Great Britain) — railinfo.uk:** Estimated positions built from Network Rail and National Rail feeds. Powered by National Rail Enquiries. Data source: Rail Delivery Group. Contains public sector information licensed under the Open Government Licence v3.0. Independent app — please check station boards before travelling.

---

## Licence

This app’s source code is licensed under **GPL-3.0** — see [LICENSE.txt](LICENSE.txt).

In plain English: this software is free and open source. You are free to use it, read how it works, copy it, and change it. If you share your own changed version with other people, you must share it under the same free and open licence.

The live map and transport data belong to the services listed above under their own open licences.
