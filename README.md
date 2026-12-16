# Seclusa Transport

A map of planes (worldwide), UK buses and trains, plus paths, cycle routes, and places from OpenStreetMap.

https://ambr3.github.io/transport/

Map-only works with every layer off — type a town name to move the map. Turn a button on only when you want that thing. It asks you first before it looks up a named station or bus stop. GPS is used only if you tap the location button.

## Friends and family for now

Right now this app is for friends and family. That is why there is a shared password on the page. It is not a private account of your own — just a lock so the live map is not open to everyone yet.

If you are really interested, [contact me](https://ambr3.github.io/site/) for the password.

## Privacy

No account. No adverts. No tracking. No analytics. No cookies.

Live planes, buses, trains, paths, and places are looked up only after you turn that button on. Lookup place sends the typed town name.

### What leaves your device

| When | Who sees it | What they see |
|---|---|---|
| Always (map open) | OpenStreetMap tile servers | Your IP address, the map tiles you view (area and zoom), and the web address of this app |
| Public site, every open | Cloudflare (runs the helper) | Your IP address, and the shared password, to check it |
| Planes on | Cloudflare helper, then adsb.lol | Map centre point and radius |
| Buses on | Cloudflare helper, then bustimes.org | Map area. The stop you ask for times, and the trip if you tap Show next stops |
| Trains on, station board | Cloudflare helper, then railinfo.uk | The station you picked |
| Paths or Places on | Cloudflare helper, then an Overpass server (overpass-api.de, lz4.overpass-api.de, overpass.openstreetmap.fr, overpass.kumi.systems) | Map area |
| Lookup place | Cloudflare helper, then Nominatim, then Photon (photon.komoot.io, free to use fairly, may be throttled) if needed | The typed text |

A local copy on your own computer does the same lookups from the Python helper instead of Cloudflare. For buses it uses England bus data from the Department for Transport (the whole file is downloaded, no area is sent) and keeps a map tile cache in `.cache/tiles/` (Clear all does not touch it; delete that folder to remove it).

Not sent by the app: the GPS reading itself, your name, an account. The location button runs only when you tap it and draws a dot on the map. The reading is not sent or saved. The map then moves to you, so any layer that is on looks up that area.

### What is saved on your device

The shared password you typed (public site only), the last map position, up to 10 recent searches (kept 3 days), the theme, that you saw the tour, and the app's own files so it starts offline. **Clear all saved data** in Sources erases it. The shared dark/light setting used by other Seclusa apps is left alone.

## Where it comes from

- **Map, paths, places, and town search** — OpenStreetMap (tiles, Overpass, Nominatim / Photon). ODbL 1.0.
- **Planes** — adsb.lol. ODbL 1.0. Up to 250 nautical miles around the map centre, anywhere the feeders cover. Not for flying.
- **Buses and bus stops** — bustimes.org on the public site, built on UK government bus open data (OGL v3.0). A local copy uses England bus data from the Department for Transport. The trip is asked only if you tap Show next stops.
- **Trains and station boards** — railinfo.uk, from Network Rail and National Rail. railinfo.uk does not state a licence of its own, so the credits below are the ones Network Rail and National Rail ask for. The dots are guesses, not exact spots. Check the real board. UK only.
- **Paths and cycle routes** — OpenStreetMap footpaths, bridleways, cycleways, and signed networks for the area on screen.
- **Places** — OpenStreetMap restaurants, cafes, pubs, museums, parks, and similar named spots for the area on screen. Opt-in. Tags can be wrong — not a guidebook.

## Credits, in the words they ask for

**OpenStreetMap** (map pictures, paths, places, and town search). Their [attribution guidelines](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines) and [tile policy](https://operations.osmfoundation.org/policies/tiles/) ask for this, with a link to the licence page:

© OpenStreetMap contributors  
https://www.openstreetmap.org/copyright

**adsb.lol** (planes). Their API page says the data is under the Open Database Licence 1.0. They do not give a different sentence. That licence asks for a notice that the data came from them and is under that licence:

Aircraft positions were obtained from adsb.lol and are available under the Open Database Licence: https://opendatacommons.org/licenses/odbl/1-0/

**UK public bus data.** The [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) asks for this line when the publisher does not give another one:

Contains public sector information licensed under the Open Government Licence v3.0.

The [bus open data rules](https://www.legislation.gov.uk/uksi/2020/749/regulation/16/made) also ask for these words in the app:

The information has been taken from the bus open data digital service internet site.  
While the Secretary of State strives to preserve the integrity and quality of information on the bus open data digital service internet site, the Secretary of State cannot warrant the accuracy or quality of the information on the site.  
This app does not have the endorsement, affiliation, support or approval of the Secretary of State.

bustimes.org does not ask for its own credit line. On its [data page](https://bustimes.org/data) it passes on this Greater Manchester line, so it is included here:

Contains Transport for Greater Manchester data. Contains OS data © Crown copyright and database right 2025. © OpenStreetMap contributors

**National Rail Enquiries** (trains and station boards, via railinfo.uk). Their developer guidelines, section 4, ask for a link to National Rail and these words. On a mixed map this page is the attribution page. On a station board the same words are shown next to the times:

Powered by National Rail Enquiries  
https://www.nationalrail.co.uk/

Network Rail’s feeds use the Open Government Licence line above. They also say this app must not be called official, and must not use their logo.

## Please remember

Do not use this app to find your way. It is not an official service. The information can be wrong or late. Check the real screen and the real signs.

## Disclaimer

This project was built by a hobbyist using AI coding tools, mainly Cursor. I review the code as carefully as I can, but I'm not a professional software developer.

The public site uses a small Cloudflare helper for the shared password and the live feeds. A local copy can use the Python helper on this computer instead. Use it at your own risk. Avoid relying on it for anything that handles sensitive data or needs strong security.

The code is open source, so anyone is welcome to read, improve, or fix it. If you spot a security issue or a bug, please open an issue or a pull request.

## Licence

GPL-3.0. See [LICENSE.txt](LICENSE.txt).
