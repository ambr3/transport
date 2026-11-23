# Public transport PWA — start plan

Map layout shell in progress. API choices remain open.

## Opening layout

The first thing to shape is this layout. API choice is still open and comes after it.

The app opens on a live map using OpenStreetMap. Modes are plane, bus, and train. You can select all of them or one at a time. The map shows live data for the selected modes. Selecting a plane, bus, or train opens a card with that vehicle's data. There is a search bar to search for a transport.

Live trains and live buses give service info (where it is going, and how it is running). The main thing is where the vehicle is. Planes work like a flight tracker: position, callsign, height, and speed.

A one-station rail departures board is no longer the opening screen. This is not an airport departures board either.

The map is the view. It is not permission to read the device location. Place is typed search only: you type a station, stop, or airport. The app does not ask for GPS.

Until a feed is connected, the map, the mode controls, the search bar, and the card can be shaped with stand-in vehicles. Stand-ins are not live. The screen names a provider only when that provider was actually called. OpenStreetMap is named for the map.

## Decided

- **Region:** UK first. Rail, bus, and air in the UK come before any other country.
- **Opening screen:** the map layout above. Modes start off on open so no vehicle requests fire until you toggle Plane, Bus, Train, or All.
- **Map engine & tiles:** vanilla JS slippy-tile + Canvas map (zero external libraries). OpenStreetMap tiles are proxied and disk-cached locally through `127.0.0.1` (`/tiles/{z}/{x}/{y}.png`) so the page still talks only to this laptop.
- **API choice:** still open, and it comes after the layout. No single provider is chosen. When a feed is mentioned, prefer open data that needs no account. If none exists, name the next best and say that it needs an account or a key.
- **Proxy:** Python, standard library only. No extra packages. It binds to `127.0.0.1` only.
- **Place:** typed search only. You type a station, stop, or airport. The app does not ask for GPS. The map is the view, not permission to read location.
- **Recent searches:** a list on this laptop only. Each one is removed 3 days after you last used it. Clearing browser data removes them too. Weather already uses this 3-day rule for the last town.
- **Name:** later. Keep a placeholder in the template until you choose one.
- **Where it runs:** this laptop only.
- **Privacy:** still a constraint. Live queries leave the laptop. The UI names the provider that received the query.

## What this is

An installable PWA for live UK trains, live UK buses, and a flight tracker. It lives on this Fedora laptop, in `project ideas/public-transport-pwa`. You open it in a browser on this machine. It opens on the map layout above.

Trains and buses show the service (where it is going, and how it is running) and, above all, where that vehicle is. Planes work like a flight tracker: position, callsign, height, and speed.

Local means this laptop. The pages, the service worker, and the small proxy all run here. The proxy listens on `127.0.0.1` only. It does not listen on the home network or the public internet.

This project is not deployed. No GitHub repo, no GitHub Pages, no hosted server, no cloud copy of the app. API keys, once you choose a provider and register, stay in a file on this laptop. The page never sees them. They are not committed and not uploaded.

Nothing of this project was found on a host. Keep it that way. If a copy is ever put on a host, delete that copy.

## Privacy

The app runs on the laptop. Live times do not. A train, bus, or plane query has to be sent from this laptop to that provider’s servers. Those servers are theirs. The app is not hosted there, but the question you ask does leave the machine. This cannot be a fully private app.

The map does not change that. OpenStreetMap tiles leave the laptop when the map is on screen. The screen names OpenStreetMap. Showing the map does not read the device location.

Keep the leak small.

- No account inside the app. No sign-up and no profile.
- No analytics, no ads, no third-party scripts, no remote fonts.
- The page talks only to the proxy on this laptop (`127.0.0.1`). The proxy is the only part that talks to OpenStreetMap (with a local tile cache under `.cache/tiles/`) and, later, to any chosen transport provider.
- Every result names the provider that received the query. The map names OpenStreetMap. Seclusa Weather already names Open-Meteo. Do the same here.

Stays on the laptop:

- The app files, theme, and settings
- The API key, readable by the proxy only
- Stations you save
- Recent searches, for 3 days after you last used each one
- A stop list or airport list you have downloaded
- The last result, if you choose to keep it for offline use

Leaves the laptop, and only when you ask for live data or show the map:

- The query itself: a typed place (station, stop, or airport), a transport you search for, the time, and any origin and destination
- Map tiles for OpenStreetMap
- The API key, sent by the proxy to that provider, tied to the account you opened with them
- This laptop’s IP address, which the provider can see

Do not put your name in a search box. The provider does not need it.

Place is search only. You type a station, stop, or airport. The app does not ask for GPS, so a precise device location is never sent. The map is the view, not permission to read location.

An account on a provider’s website, used only so they will issue a key, is their account. It is not an account in this app. Skip it until you have picked a source. No source is picked yet.

## Starting region

UK first. That is decided. Rail, bus, and air in the UK come before any other country.

National Rail covers England, Scotland, and Wales. BODS buses cover England. Northern Ireland rail, and buses in Scotland, Wales, and Northern Ireland, are a later gap inside the UK. TfL stays available for London buses when that phase starts. It is not the first rail source.

## Stack already in use

Weather, Calendar, and the site are plain HTML, CSS, and JavaScript. No framework and no build step. They are installable PWAs: a manifest, a service worker, and an offline page. They use the Seclusa theme (system / light / dark, orange ruled lines) and a tight Content-Security-Policy.

Start there. Weather is the closest existing app, because it shows outside data and names the provider on the page. Calendar and the site keep their own data on the device.

When you are ready to code, copy `shared/templates/seclusa-app` into this folder. Leave the shared template as it is. Keep a placeholder name until you choose the real one.

Weather calls Open-Meteo from the page, because that API needs no key. This app must keep keys on the laptop, inside the proxy. The page calls only `127.0.0.1`.

The proxy is Python, standard library only, no extra packages. Node stays what the other apps already use to run `node --test` on pure logic. The page itself stays plain HTML, CSS, and JavaScript.

The opening view is an OpenStreetMap map. Do not load map code from a remote host. If a map library is needed, it stays in this folder on the laptop, with the rest of the app files.

## APIs with no account

Tried for open data you can call with no sign-up. Nothing here is wired up. Checked against public pages around 21 November 2026.

There is no official UK source that is both open and account-free for all three. Buses have one. Planes have community trackers. Trains do not publish GPS at all.

This list stays as research. Choosing among it comes after the map layout. Prefer open data that needs no account. If none exists, the next best is named here and it needs an account or a key. No single provider is chosen. Rail Data Marketplace and Realtime Trains are both in that next-best group. Neither is picked.

### Buses, no account

**Bus Open Data Service, national location download (Department for Transport).** The closest match. Open Government Licence. Live GPS for local buses in England, refreshed about every 10 seconds. The national file is on their public downloads page. No account and no key for that whole-country file. The filtered API, which asks for one operator or one area, does need a free key.

The file includes where the bus is, and a route or trip id so you can say which service it is. It does not by itself give a full “3 minutes late” board. The same downloads page has the timetable file, also with no key. Download that once, keep it on the laptop, and join it to the live positions locally.

Use the SIRI-VM copy (XML). The Python standard library can read XML and zip files. The GTFS-RT copy is the same positions in a format that needs an extra parser package, so leave it while the no-packages rule stands.

Scotland, Wales, and Northern Ireland are not in this feed.

Privacy: the Department sees this laptop’s IP when the file is fetched. They do not see which bus you then looked at, because the filter happens on the laptop. Fetch on a slow interval and reuse the file. Do not pull the whole country every few seconds.

**TfL Unified API, no key.** London only. Live arrival countdowns and line status, with no account, at about 50 requests a minute. This is service info, not a map position. TfL has said bus GPS is not in their API. They republish London bus positions through BODS, which is the feed above. TfL samples some successful calls and records failed ones. A countdown query sends the stop you asked about.

**NaPTAN.** Great Britain stop names and coordinates. Free bulk download, no key. Keep it on the laptop so a typed search can become a stop without another query.

### Planes, no account

These are flight trackers. They are radio positions from volunteer receivers, not airline schedules. You get callsign, registration, latitude, longitude, altitude, and speed. Coverage depends on who is feeding that network. The decoder software they run (readsb) is open source. The service itself is their machines.

**adsb.lol.** No key. Live positions. Data licence is ODbL 1.0. About 500 requests a day per IP with no key. A free key exists if that quota is too small. A search becomes a point and a radius sent to them. They see this laptop’s IP and the area. A tail number can identify a private aircraft. Name adsb.lol on the screen.

**adsb.fi.** No key. Same kind of positions, up to 250 nautical miles around a point. Public limit is 1 request a second. Personal, non-commercial use. You must credit adsb.fi and link their site. Their API notes are in a public GitHub repo. Same privacy shape as adsb.lol: the area you search leaves the laptop.

**OpenSky Network.** Anonymous current positions, no account, tight daily limit. Their terms say using the API inside a live app needs a written licence. Leave it out.

**airplanes.live.** No longer open unless you feed them radio data from your own receiver. Skip it.

**Your own receiver, later.** readsb and tar1090 are open source. A small radio on this laptop can track aircraft it hears, with no account and no query leaving the machine. It only sees what that antenna hears. Not the first slice.

### Trains, no account

Britain does not publish train GPS. A train reports when it passes a timing point (a station, junction, or signal). A dot on a map is either that last report, or someone estimating the position between two reports. It will not look like the bus GPS feed.

**railinfo.uk.** No key. Live departure boards, and an estimated position for tracked trains. Fair use is about 240 requests a minute per IP. The positions are estimates built from Network Rail and Darwin, not a GPS fix. They see the station or the map request, and this laptop’s IP. Not an official feed, and not a program you can run yourself. Good enough to try before making an account.

**Trainiac.** No key. Personal, non-commercial only. Live departure boards, and where one train last reported (the timing point, not a moving GPS dot), plus delay. They see the station or train you asked about. Same honesty problem: it is their service in front of the official feeds.

Do not scrape a website to avoid an account. That breaks, and it is not an open API.

### Next best, if no-account is not enough

These need a free account. The key stays in the Python proxy on this laptop. They are candidates, not a choice.

**Buses: BODS account.** Same England GPS as the national file, but you can ask for one area or one operator instead of downloading the country. Free key. They see the query and the key.

**Trains: Rail Data Marketplace.** The official source. Free for personal volume. Darwin gives the live service (expected time, platform, delay, cancellation). Network Rail train movements give the last timing point the train passed. Still not GPS. The key identifies your account.

**Trains: Realtime Trains.** Account and key. Their own API terms say the key must stay behind a proxy. Free tier is personal and non-commercial, about 10 requests a minute. Their map positions are calculated from those reports, not GPS. A Hobbyist plan is listed at £4 a month.

**Planes: stay with adsb.lol or adsb.fi.** A paid schedule API (Aviationstack, FlightAware) is a departures board, not a tracker. Skip those for this app.

TransportAPI is a paid middleman for trains and buses. Ignore it while the free feeds above exist.

## Phases

1. **Map layout, on this laptop.** This is the first thing to shape. Installable PWA: manifest, service worker, offline page, Seclusa theme. It opens from localhost on a live OpenStreetMap. Mode controls for plane, bus, and train: all of them, or one at a time. A search bar to search for a transport. Typed place search only, no device GPS. Selecting a vehicle opens a card with that vehicle's data. Trains and buses: service info on the card, and the main thing is where the vehicle is. Planes: flight-tracker fields. Stand-in vehicles are fine until a feed is chosen. The screen names OpenStreetMap. The offline page still opens with the network off, and it does not pretend stand-in or cached data is live.
2. **API choice, after the layout.** Still open. No single provider is chosen here. Prefer open data that needs no account. If none exists for a mode, the next best is already named above, and it needs an account or a key. Rail Data Marketplace and Realtime Trains stay side by side.
3. **Live data on that map.** After a choice, the proxy on `127.0.0.1` fetches the chosen feed and the map shows vehicles for the selected modes. The card names the provider that was called. Recent searches stay on this laptop and drop 3 days after last use.

## First thing to shape

The name can wait. The flight feed and the train feed can wait. A bus feed can wait. This work is the map layout. API choice comes after it.

1. Copy the Seclusa app template into `project ideas/public-transport-pwa`. Leave the visible name as a placeholder.
2. Serve that folder on `127.0.0.1`. Confirm the service worker and the offline page.
3. Confirm Theme (system / light / dark) and the orange lined background.
4. Open on an OpenStreetMap map. Name OpenStreetMap on the screen.
5. Add mode controls: plane, bus, and train. All of them, or one at a time. The map shows markers only for the selected modes.
6. Add a search bar to search for a transport. Place stays a typed search. Do not ask for GPS.
7. Selecting a plane, bus, or train opens a card with that vehicle's data. Use stand-in data if no feed is connected. A train or bus card shows service info, with position as the main thing. A plane card shows tracker fields.
8. Do not point the proxy at a real feed in this slice. If the proxy is running, it is Python, standard library only, bound to `127.0.0.1` only. No key in the page or the service worker.
9. Turn the network off. The shell still opens. Nothing on screen pretends to be live.
10. Stop. Leave the provider choice open. Do not publish the folder.

## Open decisions

These wait until the map layout is shaped. No single provider is chosen.

1. Which feed for each mode, using the list above. Prefer open data that needs no account. If none exists, the next best needs an account or a key.
2. Planes are not decided between adsb.lol and adsb.fi.
3. Trains are not decided. No-account candidates are railinfo.uk and Trainiac. Account candidates are Rail Data Marketplace and Realtime Trains. Do not pick Rail Data Marketplace vs Realtime Trains here.
4. Buses are not decided between the no-account national BODS file and a BODS key for a smaller query.
5. The app name. Buses outside England, and any country after the UK, come later.
